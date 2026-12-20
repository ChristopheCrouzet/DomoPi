/* DomoPi — onglet « Zigbee » de l'administration.

   Un réseau Zigbee par connecteur zigbee2mqtt (sélecteur en haut de l'onglet
   s'il y en a plusieurs). L'onglet relit l'état toutes les TICK_S secondes
   tant qu'il est affiché :
   - passerelle, appairage, fil d'événements (réponses asynchrones de
     Zigbee2MQTT) ;
   - appareils : renommage sur place (enregistré en quittant le champ, et
     propagé côté serveur aux périphériques DomoPi), retrait, qualité du
     lien, pile, dernier contact. Les nouveaux appareils sont importés par le
     serveur pendant cette lecture (`imported`). Le chevron d'une ligne la
     déplie sur ses périphériques DomoPi, présentés et éditables comme dans
     l'onglet « Périphériques » (lignes fournies par admin.js) ;
   - carte du maillage : relevé à la demande (long, chargeant pour le réseau
     radio : jamais en boucle), relevés conservés en base, comparaison de
     deux relevés. Dessin SVG calculé ici (disposition « à ressorts »), le Pi
     ne fait que relayer le relevé.

   admin.js fournit ses outils par DomoZigbee.configure({api, toast, esc,
   onImported, childDevices, deviceTableHtml, wireDeviceRows}) puis la liste
   des connecteurs par setConnectors(), et signale par devicesChanged() que
   sa liste de périphériques a été relue. */
