/**
 * Nothing about what is not yours (ADR 0023). The module `vault` carries ZEBRA in every name, text and value: with the module
 * off, no right in it, or the token kept to another module, no byte of any answer of the five tools has it; a name that is
 * hidden and a name that never existed are refused alike; its objects are not found any way. Another space is as absent.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEV, DEV_EMAIL } from '../src/index.ts';
import { boot, client, type Jar } from './harness.ts';
import { agent, makeToken } from './mcp-kit.ts';
import probe from './probe/probe.ts';
import vault from './probe/vault.ts';

let sys: Awaited<ReturnType<typeof boot>>;
let web: ReturnType<typeof client>;
let alex: Jar;
let maria: Jar;
let bob: Jar;
const ALL = { scopes: ['read', 'write', 'delete', 'admin'] };
const BOX = randomUUID();
let file = '';
let message = '';
let discussion = '';
let relation = '';
const run = (command: string, input: unknown, actorId: string = DEV.alex, tenantId: string = DEV.acme) => sys.k.execute({ tenantId, actorId, source: 'api', command, input }).then((r) => r.result as any);
const setVault = (on: boolean) => sys.k.setEnabled(DEV.acme, DEV.alex, 'vault', on);

/** Everything an agent could try to learn of the vault, and every byte it got. */
async function snoop(token: string): Promise<string> {
  const a = agent(web, token);
  await a.context();
  await a.all();
  await a.all({ q: 'zebra' });
  await a.all({ module: 'vault' });
  const types = (await a.context()).modules.flatMap((m: { types: string[] }) => m.types) as string[];
  for (const t of types) {
    await a.discover({ names: [t] });
    await a.query({ op: 'list', type: t, limit: 100 });
  }
  await a.query({ op: 'search', q: 'zebra' });
  await a.query({ op: 'get', ids: [BOX, file, message, discussion] });
  await a.query({ op: 'list', within: BOX });
  await a.query({ op: 'run', name: 'core.members' });
  await a.query({ op: 'run', name: 'core.inbox.signals' });
  await a.query({ op: 'run', name: 'core.file.download', input: { id: file } });
  await a.query({ op: 'run', name: 'core.message.revisions', input: { id: message } });
  await a.execute('core.message.post', { discussionId: discussion, body: 'hello' });
  await a.execute('core.message.post', { subjectId: BOX, body: 'hello' });
  await a.execute('core.file.delete', { id: file });
  await a.execute('core.relation.unlink', { id: relation });
  await a.execute('core.file.upload', { parent: BOX, name: 'x.txt', size: 1, mime: 'text/plain' });
  await a.batch([['core.relation.link', { type: 'core.related', fromId: BOX, toId: DEV.alex }]]);
  // what the caller itself says is echoed as the key of `null`: those answers are looked at apart, below
  return a.raw.join('\n');
}

beforeAll(async () => {
  const { FsBlobStore } = await import('../src/index.ts');
  const { mkdtempSync } = await import('node:fs');
  const blobs = new FsBlobStore(mkdtempSync('/tmp/koles-mcp-iso-'));
  sys = await boot('koles_test_mcp_isolation', [probe, vault], { events: false, blobs });
  web = client(sys.k);
  [alex, maria, bob] = [await web.signIn(DEV_EMAIL.alex), await web.signIn(DEV_EMAIL.maria), await web.signIn(DEV_EMAIL.bob)];
  await run('vault.zebrabox.create', { id: BOX, zebraTitle: 'ZEBRA one' });
  const item = await run('probe.item.create', { title: 'plain item' });
  relation = (await run('core.relation.link', { type: 'vault.zebralink', fromId: item.id, toId: BOX })).id;
  message = (await run('core.message.post', { subjectId: BOX, body: 'ZEBRA message' })).id;
  discussion = (await sys.admin.query(`select discussion_id from core.message where id = $1`, [message])).rows[0].discussion_id;
  await run('core.message.edit', { id: message, body: 'ZEBRA message, edited' });
  await run('core.group.add', { group: 'vault.keepers', accountId: DEV.maria });
  const up = await web.http.app.request(`/v1/files?parent=${BOX}&name=ZEBRA.txt`, { method: 'POST', headers: { origin: sys.k.publicUrl, cookie: alex.header, 'x-koles-space': 'acme', 'content-type': 'text/plain' }, body: 'ZEBRA bytes' });
  file = ((await up.json()) as { id: string }).id;
});
beforeEach(() => setVault(true));
afterAll(async () => {
  await web.close();
  await sys.close();
});

