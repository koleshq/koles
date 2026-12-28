/**
 * The tasks module's screen: the routes under `/m/tasks/…` (read through `useModulePath`, ADR 0017 §3), and everything
 * shared by the screens — selection and keyboard, pickers, the bulk bar, drag and drop, quick add (reminders —
 * `./reminders.tsx`, the module's `background`). Its navigation (Today, Upcoming, My tasks, projects, saved views, Trash,
 * Templates) is the module's sidebar, drawn by the shell (`./nav.tsx`, W2); its keys are listed by the shell's `?` window.
 *
 * Routes: `` and `today` → Today · `upcoming` · `mine` · `trash` · `templates` · `p/KEY/<layout>` (list by default) ·
 * `v/<viewId>` · `t/KEY` (the task; old keys and ids resolve) · `cycle/<id>` (a cycle's page, L5d-2). Adding a screen = a
 * case in `route()` + `Body`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { closestCenter, DndContext, DragOverlay, PointerSensor, pointerWithin, useSensor, useSensors, type CollisionDetection, type DragEndEvent, type DragStartEvent } from '@dnd-kit/core';
import { useAiEnabled, useModulePath, usePaneFocused, useShortcut, useShortcutDocs } from '@koles/client';
import { quickDefaults, type QuickDefaults } from '../domain/defaults.ts';
import { rankForMove, shortDay } from '../domain/screens.ts';
import { LAYOUTS, type Layout } from '../shared.ts';
import { say, useActions, useGroupUndoKey } from './actions.ts';
import { BulkBar, ModuleToasts } from './bulk.tsx';
import { PICKER_KEYS, SHIFT_PICKER_KEYS, SHORTCUTS, SINGLE } from './keys.ts';
import type { CardDrag, DropZone } from './layout-opts.ts';
import { ListCtx, type ListCtxValue, type RowDrag } from './list.tsx';
import { activeScreen, breakdownRequest, newScreenState, pickerRequest, projectDialogRequest, quickAddRequest, ScreenCtx, screenActions, templateRequest, useTasksData, type PickerKind, type Task, type TasksData } from './model.ts';
import { TaskPicker, type PickerState } from './pickers.tsx';
import { ProjectDialog } from './project-dialog.tsx';
import { ListScreen } from './project.tsx';
import { QuickAddDialog, templateOverrides } from './quick-add.tsx';
import { MineScreen, TemplatesScreen, TodayScreen, TrashScreen, UpcomingScreen } from './screens.tsx';
import { copyLink, findTask, TaskView } from './task-view.tsx';
import { CyclePage } from './cycle/cycle-page.tsx';
import { focusedCycle } from './cycle/parts.tsx';

type Route =
  | { kind: 'today' | 'upcoming' | 'mine' | 'trash' | 'templates' }
  | { kind: 'project'; key: string; layout: Layout }
  | { kind: 'view'; id: string }
  /** `t/KEY/discussion` — its Discussion tab (T1) */
  | { kind: 'task'; key: string; tab?: 'discussion' }
  /** `cycle/<id>/discussion` — its Retro & discussion tab (T1) */
  | { kind: 'cycle'; id: string; tab?: 'discussion' }
  /** a subpath this module does not know: Today, with a note (an old or mistyped link still lands somewhere useful) */
  | { kind: 'unknown'; path: string };

export function route(segments: string[]): Route {
  const [a, b, c] = segments;
  if (!a || a === 'today') return { kind: 'today' };
  if (a === 'upcoming' || a === 'mine' || a === 'trash' || a === 'templates') return { kind: a };
  if (a === 'p' && b) return { kind: 'project', key: b.toUpperCase(), layout: (LAYOUTS as readonly string[]).includes(c ?? '') ? (c as Layout) : 'list' };
  if (a === 'v' && b) return { kind: 'view', id: b };
  if (a === 't' && b) return c === 'discussion' ? { kind: 'task', key: b, tab: 'discussion' } : { kind: 'task', key: b };
  if (a === 'cycle' && b) return c === 'discussion' ? { kind: 'cycle', id: b, tab: 'discussion' } : { kind: 'cycle', id: b };
  return { kind: 'unknown', path: segments.join('/') };
}