(function () {
  const $ = s => document.querySelector(s);
  const TICK_S = 2, PERMIT_S = 240;
  const NET_KEY = "domopi_zigbee_net";       // dernier réseau affiché
  const SVGNS = "http://www.w3.org/2000/svg";

  let ctx = null;            // {api, toast, esc, onImported}
  let conns = [];            // connecteurs zigbee2mqtt actifs
  let cid = null;            // réseau affiché
  let st = null;             // dernier état reçu
  let busy = false;          // lecture en cours (pas de chevauchement)
  let devSort = { key: "name", dir: 1 };
  let devSig = "", evSig = "", pendingRender = false;
  const unfolded = new Set();  // ieee des appareils dépliés
  // carte
  let maps = [];             // relevés conservés [{id, ts, nodes, links}]
  const mapCache = {};       // id -> contenu
  let curId = null, cmpId = null, parentsOnly = false;
  let graph = null;          // {nodes, edges} disposé
  let view = null;           // viewBox courante {x, y, w, h}
  let selected = null;       // ieee du nœud sélectionné
  let failSeen = 0;          // échec de relevé masqué par l'utilisateur (started)
  let scanSeen = null;       // map_id du dernier relevé réussi déjà chargé

  const esc = s => ctx.esc(s);
  const zapi = (action, body) => ctx.api(`/api/connectors/${cid}/zigbee/${action}`,
    { method: "POST", body: JSON.stringify(body || {}) });

  /* ------------------------------------------------ outils d'affichage */
  const lqiClass = q => q == null ? "" : q >= 150 ? "good" : q >= 80 ? "mid" : "bad";
  const lqiColor = q => q == null ? "#6b7685"
    : q >= 150 ? "#58c470" : q >= 80 ? "#e0b13f" : "#e05b4f";
  function ago(ts) {
    if (!ts) return "—";
    const s = Math.max(0, Date.now() / 1000 - ts);
    if (s < 60) return "à l'instant";
    if (s < 3600) return `il y a ${Math.floor(s / 60)} min`;
    if (s < 86400) return `il y a ${Math.floor(s / 3600)} h`;
    return `il y a ${Math.floor(s / 86400)} j`;
  }
  const dateTime = ts => new Date(ts * 1000).toLocaleString("fr-FR",
    { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
  /* Alimentation lue dans `power_source` de Zigbee2MQTT ("Mains (single
     phase)", "Battery", "DC Source"...) — indépendante du rôle : une prise
     peut être sur secteur sans relayer. */
  function power(d) {
    if (/^battery/i.test(d.power)) return "pile";
    if (/mains|dc/i.test(d.power)) return "secteur";
    return "";
  }
  const label = n => n.type === "Coordinator" ? "Coordinateur" : n.name;
  const roleText = d => (d.router ? "Routeur" : "Terminal")
    + (power(d) ? ` · ${power(d)}` : "");

  /* ------------------------------------------------ cycle de vie */
  function configure(c) {
    ctx = c;
    $("#zg-pick").onchange = e => select(+e.target.value);
    $("#zg-permit").onclick = () =>
      order("permit", { seconds: st && st.permit_join ? 0 : PERMIT_S });
    $("#zg-search").oninput = () => renderDevices(true);
    document.querySelectorAll("#zg-head th[data-s]").forEach(th => th.onclick = () => {
      devSort = { key: th.dataset.s, dir: devSort.key === th.dataset.s ? -devSort.dir : 1 };
      renderDevices(true);
    });
    wireDevices();
    wireMap();
    setInterval(() => { if (visible()) tick(); }, TICK_S * 1000);
  }
  const visible = () => !$("#tab-zigbee").hidden && !document.hidden && cid != null;

  function setConnectors(list) {
    conns = list.filter(c => c.type === "zigbee2mqtt" && c.enabled);
    $("#tab-btn-zigbee").hidden = !conns.length;
    $("#zg-none").hidden = !!conns.length;
    $("#zg-main").hidden = !conns.length;
    $("#zg-pick-wrap").hidden = conns.length < 2;
    $("#zg-pick").innerHTML = conns.map(c =>
      `<option value="${c.id}">${esc(c.name)}</option>`).join("");
    if (!conns.length) { cid = null; return; }
    const keep = conns.find(c => c.id === cid)
      || conns.find(c => c.id === +localStorage.getItem(NET_KEY)) || conns[0];
    if (keep.id !== cid) select(keep.id);
  }

  /* Affichage de l'onglet (appelé par showTab) — `id` : réseau imposé
     (bouton « Réseau Zigbee » d'un connecteur). */
  function shown(id) {
    if (id && conns.some(c => c.id === id) && id !== cid) select(id);
    else if (cid != null) { tick(); if (!maps.length) loadMaps(); }
  }

  function select(id) {
    cid = id;
    localStorage.setItem(NET_KEY, String(id));
    $("#zg-pick").value = String(id);
    st = null; devSig = evSig = ""; maps = []; curId = cmpId = null;
    unfolded.clear();
    graph = null; selected = null; failSeen = 0; scanSeen = null;
    $("#zg-state").textContent = "Lecture de l'état…";
    $("#zg-devices").innerHTML = ""; $("#zg-events").innerHTML = "";
    $("#zg-node").innerHTML = ""; $("#zg-weak").innerHTML = "";
    if (!$("#tab-zigbee").hidden) { tick(); loadMaps(); }
  }

  async function tick() {
    if (busy || cid == null) return;
    busy = true;
    const at = cid;
    try {
      const r = await ctx.api(`/api/connectors/${at}/zigbee`);
      if (at !== cid) return;
      st = r;
      render();
      if (r.imported) {
        ctx.toast(`${r.imported} nouveau${r.imported > 1 ? "x" : ""} périphérique${
          r.imported > 1 ? "s" : ""} Zigbee importé${r.imported > 1 ? "s" : ""}`);
        ctx.onImported();
      }
    } catch (e) {
      $("#zg-state").innerHTML = `<b style="color:var(--err)">Échec : ${esc(e.message)}</b>`;
    } finally { busy = false; }
  }

  async function order(action, body) {
    try { await zapi(action, body); setTimeout(tick, 500); return true; }
    catch (e) { ctx.toast("Échec : " + e.message, 4600); return false; }
  }

  /* ------------------------------------------------ état + appairage */
  function render() {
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
           connecteur (« Configurer », onglet « Réglages généraux et comptes ») :
           ce sont ceux créés par <span class="mono">sudo domopi-zigbee</span>.</p>`
      : online ? ""
      : `<p class="diag-note">Le service Zigbee2MQTT n'est pas installé, est
           arrêté, ou n'a pas pu ouvrir le dongle. Sur le Pi :
           <span class="mono">sudo domopi-zigbee</span> pour l'installer,
           <span class="mono">journalctl -u zigbee2mqtt -n 30</span> pour lire
           son journal (un dongle au firmware trop ancien y est signalé).</p>`;
    const track = online && !(st.last_seen_enabled && st.availability_enabled);
    $("#zg-track").hidden = !track;
    if (track) $("#zg-track").innerHTML = `<p class="diag-note">Le suivi du
      <b>dernier contact</b> et de la <b>disponibilité</b> des appareils n'est pas
      activé dans Zigbee2MQTT : sans lui, impossible de repérer un appareil muet.
      <button class="btn sm primary" id="zg-track-on">Activer le suivi</button>
      <br><span class="muted">Zigbee2MQTT redémarre si nécessaire (une vingtaine
      de secondes, les appairages sont conservés).</span></p>`;
    const tb = $("#zg-track-on");
    if (tb) tb.onclick = async () => {
      tb.disabled = true;
      if (!await order("tracking")) tb.disabled = false;
    };
    const btn = $("#zg-permit");
    btn.disabled = !online;
    btn.textContent = st.permit_join ? "Refermer l'appairage" : "Autoriser l'appairage";
    $("#zg-permit-info").innerHTML = st.permit_join
      ? `<b style="color:var(--amber)">Appairage ouvert — encore ${st.permit_left_s} s.</b>
         Mettez l'appareil en mode appairage (ampoule : réinitialisation
         d'usine ; sonde ou télécommande : appui long sur son bouton).`
      : online ? `Ouvre le réseau aux nouveaux appareils pendant ${PERMIT_S / 60} minutes.` : "";
    const sig = JSON.stringify(st.events);
    if (sig !== evSig) {
      evSig = sig;
      const box = $("#zg-events");
      box.innerHTML = st.events.map(e =>
        `<div class="zg-ev ${esc(e.level)}">${esc(new Date(e.ts * 1000)
          .toLocaleTimeString())} — ${esc(e.text)}</div>`).join("");
      box.scrollTop = box.scrollHeight;
    }
    renderDevices(false);
    renderScan();
  }

  /* ------------------------------------------------ appareils */
  function sortVal(d, k) {
    switch (k) {
      case "name": return d.name.toLowerCase();
      case "state": return d.online === false ? 0 : d.interview !== "SUCCESSFUL" ? 1 : 2;
      case "role": return roleText(d);
      default: return d[k] ?? -1;
    }
  }
  function renderDevices(force) {
    if (!st) return;
    // Une saisie en cours (renommage, ou champ d'un périphérique déplié) ne
    // doit pas être écrasée par la relecture périodique : on reporte le rendu
    // à la sortie du champ.
    if (editing()) { pendingRender = true; return; }
    const q = $("#zg-search").value.trim().toLowerCase();
    const list = st.devices.filter(d => !q || [d.name, d.model, d.vendor, d.description]
      .join(" ").toLowerCase().includes(q));
    const k = devSort.key, dir = devSort.dir;
    list.sort((a, b) => { const x = sortVal(a, k), y = sortVal(b, k);
      return (x < y ? -1 : x > y ? 1 : 0) * dir; });
    const kids = {};
    list.forEach(d => kids[d.ieee] = ctx.childDevices(cid, d.ieee));
    // Les « il y a n min » vieillissent : la signature inclut la minute.
    // Elle couvre aussi les périphériques des lignes dépliées.
    const sig = JSON.stringify([list, k, dir, Math.floor(Date.now() / 60000),
      [...unfolded], list.map(d => kids[d.ieee].map(x => x.id)),
      list.filter(d => unfolded.has(d.ieee)).map(d => kids[d.ieee])]);
    if (!force && sig === devSig) return;
    devSig = sig; pendingRender = false;
    document.querySelectorAll("#zg-head th[data-s]").forEach(th => {
      const a = th.querySelector(".arrow");
      a.textContent = th.dataset.s === k ? (dir > 0 ? " ▲" : " ▼") : "";
    });
    $("#zg-count").textContent = st.devices.length ? `(${st.devices.length})` : "";
    $("#zg-devices").innerHTML = !st.devices.length
      ? `<tr><td colspan="8" class="muted">Aucun appareil appairé pour l'instant.</td></tr>`
      : !list.length
        ? `<tr><td colspan="8" class="muted">Aucun appareil ne correspond à la recherche.</td></tr>`
        : list.map(d => { const n = kids[d.ieee].length, open = n && unfolded.has(d.ieee);
          return `<tr class="${open ? "zg-open" : ""}">
        <td class="zg-f">${n ? `<button class="zg-fold" data-a="fold" data-i="${esc(d.ieee)}"
            aria-expanded="${open ? "true" : "false"}" title="${open ? "Replier" : "Afficher"
            } ${n > 1 ? `ses ${n} périphériques` : "son périphérique"} DomoPi">${
            open ? "▾" : "▸"}<span>${n}</span></button>` : ""}</td>
        <td class="zg-n"><input type="text" class="zg-name" data-i="${esc(d.ieee)}"
            value="${esc(d.name)}" data-was="${esc(d.name)}" maxlength="60"
            title="Renommer : saisir puis quitter le champ (ou Entrée)">
          <span class="muted zg-model">${esc([d.vendor, d.model].filter(Boolean).join(" ")
            || "modèle inconnu")}${d.description ? " — " + esc(d.description) : ""}</span></td>
        <td class="zg-st">${d.online === false
            ? `<span style="color:var(--err)">hors ligne</span>`
            : d.interview === "SUCCESSFUL"
              ? (d.supported ? `${d.entities} fonction${d.entities > 1 ? "s" : ""}`
                             : `<span style="color:var(--warn)">non reconnu</span>`)
              : d.interview === "FAILED"
                ? `<span style="color:var(--err)">identification échouée</span>`
                : "identification…"}</td>
        <td class="zg-st">${roleText(d)}</td>
        <td class="zg-st">${d.lqi == null ? "—"
            : `<span class="zg-dot ${lqiClass(d.lqi)}"></span>${d.lqi}`}</td>
        <td class="zg-st">${d.battery == null ? "—" : `<span style="${
            d.battery < 20 ? "color:var(--err)" : ""}">${d.battery} %</span>`}</td>
        <td class="zg-st" title="${d.last_seen ? dateTime(d.last_seen) : ""}">${
            st.last_seen_enabled || d.last_seen ? ago(d.last_seen) : "—"}</td>
        <td class="zg-act"><button class="btn sm danger" data-a="rm"
            data-i="${esc(d.ieee)}">Retirer</button></td>
      </tr>` + (open ? `<tr class="zg-sub"><td colspan="8">${
          ctx.deviceTableHtml(kids[d.ieee])}</td></tr>` : ""); }).join("");
    ctx.wireDeviceRows($("#zg-devices"));
  }
  /* Champ en cours d'édition dans le tableau (le focus reste sur une case
     cochée : elle compte aussi, le rendu attend qu'on la quitte). */
  function editing() {
    const a = document.activeElement;
    return !!(a && a.matches("input, select") && a.closest("#zg-devices"));
  }
  // Rendu forcé : les lignes dépliées doivent pointer sur les objets de la
  // liste relue, pas sur ceux de l'ancienne (sinon leurs modifications n'y
  // seraient pas reportées).
  function devicesChanged() { if (st) renderDevices(true); }

  function wireDevices() {
    const tb = $("#zg-devices");
    tb.addEventListener("change", ev => {
      const inp = ev.target.closest(".zg-name");
      if (!inp) return;
      const name = inp.value.trim(), was = inp.dataset.was;
      if (!name || name === was) { inp.value = was; return; }
      if (/[\/+#]/.test(name)) {
        ctx.toast("Nom refusé : « / », « + » et « # » sont interdits par MQTT.", 4600);
        inp.value = was; return;
      }
      inp.dataset.was = name;
      order("rename", { ieee: inp.dataset.i, name }).then(ok => {
        if (ok) ctx.toast("Renommage demandé à Zigbee2MQTT");
        else { inp.value = was; inp.dataset.was = was; }
      });
    });
    tb.addEventListener("keydown", ev => {
      if (!ev.target.classList.contains("zg-name")) return;
      if (ev.key === "Enter") ev.target.blur();
      if (ev.key === "Escape") { ev.target.value = ev.target.dataset.was; ev.target.blur(); }
    });
    tb.addEventListener("focusout", ev => {
      if (pendingRender && ev.target.matches("input, select"))
        setTimeout(() => { if (!editing()) renderDevices(true); }, 0);
    });
    tb.addEventListener("click", ev => {
      const f = ev.target.closest("button[data-a=fold]");
      if (f) {
        const i = f.dataset.i;
        if (unfolded.has(i)) unfolded.delete(i); else unfolded.add(i);
        return renderDevices(true);
      }
      const b = ev.target.closest("button[data-a=rm]");
      if (!b || !st) return;
      const d = st.devices.find(x => x.ieee === b.dataset.i);
      if (d && confirm(`Retirer « ${d.name} » du réseau Zigbee ?\n\n` +
          "L'appareil devra être appairé de nouveau pour revenir. Ses " +
          "périphériques restent dans DomoPi (avec leur historique), sans réponse."))
        order("remove", { ieee: d.ieee, force: false });
    });
  }

  /* ------------------------------------------------ carte : relevés */
  async function loadMaps(pick) {
    const at = cid;
    try { maps = await ctx.api(`/api/connectors/${at}/zigbee/maps`); }
    catch (e) { ctx.toast("Relevés : " + e.message); return; }
    if (at !== cid) return;
    const opt = (m, none) => `<option value="${m ? m.id : ""}">${m
      ? `${dateTime(m.ts)} — ${m.nodes} nœuds` : none}</option>`;
    if (pick != null) curId = pick;
    if (!maps.some(m => m.id === curId)) curId = maps.length ? maps[0].id : null;
    if (!maps.some(m => m.id === cmpId)) cmpId = null;
    $("#zg-map-sel").innerHTML = maps.length ? maps.map(m => opt(m)).join("")
      : opt(null, "aucun relevé");
    $("#zg-map-sel").value = curId ?? "";
    $("#zg-map-cmp").innerHTML = opt(null, "—") + maps.map(m => opt(m)).join("");
    $("#zg-map-cmp").value = cmpId ?? "";
    $("#zg-map-cmp").disabled = maps.length < 2;
    await showMap();
  }

  async function fetchMap(id) {
    if (id == null) return null;
    if (!mapCache[id]) mapCache[id] = await ctx.api(`/api/connectors/${cid}/zigbee/maps/${id}`);
    return mapCache[id];
  }

  async function showMap() {
    let cur, cmp;
    try { [cur, cmp] = await Promise.all([fetchMap(curId), fetchMap(cmpId)]); }
    catch (e) { ctx.toast("Relevé : " + e.message); return; }
    $("#zg-map-empty").hidden = !!cur;
    $("#zg-map-empty").innerHTML = cur ? "" : `Aucun relevé pour l'instant.
      « Actualiser la carte » interroge chaque routeur sur ses voisins : de
      quelques secondes à quelques minutes selon la taille du réseau.`;
    const withCmp = cur && cmp && cmp.id !== cur.id;
    document.querySelector(".zg-cmp-only").hidden = !withCmp;
    graph = cur ? buildGraph(cur, withCmp ? cmp : null) : null;
    if (graph) layoutGraph(graph);
    view = null; selected = null;
    drawMap(); showNode(); weakPoints();
  }

  function renderScan() {
    const sc = st.scan || { state: "idle" };
    const ov = $("#zg-overlay");
    $("#zg-scan").disabled = sc.state === "running" || st.bridge !== "online";
    if (sc.state === "running") {
      ov.hidden = false; ov.classList.remove("failed");
      $("#zg-ov-msg").innerHTML = `Mise à jour en cours…<br><span class="muted">${
        Math.max(0, Math.round(Date.now() / 1000 - sc.started))} s — chaque routeur
        est interrogé sur ses voisins</span>`;
    } else if (sc.state === "failed" && sc.started !== failSeen) {
      ov.hidden = false; ov.classList.add("failed");
      $("#zg-ov-msg").innerHTML = `Mise à jour échouée<br><span class="muted">${
        esc(sc.error || "raison inconnue")}</span>`;
    } else {
      ov.hidden = true;
    }
    $("#zg-map-empty").style.visibility = ov.hidden ? "" : "hidden";
    if (sc.state === "ok" && sc.map_id && sc.map_id !== scanSeen) {
      scanSeen = sc.map_id;
      if (!maps.some(m => m.id === sc.map_id)) {
        // nouveau relevé : affiché, comparé d'office au précédent affiché
        const prev = curId;
        loadMaps(sc.map_id).then(() => {
          if (prev != null && prev !== sc.map_id && cmpId == null) {
            cmpId = prev; $("#zg-map-cmp").value = prev; showMap();
          }
        });
      }
    }
  }

  /* ------------------------------------------------ carte : graphe */
  /* Nœuds et liens fusionnés d'un relevé : un lien par paire d'appareils,
     avec la qualité vue de chaque côté. `cmp` (relevé plus ancien ou plus
     récent) marque les liens et nœuds apparus ou disparus. */
  function buildGraph(cur, cmp) {
    const names = {};
    (st ? st.devices : []).forEach(d => names[d.ieee] = d.name);   // noms actuels
    const nodes = {}, edges = {};
    const addNode = (n, gone) => nodes[n.ieee] = nodes[n.ieee] || {
      ieee: n.ieee, name: names[n.ieee] || n.name, type: n.type, model: n.model,
      vendor: n.vendor, last_seen: n.last_seen, failed: n.failed || [], gone,
      x: 0, y: 0, vx: 0, vy: 0 };
    const pairEdges = (m) => {
      const out = {};
      m.links.forEach(l => {
        const key = l.s < l.t ? l.s + "|" + l.t : l.t + "|" + l.s;
        const e = out[key] = out[key] || { key, a: l.s < l.t ? l.s : l.t,
          b: l.s < l.t ? l.t : l.s, q: {}, parent: null };
        e.q[l.t] = l.lqi;                    // qualité de s vue par t
        if (l.rel === 0) e.parent = { child: l.t, par: l.s };
        else if (l.rel === 1) e.parent = { child: l.s, par: l.t };
      });
      Object.values(out).forEach(e => {
        const qs = Object.values(e.q).filter(v => v != null);
        e.lqi = qs.length ? Math.round(qs.reduce((x, y) => x + y, 0) / qs.length) : null;
      });
      // Voisins vus avec une qualité nulle et sans relation : bruit de table.
      Object.keys(out).forEach(k => { if (!out[k].parent && !out[k].lqi) delete out[k]; });
      return out;
    };
    cur.nodes.forEach(n => addNode(n, false));
    Object.assign(edges, pairEdges(cur));
    if (cmp) {
      const old = pairEdges(cmp), oldNodes = new Set(cmp.nodes.map(n => n.ieee));
      Object.values(nodes).forEach(n => n.isNew = !oldNodes.has(n.ieee));
      Object.values(edges).forEach(e => e.isNew = !old[e.key]);
      cmp.nodes.forEach(n => { if (!nodes[n.ieee]) addNode(n, true); });
      Object.values(old).forEach(e => {
        if (!edges[e.key] && nodes[e.a] && nodes[e.b]) edges[e.key] = { ...e, gone: true };
      });
    }
    // Liens dont une extrémité n'est pas un nœud connu (appareil retiré
    // entre-temps, voisin étranger au réseau) : nœud minimal.
    Object.values(edges).forEach(e => [e.a, e.b].forEach(ie => {
      if (!nodes[ie]) addNode({ ieee: ie, name: names[ie] || ie, type: "" }, !!e.gone);
    }));
    return { nodes: Object.values(nodes), edges: Object.values(edges) };
  }

  /* Disposition « à ressorts » déterministe (même relevé = même dessin) :
     coordinateur fixé au centre, départ en anneaux par profondeur, puis
     répulsion entre nœuds, ressorts sur les liens, légère gravité. */
  function hash(s) { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return (h >>> 0) / 4294967296; }
  function layoutGraph(g) {
    const N = g.nodes, idx = {};
    N.forEach((n, i) => idx[n.ieee] = i);
    const coord = N.find(n => n.type === "Coordinator");
    // profondeur depuis le coordinateur (parcours en largeur sur tous les liens)
    const adj = N.map(() => []);
    g.edges.forEach(e => { adj[idx[e.a]].push(idx[e.b]); adj[idx[e.b]].push(idx[e.a]); });
    const depth = N.map(() => -1);
    if (coord) {
      const q = [idx[coord.ieee]]; depth[q[0]] = 0;
      while (q.length) { const i = q.shift(); adj[i].forEach(j => {
        if (depth[j] < 0) { depth[j] = depth[i] + 1; q.push(j); } }); }
    }
    const maxD = Math.max(1, ...depth);
    N.forEach((n, i) => {
      const d = depth[i] < 0 ? maxD + 1 : depth[i];
      const a = hash(n.ieee) * Math.PI * 2;
      n.x = d * 150 * Math.cos(a); n.y = d * 150 * Math.sin(a);
      n.fixed = n === coord;
      if (n.fixed) n.x = n.y = 0;
    });
    const springs = g.edges.map(e => {
      const A = N[idx[e.a]], B = N[idx[e.b]];
      const leaf = A.type === "EndDevice" || B.type === "EndDevice";
      return { i: idx[e.a], j: idx[e.b], len: leaf ? 90 : 170, k: e.parent ? 0.06 : 0.015 };
    });
    let temp = 40;
    for (let it = 0; it < 350; it++) {
      N.forEach(n => { n.vx = 0; n.vy = 0; });
      for (let i = 0; i < N.length; i++) for (let j = i + 1; j < N.length; j++) {
        let dx = N[i].x - N[j].x, dy = N[i].y - N[j].y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) { dx = hash(N[i].ieee + it) - .5; dy = hash(N[j].ieee + it) - .5; d2 = 1; }
        const f = 22000 / d2, d = Math.sqrt(d2);
        N[i].vx += dx / d * f; N[i].vy += dy / d * f;
        N[j].vx -= dx / d * f; N[j].vy -= dy / d * f;
      }
      springs.forEach(s => {
        const A = N[s.i], B = N[s.j];
        const dx = B.x - A.x, dy = B.y - A.y, d = Math.sqrt(dx * dx + dy * dy) || 1;
        const f = (d - s.len) * s.k;
        A.vx += dx / d * f * 10; A.vy += dy / d * f * 10;
        B.vx -= dx / d * f * 10; B.vy -= dy / d * f * 10;
      });
      N.forEach(n => {
        if (n.fixed) return;
        n.vx -= n.x * 0.006; n.vy -= n.y * 0.006;    // gravité
        const v = Math.sqrt(n.vx * n.vx + n.vy * n.vy) || 1;
        const step = Math.min(v, temp);
        n.x += n.vx / v * step; n.y += n.vy / v * step;
      });
      temp = Math.max(1, temp * 0.985);
    }
  }

  function fitView() {
    if (!graph || !graph.nodes.length) return { x: -200, y: -150, w: 400, h: 300 };
    const xs = graph.nodes.map(n => n.x), ys = graph.nodes.map(n => n.y);
    const x0 = Math.min(...xs) - 60, x1 = Math.max(...xs) + 60;
    const y0 = Math.min(...ys) - 40, y1 = Math.max(...ys) + 50;
    const box = $("#zg-map").getBoundingClientRect();
    const ratio = (box.width || 800) / (box.height || 500);
    let w = x1 - x0, h = y1 - y0;
    if (w / h < ratio) w = h * ratio; else h = w / ratio;
    return { x: (x0 + x1) / 2 - w / 2, y: (y0 + y1) / 2 - h / 2, w, h };
  }

  /* ------------------------------------------------ carte : dessin */
  function drawMap() {
    const svg = $("#zg-map");
    svg.innerHTML = "";
    if (!graph) return;
    if (!view) view = fitView();
    svg.setAttribute("viewBox", `${view.x} ${view.y} ${view.w} ${view.h}`);
    const at = {};
    graph.nodes.forEach(n => at[n.ieee] = n);
    const near = new Set();
    if (selected) graph.edges.forEach(e => {
      if (e.a === selected) near.add(e.b); if (e.b === selected) near.add(e.a); });
    const el = (tag, attrs, parent) => {
      const x = document.createElementNS(SVGNS, tag);
      for (const k in attrs) x.setAttribute(k, attrs[k]);
      (parent || svg).appendChild(x); return x;
    };
    const gE = el("g", {}), gN = el("g", {});
    graph.edges.forEach(e => {
      if (parentsOnly && !e.parent) return;
      const A = at[e.a], B = at[e.b];
      const lit = !selected || e.a === selected || e.b === selected;
      const line = el("line", { x1: A.x, y1: A.y, x2: B.x, y2: B.y,
        stroke: e.gone ? "#6b7685" : lqiColor(e.lqi),
        "stroke-width": e.parent ? 2.4 : 1.1,
        "stroke-opacity": lit ? (e.parent ? .95 : .6) : .08,
        "stroke-dasharray": e.gone ? "3 5" : e.isNew ? "9 4" : "" }, gE);
      line.dataset.key = e.key;
      if (lit && selected && e.lqi != null) {
        el("text", { x: (A.x + B.x) / 2, y: (A.y + B.y) / 2 - 3, class: "zg-lq",
          "text-anchor": "middle" }, gE).textContent = e.lqi;
      }
    });
    graph.nodes.forEach(n => {
      const lit = !selected || n.ieee === selected || near.has(n.ieee);
      const g = el("g", { class: "zg-nd" + (n.ieee === selected ? " sel" : ""),
        transform: `translate(${n.x} ${n.y})`, opacity: n.gone ? .45 : lit ? 1 : .25 }, gN);
      g.dataset.i = n.ieee;
      const dev = st && st.devices.find(d => d.ieee === n.ieee);
      const off = dev && dev.online === false;
      if (n.type === "Coordinator") {
        el("rect", { x: -11, y: -11, width: 22, height: 22, rx: 4, fill: "#e8a13c",
          stroke: "#fff", "stroke-width": 1.5 }, g);
      } else if (n.type === "Router") {
        el("circle", { r: 9, fill: off ? "#3a2222" : "#b06a2c",
          stroke: n.failed.length ? "#e05b4f" : "#e8c9a6",
          "stroke-width": n.failed.length ? 2.5 : 1.2,
          "stroke-dasharray": n.failed.length ? "3 2" : "" }, g);
      } else {
        el("circle", { r: 6, fill: "#12161c", stroke: off ? "#e05b4f" : "#8fb4d8",
          "stroke-width": 2 }, g);
      }
      if (n.isNew) el("circle", { r: 15, fill: "none", stroke: "#58c470",
        "stroke-width": 1.5, "stroke-dasharray": "4 3" }, g);
      el("text", { y: n.type === "Coordinator" ? 25 : 21, "text-anchor": "middle",
        class: "zg-lbl" }, g).textContent = label(n);
    });
  }

  function showNode() {
    const box = $("#zg-node");
    if (!graph || !selected) {
      box.innerHTML = graph ? `<span class="muted">Cliquez sur un appareil pour
        voir ses liens ; glissez un appareil pour le déplacer, le fond pour
        faire défiler, la molette pour zoomer.</span>` : "";
      return;
    }
    const n = graph.nodes.find(x => x.ieee === selected);
    if (!n) { box.innerHTML = ""; return; }
    const at = {}; graph.nodes.forEach(x => at[x.ieee] = x);
    const mine = graph.edges.filter(e => e.a === n.ieee || e.b === n.ieee)
      .map(e => ({ e, o: at[e.a === n.ieee ? e.b : e.a] }))
      .sort((x, y) => (y.e.lqi ?? -1) - (x.e.lqi ?? -1));
    const par = mine.find(x => x.e.parent && x.e.parent.child === n.ieee);
    const kids = mine.filter(x => x.e.parent && x.e.parent.par === n.ieee);
    const type = { Coordinator: "Coordinateur", Router: "Routeur", EndDevice: "Terminal" }[n.type] || "Inconnu";
    box.innerHTML = `<b>${esc(label(n))}</b>
      <span class="muted">— ${type}${n.model ? " · " + esc([n.vendor, n.model]
        .filter(Boolean).join(" ")) : ""}${n.gone ? " · absent du relevé affiché" : ""}</span>
      ${n.failed.length ? `<div style="color:var(--err)">N'a pas répondu lors du
        relevé (${esc(n.failed.join(", "))}) : ses voisins ne sont connus que par
        les autres routeurs.</div>` : ""}
      ${par ? `<div>Parent : <b>${esc(label(par.o))}</b> (Link Quality ${par.e.lqi ?? "?"})</div>` : ""}
      ${kids.length ? `<div>Enfants (${kids.length}) : ${kids.map(x => esc(label(x.o))).join(", ")}</div>` : ""}
      <table class="zg-nb"><tbody>${mine.map(x => `<tr>
        <td>${esc(label(x.o))}</td>
        <td><span class="zg-dot ${lqiClass(x.e.lqi)}"></span>${x.e.lqi ?? "?"}
          <span class="muted">${Object.keys(x.e.q).length > 1
            ? `(${x.e.q[n.ieee] ?? "?"} reçu ici / ${x.e.q[x.o.ieee] ?? "?"} reçu là-bas)` : ""}</span></td>
        <td class="muted">${[x.e.parent ? (x.e.parent.child === n.ieee ? "parent" : "enfant")
          : "voisin", x.e.gone ? "disparu" : x.e.isNew ? "nouveau" : ""]
          .filter(Boolean).join(" · ")}</td>
      </tr>`).join("")}</tbody></table>`;
  }

  /* Points faibles du relevé affiché : liens parent médiocres, routeurs
     muets, appareils connus mais absents de la carte. */
  function weakPoints() {
    const box = $("#zg-weak");
    if (!graph) { box.innerHTML = ""; return; }
    const at = {}; graph.nodes.forEach(n => at[n.ieee] = n);
    const items = [];
    graph.edges.forEach(e => {
      if (e.gone || !e.parent || e.lqi == null || e.lqi >= 80) return;
      items.push(`<b>${esc(label(at[e.parent.child]))}</b> : Link Quality faible (${e.lqi}) vers
        son parent ${esc(at[e.parent.par].type === "Coordinator" ? "le coordinateur" : label(at[e.parent.par]))}`);
    });
    graph.nodes.forEach(n => { if (!n.gone && n.failed.length)
      items.push(`<b>${esc(n.name)}</b> : routeur qui n'a pas répondu au relevé`); });
    const linked = new Set();
    graph.edges.forEach(e => { if (!e.gone) { linked.add(e.a); linked.add(e.b); } });
    graph.nodes.forEach(n => { if (!n.gone && n.type !== "Coordinator" && !linked.has(n.ieee))
      items.push(`<b>${esc(label(n))}</b> : aucun lien relevé (ni parent ni voisin)`); });
    const inMap = new Set(graph.nodes.filter(n => !n.gone).map(n => n.ieee));
    (st ? st.devices : []).forEach(d => { if (!inMap.has(d.ieee))
      items.push(`<b>${esc(d.name)}</b> : absent du relevé (${d.router
        ? "routeur injoignable ?" : "parent non interrogé, ou appareil endormi depuis longtemps"})`); });
    box.innerHTML = items.length ? `<h3>Points faibles</h3><ul>${items.map(i =>
      `<li>${i}</li>`).join("")}</ul>` : "";
  }

  /* ------------------------------------------------ carte : interactions */
  function wireMap() {
    $("#zg-scan").onclick = () => { failSeen = 0; order("networkmap"); };
    $("#zg-retry").onclick = () => { failSeen = 0; order("networkmap"); };
    $("#zg-map-sel").onchange = e => {
      curId = e.target.value ? +e.target.value : null;
      if (st && st.scan && st.scan.state === "failed") failSeen = st.scan.started;
      renderScanSafe(); showMap();
    };
    $("#zg-map-cmp").onchange = e => { cmpId = e.target.value ? +e.target.value : null; showMap(); };
    $("#zg-parents").onchange = e => { parentsOnly = e.target.checked; drawMap(); };
    $("#zg-fit").onclick = () => { view = null; drawMap(); };
    $("#zg-zin").onclick = () => zoom(0.8);
    $("#zg-zout").onclick = () => zoom(1.25);

    const svg = $("#zg-map");
    const toMap = ev => {
      const r = svg.getBoundingClientRect();
      return { x: view.x + (ev.clientX - r.left) / r.width * view.w,
               y: view.y + (ev.clientY - r.top) / r.height * view.h };
    };
    let drag = null;
    svg.addEventListener("pointerdown", ev => {
      if (!graph) return;
      const g = ev.target.closest(".zg-nd");
      const p = toMap(ev);
      drag = g ? { node: graph.nodes.find(n => n.ieee === g.dataset.i), p, moved: false }
               : { pan: true, cx: ev.clientX, cy: ev.clientY, v: { ...view }, moved: false };
      svg.setPointerCapture(ev.pointerId);
    });
    svg.addEventListener("pointermove", ev => {
      if (!drag) return;
      if (drag.pan) {
        const r = svg.getBoundingClientRect();
        const dx = ev.clientX - drag.cx, dy = ev.clientY - drag.cy;
        if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
        if (!drag.moved) return;
        view = { ...drag.v, x: drag.v.x - dx / r.width * view.w,
                 y: drag.v.y - dy / r.height * view.h };
        svg.setAttribute("viewBox", `${view.x} ${view.y} ${view.w} ${view.h}`);
      } else if (drag.node) {
        const p = toMap(ev);
        if (!drag.moved && Math.hypot(p.x - drag.p.x, p.y - drag.p.y) < view.w / 150) return;
        drag.moved = true;
        drag.node.x = p.x; drag.node.y = p.y;
        drawMap();
      }
    });
    const end = () => {
      if (drag && !drag.moved) {
        selected = drag.node ? (selected === drag.node.ieee ? null : drag.node.ieee) : null;
        drawMap(); showNode();
      }
      drag = null;
    };
    svg.addEventListener("pointerup", end);
    svg.addEventListener("pointercancel", () => { drag = null; });
    svg.addEventListener("wheel", ev => {
      if (!graph) return;
      ev.preventDefault();
      zoom(ev.deltaY > 0 ? 1.15 : 1 / 1.15, toMap(ev));
    }, { passive: false });
  }
  function zoom(f, c) {
    if (!graph || !view) return;
    c = c || { x: view.x + view.w / 2, y: view.y + view.h / 2 };
    view = { x: c.x - (c.x - view.x) * f, y: c.y - (c.y - view.y) * f,
             w: view.w * f, h: view.h * f };
    $("#zg-map").setAttribute("viewBox", `${view.x} ${view.y} ${view.w} ${view.h}`);
  }
  const renderScanSafe = () => { if (st) renderScan(); };

  window.DomoZigbee = { configure, setConnectors, shown, devicesChanged };
})();
