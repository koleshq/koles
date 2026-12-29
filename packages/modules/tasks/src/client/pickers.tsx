/**
 * One popover for every property of a task, applied to one task or to a selection (prototype tasks/Pickers.tsx,
 * tasks/ui.tsx:320-643). Every choice becomes commands of the model through `actions` — one batch, one Undo.
 */
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { plusDays, weekday } from '../domain/dates.ts';
import { CATEGORY_LABEL } from '../domain/query.ts';
import { describeRecurrence, isWeekdays, parseRRule, planDay, toRRule, type Recurrence } from '../domain/recurrence.ts';
import { parseDateInput, reminderPresets, shortDay } from '../domain/screens.ts';
import { ancestorsOf, descendantsOf, MAX_DEPTH, workDepth } from '../domain/tree.ts';
import { CATEGORIES, PRIORITIES, type Priority, type StatusCategory } from '../shared.ts';
import type { Actions } from './actions.ts';
import { isClosed, workflowOf, type PickerKind, type Task, type TasksData } from './model.ts';
import { Avatar, CatIcon, cx, Floating, hueColor, Icon, PickList, PRIORITY_NAMES, PriorityIcon, ProjectDot, StatusDefIcon, type PickItem } from './ui.tsx';
import { CyclePicker, EstimatePicker, TypeIcon, TypePicker, TYPE_LABEL } from './dev.tsx';

export interface PickerState {
  kind: PickerKind;
  ids: string[];
  anchor: HTMLElement | null;
}

const WIDTH: Partial<Record<PickerKind, number>> = { when: 264, deadline: 264, repeat: 290, project: 280, remind: 280, parent: 320, dependency: 320, cycle: 280, epic: 300 };

export function TaskPicker({ state, data, actions, onClose }: { state: PickerState; data: TasksData; actions: Actions; onClose: () => void }) {
  const tasks = state.ids.map((id) => data.byId.get(id)).filter((t): t is Task => !!t);
  if (!tasks.length) return null;
  const one = tasks.length === 1 ? tasks[0] : undefined;
  const ids = tasks.map((t) => t.id);
  const done = (fn: () => void) => {
    fn();
    onClose();
  };
  let body: ReactNode = null;
  switch (state.kind) {
    case 'status':
      body = <StatusPicker tasks={tasks} data={data} onPick={(id, cat, label) => done(() => (id ? actions.setStatus(ids, id, label, cat) : actions.setCategory(ids, cat, label)))} />;
      break;
    case 'assignee':
      body = <AssigneePicker tasks={tasks} data={data} onPick={(p) => done(() => actions.assign(ids, p))} />;
      break;
    case 'priority':
      body = <PriorityPicker current={one ? one.priority : undefined} onPick={(p) => done(() => actions.setPriority(ids, p, p ? PRIORITY_NAMES[p] : 'No priority'))} />;
      break;
    case 'labels':
      body = <LabelPicker tasks={tasks} data={data} onToggle={(id) => actions.toggleLabel(ids, id)} onCreate={(name) => actions.createLabel(ids, name)} />;
      break;
    case 'project':
      body = <ProjectPicker current={one ? one.projectId : undefined} data={data} onPick={(p) => done(() => actions.moveToProject(ids, p ? data.projectById.get(p)! : null))} />;
      break;
    case 'when':
      body = <DatePicker kind="when" today={data.today} value={one?.startOn ?? null} time={one?.startTime ?? null} onPick={(day, time, label) => done(() => actions.setWhen(ids, day, time, label))} />;
      break;
    case 'deadline':
      body = <DatePicker kind="deadline" today={data.today} value={one?.dueOn ?? null} onPick={(day, _t, label) => done(() => actions.setDeadline(ids, day, label))} />;
      break;
    case 'repeat':
      body = <RecurrencePicker task={tasks[0]!} today={data.today} onPick={(rule, fromCompletion, label) => done(() => actions.setRecurrence(ids, rule, fromCompletion, label))} />;
      break;
    case 'parent':
      body = one ? <ParentPicker task={one} data={data} onPick={(p) => done(() => actions.setParent(one.id, p))} /> : <Only />;
      break;
    case 'dependency':
      body = one ? <DependencyPicker task={one} data={data} actions={actions} onDone={onClose} /> : <Only />;
      break;
    case 'remind':
      body = one ? <RemindPicker task={one} data={data} actions={actions} onDone={onClose} /> : <Only />;
      break;
    // development projects (L5d): T, N, C and the epic of a task
    case 'type':
      body = tasks.every((t) => data.isDev(t.projectId)) ? <TypePicker tasks={tasks} onPick={(ty) => done(() => actions.setType(ids, ty, TYPE_LABEL[ty]))} /> : <DevOnly />;
      break;
    case 'estimate':
      body = tasks.every((t) => data.isDev(t.projectId)) ? <EstimatePicker tasks={tasks} onPick={(n) => done(() => actions.setEstimate(ids, n))} /> : <DevOnly />;
      break;
    case 'cycle':
      body = <CyclePicker tasks={tasks} data={data} onPick={(c) => done(() => actions.setCycle(ids, c))} />;
      break;
    case 'epic':
      body = one ? <EpicPicker task={one} data={data} onPick={(p) => done(() => actions.setParent(one.id, p))} /> : <Only />;
      break;
  }
  return (
    <Floating anchor={state.anchor} onClose={onClose} width={WIDTH[state.kind] ?? 240} testId={`picker-${state.kind}`}>
      {tasks.length > 1 && <div className="px-2 pt-1 pb-0.5 text-[11px] text-zinc-400">{tasks.length} tasks</div>}
      {body}
    </Floating>
  );
}

