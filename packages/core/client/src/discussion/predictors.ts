/**
 * Optimistic predictions of the core's discussion commands (ADR 0018 §2, ADR 0004): a posted message shows in the feed at
 * once, a reaction flips on click, an edit / delete applies before the server answers. The server's snapshot replaces the
 * prediction when the stream reaches the command; a refusal drops it (the store rolls back).
 */
import type { ClientEntity, Patch, PredictContext, Predictor } from '../store.ts';
import { DISCUSSION_TYPE, MESSAGE_TYPE, type DiscussionData, type MessageData } from './model.ts';

interface PostInput {
  id?: string;
  discussionId?: string;
  subjectId?: string;
  body: string;
  parentId?: string | null;
  mentions?: string[];
}

/** The entity title the server gives a message (the kernel's `excerptOf`): its text on one line, 80 characters at most. */
export function titleOf(body: string): string {
  const s = body.replace(/\s+/g, ' ').trim();
  return s.length > 80 ? `${s.slice(0, 79)}…` : s || 'Message';
}

/** A copy of a message with new data (and its title from the body). */
function withData(e: ClientEntity, data: Partial<MessageData>): ClientEntity {
  const next = { ...(e.data as unknown as MessageData), ...data };
  return { ...e, title: next.deleted ? 'Deleted message' : titleOf(next.body), data: next };
}

/** The thread counters of a message move with a reply (the server recounts; this is what the feed shows meanwhile). */
function bumpReplies(ctx: PredictContext, parentId: string | null | undefined, by: 1 | -1): Patch[] {
  const p = parentId ? ctx.get(parentId) : undefined;
  if (!p) return [];
  const d = p.data as unknown as MessageData;
  return [{ op: 'upsert', entity: withData(p, { replyCount: Math.max(0, (d.replyCount ?? 0) + by), ...(by > 0 ? { lastReplyAt: ctx.now } : {}) }) }];
}

function reacted(e: ClientEntity, emoji: string, actor: string, on: boolean): ClientEntity {
  const d = e.data as unknown as MessageData;
  const reactions = { ...d.reactions };
  const who = (reactions[emoji] ?? []).filter((x) => x !== actor);
  if (on) who.push(actor);
  if (who.length) reactions[emoji] = who;
  else delete reactions[emoji];
  return withData(e, { reactions });
}

export const DISCUSSION_PREDICTORS: Record<string, Predictor> = {
  'core.message.post': (i: PostInput, ctx) => {
    if (!i.id) return []; // no id — nothing to show under; the stream brings it
    const d = i.discussionId ? ctx.get(i.discussionId) : undefined;
    const subjectId = d ? ((d.data as unknown as DiscussionData).subjectId ?? null) : (i.subjectId ?? null);
    const subject = subjectId ? ctx.get(subjectId) : undefined;
    const aclRef = d ? (d.aclRef ?? d.id) : subjectId ? (subject?.aclRef ?? subjectId) : undefined;
    const parentModule = d ? (d.data as unknown as DiscussionData).parentModule : subject && subject.module !== 'core' ? subject.module : undefined;
    const data: MessageData = {
      discussionId: i.discussionId ?? null,
      subjectId,
      parentId: i.parentId ?? null,
      authorId: ctx.actorId,
      createdAt: ctx.now,
      body: i.body,
      mentions: i.mentions ?? [],
      reactions: {},
      editedAt: null,
      rev: 1,
      source: 'ui',
      replyCount: 0,
      lastReplyAt: null,
      ...(parentModule ? { parentModule } : {}),
    };
    const entity: ClientEntity = { id: i.id, type: MESSAGE_TYPE, module: 'core', title: titleOf(i.body), state: 'open', version: 0, ...(aclRef ? { aclRef } : {}), data: data as unknown as Record<string, unknown> };
    return [{ op: 'upsert', entity }, ...bumpReplies(ctx, i.parentId, 1)];
  },
  'core.message.edit': (i: { id: string; body: string; mentions?: string[] }, ctx) => {
    const e = ctx.get(i.id);
    if (!e) return [];
    const d = e.data as unknown as MessageData;
    return [{ op: 'upsert', entity: withData(e, { body: i.body, mentions: i.mentions ?? d.mentions ?? [], editedAt: ctx.now, rev: (d.rev ?? 1) + 1 }) }];
  },
  'core.message.delete': (i: { id: string }, ctx) => {
    const e = ctx.get(i.id);
    return [{ op: 'delete', id: i.id }, ...bumpReplies(ctx, (e?.data as unknown as MessageData | undefined)?.parentId, -1)];
  },
  'core.message.react': (i: { id: string; emoji: string }, ctx) => {
    const e = ctx.get(i.id);
    return e ? [{ op: 'upsert', entity: reacted(e, i.emoji, ctx.actorId, true) }] : [];
  },
  'core.message.unreact': (i: { id: string; emoji: string }, ctx) => {
    const e = ctx.get(i.id);
    return e ? [{ op: 'upsert', entity: reacted(e, i.emoji, ctx.actorId, false) }] : [];
  },
  'core.discussion.create': (i: { id?: string; title?: string; audience?: string[] | null }, ctx) => {
    if (!i.id || !i.title) return []; // a bound discussion is created by the server with its object's root
    const audience = i.audience ? [...new Set([...i.audience, ctx.actorId])].toSorted() : null;
    const data: DiscussionData = { subjectId: null, subjectType: null, ownerModule: null, title: i.title, messageCount: 0, lastMessageAt: null, createdBy: ctx.actorId, createdAt: ctx.now, audience };
    return [{ op: 'upsert', entity: { id: i.id, type: DISCUSSION_TYPE, module: 'core', title: i.title, state: 'open', version: 0, data: data as unknown as Record<string, unknown> } }];
  },
};
