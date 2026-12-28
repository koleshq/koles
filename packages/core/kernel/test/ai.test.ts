/**
 * AI v0 (ADR 0016 §4): providers, the context service in the caller's rights and budget, tools filtered by role
 * and enabled modules, plan (writes nothing) → apply (one transaction, re-checked, attributed) → undo (one operation,
 * conflicts reported). Runs in every profile: the probe module carries the kernel-level cases, tasks the fake provider.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  actionsOf,
  addDays,
  AI_LIMITS,
  aiLimitsFromEnv,
  AnthropicProvider,
  bootstrap,
  buildContext,
  DEV,
  DEV_EMAIL,
  extractDate,
  FakeProvider,
  KolesError,
  openapi,
  pickProvider,
  rephrase,
  splitLines,
  toolsFor,
  type AiContext,
  type AiProvider,
  type AiProposedStep,
  type AiTool,
} from '../src/index.ts';
import probe from './probe/probe.ts';
import { boot, client, profileModules } from './harness.ts';

let sys: Awaited<ReturnType<typeof boot>>;
let installed: string[];
const TODAY = '2026-09-28'; // a Monday

beforeAll(async () => {
  const modules = [probe, ...(await profileModules())];
  installed = modules.map((m) => m.name);
  sys = await boot('koles_test_ai', modules);
});
afterAll(() => sys?.close());

type Who = { tenantId: string; actorId: string; source: 'api' };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'api' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'api' };
const B: Who = { tenantId: DEV.globex, actorId: DEV.bob, source: 'api' };
const item = (who: Who, title: string, secret = false) => sys.k.execute({ ...who, command: 'probe.item.create', input: { title, secret } }).then((r) => (r.result as { id: string }).id);
const entity = async (id: string) => (await sys.admin.query(`select title, version, deleted_at from core.entity where id = $1`, [id])).rows[0] as { title: string; version: number; deleted_at: string | null } | undefined;

/** Everything a write would touch. A plan must leave all of it unchanged. */
const count = async (sql: string) => Number((await sys.admin.query(sql)).rows[0].n);
async function footprint() {
  return {
    entity: await count(`select count(*) as n from core.entity`),
    sync: await count(`select count(*) as n from core.sync_log`),
    audit: await count(`select count(*) as n from core.audit_log`),
    commands: await count(`select count(*) as n from core.command_log`),
    tx: await count(`select count(*) as n from core.command_tx`),
    outbox: await count(`select count(*) as n from core.outbox`),
    seq: await count(`select coalesce(sum(seq), 0) as n from core.tenant_sync`),
  };
}

/** A provider that proposes exactly the given steps. */
const stub = (steps: AiProposedStep[] | ((tools: AiTool[]) => AiProposedStep[])): AiProvider => ({
  name: 'stub',
  model: 'stub-1',
  plan: async (r) => ({ steps: typeof steps === 'function' ? steps(r.tools) : steps, message: 'stub plan', usage: { inputTokens: 1, outputTokens: 1 } }),
  suggest: async (r) => ({ text: r.text.toUpperCase(), usage: { inputTokens: 1, outputTokens: 1 } }),
});

async function web(ai: AiProvider, email: string = DEV_EMAIL.alex) {
  const c = client(sys.k, { ai });
  const jar = await c.signIn(email);
  const call = (p: string, body: unknown, space = email === DEV_EMAIL.bob ? 'globex' : 'acme') => c.json(jar, 'POST', p, body, space);
  return { c, jar, call, close: () => c.close() };
}

/* ======================================================================== 1. providers */

