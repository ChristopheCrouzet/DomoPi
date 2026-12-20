"""Modèles de scénarios : les deux exemples de la spécification en un clic.

Un modèle crée en une transaction les **sorties virtuelles** dont les
scénarios ont besoin (état armé de l'alarme, demande de recharge à 8
niveaux), leurs **échelles** (boutons de la tuile), puis les scénarios eux-
mêmes — tous ordinaires ensuite : on les retouche dans l'éditeur comme
n'importe quel autre. L'utilisateur ne fournit que ses équipements réels
(détecteurs, sirène, prise, télécommande) et les paramètres.

Une sortie virtuelle ou une échelle du même nom déjà présente est réutilisée
(pas de doublon si le modèle est rejoué) ; un scénario dont le nom est pris
reçoit un suffixe « (2) », « (3) »…
"""
from __future__ import annotations

import json
import time

from . import db, journal
from .scenarios import ScenarioError, validate


def _num(v, what, lo, hi) -> float:
    try:
        n = float(v)
    except (TypeError, ValueError):
        raise ScenarioError(f"{what} : nombre attendu")
    if not lo <= n <= hi:
        raise ScenarioError(f"{what} : entre {lo:g} et {hi:g}")
    return n


def _scale(conn, name, unit, vmin, vmax, step, stops, hide, toggle) -> int:
    r = conn.execute("SELECT id, stops FROM scales WHERE name=?", (name,)).fetchone()
    if r:
        # échelle existante (modèle déjà passé, ou créée à la main) : on la
        # garde, mais chaque niveau du modèle doit y avoir son bouton — on
        # ajoute les manquants sans rien retirer ni retoucher
        try:
            cur = json.loads(r["stops"] or "[]")
        except ValueError:
            cur = []
        have = {float(st.get("value", "nan")) for st in cur}
        add = [{"value": v, "label": lbl, "icon": ""} for v, lbl in stops
               if float(v) not in have]
        if cur and add and len(cur) + len(add) <= 20:
            conn.execute("UPDATE scales SET stops=? WHERE id=?",
                         (json.dumps(sorted(cur + add, key=lambda st: st["value"]),
                                     ensure_ascii=False), r["id"]))
        return r["id"]
    return conn.execute(
        "INSERT INTO scales(name,unit,vmin,vmax,step,hide_slider,send_delay_s,"
        "toggle_click,stops) VALUES(?,?,?,?,?,?,?,?,?)",
        (name, unit, vmin, vmax, step, hide, 1.5, toggle,
         json.dumps([{"value": v, "label": lbl, "icon": ""} for v, lbl in stops],
                    ensure_ascii=False))).lastrowid


def _output(conn, name, value, scale_id, unit="", existing=None) -> int:
    """Sortie virtuelle sans formule portant l'échelle du modèle.

    `existing` = id d'une sortie virtuelle choisie par l'utilisateur dans le
    dialogue du modèle (ex. son « Recharge VE 22h ») ; sinon celle du nom par
    défaut, créée si elle n'existe pas. Dans tous les cas l'échelle du modèle
    lui est **associée** (remplace l'éventuelle échelle précédente) : les
    boutons de la tuile doivent correspondre aux niveaux du scénario."""
    vid = db.virtual_connector_id()
    if existing not in (None, ""):
        try:
            r = conn.execute("SELECT id, connector_id, meta FROM devices WHERE id=?",
                             (int(existing),)).fetchone()
        except (TypeError, ValueError):
            r = None
        try:
            f = (json.loads(r["meta"] or "{}").get("formula") or "").strip() if r else ""
        except ValueError:
            f = ""
        if not r or r["connector_id"] != vid or f:
            raise ScenarioError(f"« {name} » : choisir une sortie virtuelle sans formule")
    else:
        r = conn.execute("SELECT id FROM devices WHERE connector_id=? AND name=?",
                         (vid, name)).fetchone()
    if r:
        # pilotable : le téléphone doit pouvoir armer/désarmer, demander
        conn.execute("UPDATE devices SET scale_id=?, controllable=1, "
                     "unit=CASE WHEN COALESCE(unit,'')='' THEN ? ELSE unit END "
                     "WHERE id=?", (scale_id, unit, r["id"]))
        return r["id"]
    return conn.execute(
        "INSERT INTO devices(connector_id,external_id,name,kind,unit,monitored,"
        "controllable,scale_id,meta,last_value,last_seen) "
        "VALUES(?,?,?,'actuator',?,1,1,?,'{\"formula\": \"\"}',?,?)",
        (vid, f"virt-{int(time.time() * 1000)}-{abs(hash(name)) % 1000}", name,
         unit, scale_id, value, int(time.time()))).lastrowid


