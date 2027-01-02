/**
 * Edits of a text others edit too, on the device (docs/concurrent-edits.md): which version an edit is sent with, what
 * becomes of a refused one, how an open editor follows the live text, and the difference shown to the person. The screens
 * are in tests/e2e/edit-conflicts.spec.ts, the server's side in packages/modules/tasks/test/concurrent-edits.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, NOT_SAVED, SyncStore, type BatchStep, type ClientEntity, type Predictor } from '../src/store.ts';
import { briefly, diffLines, moveCaret, settled } from '../src/text-edit.tsx';

const opening = vi.hoisted(() => vi.fn<(name: string) => Promise<unknown>>());
vi.mock('idb', () => ({ openDB: opening }));

const ME = '00000000-0000-4000-8000-00000000a1e0';
const doc = (version: number, data: Record<string, unknown>): ClientEntity => ({ id: 'd1', type: 't.doc', module: 't', title: 'Doc', state: 'open', data, version });
const patch: Predictor = (i: { id: string } & Record<string, unknown>, ctx) => {
  const cur = ctx.get(i.id);
  const { id: _, ...data } = i;
  return cur ? [{ op: 'upsert', entity: { ...cur, data: { ...cur.data, ...data } } }] : [];
};

type Answer = { status: number; body: unknown };
let sent: BatchStep[][] = [];
let answers: Array<Answer | Promise<Answer>> = [];
const realFetch = globalThis.fetch;
const realRaf = globalThis.requestAnimationFrame;
beforeEach(() => {
  globalThis.requestAnimationFrame = () => 0;
  sent = [];
  answers = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent.push((JSON.parse(init.body as string) as { steps: BatchStep[] }).steps);
    const a = await answers.shift()!;
    return new Response(JSON.stringify(a.body), { status: a.status });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.requestAnimationFrame = realRaf;
});

const ok = (version: number, seq = version): Answer => ({ status: 200, body: { results: [{}], seq, versions: { d1: version } } });
const refused = (version: number, current: Record<string, unknown>): Answer => ({
  status: 409,
  body: { error: { code: 'version_conflict', message: 'Someone changed it', details: { step: 0, details: { id: 'd1', type: 't.doc', expectedVersion: 1, currentVersion: version, fields: Object.keys(current), current } } } },
});

function open(version = 1, data: Record<string, unknown> = { text: 'one', title: 'Doc' }) {
  const s = new SyncStore({ accountId: ME, tenantId: 't', space: 'acme' });
  s.registerPredictors({ 't.update': patch, 't.touch': patch });
  s.applyChanges(version, [{ seq: version, op: 'upsert', entity: doc(version, data) }]);
  return s;
}
const edit = (s: SyncStore, text: string) => s.runBatch([{ command: 't.update', input: { id: 'd1', text }, expectedVersion: s.versionOf('d1', 'text') }]);
const versions = () => sent.map((steps) => steps[0]!.expectedVersion);

describe('the version an edit is sent with', () => {
  it('is the one of the text it was made from; a step without one is sent without one', async () => {
    const s = open(4);
    answers = [ok(5), ok(6)];
    await edit(s, 'two');
    await s.runBatch([{ command: 't.touch', input: { id: 'd1', color: 'red' } }]);
    expect(sent[0]).toEqual([{ command: 't.update', input: { id: 'd1', text: 'two' }, expectedVersion: 4 }]);
    expect(sent[1]).toEqual([{ command: 't.touch', input: { id: 'd1', color: 'red' } }]);
  });

  it('a person does not run into their own edits: the next one goes out before the first is answered', async () => {
    const s = open();
    let answer!: (a: Answer) => void;
    answers = [new Promise<Answer>((r) => (answer = r)), ok(3)];
    const first = edit(s, 'two');
    const second = edit(s, 'three');
    answer(ok(2));
    await Promise.all([first, second]);
    expect(versions()).toEqual([1, 2]);
  });

  it('nor into their own change by another command (a tick, then an edit, both before the stream)', async () => {
    const s = open();
    answers = [ok(2), ok(3), ok(4)];
    await s.runBatch([{ command: 't.touch', input: { id: 'd1', text: 'one, ticked' } }]);
    await s.runBatch([{ command: 't.touch', input: { id: 'd1', color: 'red' } }]);
    await edit(s, 'one, ticked, edited');
    expect(versions()).toEqual([undefined, undefined, 3]);
  });

  it('but someone else’s change between their own is not skipped', async () => {
    const s = open();
    answers = [ok(3), refused(3, { text: 'theirs' })]; // version 2 is another person's
    await s.runBatch([{ command: 't.touch', input: { id: 'd1', color: 'red' } }]);
    await expect(edit(s, 'mine')).rejects.toThrow();
    expect(versions()).toEqual([undefined, 1]);
  });

  it('an edit of another field on its way does not make the text older than it is', () => {
    const s = open();
    globalThis.fetch = () => new Promise(() => {});
    void s.runBatch([{ command: 't.update', input: { id: 'd1', title: 'New' }, expectedVersion: 1 }]);
    s.applyChanges(5, [{ seq: 5, op: 'upsert', entity: doc(5, { text: 'theirs', title: 'Doc' }) }]);
    expect(s.versionOf('d1', 'text')).toBe(5);
    expect(s.versionOf('d1', 'title')).toBe(1);
  });

  it('an object the server has not confirmed has none', () => {
    expect(open().versionOf('nope', 'text')).toBeUndefined();
  });
});

/** An edit the server refuses so, and what becomes of its text. */
const answered = async (status: number, code: string, details?: unknown) => {
  const s = open();
  answers = [{ status, body: { error: { code, message: 'no', details } } }];
  const e = await edit(s, 'mine').catch((x: unknown) => x as ApiError);
  expect(s.pending).toEqual([]);
  return { s, said: (e as ApiError).kept, kept: s.keptEdit('d1', 'text') };
};

