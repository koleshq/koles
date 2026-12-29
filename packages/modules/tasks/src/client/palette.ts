/**
 * What tasks puts into the command palette (ADR 0016 §3): Go to (screens, projects, saved views), New task (the quick
 * add) and "New task: <query>", and actions on the selection of the open list — the same actions as the keys. Items
 * that write name their command, so a role that may not run it does not see them.
 */
import type { ClientEntity, IconName, PaletteItem, PaletteSource } from '@koles/client';
import { browserTimeZone } from '@koles/client';
import { cycleByToken, cyclesOf } from '../domain/cycles.ts';
import { dayIn } from '../domain/dates.ts';
import { BASELINE, CYCLE, PROJECT, TASK, TEMPLATE, VIEW, type BaselineData, type CycleData, type ProjectData, type TemplateData, type ViewData } from '../shared.ts';
import { dataOf } from './snapshot.ts';
import { activeScreen, lastEntities, pickerRequest, projectDialogRequest, quickAddRequest, saveViewRequest, screenActions, templateRequest, type PickerKind } from './model.ts';

const GO: Array<[string, string, IconName, string[]]> = [
  ['today', 'Go to Today', 'sun', ['today', 'сегодня']],
  ['upcoming', 'Go to Upcoming', 'calendarDays', ['upcoming', 'next days', 'week', 'предстоящие']],
  ['mine', 'Go to My tasks', 'tasks', ['my tasks', 'mine', 'assigned', 'мои задачи']],
  ['trash', 'Go to Trash', 'trash', ['trash', 'deleted', 'bin', 'корзина']],
  ['templates', 'Go to Templates', 'template', ['templates', 'шаблоны']],
];

const PICK: Array<[PickerKind, string, string, string]> = [
  ['status', 'Set status…', 'S', 'tasks.task.update'],
  ['assignee', 'Assign…', 'A', 'tasks.task.update'],
  ['priority', 'Set priority…', 'P', 'tasks.task.update'],
  ['labels', 'Labels…', 'L', 'tasks.task.update'],
  ['when', 'Plan for a day (When)…', 'W', 'tasks.task.update'],
  ['deadline', 'Set deadline…', 'D', 'tasks.task.update'],
  ['project', 'Move to project…', 'M', 'tasks.task.update'],
  ['repeat', 'Repeat…', 'R', 'tasks.task.update'],
  ['remind', 'Remind me…', 'H', 'tasks.reminder.create'],
];

const DEV_PICK: Array<[PickerKind, string, string, string]> = [
  ['cycle', 'Add to a cycle / the backlog…', 'C', 'tasks.task.update'],
  ['type', 'Set type (Epic, Story, Task, Bug, Spike)…', 'T', 'tasks.task.update'],
  ['estimate', 'Estimate in story points…', 'N', 'tasks.task.update'],
];

/** Run in the tasks screen: open it first when the palette was called elsewhere, then act once it listens. */
const inTasks = (c: { openModule(m: string): void }, fn: () => void) => {
  const away = !location.pathname.includes('/m/tasks');
  if (away) c.openModule('tasks');
  setTimeout(fn, away ? 250 : 30);
};

