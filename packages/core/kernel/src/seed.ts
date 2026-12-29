/**
 * Dev/test identity (KOLES_SEED=1): two team spaces, three people with verified addresses. No passwords — people
 * sign in with the email code (the dev mailbox shows it). Accounts and spaces are core data (ADR 0012); module
 * data is seeded by onEnable. The addresses are on non-public domains, so the personal-space rule (ADR 0012 §3)
 * creates no personal space for them.
 */
import pg from 'pg';
import { as, CORE_ROLE } from './db.ts';
import type { Kernel } from './kernel.ts';

export const DEV = {
  alex: '0199a000-0000-7000-8000-00000000a1e0',
  maria: '0199a000-0000-7000-8000-0000000a4a1a',
  bob: '0199a000-0000-7000-8000-000000000b0b',
  acme: '0199a000-0000-7000-8000-00000000ac3e',
  globex: '0199a000-0000-7000-8000-0000009100e0',
} as const;

export const DEV_EMAIL = { alex: 'alex@acme.test', maria: 'maria@acme.test', bob: 'bob@globex.test' } as const;

/**
 * `demo` (default: KOLES_SEED=1, i.e. the dev and e2e servers) also fills the spaces with work to click through — through
 * the modules' own commands, by name, only for the modules that are enabled. Tests get the bare identity.
 */
export async function seedDev(adminUrl: string, k: Kernel, modules = k.moduleNames, opts: { demo?: boolean } = {}) {
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    await c.query(
      `insert into core.account (id, email, name, email_verified) values ($1, $4, 'Alex', true), ($2, $5, 'Maria', true), ($3, $6, 'Bob', true)
       on conflict (id) do nothing`,
      [DEV.alex, DEV.maria, DEV.bob, DEV_EMAIL.alex, DEV_EMAIL.maria, DEV_EMAIL.bob],
    );
    await c.query(`insert into core.tenant (id, name, slug, kind) values ($1, 'Acme', 'acme', 'team'), ($2, 'Globex', 'globex', 'team') on conflict (id) do nothing`, [DEV.acme, DEV.globex]);
    await c.query(
      `insert into core.membership (tenant_id, account_id, role) values ($1, $3, 'owner'), ($1, $4, 'member'), ($2, $5, 'owner')
       on conflict do nothing`,
      [DEV.acme, DEV.globex, DEV.alex, DEV.maria, DEV.bob],
    );
  } finally {
    await c.end();
  }
  for (const [tenant, owner] of [
    [DEV.acme, DEV.alex],
    [DEV.globex, DEV.bob],
  ] as const) {
    await k.licenseFor(modules);
    for (const m of modules) if (k.licensed(m)) await k.setEnabled(tenant, owner, m, true);
  }
  if ((opts.demo ?? process.env.KOLES_SEED === '1') && modules.includes('tasks')) await seedTasks(k);
}

/** Stable ids: the seed runs on every start of a dev server, and each step is idempotent by its command key. */
const SEED = {
  web: '0199a000-0000-7000-8000-00000000e0b1',
  labelFrontend: '0199a000-0000-7000-8000-00000000fe01',
  labelDesign: '0199a000-0000-7000-8000-00000000de51',
  launch: '0199a000-0000-7000-8000-0000000017a1',
  copy: '0199a000-0000-7000-8000-0000000017a2',
  analytics: '0199a000-0000-7000-8000-0000000017a3',
  events: '0199a000-0000-7000-8000-0000000017a4',
  safari: '0199a000-0000-7000-8000-0000000017a5',
  blog: '0199a000-0000-7000-8000-0000000017a6',
  offsite: '0199a000-0000-7000-8000-0000000017a7',
  dates: '0199a000-0000-7000-8000-0000000017a8',
  standup: '0199a000-0000-7000-8000-0000000017a9',
  standupReminder: '0199a000-0000-7000-8000-00000000e3e1',
  bugTemplate: '0199a000-0000-7000-8000-00000000b7e1',
  myOpenView: '0199a000-0000-7000-8000-00000000f1e1',
  // development mode (L5d-1): the project Core, its epic with three stories, a bug, and work of the cycle that is over
  core: '0199a000-0000-7000-8000-00000000c0e1',
  coreEpic: '0199a000-0000-7000-8000-00000000c0e2',
  coreForm: '0199a000-0000-7000-8000-00000000c0e3',
  coreInvite: '0199a000-0000-7000-8000-00000000c0e4',
  coreWorkspace: '0199a000-0000-7000-8000-00000000c0e5',
  coreBug: '0199a000-0000-7000-8000-00000000c0e6',
  coreRolled: '0199a000-0000-7000-8000-00000000c0e7',
  coreDone: '0199a000-0000-7000-8000-00000000c0e8',
  coreNext: '0199a000-0000-7000-8000-00000000c0e9',
} as const;

