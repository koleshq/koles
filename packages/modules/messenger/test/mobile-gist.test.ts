/**
 * The phone's Chats (MB2, plan § MB2; prototype `mobile/gist.ts`): the tiers Moving / Quiet and the gist line are
 * computed from the graph alone — one state of the graph gives one text whatever order its pieces come in, and no AI is
 * asked (no request, no AI import). Moving: unread, a question or a mention waiting on me, a new topic / decision / task /
 * proposal since my mark; Quiet: the rest, the last message as its line, empty conversations last.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatRows, chatTiers, factText, gistText, markerText, plainLine, type GistChannel, type GistInput } from '../src/client/mobile/gist.ts';

const ME = 'me';
const MARK = '2026-09-28T10:00:00.000Z';
const at = (min: number) => new Date(Date.parse(MARK) + min * 60_000).toISOString();

const channel = (id: string, over: Partial<GistChannel> = {}): GistChannel => ({
  id,
  kind: 'channel',
  title: `#${id}`,
  mode: 'chat',
  isPrivate: false,
  memberIds: [ME, 'maria', 'sam'],
  discussionId: `d-${id}`,
  createdAt: '2026-09-01T00:00:00.000Z',
  unread: 0,
  read: { lastReadAt: MARK, topics: {} },
  ...over,
});

const base = (over: Partial<GistInput> = {}): GistInput => ({
  me: ME,
  names: new Map([
    [ME, 'Me Myself'],
    ['maria', 'Maria Lopez'],
    ['sam', 'Sam Wu'],
  ]),
  channels: [],
  objects: [],
  discussions: new Map(),
  messages: [],
  files: [],
  decisions: [],
  sources: [],
  inbox: [],
  ...over,
});

/** A graph with every kind of fact in it. */
function graph(): GistInput {
  return base({
    channels: [
      channel('product', { mode: 'threads', unread: 3, read: { lastReadAt: MARK, topics: { t1: { n: 2, top: true }, t2: { n: 1, top: false }, t3: { n: 0, top: false } } } }),
      channel('design'),
      channel('random'),
      channel('dm-sam', { kind: 'dm', title: 'Sam Wu', memberIds: [ME, 'sam'], isPrivate: true }),
      channel('empty', { createdAt: '2026-09-20T00:00:00.000Z' }),
      channel('older-empty', { createdAt: '2026-09-10T00:00:00.000Z' }),
    ],
    objects: [{ discussionId: 'd-obj', subjectId: 'task-1', title: 'WEB-1 Plan the launch', icon: 'tasks', unread: 1, lastReadAt: null, createdAt: '2026-09-02T00:00:00.000Z' }],
    discussions: new Map([
      ['d-product', { lastMessageAt: at(30), messageCount: 10 }],
      ['d-design', { lastMessageAt: at(20), messageCount: 4 }],
      ['d-random', { lastMessageAt: at(-60), messageCount: 2 }],
      ['d-dm-sam', { lastMessageAt: at(5), messageCount: 3 }],
      ['d-obj', { lastMessageAt: at(8), messageCount: 1 }],
    ]),
    messages: [
      { id: 'm1', discussionId: 'd-design', parentId: null, authorId: 'maria', body: 'Decided: we ship on **Oct 14**.', createdAt: at(10) },
      { id: 'm2', discussionId: 'd-design', parentId: null, authorId: 'sam', body: 'Can you review the new onboarding copy?', createdAt: at(12) },
      { id: 'm3', discussionId: 'd-design', parentId: null, authorId: 'maria', body: 'The spec is here', createdAt: at(15) },
      { id: 'm4', discussionId: 'd-random', parentId: null, authorId: 'maria', body: 'lunch *anyone*?', createdAt: at(-60) },
      { id: 'm5', discussionId: 'd-dm-sam', parentId: null, authorId: 'sam', body: 'Are you around?', createdAt: at(5) },
      { id: 'm6', discussionId: 'd-obj', parentId: null, authorId: 'sam', body: '', createdAt: at(8) },
    ],
    files: [{ parentId: 'm6', mime: 'audio/webm' }],
    decisions: [{ id: 'D1', text: 'We ship on Oct 14', status: 'active', channelId: 'design', discussionId: 'd-design', createdBy: 'maria', createdAt: at(11) }],
    sources: [
      { objectId: 'D1', messageId: 'm1', label: 'D-1', decision: true, createdBy: 'maria', createdAt: at(11) },
      { objectId: 'task-9', messageId: 'm3', label: 'WEB-9', decision: false, createdBy: 'sam', createdAt: at(16) },
    ],
    inbox: [{ id: 'i1', openId: 'd-dm-sam', kind: 'messenger.question', state: 'open', actorId: 'sam', createdAt: at(5) }],
  });
}