def _free_name(conn, name) -> str:
    n, k = name, 2
    while conn.execute("SELECT 1 FROM scenarios WHERE name=?", (n,)).fetchone():
        n, k = f"{name} ({k})", k + 1
    return n


def _add(conn, name, description, definition) -> int:
    """Valide puis insère un scénario (l'id provisoire sert aux références)."""
    name = _free_name(conn, name)
    cur = conn.execute("INSERT INTO scenarios(name,description,enabled,definition) "
                       "VALUES(?,?,1,'{}')", (name, description))
    sid = cur.lastrowid
    d = validate(definition, sid)
    conn.execute("UPDATE scenarios SET definition=? WHERE id=?",
                 (json.dumps(d, ensure_ascii=False), sid))
    return sid


def _devices(conn, ids, what) -> list[int]:
    out = []
    for i in ids or []:
        try:
            i = int(i)
        except (TypeError, ValueError):
            raise ScenarioError(f"{what} : périphérique invalide")
        if not conn.execute("SELECT 1 FROM devices WHERE id=?", (i,)).fetchone():
            raise ScenarioError(f"{what} : périphérique inconnu (id {i})")
        out.append(i)
    return out


def make_alarm(p: dict) -> list[int]:
    """Alarme : état armé (sortie virtuelle à 2 boutons), bip court puis bip
    continu sur intrusion, arrêt immédiat au désarmement, télécommande."""
    conn = db.get_conn()
    dets = _devices(conn, p.get("detectors"), "Détecteurs")
    if not dets:
        raise ScenarioError("Choisir au moins un détecteur")
    siren = _devices(conn, [p.get("siren")] if p.get("siren") else [], "Sirène")
    if not siren:
        raise ScenarioError("Choisir la sirène (ou le buzzer)")
    siren = siren[0]
    short_s = _num(p.get("short_s", 2), "Bip court (s)", 1, 60)
    long_min = _num(p.get("long_min", 5), "Bip continu (min)", 1, 60)
    delay_s = _num(p.get("arm_delay_s", 30), "Délai d'armement (s)", 0, 600)
    # Délai d'entrée : silence entre le bip court et la sirène, le temps de
    # désarmer depuis le téléphone (demande de l'utilisateur, 16/12/2026).
    entry_s = _num(p.get("entry_s", 30), "Délai avant la sirène (s)", 0, 600)
    remote = _devices(conn, [p.get("remote")] if p.get("remote") else [], "Télécommande")
    steps = [s.strip() for s in str(p.get("steps") or "").replace("→", ",").split(",")
             if s.strip()]
    if remote and not steps:
        raise ScenarioError("Séquence de la télécommande à préciser (ex. 1_single, 3_single)")
    conn.commit()                       # aucune transaction implicite ouverte
    try:
        # IMMEDIATE : le thread du moteur écrit aussi ; en WAL, une transaction
        # différée qui a lu puis veut écrire échoue aussitôt s'il a écrit entre-temps
        conn.execute("BEGIN IMMEDIATE")
        scale = _scale(conn, "Alarme", "", 0, 1, 1,
                       [(0, "Désarmée"), (1, "Armée")], 1, 1)
        armed = _output(conn, "Alarme armée", "0", scale, existing=p.get("armed"))
        armed_eq = {"type": "device", "device": armed, "op": "=", "value": "1"}
        bip = _add(conn, "Alarme - Bip continu",
                   "Sirène pendant la durée du bip continu ; s'arrête dès que "
                   "l'alarme n'est plus armée (condition de maintien).", {
                       "condition": {"op": "and", "items": [armed_eq]},
                       "actions": [{"type": "device", "device": siren, "value": "on",
                                    "inverse": "off",
                                    "duration": {"mode": "fixed", "value": long_min,
                                                 "unit": "min"}}],
                       "options": {"retrigger": "ignore", "hold": True}})
        actions = [
            {"type": "device", "device": siren, "value": "on", "inverse": "off",
             "wait": True, "duration": {"mode": "fixed", "value": short_s, "unit": "s"}}]
        # Notification avant le délai : c'est elle qui laisse le temps de
        # désarmer depuis le téléphone. Le désarmement arrête ce scénario
        # pendant la pause : la sirène ne part pas.
        if p.get("notify", True):
            actions.append({"type": "notify", "title": "Alarme",
                            "message": "Intrusion détectée par {déclencheur} !"})
        if entry_s > 0:
            actions.append({"type": "pause", "duration": {
                "mode": "fixed", "value": entry_s, "unit": "s"}})
        actions.append({"type": "scenario", "do": "start", "scenario": bip})
        intr = _add(conn, "Alarme - Intrusion",
                    "Si l'alarme est armée (depuis le délai d'armement) : bip court, "
                    "notification, délai pour désarmer, puis bip continu. Désarmée, "
                    "une intrusion ne fait rien.", {
                        "triggers": {"op": "or", "items": [
                            {"type": "intrusion", "devices": dets}]},
                        "condition": {"op": "and", "items": [
                            dict(armed_eq, for_s=delay_s),
                            {"type": "scenario", "scenario": bip, "state": "idle"}]},
                        "actions": actions,
                        "options": {"retrigger": "ignore"}})
        out = [bip, intr]
        out.append(_add(conn, "Alarme - Désarmement",
                        "Au désarmement (téléphone, télécommande) : arrêt immédiat "
                        "du bip en cours.", {
                            "triggers": {"op": "or", "items": [
                                {"type": "state", "device": armed, "edge": "falling"}]},
                            "actions": [
                                {"type": "scenario", "do": "stop", "scenario": intr},
                                {"type": "scenario", "do": "stop", "scenario": bip}]}))
        if remote:
            out.append(_add(conn, "Alarme - Télécommande",
                            "Désarme l'alarme sur la séquence de boutons paramétrée.", {
                                "triggers": {"op": "or", "items": [
                                    {"type": "sequence", "device": remote[0],
                                     "steps": steps, "timeout_s": 10}]},
                                "actions": [{"type": "device", "device": armed,
                                             "value": "0"}]}))
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    journal.info("scenarios", "modèle « alarme » créé")
    return out


