/**
 * Documents people write together (ADR 0030), over a real server, its WebSocket and a real Postgres: everyone ends with the same
 * text, whatever the order, the process or the connection; it outlives them all; nobody reads or writes what is not theirs.
 */
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { bootstrap, changes, COLLAB_LIMITS, compactCollab, createHttp, DEV, DEV_EMAIL, entityById, KolesError, openCollab, pushCollab, RealtimeHub, search, type Source } from '@koles/core';
import { LiveChannel, type LiveMessage } from '@koles/client';
import { CollabSession, collabOf } from '@koles/client/collab';
import docs from '../src/server.ts';
import { BODY } from '../src/format/extensions.ts';
import { toMarkdown } from '../src/format/text.ts';
import { DOC } from '../src/shared.ts';
import { boot, client, until } from '../../../core/kernel/test/harness.ts';

type Who = { tenantId: string; actorId: string; source: Source };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'ui' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'ui' };
const B: Who = { tenantId: DEV.globex, actorId: DEV.bob, source: 'ui' };

let sys: Awaited<ReturnType<typeof boot>>;
let web: ReturnType<typeof client>;
const cookies: Record<string, string> = {};
/** Two processes over one database. */
const servers: Array<{ hub: RealtimeHub; server: Server; port: number }> = [];
const open: Array<{ stop(): void }> = [];

async function serve(settle = { idle: 50, most: 200 }) {
  const hub = new RealtimeHub(sys.k, sys.cfg.appUrl, { spread: 0, settle });
  await hub.start();
  const server = createHttp(sys.k, hub, { dev: true, auth: web.http.auth(), ai: null }).listen(0, '127.0.0.1') as Server;
  await until(async () => !!server.address());
  const s = { hub, server, port: (server.address() as AddressInfo).port };
  servers.push(s);
  return s;
}
async function stop(s: (typeof servers)[number]) {
  servers.splice(servers.indexOf(s), 1);
  s.server.closeAllConnections();
  s.server.close();
  await s.hub.stop();
}

beforeAll(async () => {
  sys = await boot('koles_test_docs_collab', [docs]);
  web = client(sys.k);
  for (const who of ['alex', 'maria', 'bob'] as const) cookies[who] = (await web.signIn(DEV_EMAIL[who])).header;
  await serve();
  await serve();
}, 60_000);
afterEach(() => {
  for (const o of open.splice(0)) o.stop();
});
afterAll(async () => {
  for (const s of [...servers]) await stop(s);
  await web?.close();
  await sys?.close();
});

/** A person's browser: a socket like `connect()` of the client core makes, and the texts open in it. */
function device(who: 'alex' | 'maria' | 'bob', server = servers[0]!) {
  const live = new LiveChannel();
  let ws: WebSocket | null = null;
  const said: LiveMessage[] = [];
  const go = () =>
    new Promise<void>((resolve) => {
      const sock = new WebSocket(`ws://127.0.0.1:${server.port}/v1/ws?space=${who === 'bob' ? 'globex' : 'acme'}`, { headers: { origin: sys.k.publicUrl, cookie: cookies[who] } } as unknown as string[]);
      ws = sock;
      sock.addEventListener('open', () => {
        live.attach((m) => sock.readyState === WebSocket.OPEN && sock.send(JSON.stringify(m)));
        resolve();
      });
      sock.addEventListener('message', (e) => {
        const m = JSON.parse(String(e.data)) as LiveMessage;
        said.push(m);
        if (m.type.startsWith('doc.')) live.deliver(m);
      });
      sock.addEventListener('close', () => sock === ws && live.detach());
    });
  const sessions: CollabSession[] = [];
  const d = {
    live,
    said,
    go,
    drop() {
      const was = ws;
      ws = null;
      live.detach();
      was?.close();
    },
    raw: (m: object) => ws!.send(JSON.stringify(m)),
    async session(id: string) {
      if (!live.up) await go();
      const s = new CollabSession(live, id, (a) => ({ [DEV.alex]: 'Alex', [DEV.maria]: 'Maria' })[a] ?? 'Someone');
      sessions.push(s);
      await until(async () => s.getState().status !== 'connecting');
      return s;
    },
    stop() {
      for (const s of sessions) s.destroy();
      d.drop();
    },
  };
  open.push(d);
  return d;
}

