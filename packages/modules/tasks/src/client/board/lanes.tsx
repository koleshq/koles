/**
 * Swimlanes in the board's UI (L5d-2; prototype tasks/Board.tsx → BoardBar, LaneLabel): the builder of up to three levels
 * (presets, a select per level, ← → to reorder, × to drop a level, “collapse to level N”), and what a lane's header says —
 * a person with their load against capacity on a Cycle board, a project, an epic with its progress in points (an epic is a
 * lane, not a card — grill E6), a type, a priority.
 */
import { useState, type ReactNode } from 'react';
import { laneKeysAt, type LaneField, type LaneNode, type LaneValue } from '../../domain/lanes.ts';
import { PRIORITY_LABEL } from '../../domain/query.ts';
import { descendantsOf } from '../../domain/tree.ts';
import { isEpic } from '../../domain/cycles.ts';
import type { BoardOpts, Priority, TaskType } from '../../shared.ts';
import { TYPE_LABEL, TypeIcon } from '../dev.tsx';
import type { Cycle, Task, TasksData } from '../model.ts';
import { capacityIn, CapacityBar } from '../cycle/parts.tsx';
import { Avatar, cx, Floating, Icon, PriorityIcon, ProjectDot } from '../ui.tsx';

export const LANE_LABEL: Record<LaneField, string> = { assignee: 'Assignee', project: 'Project', epic: 'Epic', type: 'Type', priority: 'Priority' };

/** A lane value in words (toasts, hints). */
export function laneName(field: LaneField, v: LaneValue, data: TasksData): string {
  switch (field) {
    case 'assignee':
      return v ? data.personName(v) : 'Unassigned';
    case 'project':
      return v ? (data.projectById.get(v)?.name ?? 'a project') : 'No project';
    case 'epic':
      return v ? (data.byId.get(v)?.title ?? 'an epic') : 'No epic';
    case 'type':
      return v ? TYPE_LABEL[v as TaskType] : 'No type';
    case 'priority':
      return PRIORITY_LABEL[(v || 'none') as Priority | 'none'];
  }
  return v;
}

const PRESETS: Array<{ label: string; lanes: LaneField[] }> = [
  { label: 'People', lanes: ['assignee'] },
  { label: 'Epic', lanes: ['epic'] },
  { label: 'Epic › People', lanes: ['epic', 'assignee'] },
  { label: 'People › Epic', lanes: ['assignee', 'epic'] },
  { label: 'Type', lanes: ['type'] },
  { label: 'Priority', lanes: ['priority'] },
  { label: 'Project › People', lanes: ['project', 'assignee'] },
];

/** The lanes builder in the board bar. */
export function LaneBar({ lanes, options, tree, setOpts }: { lanes: LaneField[]; options: LaneField[]; tree: LaneNode[]; setOpts: (p: Partial<BoardOpts>) => void }) {
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const set = (l: LaneField[]) => setOpts({ lanes: l, closedLanes: [] });
  const free = options.filter((o) => !lanes.includes(o));
  const presets = PRESETS.filter((p) => p.lanes.every((l) => options.includes(l)));
  const swap = (i: number) => {
    const n = [...lanes];
    [n[i - 1], n[i]] = [n[i]!, n[i - 1]!];
    set(n);
  };
  return (
    <div className="flex shrink-0 items-center gap-1.5" data-testid="lane-bar" data-lanes={lanes.join('>')}>
      <button type="button" onClick={(e) => setMenu(menu ? null : e.currentTarget)} data-testid="lane-presets" title="Swimlanes: rows by a field — a drop into a row writes that field" className="inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900">
        <Icon.stack size={13} /> Swimlanes
        <Icon.caret size={9} />
      </button>
      {menu && (
        <Floating anchor={menu} onClose={() => setMenu(null)} width={200} testId="lane-presets-menu">
          {[{ label: 'None', lanes: [] as LaneField[] }, ...presets].map((p) => (
            <button type="button" key={p.label} data-preset={p.label} onClick={() => (set(p.lanes), setMenu(null))} className={cx('flex w-full rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-zinc-100', p.lanes.join() === lanes.join() && 'font-medium text-copper-600')}>
              {p.label}
            </button>
          ))}
        </Floating>
      )}
      {lanes.map((f, i) => (
        <span key={f} className="inline-flex h-7 items-center gap-0.5 rounded-md border border-copper-200 bg-copper-50/60 pr-0.5 pl-1.5" data-lane-level={i + 1} data-lane-field={f}>
          {i > 0 && <Icon.chevron size={11} className="text-zinc-400" />}
          <select aria-label={`Swimlane level ${i + 1}`} value={f} onChange={(e) => set(lanes.map((x, j) => (j === i ? (e.target.value as LaneField) : x)))} className="bg-transparent font-medium text-zinc-900 outline-none">
            {options
              .filter((o) => o === f || !lanes.includes(o))
              .map((o) => (
                <option key={o} value={o}>
                  {LANE_LABEL[o]}
                </option>
              ))}
          </select>
          <button type="button" disabled={i === 0} onClick={() => swap(i)} className="rounded p-0.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-30" aria-label="Move this level up" title="Move this level up">
            <Icon.chevron size={11} className="rotate-180" />
          </button>
          <button type="button" disabled={i === lanes.length - 1} onClick={() => swap(i + 1)} className="rounded p-0.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-30" aria-label="Move this level down" title="Move this level down">
            <Icon.chevron size={11} />
          </button>
          <button type="button" onClick={() => set(lanes.filter((x) => x !== f))} className="rounded p-0.5 text-zinc-400 hover:bg-zinc-100 hover:text-red-600" aria-label={`Remove the ${LANE_LABEL[f]} lanes`} title={`Remove the ${LANE_LABEL[f]} lanes`}>
            <Icon.x size={10} />
          </button>
        </span>
      ))}
      {lanes.length < 3 && free.length > 0 && (
        <select data-testid="add-lane" aria-label="Add a swimlane level" value="" onChange={(e) => e.target.value && set([...lanes, e.target.value as LaneField])} className="h-7 rounded-md border border-dashed border-zinc-300 bg-white px-1 text-[12px] text-zinc-500 outline-none hover:text-zinc-900">
          <option value="">{lanes.length ? '+ Level' : '+ Lanes by…'}</option>
          {free.map((o) => (
            <option key={o} value={o}>
              {LANE_LABEL[o]}
            </option>
          ))}
        </select>
      )}
      {lanes.length > 1 && (
        <span className="inline-flex items-center gap-0.5 text-[11.5px] text-zinc-400" data-testid="lanes-level">
          Show
          {lanes.slice(0, -1).map((l, i) => (
            <button type="button" key={l} onClick={() => setOpts({ closedLanes: laneKeysAt(tree, i) })} className="rounded px-1 hover:bg-zinc-100 hover:text-zinc-900" title={`Collapse to the ${LANE_LABEL[l]} lanes`}>
              {i + 1}
            </button>
          ))}
          <button type="button" onClick={() => setOpts({ closedLanes: [] })} className="rounded px-1 hover:bg-zinc-100 hover:text-zinc-900">
            all
          </button>
        </span>
      )}
    </div>
  );
}

