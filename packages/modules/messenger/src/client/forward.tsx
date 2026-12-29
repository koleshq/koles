/**
 * Forwarding (M4; mod-messenger-ux «Сообщение — на канал в сайдбаре → переслать со ссылкой на оригинал», prototype
 * `forwardMessage` and `MessageRow` forwarded block):
 *
 *   how      “Forward…” in a message's menu (the `messageActions` slot — in any discussion, a task's too): a dialog of the
 *            channels and DMs I am in and the people of the space (a DM opens with them), an optional line of my own; or a
 *            message dragged (its ⠿ handle) onto a channel or DM in the sidebar (`SidebarRow.accept`, D39). Not into an
 *            archived channel (read-only, ADR 0019 §2) — it is not offered, and the server refuses it. Undo from the toast.
 *   shows    “↪ Forwarded from #channel · Alex” above the forwarder's line, then the original — its text and its files (a
 *            voice message plays) — read in the reader's own rights; “View original” opens it where it is, scrolled to and
 *            flashed (M1 `?m=`). A reader who cannot see the original reads “a message in a private channel”, no text
 *            (mod-messenger «Размещение ≠ доступ»).
 */
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type FormEvent } from 'react';
import {
  Icon, type IconName,
  MESSAGE_DRAG_TYPE,
  RichText,
  fileUrl,
  formatBytes,
  timeLabel,
  useEntity,
  useFilesIndex,
  useMe,
  usePeople,
  useSlots,
  useStore,
  useToasts,
  useUndoToast,
  type BatchStep,
  type ClientEntity,
  type Me,
  type MessageActionsSlot,
  type MessageData,
  type MessageEntity,
  type SyncStore,
} from '@koles/client';
import { channelName, useChannels, type Channel } from './model.ts';
import type { ForwardData } from '../shared.ts';
import { Dialog } from './new-channel.tsx';
import { VoicePlayer, isVoice } from './voice-player.tsx';

/* ------------------------------------------------------------------ doing it */

/** Where a forward goes: a conversation, or a person (their DM — opened when there is none yet). */
export type ForwardTo = { channelId: string } | { personId: string };

/** The 1:1 DM with a person, if I have one. */
export function dmWith(list: readonly Channel[], me: string, person: string): Channel | undefined {
  const pair = [me, person].toSorted().join();
  return list.find((c) => c.kind === 'dm' && c.memberIds.join() === pair);
}

/** The steps of a forward (one transaction, one undo) and the conversation it lands in. */
export function forwardSteps(sourceId: string, to: ForwardTo, list: readonly Channel[], me: string, note = ''): { steps: BatchStep[]; channelId: string; messageId: string } {
  const steps: BatchStep[] = [];
  let channelId: string;
  if ('channelId' in to) channelId = to.channelId;
  else {
    const dm = dmWith(list, me, to.personId);
    channelId = dm?.id ?? crypto.randomUUID();
    if (!dm) steps.push({ command: 'messenger.dm.open', input: { id: channelId, discussionId: crypto.randomUUID(), memberIds: [to.personId] } });
  }
  const messageId = crypto.randomUUID();
  steps.push({ command: 'messenger.message.forward', input: { id: messageId, forwardId: crypto.randomUUID(), sourceId, channelId, ...(note.trim() ? { note: note.trim() } : {}) } });
  return { steps, channelId, messageId };
}

/** Conversations a forward may go to: mine, not archived. */
export const forwardable = (list: readonly Channel[]) => list.filter((c) => c.mine && !c.archived);

/** Forward — with the Undo toast (“Forwarded to #design”) and a way to open where it went. */
export function useForward() {
  const store = useStore();
  const me = useMe();
  const undo = useUndoToast();
  const toasts = useToasts();
  const { all } = useChannels();
  const host = useSlots();
  return useCallback((sourceId: string, to: ForwardTo, note?: string) => {
    const { steps, channelId, messageId } = forwardSteps(sourceId, to, all, me.account.id, note);
    const target = 'channelId' in to ? all.find((c) => c.id === to.channelId) : undefined;
    const where = target ? channelName(target, me) : (me.members.find((m) => 'personId' in to && m.id === to.personId)?.name ?? 'a direct message');
    const h = store.runBatch(steps);
    if (undo) undo.show(h.txId, `Forwarded to ${where}`, h);
    h.then(
      () => toasts?.show({ id: `forwarded:${messageId}`, text: `Forwarded to ${where} with a link to the original`, icon: 'forward', action: { label: 'Open', run: () => host.open(messageId) }, testId: 'forward-done' }),
      (e: unknown) => {
        if (!undo) toasts?.show({ id: `forward:${messageId}`, text: `Not forwarded: ${(e as Error).message}`, icon: 'warning' });
      },
    );
    return { channelId, messageId, done: h };
  }, [store, me, undo, toasts, all, host]);
}

