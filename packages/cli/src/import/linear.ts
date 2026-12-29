/**
 * Linear → tasks (ADR 0027, docs/migrate/linear.md). A team becomes a project with the same key, so ENG-123 stays ENG-123;
 * a Linear project becomes a label (labels are everybody's, so a private team makes no new ones); comments go to the discussion of the task; links and files of an issue stay with it.
 */
import { EMOJI_KINDS_MAX, emojiOf, FetchRefused, linkAddress, openGet, plainName, type GetNet } from '@koles/core';
import { POINTS, PROJECT_PEOPLE_MAX, type Priority, type StatusCategory } from '@koles/mod-tasks/shared';
import type { LinearData, LinearIssue, StateType } from './linear-data.ts';
import { chunks, pieces, Space, type Message } from './space.ts';

const CATEGORY: Record<StateType, StatusCategory> = { triage: 'todo', backlog: 'todo', unstarted: 'todo', started: 'doing', completed: 'done', canceled: 'cancelled', duplicate: 'cancelled' };
const PRIORITY: ReadonlyArray<Priority | null> = [null, 'urgent', 'high', 'medium', 'low'];
const LINKS: Record<string, 'blocks' | 'relates' | 'duplicate'> = { blocks: 'blocks', related: 'relates', duplicate: 'duplicate' };
/** A task, its subtask, and one more. */
const DEEPEST = 2;
const DOWNLOAD_MS = 5 * 60_000;
/** Files people put into Linear; anyone needs a key to read them. */
const UPLOAD = /https:\/\/uploads\.linear\.app\/[^\s)<>"'\]]+/g;
const isUpload = (url: string) => url.startsWith('https://uploads.linear.app/');
const PROJECT_KEY = /^[A-Z][A-Z0-9]{1,5}$/;

