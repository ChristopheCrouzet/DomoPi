# DomoPi

Mini-serveur de **supervision domotique** pour Raspberry Pi 2/3, à installer sur
une Raspbian fraîchement flashée. DomoPi interroge périodiquement vos
périphériques domotiques, historise leurs valeurs, trace des courbes et permet
de piloter les sorties autorisées, le tout derrière une interface web
responsive (smartphone / PC) exposable sur Internet en HTTPS.

Les grandeurs suivies sont quelconques — température, précipitations,
luminosité, pression, humidité, consommation électrique, états de sorties… —
tout périphérique numérique remonté par un connecteur est historisé et tracé
de la même façon (les courbes min/moy/max ont un sens pour n'importe quelle
grandeur physique).

**Notice d'utilisation** : `NOTICE-DomoPi.odt` (installation, contrôleurs,
pages, dépannage, capteurs virtuels, HTTPS ; 11 captures d'écran). Le document
est **le vôtre** : complétez-le. `tools/make_notice.py` en produit une version
de base et **n'écrase jamais** un fichier existant — il dépose sa sortie à côté,
en `NOTICE-DomoPi-genere-AAAAMMJJ.odt` (`--force` pour passer outre).

Connecteurs fournis :

- **eedomus** via l'API locale de la box (`http://<ip>/api/`)
- **WES** (Cartelectronic) via **MQTT** au format Home Assistant Discovery
  (firmware WES ≥ 0.9 bêta 05)

---

## Installation

Sur le Raspberry Pi (Raspbian Lite ou Desktop), copiez le dossier du projet puis :

```bash
sudo bash install.sh
```

L'installeur s'occupe de tout : nginx (HTTPS auto-signé), Mosquitto (broker MQTT
local), Python + l'application, le service systemd et la base SQLite. Il vous
demande un identifiant/mot de passe administrateur et des identifiants MQTT.

À la fin, l'interface est disponible sur **https://<ip-du-pi>/**
(le navigateur affiche un avertissement de sécurité, normal avec un certificat
auto-signé — voir plus bas pour Let's Encrypt).

Le script est **relançable** sans risque : il préserve la configuration, les
identifiants, le certificat et les icônes/fonds déjà ajoutés.

### Prérequis matériels/réseau

- Raspberry Pi 2 ou 3 (ou plus récent), carte SD 8 Go minimum.
- Pour l'exposition Internet : une redirection de port sur votre box vers le Pi,
  **le port 443 seul** — plus le **port 80** si vous voulez un certificat
  Let's Encrypt (voir « Sécurité »), le port 80 ne servant alors qu'à la
  validation et à la redirection vers HTTPS. Ne redirigez jamais le port 1883
  (MQTT) ni le 8000.

---

## Configuration des contrôleurs

Tout se fait dans **Paramètres** (bandeau supérieur, compte admin).

### eedomus (API locale)

1. Sur le portail eedomus : *Mon compte → Paramètres → API*, récupérez
   `api_user` et `api_secret`, et activez l'API locale.
2. Dans DomoPi : *Paramètres → Contrôleurs → Ajouter une box eedomus*.
   Renseignez l'IP locale de la box, `api_user`, `api_secret`.
3. Cliquez **Découvrir les périphériques**, puis cochez ceux à surveiller.

> Remarque : l'API locale eedomus ne fournit pas l'historique
> (`periph.history` est réservé au cloud). DomoPi construit donc son **propre
> historique** par échantillonnage au pas de collecte (5 min par défaut).

### WES Cartelectronic (MQTT)

1. Firmware WES **≥ 0.9 bêta 05** requis.
2. Dans le WES : activez MQTT, pointez-le vers le broker du Pi
   (`<ip-du-pi>:1883`) avec les identifiants MQTT saisis à l'installation.
   Le WES publie alors ses entités au format Home Assistant Discovery.
3. Dans DomoPi : *Paramètres → Contrôleurs → Ajouter un WES (MQTT)*.
   En local, laissez `host = 127.0.0.1`, `port = 1883`, préfixe
   `homeassistant`, et renseignez les identifiants MQTT.
4. Laissez tourner quelques instants (le temps que le WES publie), puis
   **Découvrir les périphériques**.

### Zigbee (ampoules Hue, IKEA, sondes, prises, volets…)

Il faut un **dongle Zigbee USB** branché sur le Pi (testé : SONOFF ZBDongle-E ;
ZBDongle-P et ConBee sont reconnus aussi). Le Zigbee est géré par
[Zigbee2MQTT](https://www.zigbee2mqtt.io), un service à part que DomoPi
installe et pilote :

1. En SSH sur le Pi : `sudo domopi-zigbee`. Le script détecte le dongle,
   installe Node.js et Zigbee2MQTT (plusieurs minutes), lui crée un compte sur
   le broker MQTT local et ajoute le contrôleur **Zigbee** dans DomoPi. Il est
   relançable : il met alors Zigbee2MQTT à jour sans toucher au réseau, et
   active au besoin le suivi du dernier contact et de la disponibilité.
2. Dans DomoPi : onglet **Zigbee** de l'administration (il apparaît dès
   qu'un réseau Zigbee existe ; le bouton *Réseau Zigbee* du contrôleur y
   mène aussi). Cliquez **Autoriser l'appairage** (4 minutes), puis mettez
   l'appareil en mode appairage (ampoule : réinitialisation d'usine ; sonde,
   télécommande : appui long sur son bouton). Son arrivée s'affiche dans le
   fil d'événements, et ses périphériques sont **importés automatiquement**
   dans l'onglet *Périphériques* dès qu'il est identifié.
