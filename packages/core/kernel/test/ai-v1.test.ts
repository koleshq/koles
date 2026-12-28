/**
 * AI v1 (ADR 0018 §4, ADR 0011): the context in the shared rights of its viewers, answers with citations checked by
 * the server, catch-up, extraction as a plan (≤ 20 steps → apply → undo), the `Transcriber` with the transcript on the file,
 * and no network without an Anthropic key. Runs in every profile: the probe module carries the rights cases, tasks the
 * extraction (it proposes `tasks.task.create`).
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AnthropicProvider,
  as,
  askFor,
  AUDIENCE_MEMBERS,
  buildContext,
  catchupOf,
  checkCitations,
  CORE_ROLE,
  DEV,
  DEV_EMAIL,
  FakeProvider,
  FakeTranscriber,
  FsBlobStore,
  openapi,
  pickProvider,
  pickTranscriber,
  planFor,
  pointsFor,
  postAnswer,
  aiQuestionOf,
  search,
  SPACE_HEADER,
  suggestFor,
  transcribeFile,
  transcribePending,
  EventBus,
  Db,
  Kernel,
  type Transcriber,
  viewersOf,
  viewersSql,
  visibleSql,
  type AiContext,
  type AiEvidence,
  type AiProvider,
} from '../src/index.ts';
import probe from './probe/probe.ts';
import { boot, client, profileModules, until, type Jar } from './harness.ts';

let sys: Awaited<ReturnType<typeof boot>>;
const TODAY = '2026-09-28'; // a Monday
const inProfile = (m: string) => !process.env.KOLES_MODULES || process.env.KOLES_MODULES.split(',').includes(m);
/**
 * The p95 timing below is stable in isolation but flaky under file-parallel load (contending for the same CPU/DB as
 * every other vitest file) — scripts/verify.sh runs it as its own serial "perf" stage with KOLES_PERF=1; everywhere
 * else (including this same file in the full and profile runs) it is skipped, not weakened.
 */
const perfEnabled = !!process.env.KOLES_PERF;
const blobRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-ai-v1-files-'));
const fake = new FakeProvider();

type Who = { tenantId: string; actorId: string; source: 'api' };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'api' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'api' };

const run = async (who: Who, command: string, input: Record<string, unknown>) => (await sys.k.execute({ ...who, command, input })).result as Record<string, any>;
const item = async (who: Who, title: string, secret = false) => (await run(who, 'probe.item.create', { title, secret })).id as string;
const discussion = async (who: Who, title: string, audience: string[] | null) => (await run(who, 'core.discussion.create', { title, audience })).id as string;
const post = async (who: Who, discussionId: string, body: string, extra: Record<string, unknown> = {}) => (await run(who, 'core.message.post', { discussionId, body, ...extra })).id as string;
const ask = (who: Who, question: string, opts: { scope?: string; shared?: boolean } = {}, ai: AiProvider = fake) => askFor(sys.k, ai, { tenantId: who.tenantId, actorId: who.actorId, question, today: TODAY, ...opts });
const entity = async (id: string) => (await sys.admin.query(`select type, title, data, deleted_at, version from core.entity where id = $1`, [id])).rows[0];

// The world of this file: one word, “zephyr”, in things of different audiences.
let open = ''; // a discussion of the whole space (Alex, Maria)
let alexOnly = ''; // a discussion only Alex sees
let secret = ''; // Alex's private probe item
let pub = ''; // a public probe item
let said = ''; // Alex's message in `open`
const privateTasks: string[] = []; // tasks of Alex's private project P (tasks profile)
let project = ''; // P
let publicTask = '';

beforeAll(async () => {
  sys = await boot('koles_test_ai_v1', [probe, ...(await profileModules())], { events: false, blobs: new FsBlobStore(blobRoot) });
  secret = await item(A, 'Zephyr secret budget', true);
  pub = await item(A, 'Zephyr public roadmap');
  open = await discussion(A, 'Launch room', null);
  alexOnly = await discussion(A, 'Alex notes', [DEV.alex]);
  said = await post(A, open, 'The zephyr launch moved to Friday. Marketing copy is due on Thursday.');
  if (inProfile('tasks')) {
    project = (await run(A, 'tasks.project.create', { name: 'Project P', isPrivate: true })).id;
    for (const t of ['Zephyr pricing sheet', 'Zephyr investor call']) privateTasks.push((await run(A, 'tasks.task.create', { title: t, projectId: project })).id);
    const general = (await sys.admin.query(`select id from core.entity where tenant_id = $1 and type = 'tasks.project' and data->>'key' = 'GEN'`, [DEV.acme])).rows[0]?.id;
    publicTask = (await run(A, 'tasks.task.create', { title: 'Zephyr press kit', projectId: general ?? null })).id;
  }
});
afterAll(() => sys?.close());

/* ======================================================================== 1. rights: the viewers' intersection */

