"""DomoPi - couche base de données SQLite.

Tables :
  users            comptes (admin / reader)
  settings         clé/valeur (intervalle de polling, rétention, verbosité...)
  connectors       instances de contrôleurs (eedomus, wes_mqtt)
  scales           échelles de pilotage proportionnel (plage, cran, boutons)
  devices          périphériques découverts / surveillés
  measures         mesures brutes (pas = intervalle de polling, 5 min par défaut)
  measures_daily   archives journalières min/moy/max (après purge du brut)
  pages            pages de visualisation (arborescentes, plusieurs racines)
  widgets          éléments posés sur les pages
  journal          journal applicatif horodaté
  scenarios        scénarios (déclencheurs, condition, actions — JSON)
  scenario_timers  échéances des actions à durée (action inverse à exécuter)
  push_subs        abonnements Web Push (un par appareil et par compte)
"""
import json
import os
import sqlite3
import time
import threading

DB_PATH = os.environ.get("DOMOPI_DB", "/var/lib/domopi/domopi.db")

_local = threading.local()


def get_conn() -> sqlite3.Connection:
    conn = getattr(_local, "conn", None)
    if conn is None:
        os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
        conn = sqlite3.connect(DB_PATH, timeout=30)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA foreign_keys=ON")
        _local.conn = conn
    return conn