/* ------------------------------------------------------------------ the menu item and the dialog */

let request: { messageId: string; n: number } | null = null;
let n = 0;
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};
export const forwardRequest = {
  open(messageId: string) {
    request = { messageId, n: ++n };
    emit();
  },
  close() {
    request = null;
    emit();
  },
  use() {
    return useSyncExternalStore(
      (l) => {
        listeners.add(l);
        return () => void listeners.delete(l);
      },
      () => request,
    );
  },
};

/**
 * “Forward…” in a message's menu (any discussion); not for a deleted message, and not in a read-only one (an archived
 * channel, ADR 0019 §2): its rows offer nothing to do — the drag handle is gone there too, so both ways agree.
 */
export const forwardActions: MessageActionsSlot = (m, ctx) => {
  const disc = m.discussionId ? (ctx.store.visible().get(m.discussionId)?.data as { readOnly?: boolean; archived?: boolean } | undefined) : undefined;
  if (m.deleted || disc?.readOnly || disc?.archived) return [];
  return [{ id: 'forward', title: 'Forward…', icon: 'forward', command: 'messenger.message.forward', run: () => forwardRequest.open(m.id) }];
};

/** Drawn by the module's background over any screen (a message's menu may be open in a task's discussion too). */
export function ForwardDialogHost() {
  const r = forwardRequest.use();
  if (!r) return null;
  return <ForwardDialog key={r.n} messageId={r.messageId} onClose={() => forwardRequest.close()} />;
}

interface Target {
  key: string;
  label: string;
  hint: string;
  icon: IconName;
  to: ForwardTo;
}

