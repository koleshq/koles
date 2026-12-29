// Koles service worker (MB1, D44, ADR 0018 §7): keeps the app's shell — its page, code, styles and icons — so the
// installed app (and a reload with no network) opens. It never touches data: `/v1` and `/api` pass by untouched — the
// space's data is the sync cache's (IndexedDB), not this cache's. Web push (ADR 0026) is at the end: the server's
// message arrives encrypted, the browser opens it, this worker shows it and, on a click, opens its address.
//
// Network first: online, every answer is the server's (and refreshes the copy); offline, the last copy answers. Every
// navigation of the single-page app is the same page, kept under `/`. A production build stamps VERSION with the build
// and adds its files to PRECACHE (`apps/web/vite.config.ts`), so the whole shell — lazy module chunks included — is here
// after the first visit, and an old build's cache goes when the new worker takes over.
const VERSION = 'dev';
const PRECACHE = ['/', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon.svg'];
const CACHE = `koles-shell-${VERSION}`;
const SHELL = '/';
const NOTICES = '/third-party-notices.txt'; // a page of its own, not the app: it must not become the kept shell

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
  if (req.mode === 'navigate' && url.pathname !== NOTICES) {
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

/* ---------------------------------------------------------------- web push (ADR 0026) */

/** An address of this server or, for anything else, the start page. */
const here = (url) => {
  try {
    const u = new URL(typeof url === 'string' ? url : '/', self.location.origin);
    return u.origin === self.location.origin ? u.pathname + u.search + u.hash : '/';
  } catch {
    return '/';
  }
};

const text = (v, or) => (typeof v === 'string' && v ? v : or);

// `{ title, body, tag, url }`. Something is shown for every message, whatever is in it: the browsers take the permission
// back from a site that receives in silence.
self.addEventListener('push', (e) => {
  let m = null;
  try {
    m = e.data && e.data.json();
  } catch {
    // not ours: the general notification below
  }
  e.waitUntil(
    self.registration.showNotification(text(m && m.title, 'Koles'), {
      body: text(m && m.body, 'Something new in your inbox'),
      tag: text(m && m.tag, 'koles'), // a repeat replaces the one on screen
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: { url: here(m && m.url) },
    }),
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = here(e.notification.data && e.notification.data.url);
  e.waitUntil(
    self.clients.matchAll({ type: 'window' }).then(async (tabs) => {
      const tab = tabs.find((t) => t.focused) || tabs[0];
      if (!tab) {
        await self.clients.openWindow(url);
        return;
      }
      // no reload of an open tab: a draft may be in it; its router goes there (src/main.tsx)
      await tab.focus().catch(() => undefined);
      // eslint-disable-next-line unicorn/require-post-message-target-origin -- a client of this worker, not a window: no such argument
      tab.postMessage({ type: 'koles:open', url });
    }),
  );
});