export const palette: PaletteSource = (ctx) => {
  lastEntities.set(() => (type: string) => ctx.entities(type));
  const items: PaletteItem[] = GO.map(([sub, title, icon, keywords]) => ({ id: `tasks.go.${sub}`, title, group: 'navigation', icon, hint: 'Tasks', keywords: ['tasks', ...keywords], run: (c) => c.navigate(`/m/tasks/${sub}`) }));
  for (const e of ctx.entities(PROJECT)) {
    const p = dataOf<ProjectData>(e);
    if (p.archived) continue;
    items.push({ id: `tasks.go.project.${e.id}`, title: `Go to ${p.name}`, group: 'navigation', icon: 'folder', hint: `Project · ${p.key}`, keywords: ['project', p.key.toLowerCase()], run: (c) => c.navigate(`/m/tasks/p/${p.key}/list`) });
  }
  // development projects (L5d-2): the page of the running cycle of each, and every cycle by its name (“cycle 14”)
  const cycles = ctx.entities(CYCLE).map((e) => ({ ...dataOf<CycleData>(e), id: e.id }));
  const today = dayIn(browserTimeZone() ?? 'UTC');
  for (const e of ctx.entities(PROJECT)) {
    const p = dataOf<ProjectData>(e);
    if (p.archived || !p.development || !p.cadenceId) continue;
    const cur = cycleByToken(cyclesOf(cycles, p.cadenceId), 'current', today);
    if (cur)
      items.push({ id: `tasks.go.cycle.${e.id}`, title: `Go to the current cycle — ${p.name} (Cycle ${cur.number})`, group: 'navigation', icon: 'cycle', hint: `Cycle ${cur.number} · ${p.key}`, keywords: ['cycle', 'current cycle', 'sprint', 'go to current cycle', p.key.toLowerCase(), 'цикл'], run: (c) => c.navigate(`/m/tasks/cycle/${cur.id}`) });
  }
  for (const e of ctx.entities(VIEW)) {
    const v = dataOf<ViewData>(e);
    items.push({ id: `tasks.go.view.${e.id}`, title: `Go to ${v.name}`, group: 'navigation', icon: 'bookmark', hint: 'Saved view', keywords: ['view'], run: (c) => c.navigate(`/m/tasks/v/${e.id}`) });
  }
  items.push({
    id: 'tasks.quick',
    title: 'New task',
    group: 'commands',
    icon: 'plus',
    hint: 'Tasks · Q',
    keywords: ['add', 'create', 'task', 'todo', 'новая задача'],
    command: 'tasks.task.create',
    // after the palette closed and gave the focus back
    run: (c) => inTasks(c, () => quickAddRequest.set((r) => ({ n: (r?.n ?? 0) + 1 }))),
  });
  for (const e of ctx.entities(TEMPLATE)) {
    const tp = dataOf<TemplateData>(e);
    items.push({ id: `tasks.template.${e.id}`, title: `New task from template: ${tp.name}`, group: 'commands', icon: 'template', hint: 'Tasks · template', keywords: ['template', 'new task', tp.name.toLowerCase()], command: 'tasks.template.apply', run: (c) => inTasks(c, () => templateRequest.set((r) => ({ templateId: e.id, n: (r?.n ?? 0) + 1 }))) });
  }
  items.push({
    id: 'tasks.project.new',
    title: 'New project',
    group: 'commands',
    icon: 'plus',
    hint: 'Tasks',
    keywords: ['project', 'create project', 'add project', 'новый проект'],
    command: 'tasks.project.create',
    run: (c) => inTasks(c, () => projectDialogRequest.set((r) => ({ id: 'new', n: (r?.n ?? 0) + 1 }))),
  });
  if (ctx.query) {
    items.push({
      id: 'tasks.new',
      title: `New task: ${ctx.query}`,
      group: 'commands',
      icon: 'plus',
      hint: 'Tasks',
      command: 'tasks.task.create',
      fromQuery: true,
      run: (c) => {
        const id = crypto.randomUUID();
        // in the space's first project (visible to everyone), like the list's field — not a private task
        const project = c.entities(PROJECT).find((p) => dataOf<ProjectData>(p).key === 'GEN') ?? c.entities(PROJECT)[0];
        c.execute('tasks.task.create', { id, title: c.query, projectId: project?.id ?? null });
        c.openEntity(id, 'tasks');
      },
    });
  }
  // actions on the selection (or the cursor row) of the open list — of the focused pane (ADR 0018 §7)
  const sel = activeScreen.get()?.selection.get() ?? { ids: new Set<string>(), cursor: null };
  const n = sel.ids.size || (sel.cursor ? 1 : 0);
  const acts = screenActions.get();
  if (acts?.canSaveView && location.pathname.includes('/m/tasks'))
    items.push({ id: 'tasks.view.save', title: 'Save view', group: 'commands', icon: 'bookmark', hint: 'Tasks · the filters of this list', keywords: ['view', 'save filters', 'bookmark'], command: 'tasks.view.create', run: () => void setTimeout(() => saveViewRequest.set((x) => x + 1), 30) });
  if (n && acts && location.pathname.includes('/m/tasks')) {
    const onTask = /\/m\/tasks\/t\//.test(location.pathname) && !sel.ids.size;
    const what = sel.ids.size ? `${n} selected` : onTask ? 'this task' : 'the task under the cursor';
    items.push(
      { id: 'tasks.sel.done', title: `Mark done / reopen — ${what}`, group: 'commands', icon: 'check', hint: 'Space', keywords: ['done', 'complete', 'close', 'reopen'], command: 'tasks.task.complete', run: () => acts.done(acts.targets()) },
      { id: 'tasks.sel.trash', title: `Move to Trash — ${what}`, group: 'commands', icon: 'trash', hint: '⌫', keywords: ['delete', 'remove', 'trash'], command: 'tasks.task.delete', run: () => acts.trash(acts.targets()) },
    );
    // development projects (L5d): cycle, type, points — offered while the space has a development project
    const dev = !!lastEntities.get()?.('tasks.project').some((e) => (e.data as { development?: boolean }).development);
    for (const [kind, title, key, command] of dev ? [...PICK, ...DEV_PICK] : PICK)
      items.push({ id: `tasks.sel.${kind}`, title: `${title} — ${what}`, group: 'commands', icon: 'chevronRight', hint: key, keywords: [kind], command, run: () => void setTimeout(() => pickerRequest.set((r) => ({ kind, n: (r?.n ?? 0) + 1 })), 30) });
    // one task: the actions of its ⋯ menu
    const one = acts.targets();
    if (one.length === 1) {
      const id = one[0]!;
      const { breakdown } = acts;
      items.push(
        { id: 'tasks.one.duplicate', title: `Duplicate — ${what}`, group: 'commands', icon: 'copy', hint: 'Tasks', keywords: ['copy', 'duplicate'], command: 'tasks.task.duplicate', run: () => acts.duplicate(id) },
        { id: 'tasks.one.template', title: `Save as template — ${what}`, group: 'commands', icon: 'template', hint: 'Tasks', keywords: ['template'], command: 'tasks.template.create', run: () => acts.saveTemplate(id) },
        ...(breakdown ? [{ id: 'tasks.one.breakdown', title: `Break down — ${what}`, group: 'commands', icon: 'ai', hint: 'Tasks · subtasks', keywords: ['break down', 'subtasks', 'decompose', 'ai', 'разбей'], command: 'tasks.task.create', run: () => breakdown(id) } satisfies PaletteItem] : []),
        { id: 'tasks.one.link', title: `Copy link — ${what}`, group: 'commands', icon: 'link', hint: 'Tasks', keywords: ['link', 'url', 'share'], run: () => acts.copyLink(id) },
      );
    }
  }
  return items;
};