const Only = () => <div className="px-2 py-2 text-[12.5px] text-zinc-400">One task at a time.</div>;
const DevOnly = () => <div className="px-2 py-2 text-[12.5px] text-zinc-500">Type and story points are on in development projects only (project settings → Development).</div>;

/* ------------------------------------------------------------------ status */

export function StatusPicker({ tasks, data, onPick }: { tasks: Task[]; data: TasksData; onPick: (statusId: string | null, cat: StatusCategory, label: string) => void }) {
  const projects = new Set(tasks.map((t) => t.projectId ?? ''));
  // several workflows: by category (the server moves each to the first status of that category)
  if (projects.size > 1 || !tasks[0]!.projectId) {
    const current = tasks.length === 1 ? tasks[0]!.category : undefined;
    const cats = tasks[0]!.projectId || projects.size > 1 ? CATEGORIES : (['todo', 'done', 'cancelled'] as const);
    return <PickList testId="status-picker" placeholder="Status…" items={cats.map((c, i) => ({ key: c, label: CATEGORY_LABEL[c], icon: <CatIcon cat={c} size={13} />, checked: c === current, hint: String(i + 1) }))} onPick={(k) => onPick(null, k as StatusCategory, CATEGORY_LABEL[k as StatusCategory])} />;
  }
  const wf = workflowOf(data.projectById.get(tasks[0]!.projectId ?? ''));
  const current = tasks.length === 1 ? tasks[0]!.statusId : undefined;
  return (
    <PickList
      testId="status-picker"
      placeholder="Status…"
      items={wf.map((s, i) => ({ key: s.id, label: s.name, icon: <StatusDefIcon def={s} wf={wf} size={13} />, checked: s.id === current, hint: String(i + 1) }))}
      onPick={(k) => {
        const s = wf.find((x) => x.id === k)!;
        onPick(s.id, s.category, s.name);
      }}
    />
  );
}

/* ------------------------------------------------------------------ assignee */

