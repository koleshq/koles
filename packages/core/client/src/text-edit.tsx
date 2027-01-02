/**
 * Editing a text that others may be editing too (docs/concurrent-edits.md). The open editor follows the live text while the
 * person has typed nothing; once they have, their text is theirs: a newer one is shown next to it, never put over it, and
 * they choose — keep theirs, take the other, or look at the difference first. A choice not made yet survives leaving the
 * page, a reload, being offline (`SyncStore.keptEdit`) and the object itself (`LostTexts`).
 */
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { useStore, useSyncState } from './react.tsx';
import type { KeptEdit } from './store.ts';

/** What is in the editor, and the text it was made from with its version. */
export interface Draft {
  text: string;
  base: string;
  version: number | undefined;
}

/** The draft against the text as it is now: an untouched one follows it. */
export function settled(d: Draft, now: string, version: number | undefined): Draft {
  if (d.text === d.base || d.text === now) return { text: now, base: now, version };
  return now === d.base ? { ...d, version } : d;
}

export interface TextEdit {
  /** The text in the editor; null — it is not open. */
  text: string | null;
  /** The person opened it; false — it is open because a text waits for their choice: it must not take the focus. */
  opened: boolean;
  /** Someone changed the text since, or the server `refused` to save it (why); both texts, for the person to choose. */
  conflict: { mine: string; theirs: string; refused?: string } | null;
  open: () => void;
  change: (text: string) => void;
  /** Save and close. With a conflict nothing is sent: the text is kept, the editor stays open. A refused text that was corrected is sent. */
  commit: () => 'closed' | 'conflict';
  /** Close without saving; a text that waits for a choice stays. */
  cancel: () => void;
  keepMine: () => void;
  takeTheirs: () => void;
}

