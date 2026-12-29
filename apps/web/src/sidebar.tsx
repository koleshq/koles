/**
 * The module's sidebar (W2, prototype `components/Sidebar.tsx`): the sections a module declares
 * (`ClientModule.useSidebar()` → `SidebarSection[]` — tasks: Today, Upcoming, My tasks, Projects, Views, Trash,
 * Templates), drawn by the shell next to the module's screen in its pane. The shell owns the behaviour, the same for
 * every module:
 *
 *  - a row is a place in the module: a click goes there in this pane; ⌥-click / ⌥↵ — in a split on the right; a drag
 *    onto a pane (D39) — onto its edge (a split) or its centre (a new tab). The sidebar sits outside the module's own
 *    drag context, so the workspace receives the drop; a row that `accept`s a module's native drag (M4: a message onto a
 *    channel — forward it there) takes that drop itself;
 *  - the search field filters the rows (folded sections open while filtering; Esc clears);
 *  - ↑ / ↓ move between the rows; keys typed in the sidebar do not reach the module's screen (`data-module-sidebar`);
 *  - ⌘. hides / shows the sidebars (per account × device, `theme.tsx`); the density sets the row height;
 *  - the footer: the density switch; the modules of the space (owners and admins turn them on and off) — in the first
 *    sidebar of the workspace only (reading order), not once per pane.
 *
 * One sidebar per pane that shows the module: two panes of Tasks each navigate on their own (the URL follows the
 * focused one, W1).
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { Icon, panes, useAddressDrag, useRowDrop, useMe, useModulePath, usePane, useStore, useWorkspaceState, type ClientModule, type SidebarRow, type SidebarSection, type Workspace } from '@koles/client';
import { meReadAt, readClock } from './me-read.ts';
import { useUi } from './theme.tsx';

export function ModuleSidebar({ module: m, ws }: { module: ClientModule; ws: Workspace }) {
  const ui = useUi();
  if (!ui.prefs.sidebar || !m.useSidebar) return null;
  return <SidebarBody m={m} useSections={m.useSidebar} ws={ws} />;
}

/** Rows whose label holds the query (case-insensitive); a section left without rows goes. */
export function filterSections(sections: SidebarSection[], query: string): SidebarSection[] {
  const q = query.trim().toLowerCase();
  if (!q) return sections;
  return sections.map((s) => ({ ...s, rows: s.rows.filter((r) => r.label.toLowerCase().includes(q)) })).filter((s) => s.rows.length > 0);
}

