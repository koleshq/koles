/**
 * The real modules of the build profile through MCP (ADR 0023): the catalogue is the manifests — nothing is listed by hand and
 * nothing is missing; for each role × set of scopes it is exactly what the bus would let through; every command and query of a
 * shipped module says its effect and who may ask; what a client keeps in its context stays small.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CORE_QUERIES, DEV, DEV_EMAIL, scopeOf, type ModuleManifest } from '../src/index.ts';
import { ENDPOINT_ONLY } from '../src/files.ts';
import { toolList } from '../src/mcp/server.ts';
import { boot, client, profileModules, type Jar } from './harness.ts';
import { agent, makeToken } from './mcp-kit.ts';

let sys: Awaited<ReturnType<typeof boot>>;
let web: ReturnType<typeof client>;
let modules: ModuleManifest[];
let maria: Jar;
let alex: Jar;
const ALL = ['read', 'write', 'delete', 'admin'];
const inProfile = (m: string) => modules.some((x) => x.name === m);

beforeAll(async () => {
  modules = await profileModules();
  sys = await boot('koles_test_mcp_coverage', modules, { events: false });
  web = client(sys.k);
  [alex, maria] = [await web.signIn(DEV_EMAIL.alex), await web.signIn(DEV_EMAIL.maria)];
});
afterAll(async () => {
  await web.close();
  await sys.close();
});

const callable = async (a: ReturnType<typeof agent>) => (await a.all()).filter((r) => r[1] !== 'entity').map((r) => r[0]!);

/** What the manifests promise a role with these scopes, written down independently of the catalogue. */
function promised(role: 'owner' | 'admin' | 'member', scopes: readonly string[]): string[] {
  const out: string[] = [];
  for (const m of modules) {
    const roles = m.permissions.roles as Record<string, string[] | undefined>;
    const actions = new Set<string>(role === 'admin' ? (roles.admin ?? roles.owner) : roles[role]);
    for (const [name, c] of Object.entries(m.commands)) {
      if (!c.system && actions.has(c.action!) && (!c.sources || c.sources.includes('api')) && scopes.includes(scopeOf(c.effect))) out.push(name);
    }
    for (const [name, q] of Object.entries(m.queries ?? {})) if (q.action && (q.action === '*' || actions.has(q.action))) out.push(name);
  }
  for (const [name, c] of sys.k.coreCommands()) {
    if (c.scope === 'space' && c.token !== false && !ENDPOINT_ONLY.has(name) && (c.roles === 'any' || c.roles.includes(role)) && scopes.includes(scopeOf(c.effect))) out.push(name);
  }
  for (const [name, q] of Object.entries(CORE_QUERIES)) if (q.roles.includes(role) && scopes.includes(q.scope)) out.push(name);
  out.push('core.file.download');
  if (scopes.length > 1) out.push('core.undo');
  if (scopes.includes('write')) out.push('core.file.upload');
  return out.toSorted();
}

describe('the catalogue is the manifests', () => {
  it('every command of a shipped module says its effect, every query who may ask', () => {
    for (const m of modules) {
      for (const [name, c] of Object.entries(m.commands)) if (!c.system) expect(c.effect, name).toBeTruthy();
      for (const [name, q] of Object.entries(m.queries ?? {})) expect(q.action, name).toBeTruthy();
    }
    for (const [name, c] of sys.k.coreCommands()) if (c.scope === 'space' && c.token !== false && !ENDPOINT_ONLY.has(name)) expect(c.effect, name).toBeTruthy();
  });

  it('roles × scopes: exactly what they promise, and each has a schema', async () => {
    try {
      for (const role of ['owner', 'admin', 'member'] as const) {
        const who = role === 'owner' ? alex : maria;
        if (role !== 'owner') await sys.admin.query(`update core.membership set role = $1 where tenant_id = $2 and account_id = $3`, [role, DEV.acme, DEV.maria]);
        for (const scopes of [['read'], ['read', 'write'], ['read', 'delete'], ['read', 'admin'], ALL]) {
          const t = await makeToken(web, who, 'acme', { scopes });
          const a = agent(web, t.token);
          const names = await callable(a);
          expect(names.toSorted(), `${role} ${scopes.join('+')}`).toEqual(promised(role, scopes));
          expect(new Set(names).size).toBe(names.length);
          if (scopes === ALL) {
            for (let i = 0; i < names.length; i += 5) {
              const page = names.slice(i, i + 5);
              const got = await a.discover({ names: page });
              for (const n of page) expect(got[n]?.input, n).toSatisfy((s: { type?: string; anyOf?: unknown[] } | undefined) => s?.type === 'object' || !!s?.anyOf?.length);
            }
          }
          await web.json(who, 'DELETE', `/v1/tokens/${t.id}`, undefined, 'acme');
        }
      }
    } finally {
      await sys.admin.query(`update core.membership set role = 'member' where tenant_id = $1 and account_id = $2`, [DEV.acme, DEV.maria]);
    }
  });

  it('a role lost between two calls is lost at once', async () => {
    const t = await makeToken(web, alex, 'acme', { scopes: ALL });
    const a = agent(web, t.token);
    expect((await a.all()).map((r) => r[0])).toContain('core.group.add');
    await sys.admin.query(`update core.membership set role = 'member' where tenant_id = $1 and account_id = $2`, [DEV.acme, DEV.alex]);
    try {
      expect((await callable(a)).toSorted()).toEqual(promised('member', ALL));
      expect((await a.execute('core.group.add', { group: 'x.y', accountId: DEV.maria })).error).toEqual({ code: 'not_found', message: 'no such capability' });
    } finally {
      await sys.admin.query(`update core.membership set role = 'owner' where tenant_id = $1 and account_id = $2`, [DEV.acme, DEV.alex]);
    }
  });
});