describe('shared context = what EVERY viewer may read (ADR 0011, ADR 0018 §4)', () => {
  it('the viewers of a discussion are its readers: everyone for the space’s, only Alex for his own', async () => {
    expect((await viewersOf(sys.k, DEV.acme, DEV.alex, open)).toSorted()).toEqual([DEV.alex, DEV.maria].toSorted());
    expect(await viewersOf(sys.k, DEV.acme, DEV.alex, alexOnly)).toEqual([DEV.alex]);
    await expect(viewersOf(sys.k, DEV.acme, DEV.maria, alexOnly)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('context for [Alex, Maria] holds nothing Maria cannot read; for [Alex] it does', async () => {
    const shared = await buildContext(sys.k, { tenantId: DEV.acme, actorId: DEV.alex, text: 'zephyr', viewers: [DEV.maria], today: TODAY });
    const ids = shared.candidates.map((c) => c.id);
    expect(shared.viewers?.toSorted()).toEqual([DEV.alex, DEV.maria].toSorted()); // the caller is always one of them
    expect(ids).toContain(pub);
    expect(ids).toContain(said);
    expect(ids).not.toContain(secret);
    for (const t of privateTasks) expect(ids).not.toContain(t);
    const mine = (await buildContext(sys.k, { tenantId: DEV.acme, actorId: DEV.alex, text: 'zephyr', today: TODAY })).candidates.map((c) => c.id);
    expect(mine).toContain(secret);
    for (const t of privateTasks) expect(mine).toContain(t);
    // Focus follows the same rule: Alex's secret item in focus is dropped for the pair.
    const focused = await buildContext(sys.k, { tenantId: DEV.acme, actorId: DEV.alex, text: 'anything', focus: [secret, pub], viewers: [DEV.maria], today: TODAY });
    expect(focused.focus.map((f) => f.id)).toEqual([pub]);
  });

  it('a viewer who is not a member of the space is refused, never ignored', async () => {
    await expect(buildContext(sys.k, { tenantId: DEV.acme, actorId: DEV.alex, text: 'zephyr', viewers: [DEV.bob], today: TODAY })).rejects.toMatchObject({ code: 'bad_input' });
  });

  it('@ai in a discussion with Maria (no access to project P) cites no object of P and nothing private of Alex', async () => {
    const r = await ask(A, 'what about zephyr?', { scope: open, shared: true });
    expect(r.shared).toBe(true);
    expect(r.viewers).toBe(2);
    expect(r.found).toBe(true);
    expect(r.citations.length).toBeGreaterThanOrEqual(1);
    const cited = r.citations.flatMap((c) => [c.entityId, c.messageId]);
    expect(cited).not.toContain(secret);
    expect(cited).not.toContain(project || randomUUID());
    for (const t of privateTasks) expect(cited).not.toContain(t);
    expect(r.answer).not.toMatch(/secret budget|pricing sheet|investor call/i);
    // The same question asked personally (⌘J): Alex's own rights — his private objects are there.
    const own = await ask(A, 'what about zephyr?');
    expect(own.shared).toBe(false);
    const ownIds = own.citations.map((c) => c.entityId);
    expect(ownIds.some((id) => id === secret || privateTasks.includes(id))).toBe(true);
  });

  it('a shared answer in a discussion only Alex reads is his own rights; Maria asking about it is not found', async () => {
    const r = await ask(A, 'zephyr secret', { scope: alexOnly, shared: true });
    expect(r.viewers).toBe(1);
    expect(r.citations.map((c) => c.entityId)).toContain(secret);
    await expect(ask(M, 'zephyr', { scope: alexOnly, shared: true })).rejects.toMatchObject({ code: 'not_found' });
    await expect(ask(A, 'zephyr', { shared: true })).rejects.toMatchObject({ code: 'bad_input' }); // shared needs a scope
  });

  it.skipIf(!inProfile('tasks'))('a bound discussion’s viewers are its task’s audience: a private task’s discussion is Alex’s alone', async () => {
    const onTask = await run(A, 'core.message.post', { subjectId: privateTasks[0], body: 'zephyr numbers are in the sheet' });
    expect(await viewersOf(sys.k, DEV.acme, DEV.alex, onTask.discussionId)).toEqual([DEV.alex]);
    expect(await viewersOf(sys.k, DEV.acme, DEV.alex, privateTasks[0]!)).toEqual([DEV.alex]);
  });
});

/* ======================================================================== 2. ask */

describe('ask: an answer with ≥ 1 citation or “not found” (ADR 0018 §4)', () => {
  it('cites the message it answers from — its object, the message and its own words', async () => {
    const r = await ask(M, 'when is the zephyr launch?', { scope: open, shared: true });
    const c = r.citations.find((x) => x.messageId === said);
    expect(c).toBeDefined();
    expect(c).toMatchObject({ entityId: open, type: 'core.message', title: 'Launch room' });
    expect('The zephyr launch moved to Friday. Marketing copy is due on Thursday.').toContain(c!.quote);
    expect(r.answer).toMatch(/\[1\]/);
    expect(r.source).toBe('fake');
    expect(r.model).toBe('fake-1');
  });

  it('the fake is deterministic: the same graph and question give the same answer', async () => {
    const a = await ask(A, 'zephyr launch friday', { scope: open, shared: true });
    const b = await ask(A, 'zephyr launch friday', { scope: open, shared: true });
    expect(b.answer).toBe(a.answer);
    expect(b.citations).toEqual(a.citations);
  });

  it('nothing matching → “not found” with no citation, never a claim', async () => {
    const r = await ask(A, 'xylophone quartz');
    expect(r.found).toBe(false);
    expect(r.citations).toEqual([]);
    expect(r.answer).toMatch(/couldn’t find anything about “xylophone quartz”/);
  });

  it('AI output and @ai questions are never evidence', async () => {
    const d = await discussion(A, 'Evidence rules', null);
    const aiSaid = (await sys.k.execute({ ...A, source: 'ai', command: 'core.message.post', input: { discussionId: d, body: 'Quasar rollout is blocked by legal.' } })).result as { id: string };
    const question = await post(A, d, '@ai what blocks the quasar rollout?');
    const human = await post(M, d, 'The quasar rollout waits for the security review.');
    const r = await ask(A, 'quasar rollout', { scope: d, shared: true });
    const ids = r.citations.map((c) => c.messageId);
    expect(ids).toContain(human);
    expect(ids).not.toContain(aiSaid.id);
    expect(ids).not.toContain(question);
  });

  it('the server keeps only citations of real evidence with its own words, and renumbers the markers', async () => {
    const context = await buildContext(sys.k, { tenantId: DEV.acme, actorId: DEV.alex, text: 'zephyr', today: TODAY });
    const items = [...context.focus, ...context.candidates];
    const evidence: Array<AiEvidence & { item: (typeof items)[number] }> = items.map((x, i) => ({ n: i + 1, id: x.id, type: x.type, title: x.title, text: x.type === 'core.message' ? String(x.data?.body) : x.title, item: x }));
    const second = evidence[1]!;
    const words2 = second.text.split(/\s+/).slice(0, 2).join(' ');
    const out = checkCitations(
      {
        answer: 'Invented [99]. Made up [3]. Real one [2]. Again [2]. Bare [1].',
        citations: [
          { source: 99, quote: 'nope' },
          { source: 3, quote: 'words that are not in it' },
          { source: 2, quote: words2 },
          { source: 1, quote: '' },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
      },
      evidence,
      'zephyr',
    );
    expect(out.citations).toHaveLength(2); // an unknown source and a quote that is not the source's words are dropped
    expect(out.citations[0]!.entityId === second.id || out.citations[0]!.messageId === second.id).toBe(true);
    expect(out.citations[0]!.quote).toBe(words2);
    expect(evidence[0]!.text).toContain(out.citations[1]!.quote.replace(/…$/, '')); // no quote → the source's own sentence
    expect(out.answer).toBe('Invented . Made up . Real one [1]. Again [1]. Bare [2].');
  });

  it('a provider that cites nothing real yields “not found”', async () => {
    const liar: AiProvider = { name: 'liar', model: 'liar-1', plan: (r) => fake.plan(r), suggest: (r) => fake.suggest(r), ask: async () => ({ answer: 'Zephyr ships on Mars [7].', citations: [{ source: 7, quote: 'Mars' }], usage: { inputTokens: 1, outputTokens: 1 } }) };
    const r = await ask(A, 'zephyr', {}, liar);
    expect(r.found).toBe(false);
    expect(r.citations).toEqual([]);
    expect(r.source).toBe('liar');
  });

  it('“what happened here” in a discussion is its catch-up, in the same shared rights', async () => {
    const r = await ask(M, 'what happened here?', { scope: open, shared: true });
    expect(r.found).toBe(true);
    expect(r.citations.map((c) => c.messageId)).toContain(said);
    expect(r.answer).toMatch(/in “Launch room”/);
  });

  it('POST /v1/ai/ask: shared answer with the badge fields; 400 without a scope; 404 for a scope the caller cannot read', async () => {
    const c = client(sys.k, { ai: fake });
    const alex = await c.signIn(DEV_EMAIL.alex);
    const maria = await c.signIn(DEV_EMAIL.maria);
    const r = await c.json(maria, 'POST', '/v1/ai/ask', { question: 'zephyr launch', scope: open, shared: true }, 'acme');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ source: 'fake', model: 'fake-1', shared: true, viewers: 2, found: true });
    expect(r.body.citations[0]).toHaveProperty('quote');
    expect((await c.json(alex, 'POST', '/v1/ai/ask', { question: 'zephyr', shared: true }, 'acme')).status).toBe(400);
    expect((await c.json(maria, 'POST', '/v1/ai/ask', { question: 'zephyr', scope: alexOnly, shared: true }, 'acme')).status).toBe(404);
    expect((await c.json(alex, 'POST', '/v1/ai/ask', { question: '' }, 'acme')).status).toBe(400);
    await c.close();
  });
});

/* ======================================================================== 2b. `@ai` posted by the server (D52) */

const answer = (who: Who, discussionId: string, messageId: string, thread?: boolean) => postAnswer(sys.k, fake, { tenantId: who.tenantId, actorId: who.actorId, discussionId, messageId, thread, today: TODAY });
const aiMessages = async (d: string) => (await sys.admin.query(`select id, author_id, parent_id, body, source from core.message where discussion_id = $1 and source = 'ai' and deleted_at is null`, [d])).rows as Array<{ id: string; author_id: string; parent_id: string | null; body: string; source: string }>;
const answerRelation = async (from: string) => (await sys.admin.query(`select to_id, meta from core.relation where type = 'core.related' and from_id = $1 and deleted_at is null`, [from])).rows as Array<{ to_id: string; meta: Record<string, any> }>;

describe('@ai in a discussion: the server answers once and posts it as the caller’s message with source ai (D52)', () => {

  it('the question is the message without @ai and quoted lines', () => {
    expect(aiQuestionOf('@ai when is the nimbus launch?')).toBe('when is the nimbus launch?');
    expect(aiQuestionOf('> Maria: earlier words\nhey @AI: what blocks it?')).toBe('hey what blocks it?');
    expect(aiQuestionOf('@ai')).toBe('');
  });

  it('posts one answer: the caller’s message, source ai, the notice’s viewers and checked citations on the ai_answer relation', async () => {
    const d = await discussion(A, `Ask room ${randomUUID()}`, null);
    await post(M, d, 'The nimbus launch moved to Friday, the press kit ships Thursday.');
    const q = await post(A, d, '@ai when is the nimbus launch?');
    const r = await answer(A, d, q);
    expect(r).toMatchObject({ replayed: false, found: true, shared: true, source: 'fake', model: 'fake-1', posted: { questionId: q, parentId: null } });
    expect(r.viewers).toBe(2);
    const posted = await aiMessages(d);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ id: r.posted.messageId, author_id: DEV.alex, source: 'ai', body: r.answer });
    const rel = await answerRelation(r.posted.messageId);
    expect(rel).toHaveLength(1);
    expect(rel[0]!.to_id).toBe(q);
    expect(rel[0]!.meta).toMatchObject({ kind: 'ai_answer', source: 'fake', model: 'fake-1', found: true, shared: true, viewers: 2 });
    expect(rel[0]!.meta.citations.length).toBeGreaterThanOrEqual(1);
    expect(rel[0]!.meta.citations[0].quote).toMatch(/nimbus launch moved to Friday/i);
    // the snapshot every reader syncs says so: Maria reads it with its mark
    const snap = (await entity(r.posted.messageId)) as { data: Record<string, unknown> };
    expect(snap.data).toMatchObject({ source: 'ai', authorId: DEV.alex, discussionId: d });
    // the answer is not evidence for the next question
    const again = await ask(M, 'nimbus launch', { scope: d, shared: true });
    expect(again.citations.map((c) => c.messageId)).not.toContain(r.posted.messageId);
  });

  it('a repeat — a retry, a second tab, both at once — gives the same answer and posts nothing more', async () => {
    const d = await discussion(A, `Idempotent room ${randomUUID()}`, null);
    await post(M, d, 'Nimbus budget review is on Monday.');
    const q = await post(A, d, '@ai when is the nimbus budget review?');
    const [a, b] = await Promise.all([answer(A, d, q), answer(A, d, q)]);
    expect(a.posted.messageId).toBe(b.posted.messageId);
    expect([a.replayed, b.replayed].filter(Boolean).length).toBeLessThanOrEqual(1);
    const c = await answer(A, d, q);
    expect(c.replayed).toBe(true);
    expect(c.posted.messageId).toBe(a.posted.messageId);
    expect(c.citations).toEqual(a.citations);
    expect(await aiMessages(d)).toHaveLength(1);
  });

  it('answers within the shared access of the discussion’s readers: Maria (no project P) there → nothing of P, nothing private of Alex', async () => {
    const q = await post(A, open, '@ai what about zephyr pricing, the investor call and the secret budget?');
    const r = await answer(A, open, q);
    const cited = r.citations.flatMap((c) => [c.entityId, c.messageId]);
    expect(cited).not.toContain(secret);
    for (const t of privateTasks) expect(cited).not.toContain(t);
    expect(r.answer).not.toMatch(/secret budget|pricing sheet|investor call/i);
    // the same question in Alex’s own room is answered in his rights
    const mine = await post(A, alexOnly, '@ai what about the zephyr secret budget?');
    const own = await answer(A, alexOnly, mine);
    expect(own.viewers).toBe(1);
    expect(own.citations.map((c) => c.entityId)).toContain(secret);
  });

  it('a threads topic: the answer goes into the thread; a reply in a thread stays in it', async () => {
    const d = await discussion(A, `Topics ${randomUUID()}`, null);
    await post(M, d, 'Nimbus docs are in the wiki.');
    const top = await post(A, d, '@ai where are the nimbus docs?');
    expect((await answer(A, d, top, true)).posted.parentId).toBe(top);
    const root = await post(M, d, 'Nimbus onboarding thread');
    const inThread = await post(A, d, '@ai where are the nimbus docs?', { parentId: root });
    expect((await answer(A, d, inThread)).posted.parentId).toBe(root);
  });

  it('refuses: someone else’s message, one without @ai, another discussion, a read-only one; an empty @ai gets a hint', async () => {
    const d = await discussion(A, `Refusals ${randomUUID()}`, null);
    const q = await post(A, d, '@ai what is nimbus?');
    await expect(answer(M, d, q)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(answer(A, d, await post(A, d, 'no question for the AI'))).rejects.toMatchObject({ code: 'bad_input' });
    await expect(answer(A, open, q)).rejects.toMatchObject({ code: 'not_found' });
    await expect(answer(M, alexOnly, await post(A, alexOnly, '@ai hello'))).rejects.toMatchObject({ code: 'not_found' });
    const hint = await answer(A, d, await post(A, d, '@ai'));
    expect(hint).toMatchObject({ found: false, citations: [] });
    expect(hint.answer).toMatch(/Ask me something after @ai/);
    const late = await post(A, d, '@ai and now?');
    await run(A, 'core.discussion.update', { id: d, readOnly: true });
    await expect(answer(A, d, late)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('POST /v1/ai/ask { post: true }: 200 with the posted answer; a client’s own post never carries source ai', async () => {
    const c = client(sys.k, { ai: fake });
    const alex = await c.signIn(DEV_EMAIL.alex);
    const d = await discussion(A, `HTTP room ${randomUUID()}`, null);
    await post(M, d, 'Nimbus standup is at ten.');
    const q = (await c.json(alex, 'POST', '/v1/commands/core.message.post', { input: { discussionId: d, body: '@ai when is the nimbus standup?' } }, 'acme')).body.result.id as string;
    const src = (await sys.admin.query(`select source from core.message where id = $1`, [q])).rows[0].source;
    expect(src).toBe('api');
    const r = await c.json(alex, 'POST', '/v1/ai/ask', { post: true, discussionId: d, messageId: q }, 'acme');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ found: true, shared: true, replayed: false, posted: { questionId: q } });
    const again = await c.json(alex, 'POST', '/v1/ai/ask', { post: true, discussionId: d, messageId: q }, 'acme');
    expect(again.body).toMatchObject({ replayed: true, posted: { messageId: r.body.posted.messageId } });
    expect((await c.json(alex, 'POST', '/v1/ai/ask', { post: true, discussionId: d }, 'acme')).status).toBe(400);
    await c.close();
  });
});

/* ======================================================================== 3. catch-up */

describe('catch-up: 3–6 points of what happened, each citing its message (ADR 0018 §4)', () => {
  let room = '';
  let since = '';
  const ids: string[] = [];
  beforeAll(async () => {
    room = await discussion(A, 'Standup', null);
    await post(A, room, 'I will post the notes later.'); // before `since`
    await new Promise((r) => setTimeout(r, 20));
    since = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 20));
    const bodies = [
      'Morning all.',
      'Deploy went fine overnight, 3 services updated.',
      'Alex, can you review the pricing page before Friday?',
      'ok',
      'We decided to go with the blue theme for the landing page.',
      'Lunch at 1?',
      'Numbers for September are in the sheet: churn is 2.1%.',
      'thanks',
    ];
    for (const b of bodies) ids.push(await post(M, room, b, b.startsWith('Alex') ? { mentions: [DEV.alex] } : {}));
    await post(A, room, 'On it.'); // the caller's own — not in their catch-up
  });

  it('the number of points: all of 1–3, then ⌈n / 2.5⌉ up to 6', () => {
    expect([1, 2, 3, 4, 8, 10, 20, 200].map(pointsFor)).toEqual([1, 2, 3, 3, 4, 4, 6, 6]);
  });

  it('since the last read: the scored points in time order, the question to me first in weight, each with its citation', async () => {
    const c = await catchupOf(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.alex, discussionId: room, since });
    expect(c.count).toBe(8); // Maria's eight, not Alex's own, not before `since`
    expect(c.points).toHaveLength(4);
    const cited = c.points.map((p) => p.citations[0]!.messageId!);
    expect(cited.every((id) => ids.includes(id))).toBe(true);
    expect(cited).toEqual(cited.toSorted((a, b) => ids.indexOf(a) - ids.indexOf(b))); // time order
    expect(cited).toContain(ids[2]); // the mention + question
    expect(cited).toContain(ids[4]); // the decision
    expect(cited).not.toContain(ids[3]); // “ok”
    expect(c.points.find((p) => p.citations[0]!.messageId === ids[2])!.text).toBe('Maria asks you: Can you review the pricing page before Friday?');
    expect(c.points.find((p) => p.citations[0]!.messageId === ids[4])!.text).toMatch(/^Maria proposes: /);
    expect(c.summary.split('\n')[0]).toMatch(/^Since .* in “Standup”:$/);
    expect(c.summary).toMatch(/\[4\]$/);
    expect(c.citations).toEqual(c.points.map((p) => p.citations[0]));
    expect(c.citations[0]).toMatchObject({ entityId: room, type: 'core.message', title: 'Standup' });
    expect(c.source).toBe('fake');
  });

  it('deterministic; nothing new → no points; an unreadable discussion → not found', async () => {
    const a = await catchupOf(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.alex, discussionId: room, since });
    const b = await catchupOf(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.alex, discussionId: room, since });
    expect(b).toEqual(a);
    const later = await catchupOf(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.alex, discussionId: room, since: new Date(Date.now() + 60_000).toISOString() });
    expect(later.points).toEqual([]);
    expect(later.summary).toMatch(/^Nothing new in “Standup”/);
    await expect(catchupOf(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.maria, discussionId: alexOnly })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('the last N messages without `since`; across discussions each point says where', async () => {
    const last = await catchupOf(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.alex, discussionId: room, limit: 3 });
    expect(last.count).toBe(3);
    const everywhere = await catchupOf(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.maria, since });
    expect(everywhere.points.length).toBeGreaterThan(0);
    expect(everywhere.points.every((p) => / in “/.test(p.text))).toBe(true);
    expect(everywhere.citations.map((c) => c.messageId)).not.toContain(ids[0]); // Maria's own
  });

  it('POST /v1/ai/catchup', async () => {
    const c = client(sys.k, { ai: fake });
    const alex = await c.signIn(DEV_EMAIL.alex);
    const r = await c.json(alex, 'POST', '/v1/ai/catchup', { discussionId: room, since }, 'acme');
    expect(r.status).toBe(200);
    expect(r.body.points).toHaveLength(4);
    expect((await c.json(alex, 'POST', '/v1/ai/catchup', { since: 'yesterday' }, 'acme')).status).toBe(400);
    await c.close();
  });
});

