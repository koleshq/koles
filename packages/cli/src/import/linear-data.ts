/**
 * What Linear gives, in one shape: its CSV (Settings → Import/export, https://linear.app/docs/exporting-data) or its API
 * (https://api.linear.app/graphql). The CSV has issues only; comments, relations, attachments and files come from the API.
 * A person's id is their address in both, an issue's its key: a CSV today and the API tomorrow meet.
 */
import { Fail } from '../run.ts';
import { parseCsv } from './csv.ts';
import type { Report } from './report.ts';
import type { Person } from './space.ts';

export type StateType = 'triage' | 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled' | 'duplicate';
export interface LinearIssue {
  key: string;
  /** Keys it had in other teams. */
  was: string[];
  team: string;
  title: string;
  description: string;
  state: string;
  priority: number;
  estimate: number | null;
  assignee: string | null;
  creator: string | null;
  creatorName: string | null;
  labels: string[];
  project: string | null;
  cycle: string | null;
  milestone: string | null;
  dueOn: string | null;
  parent: string | null;
  createdAt: string;
  completedAt: string | null;
  trashed: boolean;
}
export interface LinearComment {
  id: string;
  issue: string;
  parent: string | null;
  author: string | null;
  authorName: string | null;
  body: string;
  createdAt: string;
  editedAt: string | null;
  reactions: Array<{ emoji: string; person: string | null }>;
}
export interface LinearData {
  people: Person[];
  /** `unseen` — only the CSV has it and the API key does not see it: it may well be private. */
  teams: Array<{ key: string; name: string; isPrivate: boolean; unseen?: boolean; members: string[]; states: Array<{ name: string; type: StateType }> }>;
  issues: LinearIssue[];
  comments: LinearComment[];
  relations: Array<{ id: string; from: string; to: string; type: string }>;
  attachments: Array<{ id: string; issue: string; title: string; url: string }>;
}

/* ------------------------------------------------------------------ CSV */

const TYPE_OF: Record<string, StateType> = { triage: 'triage', backlog: 'backlog', todo: 'unstarted', 'in progress': 'started', 'in review': 'started', done: 'completed', canceled: 'canceled', cancelled: 'canceled', duplicate: 'duplicate' };
const PRIORITY: Record<string, number> = { 'no priority': 0, none: 0, '': 0, urgent: 1, high: 2, medium: 3, normal: 3, low: 4 };
const isEmail = (s: string) => /^[^\s@]+@[^\s@]+$/.test(s);
const time = (s: string | undefined) => (s && !Number.isNaN(Date.parse(s)) ? new Date(s).toISOString() : null);
const day = (s: string | undefined) => (s ? (/^\d{4}-\d{2}-\d{2}/.exec(s)?.[0] ?? time(s)?.slice(0, 10) ?? null) : null);

