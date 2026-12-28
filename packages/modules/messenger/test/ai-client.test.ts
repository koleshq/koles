/**
 * The messenger's M3 browser side without a browser (plan § M3): the inbox sections of the slot; following my own messages
 * from the store's queue until the server has them (`watchMine`) — then `@ai` is handed to the server once
 * (`POST /v1/ai/ask { post: true }`, D52; a thread for a topic of a `threads` channel), never in an archived channel; the
 * catch-up bar's snapshot (nothing in an archived channel or one the person is not in). What my message answers and whom
 * it names is the server's since ADR 0020 (`needs-you.test.ts`): the client runs no inbox command of its own.
 */
import { describe, expect, it } from 'vitest';
import type { ClientEntity, Me, Pending, SyncStore } from '@koles/client';
import { inboxSections } from '../src/client/inbox-section.tsx';
import { pendingMine, watchMine, type MineHandler } from '../src/client/after-send.ts';
import { askAi } from '../src/client/ai-panel.tsx';
import { sinceLabel, unreadSnapshot } from '../src/client/catchup.tsx';
import { CHANNEL, type ChannelData } from '../src/shared.ts';
import { QUESTION_KIND, THREAD_KIND } from '../src/domain/needs-you.ts';

const ME = 'me';
const me = { account: { id: ME }, members: [{ id: ME, name: 'Alex', email: 'a@x.test', role: 'owner' }, { id: 'maria', name: 'Maria Lopez', email: 'm@x.test', role: 'member' }, { id: 'bob', name: 'Bob', email: 'b@x.test', role: 'member' }] } as unknown as Me;

const chan = (id: string, over: Partial<ChannelData> = {}): ClientEntity => ({
  id,
  type: CHANNEL,
  module: 'messenger',
  title: `#${id}`,
  state: 'open',
  version: 1,
  data: { kind: 'channel', name: id, topic: '', isPrivate: false, mode: 'chat', discussionId: `d-${id}`, memberIds: [ME, 'maria', 'bob'], createdBy: ME, createdAt: '2026-09-28T10:00:00.000Z', archived: false, ...over },
});
const message = (id: string, over: Record<string, unknown> = {}): ClientEntity => ({
  id,
  type: 'core.message',
  module: 'core',
  title: 'm',
  state: 'open',
  version: 1,
  data: { discussionId: 'd-team', subjectId: null, parentId: null, authorId: ME, createdAt: '2026-09-29T10:05:00.000Z', body: 'ok', source: 'ui', mentions: [], ...over },
});
/** A store as far as the handlers use it: its entities, its queue, what was run and asked. */
function fakeStore(entities: ClientEntity[]) {
  const map = new Map(entities.map((e) => [e.id, e]));
  const listeners = new Set<() => void>();
  const runs: Array<{ command: string; input: unknown }> = [];
  const http: Array<{ path: string; body: unknown }> = [];
  const store = {
    pending: [] as Pending[],
    visible: () => map,
    entitiesOf: (type: string) => [...map.values()].filter((e) => e.type === type),
    subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)),
    run: (command: string, input: unknown) => (runs.push({ command, input }), 'k'),
    http: async (_m: string, path: string, body?: unknown) => {
      http.push({ path, body });
      return path.startsWith('/v1/entities/') ? { entity: map.get(path.split('/').at(-1)!) } : {};
    },
  };
  const emit = () => listeners.forEach((l) => l());
  return { store: store as unknown as SyncStore, map, runs, http, emit, raw: store };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('the inbox sections and my queue', () => {
  it('Questions to you and Threads; Mentions stay the core’s', () => {
    expect(inboxSections).toEqual([
      { id: 'questions', title: 'Questions to you', kinds: [QUESTION_KIND] },
      { id: 'threads', title: 'Threads', kinds: [THREAD_KIND] },
    ]);
  });

  it('my posts and edits in the queue, a batch’s steps too', () => {
    const pending = [
      { key: 'b1', kind: 'batch', command: 'core.batch', input: { steps: [{ command: 'core.message.post', input: { id: 'm1', discussionId: 'd', body: 'hi' } }, { command: 'core.relation.link', input: {} }] }, at: 0, status: 'queued' },
      { key: 'c1', command: 'core.message.edit', input: { id: 'm2', body: 'fixed' }, at: 0, status: 'sent' },
      { key: 'c2', command: 'messenger.read.mark', input: { channelId: 'x' }, at: 0, status: 'sent' },
    ] as Pending[];
    expect(pendingMine(pending)).toEqual([
      { key: 'post:m1', kind: 'post', id: 'm1', body: 'hi' },
      { key: 'edit:m2:c1', kind: 'edit', id: 'm2', body: 'fixed' },
    ]);
  });

  it('a message is handed on once, after the server has it — not while queued, never if refused', async () => {
    const f = fakeStore([]);
    const seen: string[] = [];
    const h: MineHandler = (_s, _me, sent, m) => void seen.push(`${sent.kind}:${m.id}`);
    const stop = watchMine(f.store, () => me, [h]);
    f.raw.pending = [{ key: 'b', kind: 'batch', command: 'core.batch', input: { steps: [{ command: 'core.message.post', input: { id: 'm1', body: 'hi' } }] }, at: 0, status: 'queued' }] as Pending[];
    f.map.set('m1', message('m1', { body: 'hi' })); // the prediction
    f.emit();
    await tick();
    expect(seen).toEqual([]); // still queued
    f.raw.pending = [];
    f.emit();
    await tick();
    f.emit();
    await tick();
    expect(seen).toEqual(['post:m1']);
    // refused: it leaves the queue, the prediction with it — nothing
    f.raw.pending = [{ key: 'b2', kind: 'batch', command: 'core.batch', input: { steps: [{ command: 'core.message.post', input: { id: 'm9', body: 'x' } }] }, at: 0, status: 'queued' }] as Pending[];
    f.emit();
    await tick();
    f.raw.pending = [];
    f.emit();
    await tick();
    expect(seen).toEqual(['post:m1']);
    stop();
  });
});

