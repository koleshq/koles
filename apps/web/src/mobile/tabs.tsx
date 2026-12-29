/**
 * The phone's tabs (MB1; D47, D37; prototype `mobile/MobileApp.tsx:72-99` — behaviour): the bottom bar — Inbox · the
 * modules' tabs (the `mobile` slot: Chats in a team space, Tasks) · Search · You — with their badges (the inbox's open
 * items, a module's own count: the messenger's unread), a long press on You opens the space switcher; and each tab's root.
 *
 * Inbox's root is the phone's own list (ADR 0018 §3 — the same items and actions as the desktop screen): a row swipes
 * left — Done, right — Later (tomorrow 9:00 on the person's clock), each with Undo in the toast; the row's buttons do the
 * same without a swipe; a tap opens its object on the stack.
 */
import { useCallback, useRef, type ReactNode } from 'react';
import {
  Avatar,
  Icon,
  LATER_OPTIONS,
  SlotBoundary,
  SwipeRow,
  ageLabel,
  untilLabel,
  InboxCard,
  useInbox,
  useInboxCount,
  usePeople,
  useSlots,
  useStore,
  useToasts,
  useUndoToast,
  type ClientModule,
  type DiscussionData,
  type InboxEntity,
  type MobileTabDef,
} from '@koles/client';
import { NavBadge } from '../nav-badge.tsx';
import { ownerModuleOf } from '../owner.ts';
import { Eyebrow, MobileHeader, ModuleAt, useMobileNav } from './stack.tsx';
import { MobileSearch } from './search.tsx';
import { YouScreen } from './you.tsx';

/** How long a press on You is a long press (ms): the space switcher. */
const LONG_PRESS_MS = 450;

const SHELL_TABS: Record<string, { title: string; icon: ReactNode }> = {
  inbox: { title: 'Inbox', icon: <Icon name="inbox" size={22} /> },
  search: { title: 'Search', icon: <Icon name="search" size={22} /> },
  you: { title: 'You', icon: <Icon name="user" size={22} /> },
};

/** A tab's title and icon: the shell's, or the module's `mobile.tab`. */
export function useTabLook(): (t: MobileTabDef) => { title: string; icon: ReactNode; useBadge?: () => number } {
  const { slots, modules } = useSlots();
  return useCallback(
    (t: MobileTabDef) => {
      if (t.key === 'inbox') return { ...SHELL_TABS.inbox!, useBadge: useInboxCount };
      if (!t.module) return SHELL_TABS[t.key] ?? { title: t.key, icon: null };
      const tab = slots.mobile.find((x) => x.module === t.module)?.slot.tab;
      const m = modules.find((x) => x.name === t.module);
      const name = tab?.icon ?? m?.icon;
      return { title: tab?.title ?? m?.title ?? t.key, icon: name && <Icon name={name} size={22} />, useBadge: tab?.useBadge ?? m?.useBadge };
    },
    [slots.mobile, modules],
  );
}

export function BottomTabs() {
  const nav = useMobileNav()!;
  const look = useTabLook();
  const press = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const long = useRef(false);
  const stop = () => clearTimeout(press.current);
  return (
    <nav className="flex shrink-0 border-t border-line bg-bg pb-[env(safe-area-inset-bottom)]" aria-label="Tabs" data-testid="mobile-tabs">
      {nav.tabs.map((t) => {
        const { title, icon, useBadge } = look(t);
        const on = nav.tab === t.key;
        return (
          <button
            key={t.key}
            type="button"
            data-testid="mobile-tab"
            data-tab={t.key}
            aria-current={on ? 'page' : undefined}
            title={t.key === 'you' ? 'You — long press: switch space' : undefined}
            onPointerDown={() => {
              long.current = false;
              stop();
              // long press on You: the space switcher (ADR 0012, prototype M10)
              if (t.key === 'you')
                press.current = setTimeout(() => {
                  long.current = true;
                  nav.setSheet(true);
                }, LONG_PRESS_MS);
            }}
            onPointerUp={stop}
            onPointerLeave={stop}
            onPointerCancel={stop}
            onContextMenu={(e) => t.key === 'you' && e.preventDefault()}
            onClick={() => {
              if (long.current) {
                long.current = false;
                return;
              }
              nav.selectTab(t.key);
            }}
            className={`relative flex h-[54px] min-w-0 flex-1 flex-col items-center justify-center gap-[3px] text-[10.5px] font-medium select-none [-webkit-touch-callout:none] ${on ? 'text-fg' : 'text-muted'}`}
          >
            <span className={`absolute top-[-1px] left-1/2 h-[2px] w-7 -translate-x-1/2 ${on ? 'bg-accent' : 'bg-transparent'}`} aria-hidden="true" />
            <span className={`relative flex h-[22px] items-center ${on ? 'text-accent' : ''}`} data-nav-tile>
              {icon}
              {useBadge && <TabBadge tab={t.key} useBadge={useBadge} strong={t.key === 'inbox'} />}
            </span>
            <span className="max-w-full truncate px-0.5" data-nav-label>{title}</span>
          </button>
        );
      })}
    </nav>
  );
}