describe('a refused text', () => {
  it('is kept with the one in its way; the caller hears why, and nothing else says it was rolled back', async () => {
    const s = open();
    answers = [refused(2, { text: 'theirs' })];
    const e = await edit(s, 'mine').then(
      () => null,
      (x: unknown) => x as ApiError,
    );
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ status: 409, code: 'version_conflict' });
    expect(s.keptEdit('d1', 'text')).toMatchObject({ text: 'mine', theirs: { text: 'theirs', version: 2 } });
    expect(s.errors).toEqual([]);
    expect(s.pending).toEqual([]);
    s.dropKept('d1', 'text');
    expect(s.keptEdit('d1', 'text')).toBeUndefined();
  });

  it('two edits in a row, both refused: the later text is the one kept', async () => {
    const s = open();
    answers = [refused(2, { text: 'theirs' }), refused(2, { text: 'theirs' })];
    await Promise.allSettled([edit(s, 'mine'), edit(s, 'mine, longer')]);
    expect(s.keptEdit('d1', 'text')?.text).toBe('mine, longer');
  });

  it('whatever the reason: the server does not know which field it is, the object is gone, the server failed', async () => {
    // restored from a backup: the client's version is of the future, no field is named
    const restored = await answered(409, 'version_conflict', { step: 0, details: { id: 'd1', type: 't.doc', expectedVersion: 9, currentVersion: 3, fields: [], current: {} } });
    expect(restored.kept).toMatchObject({ text: 'mine', of: 'Doc' });
    expect(restored.kept!.theirs).toBeUndefined();
    expect(restored.said).toBe(NOT_SAVED);
    const failed = await answered(500, 'internal');
    expect(failed.kept).toMatchObject({ text: 'mine', refused: 'no', version: 1 }); // to be saved again from what it was made from
    expect(failed.said).toBe('Not saved: no. Your text is kept.');
    const gone = await answered(404, 'not_found');
    expect(gone.kept).toMatchObject({ text: 'mine', refused: 'no' });
    // while the object is here its page shows the text; then nothing does but the list of the lost ones
    gone.s.epoch = 'e';
    expect(gone.s.keptOfGone()).toEqual([]);
    gone.s.applyChanges(5, [{ seq: 5, op: 'delete', id: 'd1', type: 't.doc' }]);
    expect(gone.s.keptOfGone()).toMatchObject([{ id: 'd1', field: 'text', text: 'mine', of: 'Doc' }]);
    gone.s.dropKept('d1', 'text');
    expect(gone.s.keptOfGone()).toEqual([]);
  });

  it('a refusal of several steps, or of one that names no version, is an ordinary one', async () => {
    const s = open();
    answers = [refused(2, { text: 'theirs' }), refused(2, { text: 'theirs' })];
    await expect(s.runBatch([{ command: 't.update', input: { id: 'd1', text: 'x' } }])).rejects.toMatchObject({ kept: undefined });
    await expect(s.runBatch([1, 2].map(() => ({ command: 't.update', input: { id: 'd1', text: 'x' }, expectedVersion: 1 })))).rejects.toMatchObject({ kept: undefined });
    expect(s.keptEdit('d1', 'text')).toBeUndefined();
    expect(s.errors).toHaveLength(2);
  });

  it('a refusal with no text in it is an ordinary one', async () => {
    const s = open();
    answers = [refused(2, { size: 2 })];
    await expect(s.runBatch([{ command: 't.update', input: { id: 'd1', size: 3 }, expectedVersion: 1 }])).rejects.toThrow();
    expect(s.keptEdit('d1', 'size')).toBeUndefined();
    expect(s.errors).toHaveLength(1);
    expect(s.errors[0]!.kept).toBeUndefined();
  });
});