/** Channels and DMs I am in, then people I have no DM with — filtered by the query (name, person). */
export function forwardTargets(list: readonly Channel[], me: Pick<Me, 'members' | 'account'>, q: string): Target[] {
  const query = q.trim().toLowerCase().replace(/^[#@]/, '');
  const match = (s: string) => !query || s.toLowerCase().includes(query);
  const conv = forwardable(list)
    .map((c) => ({ key: c.id, label: channelName(c, me), hint: c.kind === 'dm' ? 'Direct message' : c.isPrivate ? 'Private channel' : 'Channel', icon: (c.kind === 'dm' ? 'at' : c.isPrivate ? 'lock' : 'hash') as IconName, to: { channelId: c.id } as ForwardTo }))
    .filter((t) => match(t.label))
    .toSorted((a, b) => (a.icon === 'at' ? 1 : 0) - (b.icon === 'at' ? 1 : 0) || a.label.localeCompare(b.label));
  const people = me.members
    .filter((p) => p.id !== me.account.id && p.role !== 'guest' && !dmWith(list, me.account.id, p.id) && match(p.name || p.email))
    .map((p) => ({ key: `p:${p.id}`, label: p.name || p.email, hint: 'New direct message', icon: 'at' as const, to: { personId: p.id } as ForwardTo }));
  return [...conv, ...people].slice(0, 50);
}

function ForwardDialog({ messageId, onClose }: { messageId: string; onClose: () => void }) {
  const me = useMe();
  const { all } = useChannels();
  const forward = useForward();
  const people = usePeople();
  const src = useEntity<MessageData>(messageId);
  const [q, setQ] = useState('');
  const [note, setNote] = useState('');
  const [index, setIndex] = useState(0);
  const targets = useMemo(() => forwardTargets(all, me, q), [all, me, q]);
  const pick = (t: Target | undefined) => {
    if (!t) return;
    forward(messageId, t.to, note);
    onClose();
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    pick(targets[Math.min(index, targets.length - 1)]);
  };
  return (
    <Dialog title="Forward message" onClose={onClose} testId="forward-dialog">
      {src && (
        <div className="mb-3 rounded-md border-l-2 border-zinc-300 bg-zinc-50 px-2.5 py-1.5 text-[12.5px] text-zinc-600">
          <span className="font-semibold text-zinc-800">{people.author(src.data)}</span> <span className="line-clamp-2">{src.data.body || 'Voice message or files'}</span>
        </div>
      )}
      <form onSubmit={submit}>
        <input
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setIndex(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              setIndex((i) => Math.max(0, Math.min(targets.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1))));
            }
          }}
          autoFocus
          placeholder="Forward to a channel, a DM or a person"
          aria-label="Forward to"
          className="mb-1.5 w-full rounded-md border border-zinc-200 px-2.5 py-1.5 text-[13px] outline-none focus:border-copper-400"
          data-testid="forward-search"
        />
        <ul role="listbox" aria-label="Where to" className="mb-2 max-h-64 overflow-y-auto rounded-md border border-zinc-100" data-testid="forward-targets">
          {targets.map((t, i) => (
            <li key={t.key}>
              <button
                type="button"
                role="option"
                aria-selected={i === index}
                onMouseEnter={() => setIndex(i)}
                onClick={() => pick(t)}
                className={`flex h-8 w-full items-center gap-2 px-2.5 text-left text-[13px] ${i === index ? 'bg-copper-50 text-copper-900' : 'hover:bg-zinc-50'}`}
                data-testid="forward-target"
                data-label={t.label}
              >
                <Icon name={t.icon} size={14} className="text-zinc-400" />
                <span className="flex-1 truncate">{t.label}</span>
                <span className="text-[11.5px] text-zinc-400">{t.hint}</span>
              </button>
            </li>
          ))}
          {!targets.length && <li className="px-2.5 py-2 text-[12.5px] text-zinc-400">Nothing matches.</li>}
        </ul>
        <input
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Add a message (optional)"
          aria-label="Your message"
          className="mb-3 w-full rounded-md border border-zinc-200 px-2.5 py-1.5 text-[13px] outline-none focus:border-copper-400"
          data-testid="forward-note"
        />
        <div className="flex items-center gap-2">
          <span className="flex-1 text-[11.5px] text-zinc-400">↑↓ to choose · Enter to forward · it links to the original</span>
          <button type="button" onClick={onClose} className="rounded-md px-3 py-1.5 text-[13px] text-zinc-500 hover:bg-zinc-100">
            Cancel
          </button>
          <button type="submit" disabled={!targets.length} className="rounded-md bg-primary px-3 py-1.5 text-[13px] font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50" data-testid="forward-submit">
            Forward
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ the sidebar drop (D39) */

/** What a message's drag handle carries (`MESSAGE_DRAG_TYPE`): its id at least. */
export function draggedMessage(raw: string): string | null {
  try {
    const v = JSON.parse(raw) as { id?: unknown };
    return typeof v.id === 'string' ? v.id : null;
  } catch {
    return null;
  }
}

/** A sidebar row that takes a dragged message and forwards it there (an archived channel or one I left takes nothing). */
export function forwardDrop(c: Channel, forward: (sourceId: string, to: ForwardTo) => unknown) {
  if (!c.mine || c.archived) return undefined;
  return {
    type: MESSAGE_DRAG_TYPE,
    label: 'Forward here',
    drop: (raw: string) => {
      const id = draggedMessage(raw);
      if (id) forward(id, { channelId: c.id });
    },
  };
}

/* ------------------------------------------------------------------ the forwarded block */

type Source = { state: 'loading' } | { state: 'hidden' } | { state: 'ok'; e: ClientEntity & { data: MessageData } };
const fetched = new Map<string, Promise<ClientEntity | null>>();

/** The original in the reader's rights: from the store, else read once (`GET /v1/entities/:id`); none — hidden (or gone). */
function useSource(store: SyncStore, id: string): Source {
  const local = useEntity<MessageData>(id);
  const [remote, setRemote] = useState<{ id: string; e: ClientEntity | null } | null>(null);
  useEffect(() => {
    if (local) return undefined;
    let live = true;
    let p = fetched.get(id);
    if (!p) {
      p = store.http<{ entity: ClientEntity }>('GET', `/v1/entities/${id}`).then(
        (x) => x.entity,
        () => null,
      );
      fetched.set(id, p);
      // a later look asks again (the reader may be let in, the original deleted)
      void p.finally(() => setTimeout(() => fetched.delete(id), 30_000));
    }
    void p.then((e) => live && setRemote({ id, e }));
    return () => {
      live = false;
    };
  }, [store, id, local]);
  const e = local ?? (remote?.id === id ? remote.e : undefined);
  if (e === undefined) return { state: 'loading' };
  if (!e || e.type !== 'core.message' || (e.data as Partial<MessageData>).deleted) return { state: 'hidden' };
  return { state: 'ok', e: e as ClientEntity & { data: MessageData } };
}

/** How long an empty message may wait for its files before it stops saying “Uploading…”. */
const UPLOADING_MS = 60_000;

/**
 * Above a message's own line (`RowActions.decor.before`): a forward's original; a message posted without text whose file
 * is still on its way (a voice message between its post and its upload) — “Uploading…”, not an empty row. Nothing else.
 */
export function MessageLead({ m, files, fwd }: { m: MessageEntity; files: readonly unknown[]; fwd: ForwardData | undefined }) {
  if (fwd) return <Forwarded sourceId={fwd.sourceId} sourceChannelId={fwd.sourceChannelId} />;
  if (!m.data.body && !files.length) return <Uploading createdAt={m.data.createdAt} />;
  return null;
}

function Uploading({ createdAt }: { createdAt: string }) {
  const [seenAt] = useState(() => Date.now());
  if (seenAt - Date.parse(createdAt) >= UPLOADING_MS) return null;
  return (
    <div className="text-[12.5px] text-zinc-400" data-testid="message-uploading">
      Uploading…
    </div>
  );
}

function Forwarded({ sourceId, sourceChannelId }: { sourceId: string; sourceChannelId: string | null }) {
  const store = useStore();
  const me = useMe();
  const people = usePeople();
  const host = useSlots();
  const { byId, byDiscussion } = useChannels();
  const src = useSource(store, sourceId);
  const filesOf = useFilesIndex();
  if (src.state !== 'ok')
    return (
      <div className="mt-0.5 mb-1 flex items-center gap-1.5 border-l-2 border-zinc-300 pl-2 text-[12px] text-zinc-500" data-testid={src.state === 'hidden' ? 'forward-private' : 'forward-loading'}>
        <Icon name="forward" size={13} /> Forwarded {src.state === 'hidden' ? '· a message in a private channel' : 'message…'}
      </div>
    );
  const d = src.e.data;
  const c = (sourceChannelId && byId.get(sourceChannelId)) || (d.discussionId ? byDiscussion.get(d.discussionId) : undefined);
  const where = c ? channelName(c, me) : null;
  const files = filesOf(src.e.id);
  return (
    <div className="mt-0.5 mb-1 max-w-[560px] border-l-2 border-zinc-300 pl-2.5" data-testid="forward" data-source={src.e.id}>
      <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-zinc-500">
        <span>
          <Icon name="forward" size={13} /> Forwarded from {where ? <span data-testid="forward-where">{where}</span> : 'a discussion'} · <span className="font-medium text-zinc-700" data-testid="forward-author">{people.author(d)}</span> · {timeLabel(d.createdAt)}
        </span>
        <button type="button" onClick={() => host.open(src.e.id)} className="inline-flex items-center gap-0.5 text-copper-700 hover:underline" data-testid="forward-open">
          View original <Icon name="arrowOut" size={12} />
        </button>
      </div>
      {d.body && <RichText text={d.body} selfId={me.account.id} className="text-[13.5px] text-zinc-800" />}
      {files.length > 0 && (
        <div className="mt-1 flex flex-col gap-1.5">
          {files.map((f) =>
            isVoice(f) ? (
              <VoicePlayer key={f.id} file={f} readOnly />
            ) : (
              <a key={f.id} href={fileUrl(store, f.id, true)} className="inline-flex w-fit items-center gap-2 rounded-lg border border-zinc-200 px-2.5 py-1 text-[12.5px] hover:bg-zinc-50">
                <Icon name="file" size={14} /> {f.data.name} <span className="text-zinc-400">{formatBytes(f.data.size)}</span>
              </a>
            ),
          )}
        </div>
      )}
    </div>
  );
}