interface Status {
  id: string;
  name: string;
  category: StatusCategory;
}
interface Project {
  id: string;
  key: string | null;
  statuses: Status[];
  development: boolean;
  /** Who may be given a task; null — anyone. */
  members: Set<string> | null;
  /** Why nothing new may go there. */
  closed: string | null;
  /** Of the team in Linear: only these people read what is in it; null — everyone. */
  readers: readonly string[] | null;
  /** Its labels are not told to the space: the team is private, may be, or its project here is — a CSV does not say which teams are private. */
  keepsLabels: boolean;
}
const UNSEEN = 'the key does not see this team, so it may be a private one: if everyone may read it, name it in --public-teams';
/** The end of an address as a name; one that is not encoded as it should be stays as it is. */
const nameIn = (url: string) => {
  const last = url.split(/[?#]/)[0]!.split('/').at(-1)!;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
};

/** An attachment in the list of links. */
const lineOf = (a: { title: string; url: string }) => `- [${a.title.replace(/[[\]]/g, '').replace(/\s+/g, ' ').trim() || a.url}](${linkAddress(a.url)})`;

export class LinearImport {
  readonly #d: LinearData;
  readonly #s: Space;
  readonly #o: { files: boolean; token: string | null; privateTeams?: ReadonlySet<string>; net?: GetNet; say: (line: string) => void };
  #people = new Map<string, string>();
  readonly #issues = new Map<string, LinearIssue>();
  /** Task by any key of the issue. */
  readonly #tasks = new Map<string, string>();
  readonly #projects = new Map<string, Project>();
  /** Tasks of a project nothing new may go to: why. */
  readonly #closed = new Map<string, string>();
  #anyNew = false;
  /** Projects this run left to the people of their teams: a dry run cannot read it from the database. */
  readonly #shutNow = new Set<string>();
  /** Names of labels everyone in the space may know: they are here, or an issue of a public team has them. In lower case. */
  readonly #common = new Set<string>();

  constructor(data: LinearData, space: Space, o: { files: boolean; token: string | null; privateTeams?: ReadonlySet<string>; net?: GetNet; say: (line: string) => void }) {
    this.#d = data;
    this.#s = space;
    this.#o = o;
  }

  async run() {
    const { report } = this.#s;
    this.#people = await this.#s.people(this.#named());
    for (const i of this.#d.issues) {
      if (i.trashed) {
        report.lost('issues', i.key, 'it is in the trash of Linear');
      } else for (const k of [i.key, ...i.was]) this.#issues.set(k, i);
    }
    for (const l of await this.#s.rows<{ name: string }>(`select data->>'name' as name from core.entity where type = 'tasks.label' and deleted_at is null`)) this.#common.add(l.name.toLowerCase());
    const keeps = new Set<string>();
    for (const t of this.#d.teams) {
      const at = this.#s.map.get(`team:${t.key}`);
      if (t.isPrivate || t.unseen || (at && (await this.#s.entity(at))?.data.isPrivate)) keeps.add(t.key);
    }
    // teams that tell their labels first: a label they share with one that does not is then known
    for (const t of this.#d.teams.toSorted((a, b) => Number(keeps.has(a.key)) - Number(keeps.has(b.key)))) {
      const mine = this.#d.issues.filter((i) => i.team === t.key && !i.trashed);
      const p = await this.#project(t, mine);
      if (!p) {
        for (const i of mine) {
            report.lost('issues', i.key, 'its team is not imported');
        }
        continue;
      }
      this.#projects.set(t.key, p);
      await this.#team(p, mine);
      this.#o.say(`${t.name}: ${p.closed ? `nothing new, ${p.closed}` : `${mine.length} issues`}`);
    }
    this.#fields();
    await this.#comments();
    await this.#relations();
  }

  /** The CSV may name people without an address: one member with exactly this name is them. */
  #named() {
    return this.#d.people.map((p) => {
      if (p.email) return p;
      const same = [...this.#s.members.values()].filter((m) => m.name.toLowerCase() === p.name.toLowerCase());
      return same.length === 1 && !p.closed ? { ...p, email: same[0]!.email } : p;
    });
  }

  /* ---------------------------------------------------------------- teams */

  async #project(t: LinearData['teams'][number], issues: readonly LinearIssue[]): Promise<Project | null> {
    const s = this.#s;
    const { report } = s;
    const what = `team:${t.key}`;
    const people = t.members.flatMap((m) => this.#people.get(m) ?? []);
    const known = s.map.get(what);
    if (known) {
      const e = await s.entity(known);
      if (!e || e.deleted) {
        report.lost('teams', t.key, 'its project was imported and is gone here since');
        return null;
      }
      let d = e.data as { key: string; statuses: Status[]; development: boolean; isPrivate: boolean; memberIds: string[]; createdBy: string };
      report.done('teams', 'already');
      if (t.isPrivate && this.#o.privateTeams?.has(t.key)) d = { ...d, ...(await this.#shut(t.key, known, d, people)) };
      const closed = t.unseen ? UNSEEN : Space.closed({ isPrivate: t.isPrivate, people }, d);
      const joined = t.isPrivate && !closed ? people.filter((p) => !d.memberIds.includes(p)).length : 0;
      if (closed) report.change('teams', t.key, t.unseen ? closed : `${closed}. To leave only the people of the team in the project, run the import again with --private-teams ${t.key}`);
      else if (joined) report.change('teams', t.key, `${joined} of its people are not in the project here: an import adds nobody to it by itself. Add them by hand, or run it again with --private-teams ${t.key}`);
      return { id: known, key: d.key, statuses: d.statuses, development: d.development, members: d.isPrivate ? new Set(d.memberIds) : null, closed, readers: t.isPrivate ? people : null, keepsLabels: t.isPrivate || !!t.unseen || d.isPrivate };
    }
    if (t.unseen) {
      report.lost('teams', t.key, UNSEEN);
      return null;
    }
    const used = new Set(issues.map((i) => i.state.toLowerCase()));
    const members = people.slice(0, PROJECT_PEOPLE_MAX);
    // whoever runs the import never becomes a member of a team they were not in: one of its people makes the project
    const owner = t.isPrivate ? members.find((m) => s.members.get(m)?.role !== 'guest') : s.actorId;
    if (!owner) {
      report.lost('teams', t.key, 'a private team in which nobody has a full account here: there is nobody to show it to');
      return null;
    }
    const states = this.#states(t, used);
    const statuses = states.map((x) => ({ id: s.id(`${what}:state:${x.name.toLowerCase()}`), name: x.name, category: x.category }));
    const development = issues.some((i) => i.estimate !== null);
    const id = s.id(what);
    const taken = (await s.rows(`select 1 from core.entity where type = 'tasks.project' and data->>'key' = $1 and id <> $2`, [t.key, id])).length > 0;
    const own = PROJECT_KEY.test(t.key) && t.key !== 'T' && !taken;
    if (!own) report.change('teams', t.key, taken ? 'another project here has this key: tasks get a new one, the old key still finds them' : 'its key cannot be used here: tasks get a new one, the old key still finds them');
    let key = own ? t.key : null;
    if (!s.dry) {
      const r = await s.run<{ id: string; key: string }>('tasks.project.create', { id, name: t.name.trim().slice(0, 80) || t.key, ...(own && { key: t.key }), preset: development ? 'development' : 'simple', isPrivate: t.isPrivate, ...(t.isPrivate && { memberIds: members }) }, { as: owner, key: what });
      key = r.key;
      await s.run('tasks.project.setWorkflow', { id, statuses }, { as: owner, key: `${what}:workflow` });
    }
    if (t.isPrivate && people.length > members.length) report.change('teams', t.key, `a private team of more than ${PROJECT_PEOPLE_MAX} people: ${people.length - members.length} of them are not in the project`);
    await s.remember(what, id);
    report.done('teams', 'imported');
    return { id, key, statuses, development, members: t.isPrivate ? new Set(members) : null, closed: null, readers: t.isPrivate ? people : null, keepsLabels: t.isPrivate };
  }

  /** What a person asked for by name: only the people of the team read its project from now on. Answers how it is then. */
  async #shut(key: string, id: string, d: { isPrivate: boolean; memberIds: string[]; createdBy: string }, people: readonly string[]) {
    const s = this.#s;
    const memberIds = people.slice(0, PROJECT_PEOPLE_MAX);
    const full = (m: string) => memberIds.includes(m) && s.members.get(m)?.role !== 'guest';
    const createdBy = full(d.createdBy) ? d.createdBy : memberIds.find(full);
    if (!createdBy) {
      s.report.change('teams', key, 'nobody in the team has a full account here: the project cannot be left to them alone');
      return d;
    }
    const out = d.memberIds.filter((m) => !memberIds.includes(m)).length;
    const joined = memberIds.filter((m) => !d.memberIds.includes(m)).length;
    if (d.isPrivate && !out && !joined && createdBy === d.createdBy) return d;
    if (!s.dry) await s.run('tasks.project.importAccess', { id, memberIds, ownerId: createdBy });
    this.#shutNow.add(id);
    s.report.change('teams', key, d.isPrivate ? `its project has the people of the team now: ${out} taken out, ${joined} added` : `its project is private now, with the ${memberIds.length} people of the team. Labels made of its issues before are still seen by everyone in the space`);
    return { isPrivate: true, memberIds, createdBy };
  }

  /** The statuses of a project: one of each name, at most twenty, with something to do and something done among them. */
  #states(t: LinearData['teams'][number], used: ReadonlySet<string>): Array<{ name: string; category: StatusCategory }> {
    const out = new Map<string, { name: string; category: StatusCategory }>();
    for (const x of t.states) {
      const name = x.name.trim().slice(0, 40).trim();
      if (name && !out.has(name.toLowerCase())) out.set(name.toLowerCase(), { name, category: CATEGORY[x.type] ?? 'todo' });
    }
    // Linear allows more: those no issue is in go first
    for (const [k, v] of [...out].toReversed()) {
      if (out.size <= 18) break;
      if (!used.has(k)) out.delete(k);
      else if (!['todo', 'done'].includes(v.category)) {
        out.delete(k);
        this.#s.report.change('teams', t.key, `more statuses than a project has here: issues in ${JSON.stringify(v.name)} go to another one of the same kind`);
      }
    }
    const list = [...out.values()].slice(0, 18);
    const free = (n: string) => (list.some((x) => x.name.toLowerCase() === n.toLowerCase()) ? `${n} (Koles)` : n);
    if (!list.some((x) => x.category === 'todo')) list.unshift({ name: free('To do'), category: 'todo' });
    if (!list.some((x) => x.category === 'done')) list.push({ name: free('Done'), category: 'done' });
    return list;
  }

  /* ---------------------------------------------------------------- issues */

  async #team(p: Project, issues: readonly LinearIssue[]) {
    const s = this.#s;
    const { report } = s;
    const here = await s.present(issues.flatMap((i) => [i.key, ...i.was].map((k) => s.id(`issue:${k}`))));
    const taskOf = new Map<string, string>();
    for (const i of issues) {
      const id = [i.key, ...i.was].map((k) => s.id(`issue:${k}`)).find((x) => here.has(x)) ?? s.id(`issue:${i.key}`);
      taskOf.set(i.key, id);
      for (const k of [i.key, ...i.was]) this.#tasks.set(k, id);
    }
    // A task stays where it was first put, whatever team its issue is in now: who reads it is asked of the task and not of the project
    if (!p.closed && p.readers) for (const [i, why] of await this.#open(issues, taskOf, p.id, p.readers)) {
      this.#closed.set(taskOf.get(i.key)!, why);
      report.change('issues', i.key, why);
    }
    const parents = this.#parents(issues);
    // a parent before its subtasks, and by number: a new number is then given in the same order
    const depth = (i: LinearIssue): number => (parents.get(i.key) ? 1 + depth(this.#issues.get(parents.get(i.key)!)!) : 0);
    const order = issues.map((i) => ({ i, d: depth(i), n: Number(i.key.split('-')[1]) })).toSorted((a, b) => a.d - b.d || a.n - b.n).map((x) => x.i);
    const detached = new Set<string>();
    const renamed = new Map<string, string>();
    const fresh = order.filter((i) => !here.has(taskOf.get(i.key)!));
    if (p.closed) {
      for (const i of fresh) {
        report.lost('issues', i.key, p.closed);
        for (const k of [i.key, ...i.was]) this.#tasks.delete(k);
      }
      for (const i of issues) this.#closed.set(taskOf.get(i.key)!, p.closed);
    }
    const ready = (p.closed ? [] : fresh).map((i) => this.#task(p, i, taskOf.get(i.key)!, parents.get(i.key) ?? null));
    if (!s.dry)
      for (const part of chunks(ready, 100)) {
        const r = await s.run<{ imported: Array<{ id: string; key: string }>; detached: string[] }>('tasks.task.import', { projectId: p.id, tasks: part });
        for (const d of r.detached) detached.add(d);
        for (const x of r.imported) renamed.set(x.id, x.key);
      }
    const isFresh = new Set(fresh.map((i) => i.key));
    if (ready.length) this.#anyNew = true;
    await this.#links(issues.filter((i) => !p.closed || !isFresh.has(i.key)), isFresh, taskOf);
    for (const [i, key] of await this.#strangers(p, ready.length ? fresh : [], taskOf)) report.change('issues', i.key, `another task here has the number ${key}: it finds that one and not this`);
    for (const i of issues) {
      if (p.closed && isFresh.has(i.key)) continue;
      const as = isFresh.has(i.key) ? 'imported' : 'already';
      const id = taskOf.get(i.key)!;
      report.done('issues', as);
      const key = renamed.get(id);
      if (p.key === i.team && key && key !== i.key) report.change('issues', i.key, 'its number is taken by a task made here: it got a new one');
      if (parents.get(i.key)) {
        if (detached.has(id)) report.lost('subtask links', i.key, 'its parent is gone here, in another project, or deeper than three levels');
        else report.done('subtask links', as);
      }
      const labels = this.#labels(p, i);
      report.done('labels', as, labels.on.length);
      if (labels.kept.length) report.change('issues', i.key, 'labels or a project that only a private team has: everyone would see a label, so the names are in its description');
      if (labels.cut) report.change('issues', i.key, 'a label is cut to 40 characters, or it had more than 50');
      if (isFresh.has(i.key)) for (const a of this.#attachments(i)) if (!isUpload(a.url)) report.done('links', as);
      await this.#files(id, i.description, i.key, id, this.#account(i.creator), i.createdAt, this.#attachments(i).filter((a) => isUpload(a.url)), i.was);
    }
  }

  /** Old numbers that lead to another task: two tasks cannot have one. */
  async #strangers(p: Project, fresh: readonly LinearIssue[], taskOf: ReadonlyMap<string, string>): Promise<Array<[LinearIssue, string]>> {
    const olds = fresh.flatMap((i) => [i.key, ...i.was].filter((k) => k !== (p.key === i.team ? i.key : '')).map((k) => [i, k] as [LinearIssue, string]));
    const owner = new Map<string, string>();
    for (const part of chunks(olds.map(([, k]) => k), 5000))
      for (const r of await this.#s.rows<{ id: string; key: string; aliases: string[] | null }>(`select id, data->>'key' as key, data->'aliases' as aliases from core.entity where type = 'tasks.task' and (data->>'key' = any($1) or data->'aliases' ?| $1::text[])`, [part])) for (const k of [r.key, ...(r.aliases ?? [])]) owner.set(k, r.id);
    return olds.filter(([i, k]) => owner.has(k) && owner.get(k) !== taskOf.get(i.key));
  }

  /**
   * Links that came to an issue after its task did: from a CSV, which has none, or added in Linear since. The table remembers
   * which ones were written, so that one a person took out here does not come back.
   */
  async #links(issues: readonly LinearIssue[], fresh: ReadonlySet<string>, taskOf: ReadonlyMap<string, string>) {
    const s = this.#s;
    const { report } = s;
    const missing = issues.flatMap((i) => {
      const all = this.#attachments(i);
      const links = all.filter((a) => !s.map.has(`link:${a.id}`));
      for (const a of all) if (!isUpload(a.url) && !links.includes(a)) report.done('links', 'already');
      return links.length ? [{ i, id: taskOf.get(i.key)!, links }] : [];
    });
    const there = new Map<string, { text: string; deleted: boolean }>();
    for (const part of chunks(missing.filter((m) => !fresh.has(m.i.key)).map((m) => m.id), 1000)) for (const r of await s.rows<{ id: string; text: string; deleted: boolean }>(`select id, coalesce(data->>'description', '') as text, deleted_at is not null as deleted from core.entity where id = any($1::uuid[])`, [part])) there.set(r.id, r);
    const done: Array<{ externalId: string; entityId: string }> = [];
    const add: Array<{ id: string; links: LinearData['attachments'] }> = [];
    for (const m of missing) {
      const t = there.get(m.id);
      const lost = t?.deleted ? 'its task was deleted here' : t && this.#closed.get(m.id);
      if (lost) {
        for (const a of m.links) if (!isUpload(a.url)) report.lost('links', a.id, lost);
        continue;
      }
      // of a run that stopped before it could remember them
      const written = m.links.filter((a) => !t || t.text.includes(lineOf(a)));
      for (const a of written) done.push({ externalId: `link:${a.id}`, entityId: m.id });
      if (t) for (const a of written) if (!isUpload(a.url)) report.done('links', 'already');
      const links = m.links.filter((a) => !written.includes(a));
      if (links.length) add.push({ id: m.id, links });
    }
    for (const part of chunks(add, 100)) {
      const lines = part.map((x) => ({ id: x.id, lines: x.links.map(lineOf) }));
      const refused = s.dry ? [] : (await s.run<{ refused: string[] }>('tasks.link.import', { tasks: lines })).refused;
      for (const x of part)
        for (const a of x.links) {
          if (!refused.includes(x.id)) done.push({ externalId: `link:${a.id}`, entityId: x.id });
          if (isUpload(a.url)) continue;
          if (refused.includes(x.id)) report.lost('links', a.id, 'the description of its task has no room for it');
          else report.done('links', 'imported');
        }
    }
    if (!s.dry) for (const items of chunks(done, 500)) await s.run('core.import.map', { source: s.source, items });
  }

  /** Issues of a private team whose task is read here by people who are not in it: why nothing new goes to each. */
  async #open(issues: readonly LinearIssue[], taskOf: ReadonlyMap<string, string>, projectId: string, readers: readonly string[]): Promise<Array<[LinearIssue, string]>> {
    const sees = new Map<string, { audience: string[] | null; elsewhere: boolean }>();
    for (const part of chunks([...taskOf.values()], 5000)) for (const r of await this.#s.rows<{ id: string; audience: string[] | null; project: string | null }>(`select id, audience, data->>'projectId' as project from core.entity where id = any($1::uuid[])`, [part])) sees.set(r.id, { audience: r.project === projectId && this.#shutNow.has(projectId) ? [...readers] : r.audience, elsewhere: r.project !== projectId });
    return issues.flatMap((i): Array<[LinearIssue, string]> => {
      const at = sees.get(taskOf.get(i.key)!);
      if (!at) return []; // not here yet
      const { audience, elsewhere } = at;
      const why = Space.closed({ isPrivate: true, people: readers }, { isPrivate: audience !== null, memberIds: audience ?? [] });
      return why ? [[i, elsewhere ? `${why}. Its task is in the project of another team: move it to the one of its own, then run the import again` : why]] : [];
    });
  }

  readonly #byIssue = new Map<string, LinearData['attachments']>();
  #attachments(i: LinearIssue) {
    if (!this.#byIssue.size) for (const a of this.#d.attachments) this.#byIssue.set(a.issue, [...(this.#byIssue.get(a.issue) ?? []), a]);
    return this.#byIssue.get(i.key) ?? [];
  }

  /** Whose subtask each one becomes: in the same team, three levels at most, no circles. */
  #parents(issues: readonly LinearIssue[]): Map<string, string> {
    const { report } = this.#s;
    const out = new Map<string, string>();
    for (const i of issues) {
      if (!i.parent) continue;
      const parent = this.#issues.get(i.parent);
      if (!parent) report.lost('subtask links', i.key, 'its parent is not imported');
      else if (parent.team !== i.team) report.lost('subtask links', i.key, 'its parent is in another team: a task and its subtasks are in one project');
      else {
        const seen = new Set([i.key]);
        let at: string | undefined = parent.key;
        while (at && !seen.has(at)) {
          seen.add(at);
          at = out.get(at);
        }
        if (at) report.lost('subtask links', i.key, 'it is above its own parent');
        else out.set(i.key, parent.key);
      }
    }
    const chain = (k: string): string[] => (out.has(k) ? [...chain(out.get(k)!), k] : [k]);
    const lifted = new Map<string, string>();
    for (const k of out.keys()) {
      const c = chain(k);
      if (c.length - 1 > DEEPEST) lifted.set(k, c[DEEPEST - 1]!);
    }
    for (const [k, to] of lifted) {
      out.set(k, to);
      report.change('issues', k, 'deeper than three levels: it is a subtask of a task higher up');
    }
    return out;
  }

  #account(person: string | null): string | null {
    return (person && this.#people.get(person)) || null;
  }

  /** `on` — the labels of the task; `kept` — those a private team keeps to itself: a label is seen by the whole space. */
  #labels(p: Project, i: LinearIssue): { on: string[]; kept: string[]; cut: boolean } {
    const names = [...i.labels, ...(i.project ? [i.project] : [])].map((l) => l.trim()).filter(Boolean);
    const all = [...new Map(names.map((l) => l.slice(0, 40).trim()).map((l) => [l.toLowerCase(), l])).values()];
    if (!p.keepsLabels) for (const l of all.slice(0, 50)) this.#common.add(l.toLowerCase());
    const mine = (l: string) => p.keepsLabels && !this.#common.has(l.slice(0, 40).trim().toLowerCase());
    return { on: all.filter((l) => !mine(l)).slice(0, 50), kept: [...new Set(names.filter(mine))], cut: all.length > 50 || names.some((l) => l.length > 40 && !mine(l)) };
  }

  #task(p: Project, i: LinearIssue, id: string, parent: string | null) {
    const s = this.#s;
    const { report } = s;
    const state = p.statuses.find((x) => x.name.toLowerCase() === i.state.trim().slice(0, 40).trim().toLowerCase());
    const team = this.#d.teams.find((t) => t.key === i.team);
    const type = team?.states.find((x) => x.name === i.state)?.type ?? 'unstarted';
    const status = state ?? p.statuses.find((x) => x.category === CATEGORY[type]) ?? p.statuses.find((x) => x.category === 'todo')!;
    if (!state) report.change('issues', i.key, `there is no status ${JSON.stringify(i.state)} in the project: it is in ${JSON.stringify(status.name)}`);
    const creator = this.#account(i.creator);
    if (!creator) report.change('issues', i.key, 'its creator has no account here: the one who runs the import stands in for them');
    const points = POINTS.find((x) => x === i.estimate) ?? null;
    const links = this.#attachments(i).map(lineOf);
    const { on, kept } = this.#labels(p, i);
    let description = [i.description.trim(), kept.length ? `**Labels in Linear:** ${kept.join(', ')}` : '', links.length ? `**Links**\n${links.join('\n')}` : '', creator || !i.creatorName ? '' : `_Created in Linear by ${i.creatorName}_`].filter(Boolean).join('\n\n');
    if (description.length > 100_000) {
      description = `${description.slice(0, 99_999)}…`;
      report.change('issues', i.key, 'its description is cut to 100 000 characters');
    }
    const title = i.title.replace(/\s+/g, ' ').trim();
    if (title.length > 500) report.change('issues', i.key, 'its title is cut to 500 characters');
    return {
      id,
      number: Number(i.key.split('-')[1]),
      aliases: [i.key, ...i.was].filter((k) => k.length <= 20 && k !== (p.key === i.team ? i.key : '')).slice(0, 20),
      title: title.slice(0, 500).trim() || i.key,
      description,
      statusId: status.id,
      priority: PRIORITY[i.priority] ?? null,
      estimate: p.development ? points : null,
      assigneeId: this.#assignee(p, i),
      createdBy: creator ?? s.actorId,
      unknownCreator: !creator,
      labels: on,
      dueOn: i.dueOn,
      parentId: parent ? this.#tasks.get(parent)! : null,
      createdAt: new Date(i.createdAt).toISOString(),
      completedAt: i.completedAt && new Date(i.completedAt).toISOString(),
    };
  }

  #assignee(p: Project, i: LinearIssue): string | null {
    const a = this.#account(i.assignee);
    return a && (!p.members || p.members.has(a)) ? a : null;
  }

  /** What an issue has and a task does not: the same answer in every run, so the report of a second run is as full. */
  #fields() {
    const { report } = this.#s;
    // in how many it became a label, and whether any keeps it in its description
    const projects = new Map<string, boolean>();
    for (const i of new Set(this.#issues.values())) {
      if (i.estimate !== null && !(POINTS as readonly number[]).includes(i.estimate)) report.lost('estimates', i.key, `${i.estimate} is not on the scale ${POINTS.join(', ')}`);
      if (i.cycle) report.lost('cycles', i.key, 'cycles are planned anew here: which one it was in is not kept');
      if (i.milestone) report.lost('milestones', i.key, 'Koles has no milestones of a Linear project');
      const p = this.#projects.get(i.team);
      const to = this.#account(i.assignee);
      if (i.assignee && !to) report.lost('assignees', i.key, 'the person has no account here');
      else if (to && p?.members && !p.members.has(to)) report.lost('assignees', i.key, 'the person is not in the private project');
      if (p && !p.development && (POINTS as readonly (number | null)[]).includes(i.estimate)) report.lost('estimates', i.key, 'the project was made without estimates');
      if (i.project) projects.set(i.project, !!projects.get(i.project) || !p || this.#labels(p, i).on.some((l) => l.toLowerCase() === i.project!.trim().slice(0, 40).trim().toLowerCase()));
    }
    for (const [name, label] of projects) {
      report.done('projects', this.#anyNew ? 'imported' : 'already');
      report.change('projects', name, `${label ? 'it is a label here' : 'only a private team has it: its name is in the descriptions of its tasks'}; its description, dates, members and updates are not imported`);
    }
  }

  /* ---------------------------------------------------------------- comments and files */

  async #comments() {
    const s = this.#s;
    const { report } = s;
    const byIssue = new Map<string, LinearData['comments']>();
    for (const c of this.#d.comments) {
      if (this.#tasks.has(c.issue)) byIssue.set(c.issue, [...(byIssue.get(c.issue) ?? []), c]);
      else report.lost('comments', c.id, 'its issue is not imported');
    }
    for (const [issue, comments] of byIssue) {
      const byId = new Map(comments.map((c) => [c.id, c]));
      const rootOf = (c: (typeof comments)[number]) => {
        let at = c;
        for (let n = 0; at.parent && byId.has(at.parent) && n < 50; n++) at = byId.get(at.parent)!;
        return at;
      };
      const drafts: Array<{ c: (typeof comments)[number]; all: Message[]; n: number }> = [];
      for (const c of comments.toSorted((a, b) => Number(rootOf(a) !== a) - Number(rootOf(b) !== b) || Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id))) {
        const root = rootOf(c);
        if (!c.body.trim()) {
          report.lost('comments', c.id, 'it is empty');
          continue;
        }
        const parentId = root === c || !root.body.trim() ? null : s.id(`comment:${root.id}`);
        if (c.parent && !parentId) report.change('comments', c.id, 'a reply whose thread is not there: it stands by itself');
        const authorId = this.#account(c.author);
        const { reactions, n } = this.#reactions(c);
        const parts = pieces(c.body.trim());
        if (parts.length > 1) report.change('comments', c.id, `longer than a message here: it is in ${parts.length} parts`);
        const at = Date.parse(c.createdAt);
        drafts.push({
          c,
          n,
          all: parts.map((body, i) => ({
            ref: c.id,
            id: s.id(`comment:${c.id}${i ? `#${i}` : ''}`),
            parentId,
            authorId,
            authorName: authorId ? null : plainName(c.authorName) || 'Linear',
            body,
            createdAt: new Date(at + i).toISOString(),
            editedAt: c.editedAt && new Date(c.editedAt).toISOString(),
            reactions: i ? [] : reactions,
          })),
        });
      }
      const task = this.#tasks.get(issue)!;
      const e = await s.entity(task);
      if (e?.deleted) {
        for (const { c } of drafts) report.lost('comments', c.id, 'its task was deleted here');
        continue;
      }
      const fresh = await s.messages({ subjectId: task }, drafts.flatMap((d) => d.all), this.#closed.get(task));
      for (const { c, all, n } of drafts) {
        if (this.#closed.has(task) && fresh.has(all[0]!.id)) {
          report.lost('comments', c.id, this.#closed.get(task)!);
          continue;
        }
        const as = fresh.has(all[0]!.id) ? 'imported' : 'already';
        report.done('comments', as);
        report.done('reactions', as, n);
        await this.#files(task, c.body, c.id, all[0]!.id, this.#account(c.author), c.createdAt, []);
      }
    }
  }

  #reactions(c: LinearData['comments'][number]) {
    const { report } = this.#s;
    const out = new Map<string, string[]>();
    let n = 0;
    for (const [i, r] of c.reactions.entries()) {
      // Linear gives the emoji itself or its name
      const emoji = /^[\w+-]+$/.test(r.emoji) ? emojiOf(r.emoji) : r.emoji;
      const a = this.#account(r.person);
      const have = out.get(emoji);
      const why = !a ? 'the person has no account here' : /\s/.test(emoji) || !emoji || emoji.length > 32 ? 'the emoji cannot be used' : have?.includes(a) ? 'the same emoji from the same person twice' : !have && out.size >= EMOJI_KINDS_MAX ? `more than ${EMOJI_KINDS_MAX} different reactions` : null;
      if (why) report.lost('reactions', `${c.id}#${i + 1}`, why);
      else {
        out.set(emoji, [...(have ?? []), a!]);
        n++;
      }
    }
    return { reactions: [...out].map(([emoji, accountIds]) => ({ emoji, accountIds })), n };
  }

  async #files(taskId: string, text: string, ref: string, parentId: string, ownerId: string | null, createdAt: string, more: LinearData['attachments'], was: readonly string[] = []) {
    const { report } = this.#s;
    const urls = new Map<string, string>(more.map((a) => [a.url, a.title]));
    for (const m of text.matchAll(UPLOAD)) if (!urls.has(m[0])) urls.set(m[0], /\[([^\]\n]{1,200})\]\($/.exec(text.slice(Math.max(0, m.index - 210), m.index))?.[1] ?? '');
    for (const [url, title] of urls) {
      // it may have come under a key the issue had before
      const [id, ...before] = [ref, ...was].map((r) => `${new URL(url).pathname.slice(1)}@${r}`) as [string, ...string[]];
      if (before.some((b) => this.#s.map.has(`file:${b}`))) {
        report.done('files', 'already');
        continue;
      }
      if (!this.#o.files) report.lost('files', id, 'left out (--no-files)');
      else if (!this.#o.token) report.lost('files', id, 'it is on Linear’s server and needs a key: run again with --token-env');
      else {
        const { token } = this.#o;
        await this.#s.file({
          ref: id,
          parentId,
          ownerId,
          name: title || nameIn(url),
          closed: this.#closed.get(taskId),
          createdAt: new Date(createdAt).toISOString(),
          open: async () => {
            const res = await openGet(url, { authorization: token }, DOWNLOAD_MS, this.#o.net);
            if (res.statusCode === 200) return { body: res, mime: res.headers['content-type'] ?? '' };
            res.destroy();
            throw new FetchRefused(`Linear answered ${res.statusCode}`);
          },
        });
      }
    }
  }

  /* ---------------------------------------------------------------- relations */

  async #relations() {
    const s = this.#s;
    const { report } = s;
    const go: Array<{ id: string; from: string; to: string; type: 'blocks' | 'relates' | 'duplicate' }> = [];
    for (const r of this.#d.relations) {
      const type = LINKS[r.type];
      const [from, to] = [this.#tasks.get(r.from), this.#tasks.get(r.to)];
      if (!type) report.lost('relations', r.id, `Koles has no relation ${JSON.stringify(r.type)}`);
      else if (!from || !to) report.lost('relations', r.id, 'one of its issues is not imported');
      else if (go.some((x) => x.from === from && x.to === to && x.type === type)) report.lost('relations', r.id, 'the same relation twice');
      else if (type === 'blocks' && this.#circle(go, from, to)) report.lost('relations', r.id, 'it closes a circle: tasks cannot block each other');
      else go.push({ id: r.id, from, to, type });
    }
    const have = new Set<string>();
    for (const part of chunks([...new Set(go.map((r) => r.from))], 1000)) {
      for (const e of await s.rows<{ id: string; deps: Array<{ type: string; taskId: string }> }>(`select id, data->'deps' as deps from core.entity where id = any($1::uuid[])`, [part])) for (const d of e.deps ?? []) have.add(`${e.id}:${d.type}:${d.taskId}`);
    }
    const refused = new Map<string, string>();
    const fresh = go.filter((r) => {
      const k = `${r.from}:${r.type}:${r.to}`;
      if (have.has(k)) return false;
      const closed = this.#closed.get(r.from) ?? this.#closed.get(r.to);
      if (closed) refused.set(k, closed);
      return !closed;
    });
    if (!s.dry)
      for (const part of chunks(fresh, 100)) {
        const r = await s.run<{ refused: Array<{ from: string; to: string; type: string; reason: string }> }>('tasks.dependency.import', { links: part.map(({ from, to, type }) => ({ from, to, type })) });
        for (const x of r.refused) refused.set(`${x.from}:${x.type}:${x.to}`, x.reason);
      }
    for (const r of go) {
      const k = `${r.from}:${r.type}:${r.to}`;
      if (refused.has(k)) report.lost('relations', r.id, refused.get(k)!);
      else report.done('relations', have.has(k) ? 'already' : 'imported');
    }
  }

  /** Does `to` already block `from`, through others? */
  #circle(links: ReadonlyArray<{ from: string; to: string; type: string }>, from: string, to: string): boolean {
    const seen = new Set<string>();
    const go = [to];
    for (let at = go.pop(); at; at = go.pop()) {
      if (at === from) return true;
      if (seen.has(at)) continue;
      seen.add(at);
      for (const l of links) if (l.type === 'blocks' && l.from === at) go.push(l.to);
    }
    return false;
  }
}