DEFAULT_LEVELS = [(10, 60), (20, 120), (30, 180), (40, 240),
                  (50, 300), (60, 360), (70, 420), (80, 480)]


def duration_scale(conn, name: str, rows, keep_for=None) -> int:
    """Échelle de demande « valeur = durée (min), libellé = niveau ».

    Une seule source pour la durée : l'échelle (boutons de la tuile) ; le
    scénario lit la valeur du bouton (durée « valeur d'un périphérique »),
    sans table à tenir d'accord. Une échelle `name` existante est **mise à
    jour sur place** si personne d'autre que `keep_for` ne l'utilise ; sinon
    une nouvelle est créée (« name (2) »…), pour ne pas changer la tuile d'un
    autre périphérique."""
    stops = [{"value": 0, "label": "Aucune", "icon": ""}] + [
        {"value": d, "label": f"{lv:g} %", "icon": ""} for lv, d in rows]
    vals = (0, "min", 0, max(d for _, d in rows), 1, 1, 1.5, 0,
            json.dumps(stops, ensure_ascii=False))
    n, k = name, 2
    while True:
        r = conn.execute("SELECT id FROM scales WHERE name=?", (n,)).fetchone()
        if not r:
            return conn.execute(
                "INSERT INTO scales(name,unit,vmin,vmax,step,hide_slider,send_delay_s,"
                "toggle_click,stops) VALUES(?,?,?,?,?,?,?,?,?)", (n,) + vals[1:]).lastrowid
        users = {x["id"] for x in conn.execute("SELECT id FROM devices WHERE scale_id=?",
                                                (r["id"],))}
        if users <= ({int(keep_for)} if keep_for not in (None, "") else set()):
            conn.execute("UPDATE scales SET unit=?, vmin=?, vmax=?, step=?, hide_slider=?, "
                         "send_delay_s=?, toggle_click=?, stops=? WHERE id=?",
                         vals[1:] + (r["id"],))
            return r["id"]
        n, k = f"{name} ({k})", k + 1


