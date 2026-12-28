/**
 * The Gantt's stylesheet (L5c) — the prototype's styles/gantt.css, on the app's zinc / copper palette, both themes. Every row is
 * the same two-column grid (names, then the track), so a name can never drift out of line with its bar; the frame
 * scrolls both ways inside itself, the header sticks to its top and the names to its left. Rendered once by the view
 * as a `<style>`; class names are `g-*`, scoped under `.gantt`.
 */
export const GANTT_CSS = `
.gantt {
  --border: #e4e4e7; --bg: #fff; --bg-subtle: #fafafa; --bg-hover: #f4f4f5; --bg-active: #e4e4e7;
  --fg: #18181b; --fg-muted: #52525b; --fg-subtle: #a1a1aa; --accent: var(--color-copper-600); --accent-soft: var(--color-copper-100); --accent-softer: var(--color-copper-50);
  --accent-line: var(--color-copper-300); --danger: #dc2626; --warning: var(--color-amber-600);
  --font-mono: ui-monospace, SFMono-Regular, Menlo, monospace;
  display: flex; flex-direction: column; gap: 8px; min-width: 0; min-height: 0; flex: 1; padding: 6px 12px 12px;
}
[data-theme='dark'] .gantt {
  --border: var(--color-zinc-200); --bg: var(--color-white); --bg-subtle: var(--color-zinc-50); --bg-hover: var(--color-zinc-100); --bg-active: var(--color-zinc-300);
  --fg: var(--color-zinc-900); --fg-muted: var(--color-zinc-500); --fg-subtle: #8b8d98; --warning: var(--ink-amber);
}
.gantt .g-top { display: flex; align-items: center; justify-content: space-between; gap: 6px 16px; flex-wrap: wrap; }
.gantt .g-controls { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.gantt .g-seg { display: inline-flex; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
.gantt .g-seg button, .gantt .g-toggle {
  display: inline-flex; align-items: center; gap: 4px; height: 24px; border: none; background: transparent;
  color: var(--fg-muted); font: inherit; font-size: 12px; padding: 0 9px; cursor: pointer; white-space: nowrap;
}
.gantt .g-seg button + button { border-left: 1px solid var(--border); }
.gantt .g-seg button:hover, .gantt .g-toggle:hover { background: var(--bg-hover); color: var(--fg); }
.gantt .g-seg button.on { background: var(--bg-active); color: var(--fg); font-weight: 550; }
.gantt .g-toggle { border: 1px solid var(--border); border-radius: 6px; }
.gantt .g-toggle.on { border-color: var(--accent-line); color: var(--accent); background: var(--accent-softer); }
.gantt .g-sep { width: 1px; height: 16px; background: var(--border); margin: 0 2px; }
.gantt .g-count { font-size: 12px; color: var(--fg-subtle); margin-left: 4px; white-space: nowrap; }
.gantt .g-legend { display: flex; align-items: center; justify-content: flex-end; gap: 5px; flex-wrap: wrap; }
.gantt .g-key-pill {
  display: inline-flex; align-items: center; gap: 6px; height: 20px; padding: 0 8px; border: 1px solid var(--border);
  border-radius: 999px; color: var(--fg-muted); font-size: 11px; font-weight: 550; white-space: nowrap;
}
.gantt .g-key-pill i { width: 7px; height: 7px; border-radius: 50%; background: var(--dot, var(--accent)); display: block; }
.gantt .g-key-pill.milestone i { width: 8px; height: 8px; border-radius: 2px; transform: rotate(45deg); background: var(--danger); }
.gantt .g-key-pill.base i { width: 12px; height: 3px; border-radius: 2px; background: var(--fg-subtle); opacity: 0.6; }

.gantt .g-stage { position: relative; min-width: 0; min-height: 0; flex: 1; display: flex; }
.gantt .g-frame { flex: 1; min-width: 0; border: 1px solid var(--border); border-radius: 10px; overflow: auto; background: var(--bg); scrollbar-width: thin; overscroll-behavior: contain; outline: none; }
.gantt .g-lab-grip { position: absolute; top: 1px; bottom: 1px; left: calc(var(--lab) - 3px); width: 7px; z-index: 8; cursor: col-resize; touch-action: none; }
.gantt .g-lab-grip::after { content: ''; position: absolute; top: 0; bottom: 0; left: 3px; width: 1px; background: transparent; transition: background 0.12s; }
.gantt .g-lab-grip:hover::after, .gantt .g-lab-grip.dragging::after { background: var(--accent); width: 2px; left: 2px; }
.gantt .g-head .g-axis { cursor: ew-resize; user-select: none; touch-action: none; }
body.g-stretching, body.g-stretching * { cursor: ew-resize !important; user-select: none; }

.gantt .g-inner { width: max-content; min-width: 100%; }
.gantt .g-row { display: grid; grid-template-columns: var(--lab) var(--g-w); align-items: stretch; border-bottom: 1px solid var(--bg-hover); }
.gantt .g-task:hover, .gantt .g-task:hover .g-label { background: var(--bg-subtle); }
.gantt .g-task.cursor .g-label { background: var(--accent-softer); box-shadow: inset 2px 0 0 var(--accent); }
.gantt .g-task.selected, .gantt .g-task.selected .g-label { background: var(--accent-softer); }
.gantt .g-label {
  position: sticky; left: 0; z-index: 4; background: var(--bg); border-right: 1px solid var(--border);
  display: flex; flex-direction: column; justify-content: center; gap: 1px; padding: 0 12px; min-width: 0; cursor: pointer; user-select: none;
}
.gantt .g-title-line { display: flex; align-items: center; gap: 6px; min-width: 0; }
.gantt .g-fold { flex-shrink: 0; width: 14px; height: 14px; display: inline-flex; align-items: center; justify-content: center; border-radius: 3px; color: var(--fg-subtle); }
.gantt .g-fold:hover { background: var(--bg-active); color: var(--fg); }
.gantt .g-fold-pad { flex-shrink: 0; width: 14px; }
.gantt .g-key { flex-shrink: 0; font-family: var(--font-mono); font-size: 10.5px; color: var(--fg-subtle); }
.gantt .g-title { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; min-width: 0; font-size: 13px; line-height: 1.25; color: var(--fg); }
.gantt .g-one-line .g-title { -webkit-line-clamp: 1; }
.gantt .g-dates { font-size: 11px; line-height: 1.15; color: var(--fg-subtle); padding-left: 40px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.gantt .g-label.done .g-title { color: var(--fg-subtle); text-decoration: line-through; }
.gantt .g-label.summary .g-title { font-weight: 600; }
.gantt .g-slip { margin-left: 6px; padding: 0 4px; border-radius: 4px; background: color-mix(in srgb, var(--warning) 16%, transparent); color: var(--warning); font-weight: 650; }
.gantt .g-slip.early { background: color-mix(in srgb, #059669 14%, transparent); color: #059669; }
.gantt .g-ms { flex-shrink: 0; width: 8px; height: 8px; border-radius: 2px; transform: rotate(45deg); background: var(--danger); }
.gantt .g-task, .gantt .g-task .g-track { height: var(--g-row); }
.gantt .g-track { position: relative; }

.gantt .g-head { position: sticky; top: 0; z-index: 6; border-bottom: 1px solid var(--border); }
.gantt .g-head, .gantt .g-head .g-label, .gantt .g-head .g-track { height: 62px; background: var(--bg-subtle); }
.gantt .g-head .g-label { z-index: 7; cursor: default; justify-content: flex-end; padding-bottom: 8px; font-size: 11px; font-weight: 600; color: var(--fg-subtle); text-transform: uppercase; letter-spacing: 0.06em; }
.gantt .g-head .g-track { overflow: hidden; }
.gantt .g-month { position: absolute; top: 0; height: 20px; display: flex; align-items: center; border-left: 1px solid var(--border); overflow: hidden; }
.gantt .g-month span { position: sticky; left: calc(var(--lab) + 6px); padding: 0 6px; font-size: 11px; font-weight: 650; color: var(--fg-muted); white-space: nowrap; }
.gantt .g-week { position: absolute; top: 23px; transform: translateX(-50%); padding: 1px 5px; border-radius: 4px; background: var(--bg-hover); color: var(--fg-muted); font-size: 10.5px; line-height: 1.3; font-weight: 600; white-space: nowrap; z-index: 2; }
.gantt .g-week.edge { transform: none; }
.gantt .g-day { position: absolute; top: 21px; height: 18px; display: flex; align-items: center; justify-content: center; gap: 2px; font-size: 10.5px; font-variant-numeric: tabular-nums; color: var(--fg-muted); z-index: 0; }
.gantt .g-day.weekend { color: var(--fg-subtle); }
.gantt .g-day.today { color: var(--fg-on-accent); }
.gantt .g-day.today::before { content: ''; position: absolute; inset: 1px 2px; border-radius: 4px; background: var(--accent); z-index: -1; }
.gantt .g-dow { color: var(--fg-subtle); font-size: 9.5px; }
.gantt .g-day.today .g-dow { color: inherit; opacity: 0.8; }
.gantt .g-line { position: absolute; top: 0; bottom: 0; width: 1px; background: var(--bg-hover); }
.gantt .g-line.strong { background: var(--border); }
.gantt .g-line.faint { background: color-mix(in srgb, var(--bg-hover) 55%, transparent); }
.gantt .g-weekend { position: absolute; top: 0; bottom: 0; background: var(--bg-subtle); }

.gantt .g-sect, .gantt .g-sect .g-label, .gantt .g-sect .g-track { background: var(--bg-subtle); height: 30px; }
.gantt .g-sect { border-top: 1px solid var(--border); }
.gantt .g-sect-name { flex-direction: row; align-items: center; justify-content: flex-start; gap: 6px; font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--fg-muted); font-weight: 650; white-space: nowrap; }
.gantt .g-sect-count { color: var(--fg-subtle); font-weight: 500; letter-spacing: 0; }
.gantt .g-dot { width: 8px; height: 8px; border-radius: 2px; }
.gantt .g-sect-hint { display: flex; align-items: center; padding-left: 10px; font-size: 11.5px; color: var(--fg-subtle); white-space: nowrap; }

.gantt .g-body { position: relative; }
.gantt .g-grid { position: absolute; top: 0; bottom: 0; left: var(--lab); width: var(--g-w); pointer-events: none; z-index: 0; }
.gantt .g-row .g-track { z-index: 1; }
.gantt .g-today, .gantt .g-mark.today { position: absolute; top: 0; bottom: 0; width: 2px; margin-left: -1px; background: var(--accent); opacity: 0.45; }
.gantt .g-milestone, .gantt .g-mark.milestone { position: absolute; top: 0; bottom: 0; width: 2px; margin-left: -1px; background: var(--danger); opacity: 0.8; z-index: 2; }
.gantt .g-mark { top: 42px !important; }
.gantt .g-pill { position: absolute; top: 42px; transform: translateX(-50%); white-space: nowrap; z-index: 4; font-size: 10px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; padding: 2px 8px; border-radius: 999px; max-width: 240px; overflow: hidden; text-overflow: ellipsis; }
.gantt .g-pill.today { background: var(--accent); color: var(--fg-on-accent); pointer-events: none; }
.gantt .g-pill.milestone { background: var(--danger); color: #fff; cursor: pointer; }
.gantt .g-milestone.done, .gantt .g-mark.milestone.done { background: var(--fg-subtle); opacity: 0.5; }
.gantt .g-pill.milestone.done { background: var(--bg-active); color: var(--fg-muted); }

.gantt .g-arrows { position: absolute; left: 0; top: 0; pointer-events: none; z-index: 2; overflow: visible; }
.gantt .g-arrows path { fill: none; stroke: var(--fg-subtle); stroke-width: 1.3; }
.gantt .g-arrows polygon { fill: var(--fg-subtle); }
.gantt .g-arrows .crit { stroke: var(--danger); fill: var(--danger); }
.gantt .g-arrows path.crit { fill: none; stroke-width: 1.8; }

.gantt .g-bar {
  position: absolute; top: calc((var(--g-row) - var(--g-bar)) / 2); height: var(--g-bar); z-index: 3;
  border-radius: 6px; display: flex; align-items: center; justify-content: center; gap: 4px; padding: 0 8px;
  font-size: 11.5px; font-weight: 650; white-space: nowrap; cursor: grab; touch-action: none; user-select: none;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12), 0 3px 8px rgba(0, 0, 0, 0.08);
}
.gantt .g-bar-text { overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
.gantt .g-bar-avatar { position: absolute; right: 7px; width: 16px; height: 16px; border-radius: 50%; font-size: 8px; display: flex; align-items: center; justify-content: center; background: rgba(255,255,255,0.85); color: #3f3f46; }
.gantt .g-bar.done { opacity: 0.5; }
.gantt .g-bar.late { outline: 2px solid var(--danger); outline-offset: 1px; }
.gantt .g-bar.critical, .gantt .g-diamond.critical { box-shadow: 0 0 0 2px var(--bg), 0 0 0 4px var(--danger); }
.gantt .g-bar.cursor, .gantt .g-diamond.cursor { outline: 2px solid var(--accent); outline-offset: 2px; }
.gantt .g-bar.dragging, .gantt .g-diamond.dragging { cursor: grabbing; opacity: 0.9; z-index: 6; }
.gantt .g-grip { position: absolute; top: 0; bottom: 0; width: 8px; cursor: ew-resize; }
.gantt .g-grip.from { left: 0; }
.gantt .g-grip.to { right: 0; }
.gantt .g-grip::after { content: ''; position: absolute; top: 25%; bottom: 25%; width: 2px; border-radius: 1px; background: currentColor; opacity: 0; transition: opacity 0.1s; }
.gantt .g-grip.from::after { left: 3px; }
.gantt .g-grip.to::after { right: 3px; }
.gantt .g-bar:hover .g-grip::after { opacity: 0.55; }
.gantt .g-tip { position: absolute; bottom: calc(100% + 5px); left: 50%; transform: translateX(-50%); padding: 2px 7px; border-radius: 5px; background: var(--fg); color: var(--bg); font-size: 11px; font-weight: 600; white-space: nowrap; pointer-events: none; z-index: 9; }
.gantt .g-diamond {
  position: absolute; top: calc(var(--g-row) / 2 - 8px); width: 16px; height: 16px; transform: rotate(45deg); z-index: 3;
  border-radius: 3px; background: var(--danger); cursor: grab; touch-action: none; box-shadow: 0 2px 6px color-mix(in srgb, var(--danger) 35%, transparent);
}
.gantt .g-diamond .g-tip { transform: rotate(-45deg) translate(-50%, 0); transform-origin: left; bottom: auto; top: -26px; left: 8px; }
.gantt .g-diamond.done { background: var(--fg-subtle); box-shadow: none; }
.gantt .g-summary { position: absolute; top: calc(var(--g-row) / 2 - 3px); height: 6px; z-index: 3; background: var(--fg-muted); border-radius: 1px; cursor: pointer; }
.gantt .g-summary::before, .gantt .g-summary::after { content: ''; position: absolute; top: 0; width: 0; height: 0; border-top: 7px solid var(--fg-muted); }
.gantt .g-summary::before { left: 0; border-right: 6px solid transparent; }
.gantt .g-summary::after { right: 0; border-left: 6px solid transparent; }
.gantt .g-base { position: absolute; bottom: 3px; height: 4px; border-radius: 2px; background: var(--fg-subtle); opacity: 0.45; z-index: 2; }
.gantt .g-base.slipped { background: var(--warning); opacity: 0.75; }
.gantt .g-slip-tag { position: absolute; top: calc((var(--g-row) - 16px) / 2); height: 16px; line-height: 16px; padding: 0 4px; border-radius: 4px; font-size: 10.5px; font-weight: 700; white-space: nowrap; z-index: 3; background: color-mix(in srgb, var(--warning) 16%, var(--bg)); color: var(--warning); pointer-events: none; }
.gantt .g-slip-tag.early { background: color-mix(in srgb, #059669 14%, var(--bg)); color: #059669; }
.gantt .g-plan { cursor: copy; touch-action: none; }
.gantt .g-ghost { position: absolute; top: calc((var(--g-row) - var(--g-bar)) / 2); height: var(--g-bar); border-radius: 6px; border: 1.5px dashed var(--accent); background: var(--accent-softer); pointer-events: none; }
.gantt .g-undated .g-dates { font-style: italic; }

.gantt .g-cycle { position: absolute; top: 40px; height: 14px; border-radius: 3px; background: var(--bg-active); color: var(--fg-muted); font-size: 9.5px; font-weight: 650; line-height: 14px; overflow: hidden; white-space: nowrap; cursor: pointer; z-index: 1; }
.gantt .g-cycle span { padding: 0 5px; }
.gantt .g-cycle.current { background: var(--accent-soft); color: var(--accent); }
.gantt .g-cycle-shade { position: absolute; top: 0; bottom: 0; background: color-mix(in srgb, var(--accent) 3%, transparent); }
`;