describe('an open editor', () => {
  it('follows the live text while nothing was typed', () => {
    expect(settled({ text: 'one', base: 'one', version: 1 }, 'two', 2)).toEqual({ text: 'two', base: 'two', version: 2 });
  });
  it('keeps what was typed, and the version it was made from', () => {
    const mine = { text: 'one, mine', base: 'one', version: 1 };
    expect(settled(mine, 'two', 2)).toBe(mine);
  });
  it('another field changed: the text is as fresh as before', () => {
    expect(settled({ text: 'one, mine', base: 'one', version: 1 }, 'one', 2)).toEqual({ text: 'one, mine', base: 'one', version: 2 });
  });
  it('both wrote the same: nothing to choose', () => {
    expect(settled({ text: 'two', base: 'one', version: 1 }, 'two', 2)).toEqual({ text: 'two', base: 'two', version: 2 });
  });

  it('the caret stays at its place in the text', () => {
    expect(moveCaret('hello world', 'hello big world', 3)).toBe(3); // before the change
    expect(moveCaret('hello world', 'hello big world', 11)).toBe(15); // after it
    expect(moveCaret('one XYZ three', 'one three', 6)).toBe(4); // inside what went
    expect(moveCaret('', 'new', 0)).toBe(0);
    expect(moveCaret('gone', '', 2)).toBe(0);
  });
});

const show = (from: string, to: string) => diffLines(from, to).map((l) => l.op + l.text);
const brief = (from: string, to: string) => briefly(diffLines(from, to)).map((l) => (typeof l === 'number' ? l : l.op + l.text));
/** Twelve lines, the sixth of them this one. */
const sixth = (line: string) => Array.from({ length: 12 }, (_, i) => (i === 5 ? line : `l${i}`)).join('\n');
const big = (c: string) => Array.from({ length: 5000 }, (_, i) => `${c}${i}`).join('\n');