3. **Renommez** l'appareil directement dans la liste (« Lampe salon »,
   validé en quittant le champ ou par Entrée) : ses périphériques DomoPi
   suivent (« Lampe salon - Blanc »…), sauf ceux dont vous avez déjà
   personnalisé le nom. Cochez ensuite « surveillé » / « pilotable » dans
   *Périphériques* comme pour les autres — ou directement depuis l'onglet
   Zigbee : le chevron **▸ n** en début de ligne déplie l'appareil sur ses
   n périphériques DomoPi, présentés et modifiables exactement comme dans
   *Périphériques* (surveillé, nom, unité, pilotable, échelle, icônes, essai).

L'onglet affiche pour chaque appareil son rôle (**routeur** : il relaie les
messages des autres ; **terminal** : il ne relaie pas — les appareils sur
pile, et certains sur secteur), la qualité de son lien radio, sa pile et son
dernier contact. Si le suivi du dernier contact n'est pas actif, un bouton
**Activer le suivi** le règle dans Zigbee2MQTT. La **carte du maillage**
(bouton *Actualiser la carte*, de quelques secondes à quelques minutes) dessine
qui relaie qui, la qualité de chaque lien et les points faibles ; les relevés
sont conservés et deux relevés peuvent être comparés (par exemple avant et
après l'ajout d'une prise routeur). Le relevé ne change pas les routes :
Zigbee les gère seul ; pour améliorer une zone, on ajoute un routeur ou on
réappaire l'appareil près d'un routeur.

Ce qu'une ampoule devient : un périphérique principal (marche/arrêt et
intensité 0-100 %), plus « … - Blanc » (température de couleur en kelvins) et
« … - Teinte » (couleur, 0-360°) si elle les gère. Prises, volets (position),
sondes (température, humidité, batterie…), capteurs d'ouverture, de présence
ou de fuite et télécommandes (dernière action) sont repris ; les thermostats
et les réglages internes des appareils ne le sont pas.

> **Si Zigbee2MQTT ne démarre pas** : le script affiche son journal. Cause la
> plus fréquente avec un ZBDongle-E neuf : un **firmware trop ancien** (il faut
> EmberZNet ≥ 7.4). Mettez-le à jour depuis un PC avec le flasheur web
> https://dongle.sonoff.tech/ (Chrome ou Edge, firmware « Zigbee NCP »), puis
> relancez `sudo domopi-zigbee`. Branchez de préférence le dongle au bout
> d'une rallonge USB : les ports USB 3 brouillent le 2,4 GHz.

