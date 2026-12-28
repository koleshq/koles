/**
 * How the Gantt is drawn for this person on this device (L5c; prototype tasks/Gantt.tsx usePrefs): weekends on the
 * axis, what colours the bars, the names column width, the zoom, the dates under the names, the critical path, “Move
 * dependents” (off by default — D2) and whether a kept plan is drawn. localStorage, like the calendar's settings.
 */
import { signal } from '../model.ts';

export type ColourBy = 'status' | 'project' | 'assignee';
export interface GanttPrefs {
  weekends: boolean;
  colourBy: ColourBy;
  /** the names column as dragged; null = as wide as the names need */
  labelW: number | null;
  /** the time axis stretched (>1) or squeezed (<1) from fitting the pane */
  zoom: number;
  dates: boolean;
  critical: boolean;
  /** Move dependents: dragging a task later moves what waits on it (an explicit choice, never automatic — D2) */
  shiftDeps: boolean;
  baseline: boolean;
}
const KEY = 'koles.tasks.gantt';
export const GANTT_DEFAULTS: GanttPrefs = { weekends: false, colourBy: 'status', labelW: null, zoom: 1, dates: true, critical: false, shiftDeps: false, baseline: true };

function load(): GanttPrefs {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<GanttPrefs>;
    return { ...GANTT_DEFAULTS, ...v };
  } catch {
    return GANTT_DEFAULTS;
  }
}

export const ganttPrefs = signal<GanttPrefs>(typeof localStorage === 'undefined' ? GANTT_DEFAULTS : load());

/** `persist: false` — a live change while dragging the axis (written once on release). */
export function setGanttPrefs(p: Partial<GanttPrefs>, persist = true) {
  ganttPrefs.set((cur) => ({ ...cur, ...p }));
  if (!persist) return;
  try {
    localStorage.setItem(KEY, JSON.stringify(ganttPrefs.get()));
  } catch {
    /* private mode: kept for the session */
  }
}

/**
 * A cycle drawn on the axis (the development mode of L5d feeds them; plan §3 “полосы циклов”): a band in the header
 * between the dates and the pills, every other cycle tinted in the chart. `end` — its last day, inclusive.
 */
export interface GanttCycle {
  id: string;
  number: number;
  name: string;
  start: string;
  end: string;
  goal?: string | null;
  /** the running one is highlighted */
  current?: boolean;
  /** click on its band (the cycle page) */
  onOpen?: () => void;
}
