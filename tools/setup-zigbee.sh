#!/bin/bash
# =============================================================================
# DomoPi — installation de Zigbee2MQTT et branchement sur DomoPi
#
# Usage (en session SSH sur le Pi, dongle Zigbee branché) :
#   sudo domopi-zigbee                      (détection automatique du dongle)
#   sudo domopi-zigbee /dev/serial/by-id/…  (port imposé)
#
# Variables d'environnement facultatives :
#   Z2M_ADAPTER=ember|zstack|deconz|…   force le pilote au lieu de le déduire
#                                       du nom du dongle ;
#   Z2M_NODE_SETUP=setup_26.x           autre version de Node.js (script
#                                       NodeSource) que la 24 retenue par défaut.
#
# Installe et configure :
#   - Node.js (dépôt NodeSource, comme le demande la doc de Zigbee2MQTT) ;
#   - Zigbee2MQTT dans /opt/zigbee2mqtt, données dans /var/lib/zigbee2mqtt,
#     service systemd « zigbee2mqtt » sous un compte système dédié ;
#   - un compte « zigbee2mqtt » sur le broker Mosquitto local ;
#   - le contrôleur « Zigbee » dans DomoPi (s'il n'existe pas déjà).
#
# Relançable sans risque : la configuration, la clé du réseau Zigbee et le mot
# de passe MQTT existants sont conservés (les appareils déjà appairés restent
# appairés) ; une relance se contente de mettre Zigbee2MQTT à jour.
# =============================================================================
set -euo pipefail

Z2M_USER=zigbee2mqtt
APP_DIR=/opt/zigbee2mqtt
DATA_DIR=/var/lib/zigbee2mqtt
CONF=$DATA_DIR/configuration.yaml
UNIT=/etc/systemd/system/zigbee2mqtt.service
MQTT_PASSWD=/etc/mosquitto/domopi_passwd
DOMOPI_DB=/var/lib/domopi/domopi.db
NODE_MIN=22
NODE_SETUP="${Z2M_NODE_SETUP:-setup_24.x}"

msg()  { echo -e "\033[1;33m==> $*\033[0m"; }
ok()   { echo -e "\033[1;32m    $*\033[0m"; }
warn() { echo -e "\033[1;35m    $*\033[0m"; }
fail() { echo -e "\033[1;31mERREUR : $*\033[0m" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "Lancez ce script avec sudo."
[ -f "$MQTT_PASSWD" ] || fail "Identifiants Mosquitto de DomoPi introuvables ($MQTT_PASSWD) : lancez d'abord install.sh."
[ -f "$DOMOPI_DB" ]   || fail "Base de DomoPi introuvable ($DOMOPI_DB) : lancez d'abord install.sh."

# Lit une clé simple (« clé: valeur ») de configuration.yaml, guillemets ôtés.
# Suffisant ici : les trois clés relues (password, port, adapter) n'existent
# qu'à un seul endroit du fichier. Zigbee2MQTT réécrit ce fichier lui-même
# (appairages, clé réseau générée) et peut changer les guillemets au passage,
# d'où leur retrait dans les deux formes.
conf_get() {
    sed -n "s/^[[:space:]]*$1:[[:space:]]*//p" "$CONF" 2>/dev/null | head -n 1 \
        | sed -e 's/[[:space:]]*$//' -e "s/^'\(.*\)'\$/\1/" -e 's/^"\(.*\)"$/\1/'
}

# Déduit le pilote Zigbee2MQTT du nom by-id du dongle (vide si inconnu).
# L'ordre compte : « Dongle_Plus_V2 » (ZBDongle-E, puce Silicon Labs) contient
# aussi le motif du ZBDongle-P (puce Texas Instruments), à tester après.
guess_adapter() {
    case "$1" in
        *Dongle_Plus_V2*)                         echo ember ;;
        *Sonoff_Zigbee_3.0_USB_Dongle_Plus*)      echo zstack ;;
        *CC2652*|*CC2531*|*slae.sh*)              echo zstack ;;
        *ConBee*)                                 echo deconz ;;
        *)                                        echo "" ;;
    esac
}

