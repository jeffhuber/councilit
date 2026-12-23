const CACHE_NAME = 'councilit-static-v1';
const CACHE_PREFIX = 'councilit-static-';
const STATIC_ASSETS = ['/manifest.json', '/icons/icon.svg', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon-maskable-512.png', '/icons/apple-touch-icon.png'];
const STATIC_SET = new Set(STATIC_ASSETS);
const BYPASS_RE = /^\/(?:api|auth|s|oauth)(?:\/|$)|^\/mcp/;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(STATIC_ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin || BYPASS_RE.test(url.pathname) || !STATIC_SET.has(url.pathname)) return;
  e.respondWith(
    caches.open(CACHE_NAME).then((cache) =>
      cache.match(e.request).then((hit) => {
        const net = fetch(e.request).then((res) => { if (res.ok && res.type === 'basic') void cache.put(e.request, res.clone()); return res; });
        return hit ? (net.catch(() => {}), hit) : net;
      }),
    ),
  );
});

const safePath = (u) => (typeof u === 'string' && u.startsWith('/') && !u.startsWith('//') ? u : '/');

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { try { d = { body: e.data ? e.data.text() : '' }; } catch { d = {}; } }
  const title = typeof d.title === 'string' && d.title ? d.title : 'Council It';
  const body = typeof d.body === 'string' && d.body ? d.body : 'A council needs your attention.';
  e.waitUntil(self.registration.showNotification(title, { body, icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', data: { url: safePath(d.url) } }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const targetUrl = new URL(safePath(e.notification.data && e.notification.data.url), self.location.origin).href;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) { if (client.url === targetUrl && 'focus' in client) return client.focus(); }
      return self.clients.openWindow ? self.clients.openWindow(targetUrl) : undefined;
    }),
  );
});
