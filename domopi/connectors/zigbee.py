"""Connecteur Zigbee — via Zigbee2MQTT (https://www.zigbee2mqtt.io).

Zigbee2MQTT est un service à part (Node.js, installé par `domopi-zigbee`,
cf. tools/setup-zigbee.sh) : c'est lui qui parle au dongle USB (SONOFF
ZBDongle-E/P, ConBee...) et qui connaît les milliers d'appareils du marché
(ampoules Hue, IKEA, sondes Aqara, prises...). Il publie chaque appareil sur
le broker Mosquitto local au format Home Assistant Discovery : ce connecteur
est donc une spécialisation du client HA Discovery de wes_mqtt.py, à trois
différences près.

  1. Les charges utiles d'état sont du **JSON par appareil**, pas une valeur
     par topic : `zigbee2mqtt/Lampe salon` -> {"state":"ON","brightness":180,
     "color_temp":370,...}. Une ampoule n'a pas de `value_template` : son
     annonce dit `schema: json`, à lire et à piloter en JSON.
  2. Une entité HA peut donner **plusieurs périphériques DomoPi** (une valeur
     scalaire chacun) : une ampoule devient « Lampe » (marche/arrêt +
     intensité 0-100 %), « Lampe - Blanc » (température de couleur en kelvins)
     et « Lampe - Teinte » (0-360°), selon ce qu'elle sait faire.
  3. Le **réseau** se gère par les topics `zigbee2mqtt/bridge/...` : état de
     la passerelle, appairage (`permit_join`), liste des appareils, renommage
     (propagé aux périphériques DomoPi de l'appareil), retrait, relevé de la
     carte du maillage (`networkmap`, conservé en base). L'admin s'en sert
     pour l'onglet « Zigbee ».

Config attendue : {"host": "127.0.0.1", "port": 1883,
                   "username": "zigbee2mqtt", "password": "...",
                   "discovery_prefix": "homeassistant",
                   "base_topic": "zigbee2mqtt"}
"""
from __future__ import annotations

import colorsys
import json
import re
import time
from collections import deque

from .wes_mqtt import WesMqttConnector
from .. import db, journal

# Composants HA repris. Le reste (update, select, number, button, climate...)
# est du paramétrage d'appareil ou n'a pas d'équivalent scalaire dans DomoPi.
COMPONENTS = {"sensor", "binary_sensor", "switch", "light", "cover", "event"}

# Libellés des grandeurs courantes (identifiant d'objet Zigbee2MQTT -> nom).
LABELS = {
    "temperature": "Température", "humidity": "Humidité",
    "pressure": "Pression", "battery": "Batterie",
    "battery_low": "Batterie faible", "voltage": "Tension",
    "current": "Courant", "power": "Puissance", "energy": "Énergie",
    "illuminance": "Luminosité", "illuminance_lux": "Luminosité",
    "occupancy": "Présence", "presence": "Présence", "contact": "Ouverture",
    "water_leak": "Fuite d'eau", "smoke": "Fumée", "tamper": "Sabotage",
    "vibration": "Vibration", "linkquality": "Qualité du lien",
    "action": "Action", "co2": "CO2", "voc": "COV", "pm25": "PM2.5",
    "device_temperature": "Température interne", "soil_moisture": "Humidité du sol",
}

# Boutons de l'échelle « Teinte » (degrés sur le cercle chromatique).
HUE_STOPS = [(0, "Rouge"), (30, "Orange"), (55, "Jaune"), (120, "Vert"),
             (180, "Cyan"), (240, "Bleu"), (275, "Violet"), (320, "Rose")]

PERMIT_MAX_S = 254          # plafond imposé par la norme Zigbee
SCAN_TIMEOUT_S = 300        # au-delà, un relevé de carte est déclaré échoué
MAPS_KEEP = 30              # relevés de carte conservés par réseau
NAME_RE = re.compile(r"^[^/+#\x00-\x1f]{1,60}$")   # nom d'appareil = segment de topic