---

## Utilisation

Dans l'administration, **tout est enregistré à la volée** : une case ou une
liste déroulante part au clic, un champ de saisie dès que vous en sortez (un
message « Enregistré » le confirme). Il n'y a aucun bouton « Enregistrer ». Une
valeur refusée par le serveur est signalée et le champ revient à ce qui est
réellement enregistré.

- **Périphériques** : cochez ceux à historiser. Pour les sorties (actionneurs),
  cochez « pilotable » pour autoriser leur commande depuis les pages.
  Associez à chaque périphérique une icône « état actif » et « état inactif ».
  Avec plusieurs contrôleurs, la ligne **« Masquer périph. : »** au-dessus du
  tableau propose une case par contrôleur (Zigbee, eedomus, Yamaha…) pour en
  retirer les périphériques de l'affichage ; le choix est mémorisé par le
  navigateur et ne change rien d'autre (à ne pas confondre avec la colonne
  « Masquer », qui retire un périphérique du choix des nouveaux widgets).
- **Essayer un périphérique et récupérer ses données** : dans le tableau des
  périphériques, cliquez sur le mot **« sortie »** ou **« capteur »** de la
  colonne *Type*. Une fenêtre s'ouvre, composée comme une page de
  visualisation :
  - la **tuile telle que la verront vos lecteurs** — de quoi tester un ordre
    marche/arrêt, un gradateur ou une consigne et vérifier le format affiché ;
  - **« Télécharger les données régulières »** : toutes les mesures au pas de
    collecte, en fichier **ODS** (LibreOffice Calc, Excel) ;
  - **« Télécharger les données synthétiques »** : un min / moyenne / max par
    jour, archives comprises — donc bien au-delà de la rétention du brut ;
  - **« Effacer l'historique »** : supprime les mesures de ce périphérique
    (confirmation demandée) ; la valeur courante et les widgets sont conservés ;
  - le **graphe** habituel, avec ses boutons de période ;
  - un **diagnostic** : contrôleur, valeur courante, âge de la dernière
    lecture, et — pour un appareil MQTT — état de la connexion au broker,
    topic d'état, **date et contenu du dernier message reçu**, template
    appliqué et valeur extraite, topic et charges utiles de commande. C'est là
    qu'on voit pourquoi une valeur ne remonte pas : appareil qui n'annonce
    aucun topic d'état, topic annoncé mais jamais publié, ou template qui ne
    correspond pas au message reçu.

  Tant que la fenêtre reste ouverte, la tuile et le diagnostic sont
  **actualisés toutes les 5 secondes** : agissez sur l'appareil lui-même
  (interrupteur mural, interface du WES) et vous voyez la valeur suivre.
  Les trois tuiles de données n'apparaissent que si des mesures ont été
  enregistrées.
- **Pages** : arborescentes, plusieurs racines possibles. Chaque page a un fond
  paramétrable (couleur ou image), et une option « double rendu » pour définir
  des widgets différents sur smartphone et sur PC. On y pose des widgets :
  périphérique (icône + valeur), graphe, lien vers une autre page, ou texte.
- **Graphes** : boutons de période configurables (par défaut 24 h, 4 j, 15 j,
  30 j, 90 j et 6 mois) dans Paramètres → onglet « Paramètres » → **« Paramétrage
  des courbes »** : pour chaque durée, libellé du bouton et affichage au choix —
  **« Toute la courbe »** (chaque mesure au pas de collecte, limité à la
  rétention du brut) ou **« Min / Moy / Max »** (trois courbes, pas horaire
  sous 15 jours puis journalier, en puisant dans les archives au-delà de la
  rétention du brut).