export function AssigneePicker({ tasks, data, onPick }: { tasks: Task[]; data: TasksData; onPick: (id: string | null) => void }) {
  // in a private project only its members may be assigned (D13)
  const privateMembers = tasks
    .map((t) => (t.projectId ? data.projectById.get(t.projectId) : undefined))
    .filter((p) => p?.isPrivate)
    .map((p) => new Set(p!.memberIds));
  const people = data.people.filter((p) => privateMembers.every((m) => m.has(p.id))).toSorted((a, b) => (a.id === data.me ? -1 : b.id === data.me ? 1 : a.name.localeCompare(b.name)));
  const current = tasks.length === 1 ? tasks[0]!.assigneeId : undefined;
  const items: PickItem[] = [
    { key: '~none', label: 'No assignee', icon: <Avatar id={null} name="" size={16} />, checked: current === null, hint: '0' },
    ...people.map((p, i) => ({ key: p.id, label: p.id === data.me ? `${p.name} (you)` : p.name, sub: p.email, icon: <Avatar id={p.id} name={p.name} size={16} />, checked: p.id === current, hint: i < 9 ? String(i + 1) : undefined })),
  ];
  return <PickList testId="assignee-picker" placeholder="Assign to…" items={items} onPick={(k) => onPick(k === '~none' ? null : k)} />;
}

/* ------------------------------------------------------------------ priority */

export function PriorityPicker({ current, onPick }: { current: Priority | null | undefined; onPick: (p: Priority | null) => void }) {
  const items: PickItem[] = [
    ...PRIORITIES.map((p, i) => ({ key: p, label: PRIORITY_NAMES[p], icon: <PriorityIcon p={p} />, checked: p === current, hint: `p${i + 1} · ${i + 1}` })),
    { key: 'none', label: 'No priority', icon: <PriorityIcon p={null} />, checked: current === null, hint: '0' },
  ];
  return <PickList testId="priority-picker" placeholder="Priority…" items={items} onPick={(k) => onPick(k === 'none' ? null : (k as Priority))} />;
}

/* ------------------------------------------------------------------ labels */

export function LabelPicker({ tasks, data, onToggle, onCreate }: { tasks: Task[]; data: TasksData; onToggle: (labelId: string) => void; onCreate: (name: string) => void }) {
  const items = data.labels.map((l) => ({ key: l.id, label: l.name, icon: <span className="size-2 rounded-full" style={{ background: hueColor(l.color) }} />, checked: tasks.every((t) => t.labelIds.includes(l.id)) }));
  return <PickList testId="label-picker" multi placeholder="Labels…" items={items} onPick={onToggle} onCreate={(q) => onCreate(q.toLowerCase().replace(/\s+/g, '-'))} createLabel={(q) => `Create label “${q.toLowerCase().replace(/\s+/g, '-')}”`} />;
}

/* ------------------------------------------------------------------ project (move) */

export function ProjectPicker({ current, data, onPick }: { current: string | null | undefined; data: TasksData; onPick: (id: string | null) => void }) {
  const items: PickItem[] = [
    { key: '~none', label: 'No project', sub: 'private to you and the assignee', icon: <Icon.lock size={12} />, checked: current === null },
    ...data.projects.map((p) => ({ key: p.id, label: p.name, sub: p.key, icon: <ProjectDot p={p} />, checked: p.id === current })),
  ];
  return <PickList testId="project-picker" placeholder="Move to project…" items={items} onPick={(k) => onPick(k === '~none' ? null : k)} />;
}

/* ------------------------------------------------------------------ parent / dependency (task search) */

function taskItems(data: TasksData, list: Task[]): PickItem[] {
  return list
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 200)
    .map((t) => ({ key: t.id, label: t.title, sub: t.key, icon: <StatusDefIcon def={{ id: t.statusId, category: t.category }} wf={workflowOf(t.projectId ? data.projectById.get(t.projectId) : undefined)} size={13} /> }));
}

