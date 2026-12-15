"""Notifications Web Push (iPhone en appli d'écran d'accueil, Chrome, Firefox…).

Principe : le navigateur s'abonne auprès du service push de son éditeur
(Apple, Google, Mozilla) et confie à DomoPi un *abonnement* — une adresse chez
ce service et deux clés propres à l'appareil (``p256dh``, ``auth``). Pour
notifier, DomoPi **chiffre** le message pour l'appareil (RFC 8291,
``aes128gcm`` — le service push ne peut pas le lire), le **signe** de sa clé
d'application VAPID (RFC 8292 : jeton JWT ES256) et le poste à cette adresse.
Le service worker de l'appli (``static/sw.js``) l'affiche.

Seule dépendance : ``cryptography`` (ECDH P-256, HKDF, AES-GCM, ECDSA) ; l'envoi
passe par ``httpx``, déjà présent. Pas de ``pywebpush`` (il tirerait
``requests`` et compagnie).

* Clé VAPID : générée au premier besoin, rangée dans le réglage
  ``webpush_vapid_private`` (PEM) — donc **dans les sauvegardes** : une
  restauration ne casse pas les abonnements. Jamais renvoyée par
  ``GET /api/settings`` (filtrée dans main.py).
* Abonnements : table ``push_subs`` (un par appareil et par compte).
* Anti-SSRF : un abonnement ne peut viser que les services push connus
  (``PUSH_HOSTS``) en HTTPS — sinon un lecteur pourrait faire poster le Pi
  vers une adresse du réseau local.
* Un abonnement que le service déclare mort (404/410) est supprimé.
"""
from __future__ import annotations

import base64
import json
import os
import struct
import threading
import time
from urllib.parse import urlparse

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from . import db, journal

RECORD_SIZE = 4096
TTL_S = 3600                 # un message non distribué sous 1 h est abandonné
JWT_LIFETIME_S = 12 * 3600   # Apple refuse au-delà de 24 h
# Services push des navigateurs (suffixes de nom d'hôte acceptés).
PUSH_HOSTS = ("push.apple.com", "fcm.googleapis.com", "android.googleapis.com",
              "push.services.mozilla.com", "notify.windows.com")


class PushError(ValueError):
    pass


def b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def unb64u(s: str) -> bytes:
    s = str(s).strip()
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _point(pub: ec.EllipticCurvePublicKey) -> bytes:
    return pub.public_bytes(serialization.Encoding.X962,
                            serialization.PublicFormat.UncompressedPoint)


def _hkdf(salt: bytes, ikm: bytes, info: bytes, length: int) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=length, salt=salt,
                info=info).derive(ikm)


# ---------------------------------------------------------------- chiffrement
def encrypt(payload: bytes, ua_public: bytes, auth_secret: bytes,
            as_private: ec.EllipticCurvePrivateKey | None = None,
            salt: bytes | None = None) -> bytes:
    """Corps chiffré ``aes128gcm`` (RFC 8291 §3-4, un seul enregistrement).

    `as_private` et `salt` ne se passent que pour rejouer les vecteurs de test
    de la RFC ; en service ils sont tirés au hasard à chaque message."""
    if len(payload) > RECORD_SIZE - 16 - 1 - 86:
        raise PushError("message trop long pour une notification")
    as_private = as_private or ec.generate_private_key(ec.SECP256R1())
    salt = salt or os.urandom(16)
    as_public = _point(as_private.public_key())
    ua_key = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), ua_public)
    ecdh_secret = as_private.exchange(ec.ECDH(), ua_key)
    ikm = _hkdf(auth_secret, ecdh_secret,
                b"WebPush: info\x00" + ua_public + as_public, 32)
    cek = _hkdf(salt, ikm, b"Content-Encoding: aes128gcm\x00", 16)
    nonce = _hkdf(salt, ikm, b"Content-Encoding: nonce\x00", 12)
    # dernier (et seul) enregistrement : délimiteur 0x02, sans bourrage
    cipher = AESGCM(cek).encrypt(nonce, payload + b"\x02", None)
    header = salt + struct.pack("!IB", RECORD_SIZE, len(as_public)) + as_public
    return header + cipher


# ---------------------------------------------------------------- VAPID
_key_lock = threading.Lock()


def vapid_key() -> ec.EllipticCurvePrivateKey:
    with _key_lock:
        pem = db.get_setting("webpush_vapid_private", "") or ""
        if not pem:
            k = ec.generate_private_key(ec.SECP256R1())
            pem = k.private_bytes(serialization.Encoding.PEM,
                                  serialization.PrivateFormat.PKCS8,
                                  serialization.NoEncryption()).decode()
            db.set_setting("webpush_vapid_private", pem)
            journal.info("push", "clé d'application VAPID générée")
        return serialization.load_pem_private_key(pem.encode(), None)


