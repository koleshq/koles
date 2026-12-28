/**
 * K6 (ADR 0014 §3, ADR 0018 §5): an admin may make any field of a messenger type non-public, and the server then sends the
 * snapshot WITHOUT that key. Every messenger screen must still draw (a neutral state), never throw: for each messenger type,
 * every key of a real snapshot is removed in turn and the screens are rendered with `react-dom/server` over a real
 * `SyncStore` — home, a channel, a topic, a DM, Browse, the decision log, an object's discussion, the phone's Chats tab, a
 * decision's card, a person's section, the sidebar — and the palette, `openEntity`, the tab title and the predictions run.
 */
import { randomUUID } from 'node:crypto';
import { createElement, type ComponentType } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { type ClientEntity, type SyncStore } from '@koles/client';
import { ME_ID, OTHER_ID, renderAt, replaced, storeOf, testMe, withoutEachKey } from '../../../core/client/test/render.ts';
import messengerClient from '../src/client.tsx';
import { DecisionCard } from '../src/client/cards.tsx';
import { MobileChats } from '../src/client/mobile/chats.tsx';
import { openEntity, palette } from '../src/client/palette.ts';
import { PersonMessenger } from '../src/client/person.tsx';
import { makePredictors } from '../src/client/predictors.ts';
import { useMessengerSidebar } from '../src/client/sidebar.tsx';
import { MESSENGER_DEFAULTS } from '../src/client/snapshot.ts';
import { CHANNEL, DECISION, FORWARD, OBJECT_READ, READ_STATE, SIDEBAR_PREF, STATUS, TOPIC } from '../src/shared.ts';

vi.mock('react', async (orig) => (await import('../../../core/client/test/server-react.ts')).serverReact(await orig()));

const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const ids = { general: randomUUID(), dm: randomUUID(), dGeneral: randomUUID(), dDm: randomUUID(), dTask: randomUUID(), task: randomUUID(), root: randomUUID(), reply: randomUUID(), dmMsg: randomUUID(), read: randomUUID(), topic: randomUUID(), status: randomUUID(), fwd: randomUUID(), pref: randomUUID(), dec: randomUUID(), obj: randomUUID() };
const ent = (id: string, type: string, module: string, title: string, data: Record<string, unknown>, extra: Partial<ClientEntity> = {}): ClientEntity => ({ id, type, module, title, state: 'open', data, version: 1, ...extra });
const discussion = (id: string, title: string, over: Record<string, unknown>) =>
  ent(id, 'core.discussion', 'core', title, { subjectId: null, subjectType: null, ownerModule: 'messenger', title, messageCount: 2, lastMessageAt: at(1), createdBy: ME_ID, createdAt: at(600), audience: null, parentModule: 'messenger', ...over });
const message = (id: string, discussionId: string, body: string, over: Record<string, unknown> = {}) =>
  ent(id, 'core.message', 'core', body, { discussionId, subjectId: null, parentId: null, authorId: OTHER_ID, createdAt: at(5), body, mentions: [], reactions: { '👍': [ME_ID] }, editedAt: null, rev: 0, source: 'ui', replyCount: 0, lastReplyAt: null, parentModule: 'messenger', ...over }, { aclRef: discussionId });

