/** Turning notifications off: the switch says off only when the server has stopped sending. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PUSH_FLAG } from '@koles/client';
import { turnOffPush } from '../src/push.ts';

const flag = `${PUSH_FLAG}maria`;
const kept = new Map<string, string>();
const unsubscribe = vi.fn(() => Promise.resolve(true));
beforeEach(() => {
  kept.clear();
  kept.set(flag, '1');
  unsubscribe.mockClear();
  // `others` lists the keys of the storage itself
  vi.stubGlobal('localStorage', new Proxy({ getItem: (k: string) => kept.get(k) ?? null, removeItem: (k: string) => void kept.delete(k) }, { ownKeys: () => [...kept.keys()], getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }) }));
  vi.stubGlobal('navigator', { serviceWorker: { ready: Promise.resolve({ pushManager: { getSubscription: () => Promise.resolve({ endpoint: 'https://push.example.net/x', unsubscribe }) } }) } });
});
afterEach(() => vi.unstubAllGlobals());

it('a request that fails leaves it on; one that arrives turns it off', async () => {
  vi.stubGlobal('fetch', () => Promise.reject(new TypeError('offline')));
  await expect(turnOffPush('maria')).rejects.toThrow();
  expect([kept.get(flag), unsubscribe.mock.calls.length]).toEqual(['1', 0]);
  vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ removed: true })));
  expect(await turnOffPush('maria')).toBe('off');
  expect([kept.has(flag), unsubscribe.mock.calls.length]).toEqual([false, 1]);
});