const reply = (content: unknown[]) =>
  new Response(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5', content, stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 321, output_tokens: 45 } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

describe('providers (criterion 1)', () => {
  it('no key → no AI; a key → Anthropic; the fake only on a development server that asks for it; nothing else can be picked', () => {
    expect(pickProvider({})).toBeNull();
    expect(pickProvider({ KOLES_ANTHROPIC_API_KEY: ' ' })).toBeNull();
    expect(pickProvider({ KOLES_AI_FAKE: '1' })).toBeNull();
    expect(pickProvider({ KOLES_DEV: '1', KOLES_AI_FAKE: '1' })?.name).toBe('fake');
    expect(pickProvider({ KOLES_AI_BACKEND: 'cli', KOLES_AI_CLI: 'claude' })).toBeNull();
    const a = pickProvider({ KOLES_ANTHROPIC_API_KEY: 'sk-test' })!;
    expect([a.name, a.model]).toEqual(['anthropic', 'claude-sonnet-5']);
    expect(pickProvider({ KOLES_ANTHROPIC_API_KEY: 'sk-test', KOLES_ANTHROPIC_MODEL: 'claude-x' })!.model).toBe('claude-x');
    const src = ['../src/ai.ts', '../src/ai/providers.ts', '../src/ai/plan.ts', '../src/ai/context.ts', '../src/ai/parse.ts'].map((f) => fs.readFileSync(path.resolve(import.meta.dirname, f), 'utf8')).join('\n');
    expect(src).not.toMatch(/child_process|spawn\(|CliProvider|KOLES_AI_BACKEND/);
  });

  it('AnthropicProvider maps tools, context and the answer (fetch stub, no network)', async () => {
    const seen: Array<{ url: string; headers: Headers; body: any }> = [];
    const answers = [
      reply([
        { type: 'text', text: 'Two tasks.' },
        { type: 'tool_use', id: 'tu_1', name: 'tasks__task__create', input: { title: 'Call the bank', dueOn: '2026-09-29' } },
        { type: 'tool_use', id: 'tu_2', name: 'unknown__tool', input: {} },
        { type: 'tool_use', id: 'tu_3', name: 'tasks__task__create', input: { title: 'Pay rent' } },
      ]),
      reply([{ type: 'text', text: 'Call the bank' }]),
    ];
    const fetchStub = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: url instanceof Request ? url.url : url.toString(), headers: new Headers(init?.headers), body: JSON.parse(init?.body as string) });
      return answers.shift()!;
    }) as typeof fetch;
    const p = new AnthropicProvider({ apiKey: 'sk-test', fetch: fetchStub });
    const tools: AiTool[] = [{ name: 'tasks__task__create', command: 'tasks.task.create', description: 'Create a task', input_schema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } }];
    const context: AiContext = {
      today: TODAY,
      space: { name: 'Acme', kind: 'team' },
      user: { id: DEV.alex, name: 'Alex', role: 'owner' },
      members: [{ id: DEV.alex, name: 'Alex', role: 'owner' }],
      focus: [],
      candidates: [{ id: randomUUID(), type: 'tasks.task', title: 'Bank papers', state: 'open' }],
      tokens: 100,
      truncated: false,
    };
    const plan = await p.plan({ text: 'call the bank tomorrow and pay rent', intent: 'auto', tools, context });
    expect(plan.steps).toEqual([
      { command: 'tasks.task.create', input: { title: 'Call the bank', dueOn: '2026-09-29' } },
      { command: 'tasks.task.create', input: { title: 'Pay rent' } },
    ]); // an unknown tool name is dropped
    expect(plan.message).toBe('Two tasks.');
    expect(plan.usage).toEqual({ inputTokens: 321, outputTokens: 45 });
    const req = seen[0]!;
    expect(req.url).toBe('https://api.anthropic.com/v1/messages');
    expect(req.headers.get('x-api-key')).toBe('sk-test');
    expect(req.body.model).toBe('claude-sonnet-5');
    expect(req.body.tools).toEqual([{ name: 'tasks__task__create', description: 'Create a task', input_schema: tools[0]!.input_schema }]);
    expect(req.body.tool_choice).toEqual({ type: 'auto' });
    expect(req.body.messages[0].content).toContain('Bank papers');
    expect(req.body.messages[0].content).toContain('call the bank tomorrow and pay rent');
    expect(req.body.messages[0].content).not.toContain('"tokens"');
    const s = await p.suggest({ text: 'pls call bank', action: 'rephrase', context });
    expect(s.text).toBe('Call the bank');
    expect(seen[1]!.body.tools).toBeUndefined();
  });

  it('the fake parses lines, and date words deterministically', async () => {
    expect(extractDate('call the bank tomorrow', TODAY)).toEqual({ text: 'call the bank', date: '2026-09-29' });
    expect(extractDate('купить молоко завтра', TODAY)).toEqual({ text: 'купить молоко', date: '2026-09-29' });
    expect(extractDate('отчёт в пятницу', TODAY).date).toBe('2026-10-02');
    expect(extractDate('review on monday', TODAY).date).toBe('2026-10-05'); // never today
    expect(extractDate('plan next week', TODAY).date).toBe('2026-10-05');
    expect(extractDate('ship in 3 days', TODAY).date).toBe('2026-10-01');
    expect(extractDate('by 2026-12-31 close books', TODAY)).toEqual({ text: 'close books', date: '2026-12-31' });
    expect(extractDate('no date here', TODAY)).toEqual({ text: 'no date here', date: null });
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(splitLines('- buy milk\n\n2. call mom\n[ ] pay rent\n')).toEqual(['buy milk', 'call mom', 'pay rent']);
    expect(rephrase('  please   call the bank.  ')).toBe('Call the bank');
    expect(rephrase('нужно купить молоко, пожалуйста')).toBe('Купить молоко');

    const fake = new FakeProvider();
    const tools: AiTool[] = ['tasks.task.create'].map((c) => ({ name: c.replaceAll('.', '__'), command: c, description: c, input_schema: { type: 'object', properties: { title: {}, dueOn: {}, projectId: {} } } }));
    const ctx: AiContext = { today: TODAY, space: { name: 'Acme', kind: 'team' }, user: { id: DEV.alex, name: 'Alex', role: 'owner' }, members: [], focus: [{ id: DEV.acme, type: 'tasks.project', title: 'General', state: 'open' }], candidates: [], tokens: 0, truncated: false };
    const two = await fake.plan({ text: 'купить молоко завтра\nCall mom', intent: 'auto', tools, context: ctx });
    expect(two.steps).toEqual([
      { command: 'tasks.task.create', input: { title: 'Купить молоко', dueOn: '2026-09-29', projectId: DEV.acme } },
      { command: 'tasks.task.create', input: { title: 'Call mom', projectId: DEV.acme } },
    ]);
    const one = await fake.plan({ text: 'create a task to call the bank tomorrow', intent: 'auto', tools, context: { ...ctx, focus: [] } });
    expect(one.steps).toEqual([{ command: 'tasks.task.create', input: { title: 'Call the bank', dueOn: '2026-09-29' } }]);
    const bd = await fake.plan({ text: 'Plan the offsite', intent: 'breakdown', tools, context: { ...ctx, focus: [] } });
    expect(bd.steps.map((s) => s.input.title)).toEqual(['Plan the offsite: Clarify the goal', 'Plan the offsite: Do the main part', 'Plan the offsite: Review the result']);
    expect((await fake.plan({ text: 'hello there', intent: 'auto', tools, context: ctx })).steps).toEqual([]);
  });
});