function SidebarBody({ m, useSections, ws }: { m: ClientModule; useSections: () => SidebarSection[]; ws: Workspace }) {
  // the module's hook is fixed for this component's life: a tab of another module is another `ModuleTab` (keyed by module)
  // eslint-disable-next-line react/hooks
  const sections = useSections();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const list = useRef<HTMLElement>(null);
  const shown = useMemo(() => filterSections(sections, query), [sections, query]);
  const filtering = query.trim().length > 0;

  /** ↑ / ↓ between the rows (and from the search field into them). */
  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const rows = [...(list.current?.querySelectorAll<HTMLElement>('[data-sidebar-row]') ?? [])];
    if (!rows.length) return;
    e.preventDefault();
    const i = rows.indexOf(document.activeElement as HTMLElement);
    const next = e.key === 'ArrowDown' ? rows[Math.min(rows.length - 1, i + 1)] : rows[Math.max(0, i - 1)];
    next?.focus();
  };

  return (
    <aside className="flex w-(--sidebar-w) shrink-0 flex-col border-r border-line bg-subtle text-fg" data-module-sidebar={m.name} data-testid="module-sidebar" onKeyDown={onKeyDown}>
      <div className="flex h-10 shrink-0 items-center gap-1 px-3">
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold">{m.title}</span>
        <HideButton />
      </div>
      <div className="px-2 pb-1">
        <label className="flex h-7 items-center gap-1.5 rounded-md border border-line bg-bg px-2 text-[12.5px] text-muted focus-within:border-copper-300">
          <Icon name="search" size={14} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query) {
                e.stopPropagation();
                setQuery('');
              }
            }}
            placeholder={`Filter ${m.title.toLowerCase()}…`}
            aria-label={`Filter the ${m.title} sidebar`}
            className="min-w-0 flex-1 bg-transparent text-fg outline-none placeholder:text-faint"
            data-testid="sidebar-search"
            spellCheck={false}
          />
        </label>
      </div>
      <nav ref={list} className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2 pt-1" aria-label={m.title} data-testid={`${m.name}-nav`}>
        {shown.map((sec, i) => {
          const folded = !filtering && !!sec.fold && !(open[sec.id] ?? sec.fold === 'open');
          return (
            <div key={sec.id} className={i > 0 ? 'mt-3 flex flex-col gap-0.5' : 'flex flex-col gap-0.5'} data-sidebar-section={sec.id}>
              {sec.fold ? (
                <button
                  type="button"
                  onClick={() => setOpen((o) => ({ ...o, [sec.id]: folded }))}
                  className="flex h-6 items-center gap-1 px-2 text-left text-[11.5px] text-muted hover:text-fg"
                  aria-expanded={!folded}
                  data-testid={sec.toggleTestId}
                >
                  <span className={`inline-flex transition-transform ${folded ? '-rotate-90' : ''}`}><Icon name="chevronDown" size={12} /></span> {sec.title}
                </button>
              ) : (
                sec.title && (
                  <SectionHeading section={sec} module={m.name}>
                    <span className="flex-1">{sec.title}</span>
                    {sec.action && (
                      <button type="button" onClick={sec.action.run} className="rounded p-0.5 text-muted hover:bg-active hover:text-fg" aria-label={sec.action.label} title={sec.action.label} data-testid={sec.action.testId}>
                        {sec.action.icon}
                      </button>
                    )}
                  </SectionHeading>
                )
              )}
              {!folded && sec.rows.map((r, j) => <Row key={r.id} row={r} module={m.name} ws={ws} section={sec} index={j} />)}
            </div>
          );
        })}
        {filtering && !shown.length && (
          <div className="px-2 py-3 text-[12px] text-muted" data-testid="sidebar-no-match">
            Nothing matches “{query.trim()}”.
          </div>
        )}
      </nav>
      <Footer ws={ws} />
    </aside>
  );
}

/** A section's heading; a section that takes rows (`drop`) takes one dropped here at its end (M1). */
function SectionHeading({ section, module, children }: { section: SidebarSection; module: string; children: ReactNode }) {
  const { setNodeRef, isOver } = useRowDrop((a) => {
    if (a.row?.module === module) section.drop?.(a.row.id, null);
  }, !section.drop);
  return (
    <div ref={setNodeRef} className={`mb-0.5 flex items-center rounded px-2 text-[10.5px] font-semibold tracking-wide text-muted uppercase ${isOver ? 'bg-active' : ''}`} data-testid={`sidebar-section-${section.id}`}>
      {children}
    </div>
  );
}

/**
 * A row: a link to a place in the module — click, ⌥-click / ⌥↵ (a split), a drag into the workspace; in a section that
 * takes rows (`drop`, M1) a row dropped on it goes before it, and ⌥↑ / ⌥↓ move it within the section.
 */
