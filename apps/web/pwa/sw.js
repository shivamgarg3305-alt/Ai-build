// F7 EVIE service worker. Built into dist/sw.js by the `evie-service-worker` Vite plugin (vite.config.ts), which
// replaces the BUILD placeholder with a hash of the build, so every new build is a new worker and a new cache.
//
// What it does, and deliberately does NOT do (docs/CROSS_DEVICE.md):
//   /api/*        NEVER intercepted, never cached. Conversations, memories, life records and every session response
//                 go straight to the network (the API also sends Cache-Control: no-store). Nothing private is stored.
//   navigations   network first. Only when the network fails is the static offline page shown. index.html itself is
//                 not cached, so a signed-out or revoked device never gets the app from a cache.
//   /assets/*     cache first: content-hashed, immutable JavaScript and CSS of the public app (no owner data).
//   precache      the offline page, its stylesheet and the icons only.
//   updates       a new worker WAITS. The page offers "Reload to update"; only then does it post SKIP_WAITING.
//                 Old evie-* caches are deleted when the new worker activates.
//   notifications (R6) the PAGE shows browser notifications through this worker while EVIE is open; tapping one focuses
//                 EVIE (or opens its notification settings). There is NO push listener: nothing arrives when EVIE is
//                 closed (that needs a push service, which is not set up).
const BUILD = '__EVIE_BUILD__';
const CACHE = `evie-${BUILD}`;
const OFFLINE = '/offline.html';
const PRECACHE = [OFFLINE, '/offline.css', '/icon.svg', '/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(PRECACHE)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith('evie-') && key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

/** Whether a response may be stored: a complete, successful, same-origin response that does not forbid storing. */
function storable(response) {
  return response.ok && response.type === 'basic' && !/no-store/i.test(response.headers.get('cache-control') || '');
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return; // private: never touched

  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(() => caches.open(CACHE).then((cache) => cache.match(OFFLINE)).then((page) => page || Response.error())));
    return;
  }
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.open(CACHE).then((cache) =>
        cache.match(request).then(
          (hit) =>
            hit ||
            fetch(request).then((response) => {
              if (storable(response)) cache.put(request, response.clone());
              return response;
            }),
        ),
      ),
    );
    return;
  }
  if (PRECACHE.includes(url.pathname)) {
    event.respondWith(fetch(request).catch(() => caches.open(CACHE).then((cache) => cache.match(url.pathname)).then((hit) => hit || Response.error())));
  }
});

// R6: a notification the page showed (only while EVIE is open). Tapping it brings EVIE forward; nothing else.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      const open = windows.find((w) => new URL(w.url).origin === self.location.origin);
      return open ? open.focus() : self.clients.openWindow('/settings');
    }),
  );
});