SCHEMA = """
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'reader'          -- 'admin' | 'reader'
);
CREATE TABLE IF NOT EXISTS settings(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS connectors(
  id INTEGER PRIMARY KEY,
  type TEXT NOT NULL,                          -- 'eedomus' | 'wes_mqtt'
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  config TEXT NOT NULL DEFAULT '{}'            -- JSON
);
CREATE TABLE IF NOT EXISTS scales(
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT '',               -- recopiée sur le périphérique au choix de l'échelle
  vmin REAL NOT NULL DEFAULT 0,                -- borne basse de la barre de réglage
  vmax REAL NOT NULL DEFAULT 100,              -- borne haute
  step REAL NOT NULL DEFAULT 1,                -- cran de la barre + format d'affichage
  hide_slider INTEGER NOT NULL DEFAULT 0,      -- 1 = boutons seuls, pas de barre
  send_delay_s REAL NOT NULL DEFAULT 1.5,      -- tempo d'auto-validation de la barre
  toggle_click INTEGER NOT NULL DEFAULT 1,     -- 1 = clic court marche/arrêt, 0 = clic ouvre le réglage
  stops TEXT NOT NULL DEFAULT '[]'             -- JSON [{value, label?, icon?}] (0 ou 2..20)
);
CREATE TABLE IF NOT EXISTS devices(
  id INTEGER PRIMARY KEY,
  connector_id INTEGER NOT NULL REFERENCES connectors(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL,                   -- periph_id eedomus / unique_id MQTT
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'sensor',         -- 'sensor' | 'actuator'
  unit TEXT DEFAULT '',
  room TEXT DEFAULT '',
  monitored INTEGER NOT NULL DEFAULT 0,        -- historisé par le poller
  controllable INTEGER NOT NULL DEFAULT 0,     -- pilotage autorisé (actionneurs)
  dimmable INTEGER NOT NULL DEFAULT 0,         -- heuristique de découverte (pilotage proportionnel)
  scale_id INTEGER REFERENCES scales(id) ON DELETE SET NULL,  -- échelle de pilotage (NULL = tout-ou-rien)
  hidden INTEGER NOT NULL DEFAULT 0,           -- non proposé pour les nouveaux widgets
  icon_on TEXT DEFAULT '',
  icon_off TEXT DEFAULT '',
  meta TEXT NOT NULL DEFAULT '{}',             -- JSON (topics MQTT, values eedomus...)
  last_value TEXT DEFAULT NULL,
  last_seen INTEGER DEFAULT NULL,              -- epoch s ; NULL = jamais vu
  UNIQUE(connector_id, external_id)
);
CREATE TABLE IF NOT EXISTS measures(
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,                         -- epoch s
  value REAL NOT NULL,
  PRIMARY KEY(device_id, ts)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS measures_daily(
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  day INTEGER NOT NULL,                        -- epoch s à minuit UTC
  vmin REAL NOT NULL, vavg REAL NOT NULL, vmax REAL NOT NULL, n INTEGER NOT NULL,
  PRIMARY KEY(device_id, day)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS pages(
  id INTEGER PRIMARY KEY,
  parent_id INTEGER REFERENCES pages(id) ON DELETE CASCADE,  -- NULL = racine
  title TEXT NOT NULL,
  background TEXT DEFAULT '',                  -- couleur CSS ou /backgrounds/xxx
  icon TEXT DEFAULT '',                        -- icône associée (nav + tuile lien)
  dual_layout INTEGER NOT NULL DEFAULT 0,      -- variantes mobile/PC séparées
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS widgets(
  id INTEGER PRIMARY KEY,
  page_id INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  layout TEXT NOT NULL DEFAULT 'both',         -- 'both' | 'mobile' | 'desktop'
  wtype TEXT NOT NULL,                         -- 'device' | 'graph' | 'pagelink' | 'label'
  device_id INTEGER REFERENCES devices(id) ON DELETE CASCADE,
  target_page_id INTEGER REFERENCES pages(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  options TEXT NOT NULL DEFAULT '{}'           -- JSON (taille graphe, libellé...)
);
CREATE TABLE IF NOT EXISTS journal(
  id INTEGER PRIMARY KEY,
  ts INTEGER NOT NULL,
  level TEXT NOT NULL,                         -- 'DEBUG' | 'INFO' | 'WARNING' | 'ERROR'
  source TEXT NOT NULL,
  message TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS scenarios(
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  definition TEXT NOT NULL DEFAULT '{}',       -- JSON validé par scenarios.validate
  sort_order INTEGER NOT NULL DEFAULT 0
);
-- État d'exécution persistant : survit à un redémarrage (une échéance
-- dépassée pendant l'arrêt est exécutée à la reprise). Volontairement hors
-- des sauvegardes (backup.TABLES) : c'est un état, pas un réglage.
CREATE TABLE IF NOT EXISTS scenario_timers(
  id INTEGER PRIMARY KEY,
  scenario_id INTEGER NOT NULL,
  device_id INTEGER NOT NULL,
  value TEXT NOT NULL,                         -- valeur de l'action inverse
  due_ts REAL NOT NULL,                        -- échéance (epoch s)
  label TEXT NOT NULL DEFAULT '',
  attempts INTEGER NOT NULL DEFAULT 0          -- essais en échec
);
CREATE TABLE IF NOT EXISTS push_subs(
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT UNIQUE NOT NULL,               -- adresse chez le service push
  p256dh TEXT NOT NULL,                        -- clé publique de l'appareil
  auth TEXT NOT NULL,                          -- secret d'authentification
  label TEXT NOT NULL DEFAULT '',              -- nom de l'appareil (saisi)
  origin TEXT NOT NULL DEFAULT '',             -- adresse du site à l'abonnement
  created INTEGER NOT NULL,
  last_ok INTEGER,                             -- dernier envoi accepté
  last_error TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS zigbee_maps(        -- relevés de la carte du maillage Zigbee
  id INTEGER PRIMARY KEY,
  connector_id INTEGER NOT NULL REFERENCES connectors(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,                         -- epoch s du relevé
  data TEXT NOT NULL                           -- JSON {nodes, links} (zigbee.compact_map)
);
CREATE INDEX IF NOT EXISTS idx_measures_dev_ts ON measures(device_id, ts);
CREATE INDEX IF NOT EXISTS idx_journal_ts ON journal(ts);
"""

