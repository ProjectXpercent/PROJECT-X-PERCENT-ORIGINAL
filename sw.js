const CACHE_NAME = 'pxp-v65';
const ASSETS = [
  '/',
  '/index.html',
  '/privacy-policy.html',
  '/admin.html',
  '/manifest.json',
  '/tailwind.css',
  '/icon-192.png',
  '/icon-512.png',
  '/welcome-splash.jpg',
  '/pxp-logo-96.png',
  '/perfume-bg.jpg',
  '/piano-tiles.jpeg',
  '/flappy-bird.jpeg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  // Pages: try the network first so a rebuilt APK gets the newest HTML at once.
  let isPage = req.mode === 'navigate';
  try {
    const path = new URL(req.url).pathname;
    if (path === '/' || /\.html$/i.test(path)) isPage = true;
  } catch (e) {}
  if (isPage) {
    event.respondWith(
      fetch(req).then((res) => {
        if (res && res.status === 200) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return res;
      }).catch(() => caches.match(req).then((cached) => cached || caches.match('/index.html')))
    );
    return;
  }
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res && res.status === 200 && res.type === 'basic') {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return res;
      }).catch(() => caches.match('/index.html'));
    })
  );
});
