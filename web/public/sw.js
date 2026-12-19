// Service worker for the app shell (the notes themselves are in IndexedDB; API calls are never cached).
// Cache first: the app starts from the stored copy without waiting for the network, and a newer version
// is downloaded in the background – it is used from the next start on.
// Only active in secure contexts (https or localhost) with a certificate the browser trusts.
const CACHE = 'yanotes-shell-v2';
const SHELL = new URL('./', self.registration.scope).href;

/**
 * Downloads index.html and, if it changed, every file it references. The new index.html is stored only
 * after all its files are, so the cached shell is always complete (also when this is interrupted).
 */
async function refreshShell() {
  const res = await fetch(SHELL, { cache: 'no-cache' });
  if (!res.ok) return; // e.g. 502 from a reverse proxy while Yanotes is down
  const html = await res.clone().text();
  const cache = await caches.open(CACHE);
  const current = await cache.match(SHELL);
  if (current && (await current.text()) === html) return;

  const urls = [...new Set([...html.matchAll(/(?:src|href)="(\.\/[^"]+)"/g)].map((m) => new URL(m[1], SHELL).href))];
  await Promise.all(
    urls.map(async (url) => {
      // hashed files in assets/ never change; others (icon, manifest) are fetched again
      if (url.includes('/assets/') && (await cache.match(url))) return;
      const r = await fetch(url, { cache: 'no-cache' });
      if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
      await cache.put(url, r);
    }),
  );
  await cache.put(SHELL, res);
  // drop the files of older versions
  const keep = new Set([SHELL, ...urls]);
  for (const req of await cache.keys()) if (!keep.has(req.url)) await cache.delete(req);
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    refreshShell()
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.includes('/api/')) return;

  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cached = await caches.match(SHELL);
        if (cached) {
          event.waitUntil(refreshShell().catch(() => undefined));
          return cached;
        }
        return fetch(req);
      })(),
    );
    return;
  }
  event.respondWith(caches.match(req).then((hit) => hit || fetch(req)));
});