export function ParentPicker({ task, data, onPick }: { task: Task; data: TasksData; onPick: (id: string | null) => void }) {
  // an epic lives at the top of the tree (ADR 0015 §4, grill E2): it never becomes a subtask
  if (task.type === 'epic')
    return (
      <div className="px-2 py-2 text-[12.5px] text-zinc-500" data-testid="parent-epic-hint">
        An epic lives at the top of the tree — it can’t be a subtask. Change its type (T) to put it under another task.
      </div>
    );
  // same project, not itself or below it, and the result stays within three levels (T1) — an epic above does not count (E3)
  const below = new Set(descendantsOf(data.children, task.id).map((t) => t.id));
  const height = (id: string): number => Math.max(0, ...(data.children.get(id) ?? []).map((c) => 1 + height(c.id)));
  const h = height(task.id);
  const options = data.tasks.filter((t) => t.id !== task.id && !below.has(t.id) && t.projectId === task.projectId && !isClosed(t.category) && workDepth(data.byId, t) + (t.type === 'epic' ? 0 : 1) + h <= MAX_DEPTH);
  const items: PickItem[] = [{ key: '~none', label: 'No parent (top level)', icon: <Icon.tree size={12} />, checked: !task.parentId }, ...taskItems(data, options).map((i) => ({ ...i, checked: i.key === task.parentId }))];
  return <PickList testId="parent-picker" placeholder="Make it a subtask of…" items={items} onPick={(k) => onPick(k === '~none' ? null : k)} empty="No task in this project can take it" />;
}

/** The epic of a task (development projects): an open epic of its project, or none — the task goes to the top level. */
export function EpicPicker({ task, data, onPick }: { task: Task; data: TasksData; onPick: (id: string | null) => void }) {
  if (task.type === 'epic') return <div className="px-2 py-2 text-[12.5px] text-zinc-500">An epic lives at the top of the tree.</div>;
  const epics = data.tasks.filter((t) => t.type === 'epic' && t.projectId === task.projectId && !isClosed(t.category));
  const items: PickItem[] = [
    ...epics.map((e) => ({ key: e.id, label: e.title, sub: e.key, icon: <TypeIcon type="epic" size={13} />, checked: e.id === task.parentId })),
    { key: '~none', label: 'No epic — top level', icon: <Icon.tree size={12} />, checked: !task.parentId },
  ];
  return <PickList testId="epic-picker" placeholder="Epic…" items={items} onPick={(k) => onPick(k === '~none' ? null : k)} empty="No open epic in this project" />;
}

export function DependencyPicker({ task, data, actions, onDone }: { task: Task; data: TasksData; actions: Actions; onDone: () => void }) {
  const blockers = data.tasks.filter((t) => t.deps.some((d) => d.type === 'blocks' && d.taskId === task.id));
  const exclude = new Set([task.id, ...blockers.map((b) => b.id), ...ancestorsOf(data.byId, task).map((a) => a.id)]);
  const options = data.tasks.filter((t) => !exclude.has(t.id) && !isClosed(t.category));
  return (
    <div>
      {blockers.length > 0 && (
        <div className="border-b border-zinc-100 px-1 pb-1">
          <div className="px-1 pt-1 text-[10.5px] font-semibold tracking-wide text-zinc-400 uppercase">Blocked by</div>
          {blockers.map((b) => (
            <div key={b.id} className="flex items-center gap-2 rounded px-1 py-1 text-[12.5px]" data-blocker={b.key}>
              <span className="font-mono text-[11px] text-zinc-400">{b.key}</span>
              <span className="min-w-0 flex-1 truncate">{b.title}</span>
              <button type="button" onClick={() => actions.removeBlocker(b.id, task.id)} className="rounded p-0.5 text-zinc-400 hover:bg-zinc-100 hover:text-red-600" aria-label={`Remove blocker ${b.key}`}>
                <Icon.x size={11} />
              </button>
            </div>
          ))}
        </div>
      )}
      <PickList
        testId="dependency-picker"
        placeholder="Blocked by… (find a task)"
        items={taskItems(data, options)}
        onPick={(k) => {
          actions.addBlocker(k, task.id);
          onDone();
        }}
        empty="No matching open task you can see"
      />
    </div>
  );
}

/* ------------------------------------------------------------------ dates */

