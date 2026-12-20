"""Moteur de scénarios DomoPi.

Un scénario = déclencheurs (arbre ET/OU) -> condition (arbre ET/OU, vide =
toujours vraie) -> actions exécutées dans l'ordre. Tout est décrit par une
définition JSON (table ``scenarios``, colonne ``definition``) validée par
:func:`validate` : aucun comportement n'est codé en dur.

Données manipulées
------------------
Les scénarios lisent et écrivent des **périphériques** (par id, robustes aux
renommages). Les « données du système » demandées par la spécification —
mode, état armé de l'alarme, demandes manuelles (boutons), sorties calculées —
sont des **périphériques virtuels sans formule** : états réglables à la main,
affichables en tuile, pilotables depuis le téléphone, et modifiables par une
action de scénario. Un bouton à 8 niveaux est une sortie virtuelle munie d'une
échelle à 8 boutons.

Exécution
---------
Le moteur tourne dans **son propre thread** (`start()`), à la seconde, et se
réveille aussitôt qu'un message MQTT arrive (`connectors.base.notify_change`)
ou qu'une commande passe par l'API. Lecture des valeurs à chaque tour :

* périphériques virtuels : ``last_value`` en base ;
* connecteurs à cache local (``Connector.live`` : MQTT, Zigbee) : ``peek()``,
  lecture en mémoire sans journalisation ;
* autres connecteurs (eedomus, Yamaha — HTTP) : ``poll()`` au plus toutes les
  ``scenario_poll_s`` secondes (15 s par défaut), pour ne pas marteler la box.

Sémantique des déclencheurs : chaque déclencheur a un **front** (il « tire »
pendant le tour où l'événement se produit) et un **niveau** (état courant :
au-dessus du seuil, dans la plage horaire…). Un groupe OU tire si l'un de ses
membres tire ; un groupe ET tire si l'un de ses membres tire **et** que tous
les autres sont à leur niveau (ex. « porte ouverte ET entre 22 h et 6 h »).
Aucun front n'est produit au démarrage ni à la modification d'un scénario :
l'état initial est relevé, seul un changement ultérieur déclenche.

Durées
------
Une action sur un périphérique peut avoir une durée (fixe, calculée par
formule, ou valeur d'un périphérique — ex. bouton de demande dont l'échelle
porte la durée en valeur et le niveau en libellé). L'ancien mode « table
niveau -> durée » est supprimé : il recopiait dans le scénario les niveaux de
l'échelle (deux sources à tenir d'accord) ; ``migrate_table_durations()``
convertit au démarrage les définitions qui l'utilisent encore. À l'échéance, l'**action
inverse** est exécutée. Les échéances vivent dans la table
``scenario_timers`` : elles survivent à un redémarrage (une échéance dépassée
pendant l'arrêt est exécutée dès la reprise), un échec de l'action inverse est
retenté toutes les ``RETRY_S`` secondes, et toute durée est plafonnée
(``max_s`` de l'action, sinon réglage ``scenario_max_duration_s``) — coupure
de sécurité de la prise de recharge.

Un scénario est **en cours** tant que ses actions s'exécutent (pause
comprise) ou qu'il lui reste une échéance. L'arrêter (action « arrêter » d'un
autre scénario, bouton de l'admin, désactivation paramétrée, condition de
maintien devenue fausse) exécute immédiatement ses actions inverses.
"""
from __future__ import annotations

import base64
import json
import math
import os
import queue
import re
import threading
import time

from . import db, formula, journal

TICK_S = 1.0
RETRY_S = 60            # nouvel essai d'une action inverse en échec
MAX_DEPTH = 6           # imbrication des groupes ET/OU
MAX_ITEMS = 40          # membres d'un groupe
MAX_ACTIONS = 50
LOOP_WINDOW_S = 5       # au-delà de LOOP_MAX_STARTS démarrages dans cette
LOOP_MAX_STARTS = 10    # fenêtre, le scénario est désactivé (boucle)
COLORS = ("bleu", "blanc", "rouge")
OPS = ("=", "!=", "<", ">", "<=", ">=")
UNITS = {"s": 1, "min": 60, "h": 3600, "d": 86400}


class ScenarioError(ValueError):
    pass


# =============================================================== valeurs
_ON = {"on", "true", "open", "oui", "yes", "marche"}
_OFF = {"off", "false", "closed", "close", "non", "no", "arret", "arrêt"}


def num(v) -> float | None:
    """Valeur numérique d'un état (on/off -> 1/0), None si non numérique."""
    if v is None:
        return None
    s = str(v).strip().lower()
    if s in _ON:
        return 1.0
    if s in _OFF:
        return 0.0
    try:
        f = float(s.replace(",", "."))
    except ValueError:
        return None
    return f if math.isfinite(f) else None


def is_on(v) -> bool:
    n = num(v)
    return n is not None and n != 0


def compare(a, op: str, b) -> bool:
    """Comparaison numérique si les deux côtés le sont, textuelle sinon."""
    if a is None:
        return False
    na, nb = num(a), num(b)
    if na is not None and nb is not None:
        return {"=": na == nb, "!=": na != nb, "<": na < nb, ">": na > nb,
                "<=": na <= nb, ">=": na >= nb}[op]
    sa, sb = str(a).strip().casefold(), str(b).strip().casefold()
    if op == "=":
        return sa == sb
    if op == "!=":
        return sa != sb
    return False


def tempo_color(v) -> str | None:
    """Couleur Tempo d'une valeur : texte (bleu/blanc/rouge, blue/white/red)
    ou code 1/2/3 (codage EDF). None si illisible."""
    if v is None:
        return None
    s = str(v).strip().casefold()
    for c, alias in (("bleu", "blue"), ("blanc", "white"), ("rouge", "red")):
        if c in s or alias in s:
            return c
    n = num(s)
    if n in (1.0, 2.0, 3.0):
        return COLORS[int(n) - 1]
    return None


def _hm(s) -> int:
    """« HH:MM » -> minutes depuis minuit."""
    m = re.fullmatch(r"\s*(\d{1,2})[:hH](\d{2})\s*", str(s or ""))
    if not m or int(m.group(1)) > 23 or int(m.group(2)) > 59:
        raise ScenarioError(f"heure invalide « {s} » (HH:MM attendu)")
    return int(m.group(1)) * 60 + int(m.group(2))


def in_range(now: float, start: str, end: str, days: list[int]) -> bool:
    """Vrai si `now` (heure locale) est dans la plage [start, end[ — plage
    franchissant minuit admise (22:00 -> 06:00). `days` (0 = lundi) filtre
    sur le jour où la plage a **commencé** ; vide = tous les jours."""
    lt = time.localtime(now)
    t = lt.tm_hour * 60 + lt.tm_min
    a, b = _hm(start), _hm(end)
    if a == b:
        inside, day = True, lt.tm_wday
    elif a < b:
        inside, day = a <= t < b, lt.tm_wday
    else:
        inside = t >= a or t < b
        day = lt.tm_wday if t >= a else (lt.tm_wday - 1) % 7
    return inside and (not days or day in days)


def _midnight(now: float) -> float:
    lt = time.localtime(now)
    return time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday, 0, 0, 0, 0, 0, -1))


# =============================================================== validation
def _device_ids(conn) -> dict[int, dict]:
    return {r["id"]: dict(r) for r in conn.execute(
        "SELECT id, name, connector_id, meta, scale_id FROM devices").fetchall()}


TOR_WORDS = {"on": "on", "1": "on", "true": "on", "marche": "on",
             "off": "off", "0": "off", "false": "off", "arrêt": "off", "arret": "off"}


def _fmt(n: float) -> str:
    return str(int(n)) if float(n).is_integer() else repr(round(n, 6))