DEFAULT_SETTINGS = {
    "poll_interval_s": "300",        # 5 minutes, réglable
    "raw_retention_days": "120",     # brut conservé N jours puis agrégé en journalier
    "journal_level": "medium",       # verbose | medium | errors
    "journal_retention_days": "30",
    "site_title": "DomoPi",
    "display_sig_digits": "5",       # chiffres significatifs des valeurs affichées
    "display_thousands_sep": " ",    # séparateur de milliers ("" = aucun)
    "display_decimal_sep": ",",
    # Durées proposées sous les graphes : [{label, span_s, mode}], mode "raw"
    # (toute la courbe au pas de collecte) ou "minmax" (agrégat min/moy/max).
    "chart_ranges": (
        '[{"label": "24 h", "span_s": 86400, "mode": "raw"}, '
        '{"label": "4 j", "span_s": 345600, "mode": "raw"}, '
        '{"label": "15 j", "span_s": 1296000, "mode": "minmax"}, '
        '{"label": "30 j", "span_s": 2592000, "mode": "minmax"}, '
        '{"label": "90 j", "span_s": 7776000, "mode": "minmax"}, '
        '{"label": "6 mois", "span_s": 15724800, "mode": "minmax"}]'),
    # Sauvegarde et restauration (backup.py). Dossier vide = <dossier de la
    # base>/backups ; l'échéance backup_next_ts est avancée par le collecteur
    # à chaque sauvegarde automatique selon backup_period (cf. backup.PERIODS).
    "backup_dir": "",
    "backup_keep": "8",              # archives générées conservées (0 = illimité)
    "backup_auto": "0",
    "backup_next_ts": "0",           # epoch s de la prochaine sauvegarde auto
    "backup_period": "1w",
    "backup_ftp_enabled": "0",
    "backup_ftp_host": "",
    "backup_ftp_port": "21",
    "backup_ftp_anon": "0",
    "backup_ftp_user": "",
    "backup_ftp_pass": "",
    "backup_ftp_dir": "",
    "backup_ftp_pasv": "1",
    "backup_ftp_tls": "0",
    # Scénarios (scenarios.py)
    "scenario_poll_s": "15",         # lecture des contrôleurs HTTP par le moteur
    "scenario_max_duration_s": "43200",  # plafond de sécurité d'une durée d'action
    "tempo_today_device": "",        # id du périphérique donnant la couleur du jour
    "tempo_tomorrow_device": "",     # ... et celle du lendemain
    "notify_url": "",                # notification HTTP POST (ntfy) ; vide = journal seul
    "notify_token": "",              # jeton Bearer facultatif
}