/** A row's sortable id is its task id, or unique per group when a task shows twice (grouped by label). */
/** Whether `{x, y}` is inside every scrolling / clipping ancestor of `el` (the part of a target that is actually shown). */
function visibleAt(el: HTMLElement, { x, y }: { x: number; y: number }): boolean {
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const s = getComputedStyle(p);
    if (s.overflowX === 'visible' && s.overflowY === 'visible') continue;
    const r = p.getBoundingClientRect();
    if (x < r.left || x > r.right || y < r.top || y > r.bottom) return false;
  }
  return true;
}
const taskOf = (x: { id: string | number; data: { current?: unknown } }) => (x.data.current as RowDrag | undefined)?.taskId ?? String(x.id);
const openQuick = () => quickAddRequest.set((q) => ({ n: (q?.n ?? 0) + 1 }));
const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);

export function TasksApp() {
  const path = useModulePath();
  const data = useTasksData();
  const actions = useActions(data);
  useGroupUndoKey();
  const r = useMemo(() => route(path.segments), [path.segments]);
  const routeKey = path.segments.slice(0, 2).join('/');
  const box = useRef<HTMLDivElement>(null);

  /*
   * This screen's own state (ADR 0018 §7): the screen may be open in two panes — each keeps its selection, cursor and
   * layout keys; the keys act in the focused pane only, and the palette's requests go to the focused pane's screen.
   */
  const screen = useMemo(() => newScreenState(), []);
  const { selection, layoutKeys, rowDrags } = screen;
  const focused = usePaneFocused();
  useEffect(() => {
    if (focused) activeScreen.set(screen);
  }, [focused, screen]);
  useEffect(() => () => activeScreen.set((cur) => (cur === screen ? null : cur)), [screen]);
  const clear = useCallback(() => selection.set((s) => ({ ...s, ids: new Set() })), [selection]);

  /* ---------------- selection + cursor ---------------- */
  const sel = selection.use();
  const [renaming, setRenaming] = useState<string | null>(null);
  const [picker, setPicker] = useState<PickerState | null>(null);
  const [dragging, setDragging] = useState<Task | null>(null);
  const anchorId = useRef<string | null>(null);

  // another screen: nothing stays selected
  useEffect(() => {
    selection.set({ ids: new Set(), cursor: null });
    // eslint-disable-next-line react/set-state-in-effect -- a picker of the previous screen has no rows left to act on
    setPicker(null);
    anchorId.current = null;
  }, [routeKey, selection]);

  const order = useCallback(() => [...(box.current?.querySelectorAll<HTMLElement>('[data-task-row]') ?? [])].map((el) => el.dataset.taskRow!), []);
  // selected rows that left the screen (done and hidden, trashed, moved away — here or by someone else) leave the selection
  useEffect(() => {
    const shown = new Set(order());
    const keep = [...sel.ids].filter((id) => shown.has(id));
    const cursor = sel.cursor && (shown.has(sel.cursor) || r.kind === 'task') ? sel.cursor : null;
    if (keep.length !== sel.ids.size || cursor !== sel.cursor) selection.set({ ids: new Set(keep), cursor });
  });
  const rowEl = (id: string) => box.current?.querySelector<HTMLElement>(`[data-task-row="${CSS.escape(id)}"]`) ?? null;
  const setCursor = useCallback((id: string | null) => {
    selection.set((s) => ({ ...s, cursor: id }));
    if (id) anchorId.current = id;
    if (!typing(document.activeElement)) box.current?.focus({ preventScroll: true });
  }, [selection]);
  const toggleSelect = useCallback(
    (id: string, range?: boolean) => {
      selection.set((s) => {
        const n = new Set(s.ids);
        if (range && anchorId.current) {
          const ids = order();
          const [a, b] = [ids.indexOf(anchorId.current), ids.indexOf(id)].toSorted((x, y) => x - y);
          if (a! >= 0 && b! >= 0) for (const x of ids.slice(a, b! + 1)) n.add(x);
        } else if (n.has(id)) n.delete(id);
        else n.add(id);
        return { ids: n, cursor: id };
      });
      anchorId.current = id;
      box.current?.focus({ preventScroll: true });
    },
    [order, selection],
  );
  const targets = useCallback(() => {
    const s = selection.get();
    return s.ids.size ? [...s.ids] : s.cursor ? [s.cursor] : r.kind === 'task' ? [findTask(data.tasks, r.key)?.id].filter((x): x is string => !!x) : [];
  }, [r, data.tasks, selection]);
  const openPicker = useCallback((kind: PickerKind, ids: string[], anchor: HTMLElement | null) => ids.length && setPicker({ kind, ids: SINGLE.has(kind) ? ids.slice(0, 1) : ids, anchor }), []);
  const openTask = useCallback((t: Task) => path.navigate(`t/${t.key || t.id}`), [path]);
  const openCycle = useCallback((id: string) => path.navigate(`cycle/${id}`), [path]);

  // the palette's actions on the selection / the open task
  const ai = useAiEnabled();
  const listRoute = r.kind === 'project' || r.kind === 'view';
  useEffect(() => {
    if (!focused) return undefined;
    screenActions.set({
      targets,
      done: (ids) => actions.toggleDone(ids),
      trash: (ids) => (actions.trash(ids), clear()),
      duplicate: (id) => actions.duplicate(id, (key) => path.navigate(`t/${key}`)),
      saveTemplate: (id) => {
        const t = data.byId.get(id);
        if (t) actions.saveTemplate(id, t.title);
      },
      breakdown: ai ? (id) => {
        const t = data.byId.get(id);
        if (!t) return;
        if (r.kind !== 'task' || findTask(data.tasks, r.key)?.id !== id) path.navigate(`t/${t.key || t.id}`);
        setTimeout(() => breakdownRequest.set((q) => ({ taskId: id, n: (q?.n ?? 0) + 1 })), 60);
      } : undefined,
      copyLink: (id) => {
        const t = data.byId.get(id);
        if (t) copyLink(`${location.origin}${path.href(`t/${t.key}`)}`, t.key);
      },
      canSaveView: listRoute,
    });
    return () => screenActions.set(null);
  }, [targets, actions, path, data, r, listRoute, focused, clear, ai]);
  const pr = pickerRequest.use();
  useEffect(() => {
    if (!pr || !focused) return;
    const ids = targets();
    const s = selection.get();
    // eslint-disable-next-line react/set-state-in-effect -- the palette asked (an outside signal) for a picker here
    openPicker(pr.kind, ids, (s.cursor && rowEl(s.cursor)) || rowEl(ids[0] ?? '') || null);
    pickerRequest.set(null);
  }, [pr, targets, openPicker, focused, selection]);
  // requests of the palette / Q / the nav's “+” — for the screen of the focused pane only
  const quickReq = quickAddRequest.use();
  const dialogReq = projectDialogRequest.use();
  const tplReqAll = templateRequest.use();
  const quick = focused ? quickReq : null;
  const dialog = focused ? dialogReq : null;
  const tplReq = focused ? tplReqAll : null;

  /*
   * ---------------- keyboard (prototype views/TasksView.tsx:153-193) ----------------
   * Through the core's registry (ADR 0018 §7, `useShortcut`, scope pane): only in the focused pane, never twice when two
   * panes show tasks. Not while the focus is in the module's sidebar (the shell draws it, W2 — as before: keys went to
   * the list only). `?` is the shell's window, which lists these keys (`useShortcutDocs`).
   */
  const onKey = (e: KeyboardEvent) => {
    if (typing(e.target) || e.altKey && !(e.key === 'ArrowUp' || e.key === 'ArrowDown')) return;
    if (e.target instanceof Element && e.target.closest('[data-module-sidebar]')) return;
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();
    const run = (fn: () => void) => {
      e.preventDefault();
      e.stopPropagation();
      fn();
    };
    // a board / calendar takes its own keys first (←/→ between columns, M / W / D, T …)
    const lk = layoutKeys.get();
    if (lk && !mod && lk(e)) return run(() => undefined);
    if (!mod && key === 'q' && !e.shiftKey) return run(openQuick);
    const ids = order();
    const s = selection.get();
    if (mod && key === 'a' && ids.length) return run(() => selection.set({ ids: new Set(ids), cursor: s.cursor ?? ids[0]! }));
    if (mod && !e.shiftKey && e.key === 'Enter' && r.kind === 'task') {
      const open = findTask(data.tasks, r.key);
      if (open) return run(() => actions.toggleDone([open.id]));
    }
    if (mod) return;
    const i = s.cursor ? ids.indexOf(s.cursor) : -1;
    const go = (n: number) => {
      const next = ids[Math.max(0, Math.min(ids.length - 1, n))];
      if (!next) return;
      if (e.shiftKey) {
        selection.set((x) => ({ ids: new Set([...x.ids, ...(x.cursor ? [x.cursor] : []), next]), cursor: next }));
        anchorId.current ??= s.cursor;
      } else selection.set((x) => ({ ...x, cursor: next }));
    };
    if (e.altKey && s.cursor) {
      const drag = rowEl(s.cursor) ? rowDrags.get(s.cursor) : undefined;
      if (!drag?.reorder) return;
      return run(() => {
        const at = drag.items.findIndex((x) => x.id === s.cursor) + (e.key === 'ArrowUp' ? -1 : 1);
        const rank = rankForMove(drag.items, s.cursor!, at);
        if (rank) actions.reorder(s.cursor!, rank);
      });
    }
    if (key === 'j' || e.key === 'ArrowDown') return run(() => go(i + 1));
    if (key === 'k' || e.key === 'ArrowUp') return run(() => go(i < 0 ? 0 : i - 1));
    if (e.key === 'Escape') {
      if (s.ids.size) return run(clear);
      if (r.kind === 'task') return run(() => history.back());
      if (s.cursor) return run(() => selection.set((x) => ({ ...x, cursor: null })));
      return;
    }
    const t = targets();
    if (!t.length) return;
    if (key === 'x' && s.cursor) return run(() => toggleSelect(s.cursor!));
    if (e.key === 'Enter' && s.cursor) return run(() => openTask(data.byId.get(s.cursor!)!));
    if (e.key === ' ') return run(() => actions.toggleDone(t));
    if (e.key === 'Backspace' || e.key === 'Delete') return run(() => (actions.trash(t), clear()));
    if (key === 'e' && (s.cursor || r.kind === 'task')) {
      // a board card / calendar chip has no title field: E opens the task, where E renames it
      const el = s.cursor ? rowEl(s.cursor) : null;
      if (el && el.dataset.testid !== 'task-row' && r.kind !== 'task') return run(() => openTask(data.byId.get(s.cursor!)!));
      return run(() => setRenaming(s.cursor ?? t[0]!));
    }
    const kind = e.shiftKey ? SHIFT_PICKER_KEYS[key] : PICKER_KEYS[key];
    if (kind) return run(() => openPicker(kind, t, rowEl(s.cursor ?? t[0]!) ?? box.current?.querySelector<HTMLElement>(`[data-testid="prop-${kind}"]`) ?? null));
  };

  useShortcut('*', onKey, { scope: 'pane' });
  useShortcutDocs('tasks', SHORTCUTS);

  /* ---------------- drag and drop (dnd-kit): a row within its list = rank, onto a day = When; board / calendar drop zones ---------------- */
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const collision: CollisionDetection = useCallback((args) => {
    // a target counts only where it is on screen: a board column scrolled out of the board (next to the Backlog panel) is not
    const within = pointerWithin(args).filter((c) => {
      const node = args.droppableContainers.find((d) => d.id === c.id)?.node.current;
      return !node || !args.pointerCoordinates || visibleAt(node, args.pointerCoordinates);
    });
    if (within.length) {
      // a row wins over its list's day; a card over its column (`DropZone.prio`)
      const prio = (c: (typeof within)[number]) => {
        const d = c.data?.droppableContainer?.data.current as RowDrag | DropZone | undefined;
        return d?.kind === 'row' ? 2 : d?.kind === 'drop' ? d.prio : 0;
      };
      const best = Math.max(...within.map(prio));
      return within.filter((c) => prio(c) === best);
    }
    // a board card / calendar chip dropped outside every target changes nothing
    if ((args.active.data.current as CardDrag | undefined)?.kind === 'card') return [];
    return closestCenter(args);
  }, []);
  const onDragStart = (e: DragStartEvent) => {
    const t = data.byId.get(taskOf(e.active));
    setDragging(t ?? null);
  };
  const onDragEnd = (e: DragEndEvent) => {
    setDragging(null);
    const id = taskOf(e.active);
    const from = e.active.data.current as RowDrag | undefined;
    const zone = e.over?.data.current as DropZone | undefined;
    if (zone?.kind === 'drop') return zone.onDrop(id, e);
    const over = e.over?.data.current as (RowDrag | { kind: 'day'; day: string }) | undefined;
    if (!over || !from) return;
    const task = data.byId.get(id);
    if (!task) return;
    const day = over.day;
    if (day && day !== from.day) {
      if (task.startOn !== day) actions.setWhen([id], day, task.startTime, shortDay(day, data.today));
      return;
    }
    // grouped by cycle (L5d-2): a row dropped into another cycle's group is planned there — the selection with it, one batch
    if (over.kind === 'row' && over.listId !== from.listId && from.cycleId !== undefined && over.cycleId !== undefined && (task.cycleId ?? null) !== (over.cycleId ?? null)) {
      const s = selection.get();
      const ids = s.ids.has(id) && s.ids.size > 1 ? [...s.ids] : [id];
      const c = over.cycleId ? data.cycleById.get(over.cycleId) : null;
      return actions.setCycle(ids, c ? { id: c.id, number: c.number } : null);
    }
    if (over.kind === 'row' && over.listId !== from.listId && from.crossHint && over.listId.split(':').slice(0, 2).join(':') === from.listId.split(':').slice(0, 2).join(':')) return say(from.crossHint);
    const overId = taskOf(e.over!);
    if (over.kind !== 'row' || over.listId !== from.listId || !from.reorder || overId === id) return;
    const to = over.items.findIndex((x) => x.id === overId);
    const rank = rankForMove(over.items, id, to);
    if (rank) actions.reorder(id, rank);
  };

  const ctx: ListCtxValue = useMemo(
    () => ({ data, actions, selected: sel.ids, cursor: sel.cursor, setCursor, toggleSelect, renaming, setRenaming, openPicker, openTask, dragging: !!dragging, draggingId: dragging?.id ?? null, openCycle }),
    [data, actions, sel, setCursor, toggleSelect, renaming, openPicker, openTask, dragging, openCycle],
  );

  const project = r.kind === 'project' ? data.projectByKey.get(r.key) : undefined;
  const view = r.kind === 'view' ? data.views.find((v) => v.id === r.id) : undefined;
  // the palette's “New task from template”: applied with this screen's defaults, then opened
  useEffect(() => {
    if (!tplReq) return;
    templateRequest.set(null);
    const id = actions.applyTemplate(tplReq.templateId, templateOverrides(screenDefaults(r, data)));
    path.navigate(`t/${id}`);
  }, [tplReq, actions, r, data, path]);

  let body: ReactNode;
  switch (r.kind) {
    case 'today':
    case 'unknown':
      body = <TodayScreen />;
      break;
    case 'upcoming':
      body = <UpcomingScreen />;
      break;
    case 'mine':
      body = <MineScreen />;
      break;
    case 'trash':
      body = <TrashScreen />;
      break;
    case 'templates':
      body = <TemplatesScreen onUsed={(key) => key && path.navigate(`p/${key}/list`)} />;
      break;
    case 'project':
      body = project ? <ListScreen key={project.id} project={project} view={undefined} layout={r.layout} search={path.search} navigate={(sub, o) => path.navigate(sub, o)} onLayout={(l) => path.navigate(`p/${project.key}/${l}${location.search}`)} /> : <Missing what={`project ${r.key}`} />;
      break;
    case 'view':
      body = view ? <ListScreen key={view.id} project={undefined} view={view} layout={view.layout === 'list' ? 'list' : view.layout} search={path.search} navigate={(sub, o) => path.navigate(sub, o)} onLayout={() => undefined} /> : <Missing what="this saved view" />;
      break;
    case 'cycle':
      body = <CyclePage id={r.id} tab={r.tab ?? 'overview'} onProject={(key) => path.navigate(`p/${key}/cycle`)} />;
      break;
    case 'task':
      // an entity opened by id before the palette saw it may be a cycle (search → `openEntity`): its page
      if (data.cycleById.has(r.key)) {
        body = <CyclePage id={r.key} onProject={(key) => path.navigate(`p/${key}/cycle`)} />;
        break;
      }
      body = <TaskView keyRef={r.key} tab={r.tab ?? 'overview'} onResolved={(key) => path.navigate(`t/${key}${r.tab ? `/${r.tab}` : ''}`, { replace: true })} onBack={() => history.back()} />;
      break;
  }

  return (
    <ScreenCtx.Provider value={screen}>
      <ListCtx.Provider value={ctx}>
        <DndContext sensors={sensors} collisionDetection={collision} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={() => setDragging(null)}>
          <div className="flex h-full min-h-0 bg-white text-zinc-900">
            <div ref={box} tabIndex={-1} data-tasks-root className="relative flex min-w-0 flex-1 flex-col outline-none" data-route={r.kind}>
              {r.kind === 'unknown' && (
                <div className="border-b border-amber-100 bg-amber-50 px-4 py-1 text-[12px] text-amber-800" data-testid="tasks-unknown-path">
                  Nothing at “{r.path}” in Tasks — here is Today.
                </div>
              )}
              {body}
              {sel.ids.size > 1 && <BulkBar ids={[...sel.ids]} actions={actions} solo={data.people.length <= 1} onClear={clear} onPick={(kind, anchor) => openPicker(kind, [...sel.ids], anchor)} />}
              {picker && (
                <TaskPicker
                  state={picker}
                  data={data}
                  actions={actions}
                  onClose={() => {
                    setPicker(null);
                    box.current?.focus({ preventScroll: true });
                  }}
                />
              )}
              {quick && <QuickAddDialog defaults={screenDefaults(r, data, quick.day)} focus={project ? [project.id] : []} onClose={() => (quickAddRequest.set(null), box.current?.focus({ preventScroll: true }))} />}
              {dialog && (
                <ProjectDialog
                  key={`${dialog.id}:${dialog.n}`}
                  id={dialog.id}
                  onClose={() => (projectDialogRequest.set(null), box.current?.focus({ preventScroll: true }))}
                  onCreated={(key) => path.navigate(`p/${key}/list`)}
                />
              )}
            </div>
          </div>
          <DragOverlay dropAnimation={null}>
            {dragging && (
              <div className="flex h-8 max-w-sm items-center gap-2 rounded-md border border-copper-200 bg-white px-2 text-[13px] shadow-lg" data-testid="drag-overlay">
                <span className="font-mono text-[11px] text-zinc-400">{dragging.key}</span>
                <span className="truncate">{dragging.title}</span>
              </div>
            )}
          </DragOverlay>
        </DndContext>
        {focused && <ModuleToasts />}
      </ListCtx.Provider>
    </ScreenCtx.Provider>
  );
}

