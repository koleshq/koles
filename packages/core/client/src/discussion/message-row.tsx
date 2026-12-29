/**
 * One message in a feed or a thread (the prototype's `MessageRow`): the author's header (grouped with the previous message
 * of the same author within 5 minutes), the RichText body, quote, files, the modules' cards (`cards` slot) for the objects
 * it links to (and, with `RowActions.sourceCards`, for the objects made from it), reactions, the thread counter; on hover or focus — react, reply in thread, quote, drag to quote, and the
 * menu: edit (the author), delete with undo (the author, an owner/admin), copy, and the modules' `messageActions`.
 * An edited message says “edited”; a click lists its earlier texts (`GET /v1/messages/:id/revisions`).
 * A module draws parts of a row in its own screen (`RowActions.decor`, M4): a file it knows better, a mark at the author,
 * a block above the text.
 */
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import { Icon } from '../icons.tsx';
import { useMe, useStore } from '../react.tsx';
import { fileUrl, formatBytes, type FileData } from '../attachments.tsx';
import { messageActionsFor, SlotBoundary, useLinkifyContext, useSlots } from '../slots.ts';
import type { ClientEntity, ClientRelation } from '../store.ts';
import { Avatar, usePeople } from './mentions.tsx';
import { MESSAGE_DRAG_TYPE, messageOf, timeLabel, type MessageEntity, type Person } from './model.ts';
import { ReactionPicker, Reactions } from './reactions.tsx';
import { RichBlocks, linkedEntities, parseBlocks, parseOptions } from './rich-text.tsx';

export type FileEntity = ClientEntity & { data: FileData };

/**
 * How a module draws parts of a row on its own screen (M4) — passed with the row's actions, so its thread draws them too:
 * a file it knows better (a voice message's player instead of the file's chip), a mark at the author's avatar and name (a
 * status), a block above the text (a forwarded message's original).
 */
export interface RowDecor {
  /** Draw this file instead of the generic chip; null — the chip. */
  file?: (f: FileEntity, m: MessageEntity) => ReactNode | null;
  /** On the corner of the author's avatar (out of office). */
  avatar?: (authorId: string) => ReactNode;
  /** After the author's name (their status line's emoji). */
  author?: (authorId: string) => ReactNode;
  /** Above the text; `files` — the row's (none yet: its upload is on its way). */
  before?: (m: MessageEntity, files: readonly FileEntity[]) => ReactNode;
}

/** What a row asks its discussion to do — one stable object for every row. */
export interface RowActions {
  react: (id: string, emoji: string, on: boolean) => void;
  openThread: (id: string) => void;
  quote: (m: MessageEntity) => void;
  startEdit: (id: string) => void;
  cancelEdit: () => void;
  saveEdit: (id: string, body: string) => void;
  remove: (m: MessageEntity) => void;
  /** Scroll to a message of this discussion and flash it (a quote's original). */
  jump: (id: string) => void;
  /**
   * The discussion is read-only (ADR 0019 §2: an archived channel): rows are read, threads open, text is copied — no reaction,
   * reply, quote or edit (the server refuses them); an author or an admin still deletes.
   */
  readOnly?: boolean;
  /** The screen's own drawing of parts of the row (M4). */
  decor?: RowDecor;
  /**
   * Draw with the row the cards of the objects made from it — a task, a decision linked to the message by `core.related
   * {kind: 'source'}` (T1: the Discussion tab of a task, any `<Discussion>`). A screen that draws them under its rows itself
   * (the messenger's feed, M2 `SourceCards`) leaves it off.
   */
  sourceCards?: boolean;
}

export interface MessageRowProps {
  m: MessageEntity;
  showHeader: boolean;
  inThread?: boolean;
  editing: boolean;
  pending: boolean;
  files: readonly FileEntity[];
  relations: readonly ClientRelation[];
  /** Bumps to flash the row (a jump to it). */
  flash: number;
  actions: RowActions;
}

