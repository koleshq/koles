/**
 * Where tasks shows itself around its screen (W2, ADR 0018 §7): the sections of its sidebar — Today, Upcoming, My tasks,
 * Projects, Views, Trash, Templates, Archived — which the shell draws next to the screen of every tasks pane
 * (`ClientModule.useSidebar`), and its section of a person's profile (the `personSections` slot): the open tasks of that
 * person that the viewer can see.
 */
import { useMemo } from 'react';
import { useMe, useModulePath, useSlots, type SidebarSection } from '@koles/client';
import { isMine, isOpen } from '../domain/query.ts';
import { route } from './app.tsx';
import { OPEN_COUNT_HINT, projectDialogRequest, useTasksData, type Project, type SavedView, type Task, type TasksData } from './model.ts';
import { CatIcon, Icon, ProjectDot } from './ui.tsx';

type Route = ReturnType<typeof route>;

/** The sections for a route and the module's data (pure — the tests call it). */
export function tasksSidebar(data: Pick<TasksData, 'tasks' | 'me' | 'today' | 'projects' | 'archived' | 'views' | 'projectById' | 'openCount'>, r: Route, canCreateProject: boolean): SidebarSection[] {
  const today = data.tasks.filter((t) => isMine(t, data.me) && isOpen(t) && ((!!t.startOn && t.startOn <= data.today) || (!!t.dueOn && t.dueOn <= data.today))).length;
  const project = (p: Project, count?: number) => ({
    id: `p-${p.id}`,
    label: p.name,
    sub: `p/${p.key}/list`,
    icon: <ProjectDot p={p} size={9} />,
    active: r.kind === 'project' && r.key === p.key,
    count,
    countHint: OPEN_COUNT_HINT,
    extra: p.isPrivate ? <Icon.lock size={10} className="text-zinc-300" /> : undefined,
    testId: `tasks-nav-project-${p.key}`,
  });
  const view = (v: SavedView) => ({
    id: `v-${v.id}`,
    label: v.name,
    sub: `v/${v.id}`,
    icon: <Icon.bookmark size={13} />,
    active: r.kind === 'view' && r.id === v.id,
    extra: v.sharedProjectId ? (
      <span title={`Shared with ${data.projectById.get(v.sharedProjectId)?.name ?? 'a project'}`}>
        <Icon.users size={11} className="text-zinc-300" />
      </span>
    ) : undefined,
    testId: `tasks-nav-view-${v.id}`,
  });
  const out: SidebarSection[] = [
    {
      id: 'home',
      rows: [
        { id: 'today', label: 'Today', sub: 'today', icon: <Icon.sun size={14} />, active: r.kind === 'today' || r.kind === 'unknown', count: today, countHint: 'Open tasks for you with When or a Deadline today or earlier', testId: 'tasks-nav-today' },
        { id: 'upcoming', label: 'Upcoming', sub: 'upcoming', icon: <Icon.upcoming size={14} />, active: r.kind === 'upcoming', testId: 'tasks-nav-upcoming' },
        { id: 'mine', label: 'My tasks', sub: 'mine', icon: <Icon.user size={14} />, active: r.kind === 'mine', testId: 'tasks-nav-mine' },
      ],
    },
    {
      id: 'projects',
      title: 'Projects',
      rows: data.projects.map((p) => project(p, data.openCount(p.id))),
      ...(canCreateProject ? { action: { label: 'New project', icon: <Icon.plus size={12} />, run: () => projectDialogRequest.set((q) => ({ id: 'new', n: (q?.n ?? 0) + 1 })), testId: 'nav-new-project' } } : {}),
    },
  ];
  if (data.views.length) out.push({ id: 'views', title: 'Views', rows: data.views.map(view) });
  out.push({
    id: 'more',
    rows: [
      { id: 'trash', label: 'Trash', sub: 'trash', icon: <Icon.trash size={14} />, active: r.kind === 'trash', testId: 'tasks-nav-trash' },
      { id: 'templates', label: 'Templates', sub: 'templates', icon: <Icon.stack size={14} />, active: r.kind === 'templates', testId: 'tasks-nav-templates' },
    ],
  });
  if (data.archived.length) out.push({ id: 'archived', title: `Archived (${data.archived.length})`, fold: 'closed', toggleTestId: 'nav-archived', rows: data.archived.map((p) => project(p)) });
  return out;
}

/** `ClientModule.useSidebar` of tasks: called by the shell inside the tab's module location. */
export function useTasksSidebar(): SidebarSection[] {
  const data = useTasksData();
  const me = useMe();
  const at = useModulePath().segments.join('/');
  const canCreate = me.commands.some((c) => c.name === 'tasks.project.create');
  return useMemo(() => tasksSidebar(data, route(at.split('/')), canCreate), [data, at, canCreate]);
}

/** The open tasks assigned to a person (what the viewer sees), deadline first, then by key. */
export function openTasksOf(tasks: readonly Task[], accountId: string): Task[] {
  return tasks
    .filter((t) => t.assigneeId === accountId && isOpen(t))
    .toSorted((a, b) => (a.dueOn ?? '9999').localeCompare(b.dueOn ?? '9999') || a.key.localeCompare(b.key, undefined, { numeric: true }));
}

const SHOWN = 30;

/** A person's profile, tasks' section: their open tasks; a row opens the task (`t/KEY`). */
export function PersonTasks({ accountId }: { accountId: string }) {
  const data = useTasksData();
  const host = useSlots();
  const list = useMemo(() => openTasksOf(data.tasks, accountId), [data.tasks, accountId]);
  return (
    <div data-testid="person-tasks">
      <h2 className="mb-2 flex items-baseline gap-2 text-[13px] font-semibold text-zinc-900">
        Open tasks <span className="font-normal text-zinc-500 tabular-nums">{list.length}</span>
      </h2>
      {list.length === 0 ? (
        <div className="rounded-md border border-dashed border-zinc-200 px-3 py-4 text-[12.5px] text-zinc-500">Nothing open is assigned to them in projects you can see.</div>
      ) : (
        <ul className="divide-y divide-zinc-100 rounded-md border border-zinc-200">
          {list.slice(0, SHOWN).map((t) => {
            const p = t.projectId ? data.projectById.get(t.projectId) : undefined;
            return (
              <li key={t.id}>
                <a
                  href={host.href(t.id) ?? '#'}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                    e.preventDefault();
                    host.open(t.id);
                  }}
                  className="flex h-9 items-center gap-2 px-3 text-[13px] hover:bg-zinc-50"
                  data-testid="person-task"
                  data-key={t.key}
                >
                  <CatIcon cat={t.category} size={14} />
                  <span className="w-16 shrink-0 font-mono text-[11.5px] text-zinc-500">{t.key}</span>
                  <span className="min-w-0 flex-1 truncate text-zinc-900">{t.title}</span>
                  {p && (
                    <span className="flex shrink-0 items-center gap-1 text-[11.5px] text-zinc-500">
                      <ProjectDot p={p} size={8} /> {p.name}
                    </span>
                  )}
                  {t.dueOn && <span className={`shrink-0 text-[11.5px] tabular-nums ${t.dueOn < data.today ? 'text-red-600' : 'text-zinc-500'}`}>{t.dueOn}</span>}
                </a>
              </li>
            );
          })}
        </ul>
      )}
      {list.length > SHOWN && <div className="mt-1.5 text-[12px] text-zinc-500">and {list.length - SHOWN} more</div>}
    </div>
  );
}
