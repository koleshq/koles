/**
 * A person's status on screen (D30, M4; prototype `Avatar` status dot, `PersonView`): the line in their profile (“Out until
 * Oct 3 · Back on Monday”), the mark on the corner of their avatar in feeds and a DM's row in the sidebar (🌴 away, else
 * their emoji), the emoji after their name in a feed, the other person's line and local time in a DM's header. Their own
 * line is set from their profile (the profile menu → Your profile): presets, an emoji, a text, “out of office” and when it
 * clears by itself — the job `status-expire` clears it then, live.
 */
import { useMemo, useState, type FormEvent } from 'react';
import { Icon, browserTimeZone, useMe, useStore, useUndoToast } from '@koles/client';
import { AWAY_EMOJI, AWAY_TEXT, STATUS_TEXT_MAX, statusLine, type StatusData } from '../shared.ts';
import { timeIn, useMinute, useStatuses } from './model.ts';

/** The viewer's zone (their profile's, else the browser's). */
export function useViewerZone(): string | undefined {
  const me = useMe();
  return me.members.find((m) => m.id === me.account.id)?.timeZone ?? browserTimeZone() ?? undefined;
}

/** The line a person's status reads as, in the viewer's zone; '' — none. */
export function useStatusLine(s: StatusData | undefined): string {
  const now = useMinute();
  const zone = useViewerZone();
  return s ? statusLine(s, now, zone) : '';
}

/** On the corner of an avatar: 🌴 when away, else the status's emoji; the line as its tooltip. Pure — a feed passes its book. */
export function StatusMark({ s, at, zone, size = 14 }: { s: StatusData | undefined; at: number; zone?: string; size?: number }) {
  const mark = s?.away ? AWAY_EMOJI : s?.emoji;
  if (!s || !mark) return null;
  const line = statusLine(s, at, zone);
  return (
    <span
      className="absolute -right-1 -bottom-1 flex items-center justify-center rounded-full bg-white leading-none shadow-sm ring-1 ring-white"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.72) }}
      title={line}
      aria-label={line}
      data-testid="status-mark"
      data-away={s.away || undefined}
    >
      {mark}
    </span>
  );
}

/** After a name in a feed: the emoji (or “Out until …”, away) with the line as its tooltip. */
export function StatusBadge({ s, at, zone }: { s: StatusData | undefined; at: number; zone?: string }) {
  if (!s) return null;
  const line = statusLine(s, at, zone);
  return (
    <span className="inline-flex max-w-48 items-center gap-1 truncate text-[11.5px] text-zinc-500" title={line} data-testid="message-status" data-away={s.away || undefined}>
      {s.away ? <span className="rounded bg-amber-50 px-1 font-medium text-amber-800">{line.split(' · ')[0]}</span> : s.emoji && <span aria-label={line}>{s.emoji}</span>}
    </span>
  );
}

/** A DM's header: the other person's status line and their local time (their zone, from the space's directory). */
export function DmPresence({ accountId }: { accountId: string }) {
  const me = useMe();
  const s = useStatuses().get(accountId);
  const line = useStatusLine(s);
  const now = useMinute();
  const zone = me.members.find((m) => m.id === accountId)?.timeZone ?? null;
  const time = zone ? timeIn(zone, now) : null;
  return (
    <>
      {s && (
        <span className={`min-w-0 truncate text-[12px] ${s.away ? 'font-medium text-amber-800' : 'text-zinc-500'}`} data-testid="messenger-dm-status" data-away={s.away || undefined} title={line}>
          {s.away ? AWAY_EMOJI : s.emoji} {line}
        </span>
      )}
      {time && (
        <span className="shrink-0 text-[12px] text-zinc-400" data-testid="messenger-dm-localtime" title={`Their time zone: ${zone}`}>
          <Icon name="clock" size={12} /> {time} local time
        </span>
      )}
    </>
  );
}

/* ------------------------------------------------------------------ my own line */

/** When a line clears by itself (the viewer's day and week). null — never. */
export type Clear = 'never' | 'hour' | 'today' | 'week' | 'date';

const endOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 0);

/** The end a choice stands for, from now (local time); `date` — the picked day's end (`YYYY-MM-DD`). */
export function clearAt(c: Clear, now: Date, date?: string): string | null {
  if (c === 'never') return null;
  if (c === 'hour') return new Date(now.getTime() + 3_600_000).toISOString();
  if (c === 'today') return endOfDay(now).toISOString();
  if (c === 'week') {
    const d = new Date(now);
    d.setDate(d.getDate() + ((7 - d.getDay()) % 7)); // this Sunday
    return endOfDay(d).toISOString();
  }
  if (!date) return null;
  const [y, m, day] = date.split('-').map(Number);
  return endOfDay(new Date(y!, (m ?? 1) - 1, day ?? 1)).toISOString();
}

interface Preset {
  emoji: string;
  text: string;
  away: boolean;
  clear: Clear;
}
const PRESETS: Preset[] = [
  { emoji: AWAY_EMOJI, text: AWAY_TEXT, away: true, clear: 'week' },
  { emoji: '📅', text: 'In a meeting', away: false, clear: 'hour' },
  { emoji: '🎧', text: 'Focusing', away: false, clear: 'today' },
  { emoji: '🤒', text: 'Out sick', away: true, clear: 'today' },
  { emoji: '🏠', text: 'Working remotely', away: false, clear: 'today' },
];
const EMOJI = ['💬', AWAY_EMOJI, '📅', '🎧', '🤒', '🏠', '✈️', '🚆', '🍽', '🎉'];
const CLEARS: Array<[Clear, string]> = [
  ['never', 'Don’t clear'],
  ['hour', 'In an hour'],
  ['today', 'Today'],
  ['week', 'This week'],
  ['date', 'Choose a date'],
];