def _same(a, b) -> bool:
    """Égalité tolérante : `true` JSON, "True", "ON"/"on"..."""
    return str(a).strip().lower() == str(b).strip().lower()


def _num(value: str) -> float | None:
    try:
        return float(str(value).strip().replace(",", "."))
    except ValueError:
        return None


def xy_to_hue(x: float, y: float) -> int | None:
    """Teinte (0-360°) d'une couleur CIE xy — celle que publient les ampoules.

    Conversion linéaire (matrice « wide gamut » des ampoules Hue), sans
    correction gamma : suffisant pour situer la teinte sur le curseur.
    """
    if y <= 0:
        return None
    X, Z = x / y, (1 - x - y) / y
    r = X * 1.656492 - 0.354851 - Z * 0.255038
    g = -X * 0.707196 + 1.655397 + Z * 0.036152
    b = X * 0.051713 - 0.121364 + Z * 1.011530
    r, g, b = max(r, 0.0), max(g, 0.0), max(b, 0.0)
    m = max(r, g, b)
    if m <= 0:
        return None
    return round(colorsys.rgb_to_hsv(r / m, g / m, b / m)[0] * 360) % 360


def _epoch(v) -> int | None:
    """Horodatage `last_seen` de Zigbee2MQTT (epoch ms ou ISO 8601) en epoch s."""
    if isinstance(v, (int, float)) and v > 0:
        return int(v / 1000) if v > 1e11 else int(v)
    if isinstance(v, str) and v:
        from datetime import datetime
        try:
            return int(datetime.fromisoformat(v.replace("Z", "+00:00")).timestamp())
        except ValueError:
            return None
    return None


def compact_map(value: dict) -> dict:
    """Réduit la réponse `networkmap` (format raw) de Zigbee2MQTT à l'utile.

    Nœuds : {ieee, name, type (Coordinator/Router/EndDevice), model, vendor,
    last_seen, failed}. Liens : {s, t, lqi, depth, rel} où `t` est l'appareil
    interrogé (routeur ou coordinateur) et `s` un voisin de sa table ; `rel`
    est la relation vue de `t` (0 = s est son parent, 1 = s est son enfant,
    2 = frère, 3 = aucune, 4 = ancien enfant).
    """
    nodes = []
    for n in value.get("nodes") or []:
        df = n.get("definition") or {}
        nodes.append({
            "ieee": n.get("ieeeAddr", ""),
            "name": n.get("friendlyName") or n.get("ieeeAddr", ""),
            "type": n.get("type", ""),
            "model": df.get("model") or n.get("modelID") or "",
            "vendor": df.get("vendor") or n.get("manufacturerName") or "",
            "last_seen": _epoch(n.get("lastSeen")),
            "failed": [str(f) for f in n.get("failed") or []],
        })
    links = []
    for ln in value.get("links") or []:
        src = (ln.get("source") or {}).get("ieeeAddr") or ln.get("sourceIeeeAddr")
        tgt = (ln.get("target") or {}).get("ieeeAddr") or ln.get("targetIeeeAddr")
        if not src or not tgt or src == tgt:
            continue
        lqi = ln.get("lqi", ln.get("linkquality"))
        links.append({"s": src, "t": tgt,
                      "lqi": int(lqi) if isinstance(lqi, (int, float)) else None,
                      "depth": ln.get("depth"),
                      "rel": ln.get("relationship")})
    return {"nodes": nodes, "links": links}


