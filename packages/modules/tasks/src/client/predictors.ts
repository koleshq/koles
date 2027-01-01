/**
 * Optimistic guesses of the server's answer (ADR 0004 Q2): a change shows at once and is replaced by the server's
 * snapshot when the sync stream reaches it. Only what the UI changes is predicted; anything the server derives (keys,
 * the next occurrence of a repeating task, a template's subtasks) simply arrives with the stream.
 */
import type { ClientEntity, Patch, PredictContext, Predictor } from '@koles/client';
import { setCheckLine } from '../domain/checklist.ts';
import { presetStatuses } from '../domain/workflow.ts';
import { dataOf } from './snapshot.ts';
import { BASELINE, CYCLE, LABEL, PROJECT, REMINDER, TASK, VIEW, type BaselineData, type CycleData, type LabelData, type ProjectData, type ReminderData, type StatusCategory, type StatusDef, type TaskData, type TaskDep, type TemplateData, type ViewData } from '../shared.ts';

const isOpen = (c: StatusCategory) => c === 'todo' || c === 'doing';
const statusesOf = (p: ClientEntity | undefined) => (p ? dataOf<ProjectData>(p).statuses : []);
/** Read complete (K6: a withheld key takes its neutral value); what a prediction writes is the raw snapshot plus its patch. */
const taskData = (e: ClientEntity) => dataOf<TaskData>(e);

const withData = (e: ClientEntity, patch: Partial<TaskData>): ClientEntity => {
  const full = { ...taskData(e), ...patch };
  return { ...e, title: patch.title ?? e.title, state: isOpen(full.category) ? 'open' : 'closed', data: { ...e.data, ...patch } };
};
/** An entity whose snapshot is patched: the raw keys (a withheld one stays withheld) plus the patch. */
const patched = (e: ClientEntity, patch: Record<string, unknown>, title: string): ClientEntity => ({ ...e, title, data: { ...e.data, ...patch } });

/** Fields of `tasks.task.update` copied as they are. */
const PLAIN = ['title', 'description', 'priority', 'assigneeId', 'startOn', 'startTime', 'dueOn', 'labelIds', 'recurrence', 'recurFromCompletion', 'milestone', 'rank', 'parentId', 'watcherIds', 'type', 'estimate', 'cycleId'] as const;

function statusPatch(ctx: PredictContext, cur: TaskData, projectId: string | null, i: { statusId?: string; category?: StatusCategory }): Partial<TaskData> | null {
  const wf = statusesOf(projectId ? ctx.get(projectId) : undefined);
  const st = i.statusId ? wf.find((s) => s.id === i.statusId) : i.category ? (wf.find((s) => s.category === i.category) ?? { id: cur.statusId, category: i.category }) : undefined;
  if (!st) return null;
  return { statusId: st.id, category: st.category, completedAt: st.category === 'done' ? (cur.completedAt ?? new Date().toISOString()) : null };
}

const newTask = (i: Record<string, any>, ctx: PredictContext, extra: Partial<TaskData> = {}): Patch => {
  const parent = i.parentId ? ctx.get(i.parentId) : undefined;
  const projectId: string | null = parent ? (taskData(parent).projectId ?? null) : (i.projectId ?? null);
  const st = i.statusId ? statusesOf(projectId ? ctx.get(projectId) : undefined).find((s) => s.id === i.statusId) : undefined;
  const data: TaskData = {
    title: i.title,
    key: '',
    aliases: [],
    description: i.description ?? '',
    projectId,
    parentId: i.parentId ?? null,
    statusId: i.statusId ?? '',
    category: st?.category ?? 'todo',
    priority: i.priority ?? null,
    assigneeId: i.assigneeId ?? null,
    createdBy: ctx.actorId,
    watcherIds: [...new Set([ctx.actorId, i.assigneeId].filter(Boolean))] as string[],
    labelIds: i.labelIds ?? [],
    deps: [],
    startOn: i.startOn ?? null,
    startTime: i.startTime ?? null,
    dueOn: i.dueOn ?? null,
    recurrence: i.recurrence ?? null,
    recurFromCompletion: !!i.recurFromCompletion,
    repeatOf: null,
    occurrence: null,
    milestone: !!i.milestone,
    rank: i.rank ?? '',
    completedAt: null,
    createdAt: ctx.now,
    source: 'ui',
    fromTemplate: null,
    sourceMessageId: i.sourceMessageId ?? null,
    linked: [],
    type: i.type === 'task' ? null : (i.type ?? null),
    estimate: i.estimate ?? null,
    cycleId: i.cycleId ?? null,
    cycleAt: null,
    rolloverCount: 0,
    ...extra,
  };
  return { op: 'upsert', entity: { id: i.id, type: TASK, module: 'tasks', title: data.title, state: 'open', data: data as unknown as Record<string, unknown>, version: 0 } };
};

