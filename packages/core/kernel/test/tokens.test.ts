/**
 * Personal API tokens (ADR 0023): made only with a fresh sign-in, shown once and stored as a hash, one person in one space;
 * dead when expired, revoked, when the person leaves (and not alive again when they come back), becomes a guest, or when the
 * space switches API access off. Owners and admins see and revoke everyone's; the journal of calls holds no content.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEV, DEV_EMAIL, isToken, newToken, TOKENS_PER_PERSON } from '../src/index.ts';
import { boot, client, type Jar } from './harness.ts';
import { agent, makeToken, post } from './mcp-kit.ts';
import probe from './probe/probe.ts';

let sys: Awaited<ReturnType<typeof boot>>;
let web: ReturnType<typeof client>;
let alex: Jar;
let maria: Jar;
let clock = 0;
const status = async (token: string) => (await post(web, token, 'tools/list')).status;
const sqlRole = (role: string) => sys.admin.query(`update core.membership set role = $1 where tenant_id = $2 and account_id = $3`, [role, DEV.acme, DEV.maria]);

const policy = (jar: Jar, p: unknown) => web.json(jar, 'PUT', '/v1/space/api-policy', p, 'acme');

beforeAll(async () => {
  sys = await boot('koles_test_tokens', [probe], { events: false });
  web = client(sys.k, { now: () => Date.now() + clock });
  alex = await web.signIn(DEV_EMAIL.alex);
  maria = await web.signIn(DEV_EMAIL.maria);
});
afterAll(async () => {
  await web.close();
  await sys.close();
});

describe('making one', () => {
  it('has a checksum: a mistyped token is refused before the database is asked', () => {
    const t = newToken();
    expect(t).toMatch(/^koles_pat_[A-Za-z0-9_-]{43}_[0-9a-z]{6}$/);
    expect(isToken(t)).toBe(true);
    expect(isToken(t.slice(0, 20) + (t[20] === 'a' ? 'b' : 'a') + t.slice(21))).toBe(false);
    expect(isToken('koles_pat_x')).toBe(false);
  });

  it('defaults to read and write for 30 days, is shown once and is nowhere in the database', async () => {
    const r = await web.json(maria, 'POST', '/v1/tokens', { name: 'Laptop' }, 'acme');
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ name: 'Laptop', scopes: ['read', 'write'], modules: null });
    const days = (Date.parse(r.body.expiresAt) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThan(30.1);
    expect(await status(r.body.token)).toBe(200);

    const secret = (r.body.token as string).slice('koles_pat_'.length, -7);
    const tables = (await sys.admin.query(`select format('%I.%I', schemaname, tablename) as t from pg_tables where schemaname in ('core', 'pgboss') or schemaname like 'mod_%'`)).rows as Array<{ t: string }>;
    for (const { t } of tables) expect((await sys.admin.query(`select count(*)::int as n from ${t} x where position($1 in x::text) > 0`, [secret])).rows[0].n, t).toBe(0);
    // nor the hash anywhere but in its own row
    const hash = (await sys.admin.query(`select token_hash from core.api_token where id = $1`, [r.body.id])).rows[0].token_hash as string;
    for (const t of ['core.audit_log', 'core.command_log']) expect((await sys.admin.query(`select count(*)::int as n from ${t} x where position($1 in x::text) > 0`, [hash])).rows[0].n, t).toBe(0);

    const list = (await web.json(maria, 'GET', '/v1/tokens', undefined, 'acme')).body.tokens as Array<Record<string, unknown>>;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: 'Laptop', hint: r.body.token.slice(-4) });
    expect(JSON.stringify(list)).not.toContain(hash);
    expect(web.mailbox.inbox(DEV_EMAIL.maria)[0]).toMatchObject({ subject: 'A new API token for your Koles account' });
    expect(web.mailbox.inbox(DEV_EMAIL.maria)[0]!.text).not.toContain(secret);
  });

  it('needs a sign-in within 24 hours, a sane term and known scopes', async () => {
    clock = 25 * 3_600_000;
    expect((await web.json(alex, 'POST', '/v1/tokens', { name: 'late' }, 'acme'))).toMatchObject({ status: 401, body: { error: { code: 'reauth_required', details: { email: DEV_EMAIL.alex } } } });
    clock = 0;
    for (const bad of [{ days: 91 }, { days: 0 }, { scopes: ['read', 'sensitive'] }, { name: '' }, { modules: ['nosuch'] }]) {
      expect((await web.json(alex, 'POST', '/v1/tokens', { name: 'x', ...bad }, 'acme')).status, JSON.stringify(bad)).toBe(400);
    }
    // `read` comes with any other scope
    expect((await web.json(alex, 'POST', '/v1/tokens', { name: 'd', scopes: ['delete'] }, 'acme')).body.scopes).toEqual(['read', 'delete']);
  });

  it('is only for its endpoint: not on the bus, not for a stranger', async () => {
    const input = { id: randomUUID(), name: 'x', hash: 'a'.repeat(64), hint: 'aaaa' };
    expect((await web.json(alex, 'POST', '/v1/commands/core.token.create', { input }, 'acme')).status).toBe(404);
    expect((await web.json(alex, 'POST', '/v1/batch', { steps: [{ command: 'core.token.create', input }] }, 'acme')).status).toBe(404);
    expect((await web.json(null, 'POST', '/v1/tokens', { name: 'x' }, 'acme')).status).toBe(401);
    expect((await web.json(alex, 'POST', '/v1/tokens', { name: 'x' }, 'globex')).status).toBe(403);
  });

  it('a person has at most 20', async () => {
    const mine = (await web.json(alex, 'GET', '/v1/tokens', undefined, 'acme')).body.tokens.length as number;
    for (let i = mine; i < TOKENS_PER_PERSON; i++) await makeToken(web, alex, 'acme');
    expect((await web.json(alex, 'POST', '/v1/tokens', { name: 'one more' }, 'acme')).status).toBe(409);
    await sys.admin.query(`delete from core.api_token where account_id = $1`, [DEV.alex]);
  });
});

describe('the end of one', () => {
  it('expired, revoked by its person, revoked by an owner: 401 alike', async () => {
    const [a, b, c] = [await makeToken(web, maria, 'acme'), await makeToken(web, maria, 'acme'), await makeToken(web, maria, 'acme')];
    for (const t of [a, b, c]) expect(await status(t.token)).toBe(200);
    await sys.admin.query(`update core.api_token set created_at = now() - interval '31 days', expires_at = now() - interval '1 second' where id = $1`, [a.id]);
    expect((await web.json(maria, 'DELETE', `/v1/tokens/${b.id}`, undefined, 'acme')).status).toBe(200);
    expect((await web.json(alex, 'DELETE', `/v1/tokens/${c.id}`, undefined, 'acme')).status).toBe(200);
    const answers = await Promise.all([a.token, b.token, c.token, newToken(), 'junk'].map(async (t) => (await post(web, t, 'tools/list')).text()));
    expect(new Set(answers).size).toBe(1);
    const r = await post(web, a.token, 'tools/list');
    expect([r.status, r.headers.get('www-authenticate')]).toEqual([401, expect.stringMatching(/^Bearer error="invalid_token", resource_metadata=/)]);
    // twice, or by somebody else's id: nothing to revoke
    expect((await web.json(maria, 'DELETE', `/v1/tokens/${b.id}`, undefined, 'acme')).status).toBe(404);
  });

  it('a member does not revoke or list another person’s', async () => {
    const t = await makeToken(web, alex, 'acme');
    expect((await web.json(maria, 'DELETE', `/v1/tokens/${t.id}`, undefined, 'acme')).status).toBe(404);
    expect((await web.json(maria, 'GET', '/v1/space/tokens', undefined, 'acme')).status).toBe(403);
    expect((await web.json(alex, 'GET', '/v1/space/tokens', undefined, 'acme')).body.tokens.map((x: { accountId: string }) => x.accountId)).toContain(DEV.maria);
  });

  it('a guest makes none, and one who becomes a guest loses theirs at once', async () => {
    const t = await makeToken(web, maria, 'acme');
    await sqlRole('guest');
    expect(await status(t.token)).toBe(401);
    expect((await web.json(maria, 'POST', '/v1/tokens', { name: 'x' }, 'acme')).status).toBe(403);
    await sqlRole('member');
    expect(await status(t.token)).toBe(200);
  });

  it('leaving the space ends it; coming back does not bring it back', async () => {
    const t = await makeToken(web, maria, 'acme');
    await sys.k.execute({ tenantId: DEV.acme, actorId: DEV.alex, source: 'ui', command: 'core.member.remove', input: { accountId: DEV.maria } });
    expect(await status(t.token)).toBe(401);
    await sys.admin.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, 'member')`, [DEV.acme, DEV.maria]);
    expect(await status(t.token)).toBe(401);
  });
});

describe('what the space allows', () => {
  it('only owners and admins decide', async () => {
    expect((await policy(maria, { enabled: false })).status).toBe(403);
    expect((await web.json(alex, 'GET', '/v1/space/api-policy', undefined, 'acme')).body).toEqual({ enabled: true, maxDays: 90, maxScopes: ['read', 'write', 'delete', 'admin'] });
  });

  it('off, a shorter term and fewer scopes act on the tokens that exist', async () => {
    const t = await makeToken(web, maria, 'acme', { scopes: ['read', 'write', 'delete'] });
    await policy(alex, { enabled: false });
    expect(await status(t.token)).toBe(401);
    expect((await web.json(maria, 'POST', '/v1/tokens', { name: 'x' }, 'acme')).status).toBe(403);
    await policy(alex, { enabled: true, maxScopes: ['read'] });
    expect((await agent(web, t.token).context()).token.can).toEqual(['read']);
    expect((await web.json(maria, 'POST', '/v1/tokens', { name: 'x' }, 'acme')).status).toBe(403);
    await policy(alex, { maxScopes: ['read', 'write', 'delete', 'admin'], maxDays: 5 });
    await sys.admin.query(`update core.api_token set created_at = now() - interval '6 days' where id = $1`, [t.id]);
    expect(await status(t.token)).toBe(401);
    await policy(alex, { maxDays: 90 });
    expect(await status(t.token)).toBe(200);
  });

  it('the journal says what was called and why it was refused, never the content; 30 days', async () => {
    const t = await makeToken(web, maria, 'acme');
    const a = agent(web, t.token);
    await a.execute('probe.item.create', { title: 'QUAGGA in the journal' });
    await a.execute('core.invite.create', { email: 'quagga@example.com', role: 'member' });
    expect((await web.json(maria, 'GET', '/v1/space/api-calls', undefined, 'acme')).status).toBe(403);
    const { calls } = (await web.json(alex, 'GET', '/v1/space/api-calls?limit=2', undefined, 'acme')).body;
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ tool: 'koles_execute', names: ['core.invite.create'], outcome: 'not_available', tokenName: 'test', accountName: 'Maria', txId: null });
    expect(calls[1]).toMatchObject({ names: ['probe.item.create'], outcome: 'ok', txId: expect.any(String) });
    expect(JSON.stringify(calls).toLowerCase()).not.toContain('quagga');
    await sys.admin.query(`update core.api_call set at = now() - interval '31 days' where id = $1`, [calls[1].id]);
    expect((await sys.k.runCoreJob('api.purge')).ran[0]!.result).toEqual({ purged: 1, oauth: 0 });
  });

  it('commands are audited with the token', async () => {
    const t = await makeToken(web, maria, 'acme');
    await agent(web, t.token).execute('probe.item.create', { title: 'audited' });
    const row = (await sys.admin.query(`select source, actor_id, meta from core.audit_log where command = 'probe.item.create' order by id desc limit 1`)).rows[0];
    expect(row).toMatchObject({ source: 'api', actor_id: DEV.maria, meta: { via: 'mcp', tokenId: t.id, tool: 'koles_execute' } });
  });
});
