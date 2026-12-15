/* DomoPi — service worker (servi en /sw.js : portée = toute l'appli).
   Rôle unique : recevoir les notifications Web Push et les afficher, même
   appli fermée. Aucune mise en cache (pas de fonctionnement hors ligne).
   Règle Safari : chaque push DOIT afficher une notification, sinon iOS finit
   par retirer l'abonnement. */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));

self.addEventListener("push", e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; }
  catch { d = { body: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(d.title || "DomoPi", {
    body: d.body || "",
    tag: d.tag || undefined,           // une alerte répétée remplace la précédente…
    renotify: !!d.tag,                 // … mais sonne à nouveau
    icon: "/static/app-icon-192.png",
    data: { url: d.url || "/" },
  }));
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || "/";
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true })
    .then(cs => {
      for (const c of cs) if ("focus" in c) return c.focus();
      return self.clients.openWindow(url);
    }));
});

/* Abonnement renouvelé par le navigateur (rare) : on le ré-enregistre, la
   session de l'appli (cookie) accompagnant les requêtes du service worker. */
self.addEventListener("pushsubscriptionchange", e => {
  e.waitUntil((async () => {
    const r = await fetch("/api/push/key");
    if (!r.ok) return;
    const { public_key } = await r.json();
    const raw = atob(public_key.replace(/-/g, "+").replace(/_/g, "/"));
    const key = Uint8Array.from(raw, c => c.charCodeAt(0));
    const sub = await self.registration.pushManager.subscribe(
      { userVisibleOnly: true, applicationServerKey: key });
    await fetch("/api/push/subscribe", { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subscription: sub.toJSON(), label: "Appareil (renouvelé)" }) });
  })());
});