// oxlint-disable-next-line typescript/no-explicit-any -- command results are loosely typed on purpose here
const run = async (who: Who, command: string, input: unknown, expectedVersion?: number): Promise<any> => (await sys.k.execute({ ...who, command, input, expectedVersion })).result;
const create = async (who: Who, text = '', more: object = {}) => (await run(who, 'docs.doc.create', { title: 'Plan', text, ...more })).id as string;
const fails = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof KolesError) return e.code;
    throw e;
  }
  throw new Error('unexpectedly succeeded');
};
const entity = async (who: Who, id: string) => (await entityById(sys.k, who.tenantId, who.actorId, id))!;
const settledText = async (id: string) => (await entity(A, id)).data.text as string;
const row = async (id: string) =>
  (await sys.admin.query(`select d.seq::int, d.settled_seq::int as settled, d.snapshot_seq::int as snapshot, length(d.snapshot) as size, (select count(*)::int from core.collab_update u where u.entity_id = d.entity_id) as rows from core.collab_doc d where entity_id = $1`, [id])).rows[0] as
    { seq: number; settled: number; snapshot: number; size: number | null; rows: number };

const textOf = (s: CollabSession) => toMarkdown(Y.encodeStateAsUpdate(s.doc));
function leaf(s: CollabSession, block: number) {
  let at = s.doc.getXmlFragment(BODY).get(block) as Y.XmlElement | Y.XmlText;
  while (at instanceof Y.XmlElement) {
    if (!at.length) at.insert(0, [new Y.XmlText()]);
    at = at.get(at.length - 1) as Y.XmlElement | Y.XmlText;
  }
  return at;
}
const type = (s: CollabSession, text: string, block = 0) => s.doc.transact(() => leaf(s, block).insert(leaf(s, block).length, text));
const says = (s: CollabSession, text: string) => until(async () => textOf(s) === text).catch(() => expect(textOf(s)).toBe(text));
const same = (...all: CollabSession[]) =>
  until(async () => all.every((s) => !s.getState().unsent) && new Set(all.map(textOf)).size === 1 && textOf(all[0]!));

describe('two people write one document', () => {
  it('at the same moment, letter by letter, each through another process: the same text, and none of it lost', async () => {
    const id = await create(A, 'Start:\n\nEnd:');
    const a = await device('alex', servers[0]).session(id);
    const m = await device('maria', servers[1]).session(id);
    expect(a.getState()).toMatchObject({ status: 'live', write: true, unsent: false });
    for (let i = 0; i < 40; i++) {
      type(a, String.fromCharCode(97 + (i % 26)), 0);
      type(m, String(i % 10), i % 2);
      if (i % 7 === 0) await new Promise((r) => setTimeout(r, 30));
    }
    const text = await same(a, m);
    const [first, second] = String(text).split('\n\n');
    expect(first!.replace(/\d/g, '')).toBe(`Start:${'abcdefghijklmnopqrstuvwxyz'.repeat(2).slice(0, 40)}`);
    expect((first! + second!).replace(/\D/g, '')).toHaveLength(40);
    await until(async () => (await settledText(id)) === text);
  });

  it('it is there after everybody left and the server was started again', async () => {
    const id = await create(A);
    const s = await serve({ idle: 60_000, most: 60_000 }); // it stops before the text settles by itself
    const d = device('alex', s);
    const a = await d.session(id);
    type(a, 'kept');
    await until(async () => !a.getState().unsent);
    expect(await settledText(id)).toBe('');
    d.stop();
    await stop(s);
    expect(await settledText(id), 'a server that stops settles what is left').toBe('kept');
    const next = await serve();
    expect(textOf(await device('maria', next).session(id))).toBe('kept');
    await stop(next);
  });

  it('without a connection: what both typed is there when it is back', async () => {
    const id = await create(A, 'Notes:');
    const da = device('alex');
    const a = await da.session(id);
    const m = await device('maria').session(id);
    da.drop();
    type(a, ' from the train');
    expect(a.getState()).toMatchObject({ status: 'offline', unsent: true });
    type(m, ' from the office');
    await until(async () => !m.getState().unsent);
    expect(textOf(a)).not.toContain('office');
    await da.go();
    const text = await same(a, m);
    expect(text).toContain('from the train');
    expect(text).toContain('from the office');
  });

  it('a connection lost between an edit and its answer: the edit is there once', async () => {
    const id = await create(A);
    const d = device('alex');
    const a = await d.session(id);
    for (let i = 0; i < 5; i++) {
      type(a, `${i}`);
      a.flush(true);
      d.drop();
      await d.go();
    }
    await until(async () => !a.getState().unsent);
    expect(textOf(a)).toBe('01234');
    expect(textOf(await device('maria').session(id))).toBe('01234');
  });

  it('a screen that was left keeps its text until it is stored', async () => {
    const id = await create(A);
    const d = device('alex');
    await d.go();
    const h = collabOf(d.live, id);
    await until(async () => h.session.getState().status === 'live');
    d.drop();
    type(h.session, 'typed and left');
    h.release();
    await new Promise((r) => setTimeout(r, 2_500)); // longer than a screen lingers
    await d.go();
    await until(async () => (await settledText(id)) === 'typed and left');
    await until(async () => (servers[0]!.hub.collab.seats === 0 ? true : null));
  });

  it('carets: under the name the server knows, not the one that was sent; gone when the person leaves', async () => {
    const id = await create(A);
    const a = await device('alex').session(id);
    const dm = device('maria', servers[1]);
    const m = await dm.session(id);
    m.awareness.setLocalState({ user: { name: 'Alex, the boss' }, cursor: { anchor: 1 } });
    const seen = await until(async () => a.awareness.getStates().get(m.doc.clientID));
    expect(seen).toMatchObject({ user: { id: DEV.maria, name: 'Maria' }, cursor: { anchor: 1 } });
    a.awareness.setLocalState({ cursor: null });
    await until(async () => m.awareness.getStates().get(a.doc.clientID));
    const late = await device('maria').session(id); // whoever comes later learns where the others are
    await until(async () => late.awareness.getStates().get(a.doc.clientID) && late.awareness.getStates().get(m.doc.clientID));
    dm.drop();
    await until(async () => !a.awareness.getStates().has(m.doc.clientID));
  });
});