def check_value(dev: dict, value, conn=None) -> str:
    """Valeur qu'une action peut envoyer à `dev`, normalisée ; ScenarioError sinon.

    Règle (15/12/2026, cas réel : une prise Zigbee ne s'allumait pas — une
    valeur autre que on/off part telle quelle sur le topic de commande et
    l'appareil l'ignore sans erreur) :
      * échelle à boutons seuls (barre masquée) → une des valeurs des boutons ;
      * autre échelle → nombre entre son minimum et son maximum ;
      * sans échelle → on / off (tout-ou-rien), sauf sortie virtuelle sans
        formule (variable libre : mode, calcul…)."""
    conn = conn or db.get_conn()
    v = str(value).strip()
    name = dev.get("name", "")
    sc = None
    if dev.get("scale_id"):
        sc = conn.execute("SELECT * FROM scales WHERE id=?", (dev["scale_id"],)).fetchone()
    if sc is not None:
        try:
            n = float(v.replace(",", "."))
        except ValueError:
            n = None
        stops = json.loads(sc["stops"] or "[]")
        if stops and sc["hide_slider"]:
            for st in stops:
                if n is not None and abs(float(st["value"]) - n) < 1e-9:
                    return _fmt(n)
            choix = ", ".join(f"{_fmt(float(st['value']))}"
                              + (f" ({st['label']})" if st.get("label") else "") for st in stops)
            raise ScenarioError(f"« {name} » : « {v} » n'est pas un bouton de l'échelle "
                                f"« {sc['name']} » — choisir parmi {choix}")
        if n is None or not sc["vmin"] - 1e-9 <= n <= sc["vmax"] + 1e-9:
            raise ScenarioError(f"« {name} » : valeur numérique entre {_fmt(sc['vmin'])} "
                                f"et {_fmt(sc['vmax'])} attendue (échelle « {sc['name']} »), "
                                f"pas « {v} »")
        return _fmt(n)
    meta = dev.get("meta") or {}
    if isinstance(meta, str):
        try:
            meta = json.loads(meta or "{}")
        except ValueError:
            meta = {}
    if dev.get("connector_id") == db.virtual_connector_id() \
            and not (meta.get("formula") or "").strip():
        if not v:
            raise ScenarioError(f"« {name} » : valeur à envoyer manquante")
        return v
    t = TOR_WORDS.get(v.lower())
    if t is None:
        raise ScenarioError(f"« {name} » : tout-ou-rien — « on » ou « off » attendu, "
                            f"pas « {v} »")
    return t


class _Checker:
    def __init__(self, sid: int | None):
        conn = db.get_conn()
        self.sid = sid
        self.devices = _device_ids(conn)
        self.scenarios = {r["id"] for r in conn.execute("SELECT id FROM scenarios")}
        self.vid = db.virtual_connector_id()

    def dev(self, v, what: str) -> int:
        try:
            i = int(v)
        except (TypeError, ValueError):
            raise ScenarioError(f"{what} : périphérique à choisir")
        if i not in self.devices:
            raise ScenarioError(f"{what} : périphérique inconnu (id {v})")
        return i

    def writable(self, v, what: str) -> int:
        """Sortie virtuelle sans formule (mode, armement, demande, calcul)."""
        i = self.dev(v, what)
        d = self.devices[i]
        try:
            f = (json.loads(d["meta"] or "{}").get("formula") or "").strip()
        except ValueError:
            f = ""
        if d["connector_id"] != self.vid or f:
            raise ScenarioError(f"{what} : « {d['name']} » n'est pas une sortie "
                                "virtuelle sans formule")
        return i

    def scen(self, v, what: str) -> int:
        try:
            i = int(v)
        except (TypeError, ValueError):
            raise ScenarioError(f"{what} : scénario à choisir")
        if i not in self.scenarios and i != self.sid:
            raise ScenarioError(f"{what} : scénario inconnu (id {v})")
        return i

    @staticmethod
    def number(v, what: str, lo=None, hi=None) -> float:
        n = num(v)
        if n is None or str(v).strip().lower() in _ON | _OFF:
            raise ScenarioError(f"{what} : nombre attendu")
        if (lo is not None and n < lo) or (hi is not None and n > hi):
            raise ScenarioError(f"{what} : entre {lo} et {hi}")
        return n

    @staticmethod
    def days(v) -> list[int]:
        out = sorted({int(d) for d in (v or []) if str(d).isdigit() and 0 <= int(d) <= 6})
        return [] if len(out) == 7 else out

    def group(self, g, leaf, what: str, depth=0) -> dict:
        if depth > MAX_DEPTH:
            raise ScenarioError(f"{what} : imbrication trop profonde ({MAX_DEPTH} max)")
        if not isinstance(g, dict):
            raise ScenarioError(f"{what} : groupe invalide")
        op = g.get("op", "and")
        if op not in ("and", "or"):
            raise ScenarioError(f"{what} : opérateur ET/OU invalide")
        items = g.get("items") or []
        if not isinstance(items, list) or len(items) > MAX_ITEMS:
            raise ScenarioError(f"{what} : {MAX_ITEMS} éléments au plus par groupe")
        out = []
        for i, it in enumerate(items):
            if isinstance(it, dict) and "items" in it:
                sub = self.group(it, leaf, what, depth + 1)
                if sub["items"]:                # groupe imbriqué vide : élagué
                    out.append(sub)
            else:
                out.append(leaf(it, f"{what} n°{i + 1}"))
        return {"op": op, "items": out}

    # ------------------------------------------------------- déclencheurs
    def trigger(self, t, what) -> dict:
        if not isinstance(t, dict):
            raise ScenarioError(f"{what} : invalide")
        k = t.get("type")
        if k == "threshold":
            d = t.get("direction", "up")
            if d not in ("up", "down", "both"):
                raise ScenarioError(f"{what} : sens de franchissement invalide")
            return {"type": k, "device": self.dev(t.get("device"), what),
                    "value": self.number(t.get("value"), f"{what} (seuil)"),
                    "direction": d,
                    "hysteresis": self.number(t.get("hysteresis") or 0,
                                              f"{what} (hystérésis)", 0)}
        if k == "state":
            e = t.get("edge", "rising")
            if e not in ("rising", "falling", "both"):
                raise ScenarioError(f"{what} : front invalide")
            return {"type": k, "device": self.dev(t.get("device"), what), "edge": e}
        if k == "value":
            op = t.get("op", "=")
            if op not in OPS:
                raise ScenarioError(f"{what} : opérateur invalide")
            v = str(t.get("value", "")).strip()
            if not v:
                raise ScenarioError(f"{what} : valeur à préciser")
            return {"type": k, "device": self.dev(t.get("device"), what),
                    "op": op, "value": v}
        if k == "intrusion":
            devs = [self.dev(d, what) for d in (t.get("devices") or [])]
            if not devs:
                raise ScenarioError(f"{what} : choisir au moins un détecteur")
            return {"type": k, "devices": sorted(set(devs))}
        if k == "sequence":
            steps = [str(s).strip() for s in (t.get("steps") or []) if str(s).strip()]
            if not 1 <= len(steps) <= 10:
                raise ScenarioError(f"{what} : séquence de 1 à 10 appuis")
            return {"type": k, "device": self.dev(t.get("device"), what),
                    "steps": steps,
                    "timeout_s": self.number(t.get("timeout_s") or 10,
                                             f"{what} (délai entre appuis)", 1, 600)}
        if k == "schedule":
            m = t.get("mode", "daily")
            if m == "at":
                at = str(t.get("at") or "")
                try:
                    time.strptime(at, "%Y-%m-%dT%H:%M")
                except ValueError:
                    raise ScenarioError(f"{what} : date et heure invalides")
                return {"type": k, "mode": m, "at": at}
            if m == "daily":
                _hm(t.get("time"))
                return {"type": k, "mode": m, "time": t["time"].strip(),
                        "days": self.days(t.get("days"))}
            if m == "range":
                _hm(t.get("start")), _hm(t.get("end"))
                return {"type": k, "mode": m, "start": t["start"].strip(),
                        "end": t["end"].strip(), "days": self.days(t.get("days"))}
            raise ScenarioError(f"{what} : type de calendrier invalide")
        if k == "tempo":
            return self.tempo(t, what) | {"type": k}
        if k == "periodic":
            u = t.get("unit", "min")
            if u not in UNITS:
                raise ScenarioError(f"{what} : unité invalide")
            every = self.number(t.get("every"), f"{what} (période)", 1)
            if every * UNITS[u] < 1:
                raise ScenarioError(f"{what} : période d'au moins 1 s")
            return {"type": k, "every": every, "unit": u}
        if k == "manual":
            return {"type": k, "device": self.writable(t.get("device"), what)}
        raise ScenarioError(f"{what} : type de déclencheur inconnu « {k} »")

    def tempo(self, t, what) -> dict:
        day = t.get("day", "today")
        if day not in ("today", "tomorrow"):
            raise ScenarioError(f"{what} : jour Tempo invalide")
        cols = [c for c in COLORS if c in (t.get("colors") or [])]
        if not cols:
            raise ScenarioError(f"{what} : choisir au moins une couleur Tempo")
        return {"day": day, "colors": cols}

    # ------------------------------------------------------- conditions
    def cond(self, c, what) -> dict:
        if not isinstance(c, dict):
            raise ScenarioError(f"{what} : invalide")
        k = c.get("type")
        if k == "device":
            op = c.get("op", "=")
            if op not in OPS:
                raise ScenarioError(f"{what} : opérateur invalide")
            return {"type": k, "device": self.dev(c.get("device"), what), "op": op,
                    "value": str(c.get("value", "")).strip(),
                    "for_s": self.number(c.get("for_s") or 0,
                                         f"{what} (depuis au moins)", 0, 7 * 86400)}
        if k == "scenario":
            st = c.get("state", "running")
            if st not in ("running", "idle", "enabled", "disabled"):
                raise ScenarioError(f"{what} : état de scénario invalide")
            return {"type": k, "scenario": self.scen(c.get("scenario"), what),
                    "state": st}
        if k == "time":
            _hm(c.get("start")), _hm(c.get("end"))
            return {"type": k, "start": c["start"].strip(), "end": c["end"].strip(),
                    "days": self.days(c.get("days"))}
        if k == "tempo":
            return self.tempo(c, what) | {"type": k}
        raise ScenarioError(f"{what} : type de condition inconnu « {k} »")

    # ------------------------------------------------------- actions
    def duration(self, d, what, allow_none=True) -> dict | None:
        if not d or (isinstance(d, dict) and d.get("mode") in (None, "", "none")):
            if allow_none:
                return None
            raise ScenarioError(f"{what} : durée à préciser")
        if not isinstance(d, dict):
            raise ScenarioError(f"{what} : durée invalide")
        u = d.get("unit", "s")
        if u not in UNITS:
            raise ScenarioError(f"{what} : unité de durée invalide")
        m = d.get("mode")
        if m == "fixed":
            return {"mode": m, "value": self.number(d.get("value"), f"{what} (durée)", 0),
                    "unit": u}
        if m == "formula":
            text = str(d.get("expr") or "").strip()
            chk = formula.validate(text)
            if not chk["ok"]:
                raise ScenarioError(f"{what} : formule de durée invalide — {chk['error']}")
            return {"mode": m, "expr": text, "unit": u}
        if m == "device":
            # durée = valeur d'un périphérique (ex. bouton de demande dont
            # l'échelle porte la durée en valeur et le niveau en libellé :
            # une seule source, pas de table à tenir d'accord avec l'échelle)
            return {"mode": m, "device": self.dev(d.get("device"), f"{what} (durée lue)"),
                    "unit": u}
        if m == "table":
            raise ScenarioError(f"{what} : la durée « table niveau → durée » n'existe "
                                "plus — mettre la durée en valeur des boutons de l'échelle "
                                "et choisir « valeur d'un périphérique »")
        raise ScenarioError(f"{what} : type de durée invalide")

    def action(self, a, what) -> dict:
        if not isinstance(a, dict):
            raise ScenarioError(f"{what} : invalide")
        k = a.get("type")
        if k == "device":
            v = str(a.get("value", "")).strip()
            if not v:
                raise ScenarioError(f"{what} : valeur à envoyer manquante")
            did = self.dev(a.get("device"), what)
            try:
                v = check_value(self.devices[did], v)
            except ScenarioError as exc:
                raise ScenarioError(f"{what} : {exc}")
            out = {"type": k, "device": did, "value": v,
                   "duration": self.duration(a.get("duration"), what)}
            if out["duration"]:
                inv = str(a.get("inverse", "")).strip()
                if inv != "@prev":
                    try:
                        inv = check_value(self.devices[did], inv or "off")
                    except ScenarioError as exc:
                        raise ScenarioError(f"{what} (action de fin) : {exc}")
                out["inverse"] = inv
                out["wait"] = bool(a.get("wait"))
                mx = a.get("max_s")
                out["max_s"] = (self.number(mx, f"{what} (durée maximale)", 1)
                                if mx not in (None, "") else None)
            return out
        if k == "formula":
            text = str(a.get("expr") or "").strip()
            chk = formula.validate(text)
            if not chk["ok"]:
                raise ScenarioError(f"{what} : formule invalide — {chk['error']}")
            return {"type": k, "expr": text,
                    "device": self.writable(a.get("device"), f"{what} (sortie calculée)")}
        if k == "scenario":
            do = a.get("do", "start")
            if do not in ("start", "stop", "enable", "disable"):
                raise ScenarioError(f"{what} : opération sur scénario invalide")
            target = self.scen(a.get("scenario"), what)
            if target == self.sid and do in ("start", "enable"):
                raise ScenarioError(f"{what} : un scénario ne peut pas se lancer lui-même")
            return {"type": k, "do": do, "scenario": target}
        if k == "notify":
            msg = str(a.get("message") or "").strip()
            if not msg:
                raise ScenarioError(f"{what} : message vide")
            return {"type": k, "message": msg[:500],
                    "title": str(a.get("title") or "").strip()[:80]}
        if k == "pause":
            return {"type": k,
                    "duration": self.duration(a.get("duration"), what, allow_none=False)}
        raise ScenarioError(f"{what} : type d'action inconnu « {k} »")