/* ======================================================================== 4. extract */

describe.skipIf(!inProfile('tasks'))('extract: messages → a plan (≤ 20 steps) → apply as one transaction → undo (ADR 0016 §4)', () => {
  let room = '';
  let ask2 = '';
  beforeAll(async () => {
    room = await discussion(A, 'Release', null);
    ask2 = await post(M, room, 'Alex, can you review the pricing page by Friday? We also need to update the changelog before the release. Thanks!');
  });

  it('two action items: title, deadline, assignee from who is addressed', async () => {
    const plan = await planFor(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.alex, text: '', intent: 'extract', sources: [ask2], today: TODAY });
    expect(plan.steps.map((s) => s.input.title)).toEqual(['Review the pricing page', 'Update the changelog']);
    expect(plan.steps[0]!.input).toMatchObject({ dueOn: '2026-10-02', assigneeId: DEV.alex });
    expect(plan.steps[0]!.input.description).toMatch(/^From Maria: “/);
    expect(plan.steps[0]!.summary).toBe('Create task “Review the pricing page” · due 2026-10-02 · for Alex');
    expect(plan.message).toBe('2 tasks from 1 message');
    const again = await planFor(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.alex, text: '', intent: 'extract', sources: [ask2], today: TODAY });
    expect(again.steps).toEqual(plan.steps); // deterministic
  });

  it('apply → both tasks in one transaction; undo → both gone', async () => {
    const plan = await planFor(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.alex, text: '', intent: 'extract', sources: [ask2], today: TODAY });
    const c = client(sys.k, { ai: fake });
    const alex = await c.signIn(DEV_EMAIL.alex);
    const applied = await c.json(alex, 'POST', '/v1/ai/apply', { runId: plan.runId, steps: plan.steps.map((s) => ({ command: s.command, input: s.input })) }, 'acme');
    expect(applied.status).toBe(200);
    const created = (applied.body.results as Array<{ id: string }>).map((r) => r.id);
    expect(created).toHaveLength(2);
    for (const id of created) expect(await entity(id)).toMatchObject({ type: 'tasks.task', deleted_at: null });
    const tx = (await sys.admin.query(`select source, meta from core.command_tx where id = $1`, [plan.runId])).rows[0];
    expect(tx).toMatchObject({ source: 'ai', meta: { provider: 'fake' } });
    const undone = await c.json(alex, 'POST', '/v1/ai/undo', { runId: plan.runId }, 'acme');
    expect(undone.status).toBe(200);
    for (const id of created) expect((await entity(id)).deleted_at).not.toBeNull();
    await c.close();
  });

  it('a selection inside the message is extracted instead of the whole', async () => {
    const plan = await planFor(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.alex, text: 'We also need to update the changelog before the release.', intent: 'extract', sources: [ask2], today: TODAY });
    expect(plan.steps.map((s) => s.input.title)).toEqual(['Update the changelog']);
  });

  it('a message about a task: the new tasks go into that task’s project; “I’ll take” assigns the author', async () => {
    const onTask = await run(M, 'core.message.post', { subjectId: publicTask, body: "I'll take the banner resize tomorrow." });
    const plan = await planFor(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.alex, text: '', intent: 'extract', sources: [onTask.id], today: TODAY });
    const projectOf = (await entity(publicTask)).data.projectId;
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]!.input).toMatchObject({ title: 'Take the banner resize', assigneeId: DEV.maria, dueOn: '2026-09-29', ...(projectOf ? { projectId: projectOf } : {}) });
  });

  it('at most 20 steps: the rest is cut with a message', async () => {
    const many = await post(A, room, Array.from({ length: 25 }, (_, i) => `Fix the bug number ${i + 1}.`).join('\n'));
    const plan = await planFor(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.alex, text: '', intent: 'extract', sources: [many], today: TODAY });
    expect(plan.steps).toHaveLength(20);
    expect(plan.truncated).toBe(true);
    expect(plan.message).toMatch(/only the first 20/);
  });

  it('a message the caller cannot read is not found; sources need intent extract; HTTP takes sources without text', async () => {
    const hidden = await post(A, alexOnly, 'Please renew the domain tomorrow.');
    await expect(planFor(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.maria, text: '', intent: 'extract', sources: [hidden], today: TODAY })).rejects.toMatchObject({ code: 'not_found' });
    await expect(planFor(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.alex, text: 'x', intent: 'auto', sources: [hidden], today: TODAY })).rejects.toMatchObject({ code: 'bad_input' });
    const c = client(sys.k, { ai: fake });
    const alex = await c.signIn(DEV_EMAIL.alex);
    const r = await c.json(alex, 'POST', '/v1/ai/plan', { intent: 'extract', sources: [hidden], today: TODAY }, 'acme');
    expect(r.status).toBe(200);
    expect(r.body.steps.map((s: { input: { title: string } }) => s.input.title)).toEqual(['Renew the domain']);
    expect((await c.json(alex, 'POST', '/v1/ai/plan', { intent: 'extract' }, 'acme')).status).toBe(400);
    await c.close();
  });
});