const MAX_CARDS = 3;
const NO_SUBSCRIPTION = () => () => undefined;
const NO_VERSION = () => 0;

export const MessageRow = memo(function MessageRow({ m, showHeader, inThread, editing, pending, files, relations, flash, actions }: MessageRowProps) {
  const me = useMe();
  const store = useStore();
  const host = useSlots();
  const ctx = useLinkifyContext();
  const people = usePeople();
  const d = m.data;
  const [menu, setMenu] = useState(false);
  const [picking, setPicking] = useState(false);
  const row = useRef<HTMLDivElement>(null);
  const mine = d.authorId === me.account.id;
  const manager = me.role === 'owner' || me.role === 'admin';

  useEffect(() => {
    if (!flash || !row.current) return;
    row.current.scrollIntoView({ block: 'center' });
    row.current.animate?.([{ backgroundColor: '#fef3c7' }, { backgroundColor: 'rgba(254, 243, 199, 0)' }], { duration: 1800, easing: 'ease-out' });
  }, [flash]);

  const mentions = useMemo<Person[]>(() => (d.mentions ?? []).flatMap((id) => people.byId.get(id) ?? []), [d.mentions, people.byId]);
  // A body some `linkify` rule may match follows the store (an object it names may appear or change later); the others do
  // not re-render on every change of the store.
  const linky = useMemo(() => host.slots.linkify.some(({ rule }) => new RegExp(rule.pattern.source, rule.pattern.flags.replace('g', '')).test(d.body)), [d.body, host.slots.linkify]);
  const version = useSyncExternalStore(linky ? store.subscribe : NO_SUBSCRIPTION, linky ? store.getVersion : NO_VERSION);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `version`: re-resolve the links when the store changed
  const blocks = useMemo(() => parseBlocks(d.body, parseOptions(mentions, host.slots.linkify, ctx)), [d.body, mentions, host.slots.linkify, ctx, version]);
  const quoted = relations.find((r) => r.fromId === m.id && r.type === 'core.related' && r.meta?.kind === 'quote');
  const cards = useMemo(() => {
    const ids = [
      ...linkedEntities(blocks).map((x) => x.id),
      ...relations.filter((r) => r.fromId === m.id && r.type === 'core.related' && r.meta?.kind !== 'quote').map((r) => r.toId),
      ...(actions.sourceCards ? relations.filter((r) => r.toId === m.id && r.type === 'core.related' && r.meta?.kind === 'source').map((r) => r.fromId) : []),
    ];
    return [...new Set(ids)].flatMap((id) => {
      const e = ctx.get(id);
      const card = e && host.slots.cards.get(e.type);
      return card ? [{ id, ...card }] : [];
    }).slice(0, MAX_CARDS);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `version`: an object may become visible later
  }, [blocks, relations, m.id, ctx, host.slots.cards, version, actions.sourceCards]);

  const onDragStart = (e: DragEvent) => {
    e.dataTransfer.setData(MESSAGE_DRAG_TYPE, JSON.stringify({ id: m.id, authorId: d.authorId, authorName: d.authorName, body: d.body }));
    e.dataTransfer.setData('text/plain', d.body);
    e.dataTransfer.effectAllowed = 'copy';
  };

  const replies = d.replyCount ?? 0;
  const lit = menu || picking;
  return (
    <div
      ref={row}
      data-msg={m.id}
      data-testid="message"
      data-author={d.authorId}
      data-pending={pending || undefined}
      tabIndex={-1}
      className={`group relative px-4 outline-none focus-within:bg-zinc-50 ${showHeader ? 'pt-2 pb-0.5' : 'py-0.5'} ${lit ? 'bg-zinc-50' : 'hover:bg-zinc-50'}`}
    >
      <div className="flex gap-2.5">
        <div className="w-[30px] shrink-0">
          {showHeader ? (
            <span className="relative inline-flex">
              <Avatar id={d.authorName ?? d.authorId} name={people.author(d)} size={30} />
              {actions.decor?.avatar?.(d.authorId)}
            </span>
          ) : (
            <span className="block pt-0.5 text-right text-[10px] leading-5 text-zinc-400 opacity-0 group-hover:opacity-100">{timeLabel(d.createdAt).replace(/ [AP]M$/, '')}</span>
          )}
        </div>
        <div className={`min-w-0 flex-1 text-[13.5px] leading-[1.5] text-zinc-900 ${pending ? 'opacity-70' : ''}`}>
          {showHeader && (
            <div className="flex items-baseline gap-2 leading-5">
              <span className="font-semibold" data-testid="message-author">
                {people.author(d)}
              </span>
              {actions.decor?.author?.(d.authorId)}
              <time dateTime={d.createdAt} className="text-[11px] text-zinc-400">
                {timeLabel(d.createdAt)}
              </time>
              {d.editedAt && !editing && <Revisions id={m.id} />}
            </div>
          )}
          {!editing && actions.decor?.before?.(m, files)}
          {editing ? (
            <EditBox initial={d.body} onSave={(body) => actions.saveEdit(m.id, body)} onCancel={actions.cancelEdit} />
          ) : (
            <>
              {(d.body || !files.length) && <RichBlocks blocks={blocks} selfId={me.account.id} onQuoteClick={quoted ? () => actions.jump(quoted.toId) : undefined} className="text-zinc-900" />}
              {!showHeader && d.editedAt && <Revisions id={m.id} />}
            </>
          )}
          {files.length > 0 && <Files files={files} m={m} decor={actions.decor} />}
          {cards.length > 0 && (
            <div className="mt-1.5 flex flex-col gap-1.5" data-testid="message-cards">
              {cards.map(({ id, module, Card }) => (
                <SlotBoundary key={id} slot="cards" module={module}>
                  <Card id={id} />
                </SlotBoundary>
              ))}
            </div>
          )}
          <Reactions
            reactions={d.reactions ?? {}}
            selfId={me.account.id}
            name={(id) => people.name(id)}
            onToggle={(e, on) => actions.react(m.id, e, on)}
            onAdd={(e) => actions.react(m.id, e, true)}
            readOnly={actions.readOnly}
          />
          {!inThread && replies > 0 && (
            <button type="button" onClick={() => actions.openThread(m.id)} data-testid="thread-open" className="-ml-1 mt-0.5 flex items-center gap-2 rounded-md px-1 py-0.5 text-[12px] hover:bg-white">
              <span className="font-medium text-copper-700" data-testid="reply-count">
                {replies} {replies === 1 ? 'reply' : 'replies'}
              </span>
              {d.lastReplyAt && <span className="text-zinc-400">last {timeLabel(d.lastReplyAt)}</span>}
            </button>
          )}
        </div>
      </div>

      {!editing && (
        <div className={`absolute -top-3 right-4 z-10 items-center rounded-md border border-zinc-200 bg-white p-0.5 shadow-sm ${lit ? 'flex' : 'hidden group-focus-within:flex group-hover:flex'}`} data-testid="message-toolbar">
          {!actions.readOnly && <ReactionPicker onPick={(e) => actions.react(m.id, e, true)} onOpenChange={setPicking} />}
          {!actions.readOnly && !inThread && !d.parentId && (
            <ToolButton title="Reply in thread" testId="message-reply" onClick={() => actions.openThread(m.id)}>
              <Icon name="reply" size={16} />
            </ToolButton>
          )}
          {!actions.readOnly && (
            <>
              <ToolButton title="Quote" testId="message-quote-action" onClick={() => actions.quote(m)}>
                <Icon name="quote" size={15} />
              </ToolButton>
              <span draggable onDragStart={onDragStart} title="Drag into a composer to quote" data-testid="message-drag" className="flex size-7 cursor-grab items-center justify-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900">
                <Icon name="drag" size={16} />
              </span>
            </>
          )}
          <span className="relative">
            <ToolButton title="More" testId="message-more" onClick={() => setMenu(!menu)}>
              <Icon name="more" size={16} />
            </ToolButton>
            {menu && (
              <Menu onClose={() => setMenu(false)} closeOnClick>
                {mine && !actions.readOnly && (
                  <MenuItem testId="message-edit" onClick={() => actions.startEdit(m.id)}>
                    Edit
                  </MenuItem>
                )}
                <MenuItem testId="message-copy" onClick={() => void navigator.clipboard?.writeText(d.body).catch(() => undefined)}>
                  Copy text
                </MenuItem>
                <SlotActions m={m} />
                {(mine || manager) && (
                  <MenuItem testId="message-delete" danger onClick={() => actions.remove(m)}>
                    Delete
                  </MenuItem>
                )}
              </Menu>
            )}
          </span>
        </div>
      )}
    </div>
  );
});

