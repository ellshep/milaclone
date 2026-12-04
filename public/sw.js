// Network-first offline shell (U2.2): every GET goes to the network and refreshes
// the cache; only when the network fails is the cached copy served. Writes, the
// database backup and uploads always go straight to the network.
// mila-v3 drops the uploads earlier versions stored (#167).
const CACHE = 'mila-v3';
const CDN = ['https://unpkg.com', 'https://fonts.googleapis.com', 'https://fonts.gstatic.com'];

// Uploads skip the cache so a file purged from Trash is never served from it (#167);
// the decoded path also catches an encoded /%75ploads/ URL. An undecodable path skips it too.
const isUpload = url => {
  try {
    return decodeURIComponent(url.pathname).startsWith('/uploads/');
  } catch {
    return true;
  }
};

// Same-origin query URLs (each search prefix, ?limit=) would pile up unevicted, so they skip the cache.
const cacheable = url =>
  (url.origin === self.location.origin && url.pathname !== '/api/backup' && !url.search && !isUpload(url)) ||
  CDN.includes(url.origin);

// 206 (a media range) can't be stored; opaque is a no-cors CDN script or stylesheet.
const storable = res => res.status === 200 || res.type === 'opaque';

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', e => {
  e.waitUntil(
    caches
      .keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || req.headers.has('range') || !cacheable(new URL(req.url))) return;
  e.respondWith(
    fetch(req)
      .then(res => {
        if (storable(res)) {
          const copy = res.clone();
          e.waitUntil(caches.open(CACHE).then(c => c.put(req, copy)));
        }
        return res;
      })
      .catch(async () => {
        const hit = (await caches.match(req)) || (req.mode === 'navigate' && (await caches.match('/')));
        if (!hit) return Response.error();
        // An opaque CDN response has no readable body or headers to copy.
        if (hit.type === 'opaque') return hit;
        const headers = new Headers(hit.headers);
        headers.set('X-Mila-Cache', 'hit');
        return new Response(hit.body, { status: hit.status, statusText: hit.statusText, headers });
      })
  );
});

// The page that installed us loaded before we controlled it, so it sends the URLs
// it fetched and we cache them now: the very first launch then works offline too.
self.addEventListener('message', e => {
  const urls = Array.isArray(e.data?.warm) ? e.data.warm : [];
  e.waitUntil(
    caches.open(CACHE).then(c =>
      Promise.all(
        urls
          .filter(u => cacheable(new URL(u)))
          .map(u =>
            fetch(u)
              .then(res => storable(res) && c.put(u, res))
              .catch(() => {})
          )
      )
    )
  );
});
