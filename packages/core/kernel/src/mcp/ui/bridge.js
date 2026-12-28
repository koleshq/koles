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
    if (data && !r.isError) draw(data);
    else plain(r.isError ? refusal(said) : said);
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
        const r = await request('ui/initialize', { appInfo: { name: 'koles', version: '0.3.0' }, appCapabilities: {}, protocolVersion: '2026-01-26' }, drawn ? 3000 : 10_000);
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

const TONE = { urgent: 'red', high: 'amber' };
const word = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');
const titleOf = (d, id) => d.categories?.find((c) => c.id === id)?.title ?? id ?? 'No status';
const isOver = (d, id) => !!d.categories?.find((c) => c.id === id)?.over;
const priority = (p) => (p ? el('span', { class: `pill ${TONE[p] ?? ''}` }, word(p)) : null);
function due(d, i) {
  if (!i.due) return null;
  const late = !i.over && i.due < d.today;
  return el('span', { class: `pill num ${late ? 'red' : i.due === d.today && !i.over ? 'amber' : ''}` }, late ? `Overdue, ${host.date(i.due)}` : i.due === d.today ? 'Due today' : `Due ${host.date(i.due)}`);
}
const nameOf = (d, id) => (id ? (d.people[id] ?? 'Someone') : 'Nobody');
const openLink = (url, label, cls = 'link') => el('button', { class: cls, type: 'button', onclick: () => host.open(url) }, label);

const pick = (label, value, options, onchange) =>
  el(
    'select',
    { 'aria-label': label, onchange: (e) => onchange(e.target.value, e.target) },
    options.map(([v, t]) => el('option', { value: v, selected: v === value }, t)),
  );

/** One field of one item, through the module's own command. */
const change = (d, item, field, value) => host.tool('koles_execute', { command: d.can.update.command, input: { id: item.id, [d.can.update.fields[field]]: value }, tx: uuid() });
const may = (d, field) => host.acts() && !!d.can?.update?.fields?.[field];
const labelled = (item) => `${item.key ?? 'The task'} “${item.title}”`;