/** The modules' items of the menu (`messageActions` slot), computed when the menu opens. */
function SlotActions({ m }: { m: MessageEntity }) {
  const host = useSlots();
  const store = useStore();
  const me = useMe();
  const items = useMemo(
    () => messageActionsFor(host.slots, messageOf(m), { store, me, open: host.open }, (c) => me.commands.some((x) => x.name === c)),
    [host, m, store, me],
  );
  if (!items.length) return null;
  return (
    <>
      <div className="my-1 border-t border-zinc-100" />
      {items.map((a) => (
        <MenuItem key={`${a.module}:${a.id}`} testId="message-slot-action" onClick={() => void Promise.resolve(a.run()).catch((e: unknown) => console.error(`${a.module}: ${a.title} failed`, e))}>
          {a.icon && <Icon name={a.icon} size={15} className="text-zinc-500" />} {a.title}
        </MenuItem>
      ))}
    </>
  );
}

function Files({ files, m, decor }: { files: readonly FileEntity[]; m: MessageEntity; decor?: RowDecor }) {
  const store = useStore();
  return (
    <div className="mt-1.5 flex flex-wrap gap-2" data-testid="message-files">
      {files.map((f) => {
        const own = decor?.file?.(f, m);
        return own ? (
          <div key={f.id} className="w-full">
            {own}
          </div>
        ) : f.data.mime.startsWith('image/') ? (
          <a key={f.id} href={fileUrl(store, f.id)} target="_blank" rel="noreferrer" className="overflow-hidden rounded-lg border border-zinc-200" data-testid="message-file">
            <img src={fileUrl(store, f.id)} alt={f.data.name} className="max-h-44 max-w-60 object-cover" loading="lazy" />
            <div className="max-w-60 truncate px-2 py-1 text-[11.5px] text-zinc-500">{f.data.name}</div>
          </a>
        ) : (
          <a key={f.id} href={fileUrl(store, f.id, true)} className="flex items-center gap-2 rounded-lg border border-zinc-200 px-2.5 py-1.5 hover:bg-zinc-50" data-testid="message-file">
            <Icon name="file" size={16} className="text-zinc-500" />
            <span>
              <span className="block text-[12.5px] font-medium">{f.data.name}</span>
              <span className="block text-[11px] text-zinc-400">{formatBytes(f.data.size)}</span>
            </span>
          </a>
        );
      })}
    </div>
  );
}

