/*
 * Curioniz STEM Dashboard service worker.
 *
 * Minimal and safe:
 *  - Pages, navigation requests, /api/*, the manifest, and this worker are
 *    always fetched from the network (never cached, so the workshop lock and
 *    fresh project data cannot go stale).
 *  - The Car Control page (/control) is the one offline-safe exception: it
 *    talks directly to BLE hardware and has no lock-sensitive data, so it is
 *    cached for network-first offline use alongside its static assets.
 *  - Only static CSS/JS/icons/logo (and the Car Control shell) are cached,
 *    using network-first with a cache fallback for offline loading.
 */

const CACHE_NAME = 'curioniz-static-v2';
const CORE_ASSETS = [
  '/logo-curioniz.jpeg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/css/styles.css',
  '/css/ble-control.css',
  '/js/pwa.js',
  '/js/ble-control.js',
  '/control'
];
const STATIC_PREFIXES = ['/css/', '/js/', '/icons/'];
const STATIC_FILES = new Set(['/logo-curioniz.jpeg']);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(CORE_ASSETS))
      .catch(() => undefined)
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('curioniz-') && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

function isControlPage(url) {
  return (
    url.pathname === '/control' ||
    url.pathname === '/control/' ||
    url.pathname === '/control/index.html'
  );
}

function isBypassed(request, url) {
  const pathname = url.pathname;
  return (
    request.mode === 'navigate' ||
    pathname === '/' ||
    pathname === '/upload' ||
    pathname === '/project' ||
    pathname.endsWith('.html') ||
    pathname.startsWith('/api/') ||
    pathname === '/manifest.json' ||
    pathname === '/sw.js'
  );
}

function isStaticAsset(pathname) {
  return STATIC_FILES.has(pathname) || STATIC_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Car Control is the only page allowed to fall back to cache offline.
  if (request.mode === 'navigate' && isControlPage(url)) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches
              .open(CACHE_NAME)
              .then((cache) => cache.put('/control', copy))
              .catch(() => undefined);
          }
          return response;
        })
        .catch(async () => {
          const cache = await caches.open(CACHE_NAME);
          return (
            (await cache.match('/control')) ||
            (await cache.match('/control/')) ||
            Response.error()
          );
        })
    );
    return;
  }

  if (isBypassed(request, url)) return;
  if (!isStaticAsset(url.pathname)) return;

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches
            .open(CACHE_NAME)
            .then((cache) => cache.put(request, copy))
            .catch(() => undefined);
        }
        return response;
      })
      .catch(() => caches.match(request).then((cached) => cached || Response.error()))
  );
});