def validate(defn, sid: int | None = None) -> dict:
    """Définition JSON -> forme canonique ; ScenarioError si invalide."""
    if isinstance(defn, str):
        try:
            defn = json.loads(defn or "{}")
        except ValueError:
            raise ScenarioError("définition illisible (JSON)")
    if not isinstance(defn, dict):
        raise ScenarioError("définition invalide")
    ck = _Checker(sid)
    acts = defn.get("actions") or []
    if not isinstance(acts, list) or len(acts) > MAX_ACTIONS:
        raise ScenarioError(f"{MAX_ACTIONS} actions au plus")
    o = defn.get("options") or {}
    rt = o.get("retrigger", "ignore")
    if rt not in ("ignore", "restart", "queue"):
        raise ScenarioError("comportement en cas de redéclenchement invalide")
    return {
        "triggers": ck.group(defn.get("triggers") or {"op": "or", "items": []},
                             ck.trigger, "Déclencheur"),
        "condition": ck.group(defn.get("condition") or {"op": "and", "items": []},
                              ck.cond, "Condition"),
        "actions": [ck.action(a, f"Action n°{i + 1}") for i, a in enumerate(acts)],
        "options": {"retrigger": rt, "stop_on_disable": bool(o.get("stop_on_disable")),
                    "hold": bool(o.get("hold"))},
    }


def _walk(group):
    for it in group.get("items", []):
        if "items" in it:
            yield from _walk(it)
        else:
            yield it


def referenced_devices(defn: dict) -> set[int]:
    out: set[int] = set()
    for t in list(_walk(defn["triggers"])) + list(_walk(defn["condition"])):
        if "device" in t:
            out.add(t["device"])
        out.update(t.get("devices", []))
    for a in defn["actions"]:
        dur = a.get("duration") or {}
        if dur.get("mode") == "device":
            out.add(dur["device"])
    return out


def dependents(device_id: int) -> list[str]:
    """Noms des scénarios qui utilisent ce périphérique."""
    out = []
    for r in db.get_conn().execute("SELECT name, definition FROM scenarios"):
        try:
            d = json.loads(r["definition"])
            if device_id in referenced_devices(d) or any(
                    a.get("device") == device_id for a in d.get("actions", [])):
                out.append(r["name"])
        except (ValueError, KeyError, TypeError, AttributeError):
            continue
    return out