function Missing({ what }: { what: string }) {
  return <div className="flex flex-1 items-center justify-center p-10 text-[13px] text-zinc-500">Nothing at {what} — it may have been removed, or you may not have access to it.</div>;
}

/* ------------------------------------------------------------------ the screen's quick-add defaults (C6) */

/** What a new task gets on this screen (`domain/defaults.ts`): Q, a template from the palette. */
function screenDefaults(r: Route, data: TasksData, day?: string): QuickDefaults {
  const ctx = { today: data.today, me: data.me };
  switch (r.kind) {
    case 'today':
    case 'unknown':
      return quickDefaults({ kind: 'today' }, ctx);
    case 'upcoming':
      return quickDefaults({ kind: 'upcoming', day }, ctx);
    case 'mine':
      return quickDefaults({ kind: 'mine' }, ctx);
    case 'project': {
      const p = data.projectByKey.get(r.key);
      if (!p) return {};
      // the Cycle board (L5d-2): a task added there joins the cycle it shows (not a closed one)
      const c = r.layout === 'cycle' ? focusedCycle(p, data) : undefined;
      return { ...quickDefaults({ kind: 'project', projectId: p.id }, ctx), ...(c && !c.closedAt && { cycleId: c.id }) };
    }
    case 'cycle': {
      const c = data.cycleById.get(r.id);
      const p = c && data.projects.find((x) => x.development && x.cadenceId === c.cadenceId);
      return p ? { ...quickDefaults({ kind: 'project', projectId: p.id }, ctx), ...(!c.closedAt && { cycleId: c.id }) } : {};
    }
    case 'view': {
      const v = data.views.find((x) => x.id === r.id);
      return v ? quickDefaults({ kind: 'view', scope: v.scope, query: v.query }, ctx) : {};
    }
    case 'task': {
      const t = findTask(data.tasks, r.key);
      return quickDefaults({ kind: 'task', projectId: t?.projectId ?? null }, ctx);
    }
    default:
      return day ? quickDefaults({ kind: 'upcoming', day }, ctx) : quickDefaults({ kind: 'mine' }, ctx);
  }
}