const WD = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function MonthGrid({ value, today, onPick }: { value: string | null; today: string; onPick: (day: string) => void }) {
  const [month, setMonth] = useState(() => `${(value ?? today).slice(0, 7)}-01`);
  const first = plusDays(month, -weekday(month));
  const days = Array.from({ length: 42 }, (_, i) => plusDays(first, i));
  const shift = (n: number) => {
    const y = Number(month.slice(0, 4));
    const m = Number(month.slice(5, 7)) - 1 + n;
    const d = new Date(Date.UTC(y, m, 1));
    setMonth(d.toISOString().slice(0, 10));
  };
  return (
    <div className="px-1 pt-1" data-testid="month-grid">
      <div className="flex items-center justify-between px-1 pb-1 text-[12px] font-medium">
        <button type="button" className="rounded px-1.5 text-zinc-500 hover:bg-zinc-100" onClick={() => shift(-1)} aria-label="Previous month">
          <Icon.chevron size={13} className="rotate-180" />
        </button>
        {MONTH_NAMES[Number(month.slice(5, 7)) - 1]} {month.slice(0, 4)}
        <button type="button" className="rounded px-1.5 text-zinc-500 hover:bg-zinc-100" onClick={() => shift(1)} aria-label="Next month">
          <Icon.chevron size={13} />
        </button>
      </div>
      <div className="grid grid-cols-7 text-center text-[10.5px] text-zinc-400">
        {WD.map((d, i) => (
          <span key={i}>{d}</span>
        ))}
      </div>
      <div className="grid grid-cols-7 gap-px text-center text-[12px]">
        {days.map((d) => (
          <button
            type="button"
            key={d}
            data-date={d}
            onClick={() => onPick(d)}
            className={cx('h-6 rounded tabular-nums hover:bg-zinc-100', d.slice(0, 7) !== month.slice(0, 7) && 'text-zinc-300', d === today && 'font-semibold text-copper-600', d === value && 'bg-accent text-on-accent hover:bg-accent-hover')}
          >
            {Number(d.slice(8, 10))}
          </button>
        ))}
      </div>
    </div>
  );
}

