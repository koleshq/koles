/**
 * A full snapshot is as old as its request: what the stream brings while it is on its way must not be undone by it. The
 * server has sent that change and will not send it twice, so the old text would stay on the screen (docs/concurrent-edits.md).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SyncStore, type Change, type ClientEntity } from '../src/store.ts';

const doc = (id: string, version: number, text: string): ClientEntity => ({ id, type: 't.doc', module: 't', title: id, state: 'open', data: { text }, version });
const put = (seq: number, e: ClientEntity): Change => ({ seq, op: 'upsert', entity: e });
interface Snapshot {
  epoch: string;
  cursor: number;
  entities: ClientEntity[];
}
let asked: Array<(s: Snapshot) => void> = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
  asked = [];
  globalThis.fetch = (() => new Promise((r) => asked.push((s) => r(new Response(JSON.stringify(s))))));
});
afterEach(() => void (globalThis.fetch = realFetch));

function open(cursor = 100) {
  const s = new SyncStore({ accountId: 'a', tenantId: 't', space: 'acme' });
  s.applyChanges(cursor, [put(cursor, doc('d1', 1, 'old')), put(cursor, doc('d2', 1, 'old'))]);
  s.epoch = 'e';
  return s;
}
const text = (s: SyncStore, id = 'd1') => s.visible().get(id)?.data.text;

describe('a snapshot and the stream at the same moment', () => {
  it('what the stream brought meanwhile stays: a change, a deletion, a new object', async () => {
    const s = open();
    const done = s.bootstrap();
    s.applyChanges(101, [put(101, doc('d1', 2, 'NEW from Maria'))]);
    s.applyChanges(103, [{ seq: 102, op: 'delete', id: 'd2', type: 't.doc' }, put(103, doc('d3', 1, 'made'))]);
    asked[0]!({ epoch: 'e', cursor: 100, entities: [doc('d1', 1, 'old'), doc('d2', 1, 'old')] });
    expect(await done).toEqual({ reset: false });
    expect([s.cursor, text(s), text(s, 'd2'), text(s, 'd3')]).toEqual([103, 'NEW from Maria', undefined, 'made']);
  });

  it('nobody sees the old text for a moment', async () => {
    const s = open();
    const done = s.bootstrap();
    s.applyChanges(101, [put(101, doc('d1', 2, 'new'))]);
    const seen = new Set<unknown>();
    s.subscribe(() => seen.add(text(s)));
    asked[0]!({ epoch: 'e', cursor: 100, entities: [doc('d1', 1, 'old')] });
    await done;
    expect([...seen]).toEqual(['new']);
  });

  it('a snapshot newer than the stream wins, and an older change in the stream is not put over it', async () => {
    const s = open();
    const done = s.bootstrap();
    s.applyChanges(101, [{ seq: 101, op: 'delete', id: 'd1', type: 't.doc' }]);
    asked[0]!({ epoch: 'e', cursor: 102, entities: [doc('d1', 3, 'restored')] });
    await done;
    expect([s.cursor, text(s)]).toEqual([102, 'restored']);
  });

  it('two snapshots, the older one comes last: it is asked for again', async () => {
    const s = open();
    const [first, second] = [s.bootstrap(), s.bootstrap()];
    asked[1]!({ epoch: 'e', cursor: 105, entities: [doc('d1', 5, 'five')] });
    await second;
    asked[0]!({ epoch: 'e', cursor: 100, entities: [doc('d1', 1, 'old')] });
    await expect.poll(() => asked.length).toBe(3);
    expect(text(s)).toBe('five');
    asked[2]!({ epoch: 'e', cursor: 106, entities: [doc('d1', 6, 'six')] });
    await first;
    expect([s.cursor, text(s)]).toEqual([106, 'six']);
  });

  it('another life of the data replaces everything: another epoch, or a journal that stands before where it was', async () => {
    for (const snapshot of [{ epoch: 'other', cursor: 500 }, { epoch: 'e', cursor: 40 }]) {
      const s = open();
      const done = s.bootstrap();
      s.applyChanges(101, [put(101, doc('d1', 2, 'of the old life'))]);
      asked.shift()!({ ...snapshot, entities: [doc('d1', 1, 'of the new one')] });
      expect(await done).toEqual({ reset: true });
      expect([s.cursor, s.epoch, text(s)]).toEqual([snapshot.cursor, snapshot.epoch, 'of the new one']);
    }
  });
});