def check_levels(rows) -> list:
    """[(niveau %, durée min)] triés ; durées distinctes (ce sont les valeurs
    des boutons : deux niveaux de même durée seraient indiscernables)."""
    rows = sorted(rows)
    if not 1 <= len(rows) <= 19:
        raise ScenarioError("De 1 à 19 niveaux")
    if len({lv for lv, _ in rows}) != len(rows):
        raise ScenarioError("Deux niveaux identiques")
    if len({d for _, d in rows}) != len(rows):
        raise ScenarioError("Deux niveaux ont la même durée : chaque durée doit être "
                            "différente (c'est la valeur du bouton)")
    return rows


def make_recharge(p: dict) -> list[int]:
    """Recharge de voiture : demande à N niveaux (boutons de la tuile, dont la
    valeur est la durée de charge en minutes), planifiée à l'heure creuse ou
    immédiate dans la plage, prise alimentée pendant cette durée puis coupée."""
    conn = db.get_conn()
    plug = _devices(conn, [p.get("plug")] if p.get("plug") else [], "Prise")
    if not plug:
        raise ScenarioError("Choisir la prise de recharge")
    plan = str(p.get("plan_time") or "22:00").strip()
    end = str(p.get("end_time") or "06:00").strip()
    levels = p.get("levels") or [{"value": v, "duration_min": d} for v, d in DEFAULT_LEVELS]
    rows = check_levels([(_num(lv.get("value"), "Niveau (%)", 1, 100),
                          _num(lv.get("duration_min"), "Durée du niveau (min)", 1, 24 * 60))
                         for lv in levels])
    max_h = _num(p.get("max_h", 10), "Coupure de sécurité (h)", 1, 48)
    retrigger = p.get("retrigger", "ignore")
    conn.commit()                       # aucune transaction implicite ouverte
    try:
        # IMMEDIATE : le thread du moteur écrit aussi ; en WAL, une transaction
        # différée qui a lu puis veut écrire échoue aussitôt s'il a écrit entre-temps
        conn.execute("BEGIN IMMEDIATE")
        keep = p.get("demand")
        if keep in (None, ""):          # sortie par défaut déjà là : c'est elle qu'on équipe
            r = conn.execute("SELECT id FROM devices WHERE connector_id=? AND name=?",
                             (db.virtual_connector_id(), "Recharge demandée")).fetchone()
            keep = r["id"] if r else None
        scale = duration_scale(conn, "Recharge voiture", rows, keep)
        dem = _output(conn, "Recharge demandée", "0", scale, "min", existing=p.get("demand"))
        conn.execute("UPDATE devices SET unit='min' WHERE id=?", (dem,))
        sid = _add(conn, "Recharge voiture",
                   f"Demande entre {end} et {plan} : recharge planifiée à {plan}. "
                   f"Demande entre {plan} et {end} : recharge immédiate. Prise "
                   "alimentée pendant la durée du bouton demandé (valeur du bouton, "
                   "en minutes — à régler dans son échelle), puis coupée.", {
                       "triggers": {"op": "or", "items": [
                           {"type": "manual", "device": dem},
                           {"type": "schedule", "mode": "daily", "time": plan}]},
                       "condition": {"op": "and", "items": [
                           {"type": "device", "device": dem, "op": ">", "value": "0"},
                           {"type": "time", "start": plan, "end": end}]},
                       "actions": [
                           {"type": "device", "device": plug[0], "value": "on",
                            "inverse": "off", "max_s": max_h * 3600,
                            "duration": {"mode": "device", "device": dem, "unit": "min"}},
                           {"type": "device", "device": dem, "value": "0"}],
                       "options": {"retrigger": retrigger}})
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    journal.info("scenarios", "modèle « recharge de voiture » créé")
    return [sid]


TEMPLATES = {"alarm": make_alarm, "recharge": make_recharge}