const ALL: ClientEntity[] = [
  ent(ids.general, CHANNEL, 'messenger', '#general', { kind: 'channel', name: 'general', topic: 'Everyone in the space', isPrivate: false, mode: 'threads', discussionId: ids.dGeneral, memberIds: [ME_ID, OTHER_ID], createdBy: ME_ID, createdAt: at(600), archived: false }),
  ent(ids.dm, CHANNEL, 'messenger', 'Direct message', { kind: 'dm', name: null, topic: '', isPrivate: true, mode: 'chat', discussionId: ids.dDm, memberIds: [ME_ID, OTHER_ID], createdBy: ME_ID, createdAt: at(500), archived: false }),
  discussion(ids.dGeneral, '#general', {}),
  discussion(ids.dDm, 'Direct message', { audience: [ME_ID, OTHER_ID] }),
  discussion(ids.dTask, 'Pack for the trip', { ownerModule: null, subjectId: ids.task, subjectType: 'tasks.task', parentModule: 'tasks' }),
  ent(ids.task, 'tasks.task', 'tasks', 'Pack for the trip', { key: 'GEN-1', title: 'Pack for the trip', assigneeId: ME_ID, watcherIds: [ME_ID] }),
  message(ids.root, ids.dGeneral, 'Can we ship on Friday? D-1 says yes', { replyCount: 1, lastReplyAt: at(2) }),
  message(ids.reply, ids.dGeneral, 'Yes', { parentId: ids.root, authorId: ME_ID, createdAt: at(2) }),
  message(ids.dmMsg, ids.dDm, 'Bob, can you send the numbers?', { authorId: ME_ID }),
  ent(ids.read, READ_STATE, 'messenger', 'Read state', { channelId: ids.general, accountId: ME_ID, lastReadAt: at(30), unreadTop: 1, unreadAll: 2, topics: { [ids.root]: { n: 1, top: true, readAt: at(30) } }, createdAt: at(600) }),
  ent(ids.topic, TOPIC, 'messenger', 'Friday release', { channelId: ids.general, discussionId: ids.dGeneral, messageId: ids.root, title: 'Friday release', titledBy: ME_ID, ai: true, createdAt: at(4) }, { aclRef: ids.dGeneral }),
  ent(ids.status, STATUS, 'messenger', 'In a meeting', { accountId: OTHER_ID, emoji: '📅', text: 'In a meeting', until: new Date(Date.now() + 3_600_000).toISOString(), away: false, updatedAt: at(10) }),
  ent(ids.fwd, FORWARD, 'messenger', 'Forward', { messageId: ids.reply, channelId: ids.general, sourceId: ids.dmMsg, sourceChannelId: ids.dm, createdBy: ME_ID, createdAt: at(2) }, { aclRef: ids.dGeneral }),
  ent(ids.pref, SIDEBAR_PREF, 'messenger', 'Sidebar', { accountId: ME_ID, starred: [ids.general], channelOrder: [ids.general] }),
  ent(ids.dec, DECISION, 'messenger', 'Ship on Friday', { number: 1, key: 'D-1', text: 'Ship on Friday', decidedBy: [ME_ID, OTHER_ID], decidedAt: at(20), status: 'active', supersededBy: null, supersedes: null, sourceMessageId: ids.root, discussionId: ids.dGeneral, channelId: ids.general, projectId: null, createdBy: ME_ID, createdAt: at(20) }, { aclRef: ids.dGeneral }),
  ent(ids.obj, OBJECT_READ, 'messenger', 'Object discussion', { discussionId: ids.dTask, subjectId: ids.task, accountId: ME_ID, why: 'follower', lastReadAt: at(50), unread: 1, createdAt: at(300) }),
];

const me = testMe(['messenger', 'tasks'], ['messenger.channel.create', 'messenger.channel.update', 'messenger.decision.record', 'messenger.decision.update', 'core.message.post']);
const screens = ['', `c/${ids.general}`, `c/${ids.general}/t/${ids.root}`, `c/${ids.dm}`, 'browse', 'decisions', `decisions?channel=${ids.general}`, `o/${ids.dTask}`];

function Sidebar() {
  return createElement('pre', null, JSON.stringify(useMessengerSidebar().map((s) => ({ id: s.id, title: s.title, rows: s.rows.length }))));
}

function renderAll(entities: ClientEntity[], as = me) {
  const store = storeOf(entities);
  const out: string[] = [];
  for (const sub of screens) out.push(renderAt('messenger', createElement(messengerClient.View), sub, store, as));
  for (const El of [MobileChats as ComponentType, Sidebar]) out.push(renderAt('messenger', createElement(El), '', store, as));
  out.push(renderAt('messenger', createElement(DecisionCard, { id: ids.dec }), '', store, as));
  out.push(renderAt('messenger', createElement(PersonMessenger, { accountId: OTHER_ID }), '', store, as));
  pure(entities, store);
  return out;
}

