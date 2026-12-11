const CACHE = 'four-shots-shell-v21';
const ML_CACHE = 'four-shots-ml-v1';
const SHELL = ['/', '/index.html', '/camera.html', '/styles.css', '/js/app.js', '/js/kodak-printer.js', '/js/camera.js', '/js/camera-effects.js', '/js/face-retouch.js', '/js/face-worker.js', '/js/camera-sender.js', '/js/remote-camera.js', '/js/compositor.js', '/js/storage.js', '/js/hero3d.js', '/js/print-stage.js', '/js/step-timer.js', '/js/slot-swap.js', '/js/upload-queue.js', '/js/preflight.js', '/js/timelapse.js', '/js/processing.js', '/js/result-session.js', '/js/viewport.js', '/js/vendor/three.js', '/js/blob-upload.js', '/js/direct-upload.js', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/templates/strip-frame.svg', '/templates/grid-frame.svg', '/templates/zigzag-frame.svg', '/templates/poster-frame.svg', '/templates/postcard-frame.svg'];
self.addEventListener('message',event=>{if(event.data?.type==='SKIP_WAITING')self.skipWaiting();});
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(async cache => {
    await cache.addAll([...SHELL, '/fonts/noto-serif-kr.css', '/fonts/manifest.json']);
    const response = await fetch('/fonts/manifest.json');
    const paths = await response.json();
    await cache.addAll(paths);
  }));
  // Large ML WASM/model assets under /vendor/mediapipe/ are cached lazily on first use in ML_CACHE
  // so app shell installation stays fast and resilient on school Wi-Fi.
  // An updated worker waits until the old booth session is closed.
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key !== CACHE && key !== ML_CACHE).map(key => caches.delete(key)))).then(()=>self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  // Never cache participant photos, QR codes, pickup pages, signaling APIs or query-bearing requests.
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.search || url.pathname.startsWith('/api/')) return;
  if (url.pathname.startsWith('/vendor/mediapipe/')) {
    event.respondWith(caches.open(ML_CACHE).then(async cache => {
      const cached = await cache.match(url.pathname);
      if (cached) return cached;
      const response = await fetch(event.request);
      if (response.ok) event.waitUntil(cache.put(url.pathname, response.clone()));
      return response;
    }));
    return;
  }
  if (!SHELL.includes(url.pathname) && !url.pathname.startsWith('/fonts/')) return;
  event.respondWith(fetch(event.request).then(response => {
    if (response.ok) {
      const copy = response.clone();
      event.waitUntil(caches.open(CACHE).then(cache => cache.put(url.pathname, copy)));
    }
    return response;
  }).catch(() => caches.match(url.pathname)));
});