function Row({ row: r, module, ws, section, index }: { row: SidebarRow; module: string; ws: Workspace; section: SidebarSection; index: number }) {
  const path = useModulePath();
  const address = `/m/${module}${r.sub ? `/${r.sub}` : ''}`;
  const { setNodeRef: dragRef, listeners } = useAddressDrag(address, r.label, { module, id: r.id });
  const { setNodeRef: dropRef, isOver } = useRowDrop((a) => {
    if (a.row?.module === module && a.row.id !== r.id) section.drop?.(a.row.id, r.id);
  }, !section.drop);
  const setRef = (el: HTMLAnchorElement | null) => {
    dragRef(el);
    dropRef(el);
  };
  // M4 (D39): what the module's screen drags natively (a message) and this row takes (`accept` — forward it here)
  const [taking, setTaking] = useState(false);
  const takes = (e: DragEvent) => !!r.accept && [...e.dataTransfer.types].includes(r.accept.type);
  const onNativeOver = (e: DragEvent) => {
    if (!takes(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!taking) setTaking(true);
  };
  const onNativeDrop = (e: DragEvent) => {
    setTaking(false);
    if (!takes(e)) return;
    const data = e.dataTransfer.getData(r.accept!.type);
    if (!data) return;
    e.preventDefault();
    r.accept!.drop(data);
  };
  const move = (by: -1 | 1) => {
    const rows = section.rows;
    const to = index + by;
    if (!section.drop || to < 0 || to >= rows.length) return;
    // before the row above, or before the one after the row below (the end)
    section.drop(r.id, by < 0 ? rows[to]!.id : (rows[to + 1]?.id ?? null));
  };
  return (
    <a
      ref={setRef}
      {...listeners}
      draggable={false}
      href={path.href(r.sub)}
      data-testid={r.testId}
      data-sidebar-row={r.id}
      data-taking={taking || undefined}
      title={taking ? r.accept?.label : undefined}
      aria-current={r.active ? 'page' : undefined}
      onDragOver={onNativeOver}
      onDragLeave={() => setTaking(false)}
      onDrop={onNativeDrop}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        if (e.altKey) ws.split(undefined, address);
        else path.navigate(r.sub);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.altKey) {
          e.preventDefault();
          ws.split(undefined, address);
        } else if (section.drop && e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
          e.preventDefault();
          e.stopPropagation();
          move(e.key === 'ArrowUp' ? -1 : 1);
        }
      }}
      className={`flex h-(--nav-row-h) shrink-0 items-center gap-2 rounded-md px-2 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${isOver ? 'ring-1 ring-accent/50' : ''} ${taking ? 'bg-accent/10 ring-2 ring-accent' : ''} ${r.active ? 'bg-active font-medium text-fg' : 'text-zinc-600 hover:bg-hover hover:text-fg'}`}
    >
      {r.icon !== undefined && <span className="flex w-4 justify-center text-muted">{r.icon}</span>}
      <span className={`min-w-0 flex-1 truncate ${r.unread ? 'font-semibold text-fg' : ''}`} data-unread={r.unread ? '' : undefined}>
        {r.label}
      </span>
      {taking && r.accept?.label ? <span className="shrink-0 text-[11px] font-medium text-accent">{r.accept.label}</span> : r.extra}
      {!!r.count && (
        <span className={`text-[11.5px] tabular-nums ${r.unread ? 'font-semibold text-fg' : 'text-muted'}`} title={r.countHint} data-testid={r.testId ? `${r.testId}-count` : undefined}>
          {r.count}
        </span>
      )}
    </a>
  );
}

function HideButton() {
  const ui = useUi();
  const mac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
  return (
    <button type="button" onClick={ui.toggleSidebar} className="flex h-6 w-6 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-fg" title={`Hide the sidebar (${mac ? '⌘.' : 'Ctrl+.'})`} aria-label="Hide the sidebar" data-testid="sidebar-hide">
      <Icon name="panel" size={16} />
    </button>
  );
}

/** The panes whose module sidebar is on screen now (the first of them in reading order carries the space's modules). */
const shown = new Set<string>();
const heard = new Set<() => void>();
let shownVersion = 0;
const changed = () => {
  shownVersion++;
  for (const l of heard) l();
};

/** Whether this sidebar is the first one of the workspace in reading order. */
function useFirstSidebar(workspace: Workspace): boolean {
  const pane = usePane();
  const ws = useWorkspaceState(workspace);
  const id = pane?.id ?? '';
  useEffect(() => {
    shown.add(id);
    changed();
    return () => {
      shown.delete(id);
      changed();
    };
  }, [id]);
  useSyncExternalStore(
    (l) => {
      heard.add(l);
      return () => void heard.delete(l);
    },
    () => shownVersion,
  );
  if (!pane) return true;
  return panes(ws.root).find((p) => shown.has(p.id))?.id === id;
}