/**
 * Tasks demo (plan §6 L5a-1, L5a-2): Acme gets General (GEN, simple workflow — from onEnable) and Web (WEB, team
 * workflow: Backlog / To do / In progress / In review / Done / Cancelled) with subtasks, labels, priorities and a blocking
 * link; a task repeating every weekday with Alex's reminder a day after the first seed, the template "Bug report" (three
 * subtasks) and Alex's saved view "My open in Web". Globex keeps its single project (General). Nothing here touches
 * accounts or spaces.
 *
 * Development (ADR 0015, L5d-1): Core (CORE, development workflow, two-week cycles) — its first cycle started two weeks ago,
 * so Cycle 1 is over, Cycle 2 runs, Cycle 3 is next. The epic "Self-serve signup" with three stories (3, 5, 8 points) and a
 * bug in Cycle 2, a story planned for Cycle 3, and in Cycle 1 one done task and one open: the job `cycles` closes Cycle 1 on
 * its first tick (every minute on a dev server) and the open one rolls into Cycle 2 (↻1).
 */
async function seedTasks(k: Kernel) {
  const run = async (step: string, command: string, input: Record<string, unknown>, actorId: string = DEV.alex) =>
    (await k.execute({ tenantId: DEV.acme, actorId, source: 'system', command, input, key: `seed:tasks:${step}` })).result as { id: string; statusIds?: string[] };
  const project = (key: string) =>
    k.db.tx(DEV.acme, DEV.alex, async (tx) => (await as(tx, CORE_ROLE), await tx.query(`select id, data from core.entity where tenant_id = $1 and type = 'tasks.project' and data->>'key' = $2`, [DEV.acme, key])).rows[0] as { id: string; data: { statuses: Array<{ id: string; name: string }> } } | undefined);
  const gen = (await project('GEN'))?.id;
  await run('web', 'tasks.project.create', { id: SEED.web, name: 'Web', key: 'WEB', preset: 'team' });
  await run('label-frontend', 'tasks.label.create', { id: SEED.labelFrontend, name: 'frontend' });
  await run('label-design', 'tasks.label.create', { id: SEED.labelDesign, name: 'design' });
  await run('launch', 'tasks.task.create', { id: SEED.launch, title: 'Launch the new website', projectId: SEED.web, priority: 'high', assigneeId: DEV.alex, labelIds: [SEED.labelDesign], description: 'Go live before the conference.' });
  await run('copy', 'tasks.task.create', { id: SEED.copy, title: 'Write the landing copy', parentId: SEED.launch, assigneeId: DEV.maria, priority: 'medium' });
  await run('analytics', 'tasks.task.create', { id: SEED.analytics, title: 'Set up analytics', parentId: SEED.launch, assigneeId: DEV.alex });
  await run('events', 'tasks.task.create', { id: SEED.events, title: 'Define the signup events', parentId: SEED.analytics, priority: 'low' });
  await run('safari', 'tasks.task.create', { id: SEED.safari, title: 'Fix the signup form on Safari', projectId: SEED.web, priority: 'urgent', assigneeId: DEV.maria, labelIds: [SEED.labelFrontend] });
  await run('blog', 'tasks.task.create', { id: SEED.blog, title: 'Migrate the blog to the new CMS', projectId: SEED.web, priority: 'medium' });
  await run('blocks', 'tasks.dependency.add', { from: SEED.safari, to: SEED.launch, type: 'blocks' });
  // statuses of the team workflow by category: the Safari fix is in progress, the landing copy is in review
  await run('safari-doing', 'tasks.task.update', { id: SEED.safari, category: 'doing' });
  const review = (await project('WEB'))?.data.statuses.find((x) => x.name === 'In review');
  if (review) await run('copy-review', 'tasks.task.update', { id: SEED.copy, statusId: review.id });
  await run('standup', 'tasks.task.create', {
    id: SEED.standup,
    title: 'Check the error dashboard',
    projectId: SEED.web,
    assigneeId: DEV.alex,
    recurrence: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
  });
  await run('standup-reminder', 'tasks.reminder.create', { id: SEED.standupReminder, taskId: SEED.standup, remindAt: new Date(Date.now() + 86_400_000).toISOString() });
  await run('bug-template', 'tasks.template.create', { id: SEED.bugTemplate, fromTaskId: SEED.safari, name: 'Bug report' });
  await run('bug-template-body', 'tasks.template.update', {
    id: SEED.bugTemplate,
    title: 'Bug: ',
    description: 'Steps to reproduce:\n\nExpected:\n\nActual:',
    priority: 'high',
    subtasks: [
      { title: 'Reproduce', description: '', priority: null },
      { title: 'Fix', description: '', priority: null },
      { title: 'Verify on staging', description: '', priority: null },
    ],
  });
  await run('my-open-view', 'tasks.view.create', {
    id: SEED.myOpenView,
    name: 'My open in Web',
    scope: SEED.web,
    layout: 'list',
    query: { assignees: ['me'], cats: ['todo', 'doing'] },
    groupBy: 'status',
    sortBy: 'priority',
  });
  await seedDevelopment(k, run);
  if (gen) {
    await run('offsite', 'tasks.task.create', { id: SEED.offsite, title: 'Book the team offsite', projectId: gen, priority: 'low', dueOn: '2026-10-30' });
    await run('dates', 'tasks.task.create', { id: SEED.dates, title: 'Collect dates from everyone', parentId: SEED.offsite, assigneeId: DEV.maria });
  }
}

