/**
 * Objects (D31, mod-messenger-ux «Навигация»): the sidebar's section of the discussions of other modules' objects
 * that are the person's — they wrote there, were mentioned, or follow the object (the server decides, `commands/objects.ts`)
 * — with what is unread in them, and the screen `o/<discussionId>` that opens one: the core's `<Discussion>` of the object
 * (the very discussion its module's tab shows, ADR 0009), “Open in <module>” for the object itself. A row shows only while
 * the person sees the object (it is in their store); its title is the object's own, never a copy.
 *
 * Where a row opens: the object's own module when it shows that discussion itself (`slots.discussionViews` — a task's
 * Discussion tab, a cycle's): the row's `o/<id>?open=<ticket>` hands it over (`openEntity(discussionId)`) once; otherwise — and on
 * the way back — the discussion is drawn here. Read anywhere (the core's `<Discussion>` at its
 * end, `slots.discussionSeen`), it is marked read here too.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { Discussion, useEntities, useEntity, useMe, useModulePath, useSlots, useStore, type ClientEntity, type DiscussionData, type DiscussionSeen, type DiscussionSeenSlot, type SyncStore } from '@koles/client';
import { OBJECT_READ, type ObjectReadData, type ObjectWhy } from '../shared.ts';
import { dataOf } from './snapshot.ts';
import { snap } from './snapshot.ts';

/** A row of the Objects section. */
export interface ObjectConversation {
  discussionId: string;
  subjectId: string;
  /** ` Plan the launch` — the object's title (its key first, when it has one). */
  label: string;
  module: string;
  moduleTitle: string;
  icon: string;
  unread: number;
  why: ObjectWhy;
  /** The last message's time (its order in the section). */
  at: string;
  /** Its module shows the discussion itself (`slots.discussionViews`): the row hands it over. */
  handoff: boolean;
}

/** At most this many read ones are listed (the unread ones always are), the latest first. */
export const OBJECTS_MAX = 15;

const WHY_HINT: Record<ObjectWhy, string> = { author: 'You wrote there', mention: 'You were mentioned there', follower: 'You follow it' };
export const whyHint = (w: ObjectWhy) => WHY_HINT[w];

/** The object's name as a row says it. */
export function objectLabel(subject: Pick<ClientEntity, 'title' | 'data'>): string {
  const key = (subject.data as { key?: unknown }).key;
  const title = subject.title.trim() || 'Untitled';
  return typeof key === 'string' && key && !title.startsWith(key) ? `${key} ${title}` : title;
}

/**
 * My object discussions, from my read marks and the store: one whose object I do not see (it is not in my store) or whose
 * module is not enabled here is not listed. Unread first is not an order — the latest message is; the read ones beyond
 * `max` fall off.
 */
export function objectsOf(
  reads: readonly ClientEntity[],
  get: (id: string) => ClientEntity | undefined,
  me: string,
  modules: ReadonlyArray<{ name: string; title: string; icon: string }>,
  max = OBJECTS_MAX,
  views: ReadonlyMap<string, string> = new Map(),
): ObjectConversation[] {
  const out: ObjectConversation[] = [];
  for (const r of reads) {
    const d = dataOf<ObjectReadData>(r);
    if (d.accountId !== me) continue;
    const subject = get(d.subjectId);
    const m = subject && modules.find((x) => x.name === subject.module);
    if (!subject || !m) continue;
    const disc = get(d.discussionId)?.data as Partial<DiscussionData> | undefined;
    out.push({
      discussionId: d.discussionId,
      subjectId: d.subjectId,
      label: objectLabel(subject),
      module: m.name,
      moduleTitle: m.title,
      icon: m.icon,
      unread: d.unread,
      why: d.why,
      at: disc?.lastMessageAt ?? d.lastReadAt ?? d.createdAt,
      handoff: views.get(subject.type) === subject.module,
    });
  }
  out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.discussionId.localeCompare(b.discussionId)));
  let read = 0;
  return out.filter((o) => o.unread > 0 || ++read <= max);
}

/** The Objects section's rows, live: my marks, the discussions (their last message) and the objects I see. */
export function useObjects(): ObjectConversation[] {
  const me = useMe();
  const store = useStore();
  const { modules, slots } = useSlots();
  const reads = useEntities(OBJECT_READ);
  const discussions = useEntities('core.discussion');
  return useMemo(() => {
    // a discussion from its own list (a new message there moves the row up), anything else from the store
    const seen = store.visible();
    const byId = new Map(discussions.map((d) => [d.id, d]));
    return objectsOf(reads, (id) => byId.get(id) ?? seen.get(id), me.account.id, modules, OBJECTS_MAX, slots.discussionViews);
  }, [reads, discussions, store, me.account.id, modules, slots.discussionViews]);
}

