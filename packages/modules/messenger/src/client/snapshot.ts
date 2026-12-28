/**
 * K6 (ADR 0014 §3, ADR 0018 §5): an admin may make any field of a messenger type non-public, and the server then sends the
 * snapshot WITHOUT that key. The client reads its entities through this table of neutral values (no name, no topic, no
 * members, no date), so a screen draws a neutral state instead of throwing. `satisfies` keeps each table complete.
 * Messages, discussions and files are the core's types — never cut — and need none.
 */
import { complete, completeData, type ClientEntity, type SnapshotDefaults } from '@koles/client';
import {
  CHANNEL,
  DECISION,
  FORWARD,
  OBJECT_READ,
  READ_STATE,
  SIDEBAR_PREF,
  STATUS,
  TOPIC,
  type ChannelData,
  type DecisionData,
  type ForwardData,
  type ObjectReadData,
  type ReadStateData,
  type SidebarPrefData,
  type StatusData,
  type TopicData,
} from '../shared.ts';

export const MESSENGER_DEFAULTS: SnapshotDefaults = {
  [CHANNEL]: { kind: 'channel', name: null, topic: '', isPrivate: false, mode: 'threads', discussionId: '', memberIds: [], createdBy: '', createdAt: '', archived: false } satisfies ChannelData,
  [READ_STATE]: { channelId: '', accountId: '', lastReadAt: '', unreadTop: 0, unreadAll: 0, topics: {}, createdAt: '' } satisfies ReadStateData,
  [TOPIC]: { channelId: '', discussionId: '', messageId: '', title: '', titledBy: '', ai: false, createdAt: '' } satisfies TopicData,
  [STATUS]: { accountId: '', emoji: '', text: '', until: null, away: false, updatedAt: '' } satisfies StatusData,
  [FORWARD]: { messageId: '', channelId: '', sourceId: '', sourceChannelId: null, createdBy: '', createdAt: '' } satisfies ForwardData,
  [SIDEBAR_PREF]: { accountId: '', starred: [], channelOrder: [] } satisfies SidebarPrefData,
  [DECISION]: {
    number: 0,
    key: '',
    text: '',
    decidedBy: [],
    decidedAt: '',
    status: 'active',
    supersededBy: null,
    supersedes: null,
    sourceMessageId: null,
    discussionId: null,
    channelId: null,
    projectId: null,
    createdBy: '',
    createdAt: '',
  } satisfies DecisionData,
  [OBJECT_READ]: { discussionId: '', subjectId: '', accountId: '', why: 'follower', lastReadAt: null, unread: 0, createdAt: '' } satisfies ObjectReadData,
};

/** A messenger entity with every key of its type present (a withheld one takes its neutral value). */
export const snap = <E extends ClientEntity>(e: E): E => complete(e, MESSENGER_DEFAULTS);
/** The snapshot of a messenger entity, complete, typed. */
// Caller-declared data shape over the untyped store — the type parameter is the API.
// eslint-disable-next-line typescript/no-unnecessary-type-parameters
export const dataOf = <D>(e: ClientEntity): D => completeData<D>(e, MESSENGER_DEFAULTS);
