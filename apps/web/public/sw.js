// Koles service worker (MB1, D44, ADR 0018 §7): keeps the app's shell — its page, code, styles and icons — so the
// installed app (and a reload with no network) opens. It never touches data: `/v1` and `/api` pass by untouched — the
// space's data is the sync cache's (IndexedDB), not this cache's. Web push is later.
//
// Network first: online, every answer is the server's (and refreshes the copy); offline, the last copy answers. Every
// navigation of the single-page app is the same page, kept under `/`. A production build stamps VERSION with the build
// and adds its files to PRECACHE (`apps/web/vite.config.ts`), so the whole shell — lazy module chunks included — is here
// after the first visit, and an old build's cache goes when the new worker takes over.
const VERSION = 'dev';
const PRECACHE = ['/', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon.svg'];
const CACHE = `koles-shell-${VERSION}`;
const SHELL = '/';

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(PRECACHE))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('koles-shell-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

/** Data and sign-in are the server's alone. */
const isData = (url) => /^\/(v1|api|mcp|\.well-known|oauth\/(token|register|revoke))(\/|$)/.test(url.pathname);

const keep = (key, res) => {
  if (!res.ok || res.status !== 200 || res.type !== 'basic') return;
  const copy = res.clone();
  void caches.open(CACHE).then((c) => c.put(key, copy)).catch(() => undefined);
};

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || isData(url)) return;
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then((res) => (keep(SHELL, res), res))
        .catch(() => caches.match(SHELL).then((r) => r || Response.error())),
    );
    return;
  }
  e.respondWith(
    fetch(req)
      .then((res) => (keep(req, res), res))
      .catch(() => caches.match(req).then((r) => r || Response.error())),
  );
});