/** Open a task from the palette / search at its own address (ADR 0017 §3): `t/KEY` (the id until the key is known). */
/**
 * Where the discussion of one of this module's objects opens (T1, D31): a task's — its Discussion tab, a cycle's — its
 * “Retro & discussion”; null — not a discussion of ours (the shell hands a bound `core.discussion` to the module of its
 * object: an inbox item, the messenger's Objects section).
 */
export function discussionAddress(discussion: { type: string; data: Record<string, unknown> } | undefined, get: (type: string) => readonly ClientEntity[]): string | null {
  if (discussion?.type !== 'core.discussion') return null;
  const subjectId = discussion.data.subjectId;
  if (typeof subjectId !== 'string') return null;
  if (discussion.data.subjectType === CYCLE || get(CYCLE).some((x) => x.id === subjectId)) return `cycle/${subjectId}/discussion`;
  const t = get(TASK).find((x) => x.id === subjectId);
  if (!t && discussion.data.subjectType !== TASK) return null;
  return `t/${(t?.data as { key?: string } | undefined)?.key || subjectId}/discussion`;
}

export function openEntity(id: string, nav: { navigate(sub: string): void }) {
  const all = lastEntities.get();
  // the discussion of a task or a cycle opens in its tab
  const discussion = all ? discussionAddress(all('core.discussion').find((x) => x.id === id), all) : null;
  if (discussion) return nav.navigate(discussion);
  // a cycle (L5d-2) opens its page
  if (lastEntities.get()?.(CYCLE).some((x) => x.id === id)) return nav.navigate(`cycle/${id}`);
  // a kept plan (L5c) opens the Gantt it belongs to: its project's, or its saved view
  const plan = lastEntities.get()?.(BASELINE).find((x) => x.id === id);
  if (plan) {
    const [kind, scopeId] = dataOf<BaselineData>(plan).scope.split(':');
    if (kind === 'view') return nav.navigate(`v/${scopeId}`);
    const p = lastEntities.get()?.(PROJECT).find((x) => x.id === scopeId);
    return nav.navigate(p && dataOf<ProjectData>(p).key ? `p/${dataOf<ProjectData>(p).key}/gantt` : 'today');
  }
  const e = lastEntities.get()?.(TASK).find((x) => x.id === id);
  const key = (e?.data as { key?: string } | undefined)?.key;
  nav.navigate(`t/${key || id}`);
}