describe('real work', () => {
  it('a project with tasks in one batch, found by a filter, closed, undone', async (ctx) => {
    ctx.skip(!inProfile('tasks'));
    const a = agent(web, (await makeToken(web, maria, 'acme')).token);
    const { today } = (await a.context()).me;
    const made = await a.batch([
      ['tasks.project.create', { id: '$new:p', name: 'Launch', key: 'LNC' }],
      ['tasks.task.create', { id: '$new:a', projectId: '$new:p', title: 'Write the post', assigneeId: DEV.maria, dueOn: today }],
      ['tasks.task.create', { id: '$new:b', projectId: '$new:p', title: 'Record the demo' }],
    ]);
    expect(made).toMatchObject({ ok: true, new: { p: expect.any(String), a: expect.any(String) } });
    const mine = await a.query({ op: 'list', type: 'tasks.task', where: { assigneeId: '$me', dueOn: { lte: '$today' } } });
    expect(mine.rows.map((r: unknown[]) => r[0])).toEqual([made.new.a]);
    expect((await a.execute('core.undo', { tx: made.tx })).ok).toBe(true);
    expect((await a.query({ op: 'get', ids: [made.new.a, made.new.p] })).missing).toHaveLength(2);
    expect(a.raw.join()).not.toContain('"internal"');
  });

  it('a private channel is as absent as one that never was', async (ctx) => {
    ctx.skip(!inProfile('messenger'));
    const a = agent(web, (await makeToken(web, maria, 'acme')).token);
    const create = Object.keys(modules.find((m) => m.name === 'messenger')!.commands).find((n) => n === 'messenger.channel.create')!;
    const { result } = await sys.k.execute({ tenantId: DEV.acme, actorId: DEV.alex, source: 'api', command: create, input: { name: 'board-only', isPrivate: true } });
    const id = (result as { id: string }).id;
    const never = '00000000-0000-4000-8000-00000000dead';
    expect((await a.query({ op: 'get', ids: [id] })).missing).toEqual([id]);
    const say = async (x: string) => JSON.stringify(await a.execute('core.message.post', { subjectId: x, body: 'hi' }));
    expect(await say(id)).toBe(await say(never));
    expect(a.raw.join()).not.toContain('board-only');
  });
});

// about 4 characters of English and JSON to a token; measured on the longer side
const tokens = (x: unknown) => Math.ceil(JSON.stringify(x).length / 4);

describe('the budget', () => {
  it('every definition of every scope, the first call and a page of the catalogue', async () => {
    // `_meta` is for the client, not for the model's context
    const defs = toolList(['read', 'write', 'delete', 'admin']).map(({ _meta, ...d }) => d);
    const size = { definitions: tokens(defs) } as Record<string, number>;
    expect(defs.map((d) => d.name)).toEqual(['koles_context', 'koles_discover', 'koles_query', 'koles_digest', 'koles_task', 'koles_board', 'koles_thread', 'koles_execute', 'koles_batch', 'koles_delete', 'koles_admin']);
    const a = agent(web, (await makeToken(web, alex, 'acme', { scopes: ALL })).token);
    size.context = tokens(await a.context());
    size.page = tokens(await a.discover());
    console.log('[budget]', JSON.stringify(size));
    expect(size.definitions).toBeLessThanOrEqual(1600);
    expect(size.context).toBeLessThanOrEqual(1500);
    expect(size.page).toBeLessThanOrEqual(4000);
  });
});