/** My own status: presets, emoji, text, away, when it clears — `messenger.status.set` (undoable). */
export function StatusEditor({ current }: { current: StatusData | undefined }) {
  const store = useStore();
  const undo = useUndoToast();
  const line = useStatusLine(current);
  const [editing, setEditing] = useState(false);
  const [emoji, setEmoji] = useState(current?.emoji || '💬');
  const [text, setText] = useState(current?.text ?? '');
  const [away, setAway] = useState(current?.away ?? false);
  const [clear, setClear] = useState<Clear>(current?.until ? 'date' : 'never');
  const [date, setDate] = useState(() => (current?.until ? current.until.slice(0, 10) : ''));
  const [error, setError] = useState<string | null>(null);
  const today = useMemo(() => new Date().toISOString().slice(0, 10), []);

  const set = (input: Record<string, unknown>) => {
    const h = store.runBatch([{ command: 'messenger.status.set', input: { id: crypto.randomUUID(), ...input } }]);
    const cleared = !input.text && !input.away;
    if (undo) undo.show(h.txId, cleared ? 'Status cleared' : 'Status set', h);
    setEditing(false);
    h.catch((e: unknown) => {
      setError((e as Error).message);
      setEditing(true);
    });
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (clear === 'date' && !date) return setError('Pick the day it ends.');
    const until = clearAt(clear, new Date(), date);
    set({ emoji: (text.trim() || away) ? emoji : '', text: text.trim(), away, until });
  };
  const pick = (p: Preset) => {
    setEmoji(p.emoji);
    setText(p.text);
    setAway(p.away);
    setClear(p.clear);
  };

  if (!editing)
    return (
      <div className="flex flex-wrap items-center gap-2" data-testid="person-status-own">
        <button type="button" onClick={() => setEditing(true)} className="rounded-md border border-zinc-200 px-3 py-1.5 text-[13px] hover:bg-zinc-100" data-testid="person-status-edit">
          {current ? 'Change status' : 'Set a status'}
        </button>
        {current && (
          <button type="button" onClick={() => set({ text: '', away: false })} className="rounded-md px-2 py-1.5 text-[13px] text-zinc-500 hover:bg-zinc-100" data-testid="person-status-clear" title={line}>
            Clear status
          </button>
        )}
      </div>
    );
  return (
    <form onSubmit={submit} className="max-w-md space-y-2.5 rounded-lg border border-zinc-200 p-3" data-testid="person-status-form">
      <div className="flex flex-wrap gap-1.5">
        {PRESETS.map((p) => (
          <button key={p.text} type="button" onClick={() => pick(p)} className="rounded-full border border-zinc-200 px-2.5 py-0.5 text-[12.5px] hover:bg-zinc-50" data-testid="person-status-preset">
            {p.emoji} {p.text}
          </button>
        ))}
      </div>
      <div className="flex gap-2">
        <select value={emoji} onChange={(e) => setEmoji(e.target.value)} aria-label="Emoji" className="rounded-md border border-zinc-200 px-1 text-[15px]" data-testid="person-status-emoji">
          {[...new Set([emoji, ...EMOJI])].map((x) => (
            <option key={x} value={x}>
              {x}
            </option>
          ))}
        </select>
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          maxLength={STATUS_TEXT_MAX}
          placeholder={away ? AWAY_TEXT : 'What’s your status?'}
          aria-label="Your status"
          autoFocus
          className="min-w-0 flex-1 rounded-md border border-zinc-200 px-2.5 py-1.5 text-[13px] outline-none focus:border-copper-400"
          data-testid="person-status-input"
        />
      </div>
      <label className="flex items-center gap-2 text-[13px]">
        <input type="checkbox" checked={away} onChange={(e) => setAway(e.target.checked)} data-testid="person-status-away" />
        Out of office — people see “Out until …” in DMs and next to your name
      </label>
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        <span className="text-zinc-500">{away ? 'Out until' : 'Clear after'}</span>
        <select value={clear} onChange={(e) => setClear(e.target.value as Clear)} aria-label="Clear after" className="rounded-md border border-zinc-200 px-1.5 py-1" data-testid="person-status-clear-after">
          {CLEARS.map(([v, label]) => (
            <option key={v} value={v}>
              {label}
            </option>
          ))}
        </select>
        {clear === 'date' && <input type="date" min={today} value={date} onChange={(e) => setDate(e.target.value)} aria-label="Until" className="rounded-md border border-zinc-200 px-1.5 py-0.5" data-testid="person-status-until" />}
      </div>
      {error && (
        <div className="text-[12px] text-red-600" role="alert">
          {error}
        </div>
      )}
      <div className="flex gap-2">
        <button type="submit" className="rounded-md bg-primary px-3 py-1.5 text-[13px] font-medium text-on-primary hover:bg-primary-hover" data-testid="person-status-save">
          Save
        </button>
        <button type="button" onClick={() => setEditing(false)} className="rounded-md px-3 py-1.5 text-[13px] text-zinc-500 hover:bg-zinc-100">
          Cancel
        </button>
      </div>
    </form>
  );
}
