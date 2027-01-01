// Keeps the app working offline. Bump VERSION whenever the app's files change,
// so Home Screen copies pick up the new version on their next launch,
// and APP_VERSION in js/app.js to match (it's shown in the sidebar).
const VERSION = 'inknotes-24';
// Big files that rarely change live in their own cache, kept across app versions.
const VENDOR = 'inknotes-vendor-1';
const VENDOR_FILES = ['js/vendor/mathjax-tex-svg-full.js'];
const FILES = ['./', 'index.html', 'style.css', 'js/app.js', 'js/editor.js', 'js/ink.js', 'js/store.js', 'js/pdf.js', 'js/sync.js',
  'js/page-files.js', 'js/page-worker.js', 'js/text.js', 'js/predict.js',
  'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];

// Install downloads a fresh copy of every file ('reload' skips GitHub Pages'
// 10-minute browser cache, which otherwise hands back the old files).
self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION)
    .then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' }))))
    .then(() => caches.open(VENDOR))
    .then(async c => { for (const f of VENDOR_FILES) if (!(await c.match(f))) await c.add(f).catch(() => {}); })
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== VERSION && k !== VENDOR).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// Cache first: the app opens instantly, without waiting on the network.
// Updates arrive through a new VERSION of this file (the page reloads into it).
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  e.respondWith(caches.open(VERSION)
    .then(c => c.match(e.request, { ignoreSearch: true }))
    .then(hit => hit || caches.match(e.request, { ignoreSearch: true, cacheName: VENDOR }))
    .then(hit => hit || fetch(e.request)));
});
