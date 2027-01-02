/** In a public demo every id a browser makes begins as its workspace's ids do (ADR 0029), so there is one way to make them: tests/contract/client-ids.test.ts. */
import { afterEach, describe, expect, it } from 'vitest';
import { idsBeginWith, newId } from '../src/ids.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
afterEach(() => idsBeginWith());

describe('ids of new objects', () => {
  it('are random, and in a demo begin as they are told', () => {
    expect([newId(), newId()]).toEqual([expect.stringMatching(UUID), expect.stringMatching(UUID)]);
    expect(newId()).not.toBe(newId());
    idsBeginWith('dd2f0d2a-3b57');
    const [a, b] = [newId(), newId()];
    for (const id of [a, b]) expect(id).toMatch(UUID);
    expect([a.slice(0, 13), b.slice(0, 13), a === b]).toEqual(['dd2f0d2a-3b57', 'dd2f0d2a-3b57', false]);
    idsBeginWith(undefined);
    expect(newId().startsWith('dd2f0d2a-3b57')).toBe(false);
  });
});