describe('the difference', () => {
  it('lines of each side, the common ones once', () => {
    expect(show('a\nb\nc', 'a\nB\nc')).toEqual(['=a', '-b', '+B', '=c']);
    expect(show('a\nc', 'a\nb\nc')).toEqual(['=a', '+b', '=c']);
    expect(show('x\na\ny\nb\nz', 'a\nq\nb\nw')).toEqual(['-x', '=a', '-y', '+q', '=b', '-z', '+w']);
    expect(show('same', 'same')).toEqual(['=same']);
  });
  it('puts both texts back together, whatever they are', () => {
    let n = 7;
    const rnd = (k: number) => (n = (n * 48_271) % 2_147_483_647) % k;
    for (let i = 0; i < 300; i++) {
      const text = () => Array.from({ length: rnd(9) }, () => 'abc'[rnd(3)]).join('\n');
      const [from, to] = [text(), text()];
      const d = diffLines(from, to);
      expect(d.filter((l) => l.op !== '+').map((l) => l.text).join('\n')).toBe(from);
      expect(d.filter((l) => l.op !== '-').map((l) => l.text).join('\n')).toBe(to);
    }
  });
  it('in brief: two lines around each change, and how many were left out', () => {
    expect(brief(sixth('a'), sixth('b'))).toEqual([3, '=l3', '=l4', '-a', '+b', '=l6', '=l7', 4]);
    expect(brief('a\nb', 'a\nb')).toEqual([2]);
  });
  it('a very long pair is shown as replaced, not compared for seconds', () => {
    const t0 = performance.now();
    expect(diffLines(big('a'), big('b'))).toHaveLength(10_000);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

/** A database as the store uses it, in memory: what is written, in order, is in `log`. */
function database(log: string[] = [], rows = new Map<string, unknown>()) {
  const write = (key: string, v: unknown) => {
    log.push(v === undefined ? `let go ${key}` : key === 'state' ? `cache, ${(v as { pending: unknown[] }).pending.length} queued` : `kept ${key}: ${(v as { text: string }).text}`);
    if (v === undefined) rows.delete(key);
    else rows.set(key, v);
  };
  const store = { get: async (k: string) => rows.get(k), put: async (v: unknown, k: string) => write(k, v), delete: async (k: string) => write(k, undefined) };
  return {
    log,
    rows,
    get: async (_: string, k: string) => rows.get(k),
    getAll: async (_: string, range?: { from: string; to: string }) => [...rows].filter(([k]) => !range || (k >= range.from && k <= range.to)).map(([, v]) => v),
    put: async (_: string, v: unknown, k: string) => write(k, v),
    delete: async (_: string, k: string) => write(k, undefined),
    transaction: () => ({ store, done: Promise.resolve(), commit: () => void log.push('commit') }),
    close: () => undefined,
  };
}
/** The two databases of a store that is open already. */
function onDevice(s: SyncStore) {
  const log: string[] = [];
  const device = { idb: database(log), keptDb: database(log) };
  Object.assign(s, device);
  return { log, ...device };
}
const broken = (name: string) => () => {
  throw new DOMException('', name);
};
const turn = () => new Promise((r) => setTimeout(r)); // shorter than the cache's own delay before it is written

const sendAgain = (s: SyncStore, text = 'mine') => {
  s.dropKept('d1', 'text', true);
  return edit(s, text);
};

describe('a kept text on the device', () => {
  const kept = { id: 'd1', field: 'text', text: 'mine' };

  it('is there, or gone, at once: no write to the cache is waited for, and the page may close', () => {
    const s = open();
    const { log } = onDevice(s);
    s.keepEdit(kept);
    s.dropKept('d1', 'text');
    expect(log).toEqual(['kept d1 text: mine', 'commit', 'let go d1 text', 'commit']);
  });

  it('sent again: it stays until the server has it, the queue is there at once', async () => {
    const s = open();
    let accept!: (a: Answer) => void;
    answers = [new Promise((r) => (accept = r))];
    const { log, keptDb } = onDevice(s);
    s.keepEdit({ ...kept, text: ' mine\n' }); // an editor trims what it sends
    const done = sendAgain(s);
    expect(s.keptEdit('d1', 'text')).toBeUndefined(); // on the screen the choice is made
    await turn();
    expect(log.slice(2)).toEqual(['cache, 1 queued']);
    accept(ok(2));
    await done;
    await turn();
    expect([...keptDb.rows]).toEqual([]);
  });

  it('sent again with the device full: the cache is not written, and the text still goes when the server has it', async () => {
    const s = open();
    answers = [ok(2)];
    const { idb, keptDb } = onDevice(s);
    Object.assign(idb, { put: async () => broken('QuotaExceededError')() });
    s.keepEdit(kept);
    await sendAgain(s);
    await turn();
    expect([...keptDb.rows]).toEqual([]);
  });

  it('sent again and refused: it stays, also when it is sent once more, until the server has it', async () => {
    const s = open();
    let accept!: (a: Answer) => void;
    answers = [refused(2, { text: 'theirs' }), new Promise((r) => (accept = r))];
    const { log } = onDevice(s);
    s.keepEdit(kept);
    await expect(sendAgain(s)).rejects.toThrow();
    expect(s.keptEdit('d1', 'text')).toMatchObject({ text: 'mine', theirs: { text: 'theirs' } });
    const done = sendAgain(s);
    await turn();
    expect(log.filter((l) => l.startsWith('let go'))).toEqual([]);
    accept(ok(3));
    await done;
    await turn();
    expect(log.at(-1)).toBe('let go d1 text');
  });

  it('sent again, and another tab keeps a text of its own meanwhile: that one stays', async () => {
    const s = open();
    answers = [ok(2)];
    const { keptDb } = onDevice(s);
    s.keepEdit(kept);
    const done = sendAgain(s);
    keptDb.rows.set('d1 text', { ...kept, text: 'of the other tab', at: 1 });
    await done;
    await turn();
    expect(keptDb.rows.get('d1 text')).toMatchObject({ text: 'of the other tab' });
  });

  it('sent again and undone before it was sent: it waits for a choice again', async () => {
    const s = open();
    globalThis.fetch = () => new Promise(() => {});
    onDevice(s);
    void s.runBatch([{ command: 't.touch', input: { id: 'd1', color: 'red' } }]); // on its way: the next one waits
    s.keepEdit(kept);
    const again = sendAgain(s);
    await s.undo(again.txId);
    expect(s.keptEdit('d1', 'text')?.text).toBe('mine');
  });

  it('undone when a later text waits there already: the later one stays', async () => {
    const s = open();
    globalThis.fetch = () => new Promise(() => {});
    onDevice(s);
    void s.runBatch([{ command: 't.touch', input: { id: 'd1', color: 'red' } }]);
    s.keepEdit(kept);
    const again = sendAgain(s);
    s.keepEdit({ ...kept, text: 'a later one' });
    await s.undo(again.txId);
    expect(s.keptEdit('d1', 'text')?.text).toBe('a later one');
  });

  it('the browser has closed the database: the text is on the screen, and the queue goes on', async () => {
    const s = open();
    Object.assign(s, { keptDb: { transaction: broken('InvalidStateError') } });
    answers = [refused(2, { text: 'theirs' }), ok(3)];
    await expect(edit(s, 'mine')).rejects.toMatchObject({ kept: NOT_SAVED });
    expect(s.keptEdit('d1', 'text')?.text).toBe('mine');
    await s.runBatch([{ command: 't.touch', input: { id: 'd1', color: 'red' } }]);
    expect(sent).toHaveLength(2);
  });
});

const text = (words: string, at: number) => ({ id: 'd1', field: 'text', text: words, at });
const queued = (words: string) => ({ key: 'k1', kind: 'batch', command: 'core.batch', input: { steps: [{ command: 't.update', input: { id: 'd1', text: words }, expectedVersion: 1 }] }, at: 1, status: 'sent' });
const state = (...pending: unknown[]) => ({ cursor: 1, epoch: 'e', entities: [doc(1, { text: 'one' })], pending });
/** A device with this in the cache and in the database of kept texts. */
const device = (cache: Record<string, unknown>, kept: Record<string, unknown> = {}) => {
  const cacheName = `koles:${ME}:t`;
  const dbs = new Map([[cacheName, database([], new Map(Object.entries(cache)))], [`${cacheName}:kept`, database([], new Map(Object.entries(kept)))]]);
  opening.mockImplementation(async (name) => dbs.get(name) ?? broken('UnknownError')());
  return { idb: dbs.get(cacheName)!, keptDb: dbs.get(`${cacheName}:kept`)!, dbs };
};
const start = async () => {
  const s = new SyncStore({ accountId: ME, tenantId: 't', space: 'acme' });
  s.registerPredictors({ 't.update': patch });
  expect(await s.hydrate()).toBe(true);
  return s;
};
const noRoom = async () => broken('QuotaExceededError')();
/** No room for one more text; what is there can be read and deleted. */
const fill = (db: ReturnType<typeof database>) => {
  const { transaction } = db;
  Object.assign(db, { put: noRoom, transaction: () => ({ ...transaction(), store: { ...transaction().store, put: noRoom } }) });
};

describe('kept texts when the app starts', () => {
  beforeEach(() => vi.stubGlobal('IDBKeyRange', { bound: (from: string, to: string) => ({ from, to }) }));
  afterEach(() => void vi.unstubAllGlobals());

  it('those of 0.6.0 are moved, unless a later one is there', async () => {
    const d = device({ state: state(), 'kept:d1 text': text('from 0.6.0', 5) });
    expect((await start()).keptEdit('d1', 'text')?.text).toBe('from 0.6.0');
    expect([[...d.idb.rows.keys()], [...d.keptDb.rows.keys()]]).toEqual([['state'], ['d1 text']]);
    d.idb.rows.set('kept:d1 text', text('an earlier one', 4));
    expect((await start()).keptEdit('d1', 'text')?.text).toBe('from 0.6.0');
    expect([...d.idb.rows.keys()]).toEqual(['state']);
  });

  it.each([
    ['discarded', async (s: SyncStore) => s.dropKept('d1', 'text')],
    ['sent again and accepted', async (s: SyncStore) => void (await sendAgain(s, 'from 0.6.0'))],
  ])('the device is full: one of 0.6.0 is shown from where it is, and is gone for good when it is %s', async (_, choose) => {
    const d = device({ state: state(), 'kept:d1 text': text('from 0.6.0', 5) });
    fill(d.keptDb);
    answers = [ok(2)];
    for (let n = 0; n < 2; n++) expect((await start()).keptEdit('d1', 'text')?.text).toBe('from 0.6.0');
    await choose(await start());
    await turn();
    expect([...d.idb.rows.keys()]).toEqual(['state']);
    expect(d.idb.log[d.idb.log.indexOf('let go kept:d1 text') + 1]).toBe('commit'); // the page may close
    expect((await start()).keptEdit('d1', 'text')).toBeUndefined();
  });

  it('their database does not open: the app starts', async () => {
    const d = device({ state: state(), 'kept:d1 text': text('from 0.6.0', 5) });
    d.dbs.delete(`koles:${ME}:t:kept`);
    expect((await start()).keptEdit('d1', 'text')?.text).toBe('from 0.6.0');
  });

  it('one that was sent again is not asked about while its command is in the queue, and goes when the server has it', async () => {
    const d = device({ state: state(queued('mine')) }, { 'd1 text': text('mine', 5) });
    const s = await start();
    expect(s.keptEdit('d1', 'text')).toBeUndefined();
    answers = [ok(2)];
    await s.flush();
    await turn();
    expect([...d.keptDb.rows]).toEqual([]);
  });

  it('another text than the one in the queue is asked about', async () => {
    device({ state: state(queued('something else')) }, { 'd1 text': text('mine', 5) });
    expect((await start()).keptEdit('d1', 'text')?.text).toBe('mine');
  });
});
