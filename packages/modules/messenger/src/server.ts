/**
 * messenger — module manifest (server). The only file the core reads; it never imports anything else from here.
 * Channels (public / private), DMs (1:1 and groups), modes threads / chat, topic titles, members, read state, a person's
 * status —  § M1 (D25, D29–D31, D37, D41, D46), ADR 0009 and ADR 0018 §2, §3, §8: the
 * messages are the core's (`core.message` of the channel's standalone discussion, lazy, seen through it); the module keeps
 * the settings of the conversation. M2: decisions (`messenger.decision`, ADR 0010, D26 — a contract ready to move into the
 * core), AI titles of topics (the `ai` mark of `messenger.topic`); the cards, `linkify` and the extract chip are the
 * client's. M3: the inbox producers — a question in a DM, by name, a reply in a thread (`subscribers.ts`,
 * `domain/needs-you.ts`); the catch-up, the ⌘J panel and `@ai` are the client's over the core's AI v1 (ADR 0018 §4, D52).
 * M4: forwarding (`messenger.forward` + the `messenger.forwarded` edge — the original by a link, read in the reader's rights),
 * the status line with out of office and an end (the job `status-expire`); voice
 * messages are the core's files of a message, transcribed by the core's `Transcriber` after the upload (ADR 0018 §4, D40) —
 * the recorder and the player are the client's.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineModule } from '@koles/core';
import { channelCommands } from './commands/channels.ts';
import { readCommands } from './commands/reads.ts';
import { messengerQueries } from './commands/queries.ts';
import { topicCommands } from './commands/topics.ts';
import { sidebarCommands } from './commands/sidebar.ts';
import { decisionCommands } from './commands/decisions.ts';
import { statusCommands } from './commands/status.ts';
import { forwardCommands } from './commands/forward.ts';
import { objectCommands } from './commands/objects.ts';
import { needsCommands, subscribers } from './subscribers.ts';

// `needs.address` — the subscriber's command runs as the message's author (M3, ADR 0020): every role, a guest's question
// needs an answer too, and a guest's answer closes their items
const PERSON = ['channel.create', 'channel.update', 'channel.join', 'channel.leave', 'channel.invite', 'dm.open', 'read.mark', 'topic.title', 'status.set', 'channel.revert', 'sidebar.arrange', 'decision.record', 'decision.update', 'needs.address', 'message.forward'];

export default defineModule({
  name: 'messenger',
  version: '0.1.0',
  title: 'Messages',
  migrations: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations'),
  // D37: team spaces only — a personal space gets it when it becomes a team (or by hand)
  spaces: ['team'],
  entities: {
    // Found by its name and topic line (ADR 0016 §2); undo (ADR 0016 §4): back to the snapshot, a creation discarded.
    channel: { title: 'Channel', searchable: ['name', 'topic'], edit: 'channel.update', undo: { update: 'messenger.channel.revert', delete: 'messenger.channel.discard' } },
    // one person's (audience = them); the server moves its counters as messages arrive
    read_state: { title: 'Read state', undo: { update: 'messenger.read.revert', delete: 'messenger.read.discard' } },
    // lazy (ADR 0018 §1, D50: `createdAt` in data): grows with the conversation; its root of visibility is the discussion
    topic: { title: 'Topic', sync: 'lazy', searchable: ['title'], undo: { update: 'messenger.topic.revert', delete: 'messenger.topic.discard' } },
    // one person's line, seen by everyone of the space; the job `status-expire` clears it at its end (M4)
    status: { title: 'Status', undo: { update: 'messenger.status.revert', delete: 'messenger.status.discard' } },
    // M4: a forwarded message's link to its original, seen through the channel it went to; undo — gone with its message
    forward: { title: 'Forward', undo: { delete: 'messenger.forward.discard' } },
    // one person's arrangement of the sidebar (starred, channel order); undo — the earlier lists through the same command
    sidebar_pref: { title: 'Sidebar', undo: { update: 'messenger.sidebar.arrange', delete: 'messenger.sidebar.discard' } },
    // ADR 0010: found by its wording (the title) and its key `D-3`; seen through where it was made (`aclRef`); undo — back to
    // the snapshot, a recorded one discarded
    decision: { title: 'Decision', searchable: ['key'], edit: 'decision.update', undo: { update: 'messenger.decision.revert', delete: 'messenger.decision.discard' } },
    // D31, one person's mark of another module's object's discussion (the Objects section); the server moves its
    // counter as messages arrive, the person marks it read
    object_read: { title: 'Object discussion', undo: { update: 'messenger.object.revert', delete: 'messenger.object.discard' } },
  },
  // ADR 0010 «область»: a decision's project (the tasks module's object — `'*'`, the messenger does not depend on tasks)
  relations: {
    decision_project: { from: 'messenger.decision', to: '*', cardinality: 'one', title: 'Decision of the project' },
    // M4: a forwarded message → its original (both the core's `core.message`)
    forwarded: { from: 'core.message', to: 'core.message', cardinality: 'one', title: 'Forwarded from' },
  },
  permissions: {
    roles: {
      // `channel.manage` — change any channel (not only one's own); `channel.revert` — the undo's inverse commands
      owner: [...PERSON, 'channel.manage'],
      member: PERSON,
      // D41: a guest sees only the channels they are added to — no creating, joining, inviting or opening DMs
      guest: ['channel.leave', 'read.mark', 'topic.title', 'status.set', 'channel.revert', 'sidebar.arrange', 'needs.address', 'message.forward'],
    },
  },
  commands: { ...channelCommands, ...readCommands, ...topicCommands, ...statusCommands, ...forwardCommands, ...sidebarCommands, ...decisionCommands, ...needsCommands, ...objectCommands },
  queries: messengerQueries,
  // ADR 0024: the digest of MCP and links to messages
  agent: {
    decision: { type: 'decision', fields: { key: 'key', at: 'decidedAt', status: 'status' }, active: 'active' },
    unread: { type: 'read_state', fields: { place: 'channelId', count: 'unreadAll' } },
    messagePath: '/m/messenger/go/{id}',
  },
  // unread counters (`messenger.read.track`), the inbox producers (`messenger.needs.track`) and the Objects section
  // (`messenger.object.track`, D31) — `subscribers.ts`
  subscribes: subscribers,
  // M4: a status line clears itself at its end (“Out until Oct 3”), live — checked every minute
  jobs: { 'status-expire': { schedule: '* * * * *', command: 'messenger.status.expire' } },
  onEnable: async (run) => {
    await run('messenger.channel.create', { name: 'general', mode: 'chat', topic: 'Everyone in the space' });
  },
});
