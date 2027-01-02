import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';

const api = process.env.KOLES_API ?? 'http://localhost:4010';

/** The editor of documents is larger than any other module, and most people have no documents: the worker keeps it once it was used. */
const onDemand = (f: unknown) => !!(f as { facadeModuleId?: string | null }).facadeModuleId?.endsWith('/modules/docs/src/client/editor.tsx');

/**
 * The installable app (MB1, D44) without a plugin from outside: the page links the manifest (`public/manifest.webmanifest`,
 * served and copied by Vite as it is), its icons and the colour of the browser's chrome, and lets the page run under the
 * phone's notch (`viewport-fit=cover`, the shell pads by `env(safe-area-inset-*)`). A build stamps the service worker
 * (`public/sw.js`) with its own version and the list of its files, so the first visit keeps the whole shell — lazy module
 * chunks too — and the next build's worker replaces this one's cache.
 */
function pwa(): Plugin {
  let outDir = 'dist';
  let publicDir = 'public';
  return {
    name: 'koles-pwa',
    configResolved(c) {
      outDir = resolve(c.root, c.build.outDir);
      publicDir = c.publicDir;
    },
    transformIndexHtml: {
      order: 'pre',
      handler: (html) => ({
        html: html.replace('content="width=device-width, initial-scale=1.0"', 'content="width=device-width, initial-scale=1.0, viewport-fit=cover"'),
        tags: [
          { tag: 'link', attrs: { rel: 'manifest', href: '/manifest.webmanifest' }, injectTo: 'head' },
          { tag: 'link', attrs: { rel: 'icon', href: '/icons/icon.svg', type: 'image/svg+xml' }, injectTo: 'head' },
          { tag: 'link', attrs: { rel: 'icon', href: '/icons/icon-32.png', type: 'image/png', sizes: '32x32' }, injectTo: 'head' },
          { tag: 'link', attrs: { rel: 'apple-touch-icon', href: '/icons/apple-touch-icon.png' }, injectTo: 'head' },
          { tag: 'meta', attrs: { name: 'theme-color', content: '#ffffff' }, injectTo: 'head' },
          { tag: 'meta', attrs: { name: 'apple-mobile-web-app-capable', content: 'yes' }, injectTo: 'head' },
        ],
      }),
    },
    writeBundle(_options, bundle) {
      const assets = Object.keys(bundle)
        .filter((f) => !f.endsWith('.map') && f !== 'index.html' && f !== 'sw.js' && !onDemand(bundle[f]))
        .map((f) => `/${f}`);
      const version = `${Date.now().toString(36)}-${assets.length}`;
      const sw = readFileSync(join(publicDir, 'sw.js'), 'utf8')
        .replace("const VERSION = 'dev';", `const VERSION = '${version}';`)
        .replace(/const PRECACHE = \[([^\]]*)\];/, (_m, list: string) => `const PRECACHE = [${list}, ${assets.map((a) => JSON.stringify(a)).join(', ')}];`);
      writeFileSync(join(outDir, 'sw.js'), sw);
    },
  };
}

/**
 * The licences of what is built into the app reach the browser with it: THIRD_PARTY_NOTICES.md of the repository, served as
 * `/third-party-notices.txt` (linked from the profile menu and the phone's You) by the dev server and by a build.
 */
const readNotices = () => readFileSync(resolve(import.meta.dirname, '../../THIRD_PARTY_NOTICES.md'), 'utf8');

function notices(): Plugin {
  return {
    name: 'koles-notices',
    configureServer(server) {
      server.middlewares.use('/third-party-notices.txt', (_req, res) => {
        res.setHeader('content-type', 'text/plain; charset=utf-8');
        res.end(readNotices());
      });
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'third-party-notices.txt', source: readNotices() });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwind(), notices(), pwa()],
  // several dev servers of one checkout (the e2e stacks) would rewrite one cache under each other
  cacheDir: process.env.KOLES_VITE_CACHE || 'node_modules/.vite',
  server: {
    port: Number(process.env.PORT ?? 5210),
    // Same origin for the browser: the session cookie Better Auth sets on /api/auth is sent to /v1 and the WebSocket.
    proxy: { '/v1': { target: api, ws: true }, '/api/auth': { target: api }, '/mcp': { target: api }, '/.well-known': { target: api }, '^/oauth/(token|register|revoke)$': { target: api } },
  },
});