/* ======================================================================== 2. context service */

const zebraContext = (who: Who, focus: string[] = []) => buildContext(sys.k, { tenantId: who.tenantId, actorId: who.actorId, text: 'what about zebra', focus, today: TODAY });
const budgetContext = (limits = AI_LIMITS) => buildContext(sys.k, { tenantId: DEV.acme, actorId: DEV.alex, text: 'budgetword', today: TODAY }, limits);

describe('context service in the caller’s rights and budget (criterion 2)', () => {
  it('a private object of Alex never reaches Maria’s context; another space never reaches anyone’s', async () => {
    const pub = await item(A, 'Zebra launch checklist');
    const priv = await item(A, 'Zebra salary review', true);
    const foreign = await item(B, 'Zebra globex secret');

    const alex = await zebraContext(A);
    expect(alex.candidates.map((c) => c.id)).toEqual(expect.arrayContaining([pub, priv]));
    expect(alex.candidates.some((c) => c.id === foreign)).toBe(false);

    const maria = await zebraContext(M, [priv, pub]); // even when passed explicitly as focus
    const ids = [...maria.focus, ...maria.candidates].map((c) => c.id);
    expect(ids).toContain(pub);
    expect(ids).not.toContain(priv);
    expect(ids).not.toContain(foreign);
    expect(JSON.stringify(maria)).not.toContain('salary');
    expect(maria.user).toEqual({ id: DEV.maria, name: 'Maria', role: 'member' });
    expect(JSON.stringify(maria)).not.toMatch(/@acme\.test|@globex\.test/); // members: names and ids only
    expect(maria.members.map((m) => m.name)).toEqual(['Alex', 'Maria']);

    const bob = await zebraContext(B, [pub]);
    expect([...bob.focus, ...bob.candidates].map((c) => c.id)).toEqual([foreign]);
  });

  it('≤ 20 candidates and ≤ 8 000 tokens by default; a smaller budget cuts deterministically', async () => {
    for (let i = 0; i < 30; i++) await item(A, `Budgetword item ${String(i).padStart(2, '0')} ${'lorem ipsum dolor sit amet '.repeat(12)}`);
    const full = await budgetContext();
    expect(full.candidates.length).toBe(20);
    expect(full.tokens).toBeLessThanOrEqual(8000);
    const small = { ...AI_LIMITS, contextTokens: 1500 };
    const a = await budgetContext(small);
    const b = await budgetContext(small);
    expect(a.tokens).toBeLessThanOrEqual(1500);
    expect(a.truncated).toBe(true);
    expect(a.candidates.length).toBeGreaterThan(0);
    expect(a.candidates.length).toBeLessThan(20);
    expect(a.candidates.map((c) => c.id)).toEqual(b.candidates.map((c) => c.id));
    expect(a.candidates.map((c) => c.id)).toEqual(full.candidates.slice(0, a.candidates.length).map((c) => c.id)); // a prefix of the ranking
    expect((await budgetContext({ ...AI_LIMITS, candidates: 5 })).candidates.length).toBe(5);
  });

  it('the limits come from config: 8 000 tokens, 20 candidates, 20 steps (never more)', () => {
    expect(aiLimitsFromEnv({})).toEqual({ contextTokens: 8000, candidates: 20, maxSteps: 20 });
    expect(aiLimitsFromEnv({ KOLES_AI_CONTEXT_TOKENS: '4000', KOLES_AI_CONTEXT_CANDIDATES: '10', KOLES_AI_MAX_STEPS: '50' })).toEqual({ contextTokens: 4000, candidates: 10, maxSteps: 20 });
    expect(aiLimitsFromEnv({ KOLES_AI_CONTEXT_TOKENS: 'lots' }).contextTokens).toBe(8000);
  });
});

