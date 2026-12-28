/**
 * Keyboard of the tasks module (prototype lib/keys.ts:105-116, views/TasksView.tsx:153-193) — one table for the handler,
 * the `?` cheat sheet and the palette hints. Development projects (L5d): C / T / N — cycle, type, story points.
 */
import type { PickerKind } from './model.ts';

export const mod = () => (typeof navigator !== 'undefined' && /mac/i.test(navigator.platform) ? '⌘' : 'Ctrl+');

/** Single keys that open a picker on the cursor row or the selection. */
export const PICKER_KEYS: Record<string, PickerKind> = {
  s: 'status',
  a: 'assignee',
  p: 'priority',
  l: 'labels',
  w: 'when',
  d: 'deadline',
  m: 'project',
  r: 'repeat',
  h: 'remind',
  b: 'dependency',
  c: 'cycle',
  t: 'type',
  n: 'estimate',
};
/** With ⇧. */
export const SHIFT_PICKER_KEYS: Record<string, PickerKind> = { p: 'parent' };
/** Pickers that work on one task at a time. */
export const SINGLE: ReadonlySet<PickerKind> = new Set(['repeat', 'remind', 'dependency', 'parent', 'epic']);

export const SHORTCUTS: Array<{ group: string; keys: string; label: string }> = [
  { group: 'Move', keys: 'J / K  ↑ / ↓', label: 'Move the cursor · with ⇧ extend the selection' },
  { group: 'Move', keys: 'X', label: 'Select the task under the cursor (⇧-click selects a range)' },
  { group: 'Move', keys: `${mod()}A`, label: 'Select every task in the list' },
  { group: 'Move', keys: 'Esc', label: 'Clear the selection, then the cursor' },
  { group: 'Move', keys: '⌥↑ / ⌥↓', label: 'Move the task up / down among its siblings (same as dragging)' },
  { group: 'Act', keys: '↵', label: 'Open the task' },
  { group: 'Act', keys: 'Space', label: 'Done / reopen (cursor or selection)' },
  { group: 'Act', keys: 'E', label: 'Rename in place (or double-click)' },
  { group: 'Act', keys: '⌫', label: 'Move to Trash' },
  { group: 'Act', keys: `${mod()}Z`, label: 'Undo the last change (a whole bulk action at once)' },
  { group: 'Act', keys: `${mod()}↵`, label: 'On a task’s page: done / reopen (Esc goes back)' },
  { group: 'Properties', keys: 'S A P L', label: 'Status · Assignee · Priority · Labels' },
  { group: 'Properties', keys: 'W D', label: 'When (the day you plan it) · Deadline' },
  { group: 'Properties', keys: 'M R H', label: 'Move to project · Repeat · Remind me' },
  { group: 'Properties', keys: 'B  ⇧P', label: 'Blocked by · Parent (make it a subtask)' },
  { group: 'Properties', keys: 'C T N', label: 'Development projects: Cycle · Type · Story points' },
  { group: 'Properties', keys: '1…9', label: 'In a picker: choose by number' },
  { group: 'Board', keys: '← / →  ↑ / ↓', label: 'Board: the next column / card (drag a card to change its status)' },
  { group: 'Calendar', keys: 'M / W / D', label: 'Calendar: month · week · day (with no task selected — else W / D pick When / Deadline)' },
  { group: 'Calendar', keys: '← / →  T', label: 'Calendar: previous / next period · today' },
  { group: 'Anywhere', keys: 'Q', label: 'New task (quick add: “thu at 3pm by fri @maria +label p1”)' },
  { group: 'Anywhere', keys: `${mod()}K`, label: 'Command palette: go to, new task, actions on the selection' },
  { group: 'Anywhere', keys: '?', label: 'This list' },
];