# =============================================================== moteur
class _Run:
    """Exécution en cours des actions d'un scénario."""

    def __init__(self, sc: dict, cause: str, now: float):
        self.sid = sc["id"]
        self.name = sc["name"]
        self.actions = sc["def"]["actions"]   # copie figée : une modification
        self.pc = 0                            # du scénario n'altère pas le run
        self.wait_until = 0.0
        self.cause = cause
        self.started = now
        self.trigger: list[int] = []           # périphériques déclencheurs


class Engine:
    def __init__(self, clock=time.time):
        self.clock = clock
        self.scen: dict[int, dict] = {}       # id -> {id,name,enabled,def}
        self.tstate: dict[tuple, dict] = {}   # (sid, chemin) -> état du déclencheur
        self._fired: list[int] = []           # périphériques déclencheurs du tour
        self.runs: dict[int, _Run] = {}
        self.queued: dict[int, str] = {}      # sid -> cause (file d'attente d'1)
        self.cur: dict[int, str | None] = {}  # périphérique -> valeur courante
        self.since: dict[int, float] = {}     # périphérique -> date du dernier changement
        self.seq: dict[int, int | None] = {}  # périphérique -> n° de message (MQTT)
        self.prev_tick: float | None = None
        self.last_slow = 0.0
        self.last: dict[int, dict] = {}       # sid -> {start, end, cause, error}
        self.starts: dict[int, list] = {}     # sid -> dates des derniers démarrages
        self.cmds: queue.Queue = queue.Queue()
        self.wake = threading.Event()
        self._status: dict = {}
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._stop = False
        self._fcache: dict = {}

    # ------------------------------------------------------- pilotage
    def start(self):
        if self._thread:
            return
        from .connectors import base
        base.on_change(self.wake.set)
        self._thread = threading.Thread(target=self._loop, name="scenarios",
                                        daemon=True)
        self._thread.start()

    def _loop(self):
        self.reload()                         # base déjà initialisée au startup
        journal.info("scenarios", f"moteur de scénarios démarré "
                                  f"({len(self.scen)} scénario(s))")
        while not self._stop:
            try:
                self.tick()
            except Exception as exc:          # le moteur ne doit jamais mourir
                journal.error("scenarios", f"erreur du moteur : {exc!r}")
            time.sleep(0.05)                  # jamais plus de 20 tours/s
            self.wake.wait(TICK_S)
            self.wake.clear()

    def command(self, *cmd):
        """Commande venue de l'API (thread asyncio) : traitée au tour suivant."""
        self.cmds.put(cmd)
        self.wake.set()

    def status(self) -> dict:
        with self._lock:
            return dict(self._status)

    # ------------------------------------------------------- chargement
    def reload(self):
        rows = db.get_conn().execute(
            "SELECT * FROM scenarios ORDER BY sort_order, id").fetchall()
        new: dict[int, dict] = {}
        for r in rows:
            try:
                d = json.loads(r["definition"])
                d = {"triggers": d["triggers"], "condition": d["condition"],
                     "actions": d["actions"], "options": d.get("options", {})}
            except (ValueError, KeyError, TypeError) as exc:
                journal.error("scenarios", f"« {r['name']} » : définition "
                                           f"illisible ({exc}) — ignoré")
                continue
            new[r["id"]] = {"id": r["id"], "name": r["name"],
                            "enabled": bool(r["enabled"]), "def": d,
                            "raw": r["definition"]}
        now = self.clock()
        for sid, old in list(self.scen.items()):
            n = new.get(sid)
            if n is None:
                self.stop(sid, "scénario supprimé", now)
                continue
            if n["raw"] != old["raw"]:          # définition modifiée : les
                for k in [k for k in self.tstate if k[0] == sid]:
                    del self.tstate[k]          # déclencheurs repartent à zéro
            if old["enabled"] and not n["enabled"]:
                self.queued.pop(sid, None)
                if n["def"]["options"].get("stop_on_disable"):
                    self.stop(sid, "scénario désactivé", now)
        self.scen = new
        # échéances orphelines (scénario supprimé hors moteur, restauration)
        for r in db.get_conn().execute("SELECT DISTINCT scenario_id FROM scenario_timers"):
            if r["scenario_id"] not in self.scen:
                self.stop(r["scenario_id"], "scénario supprimé", now)

    # ------------------------------------------------------- lecture
    def _read_values(self, now: float):
        ids: set[int] = set()
        for sc in self.scen.values():
            ids |= referenced_devices(sc["def"])
        for k in ("tempo_today_device", "tempo_tomorrow_device"):
            v = db.get_setting(k, "") or ""
            if v.isdigit():
                ids.add(int(v))
        if not ids:
            return
        conn = db.get_conn()
        q = ",".join("?" * len(ids))
        rows = [dict(r) | {"meta": json.loads(r["meta"] or "{}")} for r in conn.execute(
            f"SELECT d.*, c.type AS ctype FROM devices d JOIN connectors c "
            f"ON c.id=d.connector_id WHERE d.id IN ({q})", list(ids)).fetchall()]
        slow_due = now - self.last_slow >= max(5, int(db.get_setting("scenario_poll_s", "15") or 15))
        by_conn: dict[int, list] = {}
        fresh: dict[int, str | None] = {}
        for d in rows:
            fresh[d["id"]] = d["last_value"]
            if d["ctype"] != "virtual":
                by_conn.setdefault(d["connector_id"], []).append(d)
        from . import poller
        polled_slow = False
        for cid, devs in by_conn.items():
            inst = poller.get_instance(cid)
            if inst is None:
                continue
            try:
                if getattr(inst, "live", False):
                    vals = inst.peek(devs)
                    for d in devs:
                        self.seq[d["id"]] = inst.event_seq(d)
                elif slow_due:
                    polled_slow = True
                    vals = inst.poll(devs)
                else:
                    continue
            except Exception as exc:
                journal.debug("scenarios", f"lecture du connecteur {cid} en échec : {exc}")
                continue
            for d in devs:
                v = vals.get(d["external_id"])
                if v is not None:
                    fresh[d["id"]] = str(v)
        if polled_slow or slow_due:
            self.last_slow = now
        for did, v in fresh.items():
            if did not in self.cur:
                self.since[did] = 0.0          # inconnu avant le démarrage : stable
            elif self.cur[did] != v:
                self.since[did] = now
            self.cur[did] = v

    def value(self, did: int):
        if did not in self.cur:
            r = db.get_conn().execute("SELECT last_value FROM devices WHERE id=?",
                                      (did,)).fetchone()
            return r["last_value"] if r else None
        return self.cur[did]

    def read_now(self, did: int):
        """Valeur courante lue au contrôleur (inverse « valeur précédente » d'un
        périphérique que le moteur ne surveille pas) ; repli sur la base."""
        if did in self.cur:
            return self.cur[did]
        dev = self._device(did)
        if dev is None:
            return None
        if dev["connector_id"] != db.virtual_connector_id():
            from . import poller
            inst = poller.get_instance(dev["connector_id"])
            try:
                v = inst.peek([dev]).get(dev["external_id"]) if inst else None
            except Exception:
                v = None
            if v is not None:
                return str(v)
        return dev["last_value"]

    def tempo(self, day: str):
        did = db.get_setting(f"tempo_{day}_device", "") or ""
        return tempo_color(self.value(int(did))) if did.isdigit() else None

    # ------------------------------------------------------- déclencheurs
    def _eval_group(self, sid, g, path, now) -> tuple[bool, bool]:
        res = [self._eval_group(sid, it, path + (i,), now) if "items" in it
               else self._eval_trigger(sid, it, path + (i,), now)
               for i, it in enumerate(g["items"])]
        if not res:
            return False, False
        fired = [f for f, _ in res]
        levels = [lv for _, lv in res]
        if g["op"] == "or":
            return any(fired), any(levels)
        return (any(fired) and all(f or lv for f, lv in res)), all(levels)

    def _eval_trigger(self, sid, t, path, now) -> tuple[bool, bool]:
        fired, level = self._eval_trigger1(sid, t, path, now)
        if fired:
            # mémorise le(s) périphérique(s) à l'origine du déclenchement,
            # pour la balise {déclencheur} des notifications
            st = self.tstate.get((sid, path)) or {}
            ids = st.get("hit") if t["type"] == "intrusion" else (
                [t["device"]] if "device" in t else [])
            for did in ids or []:
                if did not in self._fired:
                    self._fired.append(did)
        return fired, level

    def _eval_trigger1(self, sid, t, path, now) -> tuple[bool, bool]:
        key = (sid, path)
        st = self.tstate.get(key)
        first = st is None
        if first:
            st = self.tstate[key] = {}
        k = t["type"]
        prev_tick = self.prev_tick if self.prev_tick is not None else now

        if k in ("threshold", "state", "value", "manual"):
            did = t["device"]
            v = self.cur.get(did)
            if v is None or (k == "threshold" and num(v) is None):
                # valeur pas encore connue (message MQTT retenu pas encore
                # reçu…) : la première valeur lue sera l'état initial, sans front
                if first:
                    del self.tstate[key]
                return False, False
            if k == "threshold":
                n, s, h = num(v), t["value"], t["hysteresis"]
                above, below = n > s, n < s
                fired = False
                if first:
                    st["up"], st["down"] = not above, not below   # réarmements
                else:
                    if above and st["up"]:
                        st["up"] = False
                        fired = t["direction"] in ("up", "both")
                    if below and st["down"]:
                        st["down"] = False
                        fired = fired or t["direction"] in ("down", "both")
                # hystérésis : il faut repasser sous seuil - h (resp. au-dessus de
                # seuil + h) pour qu'un nouveau franchissement compte
                if n <= s - h:
                    st["up"] = True
                if n >= s + h:
                    st["down"] = True
                level = {"up": above, "down": below, "both": True}[t["direction"]]
                return fired, level
            if k == "state" or k == "manual":
                on = is_on(v)
                fired = False
                stamp = self.since.get(did)
                if k == "manual":
                    # nouvelle demande : passage à « demandé », ou changement de
                    # valeur depuis le dernier tour — couvre la demande remise
                    # à zéro par le scénario puis re-pressée dans la seconde
                    fired = not first and on and (not st.get("on")
                                                  or stamp != st.get("stamp"))
                elif not first and on != st.get("on"):
                    fired = (t["edge"] == "both" or (on and t["edge"] == "rising")
                             or (not on and t["edge"] == "falling"))
                st["on"], st["stamp"] = on, stamp
                level = (on if k == "manual" or t["edge"] == "rising"
                         else (not on if t["edge"] == "falling" else True))
                return fired, level
            # value : front d'entrée dans la comparaison, ou — pour un
            # périphérique à événements (télécommande) — chaque nouveau message
            ok = compare(v, t["op"], t["value"])
            seq = self.seq.get(did)
            fired = False
            if not first:
                if seq is not None and st.get("seq") is not None and seq != st["seq"]:
                    fired = ok
                elif ok and not st.get("ok"):
                    fired = True
            st["ok"], st["seq"] = ok, seq
            return fired, ok

        if k == "intrusion":
            fired, level = False, False
            ons = st.setdefault("on", {})
            hit = st["hit"] = []
            for did in t["devices"]:
                v = self.cur.get(did)
                if v is None:
                    continue
                on = is_on(v)
                if not first and on and ons.get(did) is False:
                    fired = True
                    hit.append(did)
                ons[did] = on
                level = level or on
            return fired, level

        if k == "sequence":
            did = t["device"]
            v = self.cur.get(did)
            seq = self.seq.get(did)
            new = (seq is not None and st.get("seq") is not None and seq != st["seq"]) \
                or (seq is None and v != st.get("v"))
            st["seq"], st["v"] = seq, v
            if first or not new or v in (None, "", "—"):
                return False, False
            idx = st.get("idx", 0)
            if idx and now - st.get("t", 0) > t["timeout_s"]:
                idx = 0
            steps = [s.casefold() for s in t["steps"]]
            val = str(v).strip().casefold()
            if val == steps[idx]:
                idx += 1
            elif val == steps[0]:
                idx = 1
            else:
                idx = 0
            st["t"] = now
            if idx == len(steps):
                st["idx"] = 0
                return True, False
            st["idx"] = idx
            return False, False

        if k == "schedule":
            if t["mode"] == "at":
                target = time.mktime(time.strptime(t["at"], "%Y-%m-%dT%H:%M"))
                return (not first and prev_tick < target <= now), False
            if t["mode"] == "daily":
                hm = _hm(t["time"])
                fired = False
                for base in {_midnight(prev_tick), _midnight(now)}:
                    lt = time.localtime(base + 43200)     # midi : jour sans ambiguïté
                    target = time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday,
                                          hm // 60, hm % 60, 0, 0, 0, -1))
                    if (not first and prev_tick < target <= now
                            and (not t["days"] or lt.tm_wday in t["days"])):
                        fired = True
                return fired, False
            inside = in_range(now, t["start"], t["end"], t["days"])
            fired = not first and inside and not st.get("in")
            st["in"] = inside
            return fired, inside

        if k == "tempo":
            ok = self.tempo(t["day"]) in t["colors"]
            fired = not first and ok and not st.get("ok")
            st["ok"] = ok
            return fired, ok

        if k == "periodic":
            period = t["every"] * UNITS[t["unit"]]
            if first or "next" not in st:
                st["next"] = now + period
                return False, True
            if now >= st["next"]:
                # pas de rafale après une interruption : on se recale sur now
                st["next"] = max(st["next"] + period, now + period / 2)
                return True, True
            return False, True
        return False, False

    # ------------------------------------------------------- conditions
    def _cond_group(self, g, now) -> bool:
        res = [self._cond_group(it, now) if "items" in it else self._cond(it, now)
               for it in g["items"]]
        if not res:
            return True                         # condition vide : toujours vraie
        return all(res) if g["op"] == "and" else any(res)

    def _cond(self, c, now) -> bool:
        k = c["type"]
        if k == "device":
            if not compare(self.value(c["device"]), c["op"], c["value"]):
                return False
            return now - self.since.get(c["device"], 0.0) >= c.get("for_s", 0)
        if k == "scenario":
            sc = self.scen.get(c["scenario"])
            st = c["state"]
            if st in ("enabled", "disabled"):
                return bool(sc) and sc["enabled"] == (st == "enabled")
            return self.running(c["scenario"]) == (st == "running")
        if k == "time":
            return in_range(now, c["start"], c["end"], c["days"])
        if k == "tempo":
            return self.tempo(c["day"]) in c["colors"]
        return False

    def condition_ok(self, sid, now) -> bool:
        sc = self.scen.get(sid)
        return bool(sc) and self._cond_group(sc["def"]["condition"], now)

    # ------------------------------------------------------- exécution
    def timers(self, sid=None) -> list:
        q = "SELECT * FROM scenario_timers"
        args: tuple = ()
        if sid is not None:
            q += " WHERE scenario_id=?"
            args = (sid,)
        return [dict(r) for r in db.get_conn().execute(q + " ORDER BY due_ts", args)]

    def running(self, sid) -> bool:
        return sid in self.runs or bool(db.get_conn().execute(
            "SELECT 1 FROM scenario_timers WHERE scenario_id=? LIMIT 1",
            (sid,)).fetchone())

    def request(self, sid, cause, now, force=False, trigger=None) -> str:
        """Demande d'exécution (déclencheur, autre scénario, bouton)."""
        sc = self.scen.get(sid)
        if sc is None:
            return "inconnu"
        if not sc["enabled"]:
            return "désactivé"
        if not force and not self.condition_ok(sid, now):
            journal.debug("scenarios", f"« {sc['name']} » : condition non remplie "
                                       f"({cause})")
            return "condition non remplie"
        if self.running(sid):
            policy = sc["def"]["options"].get("retrigger", "ignore")
            if policy == "ignore":
                journal.debug("scenarios", f"« {sc['name']} » déjà en cours : "
                                           f"redéclenchement ignoré ({cause})")
                return "déjà en cours"
            if policy == "queue":
                self.queued[sid] = cause
                journal.info("scenarios", f"« {sc['name']} » déjà en cours : "
                                          f"mis en attente ({cause})")
                return "mis en attente"
            self.stop(sid, "relancé", now)
        # garde-fou : un scénario qui se redéclenche en boucle (il modifie ce
        # qui le déclenche) est désactivé plutôt que de marteler la carte SD
        hist = [x for x in self.starts.get(sid, []) if now - x < LOOP_WINDOW_S]
        hist.append(now)
        self.starts[sid] = hist
        if len(hist) > LOOP_MAX_STARTS:
            set_enabled(sid, False, self)
            self.starts.pop(sid, None)
            journal.error("scenarios", f"« {sc['name']} » désactivé : plus de "
                                       f"{LOOP_MAX_STARTS} démarrages en {LOOP_WINDOW_S} s "
                                       "(boucle ? il modifie sans doute ce qui le déclenche)")
            notify(sc["name"], "DomoPi — scénario en boucle",
                   f"« {sc['name']} » a été désactivé (redéclenchement en boucle).")
            return "désactivé (boucle)"
        self.runs[sid] = _Run(sc, cause, now)
        self.runs[sid].trigger = list(trigger or [])
        self.last[sid] = {"start": now, "end": None, "cause": cause, "error": ""}
        log = journal.debug if cause.startswith("périodique") else journal.info
        log("scenarios", f"« {sc['name']} » démarré ({cause})")
        self.wake.set()
        return "démarré"

    def stop(self, sid, reason, now):
        """Arrête un scénario : actions restantes abandonnées, actions inverses
        exécutées tout de suite."""
        run = self.runs.pop(sid, None)
        self.queued.pop(sid, None)
        tms = self.timers(sid)
        for tm in tms:
            self._fire_timer(tm, now, final=True)
        if run or tms:
            name = (self.scen.get(sid) or {}).get("name") or (run.name if run else f"#{sid}")
            journal.info("scenarios", f"« {name} » arrêté ({reason})")
            self.last.setdefault(sid, {})["end"] = now

    def _device(self, did):
        r = db.get_conn().execute("SELECT * FROM devices WHERE id=?", (did,)).fetchone()
        return dict(r) | {"meta": json.loads(r["meta"] or "{}")} if r else None

    def send(self, did, value) -> tuple[bool, str]:
        dev = self._device(did)
        if dev is None:
            return False, "périphérique supprimé"
        from . import poller
        try:            # scénario enregistré avant la règle : refus explicite
            value = check_value(dev, value)     # plutôt qu'un ordre ignoré en silence
        except ScenarioError as exc:
            return False, str(exc)
        inst = poller.get_instance(dev["connector_id"])
        if inst is None:
            return False, "connecteur indisponible"
        try:
            ok = inst.set_value(dev, str(value))
        except Exception as exc:
            return False, str(exc)
        if ok:
            self.wake.set()          # tour suivant immédiat : un autre scénario
                                     # peut réagir à cette écriture
            # visible tout de suite par les conditions/déclencheurs suivants
            if dev["connector_id"] == db.virtual_connector_id():
                v = {"on": "1", "off": "0"}.get(str(value).lower(), str(value))
                if self.cur.get(did) != v:
                    self.since[did] = self.clock()
                self.cur[did] = v
            return True, ""
        return False, getattr(inst, "last_error", "") or "échec de la commande"

    def _duration_s(self, spec, sc_name) -> float | None:
        mult = UNITS[spec.get("unit", "s")]
        m = spec["mode"]
        if m == "fixed":
            return spec["value"] * mult
        if m == "formula":
            v = formula.compute(spec["expr"], formula.Resolver(), self._fcache)
            return None if math.isnan(v) else v * mult
        n = num(self.value(spec["device"]))
        if n is None:
            return None
        if m == "device":
            return n * mult
        return None                 # mode inconnu (ancienne « table » non convertie)

    def _exec(self, run: _Run, a: dict, now: float) -> bool:
        """Exécute une action ; False = le run doit attendre (pause, durée)."""
        k = a["type"]
        name = run.name
        if k == "device":
            dur = None
            if a.get("duration"):
                dur = self._duration_s(a["duration"], name)
                if dur is None or dur <= 0:
                    journal.warning("scenarios", f"« {name} » : durée incalculable ou "
                                                 "nulle — action ignorée")
                    return True
                cap = a.get("max_s") or float(db.get_setting(
                    "scenario_max_duration_s", "43200") or 43200)
                if dur > cap:
                    journal.warning("scenarios", f"« {name} » : durée {int(dur)} s "
                                                 f"plafonnée à {int(cap)} s (sécurité)")
                    dur = cap
            prev = self.read_now(a["device"]) if a.get("inverse") == "@prev" else None
            ok, err = self.send(a["device"], a["value"])
            dname = (self._device(a["device"]) or {}).get("name", f"#{a['device']}")
            if not ok:
                journal.error("scenarios", f"« {name} » : « {dname} » ← "
                                           f"{a['value']} en échec : {err}")
                self.last.setdefault(run.sid, {})["error"] = f"{dname} : {err}"
                return True
            journal.debug("scenarios", f"« {name} » : « {dname} » ← {a['value']}")
            if dur:
                inv = a.get("inverse", "off")
                if inv == "@prev":
                    inv = prev if prev not in (None, "", "NaN") else "off"
                conn = db.get_conn()
                # une échéance existante du même scénario sur ce périphérique
                # est remplacée (pas de double coupure)
                conn.execute("DELETE FROM scenario_timers WHERE scenario_id=? "
                             "AND device_id=?", (run.sid, a["device"]))
                conn.execute("INSERT INTO scenario_timers(scenario_id,device_id,value,"
                             "due_ts,label) VALUES(?,?,?,?,?)",
                             (run.sid, a["device"], inv, now + dur,
                              f"{dname} ← {inv}"))
                conn.commit()
                if a.get("wait"):
                    run.wait_until = now + dur
                    return False
            return True
        if k == "formula":
            v = formula.compute(a["expr"], formula.Resolver(), self._fcache)
            ok, err = self.send(a["device"], "NaN" if math.isnan(v) else repr(round(v, 6)))
            if not ok:
                journal.error("scenarios", f"« {name} » : calcul non écrit : {err}")
            return True
        if k == "scenario":
            target = a["scenario"]
            tname = (self.scen.get(target) or {}).get("name", f"#{target}")
            if a["do"] == "start":
                res = self.request(target, f"lancé par « {name} »", now,
                                   trigger=run.trigger)
                journal.debug("scenarios", f"« {name} » : lancement de « {tname} » : {res}")
            elif a["do"] == "stop":
                self.stop(target, f"arrêté par « {name} »", now)
            else:
                set_enabled(target, a["do"] == "enable", self)
                journal.info("scenarios", f"« {name} » : « {tname} » "
                             + ("activé" if a["do"] == "enable" else "désactivé"))
            return True
        if k == "notify":
            trig = ", ".join((self._device(d) or {}).get("name", f"#{d}")
                             for d in run.trigger)
            notify(name, a.get("title") or name,
                   render_message(a["message"], name, trig))
            return True
        if k == "pause":
            d = self._duration_s(a["duration"], name)
            if d is None or d <= 0:
                return True
            run.wait_until = now + d
            return False
        return True

    def _fire_timer(self, tm, now, final=False):
        conn = db.get_conn()
        # Périphérique encore « tenu » par la durée d'un autre scénario (bip
        # court d'une 2e intrusion pendant le bip continu) : l'action de fin ne
        # s'applique pas, c'est l'échéance de l'autre scénario qui conclura.
        if conn.execute("SELECT 1 FROM scenario_timers WHERE device_id=? AND "
                        "scenario_id<>? LIMIT 1",
                        (tm["device_id"], tm["scenario_id"])).fetchone():
            conn.execute("DELETE FROM scenario_timers WHERE id=?", (tm["id"],))
            conn.commit()
            journal.debug("scenarios", f"fin de durée non appliquée (périphérique "
                                       f"tenu par un autre scénario) : {tm['label']}")
            return
        ok, err = self.send(tm["device_id"], tm["value"])
        if ok or err == "périphérique supprimé":
            conn.execute("DELETE FROM scenario_timers WHERE id=?", (tm["id"],))
            conn.commit()
            journal.debug("scenarios", f"fin de durée : {tm['label']}")
            return
        attempts = tm["attempts"] + 1
        conn.execute("UPDATE scenario_timers SET attempts=?, due_ts=? WHERE id=?",
                     (attempts, now + RETRY_S, tm["id"]))
        conn.commit()
        if attempts == 1 or attempts % 10 == 0:
            journal.error("scenarios", f"action de fin « {tm['label']} » en échec "
                                       f"({err}) — nouvel essai toutes les {RETRY_S} s")
            if attempts == 1:
                sc = self.scen.get(tm["scenario_id"]) or {}
                notify(sc.get("name", "DomoPi"), "DomoPi — échec",
                       f"Action de fin en échec : {tm['label']} ({err})")

    # ------------------------------------------------------- tour
    def tick(self, now: float | None = None):
        now = self.clock() if now is None else now
        while True:
            try:
                cmd = self.cmds.get_nowait()
            except queue.Empty:
                break
            if cmd[0] == "reload":
                self.reload()
            elif cmd[0] == "run":
                res = self.request(cmd[1], cmd[3] if len(cmd) > 3 else "demande manuelle",
                                   now, force=cmd[2])
                if cmd[1] in self.scen and res not in ("démarré",):
                    journal.info("scenarios", f"« {self.scen[cmd[1]]['name']} » : "
                                              f"exécution manuelle — {res}")
            elif cmd[0] == "stop":
                self.stop(cmd[1], "arrêt manuel", now)

        self._read_values(now)

        # 1. déclencheurs (tous évalués, même désactivés : les fronts restent à jour)
        for sid, sc in list(self.scen.items()):
            self._fired = []
            fired, _ = self._eval_group(sid, sc["def"]["triggers"], (), now)
            if fired and sc["enabled"]:
                kinds = {t["type"] for t in _walk(sc["def"]["triggers"])}
                cause = "périodique" if kinds == {"periodic"} else "déclencheur"
                self.request(sid, cause, now, trigger=self._fired)
        self._fired = []

        # 2. condition de maintien
        for sid, sc in list(self.scen.items()):
            if sc["def"]["options"].get("hold") and self.running(sid) \
                    and not self.condition_ok(sid, now):
                self.stop(sid, "condition devenue fausse", now)

        # 3. échéances (actions inverses)
        for tm in db.get_conn().execute(
                "SELECT * FROM scenario_timers WHERE due_ts<=? ORDER BY due_ts",
                (now,)).fetchall():
            self._fire_timer(dict(tm), now)

        # 4. actions des scénarios en cours — un scénario lancé par un autre
        # avance dans le même tour (passes bornées : deux scénarios qui se
        # relancent l'un l'autre ne bloquent pas le moteur)
        done: list[_Run] = []                  # objets gardés : pas de réemploi d'id()
        for _ in range(8):
            todo = [(sid, run) for sid, run in self.runs.items()
                    if not any(run is r for r in done)]
            if not todo:
                break
            for sid, run in todo:
                done.append(run)
                self._advance(sid, run, now)

        # 5. fin des scénarios (plus d'actions ni d'échéance) et file d'attente
        for sid in list(self.last):
            info = self.last[sid]
            if info.get("end") is None and not self.running(sid):
                info["end"] = now
                journal.debug("scenarios", f"« {(self.scen.get(sid) or {}).get('name', sid)} »"
                                           " terminé")
        for sid, cause in list(self.queued.items()):
            if not self.running(sid):
                del self.queued[sid]
                self.request(sid, f"{cause}, mis en attente", now)

        self.prev_tick = now
        self._publish(now)

    def _advance(self, sid, run: _Run, now: float):
        """Exécute les actions d'un run jusqu'à la prochaine attente."""
        while run.pc < len(run.actions) and now >= run.wait_until:
            a = run.actions[run.pc]
            run.pc += 1
            try:
                cont = self._exec(run, a, now)
            except Exception as exc:
                journal.error("scenarios", f"« {run.name} » : action n°{run.pc} "
                                           f"en erreur : {exc!r}")
                cont = True
            if self.runs.get(sid) is not run:       # arrêté par sa propre action
                return
            if not cont:
                break
        if run.pc >= len(run.actions) and now >= run.wait_until:
            del self.runs[sid]

    def _publish(self, now):
        tms: dict[int, list] = {}
        for tm in self.timers():
            tms.setdefault(tm["scenario_id"], []).append(
                {"label": tm["label"], "due_ts": int(tm["due_ts"]),
                 "attempts": tm["attempts"]})
        st = {}
        for sid, sc in self.scen.items():
            run = self.runs.get(sid)
            last = self.last.get(sid, {})
            st[sid] = {"running": run is not None or sid in tms,
                       "step": run.pc if run else None,
                       "waiting_until": int(run.wait_until) if run and run.wait_until > now else None,
                       "timers": tms.get(sid, []),
                       "queued": sid in self.queued,
                       "last_start": int(last["start"]) if last.get("start") else None,
                       "last_end": int(last["end"]) if last.get("end") else None,
                       "last_cause": last.get("cause", ""),
                       "last_error": last.get("error", "")}
        with self._lock:
            self._status = {"now": int(now), "scenarios": st}