/** “edited” — a click shows the earlier texts, newest first. */
function Revisions({ id }: { id: string }) {
  const store = useStore();
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<Array<{ rev: number; body: string; editedAt: string }> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next) {
      setList(null);
      setError(null);
      store
        .http<{ revisions: Array<{ rev: number; body: string; editedAt: string }> }>('GET', `/v1/messages/${id}/revisions`)
        .then((r) => setList(r.revisions))
        .catch((e: unknown) => setError((e as Error).message));
    }
  };
  return (
    <span className="relative inline-block">
      <button type="button" onClick={toggle} className="text-[11px] text-zinc-400 hover:text-zinc-700 hover:underline" data-testid="message-edited" title="Show earlier versions">
        (edited)
      </button>
      {open && (
        <Menu onClose={() => setOpen(false)} wide>
          <div className="px-2 py-1 text-[11px] font-medium text-zinc-400">Earlier versions</div>
          {error && <div className="px-2 py-1 text-[12px] text-red-600">{error}</div>}
          {!list && !error && <div className="px-2 py-1 text-[12px] text-zinc-400">Loading…</div>}
          {list?.length === 0 && <div className="px-2 py-1 text-[12px] text-zinc-400">No earlier versions</div>}
          {list?.map((r) => (
            <div key={r.rev} className="border-t border-zinc-100 px-2 py-1.5 text-[12.5px]" data-testid="revision">
              <div className="text-[11px] text-zinc-400">
                {new Date(r.editedAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
              </div>
              <div className="whitespace-pre-wrap text-zinc-700">{r.body}</div>
            </div>
          ))}
        </Menu>
      )}
    </span>
  );
}

/** The inline editor: Enter saves, Shift+Enter breaks the line, Esc cancels. */
function EditBox({ initial, onSave, onCancel }: { initial: string; onSave: (body: string) => void; onCancel: () => void }) {
  const [text, setText] = useState(initial);
  const ta = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = '0px';
    el.style.height = `${Math.min(260, el.scrollHeight)}px`;
  }, [text]);
  const save = () => {
    const body = text.trim();
    if (!body) return; // an empty message is deleted, not edited to nothing
    if (body === initial.trim()) onCancel();
    else onSave(body);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    } else if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      save();
    }
  };
  return (
    <div className="mt-0.5" data-testid="message-editor">
      <textarea
        ref={ta}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        aria-label="Edit message"
        data-testid="message-editor-input"
        className="block w-full resize-none rounded-md border border-copper-400 bg-white px-2 py-1.5 text-[13.5px] leading-[1.45] outline-none"
      />
      <div className="mt-1 flex items-center gap-2 text-[11.5px] text-zinc-500">
        <span>Esc to cancel · Enter to save</span>
        <button type="button" onClick={onCancel} className="rounded px-1.5 py-0.5 hover:bg-zinc-100">
          Cancel
        </button>
        <button type="button" onClick={save} disabled={!text.trim()} className="rounded bg-primary px-2 py-0.5 font-medium text-on-primary disabled:opacity-50" data-testid="message-editor-save">
          Save
        </button>
      </div>
    </div>
  );
}

