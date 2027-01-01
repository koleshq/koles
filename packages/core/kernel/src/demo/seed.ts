/**
 * One workspace of the demo (ADR 0029): `content.ts` written through the ordinary bus, as an import writes history — with its
 * authors and times, and telling nobody. The same content and the same ids for the same workspace, whenever it runs; only the
 * days move, so that the plan is always under way. Modules are reached by the names of their commands: the core imports none.
 */
import { createHash } from 'node:crypto';
import { as, CORE_ROLE } from '../db.ts';
import type { BatchStep, Kernel } from '../kernel.ts';
import { ownIds } from './policy.ts';
import { BLOCKS, CHANNELS, COMPANY, FRESH, PEOPLE, PROJECTS, STATUSES, VISITOR_NAME, WELCOME, type Colleague, type Post, type Project, type Task, type Who } from './content.ts';

/** A stable uuid for a name (v5-shaped). */
export function demoId(name: string): string {
  const h = createHash('sha1').update(`koles:demo:${name}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

/**
 * The colleagues are the same accounts in every workspace: nobody can sign in as them, and what they wrote is a workspace's own.
 * `.invalid` (RFC 2606) can receive no mail.
 */
export const colleagueId = (who: Colleague) => demoId(`person:${who}`);
const COLLEAGUES = Object.keys(PEOPLE) as Colleague[];

export interface Place {
  tenantId: string;
  slug: string;
  accountId: string;
  email: string;
}

/** Who and where, from the name of a workspace. */
export const placeOf = (name: string): Place => ({ tenantId: demoId(`${name}:space`), slug: `demo-${name}`, accountId: demoId(`${name}:visitor`), email: `guest-${name}@demo.invalid` });

/** The accounts of the colleagues; again and again is fine. */
export async function seedColleagues(k: Kernel): Promise<void> {
  await k.db.tx(demoId('people'), colleagueId('maya'), async (tx) => {
    await as(tx, CORE_ROLE);
    for (const who of COLLEAGUES)
      await tx.query(`insert into core.account (id, email, name, email_verified, time_zone) values ($1, $2, $3, true, $4) on conflict (id) do nothing`, [colleagueId(who), `${who}@acorn-bikes.invalid`, PEOPLE[who].name, PEOPLE[who].zone]);
  });
}

const dayFrom = (now: Date, days: number) => new Date(now.getTime() + days * 86_400_000).toISOString().slice(0, 10);

/** The workspace, its people, its modules and everything in it. */
export async function seedWorkspace(k: Kernel, p: Place, now = new Date()): Promise<void> {
  const { tenantId } = p;
  const owner = colleagueId('maya');
  const idOf = (name: string) => `${ownIds(tenantId)}${demoId(`${tenantId}:${name}`).slice(13)}`;
  const person = (who: Who) => (who === 'you' ? p.accountId : colleagueId(who));
  /** In the past, whatever the hour is now. */
  const at = ([day, time]: Post['at']) => new Date(`${dayFrom(now, -day)}T${time}:00.000Z`).toISOString();

  await k.db.tx(tenantId, owner, async (tx) => {
    await as(tx, CORE_ROLE);
    await tx.query(`insert into core.account (id, email, name, email_verified) values ($1, $2, $3, true)`, [p.accountId, p.email, VISITOR_NAME]);
    await tx.query(`insert into core.tenant (id, name, slug, kind) values ($1, $2, $3, 'team')`, [tenantId, COMPANY, p.slug]);
    // a member, not an owner: what an owner has more of is the settings a demo does not offer
    for (const [id, role] of [...COLLEAGUES.map((who) => [colleagueId(who), PEOPLE[who].role]), [p.accountId, 'member']] as Array<[string, string]>)
      await tx.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, $3)`, [tenantId, id, role]);
  });
  for (const m of k.moduleNames) await k.setEnabled(tenantId, owner, m, true);

  const history: BatchStep[] = [];
  const after: BatchStep[] = [];
  if (k.moduleNames.includes('messenger')) history.push(...(await conversations()));
  if (k.moduleNames.includes('tasks')) for (const project of PROJECTS) await plan(project);
  if (history.length) await k.executeBatch({ tenantId, actorId: owner, source: 'import', steps: history });
  if (after.length) await k.executeBatch({ tenantId, actorId: owner, source: 'system', steps: after });
  if (k.moduleNames.includes('messenger')) await fresh();

  /** One command of a person of the workspace. */
  async function run<T = { id: string }>(who: Who, command: string, input: Record<string, unknown>): Promise<T> {
    return (await k.execute({ tenantId, actorId: person(who), source: 'system', command, input })).result as T;
  }

  function one(x: Pick<Post, 'by' | 'at' | 'text' | 'reactions'>, id: string, parentId: string | null) {
    return {
      id,
      parentId,
      authorId: person(x.by),
      body: x.text,
      createdAt: at(x.at),
      reactions: Object.entries(x.reactions ?? {}).map(([emoji, who]) => ({ emoji, accountIds: who.map(person) })),
    };
  }

  /** The channels at once, what was said in them for `history`. */
  async function conversations(): Promise<BatchStep[]> {
    const everyone = [...COLLEAGUES.map(colleagueId), p.accountId];
    const steps: BatchStep[] = [];
    for (const c of CHANNELS) {
      let discussionId = idOf(`#${c.name}:discussion`);
      if (c.name === 'general') {
        // it comes with the module, with its creator alone in it
        const found = (await k.query({ tenantId, actorId: owner, command: 'messenger.channel.find', input: { name: c.name } })) as { id: string; discussionId: string };
        ({ discussionId } = found);
        for (const id of everyone) if (id !== owner) await k.execute({ tenantId, actorId: id, source: 'system', command: 'messenger.channel.join', input: { id: found.id } });
      } else {
        await run(c.by, 'messenger.channel.create', { id: idOf(`#${c.name}`), discussionId, name: c.name, topic: c.topic, mode: c.mode, memberIds: everyone });
      }
      const messages = c.posts.flatMap((post, i) => {
        const root = idOf(`#${c.name}:${i}`);
        return [one(post, root, null), ...(post.replies ?? []).map((r, n) => one(r, idOf(`#${c.name}:${i}:${n}`), root))];
      });
      steps.push({ command: 'core.import.messages', input: { source: 'demo:content', discussionId, messages } });
      for (const [i, post] of c.posts.entries())
        if (post.title) after.push({ command: 'messenger.topic.setTitle', input: { id: idOf(`#${c.name}:${i}:title`), channelId: idOf(`#${c.name}`), messageId: idOf(`#${c.name}:${i}`), title: post.title } });
    }
    return steps;
  }

  /** The new messages: they are written the ordinary way, so they are unread and a mention reaches the visitor's inbox. */
  async function fresh() {
    const dm = await run<{ discussionId: string }>('maya', 'messenger.dm.open', { id: idOf('dm'), discussionId: idOf('dm:discussion'), memberIds: [p.accountId] });
    for (const [i, text] of WELCOME.entries()) await run('maya', 'core.message.post', { id: idOf(`dm:${i}`), discussionId: dm.discussionId, body: text });
    for (const [i, m] of FRESH.entries()) {
      const { discussionId } = (await k.query({ tenantId, actorId: owner, command: 'messenger.channel.find', input: { name: m.channel } })) as { discussionId: string };
      const you = m.text.includes('@you');
      await run(m.by, 'core.message.post', { id: idOf(`fresh:${i}`), discussionId, body: m.text.replace('@you', `@${VISITOR_NAME}`), ...(you && { mentions: [p.accountId] }) });
    }
    for (const s of STATUSES) await run(s.who, 'messenger.status.set', { id: idOf(`status:${s.who}`), emoji: s.emoji, text: s.text });
  }

  /** A project at once, its tasks for `history` and `after`. */
  async function plan(project: Project) {
    const projectId = idOf(`project:${project.is}`);
    const dev = project.preset === 'development';
    await run(project.by, 'tasks.project.create', { id: projectId, name: project.name, key: project.key, preset: project.preset, ...(dev && { firstCycleOn: dayFrom(now, -7) }) });
    const { statuses, cycles } = await k.db.tx(tenantId, owner, async (tx) => {
      await as(tx, CORE_ROLE);
      const data = (await tx.query(`select data from core.entity where id = $1`, [projectId])).rows[0].data as { cadenceId: string | null; statuses: Array<{ id: string; name: string }> };
      const rows = data.cadenceId ? (await tx.query(`select id from core.entity where type = 'tasks.cycle' and data->>'cadenceId' = $1 order by (data->>'number')::int`, [data.cadenceId])).rows : [];
      return { statuses: new Map(data.statuses.map((s) => [s.name, s.id])), cycles: rows.map((r) => r.id as string) };
    });
    const id = (is: string) => idOf(`task:${is}`);
    const due = (t: Task) => (t.days ? dayFrom(now, t.days.at(-1)!) : null);
    history.push({
      command: 'tasks.task.import',
      input: {
        projectId,
        tasks: project.tasks.map((t, i) => {
          // a task is a few days older than its bar, and all of them came in the order they are listed in
          const createdAt = at([Math.max(8, 3 - (t.days?.[0] ?? 0)), `09:${String(i).padStart(2, '0')}`]);
          return {
            id: id(t.is),
            number: i + 1,
            title: t.title,
            description: t.text ?? '',
            statusId: statuses.get(t.status)!,
            priority: t.priority ?? null,
            estimate: t.points ?? null,
            assigneeId: t.who ? person(t.who) : null,
            createdBy: person(t.by ?? project.by),
            labels: t.labels ?? [],
            dueOn: due(t),
            parentId: t.parent ? id(t.parent) : null,
            createdAt,
            completedAt: t.status === 'Done' ? at([Math.max(1, -(t.days?.at(-1) ?? -2)), '15:30']) : null,
          };
        }),
      },
    });
    for (const t of project.tasks) {
      const more = {
        ...(t.days?.length === 2 && { startOn: dayFrom(now, t.days[0]) }),
        ...(t.milestone && { milestone: true }),
        ...(t.type && { type: t.type }),
        ...(t.cycle !== undefined && cycles[t.cycle] && { cycleId: cycles[t.cycle] }),
      };
      if (Object.keys(more).length) after.push({ command: 'tasks.task.update', input: { id: id(t.is), ...more } });
      if (t.comments) history.push({ command: 'core.import.messages', input: { source: 'demo:content', subjectId: id(t.is), messages: t.comments.map((c, n) => ({ id: idOf(`task:${t.is}:${n}`), authorId: person(c.by), body: c.text, createdAt: at(c.at) })) } });
    }
    const mine = new Set(project.tasks.map((t) => t.is));
    const links = BLOCKS.filter(([from]) => mine.has(from)).map(([from, to]) => ({ from: id(from), to: id(to), type: 'blocks' }));
    if (links.length) {
      history.push({ command: 'tasks.dependency.import', input: { links } });
      after.push({ command: 'tasks.view.create', input: { id: idOf(`view:${project.is}`), name: 'Timeline', scope: projectId, layout: 'gantt', sharedProjectId: projectId } });
    }
  }
}