# =============================================================== utilitaires
def _walk_items(group):
    for it in (group or {}).get("items", []):
        if "items" in it:
            yield from _walk_items(it)
        else:
            yield it


def migrate_table_durations() -> list[str]:
    """Convertit les durées « table niveau → durée » (mode supprimé) en
    « valeur du bouton = durée » : une seule source, l'échelle.

    Pour chaque action concernée, la sortie de demande (sortie virtuelle sans
    formule) reçoit une échelle dont chaque bouton **vaut la durée** et porte
    **le niveau en libellé** (libellé repris de l'ancienne échelle s'il
    existe) ; sa valeur courante est traduite ; l'action lit la durée sur
    elle (mode ``device``). L'échelle est modifiée sur place si cette sortie
    est la seule à l'utiliser, sinon une échelle « <nom> - durées » est créée.

    Non convertible (sortie non virtuelle, deux niveaux de même durée, valeur
    comparée ailleurs à des niveaux, tables différentes sur une même sortie) :
    le scénario est **désactivé** et la raison journalisée. Copie de la base
    dans le dossier des sauvegardes avant toute écriture. Idempotent : une
    fois tout converti, ne fait rien. Appelé au démarrage, avant le moteur."""
    conn = db.get_conn()
    scs = [dict(r) for r in conn.execute("SELECT * FROM scenarios ORDER BY id")]
    for sc in scs:
        try:
            sc["defn"] = json.loads(sc["definition"])
        except ValueError:
            sc["defn"] = {}
    # refus déjà signalés : on n'y revient que si la définition a changé
    try:
        refused = json.loads(db.get_setting("scenario_table_refused", "") or "{}")
    except ValueError:
        refused = {}
    todo = [(sc, ai, a) for sc in scs
            if refused.get(str(sc["id"])) != sc["definition"]
            for ai, a in enumerate(sc["defn"].get("actions") or [])
            if (a.get("duration") or {}).get("mode") == "table"]
    if not todo:
        return []
    from . import backup
    try:
        os.makedirs(backup.backup_dir(), exist_ok=True)
        snap = os.path.join(backup.backup_dir(),
                            time.strftime("avant-migration-table-%Y%m%d-%H%M%S.db"))
        conn.execute("VACUUM INTO ?", (snap,))
        journal.info("scenarios", f"copie de la base avant conversion des tables : {snap}")
    except Exception as exc:                      # pas de copie -> pas de conversion
        journal.error("scenarios", f"conversion des tables reportée : copie de la base "
                                   f"impossible ({exc})")
        return [f"copie impossible : {exc}"]
    vid = db.virtual_connector_id()
    out: list[str] = []
    done_dev: dict[int, list] = {}                # sortie déjà convertie -> sa table

    def iv(x):
        x = float(x)
        return int(x) if x.is_integer() else x

    def refuse(sc, why):
        conn.execute("UPDATE scenarios SET enabled=0 WHERE id=?", (sc["id"],))
        conn.commit()
        refused[str(sc["id"])] = sc["definition"]
        db.set_setting("scenario_table_refused", json.dumps(refused))
        msg = f"« {sc['name']} » désactivé : durée « table » non convertible — {why}"
        journal.error("scenarios", msg)
        out.append(msg)

    for sc, ai, a in todo:
        dur = a["duration"]
        did = dur.get("device")
        unit = dur.get("unit", "min")
        try:
            rows = sorted((float(r["value"]), iv(r["duration"])) for r in dur.get("table") or [])
        except (KeyError, TypeError, ValueError):
            rows = []
        d = conn.execute("SELECT * FROM devices WHERE id=?", (did,)).fetchone()
        if not rows or d is None:
            refuse(sc, "table vide ou périphérique introuvable")
            continue
        d = dict(d)
        try:
            f = (json.loads(d["meta"] or "{}").get("formula") or "").strip()
        except ValueError:
            f = ""
        if d["connector_id"] != vid or f:
            refuse(sc, f"« {d['name']} » n'est pas une sortie virtuelle sans formule")
            continue
        if len({x for _, x in rows}) != len(rows):
            refuse(sc, "deux niveaux ont la même durée")
            continue
        if did in done_dev:
            if done_dev[did] != rows:
                refuse(sc, f"« {d['name']} » a déjà été convertie avec une autre table")
                continue
        else:
            bad = []
            for o in scs:
                items = list(_walk_items(o["defn"].get("triggers"))) + \
                    list(_walk_items(o["defn"].get("condition")))
                for it in items:
                    if it.get("device") != did or it.get("type") in ("manual", "state"):
                        continue
                    if it.get("type") == "device" and str(it.get("value")).strip() in ("0", "0.0"):
                        continue
                    bad.append(f"« {o['name']} »")
                for a2 in o["defn"].get("actions") or []:
                    if a2.get("type") == "device" and a2.get("device") == did \
                            and str(a2.get("value")).strip() not in ("0", "0.0"):
                        bad.append(f"« {o['name']} »")
            if bad:
                refuse(sc, f"la valeur de « {d['name']} » est comparée ou écrite comme un "
                           f"niveau dans {', '.join(sorted(set(bad)))}")
                continue
            old = conn.execute("SELECT * FROM scales WHERE id=?", (d["scale_id"],)).fetchone() \
                if d["scale_id"] else None
            old_lbl = {}
            if old:
                for st in json.loads(old["stops"] or "[]"):
                    old_lbl[float(st["value"])] = st.get("label") or ""
            pct = (old["unit"] if old else "") or "%"
            stops = [{"value": 0, "label": old_lbl.get(0.0) or "Aucune", "icon": ""}] + [
                {"value": dv, "label": old_lbl.get(lv) or f"{lv:g} {pct}", "icon": ""}
                for lv, dv in rows]
            vals = (unit, 0, max(dv for _, dv in rows), 1,
                    old["hide_slider"] if old else 1, old["send_delay_s"] if old else 1.5,
                    old["toggle_click"] if old else 0, json.dumps(stops, ensure_ascii=False))
            shared = old is not None and conn.execute(
                "SELECT COUNT(*) FROM devices WHERE scale_id=? AND id<>?",
                (old["id"], did)).fetchone()[0] > 0
            cur = num(d["last_value"])
            new_val = next((dv for lv, dv in rows if cur is not None and abs(lv - cur) < 1e-9), 0)
            conn.execute("BEGIN IMMEDIATE")
            try:
                if old is not None and not shared:
                    conn.execute("UPDATE scales SET unit=?, vmin=?, vmax=?, step=?, "
                                 "hide_slider=?, send_delay_s=?, toggle_click=?, stops=? "
                                 "WHERE id=?", vals + (old["id"],))
                    scale_id = old["id"]
                else:
                    base = (old["name"] if old else d["name"]) + " - durées"
                    name, k = base, 2
                    while conn.execute("SELECT 1 FROM scales WHERE name=?", (name,)).fetchone():
                        name, k = f"{base} ({k})", k + 1
                    scale_id = conn.execute(
                        "INSERT INTO scales(name,unit,vmin,vmax,step,hide_slider,send_delay_s,"
                        "toggle_click,stops) VALUES(?,?,?,?,?,?,?,?,?)", (name,) + vals).lastrowid
                conn.execute("UPDATE devices SET scale_id=?, unit=?, last_value=?, "
                             "controllable=1 WHERE id=?",
                             (scale_id, unit, _fmt(new_val), did))
                conn.commit()
            except Exception:
                conn.rollback()
                raise
            done_dev[did] = rows
        sc["defn"]["actions"][ai]["duration"] = {"mode": "device", "device": did, "unit": unit}
        conn.execute("UPDATE scenarios SET definition=? WHERE id=?",
                     (json.dumps(sc["defn"], ensure_ascii=False), sc["id"]))
        conn.commit()
        msg = (f"« {sc['name']} » : durée « table » convertie — les durées sont désormais "
               f"la valeur des boutons de « {d['name']} » ("
               + ", ".join(f"{lv:g} → {dv:g} {unit}" for lv, dv in rows) + ")")
        journal.warning("scenarios", msg)
        out.append(msg)
    return out