def init_db():
    conn = get_conn()
    conn.executescript(SCHEMA)
    # Migrations légères pour les bases créées avec un schéma antérieur
    cols = {r["name"] for r in conn.execute("PRAGMA table_info(devices)").fetchall()}
    if "dimmable" not in cols:
        conn.execute("ALTER TABLE devices ADD COLUMN dimmable INTEGER NOT NULL DEFAULT 0")
    if "hidden" not in cols:
        conn.execute("ALTER TABLE devices ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0")
    if "scale_id" not in cols:
        conn.execute("ALTER TABLE devices ADD COLUMN scale_id INTEGER "
                     "REFERENCES scales(id) ON DELETE SET NULL")
    pcols = {r["name"] for r in conn.execute("PRAGMA table_info(pages)").fetchall()}
    if "icon" not in pcols:
        conn.execute("ALTER TABLE pages ADD COLUMN icon TEXT DEFAULT ''")
    scols = {r["name"] for r in conn.execute("PRAGMA table_info(scales)").fetchall()}
    if "unit" not in scols:
        conn.execute("ALTER TABLE scales ADD COLUMN unit TEXT NOT NULL DEFAULT ''")
        # l'échelle « 0 - 100 % » seedée avant l'apparition de la colonne
        conn.execute("UPDATE scales SET unit='%' WHERE unit='' AND id="
                     "(SELECT value FROM settings WHERE key='default_scale_id')")
    for k, v in DEFAULT_SETTINGS.items():
        conn.execute("INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)", (k, v))
    # Amorçage unique (marqué par le réglage default_scale_id) : une échelle
    # « 0 - 100 % » reproduisant l'ancien pilotage des gradateurs/volets, affectée
    # aux périphériques marqués dimmable, et proposée par défaut à la découverte.
    if conn.execute("SELECT 1 FROM settings WHERE key='default_scale_id'").fetchone() is None:
        cur = conn.execute(
            "INSERT INTO scales(name,unit,vmin,vmax,step,hide_slider,send_delay_s,"
            "toggle_click,stops) VALUES(?,?,?,?,?,?,?,?,?)",
            ("0 - 100 %", "%", 0, 100, 1, 0, 1.5, 1,
             json.dumps([{"value": v, "label": "", "icon": ""}
                         for v in (0, 25, 50, 75, 100)])))
        conn.execute("UPDATE devices SET scale_id=? WHERE dimmable=1 AND scale_id IS NULL",
                     (cur.lastrowid,))
        conn.execute("UPDATE devices SET unit='%' WHERE dimmable=1 "
                     "AND (unit IS NULL OR unit='')")
        conn.execute("INSERT INTO settings(key,value) VALUES('default_scale_id',?)",
                     (str(cur.lastrowid),))
    # Connecteur interne des capteurs virtuels (capteurs calculés par formule),
    # créé une seule fois et repéré par le réglage virtual_connector_id.
    if conn.execute("SELECT 1 FROM settings WHERE key='virtual_connector_id'").fetchone() is None:
        cur = conn.execute(
            "INSERT INTO connectors(type,name,enabled,config) "
            "VALUES('virtual','Capteurs virtuels',1,'{}')")
        conn.execute("INSERT INTO settings(key,value) VALUES('virtual_connector_id',?)",
                     (str(cur.lastrowid),))
    # Invariant des périphériques virtuels : le type suit la formule (avec
    # formule = capteur calculé, sans formule = sortie réglable à la main).
    # Réaligné au démarrage pour les bases antérieures à cette règle ; les
    # écritures passent toutes par main.py:update_device, qui l'applique aussi.
    vid = conn.execute("SELECT value FROM settings WHERE key='virtual_connector_id'"
                       ).fetchone()
    if vid:
        for r in conn.execute("SELECT id, kind, meta FROM devices WHERE connector_id=?",
                              (int(vid["value"]),)).fetchall():
            try:
                has_formula = bool((json.loads(r["meta"] or "{}").get("formula") or "").strip())
            except ValueError:
                has_formula = False
            want = "sensor" if has_formula else "actuator"
            if r["kind"] != want:
                conn.execute("UPDATE devices SET kind=? WHERE id=?", (want, r["id"]))
    conn.commit()


def virtual_connector_id() -> int:
    """Id du connecteur interne des capteurs virtuels (0 si pas encore seedé)."""
    return int(get_setting("virtual_connector_id", "0") or 0)


# ---------------------------------------------------------------- settings
def get_setting(key: str, default: str | None = None) -> str | None:
    row = get_conn().execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
    return row["value"] if row else default