describe('a module that is not yours', () => {
  it('is there for who may use it — else the rest of this file proves nothing', async () => {
    const t = await makeToken(web, alex, 'acme', ALL);
    const seen = await snoop(t.token);
    for (const x of ['vault.zebrabox.create', 'vault.zebrabox', 'ZEBRA one', 'ZEBRA message', 'ZEBRA bytes', 'vault.zebralink', 'vault.keepers']) expect(seen, x).toContain(x);
    // and even then: nothing without `action`, nothing an undo alone may run
    for (const x of ['vault.zebralegacy', 'vault.zebrabox.undone', 'vault.zebraopen', 'vault.zebrakey']) expect(seen, x).not.toContain(x);
  });

  const hidden: Array<[string, () => Promise<string>]> = [
    ['switched off in the space', async () => (await makeToken(web, alex, 'acme', ALL).then(async (t) => (await setVault(false), t))).token],
    ['outside the token’s modules', async () => (await makeToken(web, alex, 'acme', { ...ALL, modules: ['probe'] })).token],
  ];
  it.each(hidden)('%s: not one byte', async (_n, token) => {
    const seen = await snoop(await token());
    expect(seen.replaceAll(/zebra(?=\\*")/g, '')).not.toMatch(/zebra|vault/i);
  });

  it('no action for the role: not one byte, a public object included', async () => {
    const m = sys.k.manifestJson('vault')!;
    const before = { roles: m.permissions.roles, groups: m.permissions.groups };
    m.permissions.roles = { owner: ['write'], member: [], guest: [] };
    m.permissions.groups = {};
    try {
      const t = await makeToken(web, maria, 'acme');
      expect(await snoop(t.token)).not.toMatch(/zebra|vault/i);
      const doc = await (await web.call(maria, 'GET', '/v1/openapi.json', undefined, 'acme')).text();
      expect(doc).not.toMatch(/zebra|vault/i);
    } finally {
      Object.assign(m.permissions, before);
    }
  });

  it('a hidden name and a name that never was: the same bytes, whatever the input', async () => {
    const t = await makeToken(web, alex, 'acme', ALL);
    await setVault(false);
    const ask = async (name: string) => {
      const a = agent(web, t.token);
      for (const input of [{}, { zebraTitle: 1 }, { zebraTitle: 'a good one' }]) {
        await a.execute(name, input);
        await a.execute(name, input, { preview: true });
        await a.query({ op: 'run', name, input });
        await a.batch([['probe.item.create', { title: 'x' }], [name, input]]);
      }
      await a.query({ op: 'list', type: name });
      await a.query({ op: 'search', q: 'x', types: [name] });
      await a.discover({ names: [name] });
      await a.execute('core.relation.link', { type: name, fromId: BOX, toId: DEV.alex });
      return a.raw.join('\n').replaceAll(name, 'NAME');
    };
    const never = await ask('nosuch.thing.create');
    for (const name of ['vault.zebrabox.create', 'vault.zebras', 'vault.zebrabox', 'vault.zebralink']) expect(await ask(name), name).toBe(never);
    expect(never).toContain('no such capability');
    expect((await run('probe.item.create', { title: 'count' })) && (await sys.admin.query(`select count(*)::int as n from mod_probe.item where title = 'x'`)).rows[0].n).toBe(0); // no batch ran its first step
  });

  it('switched off between looking and doing: refused, nothing written', async () => {
    const t = await makeToken(web, alex, 'acme');
    const a = agent(web, t.token);
    expect((await a.discover({ names: ['vault.zebrabox.create'] }))['vault.zebrabox.create']).toBeTruthy();
    await setVault(false);
    expect(await a.execute('vault.zebrabox.create', { zebraTitle: 'too late' })).toEqual({ error: { code: 'not_found', message: 'no such capability' } });
    expect((await sys.admin.query(`select count(*)::int as n from mod_vault.box where title = 'too late'`)).rows[0].n).toBe(0);
  });

  it('the bus itself refuses a grant that does not reach it, whatever the catalogue said', async () => {
    const grant = { tokenId: randomUUID(), scopes: ['read', 'write'] as const, modules: ['probe'] };
    const who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'api' as const, grant };
    await expect(sys.k.execute({ ...who, command: 'vault.zebrabox.create', input: { zebraTitle: 'nope' } })).rejects.toMatchObject({ code: 'module_disabled' });
    await expect(sys.k.query({ ...who, command: 'vault.zebras', input: {} })).rejects.toMatchObject({ code: 'module_disabled' });
    await expect(sys.k.execute({ ...who, command: 'core.message.post', input: { discussionId: discussion, body: 'x' } })).rejects.toMatchObject({ code: 'not_found' });
    await expect(sys.k.executeBatch({ ...who, steps: [{ command: 'core.message.post', input: { subjectId: BOX, body: 'x' } }] })).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('outside MCP', () => {
  it('openapi.json needs a sign-in and shows what the caller may use; health says ok and nothing more', async () => {
    expect((await web.call(null, 'GET', '/v1/openapi.json', undefined, 'acme')).status).toBe(401);
    expect((await web.call(alex, 'GET', '/v1/openapi.json')).status).toBe(400);
    const doc = async (jar: Jar) => (await web.call(jar, 'GET', '/v1/openapi.json', undefined, 'acme')).text();
    expect(await doc(alex)).toContain('/v1/commands/vault.zebrabox.create');
    expect(await doc(maria)).not.toContain('core.invite.create');
    await setVault(false);
    expect(await doc(alex)).not.toMatch(/zebra|vault/i);
    expect(await (await web.call(null, 'GET', '/v1/health')).json()).toEqual({ ok: true });
  });

  it('/v1/me names the installed modules to those who switch them on', async () => {
    await setVault(false);
    expect(JSON.stringify((await web.json(maria, 'GET', '/v1/me', undefined, 'acme')).body)).not.toMatch(/zebra|vault/i);
    expect((await web.json(alex, 'GET', '/v1/me', undefined, 'acme')).body.installed.map((m: { name: string }) => m.name)).toContain('vault');
  });

  it('a wrong input describes a command only to who may run it; a query asks for its action', async () => {
    await expect(run('vault.zebrabox.open', { zebra: 1 }, DEV.alex)).rejects.toMatchObject({ code: 'forbidden', details: undefined });
    await expect(sys.k.execute({ tenantId: DEV.acme, actorId: DEV.bob, source: 'api', command: 'vault.zebrabox.create', input: {} })).rejects.toMatchObject({ code: 'forbidden', details: undefined });
    await expect(sys.k.query({ tenantId: DEV.acme, actorId: DEV.alex, command: 'vault.zebraopen', input: {} })).rejects.toMatchObject({ code: 'forbidden', details: undefined });
    await expect(sys.k.query({ tenantId: DEV.acme, actorId: DEV.maria, command: 'vault.zebraopen', input: {} })).rejects.toMatchObject({ code: 'bad_input' });
    await setVault(false);
    await expect(run('vault.zebrabox.create', {})).rejects.toMatchObject({ code: 'module_disabled', details: undefined });
  });
});

describe('another space', () => {
  it('its objects are not found, and a token never leaves its own', async () => {
    const theirs = (await run('probe.item.create', { title: 'globex item' }, DEV.bob, DEV.globex)).id as string;
    const a = agent(web, (await makeToken(web, alex, 'acme', ALL)).token);
    const none = { error: { code: 'not_found', message: 'object not found' } };
    expect(await a.query({ op: 'get', ids: [theirs] })).toMatchObject({ rows: [], missing: [theirs] });
    expect((await a.query({ op: 'search', q: 'globex' })).rows).toEqual([]);
    expect(await a.execute('probe.item.update', { id: theirs, title: 'mine' })).toEqual(none);
    expect(await a.execute('probe.item.update', { id: randomUUID(), title: 'mine' })).toEqual(none);
    // the headers of the web client name neither space nor person
    const r = await web.http.app.request('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${(await makeToken(web, bob, 'globex')).token}`, 'x-koles-space': 'acme', 'x-koles-account': DEV.alex, cookie: alex.header }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'koles_context', arguments: {} } }) });
    const text = await r.text();
    expect(text).toContain('globex');
    expect(text).not.toContain('acme');
  });

  it('a transaction of another space or token is neither repeated nor undone', async () => {
    const tx = randomUUID();
    const mine = agent(web, (await makeToken(web, alex, 'acme')).token);
    const other = agent(web, (await makeToken(web, alex, 'acme')).token);
    const bobs = agent(web, (await makeToken(web, bob, 'globex')).token);
    expect(await mine.execute('probe.item.create', { title: 'once' }, { tx })).toMatchObject({ ok: true, tx });
    for (const a of [other, bobs]) {
      expect((await a.execute('probe.item.create', { title: 'once' }, { tx })).error.code).toBe('conflict');
      expect(await a.execute('core.undo', { tx })).toEqual({ error: { code: 'not_found', message: 'object not found' } });
    }
  });
});