/** `now` — the text as it is shown; `save` gets the version to send with it; `tidy` — what the field does to a text it saves. */
export function useTextEdit(o: { id: string; field: string; now: string; save: (text: string, expectedVersion: number | undefined) => void; tidy?: (text: string) => string }): TextEdit {
  const store = useStore();
  const { id, field, save, tidy = (t: string) => t } = o;
  const [me] = useState(() => crypto.randomUUID());
  const kept = useSyncExternalStore(store.subscribe, () => store.keptEdit(id, field), () => undefined);
  const live = useSyncExternalStore(store.subscribe, () => store.versionOf(id, field), () => undefined);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [corrected, setCorrected] = useState(false); // a refused text was changed: leaving the field saves it, as any other
  // the copy of what is in the open editor is not a second text
  const waiting = kept && !(draft && kept.by === me) ? kept : undefined;

  // the refusal may be here before the stream has brought the text it was refused for
  const ahead = kept?.theirs && kept.theirs.version > (live ?? 0) ? kept.theirs : null;
  const theirs = ahead ? ahead.text : o.now;
  const version = ahead ? ahead.version : live;

  // a text that came back refused takes the place of an editor reopened and not touched
  const d = draft && !(waiting && draft.text === draft.base) ? settled(draft, theirs, version) : null;
  const text = d ? d.text : (waiting?.text ?? null);
  const settledItself = !d && waiting !== undefined && tidy(waiting.text) === theirs; // they wrote the same
  const conflict = text !== null && !settledItself && theirs !== (d ? d.base : undefined) && tidy(text) !== theirs ? { mine: text, theirs, refused: d ? undefined : waiting?.refused } : null;
  useEffect(() => {
    if (settledItself) store.dropKept(id, field);
  }, [settledItself, store, id, field]);

  /*
   * While there is a conflict, what is in the editor is also on the device: a reload, the browser's Back or a deletion of
   * the object takes the editor away without a word. `copied.before` — the text that waited there earlier, if any.
   */
  const copied = useRef<{ before: KeptEdit | undefined } | null>(null);
  const uncopy = () => {
    const c = copied.current;
    copied.current = null;
    if (c?.before) store.keepEdit(c.before);
    else if (c) store.dropKept(id, field);
  };
  const toCopy = d && conflict ? d.text : null;
  const isCopied = kept?.by === me;
  const copy = useEffectEvent(() => {
    if (toCopy === null) return uncopy(); // the other text went back, or this one did
    const there = store.keptEdit(id, field);
    if (!copied.current || there?.by !== me) copied.current = { before: there };
    store.keepEdit({ id, field, text: toCopy, theirs: there?.theirs, by: me });
  });
  useEffect(() => copy(), [toCopy, isCopied]);

  // The editor goes away with a text in it and nobody asked: leaving the page is leaving the field, so it is saved. With a
  // conflict it is on the device already; without the object there is nowhere to save it.
  const title = store.visible().get(id)?.title;
  const left = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    left.current =
      d && !conflict && tidy(d.text) !== theirs
        ? () => {
            if (store.visible().has(id)) save(tidy(d.text), version);
            else store.keepEdit({ id, field, text: d.text, of: title });
          }
        : null;
  });
  useEffect(() => () => left.current?.(), []);

  /** The person has decided what becomes of the draft. */
  const close = () => {
    left.current = null;
    setDraft(null);
  };
  const choose = (resent: boolean) => {
    copied.current = null;
    setCorrected(false);
    close();
    store.dropKept(id, field, resent);
  };
  const keepMine = () => {
    if (text === null) return;
    // the server has not compared a refused text with what others wrote since: it still has to
    const from = conflict?.refused ? (waiting?.version ?? version) : version;
    const t = tidy(text);
    choose(t !== theirs);
    if (t !== theirs) save(t, from);
  };
  const keep = (t: string) => {
    copied.current = null;
    store.keepEdit({ id, field, text: t, theirs: kept?.theirs, refused: waiting?.refused, version: waiting?.version });
  };
  return {
    text: settledItself ? null : text,
    opened: draft !== null,
    conflict,
    open: () => setDraft({ text: theirs, base: theirs, version }),
    change: (t) => {
      if (!waiting || d) return setDraft({ ...(d ?? { base: theirs, version }), text: t });
      keep(t);
      setCorrected(true);
    },
    commit: () => {
      if (text === null) return 'closed';
      if (conflict?.refused && corrected) {
        keepMine();
        return 'closed';
      }
      if (conflict) {
        keep(text);
        close();
        return 'conflict';
      }
      uncopy();
      close(); // an earlier text that waits for a choice comes back: only a choice drops it
      const t = tidy(text);
      if (t !== theirs) save(t, version);
      return 'closed';
    },
    cancel: () => {
      uncopy();
      close();
    },
    keepMine,
    takeTheirs: () => choose(false),
  };
}

/** Where a caret at `at` of `from` belongs in `to`: the text around it moves, it does not. */
export function moveCaret(from: string, to: string, at: number): number {
  const max = Math.min(from.length, to.length);
  let head = 0;
  while (head < max && from[head] === to[head]) head++;
  if (at <= head) return at;
  let tail = 0;
  while (tail < max - head && from[from.length - 1 - tail] === to[to.length - 1 - tail]) tail++;
  return at >= from.length - tail ? at + to.length - from.length : Math.min(at, to.length - tail);
}

/** Keeps the caret of an editor whose text changes under it. The field calls what this returns when the person types. */
export function useSteadyCaret(ref: RefObject<HTMLTextAreaElement | HTMLInputElement | null>, text: string | null): () => void {
  const store = useStore();
  const last = useRef<{ text: string; start: number; end: number } | null>(null);
  // the store tells before React draws what it brought: the caret is still where the person left it
  useEffect(() => {
    const off = store.subscribe(() => {
      const el = ref.current;
      last.current = el && { text: el.value, start: el.selectionStart ?? 0, end: el.selectionEnd ?? 0 };
    });
    return () => void off();
  }, [store, ref]);
  useLayoutEffect(() => {
    const el = ref.current;
    const was = last.current;
    last.current = null;
    if (el && was && text !== null && was.text !== text && document.activeElement === el) el.setSelectionRange(moveCaret(was.text, text, was.start), moveCaret(was.text, text, was.end));
  }, [ref, text]);
  return useCallback(() => {
    last.current = null;
  }, []);
}