# ---------------------------------------------------------------- dongle
msg "Détection du dongle Zigbee…"
PORT="${1:-}"
ADAPTER="${Z2M_ADAPTER:-}"
FIRST_INSTALL=1
[ -f "$CONF" ] && FIRST_INSTALL=0

if [ "$FIRST_INSTALL" -eq 0 ]; then
    # Relance : la configuration existante fait foi et n'est jamais réécrite
    # (elle porte la clé du réseau : la régénérer désappairerait tout).
    CONF_PORT=$(conf_get port)
    CONF_ADAPTER=$(conf_get adapter)
    if [ -n "$PORT" ] && [ "$PORT" != "$CONF_PORT" ]; then
        warn "Port demandé ($PORT) ignoré : la configuration existante est conservée."
        warn "Pour changer de port, modifiez « serial: port: » dans $CONF"
        warn "puis relancez ce script."
    fi
    if [ -n "$ADAPTER" ] && [ "$ADAPTER" != "$CONF_ADAPTER" ]; then
        warn "Z2M_ADAPTER=$ADAPTER ignoré : la configuration existante est conservée."
    fi
    PORT=$CONF_PORT
    ADAPTER=$CONF_ADAPTER
    ok "Configuration existante conservée : ${PORT:-port non lu} (pilote ${ADAPTER:-non lu})"
    if [ -n "$PORT" ] && [ ! -e "$PORT" ]; then
        warn "Ce port n'existe pas en ce moment : le dongle est-il branché ?"
    fi
