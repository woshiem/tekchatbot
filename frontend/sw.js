// Chatbot — service worker (enables PWA install + basic offline shell)
const CACHE = 'chatbot-v6'; // sürüm artınca activate'te eski cache silinir → bayat js/css kalmaz
const ASSETS = [
  '/chat', '/css/style.css', '/css/dashboard.css',
  '/js/chat.js', '/js/localdb.js', '/js/i18n.js', '/js/theme.js', '/js/toast.js', '/favicon.svg'
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;                       // never touch POST/PUT/DELETE
  if (url.pathname.startsWith('/api')) return; // never cache API
  // Network-first; fall back to cache (then app shell) when offline
  e.respondWith(
    fetch(e.request)
      .then(res => {
        if (res.ok && url.origin === location.origin) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(e.request).then(r => r || caches.match('/chat')))
  );
});
