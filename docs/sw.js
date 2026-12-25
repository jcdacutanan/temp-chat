// Network first, so updates arrive at once; the cache only lets the app shell open offline.
const C = "temp-chat-3";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(clients.claim()));
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET" || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok) { const copy = r.clone(); e.waitUntil(caches.open(C).then(c => c.put(e.request, copy))); }
    return r;
  }).catch(async () => (await caches.match(e.request)) || Response.error()));
});

// ---------- notifications ----------
// Asks open pages whether this room is on screen right now.
const watching = async code => (await Promise.all((await clients.matchAll({ type: "window", includeUncontrolled: true })).filter(c => c.visibilityState === "visible").map(c => new Promise(r => {
  const ch = new MessageChannel(); ch.port1.onmessage = e => r(e.data === true); setTimeout(r, 400, false); c.postMessage({ watching: code }, [ch.port2]);
})))).some(Boolean);
self.addEventListener("push", e => e.waitUntil((async () => {
  let n = {}; try { n = e.data.json(); } catch {}
  const on = await watching(n.code), apple = !/Chrome|Firefox/.test(navigator.userAgent);
  if (on && !apple) return;
  await registration.showNotification(n.title || "Temp Chat", { body: n.body || "New message", tag: n.code, renotify: !!n.code, icon: "icon-192.png", data: { code: n.code } });
  // Safari withdraws permission if a push shows nothing, so there it is shown and cleared at once.
  if (on) for (const x of await registration.getNotifications({ tag: n.code })) x.close();
})()));
self.addEventListener("notificationclick", e => { e.notification.close(); const code = e.notification.data?.code || ""; e.waitUntil((async () => {
  const [c] = await clients.matchAll({ type: "window", includeUncontrolled: true });
  if (c) { c.postMessage({ open: code }); return c.focus(); }
  return clients.openWindow("./" + (code ? "#" + code : ""));
})()); });
