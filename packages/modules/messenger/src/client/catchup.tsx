/**
 * Catch-up of a channel (M3; ADR 0018 §4 — `POST /v1/ai/catchup`, personal context: only what the reader sees;
 * mod-messenger-ux «Катчап — полоса над непрочитанным: “14 new since Tue · Summarize”»; prototype `CatchupBar`): when the
 * channel opens with something unread, a bar says how much since the person's mark; Summarize asks the server for 3–6
 * points, each citing its message — a click scrolls to it and flashes it (M1 `?m=`; a reply of a `threads` channel opens
 * its topic at it). The fake provider is deterministic (one state, one summary); the badge says who summarized (D32).
 * “Mark all read” is a write: an archived channel (read-only, ADR 0019 §2) and one the person is not in never show it —
 * an archived one counts nothing unread anyway.
 */
import { useEffect, useRef, useState } from 'react';
import { AiSourceBadge, useAiEnabled, useCatchup, useModulePath, useStore } from '@koles/client';
import { channelPath, type Channel } from './model.ts';

/** “Tue”, “today 9:40”, “Sep 12” — when the person last read the channel. */
export function sinceLabel(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—'; // withheld by the server (K6) or none
  const days = Math.floor((now.getTime() - d.getTime()) / 86_400_000);
  if (d.toDateString() === now.toDateString()) return `today ${d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;
  if (days < 6) return d.toLocaleDateString('en-US', { weekday: 'short' });
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/**
 * The unread snapshot of a channel as it opened (null — nothing unread): the summary is about THAT, not what came later, and
 * the bar stays for the visit (reading the feed does not take it away — “Mark all read” or leaving does), as in the prototype.
 */
export function unreadSnapshot(channel: Pick<Channel, 'unread' | 'read' | 'archived' | 'mine'>): { since: string; count: number } | null {
  return channel.unread > 0 && channel.read && !channel.archived && channel.mine ? { since: channel.read.lastReadAt, count: channel.unread } : null;
}

/** How long after the channel opens its unread may still arrive and count as “what was there” (a page just loaded catches up). */
export const ARM_MS = 5000;

/** Nothing on a server without AI. */
export function CatchupBar({ channel }: { channel: Channel }) {
  return useAiEnabled() ? <Bar channel={channel} /> : null;
}

function Bar({ channel }: { channel: Channel }) {
  const store = useStore();
  const path = useModulePath();
  const [snap, setSnap] = useState(() => unreadSnapshot(channel));
  const armed = useRef(true);
  useEffect(() => {
    const t = setTimeout(() => (armed.current = false), ARM_MS);
    return () => clearTimeout(t);
  }, []);
  const now = unreadSnapshot(channel);
  const since = now?.since;
  const unread = now?.count ?? 0;
  useEffect(() => {
    if (!snap && since && armed.current) setSnap({ since, count: unread });
  }, [snap, since, unread]);
  const [open, setOpen] = useState(false);
  const [gone, setGone] = useState(false);
  const { run, busy, catchup, error } = useCatchup(channel.discussionId, { since: snap?.since });
  // more may arrive while the bar is up (not less: what was read is still what the summary is about)
  const count = Math.max(snap?.count ?? 0, channel.unread);
  if (!snap || gone || channel.archived) return null;

  const summarize = () => {
    setOpen(true);
    void run();
  };
  const jump = (messageId: string) => path.navigate(channel.kind === 'channel' && channel.mode === 'threads' ? `go/${messageId}` : channelPath(channel.id, messageId));
  const markRead = () => {
    store.run('messenger.read.mark', { channelId: channel.id });
    setGone(true);
  };

  return (
    <div className="shrink-0 border-b border-indigo-100 bg-indigo-50/50" data-testid="catchup" data-open={open || undefined}>
      <div className="flex h-9 items-center gap-2 px-4 text-[12.5px]">
        <span className="text-indigo-500" aria-hidden="true">
          ✦
        </span>
        <span className="truncate font-medium whitespace-nowrap" data-testid="catchup-count">
          {count} new since {sinceLabel(snap.since)}
        </span>
        <span className="text-zinc-400">·</span>
        {!open ? (
          <button type="button" onClick={summarize} className="font-medium whitespace-nowrap text-indigo-700 hover:underline" data-testid="catchup-summarize">
            Summarize
          </button>
        ) : (
          <>
            <button type="button" onClick={() => setOpen(false)} className="text-zinc-500 hover:text-zinc-900" data-testid="catchup-hide">
              Hide ▴
            </button>
            <button type="button" onClick={() => void run()} title="Summarize again" aria-label="Summarize again" className="text-zinc-500 hover:text-zinc-900" data-testid="catchup-again">
              ↻
            </button>
          </>
        )}
        <span className="flex-1" />
        <button type="button" onClick={markRead} className="whitespace-nowrap text-zinc-500 hover:text-zinc-900" data-testid="catchup-mark-read">
          Mark all read
        </button>
      </div>
      {open && (
        <div className="px-4 pb-3" data-testid="catchup-summary">
          {busy && <div className="px-2 text-[12.5px] text-zinc-500">Summarizing…</div>}
          {error && !busy && (
            <div className="px-2 text-[12.5px] text-red-600" data-testid="catchup-error">
              Couldn’t summarize: {error}{' '}
              <button type="button" className="underline" onClick={() => void run()}>
                Retry
              </button>
            </div>
          )}
          {catchup && !busy && (
            <>
              {catchup.points.length === 0 ? (
                <div className="px-2 text-[12.5px] text-zinc-500">Nothing new to summarize.</div>
              ) : (
                <ul className="space-y-0.5">
                  {catchup.points.map((p, i) => {
                    const m = p.citations[0]?.messageId;
                    return (
                      <li key={`${i}:${m ?? ''}`}>
                        <button
                          type="button"
                          disabled={!m}
                          onClick={() => m && jump(m)}
                          className="group flex w-full items-start gap-2 rounded-md px-2 py-1 text-left text-[13px] hover:bg-white focus-visible:bg-white focus-visible:outline-none"
                          data-testid="catchup-point"
                          data-message={m}
                        >
                          <span aria-hidden="true" className="mt-px text-zinc-400 group-hover:text-indigo-600">
                            ↳
                          </span>
                          <span className="flex-1">{p.text}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              <div className="mt-1.5 flex flex-wrap items-center gap-2 pl-2 text-[11px] text-zinc-400">
                <AiSourceBadge source={catchup.source} model={catchup.model} />
                Generated from messages you can see · click a point to jump
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