- **Zoom sur un graphe** : à la souris, un clic maintenu puis glissé dessine un
  rectangle de zoom (un axe n'est retenu que si le glissé dépasse ~6 px dessus —
  un glissé horizontal zoome donc le temps seul) ; au doigt, deux doigts qu'on
  écarte zooment, qu'on rapproche dézooment (axe par axe, selon l'écartement
  en largeur et en hauteur), et la courbe suit les doigts — deux doigts
  déplacés sans les écarter font glisser la fenêtre. Deux boutons
  apparaissent alors sous le graphe :
  **« Zoom précédent »** (échelle d'avant la dernière action) et **« Zoom
  initial »** (échelle d'origine). Le zoom ne fait que changer l'échelle des
  points déjà affichés — changer de période le remet à zéro.
- **Journal** : bouton dans le bandeau. Verbosité réglable dans Paramètres :
  *verbeux* (chaque changement), *moyen* (actions + warnings + erreurs),
  *erreurs* (absences de réponse et erreurs seules). Purge automatique
  **hebdomadaire** au-delà de la rétention configurée.
- **Pilotage** : clic sur une sortie pilotable = bascule marche/arrêt. Si une
  **échelle** est affectée à la sortie (gradateur de lampe, ouverture partielle
  de volet, consigne de chauffage, mode de radiateur…), un double-clic ou un
  appui long ouvre le réglage : curseur borné et cranté selon l'échelle, plus
  une série de boutons de valeurs prédéfinies (avec texte et icône optionnels).
  Les échelles se définissent dans Paramètres → onglet « Paramètres » : unité
  optionnelle (recopiée sur le périphérique au moment du choix de l'échelle),
  plage min/max, résolution, tempo d'auto-validation du curseur, barre
  masquable, et 2 à 20 valeurs. Les capteurs virtuels d'une box (consignes,
  modes eedomus…) peuvent aussi être marqués pilotables et recevoir une
  échelle. Si la valeur courante correspond à une valeur de la série,
  son icône et son texte s'affichent sur la tuile ; sinon, pour un état
  partiel, l'icône révèle visuellement le niveau (icône « on » découpée à
  hauteur de la position sur l'échelle, superposée à l'icône « off »). Une
  échelle peut aussi remplacer la bascule marche/arrêt du clic court par
  l'ouverture directe du réglage (utile pour les consignes).
- **Capteurs virtuels** : capteurs **calculés par formule** à partir des autres
  capteurs (onglet Périphériques, section « Capteurs virtuels »). Une formule
  combine constantes, opérateurs `+ - * /`, parenthèses, références
  `{Nom du capteur}` et fonctions : `Deriver({compteur}, 1h)` (dérivée par
  heure — ex. puissance kW depuis un compteur d'énergie kWh, durée de 6min à
  24h) et `Min` / `Max` / `Moy` (`{capteur}`, plage glissante en h/min, ou
  `heure` / `jour` courants, ou `hier` — journée d'hier complète). Exemple :
  `Deriver({Compteur EDF}, 1h) - {Départ Chauffage} - {Départ Cumulus}`.
  L'éditeur (bouton `…`) valide la formule en direct et liste fonctions et
  capteurs insérables d'un clic. La valeur est recalculée et historisée à
  chaque cycle de collecte (graphes compris) ; un calcul impossible (division
  par zéro…) affiche *invalide* sur la tuile et laisse un trou dans le graphe.
  Un élément virtuel **sans formule** est un état **réglable à la main** :
  marqué pilotable (avec échelle, icônes et unité au besoin), il se règle
  depuis sa tuile comme une sortie et sa valeur est historisée s'il est
  surveillé — pratique pour une consigne ou un mode purement logiciel,
  utilisable ensuite dans les formules d'autres capteurs virtuels. La colonne
  **Type** suit d'ailleurs la formule : **sortie** tant qu'il n'y en a pas,
  **capteur** dès qu'une formule est posée. Une sortie peut rester non
  pilotable (simple état affiché) ; et comme dans le tableau des
  périphériques, ce mot est un lien vers la fenêtre d'essai et d'export.
- **Icônes** : l'onglet « Icônes et fonds de page » accepte vos propres
  fichiers SVG/PNG, et propose un bouton « ✨ **Générer par IA** »
  (administrateur) : décrivez l'icône souhaitée, prévisualisez les
  propositions (dessinées dans le style du jeu intégré), affinez par
  retouches successives — la conversation continue tant que le dialogue est
  ouvert — puis validez pour les ajouter à la galerie. Nécessite une clé API
  Anthropic dans `/etc/domopi/domopi.env` (`ANTHROPIC_API_KEY=sk-ant-…`, puis
  `sudo systemctl restart domopi`) ; chaque génération consomme quelques
  centimes de crédit API. Sans clé configurée, le bouton affiche une erreur
  explicite et le reste de DomoPi fonctionne normalement.
- **Comptes** : un administrateur, plus des comptes « lecteur » (consultation et
  pilotage des sorties autorisées, sans accès aux réglages).

### Scénarios

Onglet **« Scénarios »** de l'administration. Un scénario se **déclenche** sur
un événement, vérifie une **condition**, puis exécute ses **actions** dans
l'ordre. Rien n'est codé en dur : seuils, heures, durées, équipements,
séquences et messages se règlent dans l'éditeur.

- **Déclencheurs** (combinables en ET / OU, groupes imbriqués) : franchissement
  de seuil (montée, descente ou les deux, avec hystérésis), changement d'état
  tout-ou-rien (front montant, descendant ou les deux), valeur précise (mode,
  bouton de télécommande), intrusion (liste de détecteurs Zigbee de mouvement
  et d'ouverture), séquence de boutons d'une télécommande, calendrier (date
  précise, heure quotidienne avec jours de la semaine, plage horaire), jour
  Tempo (bleu, blanc, rouge — aujourd'hui ou demain), périodicité (toutes les
  N secondes, minutes, heures ou jours), demande manuelle (bouton).
  Dans un groupe **ET**, le scénario part quand l'un des éléments se produit
  **et** que les autres sont réunis (« porte ouverte ET entre 22 h et 6 h »).
- **Conditions** (ET / OU imbriqués, vide = toujours vraie) : valeur d'un
  périphérique comparée par =, ≠, <, >, ≤, ≥ — avec en option « vraie depuis
  au moins N secondes » (délai d'armement) —, état d'un autre scénario (en
  cours, inactif, activé, désactivé), plage horaire, jour Tempo.
- **Actions** : commande d'un périphérique (marche, arrêt, position de volet,
  intensité… — la valeur proposée suit le périphérique : marche/arrêt pour un
  tout-ou-rien, liste des boutons pour une échelle à boutons seuls, nombre
  entre le minimum et le maximum pour une autre échelle), calcul par formule écrit dans une sortie virtuelle, lancer /
  arrêter / activer / désactiver un autre scénario, notification, pause.
- **Durées** : une commande peut durer (fixe, calculée par formule, ou valeur
  d'un périphérique). Dans le modèle
  de recharge, la durée est la **valeur du bouton** demandé : chaque bouton de
  l'échelle « Recharge voiture » vaut une durée en minutes et porte le niveau
  en libellé (43 → « 10 % ») — pour retoucher une durée ou ajouter un niveau,
  on modifie l'échelle, et seulement elle. À la fin, l'**action inverse** est
  exécutée (« off » par défaut, ou « @prev » pour remettre la valeur d'avant).
  Les échéances survivent à un redémarrage du Pi, un échec de l'action de fin
  est retenté chaque minute, et toute durée est plafonnée (coupure de
  sécurité, réglable par action ou globalement).
- **Options** : nouveau déclenchement pendant l'exécution — *ignorer*,
  *remplacer* ou *mettre en attente* ; *condition de maintien* (le scénario
  s'arrête dès que sa condition devient fausse) ; la désactivation interrompt
  ou non l'exécution en cours. **Arrêter** un scénario exécute ses actions de
  fin.
- **Données du système** (mode, alarme armée, boutons de demande, résultats de
  calcul) : ce sont des **sorties virtuelles** (capteur virtuel sans formule).
  Elles s'affichent en tuile et se pilotent depuis le téléphone ; une échelle
  « boutons seuls » en fait un bouton à plusieurs niveaux.
- **Modèles** : « Modèle : alarme » et « Modèle : recharge de voiture » créent
  en un clic les sorties virtuelles et les scénarios correspondants ; vous ne
  choisissez que vos équipements (détecteurs, sirène, télécommande, prise).
  Tout se retouche ensuite dans l'éditeur. Sur intrusion, l'alarme fait un
  **bip court**, envoie la **notification**, laisse un **délai avant la
  sirène** (30 s par défaut, réglable) pour désarmer depuis le téléphone ou la
  télécommande, puis lance le **bip continu**. Une alarme créée avant ce
  réglage s'adapte dans l'éditeur : dans « Alarme - Intrusion », placer la
  notification juste après le bip court et ajouter une action **Pause** avant
  le lancement du bip continu.
- **Réglages des scénarios** : source de la couleur **Tempo** (le périphérique
  qui la donne : capteur du WES, de la box ou sortie virtuelle — texte
  bleu/blanc/rouge ou code 1/2/3), adresse de **notification** (HTTP POST au
  format ntfy ; vide = notifications au journal seulement), cadence de lecture
  des box interrogées en HTTP (eedomus, Yamaha ; les contrôleurs MQTT — WES,
  Zigbee — sont lus à chaque seconde), durée maximale par défaut.

Chaque exécution est tracée dans le journal ; un scénario qui se redéclenche
en boucle (il modifie ce qui le déclenche) est désactivé automatiquement.

### Notifications push sur le téléphone

Les notifications des scénarios (intrusion de l'alarme…) arrivent **sur le
téléphone, appli fermée et écran verrouillé**, sans service tiers à créer.

**Sur iPhone** (iOS 16.4 ou plus récent), une seule fois par appareil :

1. Ouvrez DomoPi dans **Safari** (adresse HTTPS habituelle), touchez
   **Partager** puis **« Sur l'écran d'accueil »**.
2. Ouvrez DomoPi **depuis cette icône** (pas depuis Safari, ni depuis une
   icône créée avec l'app Raccourcis) et reconnectez-vous : l'appli de l'écran
   d'accueil a sa propre session.
3. Touchez la **cloche 🔔** du bandeau, nommez l'appareil, **Activer les
   notifications**, puis acceptez la demande d'iOS. « Envoyer un test » vérifie
   la chaîne de bout en bout.

Ensuite l'appli peut être fermée : les notifications arrivent quand même.
Supprimer l'icône de l'écran d'accueil supprime l'abonnement. Les
notifications suivent les réglages d'iOS (Concentration, Ne pas déranger) :
iOS ne permet pas les « alertes critiques » à une appli web.

Les appareils abonnés sont listés dans **Paramètres → Scénarios → Réglages des
scénarios** (compte, service, dernier envoi réussi), avec « Tester » et
« Retirer ». Un abonnement que le service push déclare expiré est retiré
automatiquement. Les messages sont chiffrés pour l'appareil : Apple ne peut pas
les lire. Prévu, pas encore validé : Android (Chrome), qui fonctionne sur le
même principe sans passer par l'écran d'accueil.

---

## Sécurité

- HTTPS obligatoire (redirection 80 → 443), en-têtes de durcissement,
  HSTS, limitation de débit sur `/api/login`.
- Mots de passe hachés en PBKDF2-SHA256 (200 000 itérations).
- Sessions par cookie signé HMAC (`HttpOnly`, `Secure`, `SameSite=strict`),
  valables 12 h.
- L'application n'écoute qu'en local (127.0.0.1:8000) ; seul nginx est exposé.

### Passer à un certificat Let's Encrypt (optionnel)

Prérequis : un nom de domaine public pointant sur votre connexion (un
`monnom.hd.free.fr` de Freebox convient) **et la redirection du port 80** vers
le Pi, en plus du 443 — c'est par le port 80 que Let's Encrypt vient déposer et
relire son jeton de validation (challenge HTTP-01), à l'émission comme à chaque
renouvellement. Sans lui, aucune émission n'est possible : le domaine étant
géré par le fournisseur, la validation par DNS ne vous est pas accessible.

Tout est fait par un script posé par l'installeur, à lancer en session SSH :

```bash
sudo domopi-https mondomaine.exemple.fr
```

Il installe certbot au besoin, vérifie que le nom se résout et que le jeton de
validation est bien servi en clair, fait une **répétition à blanc** (serveur de
test, sans consommer le quota d'émission), demande le certificat, branche nginx
dessus, recharge, puis contrôle le renouvellement automatique. Relançable sans
risque : un certificat déjà valide n'est pas réémis.

Ce qu'il fait, si vous préférez le faire à la main :

```bash
sudo apt install certbot
sudo certbot certonly --webroot -w /var/www/certbot -d mondomaine.exemple.fr \
     --agree-tos -m vous@exemple.fr
D=mondomaine.exemple.fr
sudo ln -sfn /etc/letsencrypt/live/$D/fullchain.pem /etc/domopi/tls/domopi.crt
sudo ln -sfn /etc/letsencrypt/live/$D/privkey.pem   /etc/domopi/tls/domopi.key
sudo nginx -t && sudo systemctl reload nginx
```

`--webroot` s'appuie sur le bloc `/.well-known/acme-challenge/` déjà présent
dans la configuration nginx livrée : nginx n'est ni arrêté ni modifié. Le site
est branché par des **liens** et non par une copie, parce que `install.sh`
réécrit `nginx-domopi.conf` à chaque passage et que certbot remplace les
fichiers à chaque renouvellement.

Le renouvellement est automatique (minuteur `certbot.timer`) ; nginx est
rechargé par le crochet global
`/etc/letsencrypt/renewal-hooks/deploy/domopi-reload-nginx.sh`, posé lui aussi
par le script. À vérifier une fois :

```bash
sudo certbot renew --dry-run
systemctl list-timers certbot.timer
```

Note pour les domaines `*.hd.free.fr` : `free.fr` n'étant pas sur la *Public
Suffix List*, tous les abonnés Free partagent le même quota d'émission chez
Let's Encrypt. Si l'émission est refusée pour dépassement de quota (« too many
certificates already issued »), la solution est un nom de domaine à vous
(quelques euros par an), qui ouvre en prime la validation DNS-01 — donc sans
exposer le port 80.

---

## Exploitation

```bash
systemctl status domopi          # état du service applicatif
journalctl -u domopi -f          # logs applicatifs (niveau système)
systemctl restart domopi         # redémarrer après une mise à jour
systemctl status nginx mosquitto # reverse proxy et broker MQTT
```

Emplacements :

| Élément                | Chemin                          |
|------------------------|---------------------------------|
| Application            | `/opt/domopi`                   |
| Base SQLite + secret   | `/var/lib/domopi`               |
| Config (admin, TLS)    | `/etc/domopi`                   |
| Service systemd        | `/etc/systemd/system/domopi.service` |
| Config nginx           | `/etc/nginx/sites-available/domopi`  |
| Config Mosquitto       | `/etc/mosquitto/conf.d/domopi.conf`  |

---

## Sauvegarde et restauration

Tout se fait depuis l'interface : **Paramètres → « Réglages généraux et
comptes » → « Sauvegarde et restauration »**.

Une sauvegarde est une archive `.tar.gz` réunissant **toutes les données
utilisateur** : la base complète (réglages, contrôleurs *avec leurs
identifiants*, périphériques, échelles, pages et widgets, comptes, historique
des mesures et journal), les icônes, les fonds de page et la clé de signature
des sessions, la clé d'application des notifications push (les téléphones
abonnés continuent de recevoir après une restauration). Elle est écrite en `0600` dans `/var/lib/domopi/backups`
(dossier réglable) et **contient des identifiants : traitez-la comme un
secret**.

Ne sont pas sauvegardés, car hors de portée du service : `/etc/domopi/domopi.env`
(mot de passe admin initial, `ANTHROPIC_API_KEY`), le certificat TLS de
`/etc/domopi/tls/` et les configurations nginx/mosquitto — ces trois-là sont
reposés par `install.sh` sur une machine neuve.

- **Sauvegarder maintenant** lance l'archive immédiatement ; l'avancement
  s'affiche sous les boutons et l'opération se poursuit même si vous quittez la
  page.
- **Sauvegardes automatiques** : donnez la date et l'heure de la prochaine
  sauvegarde, une périodicité, puis cochez « Activer » (la case se refuse tant
  que l'échéance n'est pas renseignée) — tous les jours, tous les
  2 jours, chaque semaine ou 2 semaines, tous les mois, 2 mois, 6 mois ou tous
  les ans). L'heure choisie est conservée d'une échéance à l'autre ; si le Pi
  était éteint, une seule sauvegarde de rattrapage est faite au redémarrage.
- **Archives conservées** : au-delà de ce nombre, les plus anciennes archives
  *générées automatiquement* sont supprimées après chaque sauvegarde (0 =
  illimité). Les archives importées ou déposées à la main ne sont jamais
  purgées.
- **Export FTP** (optionnel) : chaque archive réussie est déposée sur un serveur
  FTP — serveur, port, dossier distant (créé s'il manque), mode anonyme ou
  identifiants, mode **PASV** et **FTPS** (TLS explicite, recommandé puisque
  l'archive contient vos identifiants de box). Le bouton « Tester la connexion
  FTP » vérifie l'accès *et* le droit d'écriture. Un échec d'envoi n'annule pas
  la sauvegarde locale : il est consigné dans le journal.
- **Dossier des sauvegardes** : par défaut `/var/lib/domopi/backups`. Pour
  écrire ailleurs (disque USB…), ajoutez le chemin à `ReadWritePaths=` dans
  `/etc/systemd/system/domopi.service` puis
  `systemctl daemon-reload && systemctl restart domopi` — sinon systemd refuse
  l'écriture et l'interface le signale.

### Restaurer

Chaque archive listée offre **Restaurer**, **Télécharger** et **Supprimer** ; le
champ d'import permet d'envoyer une archive depuis votre PC (utile pour migrer
vers un nouveau Pi). La restauration est sélective :

| À restaurer | Effet |
|---|---|
| Icônes et fonds de page | Les fichiers de même nom sont remplacés, les autres conservés. |
| Historiques des capteurs présents dans les deux versions | **Fusion** : les capteurs sont appariés par contrôleur + identifiant (à défaut par nom) et seuls les trous sont comblés — les mesures déjà en base ne sont jamais écrasées. |
| Tout restaurer, paramètres compris | **Écrase la base actuelle** par celle de l'archive : réglages, contrôleurs, périphériques, échelles, pages, widgets, comptes. Au choix, la base de l'archive *à l'identique*, ou en conservant l'historique accumulé depuis la sauvegarde (les mesures actuelles sont réinjectées après l'écrasement). |

Après une restauration complète, **les comptes et mots de passe sont ceux de
l'archive**. La clé de session n'est remplacée que si vous cochez l'option
correspondante (cela déconnecte immédiatement tout le monde).

Sauvegarde et restauration s'excluent l'une l'autre et se déroulent côté
serveur : la supervision continue de tourner pendant l'opération.

---

Pour les détails techniques (architecture, ajout d'un connecteur, conventions),
voir **CLAUDE.md**.