/** Whether a discussion read to its end (`slots.discussionSeen`) leaves something to mark in my Objects. */
export function needsMark(entities: Iterable<ClientEntity>, seen: Pick<DiscussionSeen, 'discussionId'>): boolean {
  for (const e of entities) {
    if (e.type !== OBJECT_READ) continue;
    const d = dataOf<ObjectReadData>(e);
    if (d.discussionId === seen.discussionId) return d.unread > 0 || d.lastReadAt === null;
  }
  return false;
}

/** The store the slot runs its command through (set by the background while the space is open). */
let seenStore: Pick<SyncStore, 'entitiesOf' | 'run'> | null = null;
export const setSeenStore = (s: Pick<SyncStore, 'entitiesOf' | 'run'> | null) => {
  seenStore = s;
};

/** `slots.discussionSeen`: an object's discussion read to its end — in its module's tab or here — is read in Objects too. */
export const discussionSeen: DiscussionSeenSlot = (seen) => {
  const s = seenStore;
  if (!s || !seen.subjectId || !needsMark(s.entitiesOf(OBJECT_READ), seen)) return;
  void s.run('messenger.object.read', { discussionId: seen.discussionId });
};

/**
 * A row that hands its discussion over carries a ticket (`?open=<ticket>`); `ObjectScreen` hands over only on the current
 * one and then issues the next, so the address left in the history (Back) shows the discussion here — no loop.
 */
let current = `${Math.random().toString(36).slice(2, 8)}-0`;
let tickets = 0;
const ticketListeners = new Set<() => void>();
export const handoffTicket = () => current;
function takeTicket(t: string): boolean {
  if (t !== current) return false;
  current = `${current.split('-')[0]}-${++tickets}`;
  for (const l of ticketListeners) l();
  return true;
}
export function useHandoffTicket(): string {
  return useSyncExternalStore(
    (l) => {
      ticketListeners.add(l);
      return () => void ticketListeners.delete(l);
    },
    handoffTicket,
  );
}

/** `o/<discussionId>`: the object's discussion. Opening it marks it read, and so does a message arriving while it is open. */
export function ObjectScreen({ discussionId }: { discussionId: string }) {
  const me = useMe();
  const store = useStore();
  const path = useModulePath();
  const { modules, open, slots } = useSlots();
  const discussion = useEntity<DiscussionData>(discussionId);
  const reads = useEntities<ObjectReadData>(OBJECT_READ).map((r) => snap(r)); // complete (K6)
  const mark = reads.find((r) => r.data.discussionId === discussionId && r.data.accountId === me.account.id);
  const subjectId = discussion?.data.subjectId ?? mark?.data.subjectId ?? null;
  const subject = useEntity(subjectId);
  const module = subject ? modules.find((m) => m.name === subject.module) : undefined;
  const pending = !!mark && (mark.data.unread > 0 || mark.data.lastReadAt === null);
  useEffect(() => {
    if (pending && subject) void store.run('messenger.object.read', { discussionId });
  }, [pending, subject, store, discussionId]);
  // from the row (`?open=<ticket>`): its module shows it — hand it over, once per ticket, so Back to this address shows it
  // here instead of handing it over again
  const shown = !!subject && slots.discussionViews.get(subject.type) === subject.module;
  const asked = path.search.open;
  useEffect(() => {
    if (shown && asked && takeTicket(asked)) open(discussionId);
  }, [shown, asked, open, discussionId]);

  if (!subject || !subjectId) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-[13px] text-zinc-400" data-testid="messenger-missing">
        This discussion is not available.
      </div>
    );
  }
  const label = objectLabel(subject);
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="messenger-object" data-discussion={discussionId} data-subject={subjectId}>
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-zinc-200 px-4" data-testid="messenger-header">
        <span className="text-zinc-400" aria-hidden="true">
          {module?.icon ?? '💬'}
        </span>
        <span className="truncate text-[14px] font-semibold" data-testid="messenger-object-title">
          {label}
        </span>
        {mark && <span className="min-w-0 truncate text-[12px] text-zinc-500">{whyHint(mark.data.why)}</span>}
        <span className="flex-1" />
        {module && (
          <button type="button" className="rounded-md border border-zinc-300 bg-white px-2.5 py-1 text-[12.5px] font-medium hover:bg-zinc-100" onClick={() => open(subjectId)} data-testid="messenger-object-open">
            Open in {module.title}
          </button>
        )}
      </div>
      <Discussion discussionId={discussionId} placeholder={`Message ${label}`} className="min-h-0 flex-1" />
    </div>
  );
}
