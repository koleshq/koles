/**
 * Command palette (ADR 0016 §3, UI shell subsystem 15): ⌘K / Ctrl+K from any screen of a space, fully keyboard-driven
 * (↑/↓, Enter, Esc), focus goes back where it was. Groups: Recent (empty query), Navigation (modules, screens, the
 * spaces of every account on this device), People (W2: the space's members → their profile), Search (`GET /v1/search`,
 * debounced, stale requests aborted), Workspace (W2: named layouts — switch, update, save the query as one —, the panes'
 * actions, theme, density, sidebar, the `?` window), Commands (module contributions — only those the caller's role may
 * run), AI (hands the text to the AI bar). People and Workspace show when typed for (and in Recent).
 * Writes go through `ctx.execute` → the command layer; the palette itself writes nothing.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useNavigate } from '@tanstack/react-router';
import {
  Icon, type IconName,
  FILE_TYPE,
  loadRecent,
  matchScore,
  moduleHref,
  PALETTE_GROUPS,
  pushRecent,
  useMe,
  useShortcut,
  useStore,
  useWorkspaceState,
  type ClientModule,
  type DeviceAccount,
  type PaletteContext,
  type PaletteGroup,
  type PaletteItem,
  type FileData,
  type RecentEntry,
  type SearchHit,
} from '@koles/client';
import { useWorkspace } from './workspace.tsx';
import { personPath } from './person.tsx';
import { resetLayout } from './profile-menu.tsx';
import { useUi } from './theme.tsx';
import { ownerModuleOf } from './owner.ts';

export const SEARCH_DEBOUNCE_MS = 150;
const SEARCH_MIN_CHARS = 2;
const SEARCH_LIMIT = 8;

interface Row {
  key: string;
  group: PaletteGroup;
  title: string;
  hint?: string;
  icon?: IconName;
  snippet?: string | null;
  /** What goes into Recent when the row runs (null = not remembered). */
  remember: RecentEntry | null;
  run: () => void;
}

export interface PaletteProps {
  modules: Record<string, ClientModule>;
  /** URL prefix of the space (`/acme`). */
  base: string;
  slug: string;
  accounts: DeviceAccount[];
  openSpace: (slug: string, accountId: string) => Promise<void>;
  /** Absent on a server without AI. */
  askAi?: (text: string) => void;
}

const isMac = () => typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform);

export function CommandPalette(props: PaletteProps) {
  const [open, setOpen] = useState(false);
  const returnTo = useRef<HTMLElement | null>(null);
  const openRef = useRef(false);

  const show = useCallback(() => {
    if (openRef.current) return;
    returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    openRef.current = true;
    setOpen(true);
  }, []);
  /** Close and give focus back to where it was (an item that navigates moves it on afterwards). */
  const hide = useCallback(() => {
    if (!openRef.current) return;
    openRef.current = false;
    setOpen(false);
    const el = returnTo.current;
    returnTo.current = null;
    if (el?.isConnected) el.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'k' || e.altKey || e.shiftKey || !(e.metaKey || e.ctrlKey)) return;
      e.preventDefault();
      e.stopPropagation();
      if (openRef.current) hide();
      else show();
    };
    // Capture: ⌘K works while typing in any field of any screen.
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [show, hide]);
  // listed in the `?` window; the capture listener above takes the key first, this one only if it did not
  useShortcut('mod+k', () => (openRef.current ? hide() : show(), true), { scope: 'global', inInputs: true, label: 'Command palette', group: 'Navigation' });

  return open ? <Palette {...props} onClose={hide} /> : null;
}

