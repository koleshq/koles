/**
 * The phone's Chats tab (MB2, plan § MB2, D37, D47, Q2 — the desktop's theme; prototype `mobile/MobileApp.tsx:288`,
 * `mobile/parts.tsx` — behaviour, not code): two tiers — **Moving** (something new for me: unread, a question or a mention
 * waiting on me, a new topic / decision / task / proposal) with a gist line, and **Quiet** (one line: the last message).
 * What a row says is `gist.ts` — deterministic, from the graph, no AI. The glyph says the kind of conversation instead of
 * `#` on every row: a `threads` channel — a stack of topics, `chat` — a bubble, an object's discussion — its module's icon,
 * a DM — the person; a lock marks a private one.
 *
 * A row opens the conversation on the phone's stack (`c/<id>`; an object's discussion `o/<discussionId>` — the messenger's
 * own screen of it, “Open in …” for the object); a topic or a thread opens over the channel from there.
 *
 * The last message of a conversation is shown only when the store holds it: the list asks for the first page of the ones
 * that have messages but none in the store — the same page the conversation's feed reads, so opening it is instant.
 */
import { useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { Avatar, DISCUSSION_TYPE, FILE_TYPE, INBOX_TYPE, MESSAGE_TYPE, ageLabel, feedQuery, rootOf, useEntities, useMe, useModulePath, useStore, type DiscussionData, type FileData, type InboxItemData, type MessageData } from '@koles/client';
import { DECISION, OBJECT_READ, type DecisionData, type ObjectReadData } from '../../shared.ts';
import { channelName, useChannels } from '../model.ts';
import { useObjects } from '../objects.tsx';
import { chatTiers, factText, gistText, markerText, type ChatRow, type Fact, type GistInput } from './gist.ts';
import { dataOf } from '../snapshot.ts';

/* ------------------------------------------------------------------ the input, from the store */

/** What the gist reads: my conversations, the messages, decisions, sources and inbox items the store holds. */
function useGistInput(): GistInput {
  const me = useMe();
  const store = useStore();
  const { all } = useChannels();
  const objects = useObjects();
  // each type read on its own: the gist is rebuilt when one of them (or a relation) changes, not on every store change
  const messageE = useEntities(MESSAGE_TYPE);
  const fileE = useEntities(FILE_TYPE);
  const decisionE = useEntities(DECISION);
  const inboxE = useEntities(INBOX_TYPE);
  const markE = useEntities(OBJECT_READ);
  const discussionE = useEntities(DISCUSSION_TYPE);
  const rv = useSyncExternalStore(store.subscribe, store.relationsVersion);
  return useMemo(() => {
    const vis = store.visible();
    const messages: GistInput['messages'][number][] = [];
    const files: Array<{ parentId: string; mime: string }> = [];
    const decisions: GistInput['decisions'][number][] = [];
    const inbox: GistInput['inbox'][number][] = [];
    const discussions = new Map<string, { lastMessageAt: string | null; messageCount: number }>();
    const marks = new Map<string, ObjectReadData>();
    for (const e of messageE) {
      const m = e.data as unknown as MessageData;
      messages.push({ id: e.id, discussionId: m.discussionId, parentId: m.parentId, authorId: m.authorId, authorName: m.authorName, body: m.body, createdAt: m.createdAt, deleted: !!m.deleted });
    }
    for (const e of fileE) {
      const f = e.data as unknown as FileData;
      files.push({ parentId: f.parentId, mime: f.mime });
    }
    for (const e of decisionE) {
      const x = dataOf<DecisionData>(e);
      decisions.push({ id: e.id, text: x.text, status: x.status, channelId: x.channelId, discussionId: x.discussionId, createdBy: x.createdBy, createdAt: x.createdAt });
    }
    for (const e of inboxE) {
      const i = e.data as unknown as InboxItemData;
      if (i.recipientId === me.account.id) inbox.push({ id: e.id, openId: i.openId, kind: i.kind, state: i.state, actorId: i.actorId, createdAt: i.createdAt });
    }
    for (const e of markE) {
      const r = dataOf<ObjectReadData>(e);
      if (r.accountId === me.account.id) marks.set(r.discussionId, r);
    }
    for (const e of discussionE) {
      const x = e.data as unknown as DiscussionData;
      discussions.set(e.id, { lastMessageAt: x.lastMessageAt, messageCount: x.messageCount });
    }
    const sources: GistInput['sources'][number][] = [];
    for (const list of store.relationIndex().values())
      for (const r of list) {
        if (r.type !== 'core.related' || r.meta?.kind !== 'source' || vis.get(r.toId)?.type !== MESSAGE_TYPE) continue;
        if (sources.some((s) => s.objectId === r.fromId && s.messageId === r.toId)) continue;
        const o = vis.get(r.fromId);
        const key = (o?.data as { key?: unknown } | undefined)?.key;
        sources.push({ objectId: r.fromId, messageId: r.toId, label: typeof key === 'string' && key ? key : (o?.title ?? 'An object'), decision: o?.type === DECISION, createdBy: r.createdBy, createdAt: r.createdAt });
      }
    const names = new Map(me.members.map((m) => [m.id, m.name || m.email]));
    const channels = all
      .filter((c) => c.mine && !c.archived)
      .map((c) => ({ id: c.id, kind: c.kind, title: channelName(c, me), mode: c.mode, isPrivate: c.isPrivate, memberIds: c.memberIds, discussionId: c.discussionId, createdAt: c.createdAt, unread: c.unread, read: c.read }));
    const objs = objects.map((o) => {
      const mark = marks.get(o.discussionId);
      return { discussionId: o.discussionId, subjectId: o.subjectId, title: o.label, icon: o.icon, unread: o.unread, lastReadAt: mark?.lastReadAt ?? null, createdAt: mark?.createdAt ?? o.at };
    });
    return { me: me.account.id, names, channels, objects: objs, discussions, messages, files, decisions, sources, inbox, ai: me.ai?.enabled !== false };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `rv` is the relations' version: `relationIndex()` is read from it
  }, [store, rv, messageE, fileE, decisionE, inboxE, markE, discussionE, all, objects, me]);
}

/** Conversations whose preview needs their first page, asked once per session each, a few at a time. */
const asked = new Set<string>();
const PREFETCH_AT_ONCE = 3;

function usePreviewPrefetch(rows: readonly ChatRow[], input: GistInput) {
  const store = useStore();
  const want = useMemo(() => {
    const held = new Set(input.messages.map((m) => m.discussionId));
    return rows.filter((r) => (input.discussions.get(r.discussionId)?.messageCount ?? 0) > 0 && !held.has(r.discussionId) && !asked.has(r.discussionId)).map((r) => r.discussionId);
  }, [rows, input]);
  useEffect(() => {
    let live = true;
    const queue = [...want];
    const next = (): Promise<void> => {
      const id = queue.shift();
      if (!id || !live) return Promise.resolve();
      asked.add(id);
      const vis = store.visible();
      const root = rootOf({ discussionId: id }, vis.get(id), undefined) ?? id;
      return store.loadPage(feedQuery(root)).then(next, next);
    };
    for (let i = 0; i < PREFETCH_AT_ONCE; i++) void next();
    return () => {
      live = false;
    };
  }, [want, store]);
}

/* ------------------------------------------------------------------ the screen */

export function MobileChats() {
  const input = useGistInput();
  const { moving, quiet } = useMemo(() => chatTiers(input), [input]);
  const all = useMemo(() => [...moving, ...quiet], [moving, quiet]);
  usePreviewPrefetch(all, input);
  const path = useModulePath();
  const open = (r: ChatRow) => path.navigate(r.path);
  if (!all.length) return <p className="px-4 py-6 text-[13.5px] text-muted">No conversations yet.</p>;
  return (
    <div className="pb-6" data-testid="mobile-chats">
      <Eyebrow title="Moving" count={moving.length} testId="mobile-chats-moving" />
      {moving.length === 0 && (
        <p className="px-4 py-3 text-[13.5px] text-muted" data-testid="mobile-chats-all-quiet">
          Nothing new. Everything is read.
        </p>
      )}
      {moving.map((r) => (
        <MovingRow key={r.id} r={r} onOpen={() => open(r)} />
      ))}
      {quiet.length > 0 && <Eyebrow title="Quiet" count={quiet.length} testId="mobile-chats-quiet" />}
      {quiet.map((r) => (
        <QuietRow key={r.id} r={r} onOpen={() => open(r)} />
      ))}
    </div>
  );
}

function Eyebrow({ title, count, testId }: { title: string; count: number; testId: string }) {
  return (
    <div className="flex items-center gap-2 px-4 pt-4 pb-1.5" data-testid={testId}>
      <span className="text-[11.5px] font-semibold tracking-wide text-muted uppercase">{title}</span>
      <span className="text-[11.5px] text-faint tabular-nums">{count}</span>
      <span className="h-px flex-1 bg-line" />
    </div>
  );
}

/** The row's attributes the tests and the shell read (`data-channel` — a channel's name, else its id). */
const rowAttrs = (r: ChatRow, tier: 'moving' | 'quiet') => ({
  'data-testid': 'mobile-chat',
  'data-channel': r.kind === 'channel' ? r.title.replace(/^#/, '') : r.id,
  'data-kind': r.kind,
  'data-mode': r.mode,
  'data-tier': tier,
  'data-unread': r.unread || undefined,
});

function MovingRow({ r, onOpen }: { r: ChatRow; onOpen: () => void }) {
  const unread = r.unread > 0;
  return (
    <button type="button" onClick={onOpen} aria-label={`${r.title}. ${gistText(r)}`} className="flex w-full gap-3 px-4 pt-3 text-left active:bg-hover" {...rowAttrs(r, 'moving')}>
      <span className="pt-0.5">
        <Glyph r={r} size={38} strong={unread} />
      </span>
      <span className="min-w-0 flex-1 border-b border-line pb-3">
        <span className="flex items-baseline gap-3">
          <span className={`min-w-0 flex-1 truncate text-[15.5px] leading-tight ${unread || r.marker ? 'font-semibold' : 'font-medium'}`}>{r.title}</span>
          <span className={`shrink-0 text-[11.5px] tabular-nums ${unread ? 'text-muted' : 'text-faint'}`}>{r.lastAt ? ageLabel(r.lastAt) : ''}</span>
        </span>
        <span className="mt-1 flex items-start gap-3">
          <Gist r={r} />
          {unread && (
            <span className="mt-px min-w-[2ch] shrink-0 rounded-full bg-accent px-1.5 text-center text-[11px] leading-4 font-semibold text-on-accent tabular-nums" aria-label={`${r.unread} unread`} data-testid="mobile-chat-unread">
              {r.unread}
            </span>
          )}
        </span>
      </span>
    </button>
  );
}

function QuietRow({ r, onOpen }: { r: ChatRow; onOpen: () => void }) {
  const p = r.facts.find((f) => f.kind === 'preview');
  return (
    <button type="button" onClick={onOpen} aria-label={r.title} className="flex h-12 w-full items-center gap-3 px-4 text-left active:bg-hover" {...rowAttrs(r, 'quiet')}>
      <Glyph r={r} size={26} />
      <span className="flex min-w-0 flex-1 items-baseline gap-2 border-b border-line py-3.5">
        <span className="max-w-[62%] min-w-0 shrink-0 truncate text-[14.5px]">{r.title}</span>
        <span className="min-w-0 flex-1 truncate text-[12.5px] text-faint" data-testid="mobile-chat-gist">
          {p ? factText(p) : ''}
        </span>
        <span className="shrink-0 text-[11px] text-faint tabular-nums">{r.lastAt ? ageLabel(r.lastAt) : 'No messages'}</span>
      </span>
    </button>
  );
}

/** The second line: the marker first (attention), then the facts, `·` between. */
function Gist({ r }: { r: ChatRow }) {
  const parts: ReactNode[] = [];
  if (r.marker)
    parts.push(
      <span key="m" className="font-medium text-accent-ink" data-marker={r.marker.kind}>
        <span className="mr-1.5 inline-block size-[7px] -translate-y-px rounded-full bg-accent" />
        {markerText(r)}
      </span>,
    );
  r.facts.forEach((f, i) => parts.push(<FactView key={i} f={f} />));
  return (
    <span className="line-clamp-2 min-w-0 flex-1 text-[13.5px] leading-[1.4] text-fg" data-testid="mobile-chat-gist">
      {parts.map((p, i) => (
        <span key={i}>
          {i > 0 && <span className="mx-1.5 text-faint">·</span>}
          {p}
        </span>
      ))}
    </span>
  );
}

function FactView({ f }: { f: Fact }) {
  const kind = { 'data-fact': f.kind };
  switch (f.kind) {
    case 'topics':
      return <span {...kind}>{factText(f)}</span>;
    case 'decided':
      return (
        <span {...kind}>
          <span aria-hidden="true">◆ </span>
          <span className="text-muted">decided </span>
          {f.text}
          {f.more > 0 && <span className="text-muted tabular-nums"> +{f.more}</span>}
        </span>
      );
    case 'task':
      return (
        <span className="font-mono text-[12.5px] text-muted" {...kind}>
          {f.labels.join(', ')}
        </span>
      );
    case 'proposed':
      return (
        <span className="text-muted" {...kind}>
          <span aria-hidden="true">◇ </span>
          {f.n > 1 ? `${f.n} proposed` : `proposed: ${f.text}`}
        </span>
      );
    case 'threads':
      return (
        <span className="text-muted" {...kind}>
          {factText(f)}
        </span>
      );
  }
  return (
    <span className="text-muted" {...kind}>
      {f.who && <span className="text-fg">{f.who}: </span>}
      {f.text}
    </span>
  );
}

/* ------------------------------------------------------------------ the glyph: what kind of conversation */

const stroke = { fill: 'none', stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round' } as const;

function Glyph({ r, size, strong = false }: { r: ChatRow; size: number; strong?: boolean }) {
  const me = useMe();
  const name = (id: string) => me.members.find((m) => m.id === id)?.name || me.members.find((m) => m.id === id)?.email || '?';
  let body: ReactNode;
  if (r.kind === 'dm' && r.people.length === 1) body = <Avatar id={r.people[0]!} name={name(r.people[0]!)} size={size} />;
  else if (r.kind === 'dm') {
    const s = Math.round(size * 0.62);
    body = (
      <span className="relative block" style={{ width: size, height: size }}>
        <span className="absolute top-0 left-0">
          <Avatar id={r.people[0]!} name={name(r.people[0]!)} size={s} />
        </span>
        <span className="absolute right-0 bottom-0 rounded-full ring-2 ring-[var(--bg)]">
          <Avatar id={r.people[1] ?? r.people[0]!} name={name(r.people[1] ?? r.people[0]!)} size={s} />
        </span>
      </span>
    );
  } else {
    const px = Math.round(size * 0.5);
    const w = strong ? 2 : 1.7;
    const icon =
      r.kind === 'object' ? (
        <span style={{ fontSize: Math.round(size * 0.46) }} aria-hidden="true">
          {r.icon ?? '💬'}
        </span>
      ) : r.mode === 'threads' ? (
        <svg width={px} height={px} viewBox="0 0 24 24" strokeWidth={w} {...stroke} aria-hidden="true">
          <path d="m12 3 9 5-9 5-9-5 9-5z" />
          <path d="m3 13 9 5 9-5" />
        </svg>
      ) : (
        <svg width={px} height={px} viewBox="0 0 24 24" strokeWidth={w} {...stroke} aria-hidden="true">
          <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" />
        </svg>
      );
    body = (
      <span className={`flex items-center justify-center rounded-lg border border-line bg-bg ${strong ? 'text-fg' : 'text-muted'}`} style={{ width: size, height: size }} data-glyph={r.kind === 'object' ? 'object' : r.mode}>
        {icon}
      </span>
    );
  }
  return (
    <span className="relative inline-flex shrink-0" style={{ width: size, height: size }}>
      {body}
      {r.isPrivate && r.kind === 'channel' && (
        <span className="absolute -right-1 -bottom-1 flex items-center justify-center rounded-sm border border-line bg-bg text-muted" style={{ width: Math.max(13, size * 0.4), height: Math.max(13, size * 0.4) }} aria-label="Private" data-private>
          <svg width={Math.max(8, Math.round(size * 0.24))} height={Math.max(8, Math.round(size * 0.24))} viewBox="0 0 24 24" strokeWidth={2.4} {...stroke} aria-hidden="true">
            <rect x="4" y="11" width="16" height="10" rx="2" />
            <path d="M8 11V7a4 4 0 0 1 8 0v4" />
          </svg>
        </span>
      )}
    </span>
  );
}