/** The density; in the first sidebar, the space's modules (owners and admins switch them). */
function Footer({ ws }: { ws: Workspace }) {
  const ui = useUi();
  const me = useMe();
  const first = useFirstSidebar(ws);
  const manager = first && (me.role === 'owner' || me.role === 'admin');
  const [folded, setFolded] = useState(false);
  return (
    <div className="shrink-0 border-t border-line px-2 py-1.5 text-[12px]">
      {manager && (
        <div className="mb-1">
          <button type="button" onClick={() => setFolded((f) => !f)} className="flex h-6 w-full items-center gap-1 px-1 text-left text-[11.5px] text-muted hover:text-fg" aria-expanded={!folded}>
            <span className={`inline-flex ${folded ? '-rotate-90' : ''}`}><Icon name="chevronDown" size={12} /></span> Modules in this space
          </button>
          {!folded && <ModuleToggles testPrefix="toggle" />}
        </div>
      )}
      <button type="button" onClick={ui.toggleDensity} className="flex h-6 items-center gap-1.5 rounded-md px-1.5 text-[11.5px] text-muted hover:bg-hover hover:text-fg" title="Row height" data-testid="sidebar-density">
        <Icon name="rows" size={14} /> {ui.prefs.density === 'compact' ? 'Compact' : 'Comfortable'}
      </button>
    </div>
  );
}

/** A click not yet confirmed by a module set read after it (`performance.now()` times; `savedAt` once the PUT answered). */
interface Override {
  value: boolean;
  sentAt: number;
  savedAt?: number;
}

/**
 * The modules of the space — a checkbox each, for owners and admins. Optimistic like everything else: the box flips now,
 * the space's module set follows via resync (the server re-checks the role).
 */
export function ModuleToggles({ testPrefix }: { testPrefix: string }) {
  const me = useMe();
  const store = useStore();
  const [local, setLocal] = useState<Record<string, Override>>({});
  const [refused, setRefused] = useState<string | null>(null);
  // An override goes once the server's module set, read after the click, agrees with it (or, read after the write was
  // saved, says otherwise — someone else switched it since). Not on any change of the set: the resync started by an
  // earlier click can land after a later click and used to flip the box back for a moment (realtime.spec flake).
  const read = meReadAt(me);
  const settled = Object.keys(local).filter((name) => {
    const o = local[name]!;
    return (read > o.sentAt && me.enabled.includes(name) === o.value) || (o.savedAt !== undefined && read > o.savedAt);
  });
  if (settled.length) setLocal((l) => Object.fromEntries(Object.entries(l).filter(([name]) => !settled.includes(name))));
  const toggle = async (name: string, enabled: boolean) => {
    const sentAt = readClock();
    const mine = (o: Override | undefined) => o?.sentAt === sentAt;
    setRefused(null);
    setLocal((l) => ({ ...l, [name]: { value: enabled, sentAt } }));
    try {
      await store.http('PUT', `/v1/modules/${name}`, { enabled });
      const savedAt = readClock();
      setLocal((l) => (mine(l[name]) ? { ...l, [name]: { ...l[name]!, savedAt } } : l));
    } catch (e) {
      // refused (the role changed, a paid module without a license): the box shows the server's state again, and why
      setRefused((e as Error).message);
      setLocal((l) => (mine(l[name]) ? Object.fromEntries(Object.entries(l).filter(([n]) => n !== name)) : l));
    }
  };
  return (
    <div className="flex flex-col">
      {me.installed?.map((m) => (
        <label key={m.name} className="flex h-6 items-center gap-2 px-1 text-[12.5px]">
          <input type="checkbox" data-testid={`${testPrefix}-${m.name}`} checked={local[m.name]?.value ?? me.enabled.includes(m.name)} onChange={(e) => void toggle(m.name, e.target.checked)} className="accent-copper-600" />
          {m.title}
        </label>
      ))}
      {refused && (
        <p className="px-1 py-1 text-[12px] text-red-600" role="alert" data-testid={`${testPrefix}-error`}>
          {refused}
        </p>
      )}
    </div>
  );
}