/** Core: the development demo (see seedTasks). The cycles come from the project's rhythm; the seed reads their ids from the graph. */
async function seedDevelopment(k: Kernel, run: (step: string, command: string, input: Record<string, unknown>) => Promise<unknown>) {
  await run('core', 'tasks.project.create', { id: SEED.core, name: 'Core', key: 'CORE', preset: 'development', firstCycleOn: new Date(Date.now() - 14 * 86_400_000).toISOString().slice(0, 10) });
  const [c1, c2, c3] = await k.db.tx(DEV.acme, DEV.alex, async (tx) => {
    await as(tx, CORE_ROLE);
    const cad = (await tx.query(`select data->>'cadenceId' as c from core.entity where id = $1`, [SEED.core])).rows[0]?.c as string | undefined;
    const rows = cad ? (await tx.query(`select id from core.entity where type = 'tasks.cycle' and data->>'cadenceId' = $1 order by (data->>'number')::int`, [cad])).rows : [];
    return (rows as Array<{ id: string }>).map((r) => r.id);
  });
  if (!c1 || !c2 || !c3) return;
  const task = (step: string, input: Record<string, unknown>) => run(step, 'tasks.task.create', input);
  await task('core-epic', { id: SEED.coreEpic, title: 'Self-serve signup', projectId: SEED.core, type: 'epic', assigneeId: DEV.alex, description: 'A team signs up, names its space and invites people without talking to sales.' });
  await task('core-form', { id: SEED.coreForm, title: 'Signup form: email and code', parentId: SEED.coreEpic, type: 'story', estimate: 3, cycleId: c2, assigneeId: DEV.maria });
  await task('core-invite', { id: SEED.coreInvite, title: 'Invite teammates during signup', parentId: SEED.coreEpic, type: 'story', estimate: 5, cycleId: c2, assigneeId: DEV.alex });
  await task('core-workspace', { id: SEED.coreWorkspace, title: 'Workspace name step', parentId: SEED.coreEpic, type: 'story', estimate: 8, cycleId: c3 });
  await task('core-bug', { id: SEED.coreBug, title: 'Signup breaks on Safari 16', projectId: SEED.core, type: 'bug', estimate: 2, cycleId: c2, priority: 'urgent', assigneeId: DEV.maria });
  await run('core-bug-doing', 'tasks.task.update', { id: SEED.coreBug, category: 'doing' });
  await task('core-next', { id: SEED.coreNext, title: 'Onboarding checklist API', projectId: SEED.core, type: 'story', cycleId: c3 });
  // Cycle 1 is over: the done spike stays in it, the open task rolls into Cycle 2 on the job's first tick
  await task('core-done', { id: SEED.coreDone, title: 'Spike: email provider limits', projectId: SEED.core, type: 'spike', estimate: 2, cycleId: c1, assigneeId: DEV.alex });
  await run('core-done-done', 'tasks.task.update', { id: SEED.coreDone, category: 'done' });
  await task('core-rolled', { id: SEED.coreRolled, title: 'Rate-limit signup by IP', projectId: SEED.core, estimate: 3, cycleId: c1, assigneeId: DEV.maria });
}
