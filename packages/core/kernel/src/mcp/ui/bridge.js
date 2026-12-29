/* oxlint-disable no-unused-vars, unicorn/consistent-function-scoping -- a part of one script: ui.ts puts it in front of a widget */
/*
 * The page's side of MCP Apps (2026-01-26): JSON-RPC to the frame around it. `window.openai` is used where a host has only that.
 * Nothing is ever written as HTML: whatever people wrote reaches the page through `textContent`.
 */
const el = (tag, props = {}, ...children) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k in n && k !== 'list') n[k] = v;
    else n.setAttribute(k, v === true ? '' : v);
  }
  n.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return n;
};

const host = (() => {
  const waiting = new Map();
  let origin = '*';
  let serial = 0;
  let can = {};
  let locale;
  let draw = () => {};
  let args = {};
  let entered = false;
  const openai = () => window.openai;

  const send = (m) => window.parent.postMessage({ jsonrpc: '2.0', ...m }, origin);
  const request = (method, params, ms = 30_000) =>
    new Promise((ok, no) => {
      const id = ++serial;
      const timer = setTimeout(() => {
        waiting.delete(id);
        no(new Error('the application did not answer'));
      }, ms);
      waiting.set(id, { ok, no, timer });
      send({ id, method, params });
    });

  function look(c) {
    if (!c) return;
    if (c.theme === 'dark' || c.theme === 'light') document.documentElement.dataset.theme = c.theme;
    if (c.locale) locale = c.locale;
    const font = c.styles?.variables?.['--font-sans'];
    if (typeof font === 'string' && !/[;{}()]/.test(font)) document.documentElement.style.setProperty('--font-sans', font);
  }

  /** The data of a view, or the text any client gets when the host passed nothing else on. */
  const show = (r) => {
    if (!r) return;
    const data = r._meta?.['koles/view'] ?? r.structuredContent?.view;
    const said = (r.content ?? []).filter((x) => x.type === 'text').map((x) => x.text).join('\n');
    if (data && !r.isError) {
      draw(data);
      if (!entered) document.querySelector('main').classList.add('enter');
      entered = true;
    } else plain(r.isError ? refusal(said) : said);
  };
  const refusal = (said) => {
    try {
      return JSON.parse(said).error.message;
    } catch {
      return said || 'it did not work';
    }
  };
  const plain = (said) => document.querySelector('main').replaceChildren(el('div', { class: 'plain text' }, said || 'Nothing to show.'));

  window.addEventListener('message', (e) => {
    if (e.source !== window.parent) return;
    const m = e.data;
    if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0') return;
    if (m.method === undefined) {
      const w = waiting.get(m.id);
      if (!w) return;
      waiting.delete(m.id);
      clearTimeout(w.timer);
      if (origin === '*' && e.origin && e.origin !== 'null') origin = e.origin;
      if (m.error) w.no(new Error(m.error.message || 'refused'));
      else w.ok(m.result);
    } else if (m.method === 'ui/notifications/tool-input') args = m.params?.arguments ?? {};
    else if (m.method === 'ui/notifications/tool-result') show(m.params);
    else if (m.method === 'ui/notifications/host-context-changed') look(m.params);
    else if (m.method === 'ui/resource-teardown' || m.method === 'ping') send({ id: m.id, result: {} });
    else if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: 'method not found' } });
  });

  const fromOpenai = () => {
    const o = openai();
    if (!o) return false;
    look({ theme: o.theme, locale: o.locale });
    args = o.toolInput ?? args;
    const meta = o.toolResponseMetadata;
    if (meta?.['koles/view'] || o.toolOutput) show({ _meta: meta, structuredContent: o.toolOutput });
    return true;
  };

  return {
    args: () => args,
    /** Actions are offered only where the host runs them. */
    acts: () => !!(can.serverTools || openai()?.callTool),
    date: (day, o = { day: 'numeric', month: 'short' }) => (day ? new Intl.DateTimeFormat(locale, { ...o, timeZone: day.length > 10 ? undefined : 'UTC' }).format(new Date(day.length > 10 ? day : `${day}T00:00:00Z`)) : ''),
    async tool(name, a) {
      const o = openai();
      const r = can.serverTools || !o?.callTool ? await request('tools/call', { name, arguments: a }) : await o.callTool(name, a);
      if (r?.isError) throw new Error(refusal((r.content ?? []).map((x) => x.text).join('\n')));
      return r;
    },
    view: (r) => r?._meta?.['koles/view'] ?? r?.structuredContent?.view ?? null,
    open(url) {
      const o = openai();
      if (can.openLinks || !o?.openExternal) request('ui/open-link', { url }).catch(() => {});
      else o.openExternal({ href: url });
    },
    /** What the person changed here, so that the model does not go on with old facts. */
    tell: (said) => {
      if (can.updateModelContext) request('ui/update-model-context', { content: [{ type: 'text', text: said }] }).catch(() => {});
    },
    async start(render) {
      draw = (data) => render(data);
      const dark = window.matchMedia('(prefers-color-scheme: dark)');
      document.documentElement.dataset.theme = dark.matches ? 'dark' : 'light';
      window.addEventListener('openai:set_globals', fromOpenai);
      const drawn = fromOpenai();
      try {
        const r = await request('ui/initialize', { appInfo: { name: 'koles', version: '__KOLES_VERSION__' }, appCapabilities: {}, protocolVersion: '2026-01-26' }, drawn ? 3000 : 10_000);
        can = r?.hostCapabilities ?? {};
        look(r?.hostContext);
        send({ method: 'ui/notifications/initialized', params: {} });
      } catch {
        if (!drawn) plain('This application does not show Koles widgets.');
      }
      let last = 0;
      new ResizeObserver(() => {
        const height = Math.ceil(document.documentElement.getBoundingClientRect().height);
        if (height !== last) send({ method: 'ui/notifications/size-changed', params: { width: Math.ceil(document.documentElement.scrollWidth), height: (last = height) } });
      }).observe(document.documentElement);
    },
  };
})();