def public_key() -> str:
    """Clé publique VAPID (``applicationServerKey`` du navigateur)."""
    return b64u(_point(vapid_key().public_key()))


def vapid_jwt(endpoint: str, subject: str, key=None, now=None) -> str:
    u = urlparse(endpoint)
    key = key or vapid_key()
    head = b64u(json.dumps({"typ": "JWT", "alg": "ES256"}).encode())
    claims = b64u(json.dumps({"aud": f"{u.scheme}://{u.netloc}",
                              "exp": int((now or time.time()) + JWT_LIFETIME_S),
                              "sub": subject}).encode())
    der = key.sign(f"{head}.{claims}".encode(), ec.ECDSA(hashes.SHA256()))
    r, s = decode_dss_signature(der)            # JWS : r || s bruts, 32 + 32
    return f"{head}.{claims}.{b64u(r.to_bytes(32, 'big') + s.to_bytes(32, 'big'))}"


def subject_for(origin: str) -> str:
    """« sub » du jeton : l'adresse du site (Apple exige mailto: ou https:)."""
    o = (origin or "").strip().rstrip("/")
    return o if o.startswith("https://") else "mailto:domopi@localhost"


# ---------------------------------------------------------------- abonnements
def check_subscription(sub: dict) -> tuple[str, str, str]:
    try:
        endpoint = str(sub["endpoint"])
        p256dh = str(sub["keys"]["p256dh"])
        auth = str(sub["keys"]["auth"])
    except (KeyError, TypeError):
        raise PushError("abonnement incomplet")
    u = urlparse(endpoint)
    host = (u.hostname or "").lower()
    if u.scheme != "https" or not any(host == h or host.endswith("." + h)
                                      for h in PUSH_HOSTS):
        raise PushError("service push inconnu : seuls Apple, Google, Mozilla "
                        "et Microsoft sont acceptés")
    try:
        ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), unb64u(p256dh))
        if len(unb64u(auth)) != 16:
            raise ValueError
    except ValueError:
        raise PushError("clés de l'abonnement invalides")
    return endpoint, p256dh, auth


def send_one(row: dict, title: str, body: str, tag: str = "", url: str = "/",
             client=None) -> tuple[bool, str]:
    """Envoie à un abonnement ; (succès, détail). Supprime l'abonnement mort."""
    import httpx
    payload = json.dumps({"title": title, "body": body, "tag": tag, "url": url},
                         ensure_ascii=False).encode()
    data = encrypt(payload, unb64u(row["p256dh"]), unb64u(row["auth"]))
    headers = {"Content-Encoding": "aes128gcm",
               "Content-Type": "application/octet-stream",
               "TTL": str(TTL_S), "Urgency": "high",
               "Authorization": f"vapid t={vapid_jwt(row['endpoint'], subject_for(row['origin']))}, "
                                f"k={public_key()}"}
    try:
        r = (client or httpx).post(row["endpoint"], content=data, headers=headers,
                                   timeout=15)
    except Exception as exc:
        err = f"service push injoignable : {exc}"
        _mark(row["id"], False, err)
        return False, err
    if r.status_code in (200, 201, 202):
        _mark(row["id"], True, "")
        return True, ""
    if r.status_code in (404, 410):
        conn = db.get_conn()
        conn.execute("DELETE FROM push_subs WHERE id=?", (row["id"],))
        conn.commit()
        journal.info("push", f"abonnement expiré retiré : {row['label'] or row['id']}")
        return False, "abonnement expiré (retiré) — réactiver sur l'appareil"
    err = f"refus du service push : HTTP {r.status_code} {r.text[:200]}"
    _mark(row["id"], False, err)
    return False, err


def _mark(sid: int, ok: bool, err: str):
    conn = db.get_conn()
    if ok:
        conn.execute("UPDATE push_subs SET last_ok=?, last_error='' WHERE id=?",
                     (int(time.time()), sid))
    else:
        conn.execute("UPDATE push_subs SET last_error=? WHERE id=?", (err[:300], sid))
    conn.commit()


def send_all(title: str, body: str, tag: str = "") -> int:
    """Envoie à tous les appareils abonnés (dans le thread appelant)."""
    rows = [dict(r) for r in db.get_conn().execute("SELECT * FROM push_subs")]
    n = 0
    for row in rows:
        ok, err = send_one(row, title, body, tag)
        if ok:
            n += 1
        else:
            journal.error("push", f"« {row['label'] or row['id']} » : {err}")
    return n


def send_all_async(title: str, body: str, tag: str = ""):
    """Envoi en tâche de fond (le moteur de scénarios ne doit pas attendre)."""
    if not db.get_conn().execute("SELECT 1 FROM push_subs LIMIT 1").fetchone():
        return
    threading.Thread(target=send_all, args=(title, body, tag), daemon=True).start()