describe('what the rest of the product sees', () => {
  it('the text is found and read by id, and is not sent to every browser', async () => {
    const id = await create(A, 'The word is zanzibar.');
    const from = (await bootstrap(sys.k, DEV.acme, DEV.maria)).cursor;
    const a = await device('alex').session(id);
    type(a, ' And quokka.');
    await until(async () => (await settledText(id)).includes('quokka'));
    expect((await search(sys.k, DEV.acme, DEV.maria, { q: 'quokka' })).map((h) => h.id)).toContain(id);
    expect((await entity(M, id)).data).toMatchObject({ private: false, editedBy: DEV.alex });
    const boot = (await bootstrap(sys.k, DEV.acme, DEV.maria)).entities.find((e) => e.id === id)!;
    expect(boot.data).toHaveProperty('editedAt');
    expect(JSON.stringify(boot)).not.toContain('zanzibar');
    expect(JSON.stringify(await changes(sys.k, DEV.acme, DEV.maria, from))).not.toContain('zanzibar');
    const kept = (await sys.admin.query(`select data from core.sync_log where entity_id = $1`, [id])).rows;
    expect(kept.length).toBeGreaterThan(1);
    expect(JSON.stringify(kept)).not.toContain('zanzibar');
  });

  it('a text whose process died is settled by the job', async () => {
    const id = await create(A);
    const doc = new Y.Doc();
    const at = await openCollab(sys.k, A, id);
    Y.applyUpdate(doc, at.update);
    (doc.getXmlFragment(BODY).get(0) as Y.XmlElement).insert(0, [new Y.XmlText('orphan')]);
    await pushCollab(sys.k, M, id, Y.encodeStateAsUpdate(doc, at.stateVector));
    await sys.k.runCoreJob('collab.settle');
    expect(await settledText(id), 'left alone while its own process may be at it').toBe('');
    await sys.k.runCoreJob('collab.settle', { now: new Date(Date.now() + 60_000) });
    expect(await settledText(id)).toBe('orphan');
    expect((await entity(A, id)).data.editedBy).toBe(DEV.maria);
  });

  it('edits are merged when there are many of them; whoever was away since before gets it all', async () => {
    const id = await create(A, 'Log:');
    const d = device('alex');
    const a = await d.session(id);
    const away = device('maria');
    const m = await away.session(id);
    away.drop();
    type(m, ' offline');
    for (let i = 0; i < 130; i++) {
      type(a, 'x');
      a.flush(true);
    }
    const t = leaf(a, 0);
    a.doc.transact(() => t.delete(t.length - 120, 120)); // deleted text does not stay in the snapshot
    await until(async () => !a.getState().unsent);
    const first = await until(async () => {
      const now = await row(id);
      return now.snapshot > 0 && now.settled === now.seq && now;
    });
    expect(first.seq).toBeGreaterThan(100);
    expect(first.rows, 'the server merged them by itself').toBeLessThan(100);
    await compactCollab(sys.k, DEV.acme, id, { rows: 1, bytes: 1 });
    const r = await row(id);
    expect(r).toMatchObject({ rows: 0, snapshot: r.seq });
    expect(r.size).toBeLessThan(400);
    expect(textOf(await device('maria').session(id))).toBe(`Log:${'x'.repeat(10)}`);
    await away.go();
    const text = await same(a, m);
    expect(text).toContain(' offline');
    expect(String(text).replace(' offline', '')).toBe(`Log:${'x'.repeat(10)}`);
  });

  it('what has not settled is not merged', async () => {
    const id = await create(A, 'one');
    const at = await openCollab(sys.k, A, id);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, at.update);
    ((doc.getXmlFragment(BODY).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(3, ' two');
    await pushCollab(sys.k, A, id, Y.encodeStateAsUpdate(doc, at.stateVector));
    expect(await compactCollab(sys.k, DEV.acme, id, { rows: 1, bytes: 1 })).toBe(true);
    expect(await row(id)).toMatchObject({ snapshot: 1, seq: 2, rows: 1 });
    expect(toMarkdown((await openCollab(sys.k, A, id)).update)).toBe('one two');
  });
});

describe('the API and the people who type', () => {
  const session = async (text: string) => {
    const id = await create(A, text);
    return { id, a: await device('alex').session(id), m: await device('maria', servers[1]).session(id) };
  };

  it('docs.doc.edit changes the text as it is now, under the hands of those who write it', async () => {
    const { id, a, m } = await session('- [ ] venue\n- [ ] food\n\nNotes');
    type(a, ' typed', 1);
    await same(a, m);
    await run(M, 'docs.doc.edit', { id, edits: [{ find: '- [ ] venue', replace: '- [x] venue' }, { find: 'Notes typed', replace: 'Notes: typed' }], append: '## Later' });
    type(a, '!', 1);
    for (const s of [a, m]) await says(s, '- [x] venue\n- [ ] food\n\nNotes: typed!\n\n## Later');
    expect(await fails(run(M, 'docs.doc.edit', { id, edits: [{ find: 'nothing like it', replace: 'x' }] }))).toBe('bad_input');
    expect(await fails(run(M, 'docs.doc.edit', { id }))).toBe('bad_input');
  });

  it('docs.doc.write replaces what its author read, and keeps what was typed since', async () => {
    const id = await create(A, 'First.\n\nSecond.');
    const s = await serve({ idle: 60_000, most: 60_000 });
    const a = await device('alex', s).session(id);
    const { version } = await entity(M, id);
    type(a, ' Typing…', 1);
    await until(async () => !a.getState().unsent);
    expect(await fails(run(M, 'docs.doc.write', { id, text: 'x' })), 'not without a version').toBe('bad_input');
    await run(M, 'docs.doc.write', { id, text: 'First, rewritten.\n\nSecond.' }, version);
    await says(a, 'First, rewritten.\n\nSecond. Typing…');
    expect(await settledText(id), 'the answer is in the object at once').toBe('First, rewritten.\n\nSecond. Typing…');
    expect(await fails(run(M, 'docs.doc.write', { id, text: 'made from the old one' }, version))).toBe('version_conflict');
    await run(A, 'docs.doc.update', { id, title: 'Renamed' });
    await run(M, 'docs.doc.write', { id, text: 'After a rename.' }, version + 1); // a new title is not in the way of the text
    await says(a, 'After a rename.');
    await stop(s);
  });

  it('an undo takes back the API’s edit and not the person’s', async () => {
    const { id, a, m } = await session('One.\n\nTwo.');
    const txId = randomUUID();
    await sys.k.executeBatch({ ...A, txId, steps: [{ command: 'docs.doc.edit', input: { id, edits: [{ find: 'One.', replace: 'Changed.' }] } }] });
    type(m, ' More.', 1);
    await same(a, m);
    await until(async () => textOf(a).startsWith('Changed.'));
    const r = await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId }).catch((e: unknown) => e);
    // the text may have settled already: then somebody changed it since, and the undo says so instead of guessing
    if ((r as { undone: unknown[] }).undone.length) expect(await until(async () => textOf(a).startsWith('One.') && textOf(a))).toBe('One.\n\nTwo. More.');
    else expect((r as { conflicts: unknown[] }).conflicts).toHaveLength(1);
  });

  it('create, delete, restore; an undo of a creation', async () => {
    const txId = randomUUID();
    const id = randomUUID();
    await sys.k.executeBatch({ ...A, txId, steps: [{ command: 'docs.doc.create', input: { id, title: 'Draft', text: 'body' } }] });
    const d = device('maria');
    const m = await d.session(id);
    expect(await fails(run(M, 'docs.doc.delete', { id })), 'not the author').toBe('forbidden');
    await run(A, 'docs.doc.delete', { id });
    await until(async () => m.getState().status === 'closed');
    expect(await fails(openCollab(sys.k, A, id))).toBe('not_found');
    await run(A, 'docs.doc.restore', { id });
    expect(textOf(await device('maria').session(id))).toBe('body');
    await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId }).then((r) => expect(r.conflicts.length + r.undone.length).toBe(1));
  });
});