const shuffle = <T>(xs: readonly T[], seed: number): T[] => {
  const out = [...xs];
  let s = seed;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2 ** 31;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
};

const texts = (g: GistInput) => {
  const { moving, quiet } = chatTiers(g);
  return { moving: moving.map((r) => `${r.title}: ${gistText(r)}`), quiet: quiet.map((r) => `${r.title}: ${gistText(r)}`) };
};

afterEach(() => vi.restoreAllMocks());

describe('the gist is deterministic and asks no AI', () => {
  it('one state of the graph → one text, whatever order its pieces come in', () => {
    const g = graph();
    const first = texts(g);
    expect(texts(graph())).toEqual(first);
    for (const seed of [1, 7, 42, 1234]) {
      const shuffled: GistInput = {
        ...g,
        channels: shuffle(g.channels, seed),
        messages: shuffle(g.messages, seed + 1),
        decisions: shuffle(g.decisions, seed + 2),
        sources: shuffle(g.sources, seed + 3),
        inbox: shuffle(g.inbox, seed + 4),
      };
      expect(texts(shuffled)).toEqual(first);
      expect(chatTiers(shuffled)).toEqual(chatTiers(g));
    }
  });

  it('0 AI calls: no request is made while the gist is computed, and the module imports nothing that could make one', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const xhr = vi.fn();
    vi.stubGlobal('XMLHttpRequest', xhr);
    for (let i = 0; i < 50; i++) texts(graph());
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(xhr).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    const src = readFileSync(new URL('../src/client/mobile/gist.ts', import.meta.url), 'utf8');
    const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    expect(imports).toEqual(['@koles/client', '../../domain/suggest.ts', '../../shared.ts']);
    expect(src).toMatch(/^import type \{ IconName \} from '@koles\/client';$/m); // a type only: gone from the bundle
    expect(src).not.toMatch(/aiPlan|\/v1\/ai|fetch\(|Date\.now|new Date\(\)/);
  });
});