const uuid = () => {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

/* ---- what several widgets show ---- */

const problem = el('div', { class: 'problem', role: 'alert' });
/** Runs an action: one at a time per control, a refusal said in words. */
async function act(control, fn) {
  problem.textContent = '';
  control.disabled = true;
  try {
    await fn();
    return true;
  } catch (e) {
    problem.textContent = e.message;
    return false;
  } finally {
    control.disabled = false;
  }
}

/* Icons are drawn here from constants, node by node; the namespace comes from the empty svg of the page (ui.ts). */
const shape = (tag, props, ...children) => {
  const n = document.createElementNS(document.querySelector('.sprite').namespaceURI, tag);
  for (const [k, v] of Object.entries(props)) n.setAttribute(k, v);
  n.append(...children);
  return n;
};
const stroke = (d, cls = '') => shape('path', { d, class: cls, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
const solid = (d, cls = '') => shape('path', { d, class: cls, fill: 'currentColor' });
const RING = 'M8 2.25a5.75 5.75 0 1 1 0 11.5a5.75 5.75 0 1 1 0-11.5z';
const DISC = 'M8 1.5a6.5 6.5 0 1 1 0 13a6.5 6.5 0 1 1 0-13z';
const BARS = ['M2.5 9.5h2a.5.5 0 0 1 .5.5v3a.5.5 0 0 1-.5.5h-2A.5.5 0 0 1 2 13v-3a.5.5 0 0 1 .5-.5z', 'M7 6h2a.5.5 0 0 1 .5.5V13a.5.5 0 0 1-.5.5H7a.5.5 0 0 1-.5-.5V6.5a.5.5 0 0 1 .5-.5z', 'M11.5 2.5h2a.5.5 0 0 1 .5.5v10a.5.5 0 0 1-.5.5h-2a.5.5 0 0 1-.5-.5V3a.5.5 0 0 1 .5-.5z'];
const bars = (n) => BARS.map((d, i) => solid(d, i < n ? '' : 'dim'));
const ICONS = {
  todo: () => [stroke(RING)],
  doing: () => [stroke(RING), solid('M8 4.5a3.5 3.5 0 0 1 0 7z')],
  review: () => [stroke(RING), solid('M8 8V4.5a3.5 3.5 0 1 1-3.5 3.5z')],
  'done-i': () => [solid(DISC), stroke('M5.25 8.25l1.9 1.9 3.6-4', 'mark')],
  off: () => [stroke(RING), stroke('M6 6l4 4M10 6l-4 4')],
  'p-urgent': () => [solid('M4.5 1.5h7a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3h-7a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3z'), stroke('M8 4.75v3.75M8 11.1v.05', 'mark')],
  'p-high': () => bars(3),
  'p-medium': () => bars(2),
  'p-low': () => bars(1),
  'p-none': () => [stroke('M4 8h8')],
  chevron: () => [stroke('M4 6.25l4 4 4-4')],
  check: () => [stroke('M4.5 8.25l2.4 2.4 4.6-5')],
  out: () => [stroke('M5.5 4.5h6v6M11.25 4.75l-6.75 6.75')],
  hash: () => [stroke('M6.5 2.5l-1.25 11M10.75 2.5l-1.25 11M3 5.75h10.5M2.5 10.25H13')],
  chat: () => [stroke('M3.5 3h9A1.5 1.5 0 0 1 14 4.5v5a1.5 1.5 0 0 1-1.5 1.5H7.5L4.5 13.5V11h-1A1.5 1.5 0 0 1 2 9.5v-5A1.5 1.5 0 0 1 3.5 3z')],
  plus: () => [stroke('M13.75 8A5.75 5.75 0 1 1 8 2.25M12.25 1.75v4M10.25 3.75h4M5.75 8.25l1.75 1.75 3-3.25')],
  day: () => [stroke('M4 3.5h8A1.5 1.5 0 0 1 13.5 5v7a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 12V5A1.5 1.5 0 0 1 4 3.5zM2.75 6.75h10.5M5.5 2v2.5M10.5 2v2.5')],
  person: () => [stroke('M8 3.25a2.25 2.25 0 1 1 0 4.5a2.25 2.25 0 1 1 0-4.5zM3.75 13a4.25 4.25 0 0 1 8.5 0')],
  decision: () => [stroke('M8 1.75L14.25 8 8 14.25 1.75 8zM5.75 8.1l1.6 1.6 2.9-3.2')],
};
const icon = (name, cls = '') => shape('svg', { viewBox: '0 0 16 16', class: `i ${name} ${cls}`, 'aria-hidden': 'true' }, ...ICONS[name]());

const word = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');
const titleOf = (d, id) => d.categories?.find((c) => c.id === id)?.title ?? id ?? 'No status';
const isOver = (d, id) => !!d.categories?.find((c) => c.id === id)?.over;

/** The icon of a status. A module names its own statuses, so it is told by the words of one and by whether it is over. */
const statusIcon = (d, id) => {
  const s = `${id} ${titleOf(d, id)}`.toLowerCase();
  return icon(/cancel|block|declin|reject/.test(s) ? 'off' : isOver(d, id) ? 'done-i' : /review/.test(s) ? 'review' : /doing|progress|active/.test(s) ? 'doing' : 'todo');
};
const statusPill = (d, id) => el('span', { class: 'pill' }, statusIcon(d, id), titleOf(d, id));
const levelIcon = (p) => icon(Object.hasOwn(ICONS, `p-${p}`) ? `p-${p}` : 'p-none');
const aloud = (text) => el('span', { class: 'sr' }, text);
const priority = (p) => el('span', { title: p ? `${word(p)} priority` : 'No priority' }, levelIcon(p), aloud(p ? `${word(p)} priority` : 'No priority'));

const isLate = (d, i) => !!i.due && !i.over && i.due < d.today;
function due(d, i) {
  if (!i.due) return null;
  const late = isLate(d, i);
  const now = i.due === d.today && !i.over;
  return el('span', { class: `due ${late ? 'late' : now ? 'now' : ''}`, title: `${late ? 'Overdue, due' : 'Due'} ${host.date(i.due)}` }, icon('day'), aloud(late ? 'Overdue, due ' : 'Due '), now ? 'Today' : host.date(i.due));
}
/** The time of a moment of today, the day of any other. */
const when = (d, at) => {
  if (!at) return null;
  const today = new Intl.DateTimeFormat('sv-SE').format(new Date(at)) === d.today;
  return el('span', { class: 'small muted num', title: host.date(at, { dateStyle: 'medium', timeStyle: 'short' }) }, host.date(at, today ? { hour: 'numeric', minute: '2-digit' } : undefined));
};

const nameOf = (d, id) => (id ? (d.people[id] ?? 'Someone') : 'Unassigned');
/** Initials on a quiet colour that a name always keeps. */
function avatar(name, cls = '') {
  if (!name) return el('span', { class: `who nobody ${cls}`, 'aria-hidden': 'true' }, icon('person', 's'));
  const parts = name.trim().split(/\s+/);
  const letters = [parts[0], parts.length > 1 ? parts.at(-1) : ''].map((x) => [...x][0] ?? '').join('');
  let h = 0;
  for (const c of name) h = (h * 31 + c.codePointAt(0)) >>> 0;
  return el('span', { class: `who a${h % 5} ${cls}`, 'aria-hidden': 'true' }, letters.toUpperCase());
}
const openLink = (url, label, cls = 'link') => el('button', { class: cls, type: 'button', onclick: () => host.open(url) }, label);
const openApp = (url, label = 'Open in Koles') => openLink(url, [label, icon('out')], 'quiet');
const placeIcon = (title) => icon(title?.startsWith('#') ? 'hash' : 'chat', 'soft');
const placeName = (title) => title.replace(/^#/, '');

const options = (label, value, list, onchange) =>
  el(
    'select',
    { 'aria-label': label, onchange: (e) => onchange(e.target.value, e.target) },
    list.map(([v, t]) => el('option', { value: v, selected: v === value }, t)),
  );
const pick = (label, value, list, onchange, mark, cls = '') => el('span', { class: `select ${cls}` }, mark, options(label, value, list, onchange), icon('chevron', 'end'));

/** One field of one item, through the module's own command. */
const change = (d, item, field, value) => host.tool('koles_execute', { command: d.can.update.command, input: { id: item.id, [d.can.update.fields[field]]: value }, tx: uuid() });
const may = (d, field) => host.acts() && !!d.can?.update?.fields?.[field];
const labelled = (item) => `${item.key ?? 'The task'} “${item.title}”`;