/** The palette, opening each entity, the tab titles and the predictions that read a current snapshot. */
function pure(all: ClientEntity[], store: SyncStore) {
  palette({ query: 'gen', execute: () => {}, can: () => true, navigate: () => {}, openModule: () => {}, openEntity: () => {}, entities: (t: string) => all.filter((e) => e.type === t) });
  for (const id of Object.values(ids)) openEntity(id, { navigate: () => {} } as unknown as Parameters<typeof openEntity>[1]);
  for (const sub of screens) messengerClient.tabTitle?.(sub.split('?')[0]!.split('/').filter(Boolean), store);
  const p = makePredictors(() => all);
  const ctx = { get: (id: string) => all.find((e) => e.id === id), actorId: ME_ID, now: new Date().toISOString() };
  const inputs: Array<[string, Record<string, unknown>]> = [
    ['messenger.channel.update', { id: ids.general, name: 'all-hands' }],
    ['messenger.channel.join', { id: ids.general }],
    ['messenger.member.remove', { id: ids.general, accountId: OTHER_ID }],
    ['messenger.channel.archive', { id: ids.general }],
    ['messenger.dm.open', { id: randomUUID(), discussionId: randomUUID(), memberIds: [OTHER_ID] }],
    ['messenger.read.mark', { channelId: ids.general }],
    ['messenger.read.topic', { channelId: ids.general, messageId: ids.root }],
    ['messenger.object.read', { discussionId: ids.dTask }],
    ['messenger.topic.setTitle', { channelId: ids.general, messageId: ids.root, title: 'New title' }],
    ['messenger.sidebar.arrange', { starred: [ids.dm] }],
    ['messenger.status.set', { text: 'Lunch', until: null }],
  ];
  for (const [command, input] of inputs) p[command]?.(input, ctx);
}

/** What the screens say about AI, on a server with it or without. */
const mentions = (ai: boolean) => [ALL, ALL.filter((e) => e.type !== DECISION)].flatMap((all) => renderAll(all, { ...me, ai: { enabled: ai, transcripts: ai } })).join('\n').match(/\bAI\b|⌘J|✦/g) ?? [];

describe('messenger screens with every key of a snapshot withheld in turn (K6)', () => {
  it('the full snapshots render every screen (the baseline of this test)', () => {
    const html = renderAll(ALL).join('\n');
    expect(html).toContain('general');
    expect(html).toContain('Ship on Friday');
    expect(html).not.toMatch(/Invalid Date|NaN|>undefined</);
  });

  it('a server without AI: no screen mentions it (README: no key, no AI controls)', () => {
    expect(mentions(true)).not.toEqual([]);
    expect(mentions(false)).toEqual([]);
  });

  // the messenger's types, and another module's object it shows (a task in Objects: read through its optional fields)
  for (const e of ALL.filter((x) => x.module !== 'core')) {
    it(`${e.type} “${e.title}”: no key missing breaks a screen`, () => {
      const failures: string[] = [];
      for (const [key, without] of withoutEachKey(e)) {
        try {
          const html = renderAll(replaced(ALL, without)).join('\n');
          const junk = /Invalid Date|NaN|>undefined<|undefined(?=[ ·,])/.exec(html);
          if (junk) failures.push(`${key}: draws “${junk[0]}” near “${html.slice(Math.max(0, junk.index - 80), junk.index + 20)}”`);
        } catch (err) {
          failures.push(`${key}: ${(err as Error).message.split('\n')[0]}${process.env.K6_STACK ? (err as Error).stack : ''}`);
        }
      }
      expect(failures).toEqual([]);
    });
  }

  it('every key of a messenger type has a neutral value', () => {
    for (const e of ALL.filter((x) => x.module === 'messenger')) expect(Object.keys(MESSENGER_DEFAULTS[e.type]!).toSorted()).toEqual(Object.keys(e.data).toSorted());
  });
});