/* ======================================================================== 5. Transcriber */

describe('Transcriber: fake text, stored on the file, corrected by its author (ADR 0018 §4, Q3)', () => {
  let jar: Jar;
  let c: ReturnType<typeof client>;
  let voice = '';
  let note = '';
  beforeAll(async () => {
    c = client(sys.k, { ai: fake });
    jar = await c.signIn(DEV_EMAIL.alex);
    const room = await discussion(A, 'Voice', null);
    const msg = await post(A, room, 'voice note attached');
    const up = async (name: string, type: string, bytes: number) => {
      const body = new Uint8Array(bytes).fill(7);
      const res = await c.http.app.request(`/v1/files?parent=${msg}&name=${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: { origin: sys.k.publicUrl, cookie: jar.header, [SPACE_HEADER]: 'acme', 'content-type': type, 'content-length': String(bytes) },
        body,
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { id: string }).id;
    };
    voice = await up('standup-memo.webm', 'audio/webm', 12_000);
    note = await up('notes.txt', 'text/plain', 10);
  });
  afterAll(async () => c?.close());

  it('the fake is deterministic: name and duration (given, or estimated from the size)', async () => {
    const t = new FakeTranscriber();
    const file = { name: 'memo.webm', mime: 'audio/webm', size: 12_000 };
    const a = await t.transcribe('x', { file });
    expect(a).toEqual(await t.transcribe('x', { file }));
    expect(a.provider).toBe('fake');
    expect(a.text).toMatch(/^Voice note “memo\.webm”, 0:03\./);
    expect((await t.transcribe('x', { file: { ...file, durationMs: 75_000 } })).text).toMatch(/1:15/);
    expect((await t.transcribe('x', { file, lang: 'ru' })).text).toMatch(/^Голосовое «memo\.webm», 0:03\./);
    expect(pickTranscriber({ KOLES_TRANSCRIBER: 'whisper' })).toBeNull(); // no real adapter yet: no transcripts
    expect(pickTranscriber({ KOLES_DEV: '1', KOLES_AI_FAKE: '1' })?.name).toBe('fake');
  });

  it('transcribe → the text is a field of the file, found by search; the author corrects it (manual), undo brings the fake back', async () => {
    const r = await transcribeFile(sys.k, new FakeTranscriber(), { tenantId: DEV.acme, actorId: DEV.alex, fileId: voice });
    expect(r.provider).toBe('fake');
    expect((await entity(voice)).data).toMatchObject({ transcript: r.text, transcriptBy: 'fake' });
    const fixed = await sys.k.executeBatch({ tenantId: DEV.acme, actorId: DEV.alex, source: 'ui', steps: [{ command: 'core.file.setTranscript', input: { id: voice, transcript: 'We ship the quokka build on Friday.', transcriptBy: 'fake' } }] });
    expect((await entity(voice)).data).toMatchObject({ transcript: 'We ship the quokka build on Friday.', transcriptBy: 'manual' }); // a person's text is manual, whatever it claims
    expect((await search(sys.k, DEV.acme, DEV.alex, { q: 'quokka' })).map((h) => h.id)).toContain(voice);
    expect((await search(sys.k, DEV.acme, DEV.maria, { q: 'quokka' })).map((h) => h.id)).toContain(voice); // the message's readers
    expect((await buildContext(sys.k, { tenantId: DEV.acme, actorId: DEV.alex, text: 'quokka', today: TODAY })).candidates.map((x) => x.id)).toContain(voice);
    const undo = await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId: fixed.txId });
    expect(undo.conflicts).toEqual([]);
    expect((await entity(voice)).data).toMatchObject({ transcript: r.text, transcriptBy: 'fake' });
  });

  it('only the recording’s author changes it; only audio/video has one', async () => {
    await expect(sys.k.execute({ ...M, command: 'core.file.setTranscript', input: { id: voice, transcript: 'mine now' } })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(sys.k.execute({ ...A, command: 'core.file.setTranscript', input: { id: note, transcript: 'text' } })).rejects.toMatchObject({ code: 'bad_input' });
    await expect(transcribeFile(sys.k, new FakeTranscriber(), { tenantId: DEV.acme, actorId: DEV.alex, fileId: note })).rejects.toMatchObject({ code: 'bad_input' });
    await expect(transcribeFile(sys.k, new FakeTranscriber(), { tenantId: DEV.globex, actorId: DEV.bob, fileId: voice })).rejects.toMatchObject({ code: 'not_found' });
  });
});

/** Settles within 5 s, or fails — a deadlocked pool never settles. */
const within = <T,>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error('the pool is deadlocked')), 5000))]);
const fileRow = async (id: string) =>
  (await sys.admin.query(`select transcript, transcript_by, transcribe_pending from core.file where id = $1`, [id])).rows[0] as { transcript: string | null; transcript_by: string | null; transcribe_pending: boolean };
/** The core job's sweep in Acme (what the cron runs every minute). */
const sweep = () => sys.k.runCoreJob('file.transcribe', { tenantId: DEV.acme });
/** Make a recording look older than the sweep's wait (the queue did not take it). */
const age = (id: string) => sys.admin.query(`update core.file set created_at = now() - interval '2 minutes' where id = $1`, [id]);

/* ======================================================================== 5b. the transcription job; a voice note's words (M4) */

describe('the transcription job: durable, retried, a person’s text wins; a voice note counts in catch-up and extraction (M4, D40)', () => {
  let c: ReturnType<typeof client>;
  let jar: Jar;
  let room = '';
  /** A voice message: a message without text and its recording, uploaded as the recorder does. */
  const voiceMessage = async (who: Who = A) => {
    const msg = await post(who, room, '');
    const res = await c.http.app.request(`/v1/files?parent=${msg}&name=Voice%20message.webm&durationMs=4200`, {
      method: 'POST',
      headers: { origin: sys.k.publicUrl, cookie: jar.header, [SPACE_HEADER]: 'acme', 'content-type': 'audio/webm', 'content-length': '8000' },
      body: new Uint8Array(8000).fill(3),
    });
    expect(res.status).toBe(201);
    return { msg, fileId: ((await res.json()) as { id: string }).id };
  };

  beforeAll(async () => {
    c = client(sys.k, { ai: fake });
    jar = await c.signIn(DEV_EMAIL.alex);
    room = await discussion(A, 'Voice notes', null);
  });
  afterAll(async () => c?.close());

  it('the upload marks the recording in its own transaction; a run lost to a restart (never queued) is swept, once', async () => {
    // this kernel has no queue (`events: false`) — exactly a process that died between the commit and the send
    expect(sys.k.onTranscribe).toBeUndefined();
    const { fileId } = await voiceMessage();
    expect(await fileRow(fileId)).toEqual({ transcript: null, transcript_by: null, transcribe_pending: true });
    // a fresh one is the queue's: the sweep leaves it
    expect((await sweep()).ran).toEqual([]);
    await age(fileId);
    const tick = await sweep();
    expect(tick.failed).toEqual([]);
    expect(tick.ran).toEqual([{ tenantId: DEV.acme, result: { done: 1, skipped: 0, failed: 0 }, replayed: false }]);
    expect(await fileRow(fileId)).toMatchObject({ transcript_by: 'fake', transcribe_pending: false });
    expect((await fileRow(fileId)).transcript).toMatch(/Voice note “Voice message\.webm”, 0:04/); // the recorder's length reached it
    expect((await sweep()).ran).toEqual([]); // nothing waits any more
  });

  it('a person’s text wins: written before the job runs, the job skips; the job’s own write checks the mark in its update', async () => {
    const { fileId } = await voiceMessage();
    await run(A, 'core.file.setTranscript', { id: fileId, transcript: 'What I really said' });
    expect(await fileRow(fileId)).toEqual({ transcript: 'What I really said', transcript_by: 'manual', transcribe_pending: false });
    expect(await transcribePending(sys.k, sys.k.transcriber!, { tenantId: DEV.acme, fileId })).toBe('skipped');
    // the race: the job read the mark, the person wrote meanwhile — its conditional write does nothing
    const late = await sys.k.execute({ ...A, source: 'ai', command: 'core.file.setTranscript', input: { id: fileId, transcript: 'placeholder', transcriptBy: 'fake', ifPending: true } });
    expect(late.result).toMatchObject({ skipped: true });
    await age(fileId);
    expect((await sweep()).ran).toEqual([]);
    expect((await fileRow(fileId)).transcript).toBe('What I really said');
  });

  it('the queue: the commit sends the job, a failing transcriber is retried with backoff until it answers', async () => {
    const bus = new EventBus(sys.k, sys.cfg.queueUrl);
    await bus.start({ dispatch: false });
    const real = sys.k.transcriber!;
    let calls = 0;
    const flaky: Transcriber = {
      name: 'fake',
      transcribe: async (id, opts) => {
        calls++;
        if (calls === 1) throw new Error('the provider is down');
        return real.transcribe(id, opts);
      },
    };
    sys.k.transcriber = flaky;
    try {
      const { fileId } = await voiceMessage();
      const done = await until(async () => ((await fileRow(fileId)).transcript ? fileRow(fileId) : null), 20_000, 200);
      expect(done).toMatchObject({ transcript_by: 'fake', transcribe_pending: false });
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(bus.transcribed.filter((x) => x.fileId === fileId).map((x) => x.result)).toEqual(['done']);
    } finally {
      sys.k.transcriber = real;
      await bus.stop();
    }
    expect(sys.k.onTranscribe).toBeUndefined();
  });

  it('the job holds no pool client while it transcribes and leaks none — done, repeated, refused and failing runs on a pool of 1', async () => {
    const one = new Kernel({ db: new Db(sys.cfg.appUrl, 1), modules: [probe, ...(await profileModules())], internalSecret: 'test-secret' });
    const busy: number[] = [];
    let fail = false;
    const t: Transcriber = {
      name: 'fake',
      transcribe: async (id, opts) => {
        busy.push(one.db.pool.totalCount - one.db.pool.idleCount); // clients checked out while the transcriber works
        if (fail) throw new Error('the provider is down');
        return new FakeTranscriber().transcribe(id, opts);
      },
    };
    one.transcriber = t; // the sweep's too
    try {
      const a = await voiceMessage();
      const b = await voiceMessage();
      const gone = await voiceMessage();
      await run(A, 'core.message.delete', { id: gone.msg }); // its parent is gone: a refusal no retry changes
      const d = await voiceMessage();
      expect(await within(transcribePending(one, t, { tenantId: DEV.acme, fileId: a.fileId }))).toBe('done');
      expect(await within(transcribePending(one, t, { tenantId: DEV.acme, fileId: a.fileId }))).toBe('skipped'); // a repeat
      expect(await within(transcribePending(one, t, { tenantId: DEV.acme, fileId: gone.fileId }))).toBe('skipped');
      expect((await fileRow(gone.fileId)).transcribe_pending).toBe(false); // refused for good: the mark is gone
      fail = true;
      await expect(within(transcribePending(one, t, { tenantId: DEV.acme, fileId: b.fileId }))).rejects.toThrow('the provider is down'); // the queue retries it
      expect((await fileRow(b.fileId)).transcribe_pending).toBe(true);
      fail = false;
      await age(d.fileId);
      await age(b.fileId);
      const tick = await within(one.runCoreJob('file.transcribe', { tenantId: DEV.acme }));
      expect(tick.ran[0]!.result).toMatchObject({ done: 2, failed: 0 });
      expect(busy.length).toBeGreaterThanOrEqual(4);
      expect(busy.every((n) => n === 0)).toBe(true); // never a transaction across `transcribe`
      expect(one.db.pool.totalCount - one.db.pool.idleCount).toBe(0);
      expect(one.db.pool.waitingCount).toBe(0);
    } finally {
      await one.db.close();
    }
  });

  it('catch-up reads a voice note’s transcript as its text — the point, its line and its citation', async () => {
    const since = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 10));
    const { msg, fileId } = await voiceMessage();
    await run(A, 'core.file.setTranscript', { id: fileId, transcript: 'Maria, can you review the pricing deck by Friday?' });
    const cu = await catchupOf(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.maria, discussionId: room, since });
    expect(cu.count).toBe(1);
    expect(cu.points[0]!.text).toBe('Alex asks you: Can you review the pricing deck by Friday?');
    expect(cu.points[0]!.citations[0]).toMatchObject({ messageId: msg, quote: 'Can you review the pricing deck by Friday?' });
    // the file's rights are the message's: nobody who cannot read the message gets its words (Bob is not in Acme)
    await expect(catchupOf(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.bob, discussionId: room, since })).rejects.toMatchObject({ code: 'forbidden' });
  });

  it.skipIf(!inProfile('tasks'))('extraction reads a voice note’s transcript: “can you review X by Friday” → the task', async () => {
    const { msg, fileId } = await voiceMessage();
    await run(A, 'core.file.setTranscript', { id: fileId, transcript: 'Maria, can you review the pricing deck by Friday?' });
    const plan = await planFor(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.alex, text: '', intent: 'extract', sources: [msg], today: TODAY });
    expect(plan.steps.map((x) => x.input.title)).toEqual(['Review the pricing deck']);
    expect(plan.steps[0]!.input).toMatchObject({ dueOn: '2026-10-02', assigneeId: DEV.maria });
  });
});

/* ======================================================================== 6. no network without a key; the Anthropic mapping */

describe('providers: no key → not a single network call; with a key the answer is mapped and checked', () => {
  it('ask, catch-up, extract, plan, suggest and transcribe on the default provider make 0 network calls', async () => {
    const calls: string[] = [];
    const origFetch = globalThis.fetch;
    const patched = [
      [http, 'request'],
      [http, 'get'],
      [https, 'request'],
      [https, 'get'],
    ] as const;
    const saved: unknown[] = patched.map(([m, k]) => m[k]);
    globalThis.fetch = async (u: string | URL | Request) => {
      calls.push(`fetch ${u instanceof Request ? u.url : u.toString()}`);
      throw new Error('network is off in this test');
    };
    for (const [m, k] of patched)
      (m as unknown as Record<string, unknown>)[k] = (...a: unknown[]) => {
        calls.push(`${k} ${String(a[0])}`);
        throw new Error('network is off in this test');
      };
    try {
      expect(pickProvider({})).toBeNull();
      const ai = new FakeProvider();
      await askFor(sys.k, ai, { tenantId: DEV.acme, actorId: DEV.alex, question: 'zephyr', scope: open, shared: true, today: TODAY });
      await askFor(sys.k, ai, { tenantId: DEV.acme, actorId: DEV.alex, question: 'what happened here', scope: open, today: TODAY });
      await catchupOf(sys.k, ai, { tenantId: DEV.acme, actorId: DEV.alex, discussionId: open });
      await planFor(sys.k, ai, { tenantId: DEV.acme, actorId: DEV.alex, text: '', intent: 'extract', sources: [said], today: TODAY });
      await planFor(sys.k, ai, { tenantId: DEV.acme, actorId: DEV.alex, text: 'create a task to call the bank tomorrow', today: TODAY });
      await suggestFor(sys.k, ai, { tenantId: DEV.acme, actorId: DEV.alex, text: 'pls call bank', action: 'rephrase', today: TODAY });
      await new FakeTranscriber().transcribe('x', { file: { name: 'a.webm', mime: 'audio/webm', size: 4000 } });
    } finally {
      globalThis.fetch = origFetch;
      patched.forEach(([m, k], i) => ((m as unknown as Record<string, unknown>)[k] = saved[i]));
    }
    expect(calls).toEqual([]);
    const src = ['ask.ts', 'catchup.ts', 'extract.ts', 'transcribe.ts', 'context.ts'].map((f) => fs.readFileSync(path.resolve(import.meta.dirname, '../src/ai', f), 'utf8')).join('\n');
    expect(src).not.toMatch(/child_process|spawn\(|fetch\(|node:http|KOLES_AI_BACKEND/);
  });

  it('AnthropicProvider.ask / catchup: the request carries the numbered sources; the reply is parsed and then checked by the server', async () => {
    const seen: any[] = [];
    const replies = [
      '```json\n{"answer": "The launch moved to Friday [1].", "citations": [{"source": 1, "quote": "The zephyr launch moved to Friday."}, {"source": 42, "quote": "x"}]}\n```',
      '["Maria asks you about the pricing page", "Maria: blue theme"]',
    ];
    const fetchStub = (async (_u: string | URL | Request, init?: RequestInit) => {
      seen.push(JSON.parse(init?.body as string));
      return new Response(
        JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'text', text: replies.shift() }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    const p = new AnthropicProvider({ apiKey: 'sk-test', fetch: fetchStub });
    const r = await askFor(sys.k, p, { tenantId: DEV.acme, actorId: DEV.maria, question: 'when is the zephyr launch?', scope: open, shared: true, today: TODAY });
    expect(seen[0].system).toMatch(/ONLY from the numbered sources/);
    expect(seen[0].messages[0].content).toContain('Sources (JSON)');
    expect(seen[0].messages[0].content).not.toContain('Zephyr secret budget'); // the shared rights reached the model too
    expect(r.source).toBe('anthropic');
    expect(r.found).toBe(true);
    expect(r.citations).toHaveLength(1); // the invented source 42 is dropped
    expect(r.answer).toBe('The launch moved to Friday [1].');
    const ctx: AiContext = { today: TODAY, space: { name: 'Acme', kind: 'team' }, user: { id: DEV.alex, name: 'Alex', role: 'owner' }, members: [], focus: [], candidates: [], tokens: 0, truncated: false };
    const lines = await p.catchup({ context: ctx, points: [] });
    expect(lines.lines).toEqual(['Maria asks you about the pricing page', 'Maria: blue theme']);
  });

  it('OpenAPI describes ask, catch-up and the extract intent', () => {
    const doc = openapi(sys.k.manifests()) as { paths: Record<string, any> };
    expect(doc.paths['/v1/ai/ask']?.post.operationId).toBe('ai.ask');
    expect(doc.paths['/v1/ai/catchup']?.post.operationId).toBe('ai.catchup');
    expect(JSON.stringify(doc.paths['/v1/ai/ask'])).toContain('messageId'); // `@ai`: the answer posted by the server (D52)
    expect(JSON.stringify(doc.paths['/v1/ai/plan'])).toContain('extract');
    expect(JSON.stringify(doc)).toContain('core.file.setTranscript');
  });
});

/* ======================================================================== 6b. the set rule = the per-person rule */

describe('viewersSql (one pass over the set) = visibleSql for each viewer', () => {
  it('over every entity of the space, for one viewer and for pairs — inbox items, roots of visibility, deleted roots, the members marker and guests included', async () => {
    await run(A, 'core.message.post', { discussionId: open, body: 'ping @maria', mentions: [DEV.maria] }); // an inbox item of Maria
    // ADR 0019: a guest, a room of every member but guests, and one that lists the guest next to the marker
    const guest = randomUUID();
    await sys.admin.query(`insert into core.account (id, email, name, email_verified) values ($1, $2, 'Guest', true)`, [guest, `guest-${guest.slice(0, 8)}@outside.test`]);
    await sys.admin.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, 'guest')`, [DEV.acme, guest]);
    const members = await discussion(A, 'Zephyr members room', [AUDIENCE_MEMBERS]);
    const withGuest = await discussion(A, 'Zephyr guest room', [AUDIENCE_MEMBERS, guest]);
    const inMembers = await post(A, members, 'zephyr members only');
    await post(A, withGuest, 'zephyr with the guest @guest', { mentions: [guest] }); // an inbox item of the guest
    const sets = [[DEV.alex], [DEV.maria], [DEV.alex, DEV.maria], [DEV.maria, DEV.alex], [guest], [DEV.alex, guest], [guest, DEV.maria]];
    const { rows } = await sys.admin.query(`select count(*)::int as n from core.entity where tenant_id = $1 and type = 'core.inbox_item'`, [DEV.acme]);
    expect(rows[0].n).toBeGreaterThan(1);
    // read as the core reads (the tenant set): the members marker is checked against core.membership of this space
    await sys.k.db.tx(DEV.acme, DEV.alex, async (tx) => {
      await as(tx, CORE_ROLE);
      for (const v of sets) {
        const bySet = (await tx.query(`select e.id from core.entity e where ${viewersSql('$1')} order by e.id`, [v])).rows.map((r) => r.id);
        const each = (await tx.query(`select e.id from core.entity e where ${v.map((_, i) => visibleSql(`$${i + 1}::uuid`, 'e.audience')).join(' and ')} order by e.id`, v)).rows.map((r) => r.id);
        expect({ v, ids: bySet }).toEqual({ v, ids: each });
        expect(bySet.length).toBeGreaterThan(0);
        expect(bySet.includes(members)).toBe(!v.includes(guest));
        expect(bySet.includes(withGuest)).toBe(true);
      }
    });
    // the shared context with the guest among the viewers cites nothing of the members' room
    const shared = await buildContext(sys.k, { tenantId: DEV.acme, actorId: DEV.alex, text: 'zephyr members', viewers: [guest], today: TODAY });
    expect(shared.candidates.map((c) => c.id)).not.toContain(inMembers);
    const alone = await buildContext(sys.k, { tenantId: DEV.acme, actorId: DEV.alex, text: 'zephyr members', today: TODAY });
    expect(alone.candidates.map((c) => c.id)).toContain(inMembers);
    await sys.admin.query(`delete from core.membership where tenant_id = $1 and account_id = $2`, [DEV.acme, guest]); // later cases count members
  });
});

/* ======================================================================== 7. speed: 50 viewers vs one (ADR 0011 criterion) */

const once = (v?: string[]) => buildContext(sys.k, { tenantId: DEV.acme, actorId: DEV.alex, text: 'zephyr launch notes', viewers: v, today: TODAY });
const p95 = (xs: number[]) => xs.toSorted((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1]!;

describe.skipIf(!perfEnabled)('the intersection is as fast as one subject: context for 50 viewers, p95 ≤ 1.5× one', () => {
  it('50 members, the same request', async () => {
    const extra = Array.from({ length: 48 }, () => randomUUID());
    for (const [i, id] of extra.entries()) {
      await sys.admin.query(`insert into core.account (id, email, name, email_verified) values ($1, $2, $3, true)`, [id, `viewer${i}@acme.test`, `Viewer ${i}`]);
      await sys.admin.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, 'member')`, [DEV.acme, id]);
    }
    for (let i = 0; i < 30; i++) await item(A, `Zephyr note ${i}`);
    const viewers = [DEV.maria, ...extra];
    for (let i = 0; i < 3; i++) await Promise.all([once(), once(viewers)]); // warm up
    const one: number[] = [];
    const fifty: number[] = [];
    for (let i = 0; i < 20; i++) {
      let t = performance.now();
      await once();
      one.push(performance.now() - t);
      t = performance.now();
      const ctx = await once(viewers);
      fifty.push(performance.now() - t);
      expect(ctx.viewers).toHaveLength(50);
    }
    console.log(`[ai-v1] context p95: 1 viewer ${p95(one).toFixed(1)} ms, 50 viewers ${p95(fifty).toFixed(1)} ms`);
    // 2 ms of slack: at a few milliseconds the scheduler's jitter alone is larger than half of it.
    expect(p95(fifty)).toBeLessThanOrEqual(1.5 * p95(one) + 2);
  });
});