describe('Moving and Quiet', () => {
  const g = graph();
  const { moving, quiet } = chatTiers(g);
  const byTitle = (t: string) => [...moving, ...quiet].find((r) => r.title === t)!;

  it('moving: unread, a marker, a structural fact — newest activity first; quiet: the rest, empty ones last, newest created first', () => {
    expect(moving.map((r) => r.title)).toEqual(['#product', '#design', 'WEB-1 Plan the launch', 'Sam Wu']);
    expect(quiet.map((r) => r.title)).toEqual(['#random', '#empty', '#older-empty']);
  });

  it('a threads channel: new topics by others and older ones that moved (the read state counters)', () => {
    expect(gistText(byTitle('#product'))).toBe('1 new topic, 1 more active');
  });

  it('decided (a decision by someone else since my mark), the task made from a message, a message that reads like a task — proposed', () => {
    const d = byTitle('#design');
    expect(d.unread).toBe(0);
    expect(d.moving).toBe(true);
    expect(gistText(d)).toBe('decided: We ship on Oct 14 · WEB-9 · proposed: Review the new onboarding copy');
  });

  it('a server without AI guesses nothing: facts only', () => {
    const plain = chatTiers({ ...g, ai: false });
    expect(gistText([...plain.moving, ...plain.quiet].find((r) => r.title === '#design')!)).toBe('decided: We ship on Oct 14 · WEB-9');
  });

  it('a DM of two: the question waiting on me is the marker; the preview does not repeat the name', () => {
    const r = byTitle('Sam Wu');
    expect(r.marker).toEqual({ kind: 'waiting', who: ['Sam'] });
    expect(gistText(r)).toBe('Waiting on you · Are you around?');
  });

  it('an object discussion: unread, and a voice message says so', () => {
    const r = byTitle('WEB-1 Plan the launch');
    expect(r.path).toBe('o/d-obj');
    expect(gistText(r)).toBe('Sam: Voice message');
  });

  it('quiet: the last message as its line, markup stripped; nothing said — no line', () => {
    expect(gistText(byTitle('#random'))).toBe('Maria: lunch anyone?');
    expect(byTitle('#empty').facts).toEqual([]);
    expect(byTitle('#empty').lastAt).toBeNull();
  });

  it('what I did myself is not news: my decision, my task, my message do not move a conversation', () => {
    const mine = base({
      channels: [channel('solo')],
      discussions: new Map([['d-solo', { lastMessageAt: at(10), messageCount: 1 }]]),
      messages: [{ id: 'x', discussionId: 'd-solo', parentId: null, authorId: ME, body: 'Decided: we go with Postgres', createdAt: at(10) }],
      decisions: [{ id: 'D9', text: 'We go with Postgres', status: 'active', channelId: 'solo', discussionId: 'd-solo', createdBy: ME, createdAt: at(11) }],
      sources: [{ objectId: 'D9', messageId: 'x', label: 'D-9', decision: true, createdBy: ME, createdAt: at(11) }],
    });
    const [r] = chatRows(mine);
    expect(r!.moving).toBe(false);
    expect(gistText(r!)).toBe('You: Decided: we go with Postgres');
  });

  it('a chat channel: threads that got replies; a superseded decision, an old one and a read mention are not news', () => {
    const g2 = base({
      channels: [channel('eng', { read: { lastReadAt: MARK, topics: { a: { n: 1, top: true }, b: { n: 2, top: false }, c: { n: 3, top: true } } }, unread: 2 })],
      decisions: [
        { id: 'old', text: 'Old', status: 'active', channelId: 'eng', discussionId: 'd-eng', createdBy: 'maria', createdAt: at(-5) },
        { id: 'sup', text: 'Replaced', status: 'superseded', channelId: 'eng', discussionId: 'd-eng', createdBy: 'maria', createdAt: at(5) },
      ],
      inbox: [{ id: 'i', openId: 'd-eng', kind: 'core.mention', state: 'done', actorId: 'maria', createdAt: at(1) }],
    });
    const [r] = chatRows(g2);
    expect(r!.marker).toBeUndefined();
    expect(gistText(r!)).toBe('2 threads moving');
  });

  it('markers: a question wins over a mention; several people fold into “A +2”', () => {
    const g3 = base({
      channels: [channel('ops')],
      inbox: [
        { id: '1', openId: 'd-ops', kind: 'core.mention', state: 'open', actorId: 'maria', createdAt: at(1) },
        { id: '2', openId: 'd-ops', kind: 'core.mention', state: 'open', actorId: 'sam', createdAt: at(2) },
        { id: '3', openId: 'd-ops', kind: 'core.mention', state: 'open', actorId: 'x', createdAt: at(3) },
      ],
    });
    const [r] = chatRows(g3);
    expect(markerText(r!)).toBe('Maria +2 mentioned you');
    const g4 = { ...g3, inbox: [...g3.inbox, { id: '4', openId: 'ops', kind: 'messenger.question', state: 'open', actorId: 'sam', createdAt: at(4) }] };
    expect(markerText(chatRows(g4)[0]!)).toBe('Sam waiting on you');
  });

  it('the fact texts', () => {
    expect(factText({ kind: 'topics', n: 2, active: 0 })).toBe('2 new topics');
    expect(factText({ kind: 'topics', n: 0, active: 3 })).toBe('3 active');
    expect(factText({ kind: 'decided', text: 'X', more: 2 })).toBe('decided: X (+2)');
    expect(factText({ kind: 'proposed', n: 3, text: 'Y' })).toBe('3 proposed');
    expect(factText({ kind: 'threads', n: 1 })).toBe('1 thread moving');
    expect(plainLine('> quoted\n**bold** `code`  text')).toBe('bold code text');
  });
});