/** When / Deadline: presets, a natural-language field ("fri", "in 3 days", "tomorrow at 3pm"), a month grid; When takes a time. */
export function DatePicker({ kind, today, value, time, onPick }: { kind: 'when' | 'deadline'; today: string; value: string | null; time?: string | null; onPick: (day: string | null, time: string | null, label: string) => void }) {
  const [v, setV] = useState('');
  const [tm, setTm] = useState(time ?? '');
  const toSat = (6 - weekday(today) + 7) % 7 || 7;
  const toMon = (8 - weekday(today)) % 7 || 7;
  const presets: Array<[string, string | null, string]> = [
    ['Today', today, 'today'],
    ['Tomorrow', plusDays(today, 1), 'tomorrow'],
    ['This weekend', plusDays(today, toSat), shortDay(plusDays(today, toSat), today)],
    ['Next week', plusDays(today, toMon), shortDay(plusDays(today, toMon), today)],
    [kind === 'when' ? 'Someday (no date)' : 'No deadline', null, ''],
  ];
  const parsed = v.trim() ? parseDateInput(v, today) : null;
  const commit = (day: string | null, t: string | null = tm || null) => onPick(day, kind === 'when' && day ? t : null, day ? `${shortDay(day, today)}${kind === 'when' && day && t ? ` ${t}` : ''}` : 'none');
  return (
    <div data-testid={`${kind}-picker`}>
      <div className="px-2 pt-1 pb-1 text-[10.5px] font-semibold tracking-wide text-zinc-400 uppercase">{kind === 'when' ? 'When — the day you plan to do it' : 'Deadline — the hard edge'}</div>
      <input
        autoFocus
        value={v}
        onChange={(e) => setV(e.target.value)}
        placeholder="fri, in 3 days, oct 9, tomorrow at 3pm…"
        data-testid={`${kind}-input`}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && parsed) {
            e.preventDefault();
            commit(parsed.day, parsed.time ?? (tm || null));
          }
        }}
        className="mx-1 mb-1 h-7 w-[calc(100%-8px)] rounded-md border border-zinc-200 px-2 text-[13px] outline-none focus:border-copper-400"
      />
      {v.trim() && (
        <button type="button" disabled={!parsed} data-testid={`${kind}-parsed`} onClick={() => parsed && commit(parsed.day, parsed.time ?? (tm || null))} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-zinc-100 disabled:text-zinc-400">
          <Icon.calendar size={13} className="text-zinc-500" />
          {parsed ? `${shortDay(parsed.day, today)}${kind === 'when' && parsed.time ? ` at ${parsed.time}` : ''} · ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][weekday(parsed.day)]}` : 'Can’t read that as a date'}
        </button>
      )}
      {presets.map(([label, day, hint]) => (
        <button type="button" key={label} data-preset={label} onClick={() => commit(day)} className={cx('flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-zinc-100', day === value && 'text-copper-600')}>
          <span className="flex-1">{label}</span>
          <span className="text-[11px] text-zinc-400">{hint}</span>
        </button>
      ))}
      <MonthGrid value={value} today={today} onPick={(d) => commit(d)} />
      {kind === 'when' && (
        <div className="mt-1 flex items-center gap-2 border-t border-zinc-100 px-2 pt-1.5 pb-1 text-[12px] text-zinc-500">
          Time
          <input type="time" value={tm} onChange={(e) => setTm(e.target.value)} data-testid="when-time" className="h-6 rounded border border-zinc-200 px-1 text-[12px] text-zinc-900 outline-none" />
          {value && (
            <button type="button" className="ml-auto text-copper-600 hover:underline" onClick={() => commit(value, tm || null)}>
              Set time
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** A list of numbered presets: focused when it opens, 1–9 picks. */
function useNumbered(n: number, pick: (i: number) => void, enabled = true) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (enabled) ref.current?.focus({ preventScroll: true });
  }, [enabled]);
  const onKeyDown = (e: KeyboardEvent) => {
    if (!enabled || e.target !== ref.current || !/^[1-9]$/.test(e.key)) return;
    const i = Number(e.key) - 1;
    if (i < n) {
      e.preventDefault();
      pick(i);
    }
  };
  return { ref, onKeyDown, tabIndex: -1 };
}

/* ------------------------------------------------------------------ recurrence (R3) */

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const ord = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th'}`;

function presetKey(r: Recurrence): string | null {
  if (r.until || r.count || r.interval !== 1) return null;
  if (r.freq === 'day') return 'day';
  if (isWeekdays(r)) return 'weekday';
  if (r.freq === 'week' && r.byWeekday?.length === 1) return 'week';
  if (r.freq === 'month') return 'month';
  if (r.freq === 'year') return 'year';
  return null;
}

export function RecurrencePicker({ task, today, onPick }: { task: Task; today: string; onPick: (rrule: string | null, fromCompletion: boolean, label: string) => void }) {
  const anchor = planDay(task) ?? today;
  const wd = weekday(anchor);
  const md = Number(anchor.slice(8, 10));
  const cur = parseRRule(task.recurrence, task.recurFromCompletion);
  const [custom, setCustom] = useState(!!cur && !presetKey(cur));
  const [r, setR] = useState<Recurrence>(cur ?? { freq: 'week', interval: 1, byWeekday: [wd] });
  const [ends, setEnds] = useState<'never' | 'until' | 'count'>(cur?.until ? 'until' : cur?.count ? 'count' : 'never');
  const [fromCompletion, setFromCompletion] = useState(!!cur?.fromCompletion);
  const presets = useMemo<Array<[string, string, Recurrence]>>(
    () => [
      ['day', 'Every day', { freq: 'day', interval: 1 }],
      ['weekday', 'Every weekday', { freq: 'week', interval: 1, byWeekday: [1, 2, 3, 4, 5] }],
      ['week', `Every week on ${DAYS[wd]}`, { freq: 'week', interval: 1, byWeekday: [wd] }],
      ['month', `Every month on the ${ord(md)}`, { freq: 'month', interval: 1, byMonthDay: md }],
      ['year', `Every year on ${shortDay(anchor, today)}`, { freq: 'year', interval: 1 }],
    ],
    [wd, md, anchor, today],
  );
  const save = (rule: Recurrence) => {
    const x: Recurrence = { ...rule, until: ends === 'until' ? (rule.until ?? plusDays(anchor, 90)) : undefined, count: ends === 'count' ? (rule.count ?? 10) : undefined, fromCompletion: fromCompletion || undefined };
    if (x.fromCompletion) {
      delete x.byWeekday;
      delete x.byMonthDay;
    }
    onPick(toRRule(x), fromCompletion, describeRecurrence(x));
  };
  const field = 'h-6 rounded border border-zinc-200 px-1 outline-none';
  const keys = useNumbered(presets.length, (i) => save(presets[i]![2]), !custom);
  return (
    <div data-testid="repeat-picker" className="text-[13px] outline-none" {...keys}>
      <div className="px-2 pt-1 pb-1 text-[10.5px] font-semibold tracking-wide text-zinc-400 uppercase">Repeat</div>
      {!custom &&
        presets.map(([k, label, rec], i) => (
          <button type="button" key={k} data-preset={k} onClick={() => save(rec)} className={cx('flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-zinc-100', cur && presetKey(cur) === k && 'text-copper-600')}>
            <Icon.repeat size={13} className="text-zinc-400" /> <span className="flex-1">{label}</span>
            <span className="text-[11px] text-zinc-400">{i + 1}</span>
          </button>
        ))}
      {!custom && (
        <button type="button" data-preset="custom" onClick={() => setCustom(true)} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-zinc-500 hover:bg-zinc-100">
          <Icon.plus size={13} /> Custom…
        </button>
      )}
      {custom && (
        <div className="space-y-2 px-2 py-1">
          <div className="flex items-center gap-1.5">
            Every
            <input type="number" min={1} max={99} value={r.interval} data-testid="repeat-interval" onChange={(e) => setR({ ...r, interval: Math.max(1, Math.min(99, Number(e.target.value) || 1)) })} className={cx(field, 'w-12 text-center')} />
            <select value={r.freq} data-testid="repeat-freq" onChange={(e) => setR({ ...r, freq: e.target.value as Recurrence['freq'], byWeekday: e.target.value === 'week' ? [wd] : undefined, byMonthDay: e.target.value === 'month' ? md : undefined })} className={field}>
              {(['day', 'week', 'month', 'year'] as const).map((f) => (
                <option key={f} value={f}>
                  {f}
                  {r.interval > 1 ? 's' : ''}
                </option>
              ))}
            </select>
          </div>
          {r.freq === 'week' && !fromCompletion && (
            <div className="flex gap-1">
              {DAYS.map((d, i) => {
                const on = r.byWeekday?.includes(i);
                return (
                  <button
                    type="button"
                    key={d}
                    data-weekday={i}
                    aria-pressed={!!on}
                    onClick={() => {
                      const set = new Set(r.byWeekday ?? []);
                      if (on) set.delete(i);
                      else set.add(i);
                      setR({ ...r, byWeekday: set.size ? [...set].toSorted((a, b) => a - b) : [i] });
                    }}
                    className={cx('h-6 w-7 rounded text-[11px]', on ? 'bg-accent text-on-accent' : 'border border-zinc-200 text-zinc-500 hover:bg-zinc-100')}
                  >
                    {d.slice(0, 2)}
                  </button>
                );
              })}
            </div>
          )}
          {r.freq === 'month' && !fromCompletion && (
            <div className="flex items-center gap-1.5">
              on day
              <input type="number" min={1} max={31} value={r.byMonthDay ?? md} onChange={(e) => setR({ ...r, byMonthDay: Math.min(31, Math.max(1, Number(e.target.value) || 1)) })} className={cx(field, 'w-12 text-center')} />
            </div>
          )}
          <div className="flex items-center gap-1.5 text-[12.5px]">
            Ends
            <select value={ends} data-testid="repeat-ends" onChange={(e) => setEnds(e.target.value as typeof ends)} className={field}>
              <option value="never">never</option>
              <option value="until">on a date</option>
              <option value="count">after N times</option>
            </select>
            {ends === 'until' && <input type="date" value={r.until ?? plusDays(anchor, 90)} onChange={(e) => e.target.value && setR({ ...r, until: e.target.value })} className={field} data-testid="repeat-until" />}
            {ends === 'count' && <input type="number" min={1} max={9999} value={r.count ?? 10} onChange={(e) => setR({ ...r, count: Math.max(1, Number(e.target.value) || 1) })} className={cx(field, 'w-14 text-center')} data-testid="repeat-count" />}
          </div>
        </div>
      )}
      <label className="flex items-center gap-2 px-2 py-1.5 text-[12.5px] text-zinc-500" title="The next one is counted from the day you complete it, not from the schedule">
        <input type="checkbox" checked={fromCompletion} data-testid="repeat-from-completion" onChange={(e) => setFromCompletion(e.target.checked)} className="accent-copper-600" />
        Count from completion
      </label>
      <div className="flex items-center gap-1 border-t border-zinc-100 px-1 pt-1">
        {cur && (
          <button type="button" onClick={() => onPick(null, false, 'does not repeat')} className="rounded-md px-2 py-1 text-[12.5px] text-red-600 hover:bg-zinc-100" data-testid="repeat-remove">
            Don’t repeat
          </button>
        )}
        <span className="flex-1" />
        {(custom || fromCompletion !== !!cur?.fromCompletion) && (
          <button type="button" onClick={() => save(custom ? r : (cur ?? r))} data-testid="repeat-save" className="rounded-md bg-primary px-2.5 py-1 text-[12.5px] font-medium text-on-primary">
            Save
          </button>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ remind me (R6, D15) */

/** A reminder's moment; “—” when it is withheld (K6) or not an instant. */
const fmt = (iso: string) => (Number.isNaN(Date.parse(iso)) ? '—' : new Date(iso).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }));

/** Ask for the browser's permission — only from a person's action (“Remind me”), never on start. */
export function askNotifications() {
  try {
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') void Notification.requestPermission();
  } catch {
    /* not supported */
  }
}

export function RemindPicker({ task, data, actions, onDone }: { task: Task; data: TasksData; actions: Actions; onDone: () => void }) {
  const mine = data.reminders.filter((r) => r.taskId === task.id).toSorted((a, b) => a.remindAt.localeCompare(b.remindAt));
  const [custom, setCustom] = useState('');
  const set = (at: Date) => {
    askNotifications();
    actions.remind(task.id, at);
    onDone();
  };
  const presets = reminderPresets(new Date(), data.today);
  const keys = useNumbered(presets.length, (i) => set(presets[i]!.at));
  return (
    <div data-testid="remind-picker" className="outline-none" {...keys}>
      <div className="px-2 pt-1 pb-1 text-[10.5px] font-semibold tracking-wide text-zinc-400 uppercase">Remind me</div>
      {mine.map((r) => (
        <div key={r.id} className="flex items-center gap-2 rounded px-2 py-1 text-[12.5px]" data-reminder={r.id}>
          <Icon.bell size={12} className={r.firedAt ? 'text-zinc-300' : 'text-copper-500'} />
          <span className={cx('flex-1', r.firedAt && 'text-zinc-400 line-through')}>{fmt(r.remindAt)}</span>
          <button type="button" onClick={() => actions.unremind(r.id)} className="rounded p-0.5 text-zinc-400 hover:bg-zinc-100 hover:text-red-600" aria-label="Remove the reminder" data-testid="reminder-remove">
            <Icon.x size={11} />
          </button>
        </div>
      ))}
      {presets.map((p, i) => (
        <button type="button" key={p.key} data-preset={p.key} onClick={() => set(p.at)} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-zinc-100">
          <span className="flex-1">{p.label}</span>
          <span className="text-[11px] text-zinc-400">{i + 1}</span>
        </button>
      ))}
      <div className="flex items-center gap-1.5 border-t border-zinc-100 px-2 pt-1.5 pb-1">
        <input type="datetime-local" value={custom} onChange={(e) => setCustom(e.target.value)} data-testid="remind-at" className="h-6 min-w-0 flex-1 rounded border border-zinc-200 px-1 text-[12px] outline-none" />
        <button type="button" disabled={!custom} onClick={() => set(new Date(custom))} className="rounded-md bg-primary px-2 py-0.5 text-[12px] font-medium text-on-primary disabled:opacity-40" data-testid="remind-save">
          Set
        </button>
      </div>
    </div>
  );
}