function Palette({ modules, base, slug, accounts, openSpace, askAi, onClose }: PaletteProps & { onClose: () => void }) {
  const store = useStore();
  const me = useMe();
  const nav = useNavigate();
  const ws = useWorkspace();
  const wsState = useWorkspaceState(ws);
  const ui = useUi();
  const [query, setQuery] = useState('');
  const q = query.trim();
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [hits, setHits] = useState<{ q: string; results: SearchHit[] } | null>(null);
  /** The query whose request is in flight (the indicator shows only for the current one). */
  const [inFlight, setInFlight] = useState<string | null>(null);
  const [recent, setRecent] = useState(() => loadRecent(me.account.id, me.tenant.id));
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => inputRef.current?.focus(), []);

  // Server search: debounced, and a newer query aborts the request of the older one.
  useEffect(() => {
    if (q.length < SEARCH_MIN_CHARS) return undefined;
    const ctl = new AbortController();
    const t = setTimeout(() => {
      setInFlight(q);
      store
        .http<{ results: SearchHit[] }>('GET', `/v1/search?q=${encodeURIComponent(q)}&limit=${SEARCH_LIMIT}`, undefined, { signal: ctl.signal })
        .then((r) => setHits({ q, results: r.results }))
        .catch(() => undefined) // aborted or offline: the other groups still work
        .finally(() => setInFlight((f) => (f === q ? null : f)));
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [q, store]);

  const can = useCallback((command: string) => me.commands.some((c) => c.name === command), [me.commands]);

  const ctxFor = useCallback(
    (text: string): PaletteContext => {
      const navigate = (path: string) => void nav({ href: `${base}${path}` });
      const openEntity = (id: string, module?: string): void => {
        const e = store.visible().get(id);
        // A core hit that is not in the store (a message of a lazy page not read yet, M1): read it by id to learn the
        // module that shows it (`data.parentModule` — a channel's message → the messenger), then open it there.
        if (!e && (!module || module === 'core')) {
          void store
            .http<{ entity: { module: string; data: Record<string, unknown> } }>('GET', `/v1/entities/${id}`)
            .then((x) => {
              const owner = ownerModuleOf(x.entity);
              if (owner && modules[owner]) openEntity(id, owner);
            })
            .catch(() => undefined);
          return;
        }
        // A file (ADR 0016 §1) opens where it is attached: its parent, in the parent's module.
        const file = e?.type === FILE_TYPE ? (e.data as unknown as FileData) : null;
        const target = file ? file.parentId : id;
        const m = file ? file.parentModule : (ownerModuleOf(e) ?? (module !== 'core' ? module : undefined));
        if (!m || !modules[m]) return;
        // The module may give the object its own address (ADR 0017 §3); otherwise the shell opens the module's screen.
        const root = `${base}/m/${m}`;
        let moved = false;
        modules[m].openEntity?.(target, {
          navigate: (sub, o) => {
            moved = true;
            void nav({ href: moduleHref(root, sub), replace: o?.replace });
          },
          href: (sub) => moduleHref(root, sub),
        });
        if (!moved && location.pathname !== root && !location.pathname.startsWith(`${root}/`)) navigate(`/m/${m}`);
      };
      return {
        query: text,
        execute: (command, input) => void store.run(command, input),
        can,
        navigate,
        openModule: (m) => navigate(`/m/${m}`),
        openEntity,
        entities: (type) => store.entitiesOf(type),
      };
    },
    [nav, base, store, can, modules],
  );

  /** Every item for a query: the shell's navigation, the modules' contributions, parameterless manifest commands. */
  const itemsFor = useCallback(
    (text: string): PaletteItem[] => {
      const ctx = ctxFor(text);
      const several = accounts.length > 1;
      const navigation: PaletteItem[] = [
        ...Object.values(modules).map((m): PaletteItem => ({ id: `nav.module.${m.name}`, title: m.title, group: 'navigation', icon: m.icon, hint: 'Module', keywords: [m.name], run: (c) => c.openModule(m.name) })),
        { id: 'nav.settings', title: 'Space settings', group: 'navigation', icon: 'settings', hint: 'Space', keywords: ['settings', 'domain', 'join', 'requests', 'members', 'team', 'personal'], run: (c) => c.navigate('/settings') },
        ...(me.role !== 'guest' && !me.demo ? [{ id: 'nav.tokens', title: 'API tokens and MCP', group: 'navigation', icon: 'key', hint: 'You', keywords: ['mcp', 'api', 'token', 'claude', 'cursor', 'agent'], run: (c) => c.navigate('/settings/tokens') } satisfies PaletteItem] : []),
        ...(me.role === 'owner' || me.role === 'admin' ? [{ id: 'nav.webhooks', title: 'Webhooks', group: 'navigation', icon: 'webhook', hint: 'Space', keywords: ['webhook', 'integration', 'slack', 'api', 'events'], run: (c) => c.navigate('/settings/webhooks') } satisfies PaletteItem] : []),
        ...(me.tenant.kind === 'team' ? [{ id: 'nav.members', title: 'Members', group: 'navigation', icon: 'users', hint: 'Space', keywords: ['people', 'invite', 'team', 'settings'], run: (c) => c.navigate('/settings/members') } satisfies PaletteItem] : []),
        { id: 'nav.dev', title: 'API · metrics', group: 'navigation', icon: 'activity', hint: 'Space', keywords: ['openapi', 'developer', 'sync'], run: (c) => c.navigate('/dev') },
        ...accounts.flatMap((a) =>
          a.spaces
            .filter((s) => s.slug !== slug)
            .map((s): PaletteItem => ({ id: `nav.space.${a.account.id}.${s.slug}`, title: `Switch to ${s.name}`, group: 'navigation', icon: 'switch', hint: several ? a.account.email : 'Space', keywords: ['space', 'switch', s.slug], run: () => void openSpace(s.slug, a.account.id) })),
        ),
      ];
      const contributed = Object.values(modules).flatMap((m) => {
        try {
          return m.palette?.(ctx) ?? [];
        } catch (e) {
          console.error(`[palette] ${m.name}`, e);
          return [];
        }
      });
      const mac = isMac();
      const people = me.members.map(
        (m): PaletteItem => ({ id: `person.${m.id}`, title: m.name, group: 'people', icon: 'at', hint: m.id === me.account.id ? 'You' : m.role, keywords: [m.email, m.role, 'person', 'profile'], run: (c) => c.navigate(personPath(m.id)) }),
      );
      const active = wsState.layouts.find((l) => l.id === wsState.activeLayoutId);
      const saveAs = /^save\s+(?:(?:the\s+)?layout\s+)?(?:as\s+)?(.+)$/i.exec(text.trim())?.[1]?.trim();
      const layoutName = saveAs && saveAs.toLowerCase() !== 'layout' ? saveAs : undefined;
      const w = (id: string, title: string, run: () => void, hint?: string, keywords: string[] = []): PaletteItem => ({ id: `ws.${id}`, title, group: 'workspace', hint, keywords: ['pane', 'layout', ...keywords], run });
      const workspace: PaletteItem[] = [
        ...wsState.layouts.map((l) => w(`layout.${l.id}`, `Switch to layout “${l.name}”`, () => ws.switchLayout(l.id), 'Layout', [l.name])),
        ...(active ? [w('layout.update', `Update layout “${active.name}” with this one`, () => ws.overwriteLayout(active.id), 'Layout', ['overwrite', 'save'])] : []),
        // “save layout Focus” / “save Focus” → a named layout of what is on screen now
        ...(layoutName ? [{ ...w('layout.save', `Save layout as “${layoutName}”`, () => void ws.saveLayoutAs(layoutName), 'Layout', ['save']), fromQuery: true }] : []),
        w('split', 'Split the pane to the right', () => void ws.split(), mac ? '⌘\\' : 'Ctrl+\\', ['split']),
        w('fullview', wsState.fullViewPaneId ? 'Exit full view' : 'Full view of this pane', () => ws.toggleFullView(), mac ? '⌘⇧↵' : 'Ctrl+Shift+↵', ['maximize', 'focus']),
        w('close-tab', 'Close tab', () => ws.closeTab(), '⌥W', ['tab']),
        w('reopen-tab', 'Reopen closed tab', () => ws.reopenClosedTab(), '⌥⇧T', ['tab']),
        w('reset', 'Reset layout', () => resetLayout(ws), undefined, ['one pane']),
        w('sidebar', ui.prefs.sidebar ? 'Hide the sidebar' : 'Show the sidebar', ui.toggleSidebar, mac ? '⌘.' : 'Ctrl+.', ['sidebar', 'navigation']),
        w('theme', ui.prefs.theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme', ui.toggleTheme, 'Theme', ['theme', 'dark', 'light', 'appearance']),
        w('density', ui.prefs.density === 'compact' ? 'Comfortable density' : 'Compact density', ui.toggleDensity, 'Density', ['density', 'rows', 'compact', 'comfortable']),
        w('shortcuts', 'Keyboard shortcuts', () => ui.setShortcutsOpen(true), '?', ['keys', 'help', 'hotkeys']),
      ];
      const generic = me.commands
        .filter((c) => !c.needsInput && modules[c.module] && !contributed.some((i) => i.command === c.name))
        .map((c): PaletteItem => ({ id: `cmd.${c.name}`, title: c.description, group: 'commands', hint: modules[c.module]?.title, command: c.name, run: (x) => x.execute(c.name, {}) }));
      // Only what the caller's role may run; the server checks again on execute.
      return [...navigation, ...people, ...workspace, ...contributed, ...generic].filter((i) => !i.command || can(i.command));
    },
    [ctxFor, accounts, modules, me.tenant.kind, me.role, me.demo, me.commands, me.members, me.account.id, slug, openSpace, can, ws, wsState, ui],
  );

  const rows = useMemo((): Row[] => {
    const ctx = ctxFor(q);
    const items = itemsFor(q);
    const itemRow = (i: PaletteItem): Row => ({
      key: `item:${i.id}`,
      group: i.group,
      title: i.title,
      hint: i.hint,
      icon: i.icon,
      remember: i.fromQuery ? null : { kind: 'item', id: i.id, title: i.title, group: i.group },
      run: () => void i.run(ctx),
    });
    const entityRow = (h: Pick<SearchHit, 'id' | 'module' | 'type' | 'title'> & { snippet?: string | null }, group: PaletteGroup): Row => ({
      key: `${group}:${h.id}`,
      group,
      title: h.title,
      snippet: h.snippet,
      icon: h.type === FILE_TYPE ? 'file' : modules[h.module]?.icon,
      hint: h.type === FILE_TYPE ? 'File' : (modules[h.module]?.title ?? h.module),
      remember: { kind: 'entity', id: h.id, module: h.module, type: h.type, title: h.title },
      run: () => ctx.openEntity(h.id, h.module),
    });

    if (!q) {
      const recentRows = recent.flatMap((r): Row[] => {
        if (r.kind === 'entity') {
          // Only what is still readable here and whose module is still enabled.
          const e = store.visible().get(r.id);
          const owner = e?.type === FILE_TYPE ? (e.data as unknown as FileData).parentModule : ownerModuleOf(e);
          return e && owner && modules[owner] ? [{ ...entityRow({ id: e.id, module: e.module, type: e.type, title: e.title }, 'recent') }] : [];
        }
        const it = items.find((i) => i.id === r.id && !i.fromQuery);
        return it ? [{ ...itemRow(it), key: `recent:${it.id}`, group: 'recent' }] : [];
      });
      // people and the workspace's actions show when typed for (and in Recent) — an empty palette stays short
      return [...recentRows, ...items.filter((i) => !i.fromQuery && i.group !== 'people' && i.group !== 'workspace').map(itemRow)];
    }

    const ranked = (group: PaletteItem['group']) =>
      items
        .filter((i) => i.group === group)
        .map((i) => ({ i, s: i.fromQuery ? 0.5 : matchScore(q, i) }))
        .filter((x) => x.s > 0)
        .toSorted((a, b) => b.s - a.s)
        .map((x) => itemRow(x.i));
    const found = hits && hits.q === q ? hits.results.map((h) => entityRow(h, 'search')) : [];
    const ai: Row | null = askAi ? { key: 'ai:ask', group: 'ai', title: `Ask AI: ${q}`, icon: 'ai', hint: 'AI', remember: null, run: () => askAi(q) } : null;
    return [...ranked('navigation'), ...ranked('people'), ...found, ...ranked('workspace'), ...ranked('commands'), ...(ai ? [ai] : [])];
  }, [q, recent, hits, itemsFor, ctxFor, modules, store, askAi]);

  const active = rows.find((r) => r.key === activeKey) ?? rows[0];

  useEffect(() => {
    if (active) listRef.current?.querySelector(`[data-key="${CSS.escape(active.key)}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const runRow = (r: Row) => {
    if (r.remember) setRecent(pushRecent(me.account.id, me.tenant.id, r.remember));
    onClose(); // focus returns first; an item that navigates or opens an entity moves it afterwards
    r.run();
  };

  const move = (d: 1 | -1) => {
    if (!rows.length) return;
    const i = active ? rows.indexOf(active) : -1;
    setActiveKey(rows[(i + d + rows.length) % rows.length]!.key);
  };

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === 'ArrowDown' || (e.key === 'n' && e.ctrlKey)) {
      e.preventDefault();
      move(1);
    } else if (e.key === 'ArrowUp' || (e.key === 'p' && e.ctrlKey)) {
      e.preventDefault();
      move(-1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (active && !e.nativeEvent.isComposing) runRow(active);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === 'Tab') {
      e.preventDefault(); // the palette keeps the focus until it closes
    }
  };

  let lastGroup: PaletteGroup | null = null;
  const listId = 'koles-palette-list';
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-zinc-900/20 px-4 pt-[14vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()} data-testid="palette-backdrop">
      <div role="dialog" aria-modal="true" aria-label="Command palette" className="w-full max-w-xl overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl" data-testid="palette" onKeyDown={onKeyDown}>
        <div className="flex items-center gap-2 border-b border-zinc-100 px-3.5">
          <Icon name="command" size={16} className="text-zinc-400" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveKey(null); // a new query starts at the top
            }}
            placeholder={askAi ? 'Search, go to, run a command, or ask AI…' : 'Search, go to, or run a command…'}
            className="h-11 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-zinc-400"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={active ? `palette-${active.key}` : undefined}
            aria-autocomplete="list"
            data-testid="palette-input"
            spellCheck={false}
            autoComplete="off"
          />
          {inFlight === q && q.length >= SEARCH_MIN_CHARS && (
            <span className="text-[11px] text-zinc-400" data-testid="palette-searching">
              searching…
            </span>
          )}
        </div>
        <div ref={listRef} id={listId} role="listbox" aria-label="Results" className="max-h-[52vh] overflow-y-auto py-1">
          {rows.map((r) => {
            const header = r.group !== lastGroup;
            lastGroup = r.group;
            const isActive = r === active;
            return (
              <div key={r.key}>
                {header && <div className="px-3.5 pt-2 pb-1 text-[11px] font-medium tracking-wide text-zinc-400 uppercase">{PALETTE_GROUPS[r.group]}</div>}
                <div
                  id={`palette-${r.key}`}
                  role="option"
                  aria-selected={isActive}
                  data-key={r.key}
                  data-group={r.group}
                  data-active={isActive || undefined}
                  data-testid="palette-item"
                  onMouseMove={() => r !== active && setActiveKey(r.key)}
                  onMouseDown={(e) => e.preventDefault()} // keep focus in the input
                  onClick={() => runRow(r)}
                  className={`mx-1.5 flex cursor-default items-center gap-2.5 rounded-md px-2 py-1.5 text-sm ${isActive ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-700'}`}
                >
                  <span className="flex w-4 shrink-0 justify-center text-zinc-400">{r.icon ? <Icon name={r.icon} size={15} /> : '·'}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate" data-testid="palette-item-title">
                      {r.title}
                    </span>
                    {r.snippet && <span className="block truncate text-xs text-zinc-400">{r.snippet}</span>}
                  </span>
                  {r.hint && <span className="shrink-0 truncate text-[11px] text-zinc-400">{r.hint}</span>}
                </div>
              </div>
            );
          })}
          {!rows.length && <div className="px-3.5 py-6 text-center text-sm text-zinc-400">Nothing here</div>}
        </div>
        <div className="flex items-center gap-3 border-t border-zinc-100 px-3.5 py-1.5 text-[11px] text-zinc-400">
          <span>↑↓ move</span>
          <span>↵ run</span>
          <span>esc close</span>
          <span className="ml-auto">{isMac() ? '⌘K' : 'Ctrl+K'}</span>
        </div>
      </div>
    </div>
  );
}
