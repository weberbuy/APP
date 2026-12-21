// LifeSchedule PWA Service Worker (Network-First for HTML, Cache-Fallback for Offline)
const LS_CACHE_PREFIX = 'lifeschedule-pwa-';
const LS_CACHE_NAME = 'lifeschedule-pwa-v6.8.0-r1';
const LS_CORE_ASSETS = [
  './LifeSchedule.html',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(LS_CACHE_NAME)
      .then((cache) => cache.addAll(LS_CORE_ASSETS))
      .then(() => self.skipWaiting())
      .catch(() => {})
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      // Why: Cache Storage 與其他子應用共享同網域，僅清理自身前綴舊快取避免誤刪跨 App 離線資源
      Promise.all(
        keys
          .filter((k) => k.startsWith(LS_CACHE_PREFIX) && k !== LS_CACHE_NAME)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // 僅快取同源靜態資源；樹莓派/GAS/Gemini API 請求一律直接走網路
  if (url.origin !== self.location.origin) return;
  // 全站統一認證與私人代理 API (/api/auth/*, /api/private/*) 嚴禁進入 Cache Storage
  if (url.pathname.startsWith('/api/')) return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const clone = res.clone();
          caches.open(LS_CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
