/* Offline support: network first, cached copy when there is no internet. */
const CACHE = 'booth-v5';
const FILES = ['./', 'index.html', 'styles.css', 'app.js', 'brand.js', 'beat.js', 'beat-ui.js', 'dsp.js', 'capture-worklet.js', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'apple-touch-icon.png', 'icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
        return res;
      })
      .catch(() => caches.match(e.request))
  );
});