describe('rights', () => {
  it('another space, and a private document: not found, whatever is asked', async () => {
    const id = await create(A, 'secret');
    const priv = await create(A, 'mine', { private: true });
    for (const [who, doc] of [[B, id], [M, priv]] as const) {
      expect(await fails(openCollab(sys.k, who, doc))).toBe('not_found');
      expect(await fails(pushCollab(sys.k, who, doc, Y.encodeStateAsUpdate(new Y.Doc({ guid: 'x' }))))).toBe('not_found');
      for (const [c, i] of [['edit', { append: 'x' }], ['write', { text: 'x' }], ['delete', {}], ['restore', {}], ['update', { title: 'x' }]] as const) expect(await fails(run(who, `docs.doc.${c}`, { id: doc, ...i }, 1))).toBe('not_found');
    }
    const d = device('bob');
    const b = await d.session(id);
    expect(b.getState()).toMatchObject({ status: 'closed', write: false });
    expect(JSON.stringify(d.said)).not.toContain('secret');
    expect(await fails(run(M, 'docs.doc.settle', { id }))).toBe('forbidden');
  });

  it('a document made private is closed to the others before the next edit reaches them', async () => {
    const id = await create(A);
    const a = await device('alex').session(id);
    const dm = device('maria', servers[1]);
    const m = await dm.session(id);
    expect(await fails(run(M, 'docs.doc.update', { id, private: true })), 'the author decides').toBe('forbidden');
    await run(A, 'docs.doc.update', { id, private: true });
    const before = dm.said.length;
    type(a, 'now only for me');
    await until(async () => m.getState().status === 'closed');
    await until(async () => !a.getState().unsent);
    await new Promise((r) => setTimeout(r, 200));
    expect(dm.said.slice(before).filter((x) => x.type === 'doc.update')).toEqual([]);
    expect(textOf(m)).toBe('');
  });

  it('whoever became a guest, or left the space, writes no more and reads no more', async () => {
    const id = await create(A);
    const a = await device('alex').session(id);
    const m = await device('maria').session(id);
    await sys.admin.query(`update core.membership set role = 'guest' where account_id = $1 and tenant_id = $2`, [DEV.maria, DEV.acme]);
    try {
      type(m, 'too late');
      await until(async () => m.getState().status === 'closed');
      expect(m.getState()).toMatchObject({ unsent: true, error: { code: 'not_found' } });
      type(a, 'after');
      await until(async () => (await settledText(id)) === 'after');
      expect(textOf(m)).toBe('too late');
    } finally {
      await sys.admin.query(`update core.membership set role = 'member' where account_id = $1 and tenant_id = $2`, [DEV.maria, DEV.acme]);
    }
  });

  it('bytes that are no edit are refused and stored nowhere; too large an edit stays with its author', async () => {
    const id = await create(A);
    const was = (await row(id)).seq;
    expect(await fails(pushCollab(sys.k, A, id, new Uint8Array([1, 2, 3, 250, 250])))).toBe('bad_input');
    expect(await fails(pushCollab(sys.k, A, id, new Uint8Array(COLLAB_LIMITS.updateBytes + 1)))).toBe('body_too_large');
    expect((await row(id)).seq).toBe(was);
    const a = await device('alex').session(id);
    type(a, 'я'.repeat(300_000));
    await until(async () => a.getState().error?.code === 'body_too_large');
    expect(a.getState().unsent).toBe(true);
    const t = leaf(a, 0);
    a.doc.transact(() => t.delete(5, t.length - 5)); // shortened: it goes through
    await until(async () => !a.getState().unsent, 10_000);
    expect(textOf(await device('maria').session(id))).toBe('ярррр'.replaceAll('р', 'я'));
  });

  it('a socket that breaks the protocol is closed', async () => {
    const d = device('alex');
    await d.go();
    const down = vi.spyOn(d.live, 'detach');
    d.raw({ type: 'doc.open', id: 'not an id', client: 1 });
    await until(async () => down.mock.calls.length > 0);
  });
});

it('the module is off unless it is named: nothing of it is in a default server', async () => {
  const { DEFAULT_MODULES } = await import('@koles/core');
  expect(DEFAULT_MODULES).not.toContain('docs');
  expect(docs.entities.doc.collab).toEqual({ settle: `${DOC}.settle` });
});
