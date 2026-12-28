/**
 * Where tasks shows itself around its screen (W2, ADR 0018 §7): the sections of its sidebar for a route — the same rows
 * and test ids the module's own navigation had — and a person's open tasks for the profile's `personSections` slot.
 */
import { describe, expect, it } from 'vitest';
import { openTasksOf, tasksSidebar } from '../src/client/nav.tsx';
import { route } from '../src/client/app.tsx';
import type { Project, SavedView, Task, TasksData } from '../src/client/model.ts';

const ME = 'me-1';
const project = (key: string, over: Partial<Project> = {}) => ({ id: `p-${key}`, key, name: `Project ${key}`, color: 'indigo', isPrivate: false, archived: false, ...over }) as unknown as Project;
const task = (key: string, over: Partial<Task> = {}) =>
  ({ id: `t-${key}`, key, title: key, category: 'todo', assigneeId: ME, projectId: 'p-WEB', createdBy: ME, startOn: null, dueOn: null, ...over }) as unknown as Task;

function data(over: Partial<TasksData> = {}) {
  const projects = [project('GEN'), project('WEB')];
  return {
    me: ME,
    today: '2026-09-28',
    tasks: [task('WEB-1', { dueOn: '2026-09-27' }), task('WEB-2'), task('WEB-3', { category: 'done', dueOn: '2026-09-01' })],
    projects,
    archived: [project('OLD', { archived: true })],
    views: [{ id: 'v1', name: 'Hot first', sharedProjectId: null } as unknown as SavedView],
    projectById: new Map(projects.map((p) => [p.id, p])),
    openCount: (id: string) => (id === 'p-WEB' ? 2 : 0),
    ...over,
  } as Pick<TasksData, 'tasks' | 'me' | 'today' | 'projects' | 'archived' | 'views' | 'projectById' | 'openCount'>;
}

const ids = (s: ReturnType<typeof tasksSidebar>) => s.flatMap((x) => x.rows.map((r) => r.testId));

describe('the tasks sidebar', () => {
  it('Today · Upcoming · My tasks, Projects (with “New project”), Views, Trash · Templates, Archived folded', () => {
    const s = tasksSidebar(data(), route(['today']), true);
    expect(s.map((x) => x.id)).toEqual(['home', 'projects', 'views', 'more', 'archived']);
    expect(ids(s)).toEqual([
      'tasks-nav-today',
      'tasks-nav-upcoming',
      'tasks-nav-mine',
      'tasks-nav-project-GEN',
      'tasks-nav-project-WEB',
      'tasks-nav-view-v1',
      'tasks-nav-trash',
      'tasks-nav-templates',
      'tasks-nav-project-OLD',
    ]);
    expect(s.find((x) => x.id === 'projects')!.action?.testId).toBe('nav-new-project');
    expect(s.find((x) => x.id === 'archived')).toMatchObject({ title: 'Archived (1)', fold: 'closed', toggleTestId: 'nav-archived' });
    // Today counts my open tasks planned or due today or earlier; a project its open tasks
    expect(s[0]!.rows[0]).toMatchObject({ active: true, count: 1 });
    expect(s[1]!.rows.find((r) => r.testId === 'tasks-nav-project-WEB')).toMatchObject({ count: 2, sub: 'p/WEB/list' });
  });

  it('the active row follows the route; no “New project” without the right; no Views / Archived when there are none', () => {
    const s = tasksSidebar(data({ views: [], archived: [] }), route(['p', 'web', 'board']), false);
    expect(s.map((x) => x.id)).toEqual(['home', 'projects', 'more']);
    expect(s.flatMap((x) => x.rows).filter((r) => r.active).map((r) => r.testId)).toEqual(['tasks-nav-project-WEB']);
    expect(s[1]!.action).toBeUndefined();
    expect(tasksSidebar(data(), route(['somewhere']), true)[0]!.rows[0]!.active).toBe(true); // an unknown path is Today
  });
});

describe('a person’s open tasks (profile)', () => {
  it('assigned to them and open, earliest deadline first', () => {
    const list = [task('A-1', { dueOn: '2026-10-05' }), task('A-2', { dueOn: '2026-09-30' }), task('A-3'), task('A-4', { category: 'done' }), task('A-5', { assigneeId: 'other' }), task('A-6', { category: 'doing' })];
    expect(openTasksOf(list, ME).map((t) => t.key)).toEqual(['A-2', 'A-1', 'A-3', 'A-6']);
    expect(openTasksOf(list, 'nobody')).toEqual([]);
  });
});
