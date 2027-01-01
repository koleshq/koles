/**
 * The composer (ADR 0018 §2, the prototype's `Composer`): Enter sends, Shift+Enter breaks the line; `@` offers the people
 * who see the discussion (↑/↓, Enter/Tab, Esc); ⌘B / ⌘I and the “Aa” bar format; 📎 or a dropped file attaches (a
 * `core.file` whose parent is the message, uploaded once the message is on the server); a message dropped on it — or
 * “Quote” in a message's menu — quotes it; ↑ in an empty composer edits my last message; Esc drops the quote, then leaves
 * (closes a thread). The text and the quote are a draft that survives a reload (`useDraft`).
 *
 * Sending is one `runBatch`: `core.message.post` with a client id (so the predictor shows it at once) and, for a quote, the
 * `core.related` link to the quoted message.
 *
 * Tools (M4, D40): a module adds its controls to the bar (`tools` — the messenger's voice recorder). A tool that holds the
 * composer (a recording) takes the bar while the text and the other controls step aside, and posts through the composer —
 * where its messages go (the discussion, or the thread).
 */
import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type DragEvent, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { Icon } from '../icons.tsx';
import { newId } from '../ids.ts';
import { useMe, useStore } from '../react.tsx';
import { useToasts } from '../toasts.tsx';
import { formatBytes, uploadFile } from '../attachments.tsx';
import type { BatchStep } from '../store.ts';
import { useDraft } from './drafts.tsx';
import { MentionPicker, usePeople } from './mentions.tsx';
import { BODY_MAX, MESSAGE_DRAG_TYPE, QUOTE_META, excerpt, insertMention, mentionMatches, mentionQuery, mentionable, mentionsIn, withQuote, type DiscussionRef, type QuoteRef } from './model.ts';

export interface ComposerHandle {
  focus(): void;
  /** Quote a message in this draft (replaces a quote already there). */
  quote(q: QuoteRef): void;
}

/** What a composer gives a tool of its bar (`ComposerProps.tools`). */
export interface ComposerToolProps {
  /** The tool holds the composer now: the text area and the other controls step aside for it. */
  active: boolean;
  setActive: (active: boolean) => void;
  /**
   * Post a message of these files (no text) where this composer posts — the discussion, or the thread; resolves with the
   * message's id once every file is on the server. `upload` — more of each upload's query (a voice message's `durationMs`).
   * If no file makes it, the empty message is taken back and the promise rejects.
   */
  send: (files: File[], opts?: { upload?: Record<string, string> }) => Promise<string>;
  /** The composer's test id (`<composer>-<tool>` for the tool's own). */
  testId: string;
}

/** A module's control in the composer's bar (M4: the voice recorder). */
export type ComposerTool = ComponentType<ComposerToolProps>;

export interface ComposerProps {
  target: DiscussionRef;
  /** A reply in the thread of this message. */
  parentId?: string | null;
  /** The draft's key (`draftKeyOf`). */
  draftKey: string;
  placeholder: string;
  /** The discussion's audience (null — the whole space; undefined — not known: the server narrows the mentions). */
  audience?: readonly string[] | null;
  autoFocus?: boolean;
  onSent?: (id: string) => void;
  /** ↑ in an empty composer: start editing my last message; true when there was one. */
  onEditLast?: () => boolean;
  /** Esc with nothing left to drop (no picker, no quote): leave — close the thread. */
  onEscape?: () => void;
  testId?: string;
  /** Modules' controls in the bar (M4: the voice recorder); none of them in a read-only discussion — the caller leaves them out. */
  tools?: readonly ComposerTool[];
  ref?: Ref<ComposerHandle>;
}

interface Upload {
  key: string;
  name: string;
  size: number;
  loaded: number;
  error?: string;
}

const hasType = (e: DragEvent, t: string) => [...e.dataTransfer.types].includes(t);
const NO_TOOLS: readonly ComposerTool[] = [];