/** An epic as a lane (grill E6): closed points of its children over all of them. */
function EpicLaneProgress({ epic, data }: { epic: Task; data: TasksData }) {
  const kids = descendantsOf(data.children, epic.id).filter((t) => !isEpic(t));
  const total = kids.reduce((n, t) => n + data.points.counted(t), 0);
  const done = kids.filter((t) => t.category === 'done').reduce((n, t) => n + data.points.counted(t), 0);
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px] font-normal text-zinc-400 tabular-nums" data-testid="lane-epic-progress" data-done={done} data-total={total} title={`${done} of ${total} points of the epic done`}>
      <span className="h-1 w-14 overflow-hidden rounded-full bg-zinc-200">
        <span className="block h-full rounded-full bg-emerald-500" style={{ width: `${total ? (done / total) * 100 : 0}%` }} />
      </span>
      {done} / {total} pts
    </span>
  );
}

/** What a lane's header shows for its value. */
export function LaneTitle({ field, value, data, cycle, onOpen }: { field: LaneField; value: LaneValue; data: TasksData; cycle?: Cycle; onOpen?: (t: Task) => void }): ReactNode {
  switch (field) {
    case 'assignee':
      if (!value)
        return (
          <span className="inline-flex items-center gap-1.5 text-zinc-500">
            <Avatar id={null} name="" size={18} /> Unassigned
          </span>
        );
      return (
        <span className="inline-flex items-center gap-1.5">
          <Avatar id={value} name={data.personName(value)} size={18} /> {data.personName(value)}
          {cycle && <CapacityBar c={capacityIn(cycle, value, data)} />}
        </span>
      );
    case 'project':
      return (
        <span className="inline-flex items-center gap-1.5">
          <ProjectDot p={value ? data.projectById.get(value) : undefined} size={10} /> {laneName('project', value, data)}
        </span>
      );
    case 'epic': {
      const e = value ? data.byId.get(value) : undefined;
      if (!e) return <span className="text-zinc-500">No epic</span>;
      return (
        <span className="inline-flex min-w-0 items-center gap-1.5" data-lane-epic={e.key}>
          <TypeIcon type="epic" size={14} />
          <span className="truncate">{e.title}</span>
          <a
            href={`#${e.key}`}
            onClick={(ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              onOpen?.(e);
            }}
            className="font-mono text-[10.5px] font-normal text-zinc-400 hover:text-copper-600 hover:underline"
          >
            {e.key}
          </a>
          <EpicLaneProgress epic={e} data={data} />
        </span>
      );
    }
    case 'type':
      return value ? (
        <span className="inline-flex items-center gap-1.5">
          <TypeIcon type={value as TaskType} size={14} /> {TYPE_LABEL[value as TaskType]}
        </span>
      ) : (
        <span className="text-zinc-500">No type</span>
      );
    case 'priority':
      return (
        <span className="inline-flex items-center gap-1.5">
          <PriorityIcon p={(value || null) as Priority | null} /> {laneName('priority', value, data)}
        </span>
      );
  }
  return null;
}
