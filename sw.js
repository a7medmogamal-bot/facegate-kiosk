/* FaceGate — offline shell for the kiosk.
   The app itself works offline; the models are cached on first run, and the
   data lives in the page's own storage, so a dropped connection does not
   stop attendance.

   Only registered on https, so local development never runs a stale copy. */

const CACHE = 'facegate-kiosk-v21';

/* What the door needs when the wifi does not work: the pages, the code that
   runs them, the face engine, its two models and the runtime. Each file is
   cached on its own, so one missing file cannot stop the whole shell from
   installing (addAll fails as a unit, and that is how an offline app quietly
   stops being offline). */
const SHELL = [
  './.',
  './index.html',
  './assets/js/env.js',
  './login.html',
  './assets/css/fonts.css',
  './assets/css/login.css',
  './assets/css/picker.css',
  './assets/fonts/alex-arabic.woff2',
  './assets/fonts/alex-latin.woff2',
  './assets/js/config.js',
  './assets/js/auth.js',
  './assets/js/store.js',
  './assets/js/store-sync.js',
  './assets/js/photos.js',
  './assets/js/picker.js',
  './assets/js/login-card.js',
  './assets/js/login.js',
  './assets/vendor/firebase/firebase-app-compat.js',
  './assets/vendor/firebase/firebase-auth-compat.js',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png',
  './assets/icons/maskable-512.png',
  './assets/icons/apple-touch-icon.png',
  './manifest.webmanifest',
  './measure.html',
  './assets/css/kiosk.css',
  './assets/js/face-engine.js',
  './assets/js/kiosk.js',
  './assets/vendor/ort/ort.min.js',
  './assets/vendor/ort/ort-wasm-simd-threaded.mjs',
  './assets/vendor/ort/ort-wasm-simd-threaded.wasm',
  './assets/models/det_500m.onnx',
  './assets/models/w600k_mbf_q8.onnx',
  './assets/js/firebase-config.js'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => Promise.all(SHELL.map((u) =>
        c.add(u).catch(() => null)          // one missing file must not break the rest
      )))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;      // Imgbb and Google are never cached

  // Pages: network first, so a deploy is picked up, cache as the fallback.
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        return res;
      }).catch(() => caches.match(req).then((r) => r || caches.match('./index.html')))
    );
    return;
  }

  // Everything else: cache first, quietly refreshed in the background.
  e.respondWith(
    caches.match(req).then((hit) => {
      const net = fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        return res;
      }).catch(() => hit);
      return hit || net;
    })
  );
});