export function Composer({ target, parentId, draftKey, placeholder, audience, autoFocus, onSent, onEditLast, onEscape, testId = 'composer', tools = NO_TOOLS, ref }: ComposerProps) {
  const store = useStore();
  const me = useMe();
  // a public demo takes no files (ADR 0029), and a tool sends nothing else
  const takesFiles = !me.demo;
  const toasts = useToasts();
  const people = usePeople();
  const { draft, setDraft, clear } = useDraft(draftKey);
  const [files, setFiles] = useState<File[]>([]);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [mention, setMention] = useState<{ q: string; index: number } | null>(null);
  const [fmt, setFmt] = useState(false);
  const [over, setOver] = useState<'quote' | 'file' | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The tool that holds the composer (its index in `tools`), or null. */
  const [holding, setHolding] = useState<number | null>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  /** Where the selection goes once a programmatic edit (a picked mention, ⌘B) is on screen. */
  const selectAfter = useRef<[number, number] | null>(null);

  const candidates = useMemo(() => mentionable(people.list, audience, me.account.id), [people.list, audience, me.account.id]);
  const matches = useMemo(() => (mention ? mentionMatches(candidates, mention.q) : []), [candidates, mention]);

  useImperativeHandle(ref, () => ({
    focus: () => ta.current?.focus(),
    quote: (q) => {
      setDraft((d) => ({ ...d, quote: q }));
      ta.current?.focus();
    },
  }));

  useEffect(() => {
    if (autoFocus) ta.current?.focus();
  }, [autoFocus]);

  // The selection after a programmatic edit is placed in the same commit as the new text — not a frame later, when keys
  // typed meanwhile would already be in and the caret would jump back into the middle of them.
  useLayoutEffect(() => {
    const sel = selectAfter.current;
    const el = ta.current;
    if (!sel || !el) return;
    selectAfter.current = null;
    el.focus();
    el.setSelectionRange(sel[0], sel[1]);
  }, [draft.text]);

  // autosize, up to ~10 lines
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = '0px';
    el.style.height = `${Math.min(220, el.scrollHeight)}px`;
  }, [draft.text]);

  const setText = (text: string, caret?: number) => {
    setDraft((d) => ({ ...d, text }));
    setError(null);
    const q = mentionQuery(text.slice(0, caret ?? text.length));
    setMention((m) => (q === null ? null : { q, index: m && m.q === q ? m.index : 0 }));
  };

  const pick = (name: string) => {
    const el = ta.current;
    const next = insertMention(draft.text, el?.selectionStart ?? draft.text.length, name);
    selectAfter.current = [next.caret, next.caret];
    setDraft((d) => ({ ...d, text: next.text }));
    setMention(null);
  };

  const wrap = (l: string, r = l, fallback = 'text') => {
    const el = ta.current;
    if (!el) return;
    const { selectionStart: a, selectionEnd: b } = el;
    const sel = draft.text.slice(a, b) || fallback;
    const next = draft.text.slice(0, a) + l + sel + r + draft.text.slice(b);
    selectAfter.current = [a + l.length, a + l.length + sel.length];
    setDraft((d) => ({ ...d, text: next }));
  };

  /** Upload files of a posted message, with progress; resolves with how many made it. */
  const upload = (messageId: string, list: File[], extra?: Record<string, string>) =>
    Promise.all(
      list.map((f) => {
        const key = crypto.randomUUID();
        setUploads((u) => [...u, { key, name: f.name, size: f.size, loaded: 0 }]);
        const up = uploadFile(store, messageId, f, (loaded) => setUploads((u) => u.map((x) => (x.key === key ? { ...x, loaded } : x))), extra);
        return up.done.then(
          () => {
            setUploads((u) => u.filter((x) => x.key !== key));
            return 1;
          },
          (e: unknown) => {
            setUploads((u) => u.map((x) => (x.key === key ? { ...x, error: (e as Error).message } : x)));
            return 0;
          },
        );
      }),
    ).then((n) => n.reduce<number>((a, b) => a + b, 0));

  /** A tool's message: files and no text, here (the discussion or the thread). */
  const sendFiles = async (list: File[], opts: { upload?: Record<string, string> } = {}) => {
    const id = newId();
    const post = { id, ...(target.discussionId ? { discussionId: target.discussionId } : { subjectId: target.subjectId }), body: '', ...(parentId ? { parentId } : {}) };
    const done = store.runBatch([{ command: 'core.message.post', input: post }]);
    onSent?.(id);
    await done;
    if (list.length && !(await upload(id, list, opts.upload))) {
      // nothing made it: an empty message says nothing — take it back
      await store.runBatch([{ command: 'core.message.delete', input: { id } }]).catch(() => undefined);
      throw new Error('the file did not upload');
    }
    return id;
  };

  const send = () => {
    const text = draft.text.trim();
    if (!text && !files.length && !draft.quote) return;
    const quote = draft.quote ?? null;
    const body = withQuote(quote, quote ? people.author(quote) : '', text);
    if (body.length > BODY_MAX) {
      setError(`A message is at most ${BODY_MAX.toLocaleString('en-US')} characters (this one has ${body.length.toLocaleString('en-US')}).`);
      return;
    }
    const id = newId();
    const mentions = mentionsIn(text, candidates);
    const steps: BatchStep[] = [
      {
        command: 'core.message.post',
        input: { id, ...(target.discussionId ? { discussionId: target.discussionId } : { subjectId: target.subjectId }), body, ...(parentId ? { parentId } : {}), ...(mentions.length ? { mentions } : {}) },
      },
    ];
    if (quote) steps.push({ command: 'core.relation.link', input: { type: 'core.related', fromId: id, toId: quote.id, meta: QUOTE_META } });
    const attached = files;
    const done = store.runBatch(steps);
    clear();
    setFiles([]);
    setMention(null);
    onSent?.(id);
    done.then(
      () => attached.length && void upload(id, attached),
      (e: unknown) => {
        // refused: the prediction is gone — give the text back unless something new was typed meanwhile
        setDraft((d) => (d.text || d.quote ? d : { text, quote }));
        toasts?.show({ id: `post:${id}`, text: `Not sent: ${(e as Error).message}`, icon: 'warning', testId: 'post-failed' });
      },
    );
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (mention && matches.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setMention({ ...mention, index: mention.index + (e.key === 'ArrowDown' ? 1 : -1) });
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const i = ((mention.index % matches.length) + matches.length) % matches.length;
        pick(matches[i]!.name);
        return;
      }
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      if (mention) setMention(null);
      else if (draft.quote) setDraft((d) => ({ ...d, quote: null }));
      else onEscape?.();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && (e.key === 'b' || e.key === 'i')) {
      e.preventDefault();
      if (e.key === 'b') wrap('**');
      else wrap('_');
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      send();
      return;
    }
    if (e.key === 'ArrowUp' && !draft.text && !e.shiftKey && onEditLast?.()) e.preventDefault();
  };

  const onDragOver = (e: DragEvent) => {
    const kind = hasType(e, MESSAGE_DRAG_TYPE) ? 'quote' : takesFiles && hasType(e, 'Files') ? 'file' : null;
    if (!kind) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (over !== kind) setOver(kind);
  };
  const onDrop = (e: DragEvent) => {
    setOver(null);
    const raw = e.dataTransfer.getData(MESSAGE_DRAG_TYPE);
    if (raw) {
      e.preventDefault();
      try {
        const q = JSON.parse(raw) as Partial<QuoteRef>;
        const { id, authorId, authorName, body = '' } = q;
        if (id && authorId) setDraft((d) => ({ ...d, quote: { id, authorId, authorName, body } }));
      } catch {
        /* not ours */
      }
      ta.current?.focus();
      return;
    }
    if (takesFiles && e.dataTransfer.files.length) {
      e.preventDefault();
      setFiles((f) => [...f, ...e.dataTransfer.files]);
    }
  };

  const can = !!draft.text.trim() || files.length > 0 || !!draft.quote;
  return (
    <div className="px-3 pt-1 pb-3" data-testid={testId}>
      <div
        onDragOver={onDragOver}
        onDragLeave={() => setOver(null)}
        onDrop={onDrop}
        data-testid={`${testId}-drop`}
        className={`relative rounded-lg border bg-white transition-colors focus-within:border-copper-400 ${over ? 'border-dashed border-copper-500 bg-copper-50/40' : 'border-zinc-300'}`}
      >
        {over && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center text-[12.5px] font-medium text-copper-700">{over === 'quote' ? 'Drop to quote' : 'Drop to attach'}</div>
        )}
        {mention && <MentionPicker matches={matches} index={mention.index} onPick={(p) => pick(p.name)} />}
        {holding === null && draft.quote && (
          <div className="mx-2 mt-2 flex items-start gap-2 rounded-md border-l-2 border-copper-400 bg-copper-50/60 py-1.5 pr-1 pl-2 text-[12.5px]" data-testid={`${testId}-quote`}>
            <Icon name="quote" size={14} className="mt-0.5 text-copper-500" />
            <span className="min-w-0 flex-1">
              <span className="font-semibold">{people.author(draft.quote)}</span>
              <span className="line-clamp-2 text-zinc-500">{excerpt(draft.quote.body, 200) || 'Attachment'}</span>
            </span>
            <button type="button" aria-label="Remove quote" onClick={() => setDraft((d) => ({ ...d, quote: null }))} className="rounded px-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700">
              <Icon name="x" size={12} />
            </button>
          </div>
        )}
        {holding === null && fmt && (
          <div className="flex items-center gap-0.5 border-b border-zinc-100 px-1.5 py-1 text-[12px]">
            <FmtButton title="Bold (⌘B)" onClick={() => wrap('**')}>
              <b>B</b>
            </FmtButton>
            <FmtButton title="Italic (⌘I)" onClick={() => wrap('_')}>
              <i>I</i>
            </FmtButton>
            <FmtButton title="Strikethrough" onClick={() => wrap('~~')}>
              <s>S</s>
            </FmtButton>
            <FmtButton title="Code" onClick={() => wrap('`')}>
              <Icon name="code" size={14} />
            </FmtButton>
            <FmtButton title="List" onClick={() => setDraft((d) => ({ ...d, text: d.text ? `${d.text}\n- ` : '- ' }))}>
              <Icon name="list" size={14} />
            </FmtButton>
            <FmtButton title="Link" onClick={() => wrap('[', '](https://)', 'link')}>
              <Icon name="link" size={14} />
            </FmtButton>
          </div>
        )}
        {(files.length > 0 || uploads.length > 0) && (
          <div className="flex flex-wrap gap-1.5 px-2.5 pt-2">
            {files.map((f, i) => (
              <span key={`${f.name}:${i}`} className="inline-flex items-center gap-1.5 rounded-md border border-zinc-200 bg-zinc-50 py-1 pr-1 pl-2 text-[12px]" data-testid={`${testId}-file`}>
                <span className="max-w-40 truncate font-medium">{f.name}</span>
                <span className="text-zinc-400">{formatBytes(f.size)}</span>
                <button type="button" aria-label={`Remove ${f.name}`} onClick={() => setFiles((xs) => xs.filter((_, j) => j !== i))} className="rounded px-1 text-zinc-400 hover:bg-zinc-100">
                  <Icon name="x" size={12} />
                </button>
              </span>
            ))}
            {uploads.map((u) => (
              <span key={u.key} className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[12px] ${u.error ? 'border-red-200 bg-red-50 text-red-700' : 'border-zinc-200 text-zinc-500'}`} data-testid={`${testId}-upload`}>
                <span className="max-w-40 truncate">{u.name}</span>
                {u.error ? (
                  <>
                    <span>{u.error}</span>
                    <button type="button" aria-label="dismiss" onClick={() => setUploads((xs) => xs.filter((x) => x.key !== u.key))}>
                      <Icon name="x" size={12} />
                    </button>
                  </>
                ) : (
                  <span className="tabular-nums">{u.size ? Math.round((u.loaded / u.size) * 100) : 100}%</span>
                )}
              </span>
            ))}
          </div>
        )}
        {holding === null && (
          <textarea
            ref={ta}
            rows={1}
            value={draft.text}
            placeholder={placeholder}
            aria-label={placeholder}
            data-testid={`${testId}-input`}
            onChange={(e) => setText(e.target.value, e.target.selectionStart)}
            onKeyDown={onKeyDown}
            onBlur={() => setMention(null)}
            className="block max-h-[220px] min-h-[38px] w-full resize-none bg-transparent px-3 py-2 text-[13.5px] leading-[1.45] outline-none placeholder:text-zinc-400"
          />
        )}
        {holding === null && error && (
          <div className="px-3 pb-1 text-[12px] text-red-600" role="alert">
            {error}
          </div>
        )}
        <div className={`flex items-center gap-0.5 px-1.5 pb-1.5 ${holding !== null ? 'pt-1.5' : ''}`}>
          {holding === null && (
            <>
              <FmtButton title="Formatting" active={fmt} onClick={() => setFmt(!fmt)}>
                Aa
              </FmtButton>
              <FmtButton
                title="Mention someone"
                onClick={() => {
                  const text = draft.text + (draft.text && !draft.text.endsWith(' ') ? ' @' : '@');
                  setText(text);
                  ta.current?.focus();
                }}
              >
                <Icon name="at" size={15} />
              </FmtButton>
              {takesFiles && (
                <>
                  <FmtButton title="Attach files" onClick={() => picker.current?.click()}>
                    <Icon name="file" size={15} />
                  </FmtButton>
                  <input
                    ref={picker}
                    type="file"
                    multiple
                    hidden
                    data-testid={`${testId}-file-input`}
                    onChange={(e) => {
                      const list = [...(e.target.files ?? [])];
                      if (list.length) setFiles((f) => [...f, ...list]);
                      e.target.value = '';
                    }}
                  />
                </>
              )}
            </>
          )}
          {(takesFiles ? tools : NO_TOOLS).map((Tool, i) =>
            holding === null || holding === i ? (
              <Tool key={i} active={holding === i} setActive={(on) => setHolding((h) => (on ? i : h === i ? null : h))} send={sendFiles} testId={testId} />
            ) : null,
          )}
          {holding === null && (
            <>
              <span className="ml-1 hidden truncate text-[11px] text-zinc-400 sm:inline">Enter to send · Shift+Enter for a new line</span>
              <span className="flex-1" />
              <button
                type="button"
                onClick={send}
                disabled={!can}
                title="Send (Enter)"
                data-testid={`${testId}-send`}
                className="inline-flex h-7 items-center rounded-md bg-primary px-2.5 text-[12.5px] font-medium text-on-primary hover:bg-primary-hover disabled:bg-zinc-100 disabled:text-zinc-400"
              >
                Send
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function FmtButton({ title, onClick, active, children }: { title: string; onClick: () => void; active?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      className={`flex h-6 min-w-6 items-center justify-center rounded px-1 text-[12px] ${active ? 'bg-zinc-200 text-zinc-900' : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900'}`}
    >
      {children}
    </button>
  );
}

