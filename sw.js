// Weber Workspace Homepage PWA Service Worker (Network-First for Homepage Shell, Cache-Fallback for Offline)
const HOMEPAGE_CACHE_PREFIX = 'weber-homepage-pwa-';
const HOMEPAGE_CACHE_NAME = 'weber-homepage-pwa-v1.6.0';
const HOMEPAGE_CORE_ASSETS = [
  './',
  './index.html',
  './feedback.html',
  './privacy.html',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './shared/auth.js',
  './shared/feedback-widget.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(HOMEPAGE_CACHE_NAME)
      .then((cache) => Promise.allSettled(HOMEPAGE_CORE_ASSETS.map((url) => cache.add(url))))
      .then(() => self.skipWaiting())
      .catch(() => {})
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        // Why: Cache Storage 依同網域共享，必須僅清理首頁自有前綴的舊快取，避免誤刪 LifeSchedule、EnglishReader、Vault 等子應用的離線快取
        Promise.all(
          keys
            .filter((k) => k.startsWith(HOMEPAGE_CACHE_PREFIX) && k !== HOMEPAGE_CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // 全站統一認證與私人代理 API (/api/*) 嚴禁進入 Cache Storage
  if (url.pathname.startsWith('/api/')) return;

  const scopePath = new URL(self.registration.scope).pathname;
  if (!url.pathname.startsWith(scopePath)) return;
  const relPath = url.pathname.slice(scopePath.length);

  // 僅攔截首頁自身核心靜態資源與共用腳本；嚴禁攔截 sw.js 或任何子應用目錄（避免干擾既有及未來的子應用 PWA 與大型離線資源）
  const isHomepageAsset =
    relPath === '' ||
    relPath === 'index.html' ||
    relPath === 'privacy.html' ||
    relPath === 'manifest.json' ||
    relPath.startsWith('icons/') ||
    relPath.startsWith('shared/');
  if (!isHomepageAsset) return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const clone = res.clone();
          caches.open(HOMEPAGE_CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return res;
      })
      .catch(() =>
        caches.match(req).then((cached) => {
          if (cached) return cached;
          if (req.mode === 'navigate' || relPath === '' || relPath === 'index.html') {
            return caches.match('./index.html');
          }
          return (typeof Response !== 'undefined' && typeof Response.error === 'function')
            ? Response.error()
            : undefined;
        })
      )
  );
});
