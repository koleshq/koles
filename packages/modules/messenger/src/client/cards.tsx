/**
 * Objects in the feed (mod-messenger-ux «Объекты в ленте», prototype `ObjectCard.tsx`; ADR 0018 §7 slot `cards`):
 *
 *   DecisionCard   the messenger's card of a decision under a message that names it (`D-3`) or that it came from: its key,
 *                  Active / Superseded (by what), the wording, who and when, the source and the log. Live — it follows
 *                  the store. A decision the reader does not see never gets here (a link stays text, a relation is not
 *                  sent); one that goes while shown leaves a neutral plaque.
 *   SourceCards    under a message of a channel: the objects made from it — a decision, a task — which link to it
 *                  (`core.related {kind: 'source'}`, the right to link is the object's). Each is drawn by its module's
 *                  `cards` slot (a task — by tasks), isolated by `SlotBoundary`; only what the reader sees arrives.
 */
import { useMemo } from 'react';
import { Icon, Avatar, SlotBoundary, usePeople, useEntity, useSlots, type ClientRelation } from '@koles/client';
import type { DecisionData } from '../shared.ts';
import { StatusPill } from './decisions.tsx';
import { snap } from './snapshot.ts';

const shortDate = (iso: string) => (Number.isNaN(Date.parse(iso)) ? '—' : new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }));

export function DecisionCard({ id }: { id: string }) {
  const raw = useEntity<DecisionData>(id);
  const e = raw && snap(raw); // complete (K6)
  const host = useSlots();
  const people = usePeople();
  const byRaw = useEntity<DecisionData>(e?.data.supersededBy ?? null);
  const by = byRaw && snap(byRaw);
  if (!e || e.type !== 'messenger.decision') {
    return (
      <div className="flex max-w-[520px] items-center gap-2 rounded-lg border border-dashed border-zinc-300 bg-zinc-50 px-2.5 py-2 text-[12.5px] text-zinc-500" data-testid="decision-card-hidden">
        <Icon name="lock" size={14} /> A decision you can’t see
      </div>
    );
  }
  const d = e.data;
  const active = d.status === 'active';
  return (
    <div className={`max-w-[520px] rounded-lg border p-2.5 ${active ? 'border-copper-200 bg-copper-50/40' : 'border-zinc-200 bg-white'}`} data-testid="decision-card" data-decision={id} data-status={d.status}>
      <div className="flex items-start gap-2">
        <Icon name="decision" size={16} className={`mt-0.5 ${active ? 'text-copper-600' : 'text-zinc-400'}`} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-zinc-500">
            <span className="font-mono" data-testid="decision-card-key">
              {d.key}
            </span>
            <StatusPill status={d.status} />
            {by && (
              <button type="button" className="hover:text-zinc-900 hover:underline" onClick={() => host.open(by.id)} data-testid="decision-card-superseded-by">
                superseded by <span className="font-mono">{by.data.key}</span>
              </button>
            )}
          </div>
          <div className={`mt-1 text-[13px] font-medium ${active ? 'text-zinc-900' : 'text-zinc-400 line-through'}`} data-testid="decision-card-text">
            {d.text}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-zinc-500">
            {d.decidedBy.map((p) => (
              <span key={p} className="inline-flex items-center gap-1">
                <Avatar id={p} name={people.name(p)} size={16} />
                {people.name(p)}
              </span>
            ))}
            <span>· {shortDate(d.decidedAt)}</span>
            {d.sourceMessageId && (
              <button type="button" className="text-copper-700 hover:underline" onClick={() => host.open(d.sourceMessageId!)} data-testid="decision-card-source">
                · Source <Icon name="arrowOut" size={12} />
              </button>
            )}
            <button type="button" className="text-copper-700 hover:underline" onClick={() => host.open(id)} data-testid="decision-card-log">
              · Decision log
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** A relation of an object to the message it was made from. */
export const isSourceOf = (messageId: string) => (r: ClientRelation) => r.toId === messageId && r.type === 'core.related' && r.meta?.kind === 'source';

/**
 * The cards of the objects made from a message (a decision, a task), under it — skipping one whose key its text already
 * names (the core's `linkify` draws that card itself).
 */
export function SourceCards({ messageId, body, relations }: { messageId: string; body: string; relations: readonly ClientRelation[] }) {
  const host = useSlots();
  const ids = useMemo(() => [...new Set(relations.filter(isSourceOf(messageId)).map((r) => r.fromId))], [relations, messageId]);
  if (!ids.length) return null;
  return (
    <div className="flex flex-col gap-1.5 px-4 pt-1 pb-1 pl-[56px]" data-testid="message-source-cards" data-message={messageId}>
      {ids.map((id) => (
        <SourceCard key={id} id={id} body={body} slots={host.slots.cards} />
      ))}
    </div>
  );
}

function SourceCard({ id, body, slots }: { id: string; body: string; slots: ReturnType<typeof useSlots>['slots']['cards'] }) {
  const e = useEntity<{ key?: string }>(id);
  const card = e && slots.get(e.type);
  if (!e || !card) return null;
  if (e.data.key && new RegExp(`\\b${e.data.key}\\b`).test(body)) return null;
  return (
    <SlotBoundary slot="cards" module={card.module}>
      <card.Card id={id} />
    </SlotBoundary>
  );
}