function ToolButton({ title, onClick, testId, children }: { title: string; onClick: () => void; testId?: string; children: ReactNode }) {
  return (
    <button type="button" title={title} aria-label={title} onClick={onClick} data-testid={testId} className="flex size-7 items-center justify-center rounded text-[14px] text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900">
      {children}
    </button>
  );
}

/** A small popover menu: Esc or a click outside closes it. */
function Menu({ onClose, wide, closeOnClick, children }: { onClose: () => void; wide?: boolean; closeOnClick?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const close = (e: MouseEvent | globalThis.KeyboardEvent) => {
      if (e instanceof globalThis.KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) onClose();
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', close);
    };
  }, [onClose]);
  return (
    <div ref={ref} role="menu" onClick={closeOnClick ? onClose : undefined} className={`absolute top-full right-0 z-30 mt-1 max-h-80 overflow-auto rounded-lg border border-zinc-200 bg-white p-1 text-left shadow-lg ${wide ? 'w-80' : 'w-52'}`}>
      {children}
    </div>
  );
}

function MenuItem({ onClick, testId, danger, children }: { onClick: () => void; testId?: string; danger?: boolean; children: ReactNode }) {
  return (
    <button type="button" role="menuitem" data-testid={testId} onClick={onClick} className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-zinc-100 ${danger ? 'text-red-600' : 'text-zinc-800'}`}>
      {children}
    </button>
  );
}