export function fromCsv(text: string, report: Report): LinearData {
  const rows = parseCsv(text);
  const first = rows[0];
  if (!first) throw new Fail('the CSV has no issues');
  for (const c of ['ID', 'Team', 'Title', 'Status', 'Created']) if (!(c in first)) throw new Fail(`the CSV has no column ${JSON.stringify(c)}: is it an export of issues from Linear?`);
  const people = new Map<string, Person>();
  const person = (v: string | undefined): string | null => {
    const s = v?.trim();
    if (!s) return null;
    const id = s.toLowerCase();
    if (!people.has(id)) people.set(id, { id, name: isEmail(s) ? s.split('@')[0]! : s, email: isEmail(s) ? id : null });
    return id;
  };
  const teams = new Map<string, LinearData['teams'][number] & { rows: Array<Record<string, string>> }>();
  const issues: LinearIssue[] = [];
  for (const [i, r] of rows.entries()) {
    const key = r.ID!.trim().toUpperCase();
    const at = /^([A-Z][A-Z0-9]*)-(\d+)$/.exec(key);
    if (!at) {
      report.lost('issues', key || `row ${i + 2}`, 'its ID is not a key like ENG-123');
      continue;
    }
    const createdAt = time(r.Created);
    if (!createdAt) {
      report.lost('issues', key, 'it has no time of creation');
      continue;
    }
    const team = teams.get(at[1]!) ?? { key: at[1]!, name: r.Team!.trim() || at[1]!, isPrivate: false, members: [], states: [], rows: [] };
    teams.set(team.key, team);
    team.rows.push(r);
    const creator = person(r.Creator);
    issues.push({
      key,
      was: [],
      team: team.key,
      title: r.Title!.trim(),
      description: r.Description ?? '',
      state: r.Status!.trim() || 'Todo',
      priority: PRIORITY[(r.Priority ?? '').trim().toLowerCase()] ?? (Number(r.Priority) || 0),
      estimate: r.Estimate?.trim() ? Number(r.Estimate) : null,
      assignee: person(r.Assignee),
      creator,
      creatorName: creator && people.get(creator)!.name,
      labels: (r.Labels ?? '').split(',').map((l) => l.trim()).filter(Boolean),
      project: r.Project?.trim() || null,
      cycle: r['Cycle Name']?.trim() || (r['Cycle Number']?.trim() ? `Cycle ${r['Cycle Number'].trim()}` : null),
      milestone: r['Project Milestone']?.trim() || null,
      dueOn: day(r['Due Date']),
      parent: r['Parent issue']?.trim().toUpperCase() || null,
      createdAt,
      completedAt: time(r.Completed),
      trashed: false,
    });
  }
  // the CSV names a status and not what it means: the usual names are known, the others show it by the dates of their issues
  for (const t of teams.values()) {
    for (const name of new Set(t.rows.map((r) => r.Status!.trim() || 'Todo'))) {
      const mine = t.rows.filter((r) => (r.Status!.trim() || 'Todo') === name);
      const type = TYPE_OF[name.toLowerCase()] ?? (mine.some((r) => r.Completed) ? 'completed' : mine.some((r) => r.Canceled) ? 'canceled' : mine.some((r) => r.Started) ? 'started' : 'unstarted');
      t.states.push({ name, type });
    }
    const order: StateType[] = ['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled', 'duplicate'];
    t.states.sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type));
  }
  report.note('The CSV of Linear has no comments, relations, attachments or files, and does not say which teams are private. To bring them too, run the import again with --token-env; for a team that is private in Linear, with --private-teams as well.');
  return { people: [...people.values()], teams: [...teams.values()].map(({ rows: _rows, ...t }) => t), issues, comments: [], relations: [], attachments: [] };
}

/* ------------------------------------------------------------------ API */

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export const LINEAR_API = 'https://api.linear.app/graphql';
const TRIES = 8;

interface Ref {
  id: string;
}
interface Author {
  user: Ref | null;
  botActor: { name: string | null } | null;
  externalUser?: { name: string } | null;
}