function TabBadge({ tab, useBadge, strong }: { tab: string; useBadge: () => number; strong: boolean }) {
  // a tab's hook is fixed for this component's life (its button is keyed by the tab)
  // eslint-disable-next-line react/hooks
  const n = useBadge();
  return <NavBadge n={n} label={`${n} new`} look={strong ? 'tab' : 'tabQuiet'} testId="mobile-tab-badge" tab={tab} />;
}

/** A tab's root screen. */
export function TabRoot({ tab, modules }: { tab: MobileTabDef; modules: Record<string, ClientModule> }) {
  const nav = useMobileNav()!;
  const look = useTabLook();
  const { slots } = useSlots();
  if (tab.key === 'inbox') return <MobileInbox />;
  if (tab.key === 'search') return <MobileSearch />;
  if (tab.key === 'you') return <YouScreen />;
  const View = tab.module ? slots.mobile.find((x) => x.module === tab.module)?.slot.tab?.View : undefined;
  if (!tab.module || !View || !modules[tab.module]) return null;
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="mobile-module-root" data-module={tab.module}>
      <MobileHeader title={look(tab).title} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <ModuleAt base={nav.base} module={tab.module} address={tab.root}>
          <SlotBoundary slot="mobile" module={tab.module}>
            <View />
          </SlotBoundary>
        </ModuleAt>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ Inbox */

const TOMORROW = LATER_OPTIONS.find((o) => o.preset === 'tomorrow9')!;

function MobileInbox() {
  const inbox = useInbox();
  const store = useStore();
  const undo = useUndoToast();
  const open = useOpenInboxItem();
  const act = useCallback(
    (item: InboxEntity, command: string, input: Record<string, unknown>, label: string) => {
      const h = store.runBatch([{ command, input: { id: item.id, ...input } }]);
      undo?.show(h.txId, label, h);
    },
    [store, undo],
  );
  const done = (i: InboxEntity) => act(i, 'core.inbox.done', {}, 'Marked as done');
  const later = (i: InboxEntity) => act(i, 'core.inbox.later', { preset: TOMORROW.preset }, `Reminder set · ${TOMORROW.label}`);
  const row = (i: InboxEntity) => <InboxRow key={i.id} item={i} onOpen={() => open(i)} onDone={() => done(i)} onLater={i.data.state === 'open' ? () => later(i) : undefined} />;
  const empty = inbox.groups.length === 0 && inbox.later.length === 0;
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="mobile-inbox">
      <MobileHeader title="Inbox">
        {inbox.open > 0 && (
          <span className="rounded-full bg-accent-soft px-2 text-[12px] font-semibold text-accent-ink tabular-nums" data-testid="mobile-inbox-count">
            {inbox.open}
          </span>
        )}
      </MobileHeader>
      <div className="min-h-0 flex-1 overflow-y-auto pb-6">
        {empty ? (
          <div className="flex h-full flex-col items-center justify-center px-8 text-center" data-testid="mobile-inbox-empty">
            <span className="flex h-12 w-12 items-center justify-center rounded-full bg-accent-soft text-accent-ink"><Icon name="check" size={22} /></span>
            <div className="mt-4 text-[17px] font-semibold">You’re all caught up</div>
            <p className="mt-1 text-[13.5px] text-muted">New mentions and anything that needs you land here.</p>
          </div>
        ) : (
          <>
            <div className="px-4 text-[12.5px] text-muted">Swipe left — done, right — later.</div>
            {inbox.groups.map((g) =>
              g.sections.map((s) => (
                <section key={`${g.group}:${s.id}`} data-testid="mobile-inbox-section" data-section={s.id}>
                  <Eyebrow count={s.items.length}>{inbox.groups.length > 1 ? `${g.title} · ${s.title}` : s.title}</Eyebrow>
                  {s.items.map(row)}
                </section>
              )),
            )}
            {inbox.later.length > 0 && (
              <section data-testid="mobile-inbox-later">
                <Eyebrow count={inbox.later.length}>Later</Eyebrow>
                {inbox.later.map(row)}
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Open an item's object where its module shows it — the desktop Inbox's rule (`inbox.tsx`): a module's object (or the
 * core discussion a module set up, at the message itself), a join request → Space settings, a standalone discussion → the
 * dev screen (dev builds).
 */
function useOpenInboxItem() {
  const store = useStore();
  const slots = useSlots();
  const nav = useMobileNav()!;
  const toasts = useToasts();
  return useCallback(
    (i: InboxEntity) => {
      const target = i.data.openId;
      const e = store.visible().get(target);
      if (e && ownerModuleOf(e)) return slots.open(e.module === 'core' && i.data.subjectType === 'core.message' ? i.data.subjectId : target);
      if (i.data.subjectType === 'core.join_request') return nav.open('/settings');
      if (e?.type === 'core.discussion' && !(e.data as unknown as DiscussionData).subjectId && import.meta.env.DEV) return nav.open(`/dev/discussion/${target}`);
      toasts?.show({ id: 'inbox-open', text: 'This opens with its module — not in this space yet', testId: 'inbox-open-missing' });
    },
    [store, slots, nav, toasts],
  );
}

function InboxRow({ item, onOpen, onDone, onLater }: { item: InboxEntity; onOpen: () => void; onDone: () => void; onLater?: () => void }) {
  const people = usePeople();
  const store = useStore();
  const d = item.data;
  const asker = d.kind === 'core.join_request' ? (store.visible().get(d.subjectId)?.data as { name?: string } | undefined)?.name : undefined;
  const who = asker ?? (d.actorId ? people.name(d.actorId) : 'Koles');
  return (
    <SwipeRow
      left={{ label: 'Done', icon: <Icon name="check" size={18} />, tone: 'done', run: onDone }}
      right={onLater ? { label: TOMORROW.label, icon: <Icon name="alarm" size={18} />, tone: 'later', run: onLater } : undefined}
      attrs={{ 'data-testid': 'mobile-inbox-row', 'data-inbox-id': item.id, 'data-state': d.state }}
    >
      <div className="flex gap-3 px-4 pt-3">
        {d.actorId ? (
          <Avatar id={d.actorId} name={who} size={34} />
        ) : (
          <span className="flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent-ink"><Icon name="alarm" size={18} /></span>
        )}
        <div className="min-w-0 flex-1 border-b border-line pb-3">
          <button type="button" onClick={onOpen} className="block w-full text-left" data-testid="mobile-inbox-open">
            <span className="flex items-baseline gap-2">
              <span className="shrink-0 text-[14.5px] font-semibold">{who}</span>
              <span className="min-w-0 flex-1 truncate text-[12px] text-muted">{d.context}</span>
              <span className="inline-flex shrink-0 items-center gap-1 text-[11.5px] text-muted tabular-nums">
                {d.state === 'later' && d.laterUntil ? (
                  <>
                    <Icon name="alarm" size={12} /> {untilLabel(d.laterUntil)}
                  </>
                ) : (
                  ageLabel(d.updatedAt)
                )}
              </span>
            </span>
            <span className="mt-0.5 block text-[12.5px] text-muted">
              {d.title}
              {d.count > 1 && <span className="ml-1 rounded bg-hover px-1 text-[10.5px] tabular-nums">×{d.count}</span>}
            </span>
            {d.preview && <span className="mt-1 line-clamp-2 block text-[14.5px] leading-[1.4]">{d.preview}</span>}
          </button>
          <InboxCard item={item} />
          <div className="mt-2.5 flex gap-2">
            <button type="button" onClick={onDone} className="inline-flex h-8 items-center gap-1.5 rounded-md border border-line-strong px-3 text-[13px] font-medium active:bg-hover" data-testid="mobile-inbox-done">
              <Icon name="check" size={15} /> Done
            </button>
            {onLater && (
              <button type="button" onClick={onLater} className="inline-flex h-8 items-center gap-1.5 rounded-md border border-line px-3 text-[13px] font-medium text-muted active:bg-hover" data-testid="mobile-inbox-later">
                <Icon name="alarm" size={15} /> Later
              </button>
            )}
          </div>
        </div>
      </div>
    </SwipeRow>
  );
}