const setDeps = (ctx: PredictContext, from: string, fn: (deps: TaskDep[]) => TaskDep[]): Patch[] => {
  const cur = ctx.get(from);
  return cur ? [{ op: 'upsert', entity: withData(cur, { deps: fn(taskData(cur).deps) }) }] : [];
};

export const predictors: Record<string, Predictor> = {
  'tasks.task.create': (i, ctx) => (i.id ? [newTask(i, ctx)] : []),
  'tasks.task.update': (i, ctx) => {
    const cur = ctx.get(i.id);
    if (!cur) return [];
    const d = taskData(cur);
    const patch: Partial<TaskData> = {};
    for (const k of PLAIN) if (i[k] !== undefined) (patch as Record<string, unknown>)[k] = i[k];
    if (i.addLabelIds || i.removeLabelIds) patch.labelIds = [...new Set([...d.labelIds, ...(i.addLabelIds ?? [])])].filter((x) => !i.removeLabelIds?.includes(x));
    // development fields (L5d): 'task' is the default type (stored as none); an epic drops its points and cycle
    if (i.type === 'task') patch.type = null;
    if (i.type === 'epic') Object.assign(patch, { estimate: null, cycleId: null });
    let projectId = d.projectId;
    if (i.projectId !== undefined && i.projectId !== d.projectId) {
      projectId = i.projectId ?? null;
      patch.projectId = projectId;
      // the same category in the new workflow (the server maps the status the same way)
      Object.assign(patch, statusPatch(ctx, d, projectId, { category: d.category }) ?? {});
    }
    Object.assign(patch, statusPatch(ctx, d, projectId, i) ?? {});
    return [{ op: 'upsert', entity: withData(cur, patch) }];
  },
  'tasks.task.check': (i, ctx) => {
    const cur = ctx.get(i.id);
    const description = cur && setCheckLine(taskData(cur).description, { line: i.line ?? 0, text: i.text }, i.done);
    return cur && typeof description === 'string' ? [{ op: 'upsert', entity: withData(cur, { description }) }] : [];
  },
  'tasks.task.complete': (i, ctx) => {
    const cur = ctx.get(i.id);
    if (!cur) return [];
    const d = taskData(cur);
    return [{ op: 'upsert', entity: withData(cur, { ...statusPatch(ctx, d, d.projectId, { category: i.done ? 'done' : 'todo' }), category: i.done ? 'done' : 'todo', completedAt: i.done ? ctx.now : null }) }];
  },
  'tasks.task.delete': (i) => [{ op: 'delete', id: i.id }],
  'tasks.dependency.add': (i, ctx) => setDeps(ctx, i.from, (deps) => (deps.some((x) => x.taskId === i.to && x.type === i.type) ? deps : [...deps, { type: i.type, taskId: i.to }])),
  'tasks.dependency.remove': (i, ctx) => setDeps(ctx, i.from, (deps) => deps.filter((x) => !(x.taskId === i.to && x.type === i.type))),
  'tasks.label.create': (i) => {
    if (!i.id) return [];
    const data: LabelData = { name: i.name, color: i.color ?? 210 };
    return [{ op: 'upsert', entity: { id: i.id, type: LABEL, module: 'tasks', title: i.name, state: 'open', data: data as unknown as Record<string, unknown>, version: 0 } }];
  },
  'tasks.reminder.create': (i, ctx) => {
    if (!i.id) return [];
    const data: ReminderData = { taskId: i.taskId, personId: ctx.actorId, remindAt: new Date(i.remindAt).toISOString(), firedAt: null };
    return [{ op: 'upsert', entity: { id: i.id, type: REMINDER, module: 'tasks', title: 'Reminder', state: 'open', data: data as unknown as Record<string, unknown>, version: 0 } }];
  },
  'tasks.reminder.delete': (i) => [{ op: 'delete', id: i.id }],
  'tasks.template.delete': (i) => [{ op: 'delete', id: i.id }],
  'tasks.template.apply': (i, ctx) => {
    const tp = ctx.get(i.id);
    if (!tp || !i.newId) return [];
    const d = dataOf<TemplateData>(tp);
    const o = (i.overrides ?? {}) as { projectId?: string | null; title?: string; startOn?: string | null; dueOn?: string | null };
    const projectId = o.projectId !== undefined ? o.projectId : d.projectId;
    return [newTask({ id: i.newId, title: o.title ?? d.title, description: d.description, priority: d.priority, labelIds: d.labelIds, projectId, startOn: o.startOn ?? null, dueOn: o.dueOn ?? null }, ctx, { source: 'template', fromTemplate: i.id })];
  },
  'tasks.task.follow': (i, ctx) => {
    const cur = ctx.get(i.id);
    if (!cur) return [];
    const w = taskData(cur).watcherIds;
    return [{ op: 'upsert', entity: withData(cur, { watcherIds: i.on ? [...new Set([...w, ctx.actorId])] : w.filter((x) => x !== ctx.actorId) }) }];
  },
  // T1: a message dropped on the task shows in its Linked context at once; its source message is not listed twice
  'tasks.task.linkMessage': (i, ctx) => {
    const cur = ctx.get(i.taskId);
    if (!cur) return [];
    const d = taskData(cur);
    const linked = d.linked ?? [];
    if (d.sourceMessageId === i.messageId || linked.some((l) => l.messageId === i.messageId)) return [];
    return [{ op: 'upsert', entity: withData(cur, { linked: [...linked, { messageId: i.messageId, addedBy: ctx.actorId, at: ctx.now }] }) }];
  },
  'tasks.task.unlinkMessage': (i, ctx) => {
    const cur = ctx.get(i.taskId);
    if (!cur) return [];
    return [{ op: 'upsert', entity: withData(cur, { linked: (taskData(cur).linked ?? []).filter((l) => l.messageId !== i.messageId) }) }];
  },
  'tasks.task.markDuplicate': (i, ctx) => setDeps(ctx, i.id, (deps) => (deps.some((x) => x.taskId === i.of && x.type === 'duplicate') ? deps : [...deps, { type: 'duplicate', taskId: i.of }])),
  'tasks.project.create': (i, ctx) => {
    if (!i.id || !i.key) return [];
    const statuses: StatusDef[] = presetStatuses(i.preset ?? 'team').map((s) => ({ id: crypto.randomUUID(), name: s.name, category: s.category, wipLimit: s.wipLimit ?? null }));
    const data: ProjectData = {
      key: i.key,
      name: i.name,
      color: i.color ?? 210,
      isPrivate: !!i.isPrivate,
      memberIds: i.isPrivate ? [...new Set([...(i.memberIds ?? []), ctx.actorId])] : [],
      archived: false,
      development: i.preset === 'development',
      cadenceId: null,
      statuses,
      createdBy: ctx.actorId,
      createdAt: ctx.now,
    };
    return [{ op: 'upsert', entity: { id: i.id, type: PROJECT, module: 'tasks', title: i.name, state: 'open', data: data as unknown as Record<string, unknown>, version: 0 } }];
  },
  'tasks.project.setWorkflow': (i, ctx) => {
    const cur = ctx.get(i.id);
    if (!cur || cur.type !== PROJECT) return [];
    const statuses: StatusDef[] = (i.statuses as Array<Partial<StatusDef> & { name: string; category: StatusCategory }>).map((s) => ({ id: s.id ?? crypto.randomUUID(), name: s.name, category: s.category, wipLimit: s.wipLimit ?? null }));
    return [{ op: 'upsert', entity: { ...cur, data: { ...cur.data, statuses } } }];
  },
  'tasks.view.create': (i, ctx) => {
    if (!i.id) return [];
    const data: ViewData = { name: i.name, scope: i.scope, layout: i.layout ?? 'list', query: i.query ?? {}, groupBy: i.groupBy ?? 'none', sortBy: i.sortBy ?? 'manual', board: i.board ?? null, cycleBoard: i.cycleBoard ?? null, sharedProjectId: i.sharedProjectId ?? null, ownerId: ctx.actorId, createdAt: ctx.now };
    return [{ op: 'upsert', entity: { id: i.id, type: VIEW, module: 'tasks', title: i.name, state: 'open', data: data as unknown as Record<string, unknown>, version: 0 } }];
  },
  'tasks.view.update': (i, ctx) => {
    const cur = ctx.get(i.id);
    if (!cur || cur.type !== VIEW) return [];
    const patch: Record<string, unknown> = {};
    for (const k of ['name', 'scope', 'layout', 'query', 'groupBy', 'sortBy', 'board', 'cycleBoard', 'sharedProjectId'] as const) if (i[k] !== undefined) patch[k] = i[k];
    const name = (patch.name as string | undefined) ?? dataOf<ViewData>(cur).name;
    return [{ op: 'upsert', entity: patched(cur, patch, name || cur.title) }];
  },
  'tasks.view.delete': (i) => [{ op: 'delete', id: i.id }],
  // L5c: the kept plan shows at once (the newest live one of a scope wins until the server's snapshots arrive)
  'tasks.baseline.take': (i, ctx) => {
    if (!i.id) return [];
    const dates: BaselineData['dates'] = {};
    for (const id of i.taskIds as string[]) {
      const t = ctx.get(id);
      if (t?.type !== TASK) continue;
      const d = taskData(t);
      if (d.startOn || d.dueOn) dates[id] = [d.startOn, d.dueOn];
    }
    const data: BaselineData = { scope: i.scope, takenAt: ctx.now, takenBy: ctx.actorId, dates };
    return [{ op: 'upsert', entity: { id: i.id, type: BASELINE, module: 'tasks', title: 'Kept plan (Gantt baseline)', state: 'open', data: data as unknown as Record<string, unknown>, version: 0 } }];
  },
  'tasks.baseline.delete': (i) => [{ op: 'delete', id: i.id }],
  'tasks.project.update': (i, ctx) => {
    const cur = ctx.get(i.id);
    if (!cur || cur.type !== PROJECT) return [];
    const patch: Record<string, unknown> = {};
    for (const k of ['name', 'color', 'isPrivate', 'memberIds', 'archived', 'development'] as const) if (i[k] !== undefined) patch[k] = i[k];
    const name = (patch.name as string | undefined) ?? dataOf<ProjectData>(cur).name;
    return [{ op: 'upsert', entity: patched(cur, patch, name || cur.title) }];
  },
  // L5d: a cycle's name / goal / capacity show at once (its rhythm and the cycles a command makes arrive with the stream)
  'tasks.cycle.update': (i, ctx) => {
    const cur = ctx.get(i.id);
    if (!cur || cur.type !== CYCLE) return [];
    const patch: Record<string, unknown> = {};
    for (const k of ['name', 'goal', 'capacity'] as const) if (i[k] !== undefined) patch[k] = i[k] || null;
    const full: CycleData = { ...dataOf<CycleData>(cur), ...patch };
    return [{ op: 'upsert', entity: patched(cur, patch, full.name ? `Cycle ${full.number} · ${full.name}` : `Cycle ${full.number}`) }];
  },
};