export interface DiffLine {
  op: '=' | '-' | '+';
  text: string;
}

/** Past this many comparisons the middle is shown as replaced whole. */
const DIFF_CELLS = 4_000_000;

const same = (text: string): DiffLine => ({ op: '=', text });

/** Lines of `to` against `from`: `-` only in `from`, `+` only in `to`. */
export function diffLines(from: string, to: string): DiffLine[] {
  const a = from.split('\n');
  const b = to.split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const x = a.slice(head, a.length - tail);
  const y = b.slice(head, b.length - tail);
  const mid: DiffLine[] = [];
  let i = 0;
  let j = 0;
  if (x.length * y.length <= DIFF_CELLS) {
    // the longest common subsequence of the rest, from the end
    const w = y.length + 1;
    const len = new Uint32Array((x.length + 1) * w);
    for (let r = x.length - 1; r >= 0; r--) for (let c = y.length - 1; c >= 0; c--) len[r * w + c] = x[r] === y[c] ? len[(r + 1) * w + c + 1]! + 1 : Math.max(len[(r + 1) * w + c]!, len[r * w + c + 1]!);
    while (i < x.length && j < y.length) {
      if (x[i] === y[j]) {
        mid.push(same(x[i++]!));
        j++;
      } else if (len[(i + 1) * w + j]! >= len[i * w + j + 1]!) mid.push({ op: '-', text: x[i++]! });
      else mid.push({ op: '+', text: y[j++]! });
    }
  }
  while (i < x.length) mid.push({ op: '-', text: x[i++]! });
  while (j < y.length) mid.push({ op: '+', text: y[j++]! });
  return [...a.slice(0, head).map(same), ...mid, ...a.slice(a.length - tail).map(same)];
}

const LINE = { '=': 'text-zinc-600', '-': 'bg-red-50 text-red-800', '+': 'bg-emerald-50 text-emerald-800' } as const;
const button = 'rounded-md border px-2.5 py-1 text-[12.5px] font-medium';

/** What is the same around a change that is still shown, when `brief` leaves the rest out. */
const AROUND = 2;

/** The lines with long runs of the same ones left out: a number stands for so many of them. */
export function briefly(lines: readonly DiffLine[]): Array<DiffLine | number> {
  const near = (n: number) => lines.slice(Math.max(0, n - AROUND), n + AROUND + 1).some((l) => l.op !== '=');
  const out: Array<DiffLine | number> = [];
  lines.forEach((l, n) => {
    const last = out.at(-1);
    if (near(n)) out.push(l);
    else if (typeof last === 'number') out[out.length - 1] = last + 1;
    else out.push(1);
  });
  return out;
}

/** The lines of two texts against each other: `−` only in `from`, `+` only in `to`. */
export function DiffView({ from, to, brief = false, className = '' }: { from: string; to: string; brief?: boolean; className?: string }) {
  const lines = useMemo(() => {
    const all = diffLines(from, to);
    return brief ? briefly(all) : all;
  }, [from, to, brief]);
  return (
    <pre className={`overflow-auto rounded border border-zinc-200 bg-white py-1 font-sans text-[12.5px] leading-relaxed whitespace-pre-wrap ${className}`}>
      {lines.map((l, n) =>
        typeof l === 'number' ? (
          <div key={n} className="px-2 text-[11.5px] text-zinc-500">
            … {l} {l === 1 ? 'line' : 'lines'} the same
          </div>
        ) : (
          <div key={n} data-diff={l.op} className={`px-2 ${LINE[l.op]}`}>
            <span aria-hidden="true" className="mr-2 inline-block w-2 select-none">
              {l.op === '=' ? '' : l.op === '-' ? '−' : '+'}
            </span>
            {l.text}
          </div>
        ),
      )}
    </pre>
  );
}