const sent = (m: ClientEntity) => ({ kind: 'post' as const, id: m.id, body: String(m.data.body) });

describe('after my message reached the server', () => {
  it('@ai on a server without AI asks nothing', async () => {
    const f = fakeStore([chan('team')]);
    const m = message('off1', { body: '@ai what did we decide?' });
    await askAi(f.store, { ...me, ai: { enabled: false, transcripts: false } }, sent(m), m as never);
    expect(f.http).toEqual([]);
  });

  it('@ai goes to the server once; a topic of a threads channel is answered in its thread; not in an archived channel', async () => {
    const f = fakeStore([chan('team'), chan('topics', { mode: 'threads', discussionId: 'd-topics' }), chan('old', { archived: true, discussionId: 'd-old' })]);
    const a = message('a1', { body: '@ai what did we decide?' });
    await askAi(f.store, me, sent(a), a as never);
    await askAi(f.store, me, sent(a), a as never);
    const t = message('a2', { body: '@ai summarize', discussionId: 'd-topics' });
    await askAi(f.store, me, sent(t), t as never);
    const o = message('a3', { body: '@ai hello', discussionId: 'd-old' });
    await askAi(f.store, me, sent(o), o as never);
    const plain = message('a4', { body: 'no ai here' });
    await askAi(f.store, me, sent(plain), plain as never);
    expect(f.http).toEqual([
      { path: '/v1/ai/ask', body: { post: true, discussionId: 'd-team', messageId: 'a1' } },
      { path: '/v1/ai/ask', body: { post: true, discussionId: 'd-topics', messageId: 'a2', thread: true } },
    ]);
    expect(f.runs).toEqual([]); // no inbox command from the client: closing and asking by name are the server's (ADR 0020)
  });
});

describe('the catch-up bar', () => {
  const read = { id: 'r', channelId: 'c', accountId: ME, lastReadAt: '2026-09-29T08:00:00.000Z', unreadTop: 3, unreadAll: 3, topics: {}, createdAt: '' };
  it('shows over what was unread when the channel opened; nothing in an archived channel or one I am not in', () => {
    expect(unreadSnapshot({ unread: 3, read, archived: false, mine: true })).toEqual({ since: read.lastReadAt, count: 3 });
    expect(unreadSnapshot({ unread: 0, read, archived: false, mine: true })).toBeNull();
    expect(unreadSnapshot({ unread: 3, read, archived: true, mine: true })).toBeNull();
    expect(unreadSnapshot({ unread: 3, read, archived: false, mine: false })).toBeNull();
  });
  it('“since today 9:40”, a weekday, a date', () => {
    const now = new Date('2026-09-29T15:00:00');
    expect(sinceLabel(new Date('2026-09-29T09:40:00').toISOString(), now)).toMatch(/^today 9:40/);
    expect(sinceLabel(new Date('2026-09-27T09:40:00').toISOString(), now)).toBe('Sun');
    expect(sinceLabel(new Date('2026-09-12T09:40:00').toISOString(), now)).toBe('Sep 12');
  });
});