def set_enabled(sid: int, enabled: bool, engine: Engine | None = None):
    conn = db.get_conn()
    conn.execute("UPDATE scenarios SET enabled=? WHERE id=?", (1 if enabled else 0, sid))
    conn.commit()
    if engine is not None:
        engine.reload()


_REF = re.compile(r"\{([^{}]+)\}")


# Balise du (des) périphérique(s) à l'origine du déclenchement. Les variantes
# « Nom d'un périphérique »… couvrent les messages écrits d'après l'ancienne
# aide de l'éditeur, qui laissait croire que cette balise donnait le détecteur.
TRIGGER_TAGS = {"declencheur", "peripherique", "nom du peripherique",
                "nom d'un peripherique"}


def render_message(msg: str, scenario: str, trigger: str = "") -> str:
    """Remplace {Nom du périphérique} par sa valeur, {scenario} par le nom du
    scénario et {déclencheur} par le nom du périphérique qui l'a déclenché."""
    ctx = None

    def sub(m):
        nonlocal ctx
        name = m.group(1).strip()
        key = formula._norm(name).replace("’", "'")
        if key == "scenario":
            return scenario
        if ctx is None:
            ctx = formula.Resolver()
        d = ctx._dev(name)
        if d is not None:
            return str(d["last_value"])
        if key in TRIGGER_TAGS:
            return trigger or "—"
        return m.group(0)
    return _REF.sub(sub, msg)


