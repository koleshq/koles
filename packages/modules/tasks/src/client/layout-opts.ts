/**
 * How a board / calendar is drawn (L5b-3): density, card colour, collapsed columns, the Cancelled column, the calendar
 * mode — `BoardOpts`, the `board` jsonb of a saved view. A project keeps them on this device (localStorage, per
 * project); a saved view starts from what it saved, a change here is kept locally and makes the view “Modified” until
 * “Update view” writes it (or Reset drops it). Also: the drop targets of board / calendar drags and the keyboard hook a
 * layout view installs on the module's screen (←/→ between columns, M / W / D …).
 */
import type { DragEndEvent } from '@dnd-kit/core';
import { boardOpts, type BoardOpts } from '../shared.ts';
import { signal, type Signal } from './model.ts';

const KEY = (scope: string) => `koles.tasks.layout:${scope}`;
const stores = new Map<string, Signal<BoardOpts | null>>();

function read(scope: string): BoardOpts | null {
  try {
    const raw = localStorage.getItem(KEY(scope));
    if (!raw) return null;
    const r = boardOpts.safeParse(JSON.parse(raw));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

function store(scope: string): Signal<BoardOpts | null> {
  let s = stores.get(scope);
  if (!s) {
    s = signal<BoardOpts | null>(read(scope));
    stores.set(scope, s);
  }
  return s;
}

function write(scope: string, v: BoardOpts | null) {
  store(scope).set(v);
  try {
    if (v) localStorage.setItem(KEY(scope), JSON.stringify(v));
    else localStorage.removeItem(KEY(scope));
  } catch {
    /* private mode: kept for the session */
  }
}

/** Without defaults and empty parts, arrays sorted — two equal options compare equal. */
export function normalizeOpts(o: BoardOpts | null | undefined): BoardOpts {
  const out: BoardOpts = {};
  if (o?.lanes?.length) out.lanes = [...o.lanes];
  if (o?.density && o.density !== 'cards') out.density = o.density;
  if (o?.color && o.color !== 'none') out.color = o.color;
  if (o?.collapsed?.length) out.collapsed = [...new Set(o.collapsed)].toSorted();
  if (o?.closedLanes?.length) out.closedLanes = [...new Set(o.closedLanes)].toSorted();
  if (o?.showCancelled) out.showCancelled = true;
  if (o?.calendar && o.calendar !== 'month') out.calendar = o.calendar;
  return out;
}
export const sameOpts = (a: BoardOpts | null | undefined, b: BoardOpts | null | undefined) => JSON.stringify(normalizeOpts(a)) === JSON.stringify(normalizeOpts(b));

export interface LayoutOpts {
  opts: BoardOpts;
  set: (patch: Partial<BoardOpts>) => void;
  /** a saved view: what differs from what it saved */
  modified: boolean;
  /** drop the local changes (after “Update view”, or Reset) */
  reset: () => void;
}

/** The options of a project (`base` = null) or a saved view (`base` = its `board`). */
export function useLayoutOpts(scope: string, base: BoardOpts | null | undefined, isView: boolean): LayoutOpts {
  const s = store(scope);
  const local = s.use();
  const opts = normalizeOpts(local ?? base ?? {});
  return {
    opts,
    set: (patch) => write(scope, normalizeOpts({ ...opts, ...patch })),
    modified: isView && local !== null && !sameOpts(local, base),
    reset: () => write(scope, null),
  };
}

/* ------------------------------------------------------------------ drags of the board and the calendar */

/** What a card / calendar chip tells the drag handler (the screen's DndContext). */
export interface CardDrag {
  kind: 'card';
  taskId: string;
  /** a calendar bar: the day it was grabbed on */
  grabDay?: string | null;
  /** a calendar block of the hours grid */
  timed?: boolean;
}

/**
 * A drop target of a layout view. The screen's DndContext calls `onDrop` with the dragged task; `prio` — which target
 * wins when several are under the pointer (a card over its column: 2 over 1).
 */
export interface DropZone {
  kind: 'drop';
  prio: number;
  onDrop: (taskId: string, e: DragEndEvent) => void;
}

/* Keys a layout view handles itself: `ScreenState.layoutKeys` (model.ts) — one per pane. */
