/*
 * DreamSignageX – Service Worker (Offline-Cache für Kiosk-Player)
 *
 * - Player-Seite und -Dateien: erst Netz, bei Ausfall aus dem Cache
 * - Medien (/cache/...): aus dem Cache, sonst Netz. Die URLs enthalten einen
 *   Inhalts-Hash und ändern sich nie -> Cache ist immer gültig.
 * - Der Player meldet nach jeder Playlist-Änderung die benötigten Medien;
 *   fehlende werden im Hintergrund geladen, nicht mehr benötigte gelöscht.
 *
 * Service Worker brauchen einen "sicheren Kontext": HTTPS oder Chromium mit
 * --unsafely-treat-insecure-origin-as-secure=http://<server> (siehe README).
 */
'use strict';

const SHELL = 'ds-shell-v2';
const MEDIA = 'ds-media-v1';
const META = 'ds-meta-v1';
const SHELL_URLS = [
  '/player/player.js',
  '/player/player.css',
  '/socket.io/socket.io.js',
  '/img/DreamSignage-Logo-Light-Icon.ico',
  '/vendor/pdfjs/pdf.min.mjs',
  '/vendor/pdfjs/pdf.worker.min.mjs',
  '/fonts/poppins/Poppins-Regular.ttf',
  '/fonts/poppins/Poppins-Medium.ttf',
  '/fonts/poppins/Poppins-ExtraBoldItalic.ttf',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL)
      .then((c) => Promise.all(SHELL_URLS.map((u) => c.add(u).catch(() => {}))))
      .then(() => self.skipWaiting())
  );
});

// Bewusst KEIN clients.claim(): Würde der Service Worker eine bereits laufende
// Seite übernehmen, kämen die restlichen Byte-Bereiche eines laufenden Videos
// plötzlich aus dem SW statt vom Server – Chrome bricht das Video dann mit
// einem Wiedergabefehler ab. Die Seite wird erst ab dem nächsten Laden
// kontrolliert; das Vorab-Laden der Medien läuft trotzdem sofort.
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (![SHELL, MEDIA, META].includes(k)) await caches.delete(k);
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const p = url.pathname;

  if (p.startsWith('/admin')) return;
  if (p.startsWith('/socket.io/') && p !== '/socket.io/socket.io.js') return;

  if (req.mode === 'navigate') {
    event.respondWith(navigation(req));
  } else if (p.startsWith('/cache/')) {
    event.respondWith(media(req));
  } else if (/^\/api\/screens\/[^/]+\/(playlist|tickers)$/.test(p)) {
    event.respondWith(networkFirst(req, META));
  } else if (/^\/(player|vendor|fonts|img|socket\.io)\//.test(p)) {
    event.respondWith(networkFirst(req, SHELL));
  }
});

function fetchWithTimeout(req, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return fetch(req, { signal: ctrl.signal }).finally(() => clearTimeout(t));
}

async function networkFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const res = await fetchWithTimeout(req, 8000);
    if (res.ok) await cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    throw err;
  }
}

/** Player-Seite: Die HTML ist für alle Screens gleich -> eine gemeinsame Kopie. */
async function navigation(req) {
  const cache = await caches.open(SHELL);
  try {
    const res = await fetchWithTimeout(req, 8000);
    if (res.ok && res.headers.get('X-DS-Player') === '1') await cache.put('/__player', res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match('/__player');
    if (hit) return hit;
    throw err;
  }
}

async function media(req) {
  const cache = await caches.open(MEDIA);
  const hit = await cache.match(req.url, { ignoreSearch: true });
  if (hit) {
    const range = req.headers.get('range');
    return range ? partial(hit, range) : hit;
  }
  return fetch(req);
}

/** Video-Elemente fragen Byte-Bereiche an – aus dem Cache bedienen. */
async function partial(res, range) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!m) return res;
  const blob = await res.blob();
  const size = blob.size;
  let start;
  let end;
  if (m[1] === '') {
    start = size - Number(m[2]);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Number(m[2]);
  }
  start = Math.max(0, start);
  end = Math.min(end, size - 1);
  if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  return new Response(blob.slice(start, end + 1), {
    status: 206,
    headers: {
      'Content-Type': res.headers.get('Content-Type') || 'application/octet-stream',
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
    },
  });
}

// ---------------------------------------------------------------- Vorab-Laden

let syncing = Promise.resolve();

self.addEventListener('message', (event) => {
  const d = event.data;
  if (!d || d.type !== 'playlist' || !Array.isArray(d.urls)) return;
  syncing = syncing.then(() => syncMedia(d.urls)).catch(() => {});
  event.waitUntil(syncing);
});

async function syncMedia(urls) {
  const keep = new Set(urls.map((u) => new URL(u, self.location.origin).pathname));
  const cache = await caches.open(MEDIA);
  for (const k of await cache.keys()) {
    if (!keep.has(new URL(k.url).pathname)) await cache.delete(k);
  }
  for (const u of keep) {
    if (await cache.match(u)) continue;
    try {
      const res = await fetch(u);
      if (res.status === 200) await cache.put(u, res);
    } catch (e) {
      /* nächster Versuch bei der nächsten Playlist */
    }
  }
}
