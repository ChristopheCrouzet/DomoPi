/* DomoPi — interface d'administration. */
(function () {
  const $ = s => document.querySelector(s);
  let icons = [], backgrounds = [], devices = [], pages = [], scales = [],
      currentWePage = null, scSettings = null;

  const api = async (url, opts) => {
    const r = await fetch(url, Object.assign({ headers: { "Content-Type": "application/json" } }, opts));
    if (r.status === 401 || r.status === 403) { location.href = "/"; throw new Error("auth"); }
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
    return r.json();
  };
  /* ms : durée d'affichage — allongée pour les messages longs qu'on veut avoir
     le temps de lire (résultat du test FTP). */
  const toast = (msg, ms = 2600) => {
    const t = document.createElement("div");
    t.className = "toast"; t.textContent = msg;
    document.body.appendChild(t); setTimeout(() => t.remove(), ms);
  };
  const esc = s => String(s ?? "").replace(/[&<>"]/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  /* Tuiles et graphes du dialogue « Tester et exporter » : même code que le
     visualiseur (tile.js). Le dialogue #zoom-dlg lui est réservé — #dlg porte
     déjà le dialogue d'où la tuile est ouverte. */
  DomoTile.configure({
    api, toast, dlg: $("#zoom-dlg"), body: $("#zoom-body"),
    onAck: id => ackDevice(id),
  });
  /* Après une commande, on relit le périphérique et on remplace sa tuile :
     l'icône et la valeur reflètent l'action sans attendre le cycle du poller. */
  async function ackDevice(id) {
    try {
      const rows = await api("/api/devices/refresh", { method: "POST",
        body: JSON.stringify({ ids: [id] }) });
      rows.forEach(r => {
        const d = devices.find(x => x.id === r.id);
        if (d) { d.last_value = r.last_value; d.last_seen = r.last_seen; }
      });
    } catch { return; }                       // silencieux : simple confort
    const grid = $("#pb-grid"), d = devices.find(x => x.id === id);
    if (grid && grid.firstElementChild && d)
      grid.firstElementChild.replaceWith(
        DomoTile.card(d, { label: d.name, onChart: () => {} }));
  }

  function dialog(html, onOpen) {
    const dlg = $("#dlg"); $("#dlg-body").innerHTML = html;
    dlg.onclose = null;          // la fenêtre d'essai y accroche son suivi
    dlg.classList.remove("wide"); // l'éditeur de scénarios l'élargit
    if (onOpen) onOpen(dlg);
    dlg.showModal();
    return dlg;
  }

  /* ============================================ réglages */
  /* Durées des graphes ([{label, span_s, mode}]) — mêmes défauts que le serveur
     (db.py:DEFAULT_SETTINGS) et le visualiseur (app.js). */
  const DEFAULT_RANGES = [
    { label: "24 h", span_s: 86400, mode: "raw" },
    { label: "4 j", span_s: 345600, mode: "raw" },
    { label: "15 j", span_s: 1296000, mode: "minmax" },
    { label: "30 j", span_s: 2592000, mode: "minmax" },
    { label: "90 j", span_s: 7776000, mode: "minmax" },
    { label: "6 mois", span_s: 15724800, mode: "minmax" }];
  let chartRanges = DEFAULT_RANGES;

  const fmtSpan = s => s % 86400 === 0
    ? (s / 86400) + " jour" + (s / 86400 > 1 ? "s" : "")
    : (s / 3600) + " heure" + (s / 3600 > 1 ? "s" : "");

  /* Enregistre immédiatement (comme les échelles) : le serveur valide,
     normalise et trie par durée croissante. */
  async function saveRanges(next) {
    next = next.slice().sort((a, b) => a.span_s - b.span_s);
    await api("/api/settings", { method: "PUT", body: JSON.stringify({
      chart_ranges: JSON.stringify(next) }) });
    chartRanges = next;
    DomoTile.setRanges(chartRanges);          // graphe du dialogue d'essai
    renderRanges();
  }

  function renderRanges() {
    const box = $("#ranges-list");
    box.innerHTML = "";
    chartRanges.forEach((r, i) => {
      const div = document.createElement("div");
      div.className = "card"; div.style.marginBottom = ".5rem"; div.style.minHeight = "0";
      div.innerHTML = `<div class="row">
        <div><b>${esc(r.label)}</b> <span class="muted">— ${fmtSpan(r.span_s)} ·
          ${r.mode === "raw" ? "toute la courbe" : "min / moy / max"}</span></div>
        <div class="fix"><button class="btn sm" data-a="edit">Modifier</button></div>
        <div class="fix"><button class="btn sm danger" data-a="del">Supprimer</button></div></div>`;
      div.querySelector("[data-a=edit]").onclick = () => rangeForm(r, i);
      div.querySelector("[data-a=del]").onclick = async () => {
        if (chartRanges.length <= 1) return toast("Conserver au moins une durée de graphe");
        if (!confirm(`Supprimer la durée « ${r.label} » ?`)) return;
        try { await saveRanges(chartRanges.filter((_, j) => j !== i)); }
        catch (e) { return toast(e.message); }
        toast("Durée supprimée");
      };
      box.appendChild(div);
    });
  }

  function rangeForm(r, idx) {
    const days = r.span_s % 86400 === 0;
    dialog(`<h2 style="margin-top:0">${idx != null ? "Modifier la durée" : "Nouvelle durée"}</h2>
      <label>Libellé du bouton (vide = automatique)</label>
      <input id="rg-label" type="text" maxlength="12" placeholder="ex. 15 j"
             value="${esc(r.label || "")}">
      <div class="row">
        <div><label>Durée</label><input id="rg-dur" type="number" min="1"
          value="${r.span_s / (days ? 86400 : 3600)}"></div>
        <div><label>Unité</label><select id="rg-unit">
          <option value="3600" ${days ? "" : "selected"}>heures</option>
          <option value="86400" ${days ? "selected" : ""}>jours</option></select></div>
      </div>
      <label>Affichage</label><select id="rg-mode">
        <option value="raw" ${r.mode === "raw" ? "selected" : ""}>Toute la courbe (mesures brutes)</option>
        <option value="minmax" ${r.mode !== "raw" ? "selected" : ""}>Min / Moy / Max (agrégé)</option></select>
      <div class="row" style="margin-top:1rem">
        <button class="btn primary" id="rg-save">Enregistrer</button>
        <button class="btn" id="rg-cancel">Annuler</button></div>`, dlg => {
      dlg.querySelector("#rg-cancel").onclick = () => dlg.close();
      dlg.querySelector("#rg-save").onclick = async () => {
        const n = parseInt(dlg.querySelector("#rg-dur").value, 10);
        const unit = +dlg.querySelector("#rg-unit").value;
        if (!(n > 0)) return toast("Durée invalide");
        const label = dlg.querySelector("#rg-label").value.trim()
          || n + (unit === 86400 ? " j" : " h");
        const item = { label, span_s: n * unit,
                       mode: dlg.querySelector("#rg-mode").value };
        const next = chartRanges.slice();
        if (idx != null) next[idx] = item; else next.push(item);
        try { await saveRanges(next); } catch (e) { return toast(e.message); }
        dlg.close();
        toast("Réglages des courbes enregistrés");
      };
    });
  }

  $("#range-add").onclick = () => rangeForm({ label: "", span_s: 86400, mode: "minmax" }, null);

  async function loadSettings() {
    const s = await api("/api/settings");
    $("#s-title").value = s.site_title || "";
    $("#s-interval").value = s.poll_interval_s || 300;
    $("#s-retention").value = s.raw_retention_days || 120;
    $("#s-jlevel").value = s.journal_level || "medium";
    $("#s-jret").value = s.journal_retention_days || 30;
    $("#s-sig").value = s.display_sig_digits || 5;
    // ?? et non || : « Aucun » est la chaîne vide, valeur légitime
    $("#s-thou").value = s.display_thousands_sep ?? " ";
    $("#s-dec").value = s.display_decimal_sep || ",";
    try {
      const cr = JSON.parse(s.chart_ranges);
      if (Array.isArray(cr) && cr.length) chartRanges = cr;
    } catch { /* réglage absent (base antérieure) : défauts */ }
    // Le dialogue d'essai affiche les valeurs comme le visualiseur.
    DomoTile.setDisplay({ sig: Math.max(3, parseInt(s.display_sig_digits, 10) || 5),
                          thou: s.display_thousands_sep ?? " ",
                          dec: s.display_decimal_sep || "," });
    DomoTile.setRanges(chartRanges);
    renderRanges();
    fillBackupSettings(s);
    scSettings = s;
    if (devices.length) fillScenarioSettings(s);
  }
  /* Enregistrement à la volée, comme le tableau des périphériques : chaque
     champ part à la sortie de la cellule (« change »), aucun bouton
     « Enregistrer ». Un refus du serveur (400) affiche le message et
     recharge les réglages, pour que l'écran ne montre jamais une valeur qui
     n'est pas en base. `get` permet de normaliser la valeur, ou de renvoyer
     null pour ne rien envoyer ; `after` s'exécute une fois l'enregistrement
     confirmé. */
  function wireSetting(sel, key, get, after) {
    const el = $(sel);
    el.addEventListener("change", async () => {
      // Bornes déclarées dans le HTML (min/max) : sans bouton pour arbitrer,
      // une valeur hors plage ou un champ numérique vidé sont refusés tout de
      // suite et l'affichage repart de la base.
      if (el.type === "number" && (el.value === "" || !el.checkValidity())) {
        toast(el.validationMessage || "Valeur invalide");
        return loadSettings();
      }
      const v = get ? get(el)
        : (el.type === "checkbox" ? (el.checked ? "1" : "0") : el.value);
      if (v === null) return;
      try {
        await api("/api/settings", { method: "PUT",
          body: JSON.stringify({ [key]: String(v) }) });
      } catch (e) { toast(e.message); return loadSettings(); }
      toast("Enregistré");
      if (after) after();
    });
  }

  [["#s-title", "site_title"],
   ["#s-interval", "poll_interval_s"],
   ["#s-retention", "raw_retention_days"],
   ["#s-jlevel", "journal_level"],
   ["#s-jret", "journal_retention_days"],
   ["#s-sig", "display_sig_digits"],
   ["#s-thou", "display_thousands_sep"],
   ["#s-dec", "display_decimal_sep"]].forEach(([sel, k]) => wireSetting(sel, k));

  /* ============================================ connecteurs */
  const LIVE_FIELD = ["live_refresh_s",
    "Rafraîchissement des widgets affichés (secondes, 0 = désactivé, min 5)"];
  const CONN_FIELDS = {
    eedomus: [["host", "Adresse IP de la box eedomus"],
              ["api_user", "api_user (portail eedomus → Mon compte → Paramètres → API)"],
              ["api_secret", "api_secret"],
              LIVE_FIELD],
    wes_mqtt: [["host", "Broker MQTT (127.0.0.1 = Mosquitto local du Raspberry)"],
               ["port", "Port (1883)"],
               ["username", "Utilisateur MQTT (optionnel)"],
               ["password", "Mot de passe MQTT (optionnel)"],
               ["discovery_prefix", "Préfixe discovery (homeassistant)"],
               LIVE_FIELD],
    yamaha: [["host", "Adresse IP de l'ampli Yamaha"],
             ["vol_min_db", "Volume à 0 % (dB, défaut -80.5)"],
             ["vol_max_db", "Volume à 100 % (dB, défaut 16.5 — mettre 0 pour un maxi raisonnable)"],
             LIVE_FIELD],
    zigbee2mqtt: [["host", "Broker MQTT (127.0.0.1 = Mosquitto local du Raspberry)"],
                  ["port", "Port (1883)"],
                  ["username", "Utilisateur MQTT (celui de Zigbee2MQTT)"],
                  ["password", "Mot de passe MQTT"],
                  ["discovery_prefix", "Préfixe discovery (homeassistant)"],
                  ["base_topic", "Topic de base de Zigbee2MQTT (zigbee2mqtt)"],
                  LIVE_FIELD],
  };
  const CONN_DEFAULTS = {
    eedomus: { host: "", api_user: "", api_secret: "", live_refresh_s: 10 },
    wes_mqtt: { host: "127.0.0.1", port: 1883, username: "", password: "",
                discovery_prefix: "homeassistant", live_refresh_s: 10 },
    yamaha: { host: "", vol_min_db: -80.5, vol_max_db: 16.5, live_refresh_s: 10 },
    zigbee2mqtt: { host: "127.0.0.1", port: 1883, username: "zigbee2mqtt", password: "",
                   discovery_prefix: "homeassistant", base_topic: "zigbee2mqtt",
                   live_refresh_s: 10 },
  };
  const isMqtt = c => c.type === "wes_mqtt" || c.type === "zigbee2mqtt";

  async function loadConnectors() {
    const list = (await api("/api/connectors"))
      .filter(c => c.type !== "virtual");   // interne (capteurs virtuels)
    $("#conn-list").innerHTML = list.length ? "" :
      "<p class='muted'>Aucun contrôleur configuré pour l'instant.</p>";
    for (const c of list) {
      const div = document.createElement("div");
      div.className = "card"; div.style.marginBottom = ".5rem"; div.style.minHeight = "0";
      div.innerHTML = `<div class="row">
        <div><b>${esc(c.name)}</b> <span class="muted">(${c.type}${c.enabled ? "" : " — désactivé"})</span></div>
        <div class="fix"><button class="btn sm" data-a="edit">Configurer</button></div>
        ${c.type === "zigbee2mqtt" ? `<div class="fix"><button class="btn sm primary"
          data-a="zig">Réseau Zigbee</button></div>` : ""}
        <div class="fix"><button class="btn sm" data-a="disc">Découvrir les périphériques</button></div>
        <div class="fix"><button class="btn sm danger" data-a="del">Supprimer</button></div></div>`;
      div.querySelector('[data-a=edit]').onclick = () => connectorForm(c);
      const zig = div.querySelector('[data-a=zig]');
      if (zig) zig.onclick = () => openZigbee(c);
      div.querySelector('[data-a=del]').onclick = async () => {
        if (!confirm(`Supprimer « ${c.name} » et tous ses périphériques/historiques ?`)) return;
        await api(`/api/connectors/${c.id}`, { method: "DELETE" });
        loadConnectors(); loadDevices();
      };
      div.querySelector('[data-a=disc]').onclick = async ev => {
        ev.target.disabled = true; ev.target.textContent = "Découverte…";
        try {
          const r = await api(`/api/connectors/${c.id}/discover`);
          toast(`${r.count} périphériques découverts`);
          if (!r.count && isMqtt(c)) {
            // Trois cas : DomoPi <-> broker en échec, connexion toute récente
            // (annonces pas encore reçues), ou vrai problème côté appareil.
            if (r.broker_connected === false) brokerHelp(c);
            else if ((r.connected_s ?? 999) < 30) waitHelp(r.connected_s);
            else if (c.type === "zigbee2mqtt") openZigbee(c);  // dit ce qui manque
            else wesMqttHelp(c, null, r.server_ip);
          }
          loadDevices();
        } catch (e) {
          toast("Échec : " + e.message);
          if (isMqtt(c)) brokerHelp(c, e.message);
        }
        ev.target.disabled = false; ev.target.textContent = "Découvrir les périphériques";
      };
      $("#conn-list").appendChild(div);
    }
  }

  function connectorForm(c) {
    const fields = CONN_FIELDS[c.type].map(([k, lbl]) =>
      `<label>${lbl}</label><input data-k="${k}" type="text" value="${esc(c.config[k] ?? "")}">`).join("");
    dialog(`<h2 style="margin-top:0">${c.id ? "Configurer" : "Ajouter"} — ${c.type}</h2>
      <label>Nom</label><input id="cf-name" type="text" value="${esc(c.name)}">
      ${fields}
      <label><input type="checkbox" id="cf-en" ${c.enabled ? "checked" : ""}
        style="width:auto"> Connecteur actif</label>
      <div class="row" style="margin-top:1rem">
        <button class="btn primary" id="cf-save">Enregistrer</button>
        <button class="btn" id="cf-cancel">Annuler</button></div>`, dlg => {
      dlg.querySelector("#cf-cancel").onclick = () => dlg.close();
      dlg.querySelector("#cf-save").onclick = async () => {
        const config = {};
        dlg.querySelectorAll("[data-k]").forEach(i => config[i.dataset.k] = i.value);
        const body = { type: c.type, name: dlg.querySelector("#cf-name").value,
                       enabled: dlg.querySelector("#cf-en").checked, config };
        if (c.id) await api(`/api/connectors/${c.id}`, { method: "PUT", body: JSON.stringify(body) });
        else await api("/api/connectors", { method: "POST", body: JSON.stringify(body) });
        dlg.close(); toast("Connecteur enregistré"); loadConnectors();
      };
    });
  }
  /* Aide affichée quand DomoPi lui-même n'est pas connecté au broker MQTT
     (le problème est en amont du WES : sa config n'y changerait rien). */
  function brokerHelp(c, errMsg) {
    const cfg = c.config || {};
    dialog(`<h2 style="margin-top:0">DomoPi n'est pas connecté au broker MQTT</h2>
      ${errMsg ? `<p class="muted">Erreur : ${esc(errMsg)}</p>` : ""}
      <p>La découverte ne peut rien recevoir : c'est la connexion entre
         <b>DomoPi et le broker Mosquitto</b> qui échoue — inutile de toucher
         au WES pour l'instant. Vérifiez, via « Configurer » :</p>
      <ul style="line-height:1.6">
        <li><b>Broker MQTT</b> : <span class="mono">${esc(cfg.host || "127.0.0.1")}</span>
            (Mosquitto local du Raspberry = <span class="mono">127.0.0.1</span>),
            port <span class="mono">${esc(cfg.port || 1883)}</span> ;</li>
        <li><b>Utilisateur / mot de passe MQTT</b> : <u>obligatoires</u> — le
            broker refuse les connexions anonymes. Ce sont les identifiants
            MQTT choisis à l'installation de DomoPi
            ${cfg.username ? "" : "(le champ utilisateur est actuellement vide)"} ;</li>
        <li>le service sur le Pi : <span class="mono">systemctl status mosquitto</span> ;</li>
        <li>le <a href="/#journal" target="_blank"><b>Journal</b></a> :
            « connexion refusée » = identifiants incorrects,
            « injoignable » = hôte/port ou service arrêté.</li>
      </ul>
      <p>Après correction, ré-enregistrez le connecteur (il se reconnecte
         aussitôt), attendez quelques secondes puis relancez la découverte.
         Si vous venez tout juste d'ajouter le connecteur, la connexion peut
         simplement ne pas être encore établie : réessayez.</p>
      <div class="row" style="margin-top:.8rem">
        <div class="fix"><button class="btn" id="bh-close">Fermer</button></div>
      </div>`, dlg => {
      dlg.querySelector("#bh-close").onclick = () => dlg.close();
    });
  }

  /* Cas « il faut juste attendre » : DomoPi vient de se (re)connecter au
     broker (après correction de la config ou redémarrage), les annonces du
     WES ne sont probablement pas encore arrivées. */
  function waitHelp(connectedS) {
    dialog(`<h2 style="margin-top:0">Connexion au broker toute récente</h2>
      <p>DomoPi s'est connecté au broker MQTT il y a
         <b>${esc(connectedS ?? "quelques")}&nbsp;s</b> : les annonces du WES
         n'ont probablement pas encore été reçues — ce n'est sans doute
         <b>pas un problème de configuration</b>.</p>
      <p>Patientez une trentaine de secondes puis relancez
         « Découvrir les périphériques ». Si rien ne vient au bout de
         quelques essais, ouvrez la page MQTT du WES et cliquez
         « Envoyer Discovery », ou revoyez sa configuration.</p>
      <div class="row" style="margin-top:.8rem">
        <div class="fix"><button class="btn" id="wh-close">Fermer</button></div>
      </div>`, dlg => {
      dlg.querySelector("#wh-close").onclick = () => dlg.close();
    });
  }

  /* Aide affichée quand la découverte WES ne trouve rien alors que DomoPi
     est bien connecté au broker : reprend la présentation de la page
     « Configuration MQTT » du WES (MQTTCFG.HTM) avec les valeurs attendues,
     préremplies depuis le connecteur. serverIp = IPv4 LAN du Pi (API). */
  function wesMqttHelp(c, errMsg, serverIp) {
    const cfg = c.config || {};
    const isIp = h => /^\d{1,3}(\.\d{1,3}){3}$/.test(h);
    let broker = cfg.host;
    if (!broker || broker === "127.0.0.1" || broker === "localhost")
      broker = serverIp || (isIp(location.hostname) ? location.hostname
                                                    : "l'adresse IPv4 du Raspberry");
    const px = cfg.discovery_prefix || "homeassistant";
    dialog(`<h2 style="margin-top:0">Aucun périphérique WES découvert</h2>
      ${errMsg ? `<p class="muted">Erreur : ${esc(errMsg)}</p>` : ""}
      <p>Vérifiez la page <b>Configuration MQTT</b> du WES
         (<span class="mono">http://&lt;ip-du-wes&gt;/MQTTCFG.HTM</span>) —
         les valeurs attendues :</p>
      <div class="wes-help">
        <div class="wes-panel">
          <div class="wes-head">⇄ Configuration des paramètres MQTT</div>
          <table>
            <tr><th>État MQTT</th><td><span class="wes-on">ON</span></td></tr>
            <tr><th>Adresse IP ou nom du broker</th>
              <td><b class="mono">${esc(broker)}</b>
              <small>Indiquez une adresse IP : le WES ne sait pas résoudre les
              noms Windows du réseau local (type PI-SERVER).</small></td></tr>
            <tr><th>Port du broker</th><td class="mono">${esc(cfg.port || 1883)}</td></tr>
            <tr><th>Username</th><td>${cfg.username
              ? `<b class="mono">${esc(cfg.username)}</b>`
              : `<b>requis</b> — le broker refuse les connexions anonymes ;
                 utilisez les identifiants MQTT choisis à l'installation
                 (et renseignez-les aussi dans le connecteur DomoPi)`}</td></tr>
            <tr><th>Password</th><td>le mot de passe MQTT associé
              (identifiants définis à l'installation du broker)</td></tr>
            <tr><th>Keep-alive (secondes)</th><td class="mono">60</td></tr>
            <tr><th>QoS par défaut</th><td>0 - Au plus une fois</td></tr>
            <tr class="crucial"><th>MQTT Discovery</th>
              <td><span class="wes-on">ON</span>
              <small>Indispensable : c'est lui qui publie les périphériques
              que DomoPi découvre.</small></td></tr>
            <tr><th>Préfixe Discovery</th><td>${px === "homeassistant"
              ? "Home Assistant (homeassistant)"
              : `Personnalisé… → <span class="mono">${esc(px)}</span>`}</td></tr>
            <tr><th>Activer les Topics à envoyer</th><td>cochez les familles de
              valeurs voulues (TIC, pinces, sondes, relais, impulsions…)</td></tr>
            <tr><th>Lancer le Discovery manuellement</th><td>après « Enregistrer »,
              cliquez <b>Envoyer Discovery</b></td></tr>
          </table>
        </div>
        <p><b>État de la connexion</b> (le rond sur la page du WES) :
          <span class="dot" style="background:#5cb85c"></span> vert = connecté ·
          <span class="dot" style="background:#428bca"></span> bleu = MQTT actif
          mais connexion inactive ·
          <span class="dot" style="background:#f0ad4e"></span> orange = connexion
          en cours ou perdue ·
          <span class="dot" style="background:#c0020b"></span> rouge = erreur.
          S'il reste bleu ou orange, revoyez l'adresse du broker et les
          identifiants.</p>
        <p>Une fois le voyant vert, patientez ~30&nbsp;s (le temps que le WES
           publie ses entités), puis relancez « Découvrir les périphériques ».</p>
      </div>
      <div class="row" style="margin-top:.8rem">
        <div class="fix"><button class="btn" id="wes-close">Fermer</button></div>
      </div>`, dlg => {
      dlg.querySelector("#wes-close").onclick = () => dlg.close();
    });
  }

  $("#conn-add-eedomus").onclick = () =>
    connectorForm({ type: "eedomus", name: "eedomus", enabled: true, config: { ...CONN_DEFAULTS.eedomus } });
  $("#conn-add-wes").onclick = () =>
    connectorForm({ type: "wes_mqtt", name: "WES", enabled: true, config: { ...CONN_DEFAULTS.wes_mqtt } });
  $("#conn-add-yamaha").onclick = () =>
    connectorForm({ type: "yamaha", name: "Ampli Yamaha", enabled: true, config: { ...CONN_DEFAULTS.yamaha } });
  $("#conn-add-zigbee").onclick = () =>
    connectorForm({ type: "zigbee2mqtt", name: "Zigbee", enabled: true, config: { ...CONN_DEFAULTS.zigbee2mqtt } });

  /* ============================================ réseau Zigbee */
  /* Fenêtre « Réseau Zigbee » d'un connecteur zigbee2mqtt : état de la
     passerelle, appairage, appareils du réseau (renommer / retirer) et fil
     d'événements. Zigbee2MQTT répond de façon asynchrone : la fenêtre relit
     l'état toutes les ZIG_TICK_S secondes tant qu'elle est ouverte, et c'est
     ce fil qui confirme (ou refuse) chaque ordre. À la fermeture, si le
     réseau a changé, les périphériques sont (ré)importés dans DomoPi. */
  const ZIG_TICK_S = 2;
  const ZIG_PERMIT_S = 240;
  let zigTimer = null;

  function openZigbee(c) {
    let st = null, dirty = false;
    const since = Date.now() / 1000 - 5;
    const zapi = (action, body) => api(`/api/connectors/${c.id}/zigbee/${action}`,
      { method: "POST", body: JSON.stringify(body) });
    const dlg = dialog(`<h2 style="margin-top:0">Réseau Zigbee — ${esc(c.name)}</h2>
      <p id="zg-state" class="muted">Lecture de l'état…</p>
      <div id="zg-help"></div>
      <div class="row" style="align-items:center">
        <div class="fix"><button class="btn primary" id="zg-permit" disabled>Autoriser l'appairage</button></div>
        <div id="zg-permit-info" class="muted" style="font-size:.85rem"></div>
      </div>
      <div id="zg-events" class="zg-events"></div>
      <h3>Appareils du réseau</h3>
      <div id="zg-devices"></div>
      <p class="muted" style="font-size:.82rem">Donnez son nom à un appareil
        <b>avant</b> de l'importer : ses périphériques DomoPi sont créés sous ce
        nom (« Lampe salon », « Lampe salon - Blanc »…) et un renommage ultérieur
        ne les rebaptise pas.</p>
      <div class="row" style="margin-top:.8rem">
        <div class="fix"><button class="btn" id="zg-close">Fermer et importer</button></div>
      </div>`);

    const render = () => {
      const online = st.bridge === "online";
      $("#zg-state").innerHTML = !st.broker_connected
        ? `<b style="color:var(--err)">DomoPi n'est pas connecté au broker MQTT</b>`
        : online
          ? `Zigbee2MQTT <b>en ligne</b>${st.version ? " — version " + esc(st.version) : ""}`
            + `${st.coordinator ? " · dongle " + esc(st.coordinator) : ""}`
            + `${st.channel ? " · canal " + esc(st.channel) : ""}`
          : `<b style="color:var(--err)">Zigbee2MQTT ne répond pas</b>`;
      $("#zg-help").innerHTML = !st.broker_connected
        ? `<p class="diag-note">Vérifiez l'utilisateur et le mot de passe MQTT du
             connecteur (« Configurer ») : ce sont ceux créés par
             <span class="mono">sudo domopi-zigbee</span>.</p>`
        : online ? ""
        : `<p class="diag-note">Le service Zigbee2MQTT n'est pas installé, est
             arrêté, ou n'a pas pu ouvrir le dongle. Sur le Pi :
             <span class="mono">sudo domopi-zigbee</span> pour l'installer,
             <span class="mono">journalctl -u zigbee2mqtt -n 30</span> pour lire
             son journal (un dongle au firmware trop ancien y est signalé).</p>`;
      const btn = $("#zg-permit");
      btn.disabled = !online;
      btn.textContent = st.permit_join ? "Refermer l'appairage" : "Autoriser l'appairage";
      $("#zg-permit-info").innerHTML = st.permit_join
        ? `<b style="color:var(--amber)">Appairage ouvert — encore ${st.permit_left_s} s.</b>
           Mettez l'appareil en mode appairage (ampoule : réinitialisation
           d'usine ; sonde ou télécommande : appui long sur son bouton).`
        : online ? `Ouvre le réseau aux nouveaux appareils pendant ${ZIG_PERMIT_S / 60} minutes.` : "";
      $("#zg-events").innerHTML = st.events.filter(e => e.ts >= since).map(e =>
        `<div class="zg-ev ${esc(e.level)}">${esc(new Date(e.ts * 1000)
          .toLocaleTimeString())} — ${esc(e.text)}</div>`).join("");
      $("#zg-devices").innerHTML = !st.devices.length
        ? `<p class="muted">Aucun appareil appairé pour l'instant.</p>`
        : `<table class="zg-table"><tbody>${st.devices.map(d => `<tr>
            <td><b>${esc(d.name)}</b><br><span class="muted">${
              esc([d.vendor, d.model].filter(Boolean).join(" ") || "modèle inconnu")}${
              d.description ? " — " + esc(d.description) : ""}</span></td>
            <td class="zg-st">${d.interview === "SUCCESSFUL"
              ? (d.supported ? `${d.entities} fonction${d.entities > 1 ? "s" : ""}`
                             : `<span style="color:var(--warn)">non reconnu</span>`)
              : d.interview === "FAILED"
                ? `<span style="color:var(--err)">identification échouée</span>`
                : "identification…"}<br><span class="muted">${
              d.router ? "sur secteur (relais)" : "sur pile"}</span></td>
            <td class="zg-act"><button class="btn sm" data-a="ren" data-i="${esc(d.ieee)}">Renommer</button>
              <button class="btn sm danger" data-a="rm" data-i="${esc(d.ieee)}">Retirer</button></td>
          </tr>`).join("")}</tbody></table>`;
    };
    const tick = async () => {
      try { st = await api(`/api/connectors/${c.id}/zigbee`); render(); }
      catch (e) { $("#zg-state").textContent = "Échec : " + e.message; }
    };
    const order = async (action, body) => {
      try { await zapi(action, body); dirty = true; setTimeout(tick, 500); }
      catch (e) { toast("Échec : " + e.message, 4600); }
    };

    $("#zg-permit").onclick = () =>
      order("permit", { seconds: st && st.permit_join ? 0 : ZIG_PERMIT_S });
    $("#zg-devices").onclick = ev => {
      const b = ev.target.closest("button[data-a]");
      if (!b || !st) return;
      const d = st.devices.find(x => x.ieee === b.dataset.i);
      if (!d) return;
      if (b.dataset.a === "ren") {
        const name = prompt("Nouveau nom de l'appareil (sans « / », « + » ni « # ») :", d.name);
        if (name && name.trim() && name.trim() !== d.name)
          order("rename", { ieee: d.ieee, name: name.trim() });
      } else if (confirm(`Retirer « ${d.name} » du réseau Zigbee ?\n\n` +
          "L'appareil devra être appairé de nouveau pour revenir. Ses " +
          "périphériques restent dans DomoPi (avec leur historique), sans réponse.")) {
        order("remove", { ieee: d.ieee, force: false });
      }
    };
    $("#zg-close").onclick = () => dlg.close();

    clearInterval(zigTimer);
    zigTimer = setInterval(tick, ZIG_TICK_S * 1000);
    tick();
    dlg.onclose = async () => {
      clearInterval(zigTimer); zigTimer = null;
      // Importe ce que le réseau annonce (nouveaux appareils, renommages).
      // Sans changement et sans appareil, inutile de lancer une découverte
      // (elle patienterait 8 s pour rien).
      if (!st || st.bridge !== "online" || !(dirty || st.devices.length)) return;
      try {
        if (st.permit_join) await zapi("permit", { seconds: 0 });
        const r = await api(`/api/connectors/${c.id}/discover`);
        toast(`${r.count} périphériques Zigbee importés`);
        loadDevices();
      } catch (e) { toast("Import : " + e.message); }
    };
  }

  /* ============================================ périphériques */
  async function loadDevices() {
    devices = await api("/api/devices");
    // Nom d'échelle à plat pour le tri et l'affichage de la colonne « Échelle ».
    devices.forEach(d =>
      d.scale_name = (scales.find(s => s.id === d.scale_id) || {}).name || "");
    renderDevices();
    renderVirtuals();
    renderScales();      // compteurs « n périphériques » des cartes d'échelles
    if (scSettings) fillScenarioSettings(scSettings);   // listes Tempo
  }
  const isVirtual = d => d.connector_type === "virtual";
  let devSort = { key: "", dir: 1 };

  /* Filtres de colonnes mémorisés entre sessions (pas la recherche globale). */
  const FILTERS_KEY = "domopi_dev_filters";
  function saveFilters() {
    const o = {};
    document.querySelectorAll("#dev-filters [data-f]").forEach(el => {
      if (el.value) o[el.dataset.f] = el.value;
    });
    localStorage.setItem(FILTERS_KEY, JSON.stringify(o));
  }
  function restoreFilters() {
    let o = {};
    try { o = JSON.parse(localStorage.getItem(FILTERS_KEY)) || {}; } catch { }
    document.querySelectorAll("#dev-filters [data-f]").forEach(el => {
      el.value = o[el.dataset.f] ?? "";
      if (el.tagName === "SELECT" && el.selectedIndex < 0) el.value = "";
    });
  }

  /* Câblage commun d'une ligne de périphérique (tableau principal et
     capteurs virtuels) : enregistrement à la volée, recopie de l'unité de
     l'échelle au moment du choix, choix des icônes. */
  function wireDeviceRow(tr, d) {
    const save = async patch => {
      Object.assign(d, patch);
      await api(`/api/devices/${d.id}`, { method: "PUT", body: JSON.stringify(d) });
    };
    tr.querySelectorAll("input[data-k], select[data-k]").forEach(inp => inp.onchange = () => {
      const patch = { [inp.dataset.k]: inp.type === "checkbox" ? inp.checked : inp.value };
      if (inp.dataset.k === "scale_id") {
        const sid = inp.value ? +inp.value : null;
        patch.scale_id = sid;
        const s = scales.find(x => x.id === sid);
        d.scale_name = s ? s.name : "";
        // L'unité de l'échelle (si précisée) est recopiée sur le
        // périphérique — simple transfert au moment du choix, sans liaison.
        if (s && s.unit) {
          patch.unit = s.unit;
          tr.querySelector('input[data-k="unit"]').value = s.unit;
        }
      }
      // refus serveur (ex : surveillance requise par une formule) : on
      // resynchronise l'affichage avec l'état réel
      save(patch).then(() => toast("Enregistré"))
        .catch(e => { toast(e.message); loadDevices(); });
    });
    tr.querySelectorAll("img[data-pick]").forEach(img => img.onclick = () =>
      pickIcon(chosen => save({ [img.dataset.pick]: chosen }).then(() => {
        img.src = chosen ? "/static/icons/" + chosen : ""; toast("Icône mise à jour");
      })));
    // Lien « sortie »/« capteur » de la colonne Type : dialogue d'essai et
    // d'export (le tableau des capteurs virtuels n'a pas cette colonne).
    const probe = tr.querySelector("[data-a=probe]");
    if (probe) probe.onclick = e => { e.preventDefault(); openProbe(d); };
    return save;
  }

  /* ====================================== essai et export d'un périphérique */
  /* Ouvre une mini page de visualisation : la tuile telle qu'elle apparaîtra
     aux lecteurs (donc pilotable : on/off, échelle, format des valeurs), les
     exports ODS, l'effacement de l'historique, et le graphe habituel.
     Les tuiles d'historique n'ont d'objet que s'il y a des données — un
     périphérique dé-surveillé garde les siennes tant qu'on ne les efface pas. */
  const fmtInt = n => String(n).replace(/\B(?=(\d{3})+$)/g, " ");
  const fmtDay = ts => new Date(ts * 1000).toLocaleDateString("fr-FR",
    { day: "2-digit", month: "2-digit", year: "numeric" });

  /* Tuile d'action du dialogue : même cadre que les tuiles du visualiseur,
     mais libellé sur plusieurs lignes (classe .act) — un lien de
     téléchargement (href) ou un bouton (onClick). */
  function actionCard(glyph, label, hint, action) {
    const c = document.createElement(action.href ? "a" : "div");
    c.className = "card act clickable" + (action.danger ? " act-danger" : "");
    if (action.href) { c.href = action.href; c.setAttribute("download", ""); }
    else { c.tabIndex = 0; c.onclick = action.onClick;
           c.onkeydown = e => { if (e.key === "Enter") action.onClick(); }; }
    c.innerHTML = `<div class="act-glyph">${glyph}</div>
      <div class="name">${esc(label)}</div>` +
      (hint ? `<div class="hint">${esc(hint)}</div>` : "");
    return c;
  }

  async function openProbe(d) {
    // On relit les périphériques : le tableau modifie `scale_id` sans recharger
    // l'objet `scale` embarqué par le serveur, et la valeur courante a pu
    // changer depuis l'ouverture de la page. Object.assign (et non un
    // remplacement) pour garder l'identité des objets référencés par les
    // lignes du tableau.
    try {
      (await api("/api/devices")).forEach(r => {
        const d0 = devices.find(x => x.id === r.id);
        if (d0) Object.assign(d0, r);
      });
      d = devices.find(x => x.id === d.id) || d;
    } catch { /* hors ligne : on ouvre avec ce qu'on a */ }
    const dlg = $("#dlg");
    $("#dlg-body").innerHTML = `<button class="dlg-x" id="pb-close" title="Fermer">✕</button>
      <h2 style="margin-top:0">${esc(d.name)}</h2>
      <p class="muted" style="margin:-.3rem 0 .8rem">${
        [d.kind === "actuator" ? "Sortie" : "Capteur", esc(d.room), esc(d.connector_name)]
          .filter(Boolean).join(" · ")}${d.monitored ? "" : " · non surveillé"}
        · <span id="pb-live">actualisé toutes les ${PROBE_TICK_S} s</span></p>
      <div class="grid" id="pb-grid"></div>
      <div id="pb-chart" style="margin-top:.7rem"></div>
      <div id="pb-diag" style="margin-top:.8rem"></div>`;
    $("#pb-close").onclick = () => dlg.close();
    dlg.showModal();
    // Le suivi s'arrête avec la fenêtre (fermeture par ✕ ou par Échap).
    dlg.onclose = stopProbe;
    fillProbe(d);
    startProbe(d);
  }

  /* Suivi pendant que la fenêtre est ouverte : la valeur doit bouger quand on
     agit sur l'appareil lui-même (interrupteur mural, interface du WES...).
     Chaque tick relit le périphérique auprès du contrôleur (sans historiser)
     puis rafraîchit la tuile et le diagnostic — pas le graphe, qui perdrait
     son zoom et sa plage. */
  const PROBE_TICK_S = 5;
  let probeTimer = null;

  function stopProbe() {
    clearInterval(probeTimer);
    probeTimer = null;
  }

  function startProbe(d) {
    stopProbe();
    probeTimer = setInterval(async () => {
      if (!$("#pb-grid")) return stopProbe();    // fenêtre remplacée
      try {
        const rows = await api("/api/devices/refresh", { method: "POST",
          body: JSON.stringify({ ids: [d.id] }) });
        rows.forEach(r => {
          if (r.id === d.id) Object.assign(d, { last_value: r.last_value,
                                                last_seen: r.last_seen });
        });
      } catch { /* silencieux : le tick suivant réessaie */ }
      const grid = $("#pb-grid");
      if (grid && grid.firstElementChild)
        grid.firstElementChild.replaceWith(
          DomoTile.card(d, { label: d.name, onChart: () => {} }));
      renderDiag(d);
    }, PROBE_TICK_S * 1000);
  }

  /* Diagnostic : partie commune + partie du connecteur (topic MQTT, dernier
     message reçu et son âge...). Rendu en tableaux simples, valeurs en
     police à chasse fixe car ce sont des topics et des charges utiles. */
  async function renderDiag(d) {
    const box = $("#pb-diag");
    if (!box) return;
    let data;
    try { data = await api(`/api/devices/${d.id}/diag`); }
    catch (e) { box.innerHTML = `<p class="muted">${esc(e.message)}</p>`; return; }
    if (!$("#pb-diag")) return;                  // fenêtre fermée entre-temps
    box.innerHTML = data.sections.map(s => `<h3>${esc(s.title)}</h3>
      <table class="diag"><tbody>${s.rows.map(([k, v]) =>
        `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join("")}</tbody></table>` +
      s.notes.map(n => `<p class="diag-note">${esc(n)}</p>`).join("")).join("");
  }

  async function fillProbe(d) {
    const grid = $("#pb-grid"), chartBox = $("#pb-chart");
    if (!grid) return;                       // dialogue refermé entre-temps
    grid.innerHTML = ""; chartBox.innerHTML = "";
    renderDiag(d);
    // Tuile 1 : exactement celle du visualiseur (tile.js) — ordres on/off,
    // réglage sur échelle et format des valeurs s'y testent pour de vrai.
    grid.appendChild(DomoTile.card(d, { label: d.name, onChart: () => {} }));

    let info = { measures: 0, daily: 0 };
    try { info = await api(`/api/devices/${d.id}/history-info`); }
    catch (e) { toast(e.message); }
    const rows = info.measures + info.daily;
    if (!rows) {
      const p = document.createElement("p");
      p.className = "muted"; p.style.marginTop = ".7rem";
      p.textContent = d.monitored
        ? "Aucune mesure enregistrée pour l'instant (l'historique se remplit au "
          + "rythme de l'intervalle de collecte)."
        : "Pas d'historique : ce périphérique n'est pas surveillé. Cochez "
          + "« Surveillé » dans le tableau pour l'historiser.";
      chartBox.appendChild(p);
      return;
    }
    const period = info.first_ts
      ? `du ${fmtDay(info.first_ts)} au ${fmtDay(info.last_ts || info.first_ts)}` : "";
    grid.appendChild(actionCard("⬇", "Télécharger les données régulières",
      `${fmtInt(info.measures)} mesure(s) au pas de collecte`,
      { href: `/api/devices/${d.id}/export?kind=detailed` }));
    grid.appendChild(actionCard("⬇", "Télécharger les données synthétiques",
      "min / moyenne / max par jour" + (info.daily ? ", archives comprises" : ""),
      { href: `/api/devices/${d.id}/export?kind=summary` }));
    grid.appendChild(actionCard("🗑", "Effacer l'historique", period, {
      danger: true,
      onClick: async () => {
        if (!confirm(`Effacer tout l'historique de « ${d.name} » ?\n\n` +
                     `${fmtInt(info.measures)} mesure(s) et ${fmtInt(info.daily)} ` +
                     "jour(s) archivé(s) seront supprimés définitivement.\n" +
                     "Les graphes et les exports repartiront de zéro ; la valeur " +
                     "courante et les widgets ne changent pas.")) return;
        try {
          const r = await api(`/api/devices/${d.id}/history`, { method: "DELETE" });
          toast(`Historique effacé (${fmtInt(r.measures)} mesure(s))`);
        } catch (e) { return toast(e.message); }
        fillProbe(d);
      } }));
    chartBox.appendChild(DomoTile.chart(d, { label: d.name, height: 240 }).box);
  }

  function renderDevices() {
    const f = ($("#dev-filter").value || "").toLowerCase();
    let rows = devices.filter(d => !isVirtual(d) &&
      (!f || [d.name, d.room, d.connector_name].join(" ").toLowerCase().includes(f)));
    document.querySelectorAll("#dev-filters [data-f]").forEach(el => {
      const v = el.value, k = el.dataset.f;
      if (v === "") return;
      rows = rows.filter(d => {
        if (el.tagName !== "SELECT")
          return String(d[k] ?? "").toLowerCase().includes(v.toLowerCase());
        if (k === "kind") return d.kind === v;
        if (k === "scale_id") return v === "none" ? !d.scale_id : d.scale_id === +v;
        return (d[k] ? "1" : "0") === v;
      });
    });
    if (devSort.key) {
      const { key, dir } = devSort;
      rows.sort((a, b) => {
        const va = a[key], vb = b[key];
        if (typeof va === "number" || typeof vb === "number") return ((va || 0) - (vb || 0)) * dir;
        return String(va ?? "").localeCompare(String(vb ?? ""), "fr", { sensitivity: "base" }) * dir;
      });
    }
    $("#dev-body").innerHTML = rows.map(d => `<tr data-id="${d.id}">
      <td><input type="checkbox" data-k="monitored" ${d.monitored ? "checked" : ""}></td>
      <td><input type="checkbox" data-k="hidden" ${d.hidden ? "checked" : ""}
           title="Ne plus proposer ce périphérique pour les nouveaux widgets"></td>
      <td><input type="text" data-k="name" value="${esc(d.name)}" style="min-width:130px"></td>
      <td>${esc(d.room)}</td><td>${esc(d.connector_name)}</td>
      <td><a href="#" data-a="probe" title="Tester et exporter ce périphérique"
             >${d.kind === "actuator" ? "sortie" : "capteur"}</a></td>
      <td><input type="text" data-k="unit" value="${esc(d.unit)}" style="width:56px"></td>
      <td><input type="checkbox" data-k="controllable" ${d.controllable ? "checked" : ""}
           title="Pilotage autorisé (sorties, ou capteurs virtuels d'une box)"></td>
      <td><select data-k="scale_id" title="Échelle de pilotage proportionnel"
             style="min-width:90px"><option value="">aucune</option>${scales.map(s =>
             `<option value="${s.id}" ${s.id === d.scale_id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select></td>
      <td><img data-pick="icon_on" src="${d.icon_on ? "/static/icons/" + d.icon_on : ""}"
           alt="on" title="icône état actif" style="width:26px;height:26px;cursor:pointer;background:var(--panel-2);border-radius:5px;padding:2px">
          <img data-pick="icon_off" src="${d.icon_off ? "/static/icons/" + d.icon_off : ""}"
           alt="off" title="icône état inactif" style="width:26px;height:26px;cursor:pointer;background:var(--panel-2);border-radius:5px;padding:2px"></td>
      </tr>`).join("") || `<tr><td colspan="10" class="muted">Aucun périphérique.
        Utilisez « Découvrir les périphériques » sur un contrôleur.</td></tr>`;

    $("#dev-body").querySelectorAll("tr[data-id]").forEach(tr =>
      wireDeviceRow(tr, devices.find(x => x.id === +tr.dataset.id)));
  }
  $("#dev-filter").oninput = renderDevices;
  document.querySelectorAll("#dev-filters [data-f]").forEach(el =>
    el.oninput = () => { saveFilters(); renderDevices(); });
  document.querySelectorAll("#dev-head th[data-sort]").forEach(th => th.onclick = () => {
    const k = th.dataset.sort;
    devSort = devSort.key === k ? { key: k, dir: -devSort.dir } : { key: k, dir: 1 };
    document.querySelectorAll("#dev-head .arrow").forEach(a => a.remove());
    th.insertAdjacentHTML("beforeend",
      `<span class="arrow">${devSort.dir > 0 ? " ▲" : " ▼"}</span>`);
    renderDevices();
  });

  /* La dernière icône choisie est mémorisée : bouton de reprise rapide +
     surbrillance dans la galerie (pratique pour équiper toute une série de
     périphériques de la même icône). */
  const LAST_ICON_KEY = "domopi_last_icon";
  function pickIcon(cb) {
    const last = localStorage.getItem(LAST_ICON_KEY) || "";
    const hasLast = last && icons.includes(last);
    const choose = i => { if (i) localStorage.setItem(LAST_ICON_KEY, i); cb(i); };
    dialog(`<h2 style="margin-top:0">Choisir une icône</h2>
      <div class="icon-pick" id="pick">${icons.map(i =>
        `<img src="/static/icons/${i}" title="${i}" data-i="${i}"
          ${i === last ? 'class="sel"' : ""}>`).join("")}</div>
      <div class="row" style="margin-top:.8rem">
        <div class="fix"><button class="btn" id="pick-none">Aucune icône</button></div>
        <div class="fix"><button class="btn" id="pick-cancel">Annuler</button></div>
        ${hasLast ? `<div class="fix" style="margin-left:auto">
          <button class="btn" id="pick-last" autofocus><img src="/static/icons/${last}"
            style="width:22px;height:22px;vertical-align:-5px;margin-right:.35rem">
            Reprendre la dernière icône</button></div>` : ""}</div>`, dlg => {
      dlg.querySelectorAll("#pick img").forEach(img =>
        img.onclick = () => { choose(img.dataset.i); dlg.close(); });
      if (hasLast) {
        dlg.querySelector("#pick-last").onclick = () => { choose(last); dlg.close(); };
        dlg.querySelector("#pick img.sel")?.scrollIntoView({ block: "center" });
      }
      dlg.querySelector("#pick-none").onclick = () => { cb(""); dlg.close(); };
      dlg.querySelector("#pick-cancel").onclick = () => dlg.close();
    });
  }

  /* ============================================ capteurs virtuels */
  /* [signature affichée, texte inséré (emplacement capteur vide), position du
     curseur après insertion, aide] — le capteur se choisit d'un clic ensuite. */
  const FORMULA_FUNCS = [
    ["Deriver({capteur}, 1h)", "Deriver(, 1h)", 8,
     "Dérivée : variation par heure, calculée sur la " +
     "durée donnée (6min à 24h). Ex : puissance kW depuis un compteur d'énergie kWh."],
    ["Min({capteur}, 24h)", "Min(, 24h)", 4,
     "Minimum sur une plage glissante (h ou min, 168h maxi)"],
    ["Max({capteur}, jour)", "Max(, jour)", 4,
     "Maximum — plages : durée glissante, heure (heure " +
     "courante), jour (journée courante) ou hier (journée d'hier complète)"],
    ["Moy({capteur}, heure)", "Moy(, heure)", 4,
     "Moyenne — mêmes plages que Min/Max"],
  ];

  function renderVirtuals() {
    // ordre de création (id) : un capteur ajouté arrive en fin de liste
    const rows = devices.filter(isVirtual).sort((a, b) => a.id - b.id);
    $("#virt-body").innerHTML = rows.map(d => `<tr data-id="${d.id}">
      <td><input type="checkbox" data-k="monitored" ${d.monitored ? "checked" : ""}></td>
      <td><input type="checkbox" data-k="hidden" ${d.hidden ? "checked" : ""}
           title="Ne plus proposer ce capteur pour les nouveaux widgets"></td>
      <td><input type="text" data-k="name" value="${esc(d.name)}" style="min-width:120px"></td>
      <td><input type="text" data-k="room" value="${esc(d.room)}" style="width:90px"></td>
      <td><a href="#" data-a="probe" title="Tester et exporter ce périphérique"
             >${d.kind === "actuator" ? "sortie" : "capteur"}</a></td>
      <td><input type="text" data-k="unit" value="${esc(d.unit)}" style="width:56px"></td>
      <td><div class="fcell"${d.meta.formula ? ` data-full="${esc(d.meta.formula)}"` : ""}>
        <span class="fsyn ${d.meta.formula ? "" : "muted"}">${
          esc(d.meta.formula) || "(aucune formule)"}</span>
        <button class="btn sm" data-a="formula" title="Éditer la formule">…</button></div></td>
      <td><input type="checkbox" data-k="controllable"
           ${d.controllable && !d.meta.formula ? "checked" : ""}
           ${d.meta.formula ? "disabled" : ""}
           title="${d.meta.formula
             ? "Un capteur calculé ne se pilote pas — retirez la formule pour un état réglable à la main"
             : "État virtuel réglable à la main depuis sa tuile (on/off ou échelle)"}"></td>
      <td><select data-k="scale_id" title="Échelle de pilotage proportionnel"
             style="min-width:90px"><option value="">aucune</option>${scales.map(s =>
             `<option value="${s.id}" ${s.id === d.scale_id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select></td>
      <td><img data-pick="icon_on" src="${d.icon_on ? "/static/icons/" + d.icon_on : ""}"
           alt="on" title="icône état actif" style="width:26px;height:26px;cursor:pointer;background:var(--panel-2);border-radius:5px;padding:2px">
          <img data-pick="icon_off" src="${d.icon_off ? "/static/icons/" + d.icon_off : ""}"
           alt="off" title="icône état inactif" style="width:26px;height:26px;cursor:pointer;background:var(--panel-2);border-radius:5px;padding:2px"></td>
      <td><button class="btn sm danger" data-a="del" title="Supprimer ce capteur virtuel">✕</button></td>
      </tr>`).join("") || `<tr><td colspan="11" class="muted">Aucun capteur
        virtuel pour l'instant.</td></tr>`;

    $("#virt-body").querySelectorAll("tr[data-id]").forEach(tr => {
      const d = devices.find(x => x.id === +tr.dataset.id);
      wireDeviceRow(tr, d);
      tr.querySelector("[data-a=formula]").onclick = () => openFormula(d);
      tr.querySelector("[data-a=del]").onclick = async () => {
        if (!confirm(`Supprimer le capteur virtuel « ${d.name} » ?\n` +
                     "Son historique et ses widgets seront supprimés.")) return;
        await api(`/api/devices/${d.id}`, { method: "DELETE" });
        toast("Capteur supprimé"); loadDevices();
      };
    });
  }

  $("#virt-add").onclick = async () => {
    const r = await api("/api/devices/virtual", { method: "POST", body: "{}" });
    await loadDevices();
    const d = devices.find(x => x.id === r.id);
    if (d) openFormula(d);
  };

  /* Éditeur de formule : validation en direct côté serveur, insertion par
     clic depuis les listes de fonctions et de capteurs, aide sur la syntaxe. */
  function openFormula(d) {
    const sensors = devices.filter(x => x.id !== d.id)
      .sort((a, b) => a.name.localeCompare(b.name, "fr", { sensitivity: "base" }));
    let valid = false, timer = null;
    dialog(`<h2 style="margin-top:0">Formule — ${esc(d.name)}</h2>
      <textarea id="vf-text" spellcheck="false"
        placeholder="Ex : Deriver({Compteur EDF}, 1h) - {Départ Chauffage}">${esc(d.meta.formula || "")}</textarea>
      <div id="vf-status" class="muted"></div>
      <div class="vf-lists">
        <div class="pane"><h4>Fonctions</h4><ul>${FORMULA_FUNCS.map(([sig, ins, caret, help]) =>
          `<li data-ins="${esc(ins)}" data-caret="${caret}" title="Cliquer pour insérer">
             <span class="mono">${esc(sig)}</span><small>${esc(help)}</small></li>`).join("")}</ul></div>
        <div class="pane"><h4>Capteurs disponibles</h4>
          <input id="vf-find" type="text" placeholder="filtrer…" style="margin-bottom:.3rem">
          <ul id="vf-devs">${sensors.map(s =>
            `<li data-ins="{${esc(s.name)}}" title="Cliquer pour insérer">
               <span class="mono">{${esc(s.name)}}</span>
               <small>${esc(s.room || "")}${s.room ? " · " : ""}${
                 s.monitored ? "historisé" : "non surveillé"}</small></li>`).join("")}</ul></div>
      </div>
      <details style="margin-top:.5rem"><summary class="muted" style="cursor:pointer">Aide sur la syntaxe</summary>
        <ul class="muted" style="font-size:.85rem;line-height:1.5;margin:.4rem 0 0;padding-left:1.1rem">
          <li>références de capteurs entre accolades : <span class="mono">{Nom du capteur}</span>
            (casse, accents et espaces superflus ignorés) ;</li>
          <li>constantes avec point décimal (<span class="mono">3.5</span>),
            opérateurs <span class="mono">+ - * /</span> et parenthèses ;
            séparateur d'arguments <span class="mono">,</span> ou <span class="mono">;</span> ;</li>
          <li>durées : nombre + <span class="mono">h</span> (défaut) ou
            <span class="mono">min</span> — <span class="mono">1h</span>,
            <span class="mono">30min</span>, <span class="mono">1.5h</span> ;</li>
          <li>plages de Min/Max/Moy : durée glissante, <span class="mono">heure</span>
            (heure courante), <span class="mono">jour</span> (journée courante)
            ou <span class="mono">hier</span> (journée d'hier complète) — ex.
            énergie du jour : <span class="mono">Max({c}, jour) - Min({c}, jour)</span> ;</li>
          <li>les fonctions exigent un capteur <b>surveillé</b> (elles lisent
            l'historique) ; division par zéro, référence introuvable ou
            historique insuffisant → valeur <i>invalide</i> (trou dans les graphes) ;</li>
          <li>si un capteur est renommé, adaptez les formules qui l'utilisent.</li>
        </ul></details>
      <div class="row" style="margin-top:1rem">
        <button class="btn primary" id="vf-save">Enregistrer</button>
        <button class="btn" id="vf-cancel">Annuler</button></div>`, dlg => {
      const ta = dlg.querySelector("#vf-text"), st = dlg.querySelector("#vf-status"),
            save = dlg.querySelector("#vf-save");
      const check = async () => {
        const text = ta.value.trim();
        if (!text) {
          valid = true; save.disabled = false;
          st.className = "muted";
          st.textContent = "Formule vide : le capteur restera « invalide ».";
          return;
        }
        try {
          const r = await api("/api/formula/check", { method: "POST",
            body: JSON.stringify({ formula: text }) });
          valid = r.ok;
          st.className = "err";
          if (r.ok) {
            st.className = "ok";
            st.textContent = "✓ Formule valide" +
              (r.warnings.length ? " — " + r.warnings.join(" ; ") : "");
          } else st.textContent = "✗ " + r.error;
        } catch (e) { valid = false; st.className = "err"; st.textContent = "✗ " + e.message; }
        save.disabled = !valid;
      };
      ta.oninput = () => { clearTimeout(timer); timer = setTimeout(check, 350); };
      check();
      /* caret : position du curseur dans le texte inséré (fonctions : sur
         l'emplacement capteur vide, pour cliquer le capteur juste après). */
      const insert = (txt, caret) => {
        const a = ta.selectionStart ?? ta.value.length, b = ta.selectionEnd ?? a;
        ta.value = ta.value.slice(0, a) + txt + ta.value.slice(b);
        ta.focus();
        ta.selectionStart = ta.selectionEnd = a + (caret ?? txt.length);
        ta.oninput();
      };
      dlg.querySelectorAll("[data-ins]").forEach(li => li.onclick = () =>
        insert(li.dataset.ins, li.dataset.caret ? +li.dataset.caret : undefined));
      const find = dlg.querySelector("#vf-find");
      find.oninput = () => {
        const q = find.value.toLowerCase();
        dlg.querySelectorAll("#vf-devs li").forEach(li =>
          li.hidden = !!q && !li.textContent.toLowerCase().includes(q));
      };
      dlg.querySelector("#vf-cancel").onclick = () => dlg.close();
      save.onclick = async () => {
        try {
          await api(`/api/devices/${d.id}`, { method: "PUT",
            body: JSON.stringify(Object.assign({}, d, { formula: ta.value.trim() })) });
          dlg.close(); toast("Formule enregistrée"); loadDevices();
        } catch (e) { toast("Échec : " + e.message); }
      };
    });
  }

  /* ============================================ échelles de pilotage */
  async function loadScales() {
    scales = await api("/api/scales");
    // Filtre de la colonne « Échelle » du tableau des périphériques.
    const sel = document.querySelector('#dev-filters [data-f="scale_id"]');
    const cur = sel.value;
    sel.innerHTML = `<option value="">toutes</option><option value="none">aucune</option>` +
      scales.map(s => `<option value="${s.id}">${esc(s.name)}</option>`).join("");
    sel.value = cur;
    if (sel.selectedIndex < 0) sel.value = "";
    renderScales();
  }

  function renderScales() {
    const box = $("#scales-list");
    box.innerHTML = scales.length ? "" :
      "<p class='muted'>Aucune échelle définie pour l'instant.</p>";
    for (const s of scales) {
      const div = document.createElement("div");
      div.className = "card"; div.style.marginBottom = ".5rem"; div.style.minHeight = "0";
      const n = devices.filter(d => d.scale_id === s.id).length;
      div.innerHTML = `<div class="row">
        <div><b>${esc(s.name)}</b> <span class="muted">— plage ${s.vmin} à
          ${s.vmax}${s.unit ? " " + esc(s.unit) : ""},
          pas ${s.step}${s.hide_slider ? ", barre masquée" : ""}${s.stops.length
          ? `, ${s.stops.length} boutons` : ""} · ${n} périphérique${n > 1 ? "s" : ""}</span></div>
        <div class="fix"><button class="btn sm" data-a="edit">Modifier</button></div>
        <div class="fix"><button class="btn sm danger" data-a="del">Supprimer</button></div></div>`;
      div.querySelector("[data-a=edit]").onclick = () => scaleForm(s);
      div.querySelector("[data-a=del]").onclick = async () => {
        if (!confirm(`Supprimer l'échelle « ${s.name} » ?` +
          (n ? `\n${n} périphérique(s) repasseront en pilotage tout-ou-rien.` : ""))) return;
        await api(`/api/scales/${s.id}`, { method: "DELETE" });
        await loadScales(); loadDevices();
      };
      box.appendChild(div);
    }
  }

  function scaleForm(s) {
    const stopRow = st => `<div class="stop-row">
      <input type="number" step="any" class="st-v" placeholder="valeur" value="${st.value ?? ""}">
      <input type="text" class="st-l" placeholder="texte (optionnel)" value="${esc(st.label || "")}">
      <img class="st-i" alt="" title="Icône (optionnelle) — cliquer pour choisir"
        src="${st.icon ? "/static/icons/" + st.icon : ""}">
      <button type="button" class="btn sm st-x" title="Retirer cette valeur">✕</button></div>`;
    dialog(`<h2 style="margin-top:0">${s.id ? "Modifier l'échelle" : "Nouvelle échelle"}</h2>
      <div class="row">
        <div><label>Nom</label><input id="sc-name" type="text" value="${esc(s.name || "")}"></div>
        <div style="flex:0 0 150px;min-width:0"><label title="Recopiée dans l'unité du périphérique
          au moment du choix de l'échelle">Unité (optionnelle)</label>
          <input id="sc-unit" type="text" placeholder="%, °C…" value="${esc(s.unit || "")}"></div>
      </div>
      <div class="row">
        <div><label>Minimum</label><input id="sc-min" type="number" step="any" value="${s.vmin ?? 0}"></div>
        <div><label>Maximum</label><input id="sc-max" type="number" step="any" value="${s.vmax ?? 100}"></div>
        <div><label>Résolution (cran)</label><input id="sc-step" type="number" step="any" min="0" value="${s.step ?? 1}"></div>
        <div><label>Auto-validation (s)</label><input id="sc-delay" type="number" step="0.1" min="0" value="${s.send_delay_s ?? 1.5}"></div>
      </div>
      <label><input type="checkbox" id="sc-hide" ${s.hide_slider ? "checked" : ""} style="width:auto">
        Masquer la barre de réglage (boutons seuls)</label>
      <label><input type="checkbox" id="sc-toggle" ${(s.toggle_click ?? 1) ? "checked" : ""} style="width:auto">
        Clic court = marche/arrêt (sinon le clic ouvre directement le réglage)</label>
      <label>Série de valeurs (boutons du réglage — 2 à 20, ou aucune) :
        valeur obligatoire, texte et icône optionnels</label>
      <div id="sc-stops">${(s.stops || []).map(stopRow).join("")}</div>
      <div class="row" style="margin-top:.3rem">
        <div class="fix"><button type="button" class="btn sm" id="sc-addstop">+ Ajouter une valeur</button></div>
      </div>
      <div id="sc-gallery" hidden style="margin-top:.4rem">
        <div class="row" style="margin-bottom:.3rem">
          <div class="fix"><button type="button" class="btn sm" id="sc-noicon">Sans icône</button></div>
        </div>
        <div class="icon-pick">${icons.map(i =>
          `<img src="/static/icons/${i}" data-i="${i}" title="${i}">`).join("")}</div>
      </div>
      <div class="row" style="margin-top:1rem">
        <button class="btn primary" id="sc-save">Enregistrer</button>
        <button class="btn" id="sc-cancel">Annuler</button></div>`, dlg => {
      const stopsBox = dlg.querySelector("#sc-stops");
      const gallery = dlg.querySelector("#sc-gallery");
      let iconTarget = null;
      const wireRow = row => {
        const img = row.querySelector(".st-i");
        img.onclick = () => { iconTarget = row; gallery.hidden = false; };
        row.querySelector(".st-x").onclick = () => row.remove();
      };
      stopsBox.querySelectorAll(".stop-row").forEach((row, i) => {
        row.dataset.icon = (s.stops || [])[i]?.icon || "";
        wireRow(row);
      });
      dlg.querySelector("#sc-addstop").onclick = () => {
        if (stopsBox.children.length >= 20) return toast("20 valeurs maximum");
        stopsBox.insertAdjacentHTML("beforeend", stopRow({}));
        const row = stopsBox.lastElementChild;
        row.dataset.icon = ""; wireRow(row);
        row.querySelector(".st-v").focus();
      };
      dlg.querySelectorAll("#sc-gallery .icon-pick img").forEach(img => img.onclick = () => {
        if (iconTarget) {
          iconTarget.dataset.icon = img.dataset.i;
          iconTarget.querySelector(".st-i").src = "/static/icons/" + img.dataset.i;
        }
        gallery.hidden = true;
      });
      dlg.querySelector("#sc-noicon").onclick = () => {
        if (iconTarget) { iconTarget.dataset.icon = ""; iconTarget.querySelector(".st-i").src = ""; }
        gallery.hidden = true;
      };
      dlg.querySelector("#sc-cancel").onclick = () => dlg.close();
      dlg.querySelector("#sc-save").onclick = async () => {
        const stops = [];
        for (const row of stopsBox.querySelectorAll(".stop-row")) {
          const v = row.querySelector(".st-v").value.trim();
          if (v === "") return toast("Chaque valeur de la série doit être renseignée");
          stops.push({ value: parseFloat(v.replace(",", ".")),
                       label: row.querySelector(".st-l").value.trim(),
                       icon: row.dataset.icon || "" });
        }
        if (stops.length === 1) return toast("Prévoyez au moins 2 valeurs, ou aucune");
        const body = {
          name: dlg.querySelector("#sc-name").value.trim(),
          unit: dlg.querySelector("#sc-unit").value.trim(),
          vmin: +dlg.querySelector("#sc-min").value,
          vmax: +dlg.querySelector("#sc-max").value,
          step: +dlg.querySelector("#sc-step").value,
          send_delay_s: +dlg.querySelector("#sc-delay").value,
          hide_slider: dlg.querySelector("#sc-hide").checked,
          toggle_click: dlg.querySelector("#sc-toggle").checked,
          stops };
        try {
          if (s.id) await api(`/api/scales/${s.id}`, { method: "PUT", body: JSON.stringify(body) });
          else await api("/api/scales", { method: "POST", body: JSON.stringify(body) });
        } catch (e) { return toast(e.message); }
        dlg.close(); toast("Échelle enregistrée");
        await loadScales(); loadDevices();
      };
    });
  }
  $("#scale-add").onclick = () => scaleForm({
    unit: "", vmin: 0, vmax: 100, step: 1, send_delay_s: 1.5,
    hide_slider: 0, toggle_click: 1, stops: [] });

  /* ============================================ pages */
  async function loadPages() {
    pages = await api("/api/pages");
    const tree = $("#pages-tree"); tree.innerHTML = "";
    const render = (parent, depth) => {
      for (const p of pages.filter(x => x.parent_id === parent)
                           .sort((a, b) => a.sort_order - b.sort_order)) {
        const div = document.createElement("div");
        div.className = "card"; div.style.minHeight = "0";
        div.style.marginLeft = (depth * 1.4) + "rem"; div.style.marginBottom = ".4rem";
        div.innerHTML = `<div class="row">
          <div><b>${esc(p.title)}</b>
            <span class="muted">${p.dual_layout ? " · double rendu" : ""}${p.background ? " · fond" : ""}</span></div>
          <div class="fix"><button class="btn sm" data-a="w">Widgets</button></div>
          <div class="fix"><button class="btn sm" data-a="e">Modifier</button></div>
          <div class="fix"><button class="btn sm" data-a="c">+ Sous-page</button></div>
          <div class="fix"><button class="btn sm danger" data-a="d">Suppr.</button></div></div>`;
        div.querySelector("[data-a=e]").onclick = () => pageForm(p);
        div.querySelector("[data-a=c]").onclick = () =>
          pageForm({ parent_id: p.id, title: "", background: "", dual_layout: 0,
                     sort_order: nextPageOrder(p.id) });
        div.querySelector("[data-a=w]").onclick = () => openWidgetsEditor(p);
        div.querySelector("[data-a=d]").onclick = async () => {
          if (!confirm(`Supprimer la page « ${p.title} » et ses sous-pages ?`)) return;
          await api(`/api/pages/${p.id}`, { method: "DELETE" }); loadPages();
        };
        tree.appendChild(div);
        render(p.id, depth + 1);
      }
    };
    render(null, 0);
    if (!pages.length) tree.innerHTML = "<p class='muted'>Aucune page pour l'instant.</p>";
  }
  /* Ordre par défaut d'une nouvelle page : max + 1 parmi ses pages sœurs
     (pages racines pour une racine, sous-pages du même parent sinon). */
  const nextPageOrder = parentId => {
    const sibs = pages.filter(x => x.parent_id === parentId);
    return sibs.length ? Math.max(...sibs.map(x => x.sort_order || 0)) + 1 : 0;
  };
  $("#page-add-root").onclick = () =>
    pageForm({ parent_id: null, title: "", background: "", dual_layout: 0,
               sort_order: nextPageOrder(null) });

  function pageForm(p) {
    const parentOpts = [`<option value="">— racine —</option>`].concat(
      pages.filter(x => x.id !== p.id).map(x =>
        `<option value="${x.id}" ${x.id === p.parent_id ? "selected" : ""}>${esc(x.title)}</option>`)).join("");
    const bgOpts = [`<option value="">— aucun / couleur ci-dessous —</option>`].concat(
      backgrounds.map(b => `<option ${p.background === b ? "selected" : ""}>${b}</option>`)).join("");
    dialog(`<h2 style="margin-top:0">${p.id ? "Modifier la page" : "Nouvelle page"}</h2>
      <label>Titre</label><input id="pf-title" type="text" value="${esc(p.title)}">
      <label>Page parente</label><select id="pf-parent">${parentOpts}</select>
      <label>Icône (mini dans la barre du haut, en fond de la tuile de sous-vue)</label>
      <div class="row">
        <div class="fix"><img id="pf-icon-prev" alt=""
          src="${p.icon ? "/static/icons/" + esc(p.icon) : ""}"
          style="width:34px;height:34px;background:var(--panel-2);border-radius:6px;padding:3px"></div>
        <div class="fix"><button type="button" class="btn" id="pf-icon-btn">Choisir…</button></div>
        <div class="fix"><button type="button" class="btn" id="pf-icon-clear">Aucune</button></div>
      </div>
      <div class="icon-pick" id="pf-icon-gallery" hidden style="margin-top:.4rem">${icons.map(i =>
        `<img src="/static/icons/${i}" data-i="${i}" title="${i}">`).join("")}</div>
      <label>Fond : image</label><select id="pf-bgimg">${bgOpts}</select>
      <label>Fond : couleur CSS (ex. #1a2430) — utilisé si aucune image</label>
      <input id="pf-bgcol" type="text" value="${p.background && p.background.startsWith("#") ? esc(p.background) : ""}">
      <label title="Affichage par ordre croissant : le numéro le plus faible est placé
        en premier. Sur la page parente, la tuile de cette sous-page partage cette
        numérotation avec les widgets.">Ordre d'affichage (petit = en premier)</label>
      <input id="pf-order" type="number" value="${p.sort_order || 0}">
      <label><input type="checkbox" id="pf-dual" ${p.dual_layout ? "checked" : ""} style="width:auto">
        Double rendu smartphone / PC (chaque widget peut cibler un des deux rendus)</label>
      <div class="row" style="margin-top:1rem">
        <button class="btn primary" id="pf-save">Enregistrer</button>
        <button class="btn" id="pf-cancel">Annuler</button></div>`, dlg => {
      let pfIcon = p.icon || "";
      dlg.querySelector("#pf-icon-btn").onclick = () => {
        const g = dlg.querySelector("#pf-icon-gallery"); g.hidden = !g.hidden;
      };
      dlg.querySelector("#pf-icon-clear").onclick = () => {
        pfIcon = ""; dlg.querySelector("#pf-icon-prev").src = "";
        dlg.querySelector("#pf-icon-gallery").hidden = true;
      };
      dlg.querySelectorAll("#pf-icon-gallery img").forEach(img => img.onclick = () => {
        pfIcon = img.dataset.i;
        dlg.querySelector("#pf-icon-prev").src = "/static/icons/" + pfIcon;
        dlg.querySelector("#pf-icon-gallery").hidden = true;
      });
      dlg.querySelector("#pf-cancel").onclick = () => dlg.close();
      dlg.querySelector("#pf-save").onclick = async () => {
        const body = {
          title: dlg.querySelector("#pf-title").value || "Sans titre",
          parent_id: dlg.querySelector("#pf-parent").value ? +dlg.querySelector("#pf-parent").value : null,
          background: dlg.querySelector("#pf-bgimg").value || dlg.querySelector("#pf-bgcol").value,
          icon: pfIcon,
          dual_layout: dlg.querySelector("#pf-dual").checked,
          sort_order: +dlg.querySelector("#pf-order").value || 0 };
        if (p.id) await api(`/api/pages/${p.id}`, { method: "PUT", body: JSON.stringify(body) });
        else await api("/api/pages", { method: "POST", body: JSON.stringify(body) });
        dlg.close(); loadPages();
      };
    });
  }

  /* ============================================ widgets */
  async function openWidgetsEditor(page) {
    currentWePage = page;
    $("#widgets-editor").hidden = false;
    $("#we-title").textContent = `Widgets de la page « ${page.title} »`;
    const ws = await api(`/api/pages/${page.id}/widgets`);
    $("#we-body").innerHTML = ws.map(w => `<tr>
      <td>${w.sort_order}</td>
      <td>${{ device: "périphérique", graph: "graphe", pagelink: "lien de page", label: "texte" }[w.wtype] || w.wtype}</td>
      <td>${esc(w.device_name || w.target_title || w.options.text || "")}</td>
      <td>${{ both: "les deux", mobile: "smartphone", desktop: "PC" }[w.layout]}</td>
      <td>${esc(w.options.label || "")}</td>
      <td><button class="btn sm" data-e="${w.id}">Modifier</button>
          <button class="btn sm danger" data-d="${w.id}">Suppr.</button></td></tr>`).join("")
      || `<tr><td colspan="6" class="muted">Aucun widget sur cette page.</td></tr>`;
    $("#we-body").querySelectorAll("[data-d]").forEach(b => b.onclick = async () => {
      await api(`/api/widgets/${b.dataset.d}`, { method: "DELETE" });
      openWidgetsEditor(page);
    });
    $("#we-body").querySelectorAll("[data-e]").forEach(b => b.onclick = () =>
      widgetForm(ws.find(w => w.id === +b.dataset.e)));
    // Nouveau widget placé après les widgets existants : ordre max + 1.
    // Volontairement sans regarder les tuiles de sous-pages : elles sont en
    // général placées très en début (-20) ou très en fin (+20), et une
    // collision d'ordre est sans gravité alors que suivre leur index
    // provoquerait de gros sauts de numérotation.
    $("#we-add").onclick = () => widgetForm({ page_id: page.id, wtype: "device",
      layout: "both",
      sort_order: ws.length ? Math.max(...ws.map(w => w.sort_order || 0)) + 1 : 0,
      options: {} });
    $("#widgets-editor").scrollIntoView({ behavior: "smooth" });
  }

  function widgetForm(w) {
    // Périphériques proposés : les non masqués, triés par nom — plus celui
    // déjà affecté au widget, même masqué (les widgets existants le gardent).
    const devList = devices
      .filter(d => !d.hidden || d.id === w.device_id)
      .sort((a, b) => String(a.name).localeCompare(String(b.name), "fr",
                                                   { sensitivity: "base" }));
    const devOpts = (list, selected) => list.map(d =>
      `<option value="${d.id}" ${d.id === selected ? "selected" : ""}>${esc(d.name)} (${esc(d.room || d.connector_name)})</option>`).join("");
    const pageOpts = pages.map(p =>
      `<option value="${p.id}" ${p.id === w.target_page_id ? "selected" : ""}>${esc(p.title)}</option>`).join("");
    dialog(`<h2 style="margin-top:0">${w.id ? "Modifier le widget" : "Nouveau widget"}</h2>
      <label>Type</label><select id="wf-type">
        <option value="device" ${w.wtype === "device" ? "selected" : ""}>Périphérique (icône + valeur)</option>
        <option value="graph" ${w.wtype === "graph" ? "selected" : ""}>Graphe (courbes historiques)</option>
        <option value="pagelink" ${w.wtype === "pagelink" ? "selected" : ""}>Lien vers une page</option>
        <option value="label" ${w.wtype === "label" ? "selected" : ""}>Texte libre</option></select>
      <div id="wf-dev"><label>Périphérique</label>
        <input id="wf-devsearch" type="text" placeholder="Recherche rapide (nom, pièce, contrôleur)…">
        <select id="wf-device" style="margin-top:.3rem">${devOpts(devList, w.device_id)}</select></div>
      <div id="wf-page"><label>Page cible</label><select id="wf-target">${pageOpts}</select></div>
      <div id="wf-text"><label>Texte</label><input id="wf-textv" type="text" value="${esc(w.options.text || "")}"></div>
      <label>Libellé affiché (optionnel)</label>
      <input id="wf-label" type="text" value="${esc(w.options.label || "")}">
      <div class="row">
        <div><label>Rendu</label><select id="wf-layout">
          <option value="both" ${w.layout === "both" ? "selected" : ""}>Smartphone et PC</option>
          <option value="mobile" ${w.layout === "mobile" ? "selected" : ""}>Smartphone uniquement</option>
          <option value="desktop" ${w.layout === "desktop" ? "selected" : ""}>PC uniquement</option></select></div>
        <div><label title="Affichage par ordre croissant : le numéro le plus faible est
          placé en premier (en haut de la page). Numérotation commune avec les tuiles
          de sous-pages de la même page.">Ordre (petit = en haut)</label>
          <input id="wf-order" type="number" value="${w.sort_order || 0}"></div>
        <div id="wf-range"><label>Fenêtre par défaut du graphe</label><select id="wf-rangev">
          ${chartRanges.map(r => `<option value="${r.span_s}" ${String(w.options.range_s || 86400) === String(r.span_s) ? "selected" : ""}>${esc(r.label)}</option>`).join("")}
        </select></div>
      </div>
      <div class="row" style="margin-top:1rem">
        <button class="btn primary" id="wf-save">Enregistrer</button>
        <button class="btn" id="wf-cancel">Annuler</button></div>`, dlg => {
      const sync = () => {
        const t = dlg.querySelector("#wf-type").value;
        dlg.querySelector("#wf-dev").hidden = !(t === "device" || t === "graph");
        dlg.querySelector("#wf-page").hidden = t !== "pagelink";
        dlg.querySelector("#wf-text").hidden = t !== "label";
        dlg.querySelector("#wf-range").hidden = t !== "graph";
      };
      dlg.querySelector("#wf-type").onchange = sync; sync();
      dlg.querySelector("#wf-devsearch").oninput = ev => {
        const q = ev.target.value.toLowerCase();
        const sel = dlg.querySelector("#wf-device");
        const cur = +sel.value;
        const list = devList.filter(d => !q ||
          [d.name, d.room, d.connector_name].join(" ").toLowerCase().includes(q));
        sel.innerHTML = devOpts(list, list.some(d => d.id === cur) ? cur
                                      : (list[0] || {}).id);
      };
      dlg.querySelector("#wf-cancel").onclick = () => dlg.close();
      dlg.querySelector("#wf-save").onclick = async () => {
        const t = dlg.querySelector("#wf-type").value;
        const body = { wtype: t, layout: dlg.querySelector("#wf-layout").value,
          sort_order: +dlg.querySelector("#wf-order").value || 0,
          device_id: (t === "device" || t === "graph")
            ? (+dlg.querySelector("#wf-device").value || null) : null,
          target_page_id: t === "pagelink" ? +dlg.querySelector("#wf-target").value : null,
          options: { label: dlg.querySelector("#wf-label").value,
                     text: dlg.querySelector("#wf-textv").value,
                     range_s: +dlg.querySelector("#wf-rangev").value } };
        if (w.id) await api(`/api/widgets/${w.id}`, { method: "PUT", body: JSON.stringify(body) });
        else await api(`/api/pages/${currentWePage.id}/widgets`, { method: "POST", body: JSON.stringify(body) });
        dlg.close(); openWidgetsEditor(currentWePage);
      };
    });
  }

  /* ============================================ utilisateurs */
  async function loadUsers() {
    const users = await api("/api/users");
    $("#users-body").innerHTML = users.map(u => `<tr>
      <td>${esc(u.username)}</td><td>${u.role === "admin" ? "Admin" : "Lecteur"}</td>
      <td><button class="btn sm" data-p="${u.id}">Mot de passe</button>
          <button class="btn sm danger" data-d="${u.id}">Suppr.</button></td></tr>`).join("");
    $("#users-body").querySelectorAll("[data-d]").forEach(b => b.onclick = async () => {
      if (!confirm("Supprimer cet utilisateur ?")) return;
      try { await api(`/api/users/${b.dataset.d}`, { method: "DELETE" }); loadUsers(); }
      catch (e) { toast(e.message); }
    });
    $("#users-body").querySelectorAll("[data-p]").forEach(b => b.onclick = async () => {
      const p = prompt("Nouveau mot de passe :");
      if (!p) return;
      await api(`/api/users/${b.dataset.p}/password`, { method: "PUT",
        body: JSON.stringify({ password: p }) });
      toast("Mot de passe modifié");
    });
  }
  $("#u-add").onclick = async () => {
    try {
      await api("/api/users", { method: "POST", body: JSON.stringify({
        username: $("#u-name").value, password: $("#u-pass").value,
        role: $("#u-role").value }) });
      $("#u-name").value = ""; $("#u-pass").value = ""; loadUsers();
    } catch (e) { toast(e.message); }
  };

  /* ============================================ uploads */
  async function loadGalleries() {
    icons = await api("/api/icons");
    backgrounds = await api("/api/backgrounds");
    $("#icons-gallery").innerHTML = icons.map(i =>
      `<img src="/static/icons/${i}" title="${i}">`).join("");
  }
  async function upload(inputSel, endpoint) {
    const file = $(inputSel).files[0];
    if (!file) return;
    const fd = new FormData(); fd.append("file", file);
    const r = await fetch(endpoint, { method: "POST", body: fd });
    if (!r.ok) return toast((await r.json().catch(() => ({}))).detail || "Échec de l'envoi");
    toast("Fichier ajouté"); $(inputSel).value = ""; loadGalleries();
  }
  $("#up-icon").onchange = () => upload("#up-icon", "/api/icons/upload");
  $("#up-bg").onchange = () => upload("#up-bg", "/api/backgrounds/upload");

  /* ============================================ génération d'icônes par IA */
  /* Le serveur est stateless : l'historique de conversation vit ici et est
     renvoyé entier à chaque appel — « Ajuster » complète la même discussion,
     le modèle revoit ses propres SVG (champ raw). Annuler = tout est perdu. */
  function aiIconDialog() {
    let history = [], current = [];
    dialog(`<h2 style="margin-top:0">Générer des icônes par IA</h2>
      <label for="ai-prompt" id="ai-label">Décrivez la ou les icônes souhaitées</label>
      <textarea id="ai-prompt" rows="3" style="width:100%"
        placeholder="Ex. : une pompe à chaleur, versions marche/arrêt"></textarea>
      <div class="row" style="margin-top:.5rem">
        <div class="fix"><button class="btn primary" id="ai-send">Générer</button></div>
        <div class="fix"><button class="btn" id="ai-cancel">Annuler</button></div>
        <div class="fix" style="margin-left:auto" hidden id="ai-save-w">
          <button class="btn primary" id="ai-save">Ajouter les icônes cochées</button></div>
      </div>
      <p id="ai-status" style="color:var(--muted);margin:.5rem 0 0"></p>
      <p id="ai-text" style="white-space:pre-wrap;margin:.5rem 0 0"></p>
      <div class="ai-icons" id="ai-out"></div>`, dlg => {
      const status = dlg.querySelector("#ai-status"), out = dlg.querySelector("#ai-out"),
            send = dlg.querySelector("#ai-send"), ta = dlg.querySelector("#ai-prompt");
      function render() {
        /* les SVG sont assainis côté serveur — injection directe voulue */
        out.innerHTML = current.map((ic, i) => `
          <div class="ai-ic">
            <div class="prev"><span style="width:42px;height:42px">${ic.svg}</span>
              <span style="width:96px;height:96px">${ic.svg}</span></div>
            <input type="text" value="${esc(ic.name)}" data-i="${i}" title="Nom du fichier (.svg)">
            <label style="font-size:.85rem"><input type="checkbox" checked data-i="${i}"> ajouter</label>
          </div>`).join("");
        dlg.querySelector("#ai-save-w").hidden = !current.length;
      }
      send.onclick = async () => {
        const q = ta.value.trim();
        if (!q) return;
        history.push({ role: "user", content: q });
        send.disabled = true;
        status.textContent = "Génération en cours (15 à 60 s)…";
        try {
          const r = await api("/api/icons/generate",
            { method: "POST", body: JSON.stringify({ messages: history }) });
          history.push({ role: "assistant", content: r.raw });
          current = r.icons;
          render();
          dlg.querySelector("#ai-text").textContent = r.text;
          status.textContent = "";
          ta.value = "";
          dlg.querySelector("#ai-label").textContent =
            "Ajuster ou compléter (la conversation continue)";
          send.textContent = "Ajuster";
        } catch (e) {
          history.pop();               // l'échange n'a pas eu lieu
          status.textContent = e.message;
        }
        send.disabled = false;
      };
      dlg.querySelector("#ai-save").onclick = async () => {
        const picks = [];
        out.querySelectorAll("input[type=checkbox]").forEach(cb => {
          if (!cb.checked) return;
          const i = +cb.dataset.i;
          picks.push({ name: out.querySelector(`input[type=text][data-i="${i}"]`).value.trim(),
                       svg: current[i].svg });
        });
        if (!picks.length) return toast("Aucune icône cochée");
        try {
          const r = await api("/api/icons/generate/save",
            { method: "POST", body: JSON.stringify({ icons: picks }) });
          toast(`${r.names.length} icône(s) ajoutée(s)`);
          loadGalleries(); dlg.close();
        } catch (e) { toast(e.message); }
      };
      dlg.querySelector("#ai-cancel").onclick = () => dlg.close();
      ta.focus();
    });
  }
  $("#ai-icon-btn").onclick = aiIconDialog;

  /* ============================================ sauvegarde et restauration */
  /* Sauvegarde et restauration tournent côté serveur en tâche de fond (un seul
     worker uvicorn) : on lance l'opération puis on interroge son avancement,
     publié par GET /api/backups (clé « job »). */
  let bkPoll = null;
  /* Périodicité enregistrée, mémorisée à part : les libellés du <select>
     viennent du serveur (backup.PERIODS) et peuvent arriver après les réglages
     — poser .value sur un <select> encore vide serait sans effet. */
  let bkPeriod = "1w";

  const fmtSize = n => n >= 1048576 ? (n / 1048576).toFixed(1) + " Mo"
    : n >= 1024 ? (n / 1024).toFixed(0) + " Ko" : n + " o";
  const fmtDate = ts => new Date(ts * 1000).toLocaleString("fr-FR",
    { dateStyle: "short", timeStyle: "short" });
  /* epoch <-> valeur d'un <input type="datetime-local"> (heure locale) */
  const toLocalInput = ts => {
    const d = new Date(ts * 1000), p = n => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` +
           `T${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const fromLocalInput = v => {
    const t = new Date(v).getTime();
    return isNaN(t) ? 0 : Math.floor(t / 1000);
  };

  function renderBackupJob(job) {
    const box = $("#bk-job");
    if (!job || !job.started) { box.innerHTML = ""; return; }
    const what = job.kind === "restore" ? "Restauration" : "Sauvegarde";
    if (job.running) {
      box.innerHTML = `<b>${what} en cours</b> — ${esc(job.phase)} (${job.pct} %)`;
      return;
    }
    box.innerHTML = job.error
      ? `<span style="color:var(--err)">${what} — échec : ${esc(job.error)}</span>`
      : `${esc(job.message || what + " terminée")} <span class="muted">(${fmtDate(job.finished)})</span>`;
  }

  function renderBackups(data) {
    $("#bk-dir").placeholder = data.default_dir;
    const box = $("#bk-list");
    box.innerHTML = "";
    if (!data.entries.length) {
      box.innerHTML = `<p class="muted">Aucune archive dans ${esc(data.dir)}.</p>`;
      return;
    }
    data.entries.forEach(e => {
      const m = e.manifest || {};
      const c = m.counts || {};
      const bits = [fmtSize(e.size)];
      if (m.reason) bits.push(m.reason);
      if (c.measures != null)
        bits.push(`${c.measures} mesure(s), ${c.measures_daily || 0} jour(s) archivé(s)`);
      if (c.devices != null) bits.push(`${c.devices} périphérique(s)`);
      if (m.icons != null) bits.push(`${m.icons} icône(s), ${m.backgrounds || 0} fond(s)`);
      if (!e.manifest) bits.push("manifeste illisible — archive étrangère ?");
      const div = document.createElement("div");
      div.className = "card"; div.style.marginBottom = ".5rem"; div.style.minHeight = "0";
      div.innerHTML = `<div class="row">
        <div><b>${fmtDate(e.mtime)}</b> <span class="muted">— ${esc(bits.join(" · "))}</span><br>
          <span class="muted mono" style="font-size:.78rem">${esc(e.name)}</span></div>
        <div class="fix"><button class="btn sm" data-a="restore">Restaurer</button></div>
        <div class="fix"><a class="btn sm" href="/api/backups/${encodeURIComponent(e.name)}/download">Télécharger</a></div>
        <div class="fix"><button class="btn sm danger" data-a="del">Supprimer</button></div></div>`;
      div.querySelector("[data-a=restore]").onclick = () => restoreForm(e);
      div.querySelector("[data-a=del]").onclick = async () => {
        if (!confirm(`Supprimer définitivement l'archive « ${e.name} » ?`)) return;
        try {
          await api("/api/backups/" + encodeURIComponent(e.name), { method: "DELETE" });
        } catch (err) { return toast(err.message); }
        toast("Archive supprimée"); loadBackups();
      };
      box.appendChild(div);
    });
  }

  async function loadBackups() {
    const data = await api("/api/backups");
    if (!$("#bk-period").options.length) {
      $("#bk-period").innerHTML = Object.entries(data.periods)
        .map(([k, label]) => `<option value="${k}">${esc(label)}</option>`).join("");
      $("#bk-period").value = bkPeriod;
    }
    renderBackups(data);
    renderBackupJob(data.job);
    // Une opération en cours (lancée ici ou par le collecteur) : on suit sa fin.
    if (data.job.running && !bkPoll)
      bkPoll = setInterval(pollBackupJob, 1500);
    return data;
  }

  async function pollBackupJob() {
    let data;
    try { data = await api("/api/backups"); } catch { return; }
    renderBackupJob(data.job);
    if (data.job.running) return;
    clearInterval(bkPoll); bkPoll = null;
    renderBackups(data);
    if (data.job.error) toast(data.job.error);
    else {
      toast(data.job.message || "Opération terminée");
      // Une restauration a pu remplacer réglages, pages et périphériques :
      // l'écran est rechargé pour repartir de la base restaurée.
      if (data.job.kind === "restore" && data.job.report
          && (data.job.report.full || data.job.report.history))
        setTimeout(() => location.reload(), 1800);
    }
  }

  function fillBackupSettings(s) {
    $("#bk-dir").value = s.backup_dir || "";
    $("#bk-keep").value = s.backup_keep ?? 8;
    $("#bk-auto").checked = s.backup_auto === "1";
    bkPeriod = s.backup_period || "1w";
    $("#bk-period").value = bkPeriod;      // sans effet si les libellés manquent
    const nxt = parseInt(s.backup_next_ts || "0", 10);
    // Échéance absente ou déjà passée : on propose demain à la même heure.
    $("#bk-next").value = toLocalInput(nxt > 0 ? nxt
      : Math.floor(Date.now() / 1000) + 86400);
    $("#bk-ftp").checked = s.backup_ftp_enabled === "1";
    $("#bk-ftp-host").value = s.backup_ftp_host || "";
    $("#bk-ftp-port").value = s.backup_ftp_port || 21;
    $("#bk-ftp-dir").value = s.backup_ftp_dir || "";
    $("#bk-ftp-anon").checked = s.backup_ftp_anon === "1";
    $("#bk-ftp-user").value = s.backup_ftp_user || "";
    $("#bk-ftp-pass").value = s.backup_ftp_pass || "";
    $("#bk-ftp-pasv").checked = s.backup_ftp_pasv !== "0";
    $("#bk-ftp-tls").checked = s.backup_ftp_tls === "1";
    syncFtpFields();
  }

  /* Identifiants inutiles en anonyme : champs grisés pour éviter le doute. */
  function syncFtpFields() {
    const anon = $("#bk-ftp-anon").checked;
    $("#bk-ftp-user").disabled = anon;
    $("#bk-ftp-pass").disabled = anon;
  }
  $("#bk-ftp-anon").onchange = syncFtpFields;

  async function saveBackupSettings() {
    const next = fromLocalInput($("#bk-next").value);
    if ($("#bk-auto").checked && !next)
      return toast("Renseignez la date et l'heure de la prochaine sauvegarde");
    await api("/api/settings", { method: "PUT", body: JSON.stringify({
      backup_dir: $("#bk-dir").value.trim(),
      backup_keep: $("#bk-keep").value,
      backup_auto: $("#bk-auto").checked ? "1" : "0",
      backup_next_ts: String(next),
      backup_period: $("#bk-period").value,
      backup_ftp_enabled: $("#bk-ftp").checked ? "1" : "0",
      backup_ftp_host: $("#bk-ftp-host").value.trim(),
      backup_ftp_port: $("#bk-ftp-port").value,
      backup_ftp_dir: $("#bk-ftp-dir").value.trim(),
      backup_ftp_anon: $("#bk-ftp-anon").checked ? "1" : "0",
      backup_ftp_user: $("#bk-ftp-user").value,
      backup_ftp_pass: $("#bk-ftp-pass").value,
      backup_ftp_pasv: $("#bk-ftp-pasv").checked ? "1" : "0",
      backup_ftp_tls: $("#bk-ftp-tls").checked ? "1" : "0" }) });
    return true;
  }

  /* Mêmes règles que les autres réglages : enregistrement à la sortie de la
     cellule. Deux particularités : le dossier et le nombre d'archives
     conservées changent la liste affichée (rechargement), et activer les
     sauvegardes automatiques exige une échéance renseignée. */
  const trimmed = el => el.value.trim();
  wireSetting("#bk-dir", "backup_dir", trimmed, loadBackups);
  wireSetting("#bk-keep", "backup_keep", null, loadBackups);
  wireSetting("#bk-auto", "backup_auto", el => {
    if (el.checked && !fromLocalInput($("#bk-next").value)) {
      el.checked = false;
      toast("Renseignez la date et l'heure de la prochaine sauvegarde");
      return null;
    }
    return el.checked ? "1" : "0";
  });
  // Date incomplète ou effacée : on n'écrase pas l'échéance en base (0 ferait
  // replanifier le collecteur à sa prochaine passe). Pour arrêter les
  // sauvegardes automatiques, on décoche « Activer ».
  wireSetting("#bk-next", "backup_next_ts", el => {
    const t = fromLocalInput(el.value);
    return t ? String(t) : null;
  });
  wireSetting("#bk-period", "backup_period");
  wireSetting("#bk-ftp", "backup_ftp_enabled");
  wireSetting("#bk-ftp-host", "backup_ftp_host", trimmed);
  wireSetting("#bk-ftp-port", "backup_ftp_port");
  wireSetting("#bk-ftp-dir", "backup_ftp_dir", trimmed);
  wireSetting("#bk-ftp-anon", "backup_ftp_anon");
  wireSetting("#bk-ftp-user", "backup_ftp_user");
  wireSetting("#bk-ftp-pass", "backup_ftp_pass");
  wireSetting("#bk-ftp-pasv", "backup_ftp_pasv");
  wireSetting("#bk-ftp-tls", "backup_ftp_tls");

  $("#bk-ftp-test").onclick = async ev => {
    const btn = ev.currentTarget;
    btn.disabled = true; btn.textContent = "Test en cours…";
    try {
      // Le test porte sur les réglages enregistrés : on les pose d'abord.
      await saveBackupSettings();
      const r = await api("/api/backups/ftp-test", { method: "POST" });
      toast(r.message, 4600);
    } catch (e) { toast(e.message, 4600); }
    btn.disabled = false; btn.textContent = "Tester la connexion FTP";
  };

  $("#bk-now").onclick = async () => {
    try { await api("/api/backups/run", { method: "POST" }); }
    catch (e) { return toast(e.message); }
    renderBackupJob({ kind: "backup", running: true, started: 1,
                      phase: "démarrage", pct: 0 });
    if (!bkPoll) bkPoll = setInterval(pollBackupJob, 1500);
  };

  $("#bk-upload").onchange = async ev => {
    const f = ev.target.files[0];
    if (!f) return;
    toast("Envoi de l'archive…");
    try {
      // Corps brut (pas de FormData) : le serveur vérifie les droits avant de
      // lire le moindre octet — cf. main.py:upload_backup.
      const r = await fetch("/api/backups/upload?name=" + encodeURIComponent(f.name),
                            { method: "POST", body: f,
                              headers: { "Content-Type": "application/gzip" } });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
      const info = await r.json();
      toast(`Archive « ${info.name} » importée`);
    } catch (e) { toast(e.message); }
    ev.target.value = "";
    loadBackups();
  };

  function restoreForm(entry) {
    const m = entry.manifest || {}, c = m.counts || {};
    const lines = [
      `Archive du ${fmtDate(m.created_ts || entry.mtime)}` +
        (m.host ? ` (${m.host})` : "") + ` — ${fmtSize(entry.size)}`,
      `${c.devices || 0} périphérique(s), ${c.pages || 0} page(s), ` +
        `${c.widgets || 0} widget(s), ${c.users || 0} compte(s)`,
      `${c.measures || 0} mesure(s) brutes, ${c.measures_daily || 0} jour(s) archivé(s)`,
      `${m.icons || 0} icône(s), ${m.backgrounds || 0} fond(s) de page`];
    dialog(`<h2 style="margin-top:0">Restaurer une sauvegarde</h2>
      <p class="muted" style="margin-top:0">${lines.map(esc).join("<br>")}</p>
      <label><input type="checkbox" id="rs-icons" style="width:auto">
        Icônes et fonds de page <span class="muted">— les fichiers de même nom
        sont remplacés</span></label>
      <label><input type="checkbox" id="rs-hist" style="width:auto">
        Historiques des capteurs présents dans les deux versions
        <span class="muted">— fusion : les capteurs sont appariés par contrôleur
        et identifiant (à défaut par nom), et les mesures déjà en base sont
        conservées</span></label>
      <label><input type="checkbox" id="rs-full" style="width:auto">
        <b>Tout restaurer, paramètres compris</b>
        <span class="muted">— écrase la base actuelle par celle de l'archive :
        réglages, contrôleurs, périphériques, échelles, pages, widgets et
        comptes utilisateurs</span></label>
      <div id="rs-full-opts" hidden style="margin:.2rem 0 .2rem 1.4rem">
        <label><input type="radio" name="rs-hmode" value="exact" checked style="width:auto">
          Base de l'archive à l'identique <span class="muted">— l'historique
          accumulé depuis la sauvegarde est perdu</span></label>
        <label><input type="radio" name="rs-hmode" value="keep" style="width:auto">
          Conserver l'historique accumulé depuis <span class="muted">— les
          mesures actuelles sont réinjectées après l'écrasement</span></label>
        ${m.secret_key ? `<label><input type="checkbox" id="rs-secret" style="width:auto">
          Restaurer aussi la clé de session <span class="muted">— déconnecte
          immédiatement tout le monde, vous compris</span></label>` : ""}
      </div>
      <p class="muted">L'opération se déroule côté serveur ; la collecte continue
         mais évitez de modifier les réglages pendant ce temps.</p>
      <div class="row" style="margin-top:1rem">
        <button class="btn primary" id="rs-go">Restaurer</button>
        <button class="btn" id="rs-cancel">Annuler</button></div>`, dlg => {
      const full = dlg.querySelector("#rs-full");
      full.onchange = () => {
        dlg.querySelector("#rs-full-opts").hidden = !full.checked;
        // Une restauration complète apporte déjà tout l'historique de l'archive.
        const hist = dlg.querySelector("#rs-hist");
        hist.disabled = full.checked;
        if (full.checked) hist.checked = false;
      };
      dlg.querySelector("#rs-cancel").onclick = () => dlg.close();
      dlg.querySelector("#rs-go").onclick = async () => {
        const keep = dlg.querySelector("input[name=rs-hmode][value=keep]")?.checked;
        const body = { name: entry.name,
          icons: dlg.querySelector("#rs-icons").checked,
          history: dlg.querySelector("#rs-hist").checked,
          full: full.checked,
          keep_history: full.checked && !!keep,
          secret: full.checked && !!dlg.querySelector("#rs-secret")?.checked };
        if (!body.icons && !body.history && !body.full)
          return toast("Cochez au moins un élément à restaurer");
        if (body.full && !confirm(
            "La base actuelle va être remplacée par celle de l'archive " +
            "(réglages, périphériques, pages, comptes" +
            (body.keep_history ? "" : ", historique des mesures") +
            "). Cette opération est irréversible. Continuer ?")) return;
        try { await api("/api/restore", { method: "POST", body: JSON.stringify(body) }); }
        catch (e) { return toast(e.message); }
        dlg.close();
        renderBackupJob({ kind: "restore", running: true, started: 1,
                          phase: "démarrage", pct: 0 });
        if (!bkPoll) bkPoll = setInterval(pollBackupJob, 1500);
      };
    });
  }

  /* ============================================ scénarios
     Liste (état d'exécution relu toutes les 2 s quand l'onglet est visible)
     et éditeur : déclencheurs et conditions en arbres ET/OU imbriqués,
     actions ordonnées. Le modèle édité (`W`) est muté champ par champ ; seuls
     les changements de structure (ajout, retrait, type, mode) re-rendent
     l'éditeur. Le serveur valide tout (scenarios.validate) : un refus 400
     garde la fenêtre ouverte avec le message. */
  let scList = [], scStatus = {}, scPoll = null;
  const DAYS = ["lun", "mar", "mer", "jeu", "ven", "sam", "dim"];
  const UNIT_LBL = { s: "s", min: "min", h: "h", d: "j" };
  const TRIG_TYPES = [
    ["state", "Changement d'état (tout ou rien)"], ["threshold", "Seuil sur une valeur"],
    ["value", "Valeur précise (mode, bouton de télécommande…)"],
    ["intrusion", "Intrusion (détecteurs de mouvement / ouverture)"],
    ["sequence", "Séquence de télécommande"], ["schedule", "Calendrier"],
    ["tempo", "Jour Tempo"], ["periodic", "Périodicité"],
    ["manual", "Demande manuelle (bouton)"]];
  const COND_TYPES = [
    ["device", "Valeur d'un périphérique (mode, armement…)"],
    ["scenario", "État d'un autre scénario"], ["time", "Plage horaire"],
    ["tempo", "Jour Tempo"]];
  const ACT_TYPES = [
    ["device", "Commande d'un périphérique"], ["formula", "Calcul (formule) → sortie virtuelle"],
    ["scenario", "Lancer / arrêter / activer un scénario"],
    ["notify", "Notification"], ["pause", "Pause"]];
  const OPS = [["=", "="], ["!=", "≠"], ["<", "<"], [">", ">"], ["<=", "≤"], [">=", "≥"]];
  const NEW = {
    state: () => ({ type: "state", device: "", edge: "rising" }),
    threshold: () => ({ type: "threshold", device: "", value: "", direction: "up", hysteresis: 0 }),
    value: () => ({ type: "value", device: "", op: "=", value: "" }),
    intrusion: () => ({ type: "intrusion", devices: [] }),
    sequence: () => ({ type: "sequence", device: "", steps: [], timeout_s: 10 }),
    schedule: () => ({ type: "schedule", mode: "daily", time: "22:00", days: [] }),
    tempo: () => ({ type: "tempo", day: "today", colors: ["rouge"] }),
    periodic: () => ({ type: "periodic", every: 10, unit: "min" }),
    manual: () => ({ type: "manual", device: "" }),
    c_device: () => ({ type: "device", device: "", op: "=", value: "", for_s: 0 }),
    c_scenario: () => ({ type: "scenario", scenario: "", state: "running" }),
    c_time: () => ({ type: "time", start: "22:00", end: "06:00", days: [] }),
    c_tempo: () => ({ type: "tempo", day: "today", colors: ["rouge"] }),
    a_device: () => ({ type: "device", device: "", value: "on", duration: null }),
    a_formula: () => ({ type: "formula", expr: "", device: "" }),
    a_scenario: () => ({ type: "scenario", do: "start", scenario: "" }),
    a_notify: () => ({ type: "notify", title: "", message: "" }),
    a_pause: () => ({ type: "pause", duration: { mode: "fixed", value: 5, unit: "s" } }),
  };
  const writable = d => isVirtual(d) && !((d.meta || {}).formula || "").trim();
  const devName = id => (devices.find(d => d.id === +id) || {}).name || `#${id} (supprimé)`;
  const scName = id => (scList.find(s => s.id === +id) || {}).name || `#${id}`;

  /* ---------- résumés en français (cartes de la liste) */
  const fmtDur = d => !d ? "" : d.mode === "fixed" ? `${d.value} ${UNIT_LBL[d.unit]}`
    : d.mode === "formula" ? `formule ${d.expr} ${UNIT_LBL[d.unit]}`
    : d.mode === "device" ? `valeur de « ${devName(d.device)} » (${UNIT_LBL[d.unit]})`
    : "durée à revoir";
  const daysTxt = ds => ds && ds.length ? " (" + ds.map(i => DAYS[i]).join(", ") + ")" : "";
  function trigTxt(t) {
    switch (t.type) {
      case "threshold": return `« ${devName(t.device)} » franchit ${t.value} ` +
        ({ up: "en montant", down: "en descendant", both: "" }[t.direction] || "");
      case "state": return `« ${devName(t.device)} » ` +
        ({ rising: "passe en marche", falling: "passe à l'arrêt", both: "change" }[t.edge]);
      case "value": return `« ${devName(t.device)} » ${(OPS.find(o => o[0] === t.op) || ["", t.op])[1]} ${t.value}`;
      case "intrusion": return `intrusion (${t.devices.length} détecteur${t.devices.length > 1 ? "s" : ""})`;
      case "sequence": return `séquence ${t.steps.join(" → ")} sur « ${devName(t.device)} »`;
      case "schedule": return t.mode === "at" ? `le ${t.at.replace("T", " à ")}`
        : t.mode === "daily" ? `à ${t.time}${daysTxt(t.days)}` : `plage ${t.start}–${t.end}${daysTxt(t.days)}`;
      case "tempo": return `Tempo ${t.day === "today" ? "du jour" : "de demain"} ${t.colors.join("/")}`;
      case "periodic": return `toutes les ${t.every} ${UNIT_LBL[t.unit]}`;
      case "manual": return `demande « ${devName(t.device)} »`;
    }
    return t.type;
  }
  function condTxt(c) {
    switch (c.type) {
      case "device": return `« ${devName(c.device)} » ${(OPS.find(o => o[0] === c.op) || ["", c.op])[1]} ${c.value}` +
        (c.for_s ? ` depuis ${c.for_s} s` : "");
      case "scenario": return `« ${scName(c.scenario)} » ` +
        ({ running: "en cours", idle: "inactif", enabled: "activé", disabled: "désactivé" }[c.state]);
      case "time": return `entre ${c.start} et ${c.end}${daysTxt(c.days)}`;
      case "tempo": return `Tempo ${c.day === "today" ? "du jour" : "de demain"} ${c.colors.join("/")}`;
    }
    return c.type;
  }
  const groupTxt = (g, leaf, top) => {
    const parts = g.items.map(it => it.items ? groupTxt(it, leaf, false) : leaf(it))
      .filter(Boolean);
    const s = parts.join(g.op === "and" ? " ET " : " OU ");
    return !top && parts.length > 1 ? `(${s})` : s;
  };

  /* ---------- liste */
  async function loadScenarios() {
    const r = await api("/api/scenarios");
    scList = r.scenarios;
    scStatus = Object.fromEntries(scList.map(s => [s.id, s.status]));
    renderScenarios();
  }
  const fmtTime = ts => ts ? new Date(ts * 1000).toLocaleString("fr-FR",
    { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "";
  function scBadge(s) {
    const st = scStatus[s.id] || {};
    if (!s.enabled && !st.running) return `<span class="sc-badge">désactivé</span>`;
    if (st.running) {
      const tm = (st.timers || [])[0];
      return `<span class="sc-badge run">en cours</span>` +
        (tm ? ` <span class="muted" style="font-size:.78rem">fin : ${esc(tm.label)} à ${fmtTime(tm.due_ts)}` +
              (tm.attempts ? ` — <span style="color:var(--err)">${tm.attempts} échec(s)</span>` : "") + "</span>" : "") +
        (st.queued ? ` <span class="sc-badge wait">demande en attente</span>` : "");
    }
    let h = `<span class="sc-badge">inactif</span>`;
    if (st.last_start) h += ` <span class="muted" style="font-size:.78rem">dernière exécution ${fmtTime(st.last_start)} (${esc(st.last_cause)})</span>`;
    if (st.last_error) h += ` <span class="sc-badge err" title="${esc(st.last_error)}">erreur</span>`;
    return h;
  }
  function renderScenarios() {
    const box = $("#sc-list");
    if (!scList.length) {
      box.innerHTML = `<p class="muted">Aucun scénario. Créez-en un, ou partez d'un modèle.</p>`;
      return;
    }
    box.innerHTML = "";
    scList.forEach(s => {
      const d = s.definition, st = scStatus[s.id] || {};
      const trig = d.triggers.items.length ? groupTxt(d.triggers, trigTxt, true)
        : "aucun déclencheur (lancé par un autre scénario ou à la main)";
      const cond = d.condition.items.length ? " — si " + groupTxt(d.condition, condTxt, true) : "";
      const div = document.createElement("div");
      div.className = "sc-card" + (s.enabled ? "" : " off");
      div.innerHTML = `<div class="fix" style="padding-top:.15rem"><input type="checkbox"
          title="Activé" ${s.enabled ? "checked" : ""} style="width:auto"></div>
        <div class="sc-main"><span class="sc-name">${esc(s.name)}</span>
          <span class="sc-st">${scBadge(s)}</span>
          <div class="sc-sum">Quand ${esc(trig)}${esc(cond)} → ${d.actions.length} action(s)</div>
          ${s.description ? `<div class="sc-sum">${esc(s.description)}</div>` : ""}</div>
        <div class="sc-acts">
          <button class="btn sm" data-a="run">Exécuter</button>
          <button class="btn sm" data-a="stop" ${st.running ? "" : "hidden"}>Arrêter</button>
          <button class="btn sm" data-a="edit">Modifier</button>
          <button class="btn sm" data-a="dup">Dupliquer</button>
          <button class="btn sm danger" data-a="del">Supprimer</button></div>`;
      div.dataset.id = s.id;
      div.querySelector("input").onchange = async e => {
        try {
          await api(`/api/scenarios/${s.id}`, { method: "PUT",
            body: JSON.stringify({ enabled: e.target.checked ? 1 : 0 }) });
          toast(e.target.checked ? "Scénario activé" : "Scénario désactivé");
        } catch (err) { toast(err.message); }
        loadScenarios();
      };
      const act = (a, fn) => div.querySelector(`[data-a=${a}]`).onclick = fn;
      act("run", async () => {
        const force = d.condition.items.length &&
          confirm("Ignorer la condition du scénario pour cette exécution ?\n" +
                  "OK = exécuter sans condition · Annuler = exécuter si la condition est remplie");
        try { await api(`/api/scenarios/${s.id}/run`, { method: "POST",
          body: JSON.stringify({ force: !!force }) }); toast("Exécution demandée — voir le journal"); }
        catch (e) { toast(e.message); }
        setTimeout(pollScenarios, 600);
      });
      act("stop", async () => {
        try { await api(`/api/scenarios/${s.id}/stop`, { method: "POST" }); toast("Arrêt demandé"); }
        catch (e) { toast(e.message); }
        setTimeout(pollScenarios, 600);
      });
      act("edit", () => scenarioEditor(s));
      act("dup", () => scenarioEditor({ name: s.name + " (copie)", description: s.description,
        enabled: 0, definition: JSON.parse(JSON.stringify(d)) }));
      act("del", async () => {
        if (!confirm(`Supprimer le scénario « ${s.name} » ?` +
                     (st.running ? "\nIl est en cours : ses actions de fin seront exécutées." : ""))) return;
        try { await api(`/api/scenarios/${s.id}`, { method: "DELETE" }); toast("Scénario supprimé"); }
        catch (e) { return toast(e.message); }
        loadScenarios();
      });
      box.appendChild(div);
    });
  }
  async function pollScenarios() {
    if ($("#tab-scenarios").hidden || document.hidden) return;
    let r;
    try { r = await api("/api/scenarios/status"); } catch { return; }
    scStatus = r.scenarios || {};
    document.querySelectorAll("#sc-list .sc-card").forEach(div => {
      const s = scList.find(x => x.id === +div.dataset.id);
      if (!s) return;
      div.querySelector(".sc-st").innerHTML = scBadge(s);
      div.querySelector("[data-a=stop]").hidden = !(scStatus[s.id] || {}).running;
    });
  }

  /* ---------- éléments de formulaire */
  function el(tag, attrs = {}, kids = []) {
    const e = document.createElement(tag);
    Object.entries(attrs).forEach(([k, v]) => {
      if (k.startsWith("on")) e[k] = v; else if (v !== null && v !== undefined) e.setAttribute(k, v);
    });
    [].concat(kids).forEach(k => e.append(k));
    return e;
  }
  function sel(options, value, onchange) {
    const s = el("select", { onchange: () => onchange(s.value) });
    options.forEach(([v, l, grp]) => s.append(el("option", { value: v }, l)));
    s.value = value ?? "";
    if (s.selectedIndex < 0 && options.length) s.value = options[0][0];
    return s;
  }
  function devSelect(value, onchange, filter) {
    const s = el("select", { onchange: () => onchange(s.value ? +s.value : "") });
    s.append(el("option", { value: "" }, "— choisir —"));
    const list = devices.filter(filter || (() => true))
      .sort((a, b) => a.name.localeCompare(b.name, "fr"));
    const groups = {};
    list.forEach(d => (groups[d.connector_name] = groups[d.connector_name] || []).push(d));
    Object.entries(groups).forEach(([g, ds]) => {
      const og = el("optgroup", { label: g });
      ds.forEach(d => og.append(el("option", { value: d.id },
        `${d.name}${d.last_value != null ? "  (" + d.last_value + ")" : ""}`)));
      s.append(og);
    });
    s.value = value === "" || value == null ? "" : String(value);
    return s;
  }
  const inp = (type, value, oninput, attrs = {}) => {
    const i = el("input", Object.assign({ type }, attrs));
    i.value = value ?? "";
    i.oninput = () => oninput(i.value);
    return i;
  };
  const field = (label, ctrl, help) => el("div", {}, [el("label", {}, label), ctrl]
    .concat(help ? [el("p", { class: "sc-help" }, help)] : []));
  function daysBox(item, key = "days") {
    const box = el("div", { class: "sc-days" });
    DAYS.forEach((d, i) => {
      const cb = el("input", { type: "checkbox" });
      cb.checked = (item[key] || []).includes(i);
      cb.onchange = () => {
        const s = new Set(item[key] || []);
        cb.checked ? s.add(i) : s.delete(i);
        item[key] = [...s].sort();
      };
      box.append(el("label", {}, [cb, d]));
    });
    return field("Jours (aucun coché = tous)", box);
  }
  function colorsBox(item) {
    const box = el("div", { class: "sc-days" });
    ["bleu", "blanc", "rouge"].forEach(c => {
      const cb = el("input", { type: "checkbox" });
      cb.checked = item.colors.includes(c);
      cb.onchange = () => {
        item.colors = ["bleu", "blanc", "rouge"].filter(x =>
          x === c ? cb.checked : item.colors.includes(x));
      };
      box.append(el("label", {}, [cb, c]));
    });
    return field("Couleurs", box);
  }
  const unitSel = (o, rerender) => sel(Object.entries(UNIT_LBL).map(([k, v]) =>
    [k, { s: "secondes", min: "minutes", h: "heures", d: "jours" }[k]]), o.unit, v => o.unit = v);

  function durationEditor(item, allowNone, rerender) {
    const d = item.duration;
    const mode = d ? d.mode : "none";
    const modes = (allowNone ? [["none", "sans durée"]] : []).concat([
      ["fixed", "durée fixe"], ["formula", "durée calculée (formule)"],
      ["device", "valeur d'un périphérique"]]);
    const row = el("div", { class: "row" });
    row.append(field("Durée", sel(modes, mode, v => {
      item.duration = v === "none" ? null : v === "fixed" ? { mode: v, value: 5, unit: "min" }
        : v === "formula" ? { mode: v, expr: "", unit: "min" }
        : { mode: v, device: "", unit: "min" };
      rerender();
    })));
    if (!d) return row;
    if (d.mode === "fixed")
      row.append(field("Valeur", inp("number", d.value, v => d.value = v, { min: 0, step: "any" })));
    if (d.mode === "formula")
      row.append(field("Formule", inp("text", d.expr, v => d.expr = v,
        { placeholder: "{Niveau demandé} * 6" })));
    if (d.mode === "device") {
      const s = devSelect(d.device, v => d.device = v);
      s.title = "Ex. bouton de demande dont l'échelle porte la durée en valeur et le niveau en libellé.";
      row.append(field("Durée lue sur", s));
    }
    row.append(field("Unité", unitSel(d)));
    return row;
  }

  /* ---------- valeur envoyée à un périphérique (même règle que le serveur,
     scenarios.check_value) : échelle à boutons seuls → liste des boutons ;
     autre échelle → nombre entre min et max ; sans échelle → on/off, sauf
     sortie virtuelle sans formule (valeur libre). `withPrev` ajoute
     « valeur d'avant » (@prev) pour l'action de fin. */
  function valueKind(devId) {
    const d = devices.find(x => String(x.id) === String(devId));
    if (!d) return { k: "none" };
    const sc = scales.find(x => x.id === d.scale_id);
    if (sc && sc.stops.length && sc.hide_slider) return { k: "enum", sc };
    if (sc) return { k: "range", sc };
    return writable(d) ? { k: "free" } : { k: "tor" };
  }
  function valueDefault(devId, inverse) {
    const vk = valueKind(devId);
    if (vk.k === "enum") return String(vk.sc.stops[inverse ? 0 : vk.sc.stops.length - 1].value);
    if (vk.k === "range") return String(inverse ? vk.sc.vmin : vk.sc.vmax);
    if (vk.k === "tor") return inverse ? "off" : "on";
    return inverse ? "0" : "";
  }
  function valueCtl(devId, value, onchange, withPrev) {
    const vk = valueKind(devId);
    const cur = String(value ?? "").trim();
    const wrap = el("div");
    const warn = msg => wrap.append(el("div", { class: "sc-help", style: "color:var(--err)" }, msg));
    const prev = withPrev ? [["@prev", "valeur d'avant"]] : [];
    let opts = null;
    if (vk.k === "enum") opts = prev.concat(vk.sc.stops.map(st =>
      [String(st.value), st.label ? `${st.label} (${st.value})` : String(st.value)]));
    if (vk.k === "tor") opts = prev.concat([["on", "marche (on)"], ["off", "arrêt (off)"]]);
    if (opts) {
      const ok = opts.find(([v]) => v === cur || (!isNaN(parseFloat(cur)) && parseFloat(v) === parseFloat(cur))
        || ({ "1": "on", "0": "off" })[cur.toLowerCase()] === v || cur.toLowerCase() === v);
      const s = sel(ok ? opts : [["", "— choisir —"]].concat(opts), ok ? ok[0] : "", onchange);
      if (ok && ok[0] !== cur) onchange(ok[0]);          // normalisée (ex. « ON » → on)
      wrap.append(s);
      if (!ok && cur) warn(`« ${cur} » n'est pas une valeur possible pour ce périphérique.`);
      return wrap;
    }
    if (vk.k === "range") {
      const isPrev = withPrev && cur === "@prev";
      const n = inp("number", isPrev ? "" : cur, v => onchange(v),
        { min: vk.sc.vmin, max: vk.sc.vmax, step: "any",
          placeholder: `${vk.sc.vmin} à ${vk.sc.vmax}${vk.sc.unit ? " " + vk.sc.unit : ""}` });
      if (withPrev) {
        const m = sel([["@prev", "valeur d'avant"], ["n", "valeur :"]], isPrev ? "@prev" : "n", v => {
          n.hidden = v === "@prev";
          onchange(v === "@prev" ? "@prev" : (n.value || String(vk.sc.vmin)));
        });
        n.hidden = isPrev;
        wrap.append(m);
      }
      wrap.append(n);
      const x = parseFloat(cur.replace(",", "."));
      if (cur && !(withPrev && cur === "@prev") && (isNaN(x) || x < vk.sc.vmin || x > vk.sc.vmax))
        warn(`« ${cur} » : valeur numérique entre ${vk.sc.vmin} et ${vk.sc.vmax} attendue.`);
      return wrap;
    }
    wrap.append(inp("text", cur, v => onchange(v), { placeholder: withPrev ? "0, ou @prev" : "valeur" }));
    return wrap;
  }

  /* ---------- feuilles */
  function leafEditor(item, kind, ctx) {
    const box = el("div", { class: "sc-item" });
    const types = kind === "t" ? TRIG_TYPES : kind === "c" ? COND_TYPES : ACT_TYPES;
    const pre = kind === "t" ? "" : kind + "_";
    const head = el("div", { class: "sc-ihead" });
    if (kind === "a") head.append(el("span", { class: "sc-n" }, `${ctx.index + 1}.`));
    head.append(sel(types, item.type, v => {
      const fresh = NEW[pre + v]();
      Object.keys(item).forEach(k => delete item[k]);
      Object.assign(item, fresh);
      ctx.rerender();
    }));
    if (kind === "a") {
      head.append(el("button", { class: "btn sm", title: "Monter", onclick: ctx.up }, "↑"));
      head.append(el("button", { class: "btn sm", title: "Descendre", onclick: ctx.down }, "↓"));
    }
    head.append(el("button", { class: "btn sm danger", title: "Retirer", onclick: ctx.remove }, "×"));
    box.append(head);
    const row = el("div", { class: "row" });
    const R = ctx.rerender;
    const t = item.type;
    const add = (...f) => row.append(...f);
    const dev = (key = "device", label = "Périphérique", filter) =>
      field(label, devSelect(item[key], v => item[key] = v, filter));
    if (kind === "t") {
      if (t === "threshold") add(dev(),
        field("Sens", sel([["up", "en montant"], ["down", "en descendant"], ["both", "dans les deux sens"]],
          item.direction, v => item.direction = v)),
        field("Seuil", inp("number", item.value, v => item.value = v, { step: "any" })),
        field("Hystérésis", inp("number", item.hysteresis, v => item.hysteresis = v, { step: "any", min: 0 })));
      if (t === "state") add(dev(), field("Front", sel([["rising", "montant (passe en marche)"],
        ["falling", "descendant (passe à l'arrêt)"], ["both", "les deux"]], item.edge, v => item.edge = v)));
      if (t === "value") add(dev(), field("Opérateur", sel(OPS, item.op, v => item.op = v)),
        field("Valeur", inp("text", item.value, v => item.value = v, { placeholder: "absent, 1_single, 3…" })));
      if (t === "manual") add(dev("device", "Bouton (sortie virtuelle)", writable));
      if (t === "sequence") add(dev("device", "Télécommande (action)"),
        field("Appuis, dans l'ordre (séparés par ,)", inp("text", (item.steps || []).join(", "),
          v => item.steps = v.split(",").map(x => x.trim()).filter(Boolean),
          { placeholder: "1_single, 3_single, 2_single" })),
        field("Délai max entre appuis (s)", inp("number", item.timeout_s, v => item.timeout_s = v, { min: 1, max: 600 })));
      if (t === "intrusion") {
        const box2 = el("div", { class: "sc-multi" });
        devices.slice().sort((a, b) => a.name.localeCompare(b.name, "fr")).forEach(d => {
          const cb = el("input", { type: "checkbox" });
          cb.checked = item.devices.includes(d.id);
          cb.onchange = () => {
            item.devices = item.devices.filter(x => x !== d.id);
            if (cb.checked) item.devices.push(d.id);
          };
          box2.append(el("label", {}, [cb, `${d.name} — ${d.connector_name}`]));
        });
        add(field("Détecteurs concernés (front montant = intrusion)", box2));
      }
      if (t === "schedule") {
        add(field("Type", sel([["daily", "heure quotidienne"], ["range", "plage horaire (début)"],
          ["at", "date et heure précises"]], item.mode, v => {
          Object.assign(item, v === "at" ? { mode: v, at: "" }
            : v === "daily" ? { mode: v, time: "22:00", days: [] }
            : { mode: v, start: "22:00", end: "06:00", days: [] });
          R();
        })));
        if (item.mode === "at") add(field("Date et heure", inp("datetime-local", item.at, v => item.at = v)));
        if (item.mode === "daily") add(field("Heure", inp("time", item.time, v => item.time = v)), daysBox(item));
        if (item.mode === "range") add(field("Début", inp("time", item.start, v => item.start = v)),
          field("Fin", inp("time", item.end, v => item.end = v)), daysBox(item));
      }
      if (t === "tempo") add(field("Jour", sel([["today", "aujourd'hui"], ["tomorrow", "demain"]],
        item.day, v => item.day = v)), colorsBox(item));
      if (t === "periodic") add(field("Toutes les", inp("number", item.every, v => item.every = v, { min: 1 })),
        field("Unité", unitSel(item)));
    }
    if (kind === "c") {
      if (t === "device") add(dev(), field("Opérateur", sel(OPS, item.op, v => item.op = v)),
        field("Valeur", inp("text", item.value, v => item.value = v)),
        field("Vraie depuis au moins (s)", inp("number", item.for_s, v => item.for_s = v,
          { min: 0, title: "ex. délai avant armement effectif : armée depuis au moins 30 s" })));
      if (t === "scenario") add(field("Scénario", sel(
        [["", "— choisir —"]].concat(scList.filter(s => s.id !== ctx.sid).map(s => [String(s.id), s.name])),
        String(item.scenario), v => item.scenario = v ? +v : "")),
        field("État", sel([["running", "en cours"], ["idle", "inactif"], ["enabled", "activé"],
          ["disabled", "désactivé"]], item.state, v => item.state = v)));
      if (t === "time") add(field("De", inp("time", item.start, v => item.start = v)),
        field("À", inp("time", item.end, v => item.end = v)), daysBox(item));
      if (t === "tempo") add(field("Jour", sel([["today", "aujourd'hui"], ["tomorrow", "demain"]],
        item.day, v => item.day = v)), colorsBox(item));
    }
    if (kind === "a") {
      if (t === "device") {
        // changer de périphérique change le type de valeur : on repart d'une valeur valide
        add(field("Périphérique", devSelect(item.device, v => {
          item.device = v; item.value = valueDefault(v);
          if (item.inverse !== undefined && item.inverse !== "@prev") item.inverse = valueDefault(v, true);
          R();
        })), field("Valeur envoyée", valueCtl(item.device, item.value, v => item.value = v, false)));
        box.append(row);
        box.append(durationEditor(item, true, R));
        if (item.duration) {
          const r2 = el("div", { class: "row" });
          if (item.inverse === undefined) item.inverse = valueDefault(item.device, true);
          r2.append(field("Action inverse à la fin",
            valueCtl(item.device, item.inverse, v => item.inverse = v, true)));
          r2.append(field("Plafond de sécurité (min, vide = réglage général)",
            inp("number", item.max_s ? item.max_s / 60 : "", v => item.max_s = v ? Math.round(v * 60) : null,
              { min: 1, step: "any" })));
          const cb = el("input", { type: "checkbox", style: "width:auto" });
          cb.checked = !!item.wait;
          cb.onchange = () => item.wait = cb.checked;
          r2.append(el("div", { class: "fix" }, el("label", {}, [cb, " attendre la fin avant l'action suivante"])));
          box.append(r2);
        }
        return box;
      }
      if (t === "formula") add(field("Formule", inp("text", item.expr, v => item.expr = v,
        { placeholder: "({Temp salon} + {Temp chambre}) / 2" })),
        dev("device", "Sortie calculée (sortie virtuelle)", writable));
      if (t === "scenario") add(field("Opération", sel([["start", "lancer"], ["stop", "arrêter (actions de fin exécutées)"],
        ["enable", "activer"], ["disable", "désactiver"]], item.do, v => item.do = v)),
        field("Scénario", sel([["", "— choisir —"]].concat(scList.filter(s => s.id !== ctx.sid)
          .map(s => [String(s.id), s.name])), String(item.scenario), v => item.scenario = v ? +v : "")));
      if (t === "notify") add(field("Titre (facultatif)", inp("text", item.title, v => item.title = v)),
        field("Message", inp("text", item.message, v => item.message = v,
          { placeholder: "Intrusion ! Température : {Temp salon}" }),
          "{Nom d'un périphérique} est remplacé par sa valeur, {scenario} par le nom du scénario"));
      if (t === "pause") { box.append(row); box.append(durationEditor(item, false, R)); return box; }
    }
    box.append(row);
    return box;
  }

  /* ---------- groupes ET/OU (récursif) */
  function groupEditor(g, kind, depth, ctx) {
    const box = el("div", { class: "sc-group" });
    const head = el("div", { class: "sc-ghead" });
    head.append(depth ? "Groupe :" : (kind === "t" ? "Déclencher quand" : "Exécuter si"));
    head.append(sel([["or", kind === "t" ? "l'un des éléments se produit (OU)" : "l'une est vraie (OU)"],
      ["and", kind === "t" ? "tous sont réunis (ET)" : "toutes sont vraies (ET)"]], g.op, v => g.op = v));
    head.append(el("button", { class: "btn sm", onclick: () => {
      g.items.push(NEW[(kind === "t" ? "" : "c_") + (kind === "t" ? "state" : "device")]()); ctx.rerender();
    } }, kind === "t" ? "+ déclencheur" : "+ condition"));
    if (depth < 5) head.append(el("button", { class: "btn sm", onclick: () => {
      g.items.push({ op: g.op === "and" ? "or" : "and", items: [] }); ctx.rerender();
    } }, "+ groupe"));
    if (depth) head.append(el("button", { class: "btn sm danger", onclick: ctx.remove }, "× groupe"));
    box.append(head);
    if (!g.items.length && !depth) box.append(el("p", { class: "sc-help" }, kind === "t"
      ? "Aucun déclencheur : le scénario ne part qu'à la demande (bouton Exécuter, autre scénario)."
      : "Aucune condition : le scénario s'exécute dès qu'un déclencheur se produit."));
    g.items.forEach((it, i) => {
      const sub = { sid: ctx.sid, rerender: ctx.rerender,
                    remove: () => { g.items.splice(i, 1); ctx.rerender(); } };
      box.append(it.items ? groupEditor(it, kind, depth + 1, sub) : leafEditor(it, kind, sub));
    });
    return box;
  }

  /* ---------- fenêtre d'édition */
  function scenarioEditor(s) {
    const W = JSON.parse(JSON.stringify(s.definition || {}));
    W.triggers = W.triggers || { op: "or", items: [] };
    W.condition = W.condition || { op: "and", items: [] };
    W.actions = W.actions || [];
    W.options = Object.assign({ retrigger: "ignore", stop_on_disable: false, hold: false }, W.options);
    const meta = { name: s.name || "", description: s.description || "",
                   enabled: s.id ? !!s.enabled : true };
    const dlg = dialog(`<button class="dlg-x" id="sc-x" title="Fermer">✕</button>
      <h2 style="margin-top:0">${s.id ? "Modifier le scénario" : "Nouveau scénario"}</h2>
      <div id="sc-ed"></div>
      <div class="row" style="margin-top:1rem">
        <div class="fix"><button class="btn primary" id="sc-save">Enregistrer</button></div>
        <div class="fix"><button class="btn" id="sc-cancel">Annuler</button></div></div>`);
    dlg.classList.add("wide");
    const ed = dlg.querySelector("#sc-ed");
    function render() {
      const keep = dlg.scrollTop;
      ed.innerHTML = "";
      const r1 = el("div", { class: "row" });
      r1.append(field("Nom", inp("text", meta.name, v => meta.name = v, { maxlength: 80 })));
      const cb = el("input", { type: "checkbox", style: "width:auto" });
      cb.checked = meta.enabled; cb.onchange = () => meta.enabled = cb.checked;
      r1.append(el("div", { class: "fix" }, el("label", {}, [cb, " activé"])));
      ed.append(r1);
      ed.append(field("Description", inp("text", meta.description, v => meta.description = v, { maxlength: 500 })));
      const ctx = { sid: s.id, rerender: render };
      const sec = (title, body) => el("div", { class: "sc-sec" }, [el("h3", {}, title)].concat(body));
      ed.append(sec("Déclencheurs", [groupEditor(W.triggers, "t", 0, ctx)]));
      ed.append(sec("Conditions", [groupEditor(W.condition, "c", 0, ctx)]));
      const acts = el("div");
      W.actions.forEach((a, i) => acts.append(leafEditor(a, "a", { sid: s.id, index: i, rerender: render,
        remove: () => { W.actions.splice(i, 1); render(); },
        up: () => { if (i) { W.actions.splice(i - 1, 0, W.actions.splice(i, 1)[0]); render(); } },
        down: () => { if (i < W.actions.length - 1) { W.actions.splice(i + 1, 0, W.actions.splice(i, 1)[0]); render(); } } })));
      if (!W.actions.length) acts.append(el("p", { class: "sc-help" }, "Aucune action."));
      acts.append(el("button", { class: "btn sm", onclick: () => { W.actions.push(NEW.a_device()); render(); } },
        "+ action"));
      ed.append(sec("Actions (dans l'ordre)", [acts]));
      const o = W.options;
      const cbx = (key, label, help) => {
        const c = el("input", { type: "checkbox", style: "width:auto" });
        c.checked = !!o[key]; c.onchange = () => o[key] = c.checked;
        return el("div", {}, [el("label", { title: help }, [c, " " + label])]);
      };
      ed.append(sec("Options", [
        field("Nouveau déclenchement pendant l'exécution", sel([
          ["ignore", "ignorer (ne relance pas l'action en cours)"],
          ["restart", "remplacer (arrêter puis relancer)"],
          ["queue", "mettre en attente (traité à la fin)"]], o.retrigger, v => o.retrigger = v)),
        cbx("hold", "condition de maintien : arrêter le scénario dès que la condition devient fausse",
            "ex. bip continu arrêté au désarmement"),
        cbx("stop_on_disable", "la désactivation interrompt l'exécution en cours",
            "sinon, une action en cours va à son terme")]));
      dlg.scrollTop = keep;
    }
    render();
    const close = () => dlg.close();
    dlg.querySelector("#sc-x").onclick = close;
    dlg.querySelector("#sc-cancel").onclick = close;
    dlg.querySelector("#sc-save").onclick = async () => {
      const body = { name: meta.name.trim(), description: meta.description.trim(),
                     enabled: meta.enabled ? 1 : 0, definition: W };
      try {
        if (s.id) await api(`/api/scenarios/${s.id}`, { method: "PUT", body: JSON.stringify(body) });
        else await api("/api/scenarios", { method: "POST", body: JSON.stringify(body) });
      } catch (e) { return toast(e.message, 5000); }
      close();
      toast("Scénario enregistré");
      loadScenarios();
    };
  }
  $("#sc-add").onclick = () => scenarioEditor({ definition: {} });

  /* ---------- modèles */
  /* Choix de la sortie virtuelle qui portera l'échelle d'un modèle : la sienne
     (ex. « Recharge VE 22h ») ou une nouvelle au nom par défaut. L'échelle du
     modèle lui est associée dans les deux cas (scenario_templates._output). */
  const outputPick = (id, defName) => {
    const outs = devices.filter(writable).sort((a, b) => a.name.localeCompare(b.name, "fr"));
    return `<select id="${id}"><option value="">nouvelle sortie « ${esc(defName)} »</option>${
      outs.map(d => `<option value="${d.id}">${esc(d.name)}${d.scale_id ? "" : " (sans échelle)"}</option>`).join("")}</select>`;
  };
  $("#sc-tpl-alarm").onclick = () => {
    const opts = devices.slice().sort((a, b) => a.name.localeCompare(b.name, "fr"));
    const optHtml = opts.map(d => `<option value="${d.id}">${esc(d.name)} — ${esc(d.connector_name)}</option>`).join("");
    const dlg = dialog(`<h2 style="margin-top:0">Modèle : alarme</h2>
      <p class="muted">Associe l'échelle « Alarme » (tuile à deux boutons Désarmée /
        Armée, pilotable depuis le téléphone) à la sortie virtuelle d'état armé
        choisie ci-dessous — la vôtre ou une nouvelle — et crée les scénarios : bip court
        puis bip continu sur intrusion si l'alarme est armée, arrêt immédiat au
        désarmement, et désarmement par la télécommande si elle est choisie. Tout
        reste modifiable ensuite dans l'éditeur.</p>
      <div class="row"><div><label>État armé : sortie virtuelle (reçoit l'échelle « Alarme »)</label>
        ${outputPick("ta-armed", "Alarme armée")}</div></div>
      <label>Détecteurs (mouvement, ouverture)</label>
      <div class="sc-multi" id="ta-dets">${opts.map(d => `<label><input type="checkbox" value="${d.id}">
        ${esc(d.name)} — ${esc(d.connector_name)}</label>`).join("")}</div>
      <div class="row">
        <div><label>Sirène / buzzer</label><select id="ta-siren"><option value="">— choisir —</option>${optHtml}</select></div>
        <div><label>Bip court (s)</label><input id="ta-short" type="number" min="1" max="60" value="2"></div>
        <div><label>Bip continu (min)</label><input id="ta-long" type="number" min="1" max="60" value="5"></div>
        <div><label>Délai d'armement (s)</label><input id="ta-delay" type="number" min="0" max="600" value="30"></div>
      </div>
      <div class="row">
        <div><label>Télécommande (facultatif — périphérique « Action »)</label>
          <select id="ta-remote"><option value="">aucune</option>${optHtml}</select></div>
        <div><label>Séquence de désarmement (boutons séparés par ,)</label>
          <input id="ta-steps" type="text" placeholder="1_single, 3_single, 2_single"></div>
      </div>
      <div class="row" style="margin-top:1rem">
        <div class="fix"><button class="btn primary" id="ta-ok">Créer</button></div>
        <div class="fix"><button class="btn" id="ta-cancel">Annuler</button></div></div>`);
    dlg.querySelector("#ta-cancel").onclick = () => dlg.close();
    dlg.querySelector("#ta-ok").onclick = async () => {
      const q = id => dlg.querySelector(id).value;
      const body = {
        detectors: [...dlg.querySelectorAll("#ta-dets input:checked")].map(c => +c.value),
        siren: q("#ta-siren") ? +q("#ta-siren") : null, short_s: q("#ta-short"),
        long_min: q("#ta-long"), arm_delay_s: q("#ta-delay"),
        remote: q("#ta-remote") ? +q("#ta-remote") : null, steps: q("#ta-steps"),
        armed: q("#ta-armed") ? +q("#ta-armed") : null };
      try { await api("/api/scenarios/template/alarm", { method: "POST", body: JSON.stringify(body) }); }
      catch (e) { return toast(e.message, 5000); }
      dlg.close();
      toast("Scénarios d'alarme créés");
      await loadDevices();
      loadScenarios();
    };
  };
  $("#sc-tpl-recharge").onclick = () => {
    const opts = devices.filter(d => d.kind === "actuator")
      .sort((a, b) => a.name.localeCompare(b.name, "fr"));
    const lv = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    const dlg = dialog(`<h2 style="margin-top:0">Modèle : recharge de voiture</h2>
      <p class="muted">Associe l'échelle « Recharge voiture » (tuile à boutons :
        aucune + un bouton par niveau ; valeur du bouton = durée de charge en
        minutes, libellé = niveau) à la sortie virtuelle de demande choisie
        ci-dessous — la vôtre ou une nouvelle — et crée le scénario : une demande reçue hors de la
        plage creuse est planifiée à l'heure choisie, une demande dans la plage démarre
        tout de suite ; la prise est alimentée pendant la durée du niveau, puis coupée ;
        le bouton est remis à zéro au moment du traitement.</p>
      <div class="row"><div><label>Demande : sortie virtuelle (reçoit l'échelle « Recharge voiture »)</label>
        ${outputPick("tr-demand", "Recharge demandée")}</div></div>
      <div class="row">
        <div><label>Prise commandée</label><select id="tr-plug"><option value="">— choisir —</option>
          ${opts.map(d => `<option value="${d.id}">${esc(d.name)} — ${esc(d.connector_name)}</option>`).join("")}</select></div>
        <div><label>Heure de planification</label><input id="tr-plan" type="time" value="22:00"></div>
        <div><label>Fin de la plage</label><input id="tr-end" type="time" value="06:00"></div>
      </div>
      <label>Durée de charge par niveau (minutes) — vide = pas de bouton. Ces durées
        deviennent la valeur des boutons de l'échelle : c'est là qu'on les retouche ensuite.</label>
      <div class="row">${lv.map((v, i) => `<div style="min-width:58px"><label>${v} %</label>
        <input type="number" min="1" max="1440" data-lv="${v}" value="${i < 8 ? 60 * (i + 1) : ""}"></div>`).join("")}</div>
      <div class="row">
        <div><label>Coupure de sécurité (h)</label><input id="tr-max" type="number" min="1" max="48" value="10"></div>
        <div><label>Nouvelle demande pendant une recharge</label><select id="tr-rt">
          <option value="ignore">ignorer (recharge en cours inchangée)</option>
          <option value="restart">remplacer la recharge en cours</option>
          <option value="queue">mettre en file d'attente</option></select></div>
      </div>
      <div class="row" style="margin-top:1rem">
        <div class="fix"><button class="btn primary" id="tr-ok">Créer</button></div>
        <div class="fix"><button class="btn" id="tr-cancel">Annuler</button></div></div>`);
    dlg.querySelector("#tr-cancel").onclick = () => dlg.close();
    dlg.querySelector("#tr-ok").onclick = async () => {
      const q = id => dlg.querySelector(id).value;
      const body = { plug: q("#tr-plug") ? +q("#tr-plug") : null, plan_time: q("#tr-plan"),
        end_time: q("#tr-end"), max_h: q("#tr-max"), retrigger: q("#tr-rt"),
        demand: q("#tr-demand") ? +q("#tr-demand") : null,
        levels: [...dlg.querySelectorAll("[data-lv]")].filter(i => i.value.trim() !== "")
          .map(i => ({ value: +i.dataset.lv, duration_min: i.value })) };
      try { await api("/api/scenarios/template/recharge", { method: "POST", body: JSON.stringify(body) }); }
      catch (e) { return toast(e.message, 5000); }
      dlg.close();
      toast("Scénario de recharge créé");
      await loadDevices();
      loadScenarios();
    };
  };

  /* ---------- appareils abonnés aux notifications push */
  async function loadPushSubs() {
    const box = $("#push-subs");
    let rows;
    try { rows = await api("/api/push/subs"); } catch (e) { box.textContent = e.message; return; }
    if (!rows.length) {
      box.innerHTML = `<p class="muted">Aucun appareil abonné pour l'instant.</p>`;
      return;
    }
    const d = ts => ts ? new Date(ts * 1000).toLocaleString("fr-FR",
      { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—";
    box.innerHTML = `<table><thead><tr><th>Appareil</th><th>Compte</th><th>Service</th>
      <th>Abonné le</th><th>Dernier envoi réussi</th><th></th></tr></thead><tbody></tbody></table>`;
    rows.forEach(r => {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${esc(r.label)}${r.last_error ? `<br><small style="color:var(--err)">${esc(r.last_error)}</small>` : ""}</td>
        <td>${esc(r.username)}</td><td class="mono" style="font-size:.78rem">${esc(r.service)}</td>
        <td>${d(r.created)}</td><td>${d(r.last_ok)}</td>
        <td style="white-space:nowrap"><button class="btn sm" data-a="t">Tester</button>
          <button class="btn sm danger" data-a="x">Retirer</button></td>`;
      tr.querySelector("[data-a=t]").onclick = async () => {
        try { await api("/api/push/test", { method: "POST", body: JSON.stringify({ id: r.id }) });
              toast("Notification d'essai envoyée"); }
        catch (e) { toast(e.message, 5000); }
        loadPushSubs();
      };
      tr.querySelector("[data-a=x]").onclick = async () => {
        if (!confirm(`Ne plus notifier « ${r.label} » (${r.username}) ?`)) return;
        try { await api(`/api/push/subs/${r.id}`, { method: "DELETE" }); } catch (e) { return toast(e.message); }
        loadPushSubs();
      };
      box.querySelector("tbody").appendChild(tr);
    });
  }

  /* ---------- réglages (enregistrés à la volée, cf. wireSetting) */
  function fillScenarioSettings(s) {
    ["today", "tomorrow"].forEach(k => {
      const box = $(`#sc-tempo-${k}`);
      box.innerHTML = `<option value="">— aucune —</option>` + devices.slice()
        .sort((a, b) => a.name.localeCompare(b.name, "fr"))
        .map(d => `<option value="${d.id}">${esc(d.name)} — ${esc(d.connector_name)}</option>`).join("");
      box.value = s[`tempo_${k}_device`] || "";
    });
    $("#sc-notify-url").value = s.notify_url || "";
    $("#sc-notify-token").value = s.notify_token || "";
    $("#sc-poll").value = s.scenario_poll_s || 15;
    $("#sc-maxdur").value = (+s.scenario_max_duration_s || 43200) / 3600;
  }
  wireSetting("#sc-tempo-today", "tempo_today_device");
  wireSetting("#sc-tempo-tomorrow", "tempo_tomorrow_device");
  wireSetting("#sc-notify-url", "notify_url", el => el.value.trim());
  wireSetting("#sc-notify-token", "notify_token");
  wireSetting("#sc-poll", "scenario_poll_s");
  wireSetting("#sc-maxdur", "scenario_max_duration_s", el => String(Math.round(+el.value * 3600)));

  /* ============================================ onglets */
  const TABS = ["pages", "devices", "scenarios", "params", "icons", "general"];
  function showTab(name) {
    if (!TABS.includes(name)) name = "pages";
    document.querySelectorAll("#tabs .tab").forEach(b =>
      b.classList.toggle("active", b.dataset.tab === name));
    TABS.forEach(t => $("#tab-" + t).hidden = t !== name);
    if (name === "scenarios") pollScenarios();
    if (location.hash !== "#" + name) history.replaceState(null, "", "#" + name);
  }
  document.querySelectorAll("#tabs .tab").forEach(b =>
    b.onclick = () => showTab(b.dataset.tab));
  window.addEventListener("hashchange", () => showTab(location.hash.slice(1)));
  showTab(location.hash.slice(1));

  /* ============================================ init */
  $("#btn-logout").onclick = async () => {
    await api("/api/logout", { method: "POST" }); location.href = "/";
  };
  (async () => {
    const meR = await fetch("/api/me");
    if (!meR.ok) return location.href = "/";
    const me = await meR.json();
    if (me.role !== "admin") return location.href = "/";
    await Promise.all([loadSettings(), loadGalleries()]);
    await loadScales();          // avant les périphériques (noms d'échelles, filtre)
    restoreFilters();            // avant le premier rendu du tableau
    await Promise.all([loadConnectors(), loadDevices(), loadPages(), loadUsers(),
                       loadBackups().catch(e => toast(e.message))]);
    await loadScenarios().catch(e => toast(e.message));
    loadPushSubs();
    setInterval(pollScenarios, 2000);   // seulement si l'onglet est affiché
  })();
})();
