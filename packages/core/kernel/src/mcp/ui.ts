/**
 * The widgets (ADR 0024, MCP Apps): one self-contained HTML page each, assembled here from `ui/` once. No address of any other
 * server is in them — no font, script, picture or request: what they show comes from the frame around them. The page carries its
 * own policy by the hashes of its one script and one style, so even a host with a loose policy runs nothing else.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { Widget } from './call.ts';
import { KOLES_VERSION } from '../version.ts';

/** The extension a client declares when it draws widgets. */
export const UI_EXTENSION = 'io.modelcontextprotocol/ui';
export const UI_MIME = 'text/html;profile=mcp-app';

const TITLES: Record<Widget, { title: string; description: string }> = {
  task: { title: 'Koles task', description: 'A task card with its status, priority, assignee and dates; they can be changed in place.' },
  board: { title: 'Koles board', description: 'Tasks by status with filters; a status can be changed in place.' },
  digest: { title: 'Koles digest', description: 'What waits for the person: overdue and coming tasks, inbox, unread, new decisions.' },
  thread: { title: 'Koles thread', description: 'A message with its replies; any of them can be turned into a task.' },
};
export const WIDGETS = Object.keys(TITLES) as Widget[];

const part = (name: string) => fs.readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8');
const hash = (s: string) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`;

function assemble(name: Widget): { html: string; uri: string } {
  const style = part('base.css');
  const script = `(() => {\n'use strict';\n${part('bridge.js').replace('__KOLES_VERSION__', KOLES_VERSION)}\n${part(`${name}.js`)}})();`;
  const csp = `default-src 'none'; script-src ${hash(script)}; style-src ${hash(style)}; base-uri 'none'; form-action 'none'`;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${TITLES[name].title}</title>
<style>${style}</style>
</head>
<body>
<svg class="sprite" aria-hidden="true"></svg>
<main aria-live="polite"><p class="empty">Loading…</p></main>
<script>${script}</script>
</body>
</html>
`;
  // the address changes with the page: hosts keep a page by its address
  return { html, uri: `ui://koles/${name}-${createHash('sha256').update(html).digest('hex').slice(0, 8)}.html` };
}

const pages = new Map<Widget, ReturnType<typeof assemble>>();
const pageOf = (name: Widget) => {
  let p = pages.get(name);
  if (!p) pages.set(name, (p = assemble(name)));
  return p;
};
export const uriOf = (name: Widget) => pageOf(name).uri;

/** What a host is told about a page: nothing to connect to, nothing to load; links open the app itself. */
const metaOf = (name: Widget, publicUrl: string) => ({
  ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] }, prefersBorder: false },
  'openai/widgetDescription': TITLES[name].description,
  'openai/widgetPrefersBorder': false,
  'openai/widgetCSP': { connect_domains: [], resource_domains: [], redirect_domains: [publicUrl] },
});

export const uiResources = (publicUrl: string) => WIDGETS.map((name) => ({ uri: uriOf(name), name: `koles-${name}`, ...TITLES[name], mimeType: UI_MIME, _meta: metaOf(name, publicUrl) }));

/** A page by its address; one of an earlier version gives the page of today. Null — not ours. */
export function readUi(uri: string, publicUrl: string) {
  const name = /^ui:\/\/koles\/([a-z]+)(?:-[0-9a-f]{8})?\.html$/.exec(uri)?.[1] as Widget | undefined;
  if (!name || !Object.hasOwn(TITLES, name)) return null;
  return { uri, mimeType: UI_MIME, text: pageOf(name).html, _meta: metaOf(name, publicUrl) };
}

/** The part of a tool's `_meta` that ties its answers to a page; the `openai/*` names are for ChatGPT. */
export const widgetMeta = (name: Widget) => ({
  ui: { resourceUri: uriOf(name), visibility: ['model', 'app'] },
  'openai/outputTemplate': uriOf(name),
  'openai/widgetAccessible': true,
  'openai/toolInvocation/invoking': 'Reading Koles…',
  'openai/toolInvocation/invoked': 'Koles is here',
});