else
    if [ -n "$PORT" ]; then
        [ -e "$PORT" ] || fail "Le port indiqué n'existe pas : $PORT"
    else
        # Les liens by-id plutôt que /dev/ttyUSB0 : leur nom porte le numéro de
        # série du dongle et ne change pas quand on branche un autre
        # périphérique USB ou qu'on change de prise.
        shopt -s nullglob
        PORTS=(/dev/serial/by-id/*)
        shopt -u nullglob
        case ${#PORTS[@]} in
            0) fail "Aucun dongle détecté (rien dans /dev/serial/by-id/).
         Branchez le dongle Zigbee sur le Pi — de préférence au bout d'une rallonge
         USB, loin des ports USB 3 qui brouillent le 2,4 GHz — puis relancez." ;;
            1) PORT=${PORTS[0]} ;;
            *)  echo "    Plusieurs ports série sont présents :"
                for i in "${!PORTS[@]}"; do
                    echo "      $((i + 1))) ${PORTS[$i]}"
                done
                CHOIX=""
                read -rp "    Numéro du dongle Zigbee [1] : " CHOIX || true
                CHOIX=${CHOIX:-1}
                case "$CHOIX" in *[!0-9]*) fail "Choix invalide : $CHOIX" ;; esac
                { [ "$CHOIX" -ge 1 ] && [ "$CHOIX" -le ${#PORTS[@]} ]; } \
                    || fail "Choix invalide : $CHOIX"
                PORT=${PORTS[$((CHOIX - 1))]} ;;
        esac
    fi

    if [ -z "$ADAPTER" ]; then
        ADAPTER=$(guess_adapter "$PORT")
    fi
    if [ -z "$ADAPTER" ]; then
        echo "    Modèle de dongle non reconnu d'après son nom."
        echo "    Pilotes courants : ember (Silicon Labs / EFR32), zstack (Texas"
        echo "    Instruments CC2652/CC2531), deconz (ConBee), zboss, zigate."
        read -rp "    Pilote Zigbee2MQTT [ember] : " ADAPTER || true
        ADAPTER=${ADAPTER:-ember}
    fi
    case "$ADAPTER" in
        ember|zstack|deconz|zigate|zboss|zoh|ezsp) ;;
        *) fail "Pilote inconnu : $ADAPTER (attendu : ember, zstack, deconz, zigate, zboss, zoh)." ;;
    esac
    ok "Dongle : $PORT"
    ok "Pilote : $ADAPTER"
fi

# ---------------------------------------------------------------- Node.js
# Le nodejs de Debian (20) est trop ancien pour Zigbee2MQTT, qui demande
# « ^22.2 || ^24 » (champ engines de son package.json) : on suit sa doc
# officielle (dépôt NodeSource), en visant la 24 plutôt que « lts » — une LTS
# plus récente pourrait devancer ce que Zigbee2MQTT accepte. Rien n'est
# réinstallé si un Node.js assez récent est déjà là.
export DEBIAN_FRONTEND=noninteractive
NODE_MAJOR=0
if command -v node >/dev/null 2>&1; then
    NODE_MAJOR=$(node --version 2>/dev/null | sed -n 's/^v\([0-9][0-9]*\).*/\1/p')
    NODE_MAJOR=${NODE_MAJOR:-0}
fi
if [ "$NODE_MAJOR" -lt "$NODE_MIN" ]; then
    msg "Installation de Node.js (dépôt NodeSource, $NODE_SETUP)…"
    apt-get update -qq
    apt-get install -y -qq curl ca-certificates
    curl -fsSL "https://deb.nodesource.com/$NODE_SETUP" | bash - \
        || fail "L'ajout du dépôt NodeSource a échoué (accès Internet ?)."
    apt-get install -y -qq nodejs
else
    msg "Node.js déjà présent, conservé."
    apt-get update -qq
fi
ok "Node.js : $(node --version)"

msg "Paquets de compilation (modules natifs de Zigbee2MQTT)…"
apt-get install -y -qq git make g++ gcc libsystemd-dev openssl mosquitto-clients python3

# corepack fournit pnpm dans la version exacte réclamée par le dépôt de
# Zigbee2MQTT (champ « packageManager »). Il n'est plus livré avec les Node.js
# les plus récents (retiré à partir de la version 25) : on l'ajoute alors par npm.
if ! command -v corepack >/dev/null 2>&1; then
    msg "corepack absent de ce Node.js : installation par npm…"
    npm install -g corepack >/dev/null
fi
corepack enable
command -v pnpm >/dev/null 2>&1 || fail "pnpm introuvable après « corepack enable »."

# ---------------------------------------------------------------- compte
msg "Compte système $Z2M_USER…"
id "$Z2M_USER" >/dev/null 2>&1 \
    || useradd --system --home "$DATA_DIR" --shell /usr/sbin/nologin "$Z2M_USER"
# dialout : groupe propriétaire des ports série (/dev/ttyUSB*, /dev/ttyACM*).
usermod -aG dialout "$Z2M_USER"
# Le code appartient aussi au compte de service : git, pnpm et la compilation
# tournent sous son nom, jamais en root.
install -d -m 755 -o "$Z2M_USER" -g "$Z2M_USER" "$APP_DIR"
# 750 : ce dossier contient le mot de passe MQTT et la clé du réseau Zigbee.
install -d -m 750 -o "$Z2M_USER" -g "$Z2M_USER" "$DATA_DIR"

# Exécute une commande sous le compte de service, dans le dossier du code.
# HOME explicite : corepack et pnpm y posent leur cache (runuser -u conserve
# sinon le HOME de root, où ce compte ne peut pas écrire).
# COREPACK_ENABLE_DOWNLOAD_PROMPT=0 : corepack ne demande pas de confirmation
# avant de télécharger pnpm (le script resterait bloqué sur la question).
as_z2m() {
    ( cd "$APP_DIR" && runuser -u "$Z2M_USER" -- env HOME="$DATA_DIR" \
          COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1 "$@" )
}

# ---------------------------------------------------------------- code
if systemctl is-active --quiet zigbee2mqtt 2>/dev/null; then
    # On ne remplace pas le code sous un service qui tourne. Le réseau Zigbee
    # est indisponible le temps de la mise à jour.
    msg "Arrêt de Zigbee2MQTT le temps de la mise à jour…"
    systemctl stop zigbee2mqtt
fi

if [ -d "$APP_DIR/.git" ]; then
    msg "Mise à jour du code de Zigbee2MQTT…"
    # Un échec ici (réseau coupé, dépôt retouché à la main) ne doit pas laisser
    # le Zigbee à l'arrêt : on repart avec la version déjà installée.
    as_z2m git pull --ff-only \
        || warn "Mise à jour impossible (« git pull » a échoué) : la version installée est conservée."
else
    [ -z "$(ls -A "$APP_DIR")" ] \
        || fail "$APP_DIR existe, n'est pas vide et n'est pas un clone git de Zigbee2MQTT.
         Déplacez ou supprimez ce dossier puis relancez."
    msg "Téléchargement de Zigbee2MQTT…"
    as_z2m git clone --depth 1 https://github.com/Koenkk/zigbee2mqtt.git "$APP_DIR"
fi

msg "Installation des dépendances et compilation (plusieurs minutes sur un Pi, patience)…"
# --network-concurrency 4 : par défaut pnpm ouvre des dizaines de téléchargements
# à la fois et écrit autant de fichiers en parallèle. Sur une carte SD (6 Mo/s
# mesurés sur le Pi de test) les écritures saturent : charge à 7, requêtes de
# 60 s, erreurs de transfert en rafale — l'installation avance quand même, mais
# donne l'impression d'être plantée. Les messages [WARN] « Request took … » ou
# « Will retry » ne sont pas des échecs.
# Trois essais : ce qui est déjà téléchargé reste dans le magasin de pnpm, une
# reprise ne refait que le manquant.
echo "    Des messages [WARN] « Request took… » ou « Will retry » sont normaux sur"
echo "    carte SD : laissez tourner, n'interrompez pas."
PNPM_OK=0
for ESSAI in 1 2 3; do
    if as_z2m pnpm install --frozen-lockfile --network-concurrency 4; then
        PNPM_OK=1
        break
    fi
    warn "« pnpm install » interrompu (essai $ESSAI sur 3) : reprise dans 15 s…"
    sleep 15
done
[ "$PNPM_OK" -eq 1 ] \
    || fail "« pnpm install » a échoué trois fois (voir les messages ci-dessus).
         Relancez « sudo domopi-zigbee » : les téléchargements déjà faits sont conservés."
# Compilation faite ici plutôt qu'au premier démarrage du service : Zigbee2MQTT
# compile de lui-même s'il ne trouve pas son dossier dist/, mais cela prend plus
# longtemps que les 10 s du chien de garde systemd, qui tuerait le service en
# boucle.
as_z2m pnpm run --if-present build \
    || fail "La compilation de Zigbee2MQTT a échoué (voir les messages ci-dessus)."
Z2M_VERSION=$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' \
              "$APP_DIR/package.json" 2>/dev/null | head -n 1 || true)
ok "Zigbee2MQTT ${Z2M_VERSION:-(version non lue)} prêt dans $APP_DIR"

# ---------------------------------------------------------------- MQTT
if [ "$FIRST_INSTALL" -eq 1 ]; then
    msg "Création du compte MQTT « $Z2M_USER » sur le broker local…"
    PASS=$(openssl rand -hex 16)
    mosquitto_passwd -b "$MQTT_PASSWD" "$Z2M_USER" "$PASS"
    # mosquitto_passwd réécrit le fichier : on remet le propriétaire et les
    # droits posés par install.sh, sans quoi le broker ne pourrait plus le lire.
    chown mosquitto:mosquitto "$MQTT_PASSWD"
    chmod 600 "$MQTT_PASSWD"
    # Un rechargement suffit pour relire le fichier de mots de passe et ne
    # coupe pas les clients connectés (WES, DomoPi).
    systemctl reload mosquitto || systemctl restart mosquitto

    # ------------------------------------------------------------ configuration
    # Pourquoi ces choix (Zigbee2MQTT réécrit ce fichier : y mettre les
    # commentaires serait peine perdue, ils sont donc ici) :
    #   - homeassistant.enabled : c'est par ces annonces (« Home Assistant MQTT
    #     Discovery ») que DomoPi découvre les périphériques Zigbee ;
    #   - device_options.retain : sans lui les états ne sont publiés qu'au
    #     changement — après un redémarrage de DomoPi, une ampoule resterait
    #     « sans réponse » jusqu'à ce qu'on l'actionne. En retained, le broker
    #     redonne le dernier état connu dès l'abonnement ;
    #   - frontend désactivé : cette interface web n'a pas d'authentification
    #     par défaut, et l'appairage se fait depuis DomoPi ;
    #   - advanced.last_seen + availability : horodatage du dernier message
    #     et état en ligne/hors ligne de chaque appareil, affichés par l'onglet
    #     « Zigbee » de DomoPi (qui sait aussi les activer après coup, par
    #     bridge/request/options, sur une installation antérieure) ;
    #   - log_output console seul : les messages partent dans journald, pas
    #     dans des fichiers de log qui useraient la carte SD ;
    #   - network_key / pan_id / ext_pan_id à GENERATE : tirés au hasard au
    #     premier démarrage puis écrits dans ce fichier (les valeurs par défaut
    #     de Zigbee2MQTT sont publiques, donc à ne pas garder) ;
    #   - pas de « rtscts » : le ZBDongle-E n'a que le contrôle de flux
    #     logiciel, l'activer empêcherait toute communication avec lui.
    msg "Écriture de $CONF…"
    # Créé vide en 600 AVANT d'y écrire : le mot de passe n'est jamais lisible
    # par d'autres, même un instant.
    install -m 600 -o "$Z2M_USER" -g "$Z2M_USER" /dev/null "$CONF.new"
    cat > "$CONF.new" <<EOF
version: 5
homeassistant:
  enabled: true
  experimental_event_entities: true
mqtt:
  base_topic: zigbee2mqtt
  server: mqtt://127.0.0.1:1883
  user: $Z2M_USER
  password: '$PASS'
serial:
  port: $PORT
  adapter: $ADAPTER
frontend:
  enabled: false
device_options:
  retain: true
availability:
  enabled: true
advanced:
  last_seen: epoch
  network_key: GENERATE
  pan_id: GENERATE
  ext_pan_id: GENERATE
  channel: 11
  log_output:
    - console
EOF
    # Renommage en dernier : une interruption en cours d'écriture ne laisse pas
    # un fichier tronqué que la relance prendrait pour une configuration valide.
    mv -f "$CONF.new" "$CONF"
    ok "Configuration créée."
else
    msg "Configuration et identifiants MQTT existants, conservés."
    PASS=$(conf_get password)
    [ -n "$PASS" ] || fail "Mot de passe MQTT illisible dans $CONF (clé « password » sous « mqtt »)."
fi

# ---------------------------------------------------------------- systemd
# Unité officielle de Zigbee2MQTT, à trois ajouts près : le compte dédié, le
# dossier de données hors du code (une mise à jour ou une réinstallation du
# code ne touche pas au réseau Zigbee) et le démarrage après le broker.
msg "Service systemd zigbee2mqtt…"
cat > "$UNIT" <<EOF
[Unit]
Description=zigbee2mqtt
After=network.target mosquitto.service

[Service]
Environment=NODE_ENV=production
Environment=ZIGBEE2MQTT_DATA=$DATA_DIR
Type=notify
ExecStart=/usr/bin/node index.js
WorkingDirectory=$APP_DIR
StandardOutput=inherit
StandardError=inherit
WatchdogSec=10s
Restart=always
RestartSec=10s
User=$Z2M_USER

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable zigbee2mqtt >/dev/null 2>&1
# --no-block : l'unité est en Type=notify, un « restart » ordinaire attendrait
# le signal « prêt » et rendrait une erreur brute si Zigbee2MQTT ne démarre
# pas. On préfère surveiller nous-mêmes, pour expliquer l'échec.
systemctl restart --no-block zigbee2mqtt

# ---------------------------------------------------------------- vérification
# Zigbee2MQTT publie son état en retained sur <base_topic>/bridge/state : le
# lire sur le broker prouve d'un coup que le dongle répond, que le service
# tourne et que ses identifiants MQTT sont acceptés.
wait_online() {
    ONLINE=0
    SECONDS=0
    while [ "$SECONDS" -lt 90 ]; do
        STATE=$(mosquitto_sub -h 127.0.0.1 -u "$Z2M_USER" -P "$PASS" \
                -t zigbee2mqtt/bridge/state -C 1 -W 5 2>/dev/null || true)
        # Le service doit aussi être réellement actif : un « online » retained
        # pourrait dater d'une exécution précédente.
        if echo "$STATE" | grep -q online && systemctl is-active --quiet zigbee2mqtt; then
            ONLINE=1
            break
        fi
        # mosquitto_sub rend la main tout de suite si le broker refuse la
        # connexion : cette pause évite de tourner à vide.
        sleep 2
    done
}
msg "Démarrage de Zigbee2MQTT (jusqu'à 90 s)…"
wait_online

if [ "$ONLINE" -ne 1 ]; then
    LOGS=$(journalctl -u zigbee2mqtt -n 25 --no-pager 2>&1 || true)
    echo
    warn "Zigbee2MQTT n'est pas passé « online ». Dernières lignes de son journal :"
    echo "$LOGS" | sed 's/^/    /'
    echo
    if echo "$LOGS" | grep -Eiq 'ezsp|protocol version|not supported'; then
        warn "Cause probable : le FIRMWARE DU DONGLE EST TROP ANCIEN."
        warn "Le pilote « ember » exige un firmware EmberZNet 7.4 ou plus récent, et"
        warn "les ZBDongle-E sortent souvent d'usine en 6.10.x. Pour le mettre à jour :"
        echo "      1. débranchez le dongle du Pi et branchez-le sur un PC ;"
        echo "      2. depuis Chrome ou Edge, ouvrez l'un de ces flasheurs web :"
        echo "           https://dongle.sonoff.tech/"
        echo "           https://darkxst.github.io/silabs-firmware-builder/"
        echo "      3. choisissez un firmware « Zigbee NCP » pour ZBDongle-E,"
        echo "         en version 7.4.4 ou supérieure, et lancez la mise à jour ;"
        echo "      4. rebranchez le dongle sur le Pi et relancez : sudo domopi-zigbee"
        echo
    fi
    fail "Zigbee2MQTT n'a pas démarré. Journal complet : journalctl -u zigbee2mqtt -n 100 --no-pager"
fi
ok "Zigbee2MQTT est en ligne."

# ---------------------------------------------------------------- suivi
# Dernier contact (advanced.last_seen) et disponibilité : affichés par l'onglet
# « Zigbee » de DomoPi. Une configuration créée avant leur ajout ne les a pas,
# et ce script ne réécrit jamais une configuration existante : on les demande
# à Zigbee2MQTT lui-même (bridge/request/options), qui les écrit dans son
# fichier, puis on le redémarre pour qu'il les applique. Rien si déjà actifs.
if ! grep -Eq '^[[:space:]]+last_seen:[[:space:]]*(epoch|ISO)' "$CONF" \
   || ! grep -A3 -E '^availability:' "$CONF" | grep -Eq 'enabled:[[:space:]]*true'; then
    msg "Activation du suivi des appareils (dernier contact, disponibilité)…"
    mosquitto_pub -h 127.0.0.1 -u "$Z2M_USER" -P "$PASS" \
        -t zigbee2mqtt/bridge/request/options \
        -m '{"options":{"advanced":{"last_seen":"epoch"},"availability":{"enabled":true}}}' \
        || warn "Requête refusée par le broker : activez le suivi depuis l'onglet Zigbee de DomoPi."
    sleep 3
    systemctl restart --no-block zigbee2mqtt
    wait_online
    if [ "$ONLINE" -eq 1 ]; then
        ok "Suivi activé."
    else
        fail "Zigbee2MQTT ne repart pas après l'activation du suivi. Journal : journalctl -u zigbee2mqtt -n 100 --no-pager"
    fi
fi

# ---------------------------------------------------------------- DomoPi
# Écriture faite sous le compte « domopi », jamais en root : la base est en
# mode WAL, et SQLite créerait les fichiers -wal/-shm au nom de root — le
# service ne pourrait alors plus écrire dans sa propre base.
# Le mot de passe passe par l'environnement : ni dans la ligne de commande
# (visible de tous par « ps »), ni recopié dans le code Python.
# Pas de redémarrage de DomoPi : il relit ses contrôleurs à chaque cycle.
msg "Contrôleur Zigbee dans DomoPi…"
RES=$( cd / && runuser -u domopi -- env Z2M_PASS="$PASS" Z2M_MQTT_USER="$Z2M_USER" \
       python3 - "$DOMOPI_DB" <<'PY'
import json
import os
import sqlite3
import sys

con = sqlite3.connect(sys.argv[1], timeout=30)
try:
    row = con.execute(
        "SELECT config FROM connectors WHERE type='zigbee2mqtt' ORDER BY id LIMIT 1"
    ).fetchone()
    if row is not None:
        # Déjà là : on n'y touche pas (réglages retouchés dans l'admin), on
        # signale seulement un mot de passe qui ne correspond plus.
        try:
            same = json.loads(row[0] or "{}").get("password") == os.environ["Z2M_PASS"]
        except ValueError:
            same = False
        print("existe" if same else "different")
    else:
        config = {
            "host": "127.0.0.1",
            "port": 1883,
            "username": os.environ["Z2M_MQTT_USER"],
            "password": os.environ["Z2M_PASS"],
            "discovery_prefix": "homeassistant",
            "base_topic": "zigbee2mqtt",
            "live_refresh_s": 10,
        }
        with con:
            con.execute(
                "INSERT INTO connectors(type, name, enabled, config) VALUES (?, ?, 1, ?)",
                ("zigbee2mqtt", "Zigbee", json.dumps(config)),
            )
        print("cree")
finally:
    con.close()
PY
) || fail "Écriture dans la base de DomoPi impossible ($DOMOPI_DB).
         Zigbee2MQTT fonctionne ; ajoutez le contrôleur à la main dans DomoPi
         (Paramètres → Contrôleurs, type Zigbee2MQTT, utilisateur « $Z2M_USER »,
         mot de passe : clé « password » de $CONF)."
case "$RES" in
    cree)      ok "Contrôleur « Zigbee » créé dans DomoPi." ;;
    existe)    ok "Contrôleur Zigbee déjà présent dans DomoPi, conservé." ;;
    different) warn "Un contrôleur Zigbee existe déjà dans DomoPi, mais son mot de passe MQTT"
               warn "n'est pas celui de Zigbee2MQTT. Il n'a pas été modifié : corrigez-le dans"
               warn "Paramètres → Contrôleurs (mot de passe : clé « password » de $CONF)." ;;
    *)         warn "Réponse inattendue lors de la création du contrôleur : $RES" ;;
esac

# ---------------------------------------------------------------- bilan
echo
msg "Zigbee2MQTT est installé et relié à DomoPi !"
echo
echo "  Zigbee2MQTT    : ${Z2M_VERSION:-version non lue} ($APP_DIR)"
echo "  Dongle         : $PORT"
echo "  Pilote         : $ADAPTER"
echo "  Données        : $DATA_DIR (configuration, clé du réseau, appareils appairés)"
echo
echo "  Pour ajouter un appareil — dans DomoPi : Paramètres → Contrôleurs → Zigbee"
echo "  → « Réseau Zigbee » → « Autoriser l'appairage », puis mettez l'appareil en"
echo "  mode appairage."
echo
echo "  Diagnostic     : journalctl -u zigbee2mqtt -f"
echo "  Mise à jour    : relancez « sudo domopi-zigbee » (configuration et"
echo "                   appareils appairés conservés)."