/* ======================================================================== 3. tools */

describe('tools = commands of enabled modules the caller’s role may run (criterion 3)', () => {
  it('a guest gets no command its role lacks — no writes where the manifest grants none', async () => {
    await sys.admin.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, 'guest') on conflict (tenant_id, account_id) do update set role = 'guest'`, [DEV.acme, DEV.bob]);
    try {
      const { tools, role } = await toolsFor(sys.k, DEV.acme, DEV.bob);
      expect(role).toBe('guest');
      for (const t of tools) {
        const m = sys.k.manifests().find((x) => x.name === t.command.split('.')[0])!;
        expect(actionsOf(m.permissions.roles, 'guest')).toContain(m.commands[t.command]!.action);
      }
      // Exactly the AI commands of the enabled modules whose action the manifest gives a guest — no more (probe
      // gives a guest nothing), no less (tasks gives a guest task.create/update/follow, plan §2).
      const granted = sys.k
        .manifests()
        .flatMap((m) => Object.entries(m.commands).filter(([, c]) => c.ai && !c.system && actionsOf(m.permissions.roles, 'guest').includes(c.action)).map(([n]) => n));
      expect(tools.map((t) => t.command).toSorted()).toEqual(granted.toSorted());
      expect(tools.some((t) => t.command.startsWith('probe.'))).toBe(false);
      const owner = await toolsFor(sys.k, DEV.acme, DEV.alex);
      expect(owner.tools.map((t) => t.command)).toEqual(expect.arrayContaining(['probe.item.create', 'probe.item.update']));
      expect(owner.tools.some((t) => t.command === 'probe.item.hit' || t.command === 'probe.item.restore')).toBe(false); // ai: false
      await expect(toolsFor(sys.k, DEV.globex, DEV.maria)).rejects.toMatchObject({ code: 'forbidden' }); // not a member there
    } finally {
      await sys.admin.query(`delete from core.membership where tenant_id = $1 and account_id = $2`, [DEV.acme, DEV.bob]);
    }
  });

  it('a module switched off for the space gives no tools', async () => {
    await sys.k.setEnabled(DEV.globex, DEV.bob, 'probe', false);
    try {
      expect((await toolsFor(sys.k, DEV.globex, DEV.bob)).tools.some((t) => t.command.startsWith('probe.'))).toBe(false);
      expect((await toolsFor(sys.k, DEV.acme, DEV.alex)).tools.some((t) => t.command.startsWith('probe.'))).toBe(true);
    } finally {
      await sys.k.setEnabled(DEV.globex, DEV.bob, 'probe', true);
    }
    expect((await toolsFor(sys.k, DEV.globex, DEV.bob)).tools.some((t) => t.command === 'probe.item.create')).toBe(true);
  });
});

/* ======================================================================== 4. plan → apply */

describe('draft with confirmation: plan writes nothing, apply is one transaction (criterion 4)', () => {
  it('plan writes nothing and stores nothing; the runId exists only in the answer', async () => {
    if (!installed.includes('tasks')) return; // the fake provider plans tasks (a profile without them: core+messenger)
    const w = await web(new FakeProvider());
    try {
      const before = await footprint();
      const r = await w.call('/v1/ai/plan', { text: 'Buy milk tomorrow\nCall mom\nnote: groceries', today: TODAY });
      expect(r.status).toBe(200);
      expect(r.body.steps).toHaveLength(3);
      expect(r.body.steps[0]).toMatchObject({ command: 'tasks.task.create', input: { title: 'Buy milk', dueOn: '2026-09-29' }, summary: 'Create task “Buy milk” · due 2026-09-29' });
      expect(r.body.provider).toBe('fake');
      expect(r.body.runId).toMatch(/^[0-9a-f-]{36}$/);
      expect(await footprint()).toEqual(before);
      const s = await w.call('/v1/ai/suggest', { text: 'please call the bank.', action: 'rephrase' });
      expect(s.body).toMatchObject({ text: 'Call the bank', provider: 'fake' });
      expect(await footprint()).toEqual(before);
      expect((await w.call('/v1/ai/plan', { text: '   ' })).status).toBe(400);
    } finally {
      await w.close();
    }
  });

  it('a plan has at most 20 steps: more are cut with a message; apply refuses more', async () => {
    if (!installed.includes('tasks')) return; // the fake provider plans tasks (a profile without them: core+messenger)
    const w = await web(new FakeProvider());
    try {
      const lines = Array.from({ length: 25 }, (_, i) => `Line task ${i + 1}`).join('\n');
      const r = await w.call('/v1/ai/plan', { text: lines, today: TODAY });
      expect(r.body.steps).toHaveLength(20);
      expect(r.body.truncated).toBe(true);
      expect(r.body.message).toMatch(/first 20/);
      const tooMany = Array.from({ length: 21 }, (_, i) => ({ command: 'probe.item.create', input: { title: `x${i}` } }));
      const a = await w.call('/v1/ai/apply', { runId: randomUUID(), steps: tooMany });
      expect(a.status).toBe(400);
    } finally {
      await w.close();
    }
  });

  it('apply runs the plan as one transaction attributed to the run (source=ai, provider, model, runId); twice → 409', async () => {
    if (!installed.includes('tasks')) return; // the fake provider plans tasks (a profile without them: core+messenger)
    const w = await web(new FakeProvider());
    try {
      const plan = (await w.call('/v1/ai/plan', { text: 'Pack the booth\nPrint badges\nBook the van', today: TODAY })).body;
      const r = await w.call('/v1/ai/apply', { runId: plan.runId, steps: plan.steps.map((s: { command: string; input: unknown }) => ({ command: s.command, input: s.input })) });
      expect(r.status).toBe(200);
      expect(r.body.txId).toBe(plan.runId);
      const titles = (await bootstrap(sys.k, DEV.acme, DEV.alex)).entities.map((e) => e.title);
      expect(titles).toEqual(expect.arrayContaining(['Pack the booth', 'Print badges', 'Book the van']));
      const audit = (await sys.admin.query(`select command, source, tx_id, meta from core.audit_log where tx_id = $1 order by id`, [plan.runId])).rows;
      expect(audit).toHaveLength(3);
      for (const a of audit) expect(a).toMatchObject({ command: 'tasks.task.create', source: 'ai', meta: { runId: plan.runId, provider: 'fake', model: 'fake-1' } });
      const again = await w.call('/v1/ai/apply', { runId: plan.runId, steps: [{ command: 'probe.item.create', input: { title: 'dup' } }] });
      expect(again.status).toBe(409);
    } finally {
      await w.close();
    }
  });

  it('a failing step N rolls back steps 1…N−1', async () => {
    const w = await web(stub([]));
    try {
      const before = await footprint();
      const steps = [
        { command: 'probe.item.create', input: { title: 'Rollback one' } },
        { command: 'probe.item.create', input: { title: 'Rollback two' } },
        { command: 'probe.item.update', input: { id: randomUUID(), title: 'nobody' } }, // valid input, fails when it runs
      ];
      const r = await w.call('/v1/ai/apply', { runId: randomUUID(), steps });
      expect(r.status).toBe(404);
      expect(r.body.error.message).toMatch(/^step 3/);
      expect(await footprint()).toEqual(before);
      // the same at the kernel level, with a step that breaks the contract after writing its own row
      const id = randomUUID();
      await expect(
        sys.k.executeBatch({ ...A, steps: [{ command: 'probe.item.create', input: { title: 'Rollback three' } }, { command: 'probe.item.write_then_fail', input: { id } }] }),
      ).rejects.toBeInstanceOf(KolesError);
      expect(await footprint()).toEqual(before);
      expect((await sys.admin.query(`select 1 from mod_probe.item where id = $1 or title like 'Rollback%'`, [id])).rowCount).toBe(0);
    } finally {
      await w.close();
    }
  });

  it('apply re-checks rights: planned as a member, lowered to guest → refused, nothing written', async () => {
    const w = await web(stub([{ command: 'probe.item.create', input: { title: 'Maria planned this' } }]), DEV_EMAIL.maria);
    try {
      const plan = (await w.call('/v1/ai/plan', { text: 'make an item' })).body;
      expect(plan.steps).toHaveLength(1);
      await sys.admin.query(`update core.membership set role = 'guest' where tenant_id = $1 and account_id = $2`, [DEV.acme, DEV.maria]);
      const before = await footprint();
      const r = await w.call('/v1/ai/apply', { runId: plan.runId, steps: plan.steps });
      expect(r.status).toBe(403);
      expect(await footprint()).toEqual(before);
    } finally {
      await sys.admin.query(`update core.membership set role = 'member' where tenant_id = $1 and account_id = $2`, [DEV.acme, DEV.maria]);
      await w.close();
    }
  });

  it('proposals outside the caller’s tools or with invalid input never reach the plan', async () => {
    const w = await web(
      stub([
        { command: 'probe.item.hit', input: { id: randomUUID() } }, // ai: false
        { command: 'core.member.remove', input: {} }, // not a module tool
        { command: 'probe.item.create', input: { title: '' } }, // invalid
        { command: 'probe.item.create', input: { title: 'Fine' } },
      ]),
    );
    try {
      const r = (await w.call('/v1/ai/plan', { text: 'anything' })).body;
      expect(r.steps.map((s: { input: { title: string } }) => s.input.title)).toEqual(['Fine']);
      expect(r.dropped).toHaveLength(3);
    } finally {
      await w.close();
    }
  });
});

/* ======================================================================== 5. undo */

describe('undo of a command transaction as one operation (criterion 5)', () => {
  it('created → deleted, changed → back, deleted → restored; audited source=undo; twice → 409', async () => {
    const existing = await item(A, 'Undo keeps me');
    const doomed = await item(A, 'Undo brings me back');
    const w = await web(stub([]));
    try {
      const runId = randomUUID();
      const steps = [
        { command: 'probe.item.create', input: { title: 'Undo new one' } },
        { command: 'probe.item.create', input: { title: 'Undo new two' } },
        { command: 'probe.item.update', input: { id: existing, title: 'Undo renamed' } },
        { command: 'probe.item.update', input: { id: existing, title: 'Undo renamed twice' } },
        { command: 'probe.item.delete', input: { id: doomed } },
      ];
      const applied = (await w.call('/v1/ai/apply', { runId, steps })).body;
      const created = (applied.results as Array<{ id: string } | null>).slice(0, 2).map((r) => r!.id);
      expect((await entity(existing))!.title).toBe('Undo renamed twice');
      expect((await entity(doomed))!.deleted_at).not.toBeNull();

      const u = await w.call('/v1/ai/undo', { runId });
      expect(u.status).toBe(200);
      expect(u.body.conflicts).toEqual([]);
      expect(u.body.undone).toHaveLength(4); // two created, one changed (twice), one deleted
      for (const id of created) expect((await entity(id))!.deleted_at).not.toBeNull();
      expect((await entity(existing))!.title).toBe('Undo keeps me');
      expect((await entity(doomed))!.deleted_at).toBeNull();
      const visible = (await bootstrap(sys.k, DEV.acme, DEV.alex)).entities.map((e) => e.id);
      expect(visible).not.toContain(created[0]);
      expect(visible).toContain(doomed);
      const audit = (await sys.admin.query(`select source, meta from core.audit_log where tx_id = $1`, [u.body.undoTxId])).rows;
      expect(audit).toHaveLength(4);
      for (const a of audit) expect(a).toMatchObject({ source: 'undo', meta: { undoOf: runId } });
      expect((await w.call('/v1/ai/undo', { runId })).status).toBe(409);
    } finally {
      await w.close();
    }
  });

  it('an object someone changed after the plan is left alone and reported; the rest is undone', async () => {
    const w = await web(stub([]));
    const maria = await web(stub([]), DEV_EMAIL.maria);
    try {
      const runId = randomUUID();
      const r = (await w.call('/v1/ai/apply', { runId, steps: [{ command: 'probe.item.create', input: { title: 'Conflict mine' } }, { command: 'probe.item.create', input: { title: 'Conflict shared' } }] })).body;
      const [mine, shared] = (r.results as Array<{ id: string }>).map((x) => x.id) as [string, string];
      await sys.k.execute({ ...M, command: 'probe.item.update', input: { id: shared, title: 'Maria edited this' } });
      const u = (await w.call('/v1/undo', { txId: runId })).body;
      expect(u.undone.map((x: { id: string }) => x.id)).toEqual([mine]);
      expect(u.conflicts).toEqual([{ id: shared, type: 'probe.item', title: 'Conflict shared', reason: 'changed after it was applied' }]);
      expect((await entity(shared))!).toMatchObject({ title: 'Maria edited this', deleted_at: null }); // her edit survives
      expect((await entity(mine))!.deleted_at).not.toBeNull();
      // only the person who applied it may undo it
      const other = randomUUID();
      await w.call('/v1/ai/apply', { runId: other, steps: [{ command: 'probe.item.create', input: { title: 'Alex only' } }] });
      expect((await maria.call('/v1/undo', { txId: other })).status).toBe(404);
    } finally {
      await w.close();
      await maria.close();
    }
  });

  it('the undo window is ≥ 30 minutes by default and configurable; past it → 409', async () => {
    expect(sys.k.undoWindowMs).toBeGreaterThanOrEqual(30 * 60_000);
    const w = await web(stub([]));
    const keep = sys.k.undoWindowMs;
    try {
      const runId = randomUUID();
      await w.call('/v1/ai/apply', { runId, steps: [{ command: 'probe.item.create', input: { title: 'Too late' } }] });
      sys.k.undoWindowMs = 0;
      await new Promise((r) => setTimeout(r, 5));
      const u = await w.call('/v1/ai/undo', { runId });
      expect(u.status).toBe(409);
      expect(u.body.error.message).toMatch(/window/);
    } finally {
      sys.k.undoWindowMs = keep;
      await w.close();
    }
  });

  it('the fake provider end to end: “create a task to call the bank tomorrow” → plan → apply → undo', async () => {
    if (!installed.includes('tasks')) return;
    const w = await web(new FakeProvider());
    try {
      const plan = (await w.call('/v1/ai/plan', { text: 'create a task to call the bank tomorrow', today: TODAY })).body;
      expect(plan.steps).toEqual([{ command: 'tasks.task.create', input: { title: 'Call the bank', dueOn: '2026-09-29' }, summary: 'Create task “Call the bank” · due 2026-09-29' }]);
      const r = (await w.call('/v1/ai/apply', { runId: plan.runId, steps: plan.steps })).body;
      const id = (r.results[0] as { id: string }).id;
      const task = (await bootstrap(sys.k, DEV.acme, DEV.alex)).entities.find((e) => e.id === id)!;
      expect(task.data).toMatchObject({ title: 'Call the bank', dueOn: '2026-09-29' });
      expect((await bootstrap(sys.k, DEV.acme, DEV.maria)).entities.some((e) => e.id === id)).toBe(false); // no project → private
      await w.call('/v1/ai/undo', { runId: plan.runId });
      expect((await bootstrap(sys.k, DEV.acme, DEV.alex)).entities.some((e) => e.id === id)).toBe(false);
    } finally {
      await w.close();
    }
  });

  it('OpenAPI describes plan / apply / undo / suggest and batch / undo', () => {
    const spec = openapi(sys.k.manifests());
    for (const p of ['/v1/ai/plan', '/v1/ai/apply', '/v1/ai/undo', '/v1/ai/suggest', '/v1/ai/tools', '/v1/batch', '/v1/undo']) expect(spec.paths[p], p).toBeDefined();
  });

  it('a plain batch (POST /v1/batch) is undone by the same mechanism', async () => {
    const w = await web(stub([]));
    try {
      const b = (await w.call('/v1/batch', { steps: [{ command: 'probe.item.create', input: { title: 'Bulk one' } }] })).body;
      const id = (b.results[0] as { id: string }).id;
      expect((await sys.admin.query(`select source, tx_id from core.audit_log where tx_id = $1`, [b.txId])).rows[0]).toMatchObject({ source: 'api' });
      expect((await w.call('/v1/undo', { txId: b.txId })).body.undone).toEqual([{ id, type: 'probe.item', title: 'Bulk one' }]);
      expect((await w.call('/v1/batch', { steps: [{ command: 'core.space.create', input: {} }] })).status).toBe(404); // account-scoped: own endpoint
    } finally {
      await w.close();
    }
  });
});