class ZigbeeConnector(WesMqttConnector):
    type_name = "zigbee2mqtt"

    def __init__(self, connector_id, name, config):
        super().__init__(connector_id, name, config)
        self._bt = str(config.get("base_topic") or "zigbee2mqtt").strip("/")
        self._bridge_state: str | None = None    # online / offline / inconnu
        self._bridge_info: dict = {}
        self._z_devices: list[dict] = []         # appareils du réseau (allégés)
        self._events: deque = deque(maxlen=40)   # fil d'événements du réseau
        self._renames: dict[str, str] = {}       # nouveau nom -> ieee (demandes en cours)
        # Relevé de la carte : idle | running | ok | failed (+ début, erreur).
        self._scan: dict = {"state": "idle", "started": 0, "error": "", "map_id": None}

    # ------------------------------------------------------ passerelle
    def _on_connected(self, client):
        client.subscribe([(f"{self._bt}/bridge/{t}", 0) for t in
                          ("state", "info", "devices", "event", "response/#")]
                         # disponibilité par appareil (si activée dans Z2M)
                         + [(f"{self._bt}/+/availability", 0)])

    def _on_message(self, client, userdata, msg):
        prefix = self._bt + "/bridge/"
        if not msg.topic.startswith(prefix):
            return super()._on_message(client, userdata, msg)
        try:
            self._handle_bridge(msg.topic[len(prefix):], self._decode(msg.payload))
        except Exception as exc:
            journal.debug(self.name, f"message passerelle illisible "
                                     f"{msg.topic} : {exc}")

    def _event(self, text: str, level: str = "info"):
        with self._lock:
            self._events.append({"ts": int(time.time()), "text": text, "level": level})

    def _handle_bridge(self, sub: str, raw: str):
        try:
            data = json.loads(raw)
        except ValueError:
            data = raw.strip()
        if sub == "state":
            # {"state":"online"} depuis Zigbee2MQTT 2.x, texte nu avant.
            state = data.get("state") if isinstance(data, dict) else data
            if state != self._bridge_state:
                (journal.info if state == "online" else journal.warning)(
                    self.name, f"Zigbee2MQTT : {state}")
            self._bridge_state = str(state)
        elif sub == "info" and isinstance(data, dict):
            # Message volumineux (schéma de configuration complet) : on n'en
            # garde que l'utile.
            self._bridge_info = {
                "version": data.get("version", ""),
                "permit_join": bool(data.get("permit_join")),
                "permit_join_end": data.get("permit_join_end") or 0,   # epoch ms
                "coordinator": (data.get("coordinator") or {}).get("type", ""),
                "channel": (data.get("network") or {}).get("channel", ""),
                **self._tracking(data.get("config") or {}),
            }
        elif sub == "devices" and isinstance(data, list):
            devs = []
            for d in data:
                if d.get("type") == "Coordinator":
                    continue
                df = d.get("definition") or {}
                devs.append({
                    "ieee": d.get("ieee_address", ""),
                    "name": d.get("friendly_name", ""),
                    "model": df.get("model") or d.get("model_id") or "",
                    "vendor": df.get("vendor") or d.get("manufacturer") or "",
                    "description": df.get("description") or "",
                    "router": d.get("type") == "Router",
                    "power": d.get("power_source") or "",
                    "supported": bool(d.get("supported")),
                    "interview": d.get("interview_state") or (
                        "SUCCESSFUL" if d.get("interview_completed") else
                        "IN_PROGRESS" if d.get("interviewing") else "PENDING"),
                })
            with self._lock:
                self._z_devices = devs
        elif sub == "event" and isinstance(data, dict):
            ev = data.get("data") or {}
            who = ev.get("friendly_name") or ev.get("ieee_address") or "?"
            kind = data.get("type")
            if kind == "device_joined":
                self._event(f"{who} : a rejoint le réseau, identification en cours…")
            elif kind == "device_interview":
                st = ev.get("status")
                if st == "successful":
                    df = ev.get("definition") or {}
                    what = " ".join(x for x in (df.get("vendor"), df.get("model")) if x)
                    if ev.get("supported"):
                        self._event(f"{who} : identifié — {what or 'appareil'} "
                                    f"({df.get('description', '')})", "ok")
                    else:
                        self._event(f"{who} : appairé, mais modèle non reconnu par "
                                    "Zigbee2MQTT (aucune fonction exposée)", "warn")
                elif st == "failed":
                    self._event(f"{who} : identification échouée — rapprochez "
                                "l'appareil du dongle et recommencez l'appairage", "error")
            elif kind == "device_leave":
                self._event(f"{who} : a quitté le réseau", "warn")
        elif sub == "response/networkmap" and isinstance(data, dict):
            self._map_received(data)
        elif sub.startswith("response/") and isinstance(data, dict):
            if data.get("status") == "error":
                self._event(f"Zigbee2MQTT a refusé « {sub[9:]} » : "
                            f"{data.get('error', 'erreur inconnue')}", "error")
            elif sub == "response/device/rename":
                r = data.get("data") or {}
                n = self._propagate_rename(str(r.get("from") or ""), str(r.get("to") or ""))
                self._event(f"renommé : {r.get('from')} → {r.get('to')}"
                            + (f" ({n} périphérique{'s' if n > 1 else ''} DomoPi "
                               f"renommé{'s' if n > 1 else ''})" if n else ""), "ok")
            elif sub == "response/options":
                if (data.get("data") or {}).get("restart_required"):
                    self._event("suivi activé — redémarrage de Zigbee2MQTT pour "
                                "l'appliquer (une vingtaine de secondes)…", "ok")
                    self._request("restart", {})
                else:
                    self._event("suivi des appareils activé", "ok")
            elif sub == "response/device/remove":
                self._event(f"retiré du réseau : {(data.get('data') or {}).get('id')}", "ok")

    def _request(self, what: str, payload: dict) -> bool:
        if not (self._client and self.broker_connected):
            self.last_error = "DomoPi n'est pas connecté au broker MQTT"
            return False
        if self._bridge_state != "online":
            self.last_error = ("Zigbee2MQTT ne répond pas (service arrêté ? "
                               "« systemctl status zigbee2mqtt » sur le Pi)")
            return False
        self._client.publish(f"{self._bt}/bridge/request/{what}", json.dumps(payload))
        return True

    def permit_join(self, seconds: int) -> bool:
        seconds = max(0, min(PERMIT_MAX_S, int(seconds)))
        ok = self._request("permit_join", {"time": seconds})
        if ok:
            journal.info(self.name, f"appairage Zigbee ouvert pour {seconds} s"
                         if seconds else "appairage Zigbee refermé")
        return ok

    def rename_device(self, ieee: str, new_name: str) -> bool:
        new_name = new_name.strip()
        if not NAME_RE.match(new_name):
            self.last_error = ("nom invalide (1 à 60 caractères, sans « / », "
                               "« + » ni « # »)")
            return False
        with self._lock:
            taken = any(d["name"] == new_name and d["ieee"] != ieee
                        for d in self._z_devices)
        if taken:
            self.last_error = f"le nom « {new_name} » est déjà pris sur ce réseau"
            return False
        with self._lock:
            self._renames[new_name] = ieee
        return self._request("device/rename", {"from": ieee, "to": new_name,
                                               "homeassistant_rename": True})

    def _propagate_rename(self, old: str, new: str) -> int:
        """Renomme les périphériques DomoPi d'un appareil qui vient d'être
        renommé dans Zigbee2MQTT : « <ancien> - Température » devient
        « <nouveau> - Température », la pièce suit. Un nom personnalisé à la
        main (qui ne commence plus par l'ancien nom) est laissé tel quel.
        Renvoie le nombre de périphériques renommés."""
        if not old or not new or old == new:
            return 0
        with self._lock:
            ieee = self._renames.pop(new, "")
            if not ieee:      # renommage demandé par un autre client MQTT
                ieee = next((d["ieee"] for d in self._z_devices
                             if d["name"] in (old, new)), "")
        if not ieee:
            return 0
        conn = db.get_conn()
        n = 0
        for row in conn.execute("SELECT id, name, room, meta FROM devices "
                                "WHERE connector_id=?", (self.id,)).fetchall():
            try:
                if json.loads(row["meta"] or "{}").get("ieee") != ieee:
                    continue
            except ValueError:
                continue
            name, room = row["name"], row["room"]
            if name == old:
                name = new
            elif name.startswith(old + " - "):
                name = new + name[len(old):]
            if room == old:
                room = new
            if (name, room) != (row["name"], row["room"]):
                conn.execute("UPDATE devices SET name=?, room=? WHERE id=?",
                             (name, room, row["id"]))
                n += name != row["name"]
        conn.commit()
        if n:
            journal.info(self.name, f"« {old} » renommé « {new} » : "
                                    f"{n} périphérique(s) DomoPi suivent")
        return n

    # ------------------------------------------------------ suivi des appareils
    @staticmethod
    def _tracking(config: dict) -> dict:
        """Options de Zigbee2MQTT utiles à l'onglet : horodatage du dernier
        message (`advanced.last_seen`) et suivi de disponibilité."""
        last_seen = str((config.get("advanced") or {}).get("last_seen") or "disable")
        av = config.get("availability")
        avail = bool(av.get("enabled")) if isinstance(av, dict) else bool(av)
        return {"last_seen": last_seen != "disable", "availability": avail}

    def enable_tracking(self) -> bool:
        """Active `last_seen` et la disponibilité dans Zigbee2MQTT (persisté
        par lui dans sa configuration ; redémarrage lancé si nécessaire, cf.
        la réponse `response/options`)."""
        ok = self._request("options", {"options": {
            "advanced": {"last_seen": "epoch"},
            "availability": {"enabled": True}}})
        if ok:
            journal.info(self.name, "activation du suivi des appareils "
                                    "(dernier contact, disponibilité)")
        return ok

    def _device_live(self, name: str) -> dict:
        """Qualité du lien, pile, dernier contact et disponibilité d'un
        appareil, lus dans ses derniers messages d'état (verrou tenu)."""
        out: dict = {"lqi": None, "battery": None, "last_seen": None, "online": None}
        raw = self._values.get(f"{self._bt}/{name}")
        if raw:
            try:
                st = json.loads(raw)
            except ValueError:
                st = None
            if isinstance(st, dict):
                if isinstance(st.get("linkquality"), (int, float)):
                    out["lqi"] = int(st["linkquality"])
                if isinstance(st.get("battery"), (int, float)):
                    out["battery"] = round(st["battery"])
                out["last_seen"] = _epoch(st.get("last_seen"))
        av = self._values.get(f"{self._bt}/{name}/availability")
        if av:
            try:
                av = json.loads(av)
            except ValueError:
                pass
            state = av.get("state") if isinstance(av, dict) else av
            out["online"] = str(state).strip().lower() == "online"
        return out

    # ------------------------------------------------------ carte du réseau
    def start_networkmap(self) -> bool:
        """Lance un relevé du maillage. Long (de quelques secondes à plusieurs
        minutes) et chargeant pour le réseau radio : un seul à la fois, à la
        demande. Le résultat arrive sur `response/networkmap`."""
        with self._lock:
            if self._scan["state"] == "running" and \
                    time.time() - self._scan["started"] < SCAN_TIMEOUT_S:
                return True              # déjà en cours : on attend celui-là
        if not self._request("networkmap", {"type": "raw", "routes": False}):
            with self._lock:
                self._scan = {"state": "failed", "started": int(time.time()),
                              "error": self.last_error, "map_id": None}
            return False
        with self._lock:
            self._scan = {"state": "running", "started": int(time.time()),
                          "error": "", "map_id": None}
        journal.info(self.name, "relevé de la carte du réseau Zigbee lancé")
        return True

    def scan_state(self) -> dict:
        with self._lock:
            sc = dict(self._scan)
        if sc["state"] == "running" and time.time() - sc["started"] > SCAN_TIMEOUT_S:
            sc = {"state": "failed", "started": sc["started"], "map_id": None,
                  "error": f"Zigbee2MQTT n'a pas répondu en {SCAN_TIMEOUT_S // 60} min"}
            with self._lock:
                self._scan = sc
            journal.warning(self.name, "relevé de la carte Zigbee : délai dépassé")
        return sc

    def _map_received(self, data: dict):
        if data.get("status") == "error":
            err = str(data.get("error") or "erreur inconnue")
            with self._lock:
                self._scan = {"state": "failed", "started": self._scan["started"],
                              "error": f"Zigbee2MQTT : {err}", "map_id": None}
            journal.warning(self.name, f"relevé de la carte Zigbee refusé : {err}")
            return
        value = (data.get("data") or {}).get("value")
        if not isinstance(value, dict):
            return                       # autre format (graphviz...) : pas pour nous
        compact = compact_map(value)
        conn = db.get_conn()
        mid = conn.execute("INSERT INTO zigbee_maps(connector_id, ts, data) VALUES(?,?,?)",
                           (self.id, int(time.time()), json.dumps(compact))).lastrowid
        conn.execute("DELETE FROM zigbee_maps WHERE connector_id=? AND id NOT IN "
                     "(SELECT id FROM zigbee_maps WHERE connector_id=? "
                     "ORDER BY ts DESC, id DESC LIMIT ?)", (self.id, self.id, MAPS_KEEP))
        conn.commit()
        with self._lock:
            self._scan = {"state": "ok", "started": self._scan["started"],
                          "error": "", "map_id": mid}
        journal.info(self.name, f"carte du réseau Zigbee relevée : "
                                f"{len(compact['nodes'])} nœuds, {len(compact['links'])} liens")

    def remove_device(self, ieee: str, force: bool = False) -> bool:
        return self._request("device/remove", {"id": ieee, "force": bool(force)})

    def network_status(self) -> dict:
        """État du réseau pour la fenêtre « Réseau Zigbee » de l'admin."""
        info = self._bridge_info
        left = 0
        if info.get("permit_join"):
            end = float(info.get("permit_join_end") or 0) / 1000
            left = max(0, int(end - time.time())) if end else PERMIT_MAX_S
        with self._lock:
            devices = [d | self._device_live(d["name"]) for d in
                       sorted(self._z_devices, key=lambda d: d["name"].lower())]
            events = list(self._events)
            entities: dict[str, int] = {}
            for desc in self._discovered.values():
                ie = desc["meta"].get("ieee", "")
                entities[ie] = entities.get(ie, 0) + 1
        return {
            "broker_connected": self.broker_connected,
            "bridge": self._bridge_state,
            "version": info.get("version", ""),
            "coordinator": info.get("coordinator", ""),
            "channel": info.get("channel", ""),
            "permit_join": bool(info.get("permit_join")) and left > 0,
            "permit_left_s": left,
            "last_seen_enabled": bool(info.get("last_seen")),
            "availability_enabled": bool(info.get("availability")),
            "devices": [d | {"entities": entities.get(d["ieee"], 0)} for d in devices],
            "events": events,
            "scan": self.scan_state(),
        }

    # ------------------------------------------------------ annonces
    def _accept(self, cfg: dict, component: str) -> bool:
        if self._origin(cfg) != "Zigbee2MQTT" or component not in COMPONENTS:
            return False
        if cfg.get("entity_category") == "config" or cfg.get("enabled_by_default") is False:
            return False        # paramétrage d'appareil, entités masquées
        ids = (cfg.get("device") or {}).get("identifiers") or [""]
        first = ids[0] if isinstance(ids, list) else ids
        if str(first).startswith("zigbee2mqtt_bridge"):
            return False        # la passerelle elle-même (version, redémarrage...)
        topic = cfg.get("state_topic") or cfg.get("command_topic") or ""
        return topic.startswith(self._bt + "/")

    def _describe(self, cfg: dict, parts: list[str]) -> list[dict]:
        desc = super()._describe(cfg, parts)[0]
        component, meta = parts[1], desc["meta"]
        dev = cfg.get("device") or {}
        friendly = dev.get("name") or desc["external_id"]
        ids = dev.get("identifiers") or [""]
        meta["ieee"] = str(ids[0] if isinstance(ids, list) else ids
                           ).replace("zigbee2mqtt_", "")
        # Nom : « <appareil> - <grandeur> ». Zigbee2MQTT ne nomme pas l'entité
        # principale d'un appareil (ampoule, prise) et laisse à Home Assistant
        # le soin de nommer les autres d'après leur classe : on repart de
        # l'identifiant d'objet, dernier segment du topic d'annonce.
        obj = parts[-2] if len(parts) >= 5 else ""
        endpoint = re.sub(r"^(light|switch|cover)_?", "", obj) if component in (
            "light", "switch", "cover") else None
        if endpoint is not None:
            label = endpoint                  # « l1 », « left »… ou rien
        else:
            label = LABELS.get(obj) or cfg.get("name") or obj.replace("_", " ").capitalize()
        desc["name"] = f"{friendly} - {label}" if label else friendly
        desc["room"] = friendly

        if component == "event":
            meta["z2m"] = "event"
            return [desc]
        if component == "cover":
            meta["z2m"] = "cover"
            m = re.search(r'"(\w+)"', cfg.get("set_position_template") or "")
            meta["position_key"] = m.group(1) if m else "position"
            return [desc]
        if component != "light":
            return [desc]

        # ---- ampoule : marche/arrêt + intensité sur le périphérique principal
        meta["z2m"] = "light"
        meta["brightness"] = bool(cfg.get("brightness"))
        meta["brightness_scale"] = int(cfg.get("brightness_scale") or 254)
        desc["dimmable"] = meta["brightness"]
        out = [desc]
        modes = set(cfg.get("supported_color_modes") or [])
        base = {"kind": "actuator", "room": friendly, "dimmable": False}
        link = {k: meta[k] for k in ("component", "state_topic", "command_topic", "ieee")}
        if "color_temp" in modes:
            # Zigbee compte en mireds (10^6 / K) ; l'échelle est en kelvins,
            # arrondie à la centaine : c'est l'unité des emballages d'ampoules.
            lo = int(cfg.get("min_mireds") or 153)
            hi = int(cfg.get("max_mireds") or 500)
            kmin = int(-(-1e6 / hi // 100) * 100)      # arrondi supérieur
            kmax = int(1e6 / lo // 100 * 100)          # arrondi inférieur
            stops = [{"value": k, "label": lbl} for k, lbl in (
                (kmin, "Chaud"), (2700, "2700"), (4000, "Neutre"),
                (5000, "5000"), (kmax, "Froid")) if kmin <= k <= kmax]
            stops = list({s["value"]: s for s in stops}.values())
            out.append(base | {
                "external_id": desc["external_id"] + "#color_temp",
                "name": f"{desc['name']} - Blanc", "unit": "K",
                "meta": link | {"z2m": "color_temp"},
                "scale": {"name": f"Zigbee - Blanc {kmin}-{kmax} K", "unit": "K",
                          "vmin": kmin, "vmax": kmax, "step": 100,
                          "toggle_click": 0, "stops": stops if len(stops) >= 2 else []}})
        if modes & {"xy", "hs"}:
            out.append(base | {
                "external_id": desc["external_id"] + "#hue",
                "name": f"{desc['name']} - Teinte", "unit": "°",
                "meta": link | {"z2m": "hue"},
                "scale": {"name": "Zigbee - Teinte", "unit": "°",
                          "vmin": 0, "vmax": 359, "step": 1, "toggle_click": 0,
                          "stops": [{"value": v, "label": lbl} for v, lbl in HUE_STOPS]}})
        return out

    # ------------------------------------------------------- lecture
    def _value_of(self, meta: dict, payload: str):
        kind = meta.get("z2m")
        if kind in ("light", "color_temp", "hue", "cover", "event"):
            try:
                data = json.loads(payload)
            except ValueError:
                return None
            if not isinstance(data, dict):
                return None
            if kind == "light":
                state = data.get("state")
                if state is None:
                    return None
                on = _same(state, "ON")
                if not meta.get("brightness"):
                    return "on" if on else "off"
                if not on:
                    return 0
                b = data.get("brightness")
                if b is None:
                    return 100
                # Jamais 0 pour une ampoule allumée, même au minimum.
                return max(1, round(float(b) * 100 / (meta.get("brightness_scale") or 254)))
            if kind == "color_temp":
                mired = data.get("color_temp")
                return round(1e6 / float(mired)) if mired else None
            if kind == "hue":
                color = data.get("color")
                if not isinstance(color, dict):
                    return None
                if color.get("hue") is not None:
                    return round(float(color["hue"]))
                if color.get("x") is not None and color.get("y") is not None:
                    return xy_to_hue(float(color["x"]), float(color["y"]))
                return None
            if kind == "cover":
                pos = data.get(meta.get("position_key") or "position")
                if pos is not None:
                    return pos
                state = data.get("state")
                return None if state is None else (0 if _same(state, "CLOSE") else 100)
            # event : dernière action d'une télécommande / d'un bouton. Elle
            # n'est présente que dans le message qui la porte.
            return data.get("action") or "—"
        v = super()._value_of(meta, payload)
        if v is None:
            return None
        # Prises et capteurs binaires : `payload_on`/`payload_off` valent aussi
        # pour l'état (ON/OFF, ou true/false JSON — et « contact » est inversé :
        # c'est l'annonce qui dit quelle valeur signifie « actif »).
        if meta.get("component") in ("switch", "binary_sensor"):
            if _same(v, meta.get("payload_on", "ON")):
                return "on"
            if _same(v, meta.get("payload_off", "OFF")):
                return "off"
        return v

    # ------------------------------------------------------ pilotage
    def set_value(self, device: dict, value: str) -> bool:
        meta = self._live_meta(device)
        kind = meta.get("z2m")
        if kind not in ("light", "color_temp", "hue", "cover"):
            return super().set_value(device, value)   # prise : ON/OFF brut
        topic = meta.get("command_topic") or ""
        if not self._client or not topic:
            self.last_error = ("client MQTT indisponible" if not self._client
                               else "pas de topic de commande pour ce périphérique")
            journal.error(self.name, f"{self.last_error} ('{device['name']}')")
            return False
        v = value.strip().lower()
        n = _num(v)
        if kind == "light":
            if v in ("on", "off"):
                body = {"state": v.upper()}
            elif n is None:
                self.last_error = f"valeur « {value} » non comprise"
                return False
            elif n <= 0:
                body = {"state": "OFF"}
            elif not meta.get("brightness"):
                body = {"state": "ON"}
            else:
                scale = meta.get("brightness_scale") or 254
                body = {"state": "ON",
                        "brightness": max(1, min(scale, round(n * scale / 100)))}
        elif kind == "cover":
            if v in ("on", "off"):
                body = {"state": "OPEN" if v == "on" else "CLOSE"}
            elif n is None:
                self.last_error = f"valeur « {value} » non comprise"
                return False
            else:
                topic = meta.get("set_position_topic") or topic
                body = {meta.get("position_key") or "position":
                        max(0, min(100, round(n)))}
        else:
            if n is None or n < 0:
                # Ni marche ni arrêt ici : c'est le périphérique principal de
                # l'ampoule qui allume et éteint.
                self.last_error = "ce réglage attend une valeur numérique"
                return False
            if kind == "color_temp":
                body = {"color_temp": round(1e6 / max(n, 1000))}
            else:
                body = {"color": {"hue": round(n) % 360, "saturation": 100}}
        self._client.publish(topic, json.dumps(body))
        journal.info(self.name, f"pilotage '{device['name']}' -> {json.dumps(body)}")
        return True

    # ---------------------------------------------------- diagnostic
    def diagnose(self, device: dict) -> dict:
        diag = super().diagnose(device)
        diag["title"] = "Diagnostic Zigbee (MQTT)"
        meta = self._live_meta(device)
        diag["rows"].insert(1, ("Zigbee2MQTT",
                                {"online": "en ligne", "offline": "HORS LIGNE"}.get(
                                    self._bridge_state or "", "état inconnu")
                                + (f" — adresse {meta['ieee']}" if meta.get("ieee") else "")))
        if self.broker_connected and self._bridge_state != "online":
            diag["notes"].insert(0, "Zigbee2MQTT ne répond pas sur le broker : le "
                                    "service est arrêté ou n'a pas pu ouvrir le "
                                    "dongle (« journalctl -u zigbee2mqtt -n 30 »).")
        return diag
