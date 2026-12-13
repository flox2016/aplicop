// APLI COP — service worker mínimo: hace la app instalable y la abre aunque no haya señal.
// Siempre prueba primero con internet (así nunca ves una versión vieja estando conectado).
const CACHE = 'aplicop-v1';

self.addEventListener('install', function (e) {
  self.skipWaiting();
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys()
      .then(function (keys) { return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); })); })
      .then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('push', function (event) {
  let data = {};
  try { data = event.data ? event.data.json() : {}; }
  catch (_) { data = { body: event.data ? event.data.text() : 'Tenés una novedad.' }; }
  const title = String(data.title || 'APLI COP');
  const kind = String(data.kind || 'general');
  const category = String(data.category || 'other');
  const options = {
    body: String(data.body || 'Tenés una novedad.'),
    icon: './icon-192.png',
    badge: './icon-192.png',
    tag: String(data.tag || 'aplicop'),
    renotify: true,
    requireInteraction: kind === 'call' || kind === 'video_call',
    silent: false,
    data: { url: String(data.url || './'), kind, category },
    vibrate: kind === 'call' || kind === 'video_call' ? [200, 100, 200, 100, 300] : [120, 60, 120]
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  const raw = event.notification.data && event.notification.data.url || './';
  let target = self.location.origin + '/';
  try {
    const parsed = new URL(raw, self.location.origin);
    if (parsed.origin === self.location.origin) target = parsed.href;
  } catch (_) {}
  event.waitUntil(clients.matchAll({ type:'window', includeUncontrolled:true }).then(function (list) {
    for (const client of list) {
      if ('focus' in client) {
        if ('navigate' in client && client.url !== target) client.navigate(target);
        return client.focus();
      }
    }
    return clients.openWindow(target);
  }));
});

self.addEventListener('fetch', function (e) {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;   // Supabase, fuentes, etc.: sin tocar
  e.respondWith(
    fetch(req)
      .then(function (res) {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(function (c) { c.put(req, copy); });
        }
        return res;
      })
      .catch(function () {
        return caches.match(req).then(function (hit) {
          return hit || (req.mode === 'navigate' ? caches.match('./') : undefined);
        });
      })
  );
});