def notify(source: str, title: str, message: str):
    """Notification : toujours au journal ; envoyée en plus par HTTP POST si
    `notify_url` est défini (format ntfy : corps = message, en-tête Title)."""
    journal.warning("notification", f"{title} : {message}" if title != source
                    else f"{source} : {message}")
    # Web Push vers les appareils abonnés (iPhone, navigateurs)
    try:
        from . import webpush
        webpush.send_all_async(title, message, tag=source)
    except Exception as exc:
        journal.error("push", f"envoi impossible : {exc}")
    url = (db.get_setting("notify_url", "") or "").strip()
    if not url:
        return
    token = (db.get_setting("notify_token", "") or "").strip()

    def go():
        import httpx
        # en-tête HTTP = ASCII : titre accentué encodé selon la RFC 2047
        # (compris par ntfy)
        t = title if title.isascii() else \
            "=?UTF-8?B?" + base64.b64encode(title.encode()).decode() + "?="
        headers = {"Title": t}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        try:
            r = httpx.post(url, content=message.encode("utf-8"), headers=headers,
                           timeout=10)
            if r.status_code >= 400:
                journal.error("notification", f"envoi refusé : HTTP {r.status_code}")
        except Exception as exc:
            journal.error("notification", f"envoi impossible : {exc}")
    threading.Thread(target=go, daemon=True).start()


ENGINE = Engine()
