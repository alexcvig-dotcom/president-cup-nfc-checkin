// 離線開啟頁面用。程式檔：先走網路、斷線才用快取；隊照：快取優先
const CACHE = 'nfc26-v1';
const SHELL = ['./', 'index.html', 'style.css', 'config.js', 'js/app.js', 'js/core.js', 'js/store.js', 'js/input.js',
  'vendor/jsQR.js', 'vendor/qrcode.js', 'data/teams.json', 'icon.svg', 'manifest.webmanifest'];
self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(caches.keys()
  .then((ks) => Promise.all(ks.filter((k) => k.startsWith('nfc26-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return; // API 不經過這裡
  const photo = u.pathname.includes('/assets/');
  e.respondWith((async () => {
    const c = await caches.open(CACHE), hit = await c.match(e.request, { ignoreSearch: true });
    if (photo && hit) return hit;
    try {
      const r = await fetch(e.request, hit ? { signal: AbortSignal.timeout(4000) } : {});
      if (r.status === 200) await c.put(e.request, r.clone());
      return r;
    } catch (err) { if (hit) return hit; throw err; }
  })());
});
