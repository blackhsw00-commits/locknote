// 인터넷이 없어도 열리게 앱 파일을 보관한다. 연결되어 있으면 늘 최신 파일을 쓴다. 메모는 여기에 담지 않는다.
const CACHE = 'locknote-app';
const FILES = ['./', 'app.css', 'js/app.js', 'js/core.js', 'js/store.js', 'js/sync.js', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const response = await fetch(e.request, { cache: 'no-cache' });
      if (response.ok) await cache.put(e.request, response.clone());
      return response;
    } catch {
      return await cache.match(e.request, { ignoreSearch: true }) ?? Response.error();
    }
  })());
});
