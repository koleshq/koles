/**
 * The inbox in a screen (ADR 0018 §3, §7): the person's `core.inbox_item` entities from the local store — they ride the
 * ordinary sync, so a new item, an action of theirs on another device or a woken `later` shows at once — laid out by
 * `inboxLayout` with the sections the enabled modules declare (`inboxSections` slot). `useInboxCount` is the badge.
 * `InboxCard`: under an open row of a kind its module asks for (`InboxSection.cardKinds`), the subject's card from the
 * `cards` slot — the decision is made right in the inbox; a click inside it never opens or swipes the row.
 */
import { useMemo, type ReactNode } from 'react';
import { useEntities, useEntity, useMe } from './react.tsx';
import { SlotBoundary, useSlots } from './slots.ts';
import { INBOX_TYPE, cardKindsOf, inboxLayout, type InboxEntity, type InboxItemData, type InboxLayout } from './inbox-model.ts';

/** The person's inbox, laid out: open items by group and section, Later, handled. */
export function useInbox(): InboxLayout {
  const all = useEntities<InboxItemData>(INBOX_TYPE);
  const me = useMe();
  const { modules, slots } = useSlots();
  return useMemo(() => {
    const titles = Object.fromEntries(modules.map((m) => [m.name, m.title]));
    return inboxLayout(
      all.filter((i) => i.data.recipientId === me.account.id),
      slots.inboxSections,
      titles,
    );
  }, [all, me.account.id, modules, slots.inboxSections]);
}

/** How many items ask for the person now (open) — the badge on the Inbox item of the navigation. */
export function useInboxCount(): number {
  const all = useEntities<InboxItemData>(INBOX_TYPE);
  const me = useMe();
  return useMemo(() => all.filter((i) => i.data.recipientId === me.account.id && i.data.state === 'open').length, [all, me.account.id]);
}

/**
 * The card of an item's subject under its row: drawn when the item is open or later, its module lists the kind in
 * `cardKinds`, the subject is in the store and an enabled module draws a card for its type. Isolated like every slot.
 */
export function InboxCard({ item }: { item: InboxEntity }): ReactNode {
  const { slots } = useSlots();
  const kinds = useMemo(() => cardKindsOf(slots.inboxSections), [slots.inboxSections]);
  const d = item.data;
  const on = (d.state === 'open' || d.state === 'later') && kinds.has(d.kind);
  const subject = useEntity(on ? d.subjectId : null);
  const card = subject ? slots.cards.get(subject.type) : undefined;
  if (!on || !subject || !card) return null;
  return (
    <div className="mt-1.5 cursor-default" data-testid="inbox-row-card" onClick={stop} onPointerDown={stop} onKeyDown={stop}>
      <SlotBoundary slot="cards" module={card.module}>
        <card.Card id={subject.id} />
      </SlotBoundary>
    </div>
  );
}

/** A click, a touch or a key inside the card is the card's — never the row's (open, swipe, the list's keys). */
const stop = (e: { stopPropagation(): void }) => e.stopPropagation();
