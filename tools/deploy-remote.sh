#!/bin/bash
# Partie distante du déploiement dev (exécutée sur le Pi par tools/deploy.ps1).
# Extrait /tmp/domopi-deploy.tar.gz dans /opt/domopi, met à jour les
# dépendances si requirements.txt a changé, redémarre le service et vérifie
# que l'API répond (401 attendu sans session).
set -e

old=$(md5sum /opt/domopi/requirements.txt | cut -d" " -f1)
tar -xzf /tmp/domopi-deploy.tar.gz -C /opt/domopi
rm -f /tmp/domopi-deploy.tar.gz
new=$(md5sum /opt/domopi/requirements.txt | cut -d" " -f1)
if [ "$old" != "$new" ]; then
  echo "requirements.txt modifié : mise à jour des dépendances..."
  /opt/domopi/venv/bin/pip install -q -r /opt/domopi/requirements.txt
fi

sudo -n /usr/bin/systemctl restart domopi
# Le démarrage prend ~4 s sur le Pi 4 (lancement de Python + startup de
# l'app ; plus long une fois, si une conversion de données copie la base
# d'abord) : on réessaie jusqu'à 30 s au lieu d'une attente fixe, sinon nginx
# répond 502 et le déploiement est déclaré en échec à tort.
code=000
for i in $(seq 1 30); do
  sleep 1
  code=$(curl -sk -o /dev/null -w "%{http_code}" https://127.0.0.1/api/me || true)
  [ "$code" = "401" ] && break
done
state=$(systemctl is-active domopi || true)
echo "service : $state (prêt en ${i} s)"
[ "$state" = "active" ]
echo "API /api/me : $code"
if [ "$code" != "401" ]; then
  echo "--- derniers logs du service ---"
  journalctl -u domopi -n 20 --no-pager || true
  exit 1
fi
echo "déploiement OK"
