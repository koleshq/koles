/** When the client connects again and how often: a server whose database is away opens a socket only to close it (1013). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connect } from '../src/socket.ts';
import { SyncStore } from '../src/store.ts';

class FakeSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  constructor() {
    super();
    FakeSocket.all.push(this);
  }
  send(d: string) {
    this.sent.push(d);
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }
  say(m: unknown) {
    this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(m) }));
  }
  close(code = 1000) {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event('close'), { code }));
  }
}
const last = () => FakeSocket.all.at(-1)!;
let link: ReturnType<typeof connect>;
let onRefused: ReturnType<typeof vi.fn<() => void>>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeSocket);
  FakeSocket.all = [];
  onRefused = vi.fn<() => void>();
  link = connect(new SyncStore({ accountId: 'a', tenantId: 't', space: 'acme' }), { url: 'ws://x', onRefused });
});
afterEach(() => {
  link.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
/** How long until the next attempt. */
async function untilNext(): Promise<number> {
  const n = FakeSocket.all.length;
  for (let ms = 0; ; ms += 25) {
    if (FakeSocket.all.length > n) return ms;
    if (ms > 20_000) return Infinity;
    await vi.advanceTimersByTimeAsync(25);
  }
}

describe('the socket', () => {
  it('opened and closed again at once: each attempt waits longer; one that streamed starts anew', async () => {
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      last().open();
      last().close(1013);
      waits.push(await untilNext());
    }
    expect(waits[0]).toBeLessThanOrEqual(325);
    expect(waits[3]).toBeGreaterThan(1500);
    expect(waits[6]).toBeGreaterThan(7000);
    expect(waits[6]).toBeLessThanOrEqual(10_025);
    expect(onRefused).not.toHaveBeenCalled();
    last().open();
    last().say({ type: 'changes', cursor: 1, changes: [] });
    last().close(1006);
    expect(await untilNext()).toBeLessThanOrEqual(325);
  });

  it('refused (4001): it stops and asks the app, which may let it go on', async () => {
    last().open();
    last().close(4001);
    expect(onRefused).toHaveBeenCalledOnce();
    expect(await untilNext()).toBe(Infinity);
    link.again();
    expect(await untilNext()).toBeLessThanOrEqual(625);
    last().open();
    link.again(); // it is connected: nothing to do
    expect(await untilNext()).toBe(Infinity);
  });
});