def set_setting(key: str, value: str):
    conn = get_conn()
    conn.execute(
        "INSERT INTO settings(key,value) VALUES(?,?) "
        "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, value))
    conn.commit()


# ---------------------------------------------------------------- mesures
def store_measure(device_id: int, ts: int, value: float):
    conn = get_conn()
    conn.execute(
        "INSERT OR REPLACE INTO measures(device_id,ts,value) VALUES(?,?,?)",
        (device_id, ts, value))
    conn.execute(
        "UPDATE devices SET last_value=?, last_seen=? WHERE id=?",
        (str(value), ts, device_id))
    conn.commit()


def delete_history(device_id: int) -> tuple[int, int]:
    """Efface l'historique d'un périphérique (brut + archives journalières).

    `last_value` n'est pas touché : la tuile continue d'afficher l'état courant,
    seul l'historique des graphes et des exports disparaît. Renvoie le nombre
    de mesures et d'archives supprimées.
    """
    conn = get_conn()
    n_raw = conn.execute("DELETE FROM measures WHERE device_id=?",
                         (device_id,)).rowcount
    n_day = conn.execute("DELETE FROM measures_daily WHERE device_id=?",
                         (device_id,)).rowcount
    conn.commit()
    return n_raw, n_day


def query_series(device_id: int, t_from: int, t_to: int, mode: str = "auto") -> dict:
    """Retourne la série adaptée à la fenêtre demandée.

    mode "auto" (comportement historique, choix selon l'amplitude) :
    - fenêtre <= 4 jours  : points bruts (une courbe)
    - fenêtre  > 4 jours  : agrégat horaire min/moy/max (3 courbes)
    - fenêtre >= 15 jours : agrégat journalier min/moy/max (3 courbes)
    mode "raw"    : force les points bruts (limités à la rétention du brut).
    mode "minmax" : force l'agrégat (journalier si >= 15 j, sinon horaire).
    Les données au-delà de la rétention brute proviennent de measures_daily.
    """
    span = t_to - t_from
    conn = get_conn()
    if mode == "raw" or (mode != "minmax" and span <= 4 * 86400):
        rows = conn.execute(
            "SELECT ts, value FROM measures WHERE device_id=? AND ts BETWEEN ? AND ? ORDER BY ts",
            (device_id, t_from, t_to)).fetchall()
        return {"mode": "raw",
                "points": [{"t": r["ts"], "v": r["value"]} for r in rows]}

    bucket = 86400 if span >= 15 * 86400 else 3600
    rows = conn.execute(
        "SELECT (ts/?)*? AS b, MIN(value) mn, AVG(value) av, MAX(value) mx "
        "FROM measures WHERE device_id=? AND ts BETWEEN ? AND ? GROUP BY b ORDER BY b",
        (bucket, bucket, device_id, t_from, t_to)).fetchall()
    points = [{"t": r["b"], "min": r["mn"], "avg": round(r["av"], 3), "max": r["mx"]}
              for r in rows]

    if bucket == 86400:  # compléter avec les archives journalières
        arch = conn.execute(
            "SELECT day, vmin, vavg, vmax FROM measures_daily "
            "WHERE device_id=? AND day BETWEEN ? AND ? ORDER BY day",
            (device_id, t_from, t_to)).fetchall()
        seen = {p["t"] for p in points}
        for r in arch:
            if r["day"] not in seen:
                points.append({"t": r["day"], "min": r["vmin"],
                               "avg": round(r["vavg"], 3), "max": r["vmax"]})
        points.sort(key=lambda p: p["t"])
    return {"mode": "daily" if bucket == 86400 else "hourly", "points": points}


def rollup_and_purge():
    """Tâche quotidienne : archive le brut au-delà de la rétention puis le purge.

    S'applique à toutes les grandeurs mesurées indifféremment (température,
    précipitations, luminosité, pression, consommation…) : les agrégats
    min/moy/max ont un sens pour n'importe quelle grandeur physique.
    """
    conn = get_conn()
    retention = int(get_setting("raw_retention_days", "120"))
    cutoff = int(time.time()) - retention * 86400
    conn.execute(
        "INSERT OR REPLACE INTO measures_daily(device_id,day,vmin,vavg,vmax,n) "
        "SELECT device_id,(ts/86400)*86400,MIN(value),AVG(value),MAX(value),COUNT(*) "
        "FROM measures WHERE ts < ? GROUP BY device_id,(ts/86400)*86400", (cutoff,))
    conn.execute("DELETE FROM measures WHERE ts < ?", (cutoff,))
    conn.commit()


def purge_journal():
    """Tâche hebdomadaire : purge des entrées de journal au-delà de la rétention."""
    conn = get_conn()
    jret = int(get_setting("journal_retention_days", "30"))
    conn.execute("DELETE FROM journal WHERE ts < ?", (int(time.time()) - jret * 86400,))
    conn.commit()