/** The choice between two versions of a text. It sits next to the editor, which stays open: the texts can be put together by hand first. */
export function EditConflict({ edit, what = 'text', onChosen }: { edit: TextEdit; what?: string; onChosen?: () => void }) {
  const [diff, setDiff] = useState(false);
  if (!edit.conflict) return null;
  const { mine, theirs, refused } = edit.conflict;
  const choose = (how: () => void) => () => {
    how();
    onChosen?.();
  };
  return (
    <div role="alert" data-testid="edit-conflict" onClick={(e) => e.stopPropagation()} className="sticky bottom-2 z-10 mt-1 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-[13px] text-zinc-800">
      <p>
        <strong className="font-semibold">{refused ? `This ${what} could not be saved: ${refused}.` : `Someone else changed this ${what} while you were editing it.`}</strong> Yours is not saved yet, and nothing is lost.
      </p>
      {/* a press here does not take the focus from the editor: looking at the difference is not leaving it */}
      <div className="mt-2 flex flex-wrap gap-2" onMouseDown={(e) => e.preventDefault()}>
        <button type="button" data-testid="conflict-keep" onClick={choose(edit.keepMine)} className={`${button} border-transparent bg-primary text-on-primary`}>
          {refused ? 'Save it again' : `Keep my ${what}`}
        </button>
        <button type="button" data-testid="conflict-take" onClick={choose(edit.takeTheirs)} className={`${button} border-zinc-300 bg-white hover:bg-zinc-50`}>
          {refused ? 'Discard mine' : 'Take theirs'}
        </button>
        <button type="button" data-testid="conflict-diff" aria-expanded={diff} onClick={() => setDiff(!diff)} className={`${button} border-zinc-300 bg-white hover:bg-zinc-50`}>
          {diff ? 'Hide the difference' : 'View the difference'}
        </button>
      </div>
      {diff && (
        <div className="mt-2" data-testid="conflict-lines">
          <p className="text-[11.5px] text-zinc-500">− only in {refused ? 'the saved one' : 'theirs'}, + only in yours</p>
          <DiffView from={theirs} to={mine} className="mt-1 max-h-72" />
        </div>
      )}
    </div>
  );
}

/**
 * Texts that were not saved and whose object is gone — deleted by someone while this person was writing, or closed to them:
 * no page is left to show the choice on. They are here until the person lets them go. The shell mounts it once.
 */
export function LostTexts() {
  const store = useStore();
  useSyncState();
  const gone = store.keptOfGone();
  if (!gone.length) return null;
  // above the toasts: the one about this very refusal is up at the same time
  return (
    <div role="alert" data-testid="lost-texts" className="fixed inset-x-4 bottom-20 z-40 mx-auto flex max-h-[60vh] max-w-lg flex-col gap-2 overflow-y-auto">
      {gone.map((e) => (
        <LostText key={`${e.id} ${e.field}`} kept={e} onDiscard={() => store.dropKept(e.id, e.field)} />
      ))}
    </div>
  );
}

function LostText({ kept, onDiscard }: { kept: KeptEdit; onDiscard: () => void }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const area = useRef<HTMLTextAreaElement>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(kept.text);
      setState('copied');
    } catch {
      area.current?.select(); // no clipboard over plain HTTP: one key does the rest
      setState('failed');
    }
  };
  return (
    <div data-testid="lost-text" className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-[13px] text-zinc-800 shadow-lg">
      <p>
        <strong className="font-semibold">Your {kept.field} was not saved: {kept.of ? `“${kept.of}”` : 'its page'} was deleted or closed to you.</strong> Here is what you wrote.
      </p>
      <textarea ref={area} readOnly value={kept.text} aria-label={`Your ${kept.field}`} rows={Math.min(6, kept.text.split('\n').length)} className="mt-2 w-full resize-none rounded border border-zinc-200 bg-white px-2 py-1 text-[12.5px] leading-relaxed" />
      <div className="mt-1.5 flex gap-2">
        <button type="button" data-testid="lost-text-copy" onClick={() => void copy()} className={`${button} border-transparent bg-primary text-on-primary`}>
          {{ idle: 'Copy', copied: 'Copied', failed: 'Selected: copy it' }[state]}
        </button>
        <button type="button" data-testid="lost-text-discard" onClick={onDiscard} className={`${button} border-zinc-300 bg-white hover:bg-zinc-50`}>
          Discard
        </button>
      </div>
    </div>
  );
}
