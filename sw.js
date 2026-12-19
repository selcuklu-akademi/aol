const CACHE_NAME = 'selcuklu-akademi-aol-v67';
const APP_SHELL = [
  './',
  './index.html',
  './quiz.js?v=11',
  './progress.js?v=10',
  './logo.png',
  './logo-outline.png',
  './manifest.json'
];
const PRECACHE_CDN_URLS = [
  'https://cdn.tailwindcss.com',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js',
  'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js',
  'https://unpkg.com/lucide@latest',
  'https://cdnjs.cloudflare.com/ajax/libs/qrcode-generator/1.4.4/qrcode.min.js',
  'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.min.js',
  'https://cdn.jsdelivr.net/npm/xlsx-js-style@1.2.0/dist/xlsx.bundle.js'
];
const CDN_HOSTS = [
  'cdn.tailwindcss.com',
  'cdnjs.cloudflare.com',
  'cdn.jsdelivr.net',
  'unpkg.com'
];

async function precacheExternal(cache, url) {
  try {
    const res = await fetch(url);
    if (res && (res.status === 200 || res.type === 'opaque')) {
      await cache.put(url, res.clone());
      return;
    }
  } catch (_) {}
  try {
    const opaqueRes = await fetch(new Request(url, { mode: 'no-cors' }));
    if (opaqueRes) await cache.put(url, opaqueRes);
  } catch (_) {}
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(async (cache) => {
        await cache.addAll(APP_SHELL);
        // İlk ziyarette tüm PDF/QR/Excel/Tailwind kütüphanelerini hemen çevrimdışı önbelleğe al
        await Promise.allSettled(PRECACHE_CDN_URLS.map((u) => precacheExternal(cache, u)));
      })
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((k) => k.startsWith('selcuklu-akademi-aol-') && k !== CACHE_NAME)
          .map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

function fetchWithTimeout(req, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('network-timeout')), timeoutMs);
    fetch(req, { cache: 'no-cache' })
      .then((res) => {
        clearTimeout(timer);
        resolve(res);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Google Analytics isteklerini önbelleğe alma
  if (url.hostname.includes('googletagmanager.com') || url.hostname.includes('google-analytics.com')) {
    return;
  }

  // HTML ve yerel JS dosyaları: Kısa zaman aşımlı ağ öncelikli (zayıf/kesik yurt Wi-Fi'ında 2.5 sn içinde önbellekten açar)
  if (req.mode === 'navigate' || url.pathname.endsWith('.html') || url.pathname.endsWith('/') || (url.origin === self.location.origin && url.pathname.endsWith('.js'))) {
    event.respondWith(
      fetchWithTimeout(req, 2500)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req).then((m) => m || caches.match(req, { ignoreSearch: true })).then((m) => m || caches.match('./index.html')))
    );
    return;
  }

  // Yerel varlıklar ve CDN kütüphaneleri: Önbellek öncelikli (şimşek hızında çevrimdışı yükleme)
  const isSameOrigin = url.origin === self.location.origin;
  const isAllowedCdn = CDN_HOSTS.some((h) => url.hostname === h || url.hostname.endsWith('.' + h));
  if (isSameOrigin || isAllowedCdn) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res && (res.status === 200 || res.type === 'opaque')) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy));
          }
          return res;
        }).catch(() => caches.match(req, { ignoreSearch: true }));
      })
    );
  }
});