/** Everything is read in flat pages: a list inside a list would be cut at its first page. */
export async function fromApi(token: string, report: Report, o: { fetch?: Fetch; say: (line: string) => void; wait?: (ms: number) => Promise<void> }): Promise<LinearData> {
  const get = o.fetch ?? fetch;
  const wait = o.wait ?? ((ms: number) => new Promise<void>((r) => void setTimeout(r, ms)));

  async function ask<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    for (let n = 1; ; n++) {
      let why: string;
      try {
        // the key goes to this one address; a redirect would carry it further
        const res = await get(LINEAR_API, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000), headers: { 'content-type': 'application/json', authorization: token }, body: JSON.stringify({ query, variables }) });
        const body = (await res.json().catch(() => ({}))) as { data?: T; errors?: Array<{ message?: string; extensions?: { code?: string } }> };
        const code = body.errors?.[0]?.extensions?.code;
        if (res.status === 401 || code === 'AUTHENTICATION_ERROR') throw new Fail('Linear does not accept the key: make a new one in Settings → Security & access');
        if (res.ok && body.data && !body.errors?.length) return body.data;
        const busy = res.status === 429 || res.status >= 500 || code === 'RATELIMITED';
        why = `Linear answered ${res.status}${body.errors?.[0]?.message ? `: ${body.errors[0].message.slice(0, 300)}` : ''}`;
        if (!busy) throw new Fail(why);
      } catch (e) {
        if (e instanceof Fail) throw e;
        why = `Linear cannot be reached (${(e as Error).name})`;
      }
      if (n >= TRIES) throw new Fail(`${why}. Nothing is lost: run the same command again`);
      o.say(`${why}; trying again`);
      await wait(Math.min(5 * 60_000, 2000 * 2 ** n));
    }
  }

  async function all<T>(name: string, args: string, fields: string, size = 100): Promise<T[]> {
    const out: T[] = [];
    for (let after: string | null = null; ; ) {
      const data: Record<string, { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }> = await ask(`query($after: String) { ${name}(first: ${size}, after: $after${args}) { nodes { ${fields} } pageInfo { hasNextPage endCursor } } }`, { after });
      const page = data[name]!;
      out.push(...page.nodes);
      if (!page.pageInfo.hasNextPage) break;
      after = page.pageInfo.endCursor;
      if (out.length % 1000 < size) o.say(`Linear: ${out.length} ${name} read`);
    }
    return out;
  }

  const users = await all<Ref & { name: string; displayName: string; email: string; active: boolean; app: boolean; guest: boolean }>('users', ', includeDisabled: true', 'id name displayName email active app guest');
  const idOf = new Map(users.map((u) => [u.id, u.email && !u.app ? u.email.trim().toLowerCase() : `user:${u.id}`]));
  const nameOf = new Map(users.map((u) => [u.id, u.name || u.displayName]));
  const who = (r: Ref | null | undefined) => (r ? (idOf.get(r.id) ?? null) : null);

  const teams = await all<Ref & { key: string; name: string; visibility: string }>('teams', ', includeArchived: true', 'id key name visibility', 50);
  const members = new Map<string, string[]>();
  for (const t of teams.filter((x) => x.visibility !== 'public')) {
    const list: string[] = [];
    for (let after: string | null = null; ; ) {
      const { team }: { team: { members: { nodes: Ref[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } } = await ask(`query($id: String!, $after: String) { team(id: $id) { members(first: 100, after: $after) { nodes { id } pageInfo { hasNextPage endCursor } } } }`, { id: t.id, after });
      list.push(...team.members.nodes.flatMap((u) => who(u) ?? []));
      if (!team.members.pageInfo.hasNextPage) break;
      after = team.members.pageInfo.endCursor;
    }
    members.set(t.id, list);
  }
  const states = await all<Ref & { name: string; type: StateType; position: number; team: Ref }>('workflowStates', ', includeArchived: true', 'id name type position team { id }');
  const labels = new Map((await all<Ref & { name: string; parent: { name: string } | null }>('issueLabels', ', includeArchived: true', 'id name parent { name }')).map((l) => [l.id, l.parent ? `${l.parent.name}: ${l.name}` : l.name]));
  const issues = await all<
    Ref & { identifier: string; previousIdentifiers: string[]; title: string; description: string | null; priority: number; estimate: number | null; dueDate: string | null; createdAt: string; completedAt: string | null; trashed: boolean | null; labelIds: string[] } & Pick<Author, 'botActor'> & {
        externalUserCreator: { name: string } | null;
        team: Ref;
        state: { name: string };
        assignee: Ref | null;
        creator: Ref | null;
        parent: { identifier: string } | null;
        project: { name: string } | null;
        projectMilestone: { name: string } | null;
        cycle: { number: number; name: string | null } | null;
      }
  >(
    'issues',
    ', includeArchived: true',
    'id identifier previousIdentifiers title description priority estimate dueDate createdAt completedAt trashed labelIds team { id } state { name } assignee { id } creator { id } externalUserCreator { name } botActor { name } parent { identifier } project { name } projectMilestone { name } cycle { number name }',
    50,
  );
  const keyOf = new Map(issues.map((i) => [i.id, i.identifier]));
  const comments = await all<Ref & Author & { body: string; createdAt: string; editedAt: string | null; issueId: string | null; parentId: string | null; reactions: Array<{ emoji: string; user: Ref | null }> }>(
    'comments',
    ', includeArchived: true',
    'id body createdAt editedAt issueId parentId user { id } botActor { name } externalUser { name } reactions { emoji user { id } }',
    50,
  );
  const relations = await all<Ref & { type: string; issue: Ref; relatedIssue: Ref }>('issueRelations', '', 'id type issue { id } relatedIssue { id }');
  const attachments = await all<Ref & { title: string; url: string; issue: Ref }>('attachments', '', 'id title url issue { id }');
  for (const [kind, name] of [['initiatives', 'initiatives'], ['documents', 'documents']] as const) {
    for (const x of await all<Ref>(name, ', includeArchived: true', 'id')) report.lost(kind, x.id, `Koles has no ${kind}`);
  }
  const teamKey = new Map(teams.map((t) => [t.id, t.key]));
  const onIssue = comments.filter((c) => {
    if (c.issueId && keyOf.has(c.issueId)) return true;
    report.lost('comments', c.id, c.issueId ? 'its issue is not in what the key can read' : 'it is on a project, an initiative or a document');
    return false;
  });
  report.note('The key sees what its owner sees: private teams they are not in are not in this report. Not read at all: issue history, project updates, subscribers, views, templates, customer requests.');
  return {
    people: users.map((u) => ({
      id: idOf.get(u.id)!,
      name: nameOf.get(u.id)!,
      email: u.app ? null : u.email,
      guest: u.guest,
      ...(u.app ? { closed: 'an application, not a person' } : u.active ? {} : { closed: 'deactivated in Linear: their name stays on what they wrote' }),
    })),
    teams: teams.map((t) => ({ key: t.key, name: t.name, isPrivate: t.visibility !== 'public', members: members.get(t.id) ?? [], states: states.filter((s) => s.team.id === t.id).toSorted((a, b) => a.position - b.position).map(({ name, type }) => ({ name, type })) })),
    issues: issues.map((i) => ({
      key: i.identifier,
      was: i.previousIdentifiers,
      team: teamKey.get(i.team.id) ?? i.identifier.split('-')[0]!,
      title: i.title,
      description: i.description ?? '',
      state: i.state.name,
      priority: i.priority,
      estimate: i.estimate,
      assignee: who(i.assignee),
      creator: who(i.creator),
      creatorName: (i.creator && nameOf.get(i.creator.id)) ?? i.externalUserCreator?.name ?? i.botActor?.name ?? null,
      labels: i.labelIds.flatMap((l) => labels.get(l) ?? []),
      project: i.project?.name ?? null,
      cycle: i.cycle ? i.cycle.name || `Cycle ${i.cycle.number}` : null,
      milestone: i.projectMilestone?.name ?? null,
      dueOn: i.dueDate,
      parent: i.parent?.identifier ?? null,
      createdAt: i.createdAt,
      completedAt: i.completedAt,
      trashed: !!i.trashed,
    })),
    comments: onIssue.map((c) => ({
      id: c.id,
      issue: keyOf.get(c.issueId!)!,
      parent: c.parentId,
      author: who(c.user),
      authorName: (c.user && nameOf.get(c.user.id)) ?? c.externalUser?.name ?? c.botActor?.name ?? null,
      body: c.body,
      createdAt: c.createdAt,
      editedAt: c.editedAt,
      reactions: c.reactions.map((r) => ({ emoji: r.emoji, person: who(r.user) })),
    })),
    relations: relations.map((r) => ({ id: r.id, from: keyOf.get(r.issue.id) ?? r.issue.id, to: keyOf.get(r.relatedIssue.id) ?? r.relatedIssue.id, type: r.type })),
    attachments: attachments.map((a) => ({ id: a.id, issue: keyOf.get(a.issue.id) ?? a.issue.id, title: a.title, url: a.url })),
  };
}

const add = <T>(a: T[], b: T[], key: (x: T) => string) => [...a, ...b.filter((x) => !a.some((y) => key(y) === key(x)))];

/**
 * Both given: the API knows more, the CSV adds what the key does not see. Of a team the key does not see nobody has said that it
 * is public, but for those named in `isPublic`.
 */
export function together(api: LinearData, csv: LinearData, isPublic: ReadonlySet<string> = new Set()): LinearData {
  const known = new Set(api.issues.flatMap((i) => [i.key, ...i.was]));
  return { ...api, people: add(api.people, csv.people, (p) => p.id), teams: add(api.teams, csv.teams.map((t) => (isPublic.has(t.key) ? t : { ...t, unseen: true })), (t) => t.key), issues: [...api.issues, ...csv.issues.filter((i) => !known.has(i.key))] };
}
