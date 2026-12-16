const CACHE_PREFIX = 'weber-englishreader-pwa-';
const CACHE_NAME = 'weber-englishreader-pwa-v1.8.0-r1';
const PRECACHE_URLS = [
  './EnglishReader.html',
  './manifest.json',
  './src/core.js',
  './src/tts.js',
  './src/ai.js',
  './src/reader.js',
  './src/cloud_sync.js',
  './src/vocab_app.js',
  './data/tldr_feed.json',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      // Why: Cache Storage 與其他子應用共享同網域，僅清理自身前綴舊快取避免誤刪跨 App 離線資源
      Promise.all(
        keys
          .filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  const isTldrFeed = url.pathname.endsWith('/data/tldr_feed.json');
  const cacheKey = isTldrFeed ? new Request(url.origin + url.pathname) : req;

  // Network-First：確保線上取得最新版本與每日 TLDR 更新，離線時自動回退快取
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(cacheKey, clone)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(cacheKey))
  );
});
