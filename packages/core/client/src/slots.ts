/**
 * Client slots (ADR 0018 §7, module-contract `views.slots`): a module shows itself on a screen it does not own — the
 * discussion UI of the core — without importing it or being imported. `defineClientModule({ slots })` declares them; the
 * shell passes the ENABLED modules to `SlotsProvider`, so a disabled module's slots are never drawn; a slot that throws is
 * isolated (a component — by `SlotBoundary`, a function — by try/catch) and never takes the host screen down.
 *
 *   messageActions   (message, ctx) => Action[]                   items of a message's menu (“Create task from message”)
 *   cards            { [entityType]: Component<{ id }> }          a card of a module's object shown under a message
 *   linkify          Array<{ pattern, resolve(match) → id | null }>  text → a link to an object (`WEB-12` → the task)
 *   inboxSections    Array<{ id, title, kinds }>                   the module's sections of its group in the inbox (§3)
 *   personSections   Component<{ accountId }>[]                    sections of a person's profile (W2; was `person.related`)
 *   discussionSeen   (seen: DiscussionSeen) => void               the person has read a discussion to its end (T1/D31: the
 *                                                                  messenger's Objects mark it read, whichever module shows it)
 *   discussionViews  string[]                                     entity types whose bound discussion the module shows itself:
 *                                                                  `openEntity(discussionId)` opens it there (a task's tab)
 *   mobile           { tab?: { title, icon, View, order?, useBadge? },  the module's tab of the mobile shell (MB1: a bottom tab
 *                      screens?(segments) → Component | null }        and its root screen) and its own phone screens for its
 *                                                                  addresses (null — its `View` is drawn in the stack)
 *
 * Besides the slots, the host carries how to open a person's profile (`person`) — an @-mention in a message is a link to it.
 *
 * The module's sidebar (W2) is not a slot — it is the module's own navigation, drawn by the shell next to the module's
 * screen in its pane: `ClientModule.useSidebar()` returns `SidebarSection[]` (types below).
 */
import { Component, createContext, createElement, useContext, useMemo, type ComponentType, type ErrorInfo, type ReactNode } from 'react';
import { type IconName } from './icons.tsx';
import type { ClientEntity, SyncStore } from './store.ts';
import type { ClientModule, Me } from './react.tsx';
import { useStore } from './react.tsx';
import type { DiscussionMessage } from './discussion/model.ts';
import type { InboxSection } from './inbox-model.ts';

/** An item of a message's menu. `command` (optional) hides it from a role that may not run that command. */
export interface MessageAction {
  id: string;
  title: string;
  icon?: IconName;
  command?: string;
  run: () => void | Promise<unknown>;
}

/** What a slot gets besides its subject: the space's store, who is looking, and how to open an object. */
export interface SlotContext {
  store: SyncStore;
  me: Me;
  open: (entityId: string) => void;
}

export type MessageActionsSlot = (message: DiscussionMessage, ctx: SlotContext) => MessageAction[];
export type CardsSlot = Record<string, ComponentType<{ id: string }>>;

/** What `linkify.resolve` may read: the local store (objects the person sees). */
export interface LinkifyContext {
  entities(type: string): ClientEntity[];
  get(id: string): ClientEntity | undefined;
}

export interface LinkifyRule {
  /** What to look for in a message's text (the `g` flag is added when missing). */
  pattern: RegExp;
  /** The id of the object the match names, or null (the match stays text). */
  resolve: (match: string, ctx: LinkifyContext) => string | null;
}

/**
 * A discussion the person has read to its end (T1, D31): its `<Discussion>` — wherever it is drawn, a task's tab or a
 * channel-like screen — sat at the bottom of its feed for `SEEN_DWELL_MS` with the tab visible, and again after each new
 * message while it stays there. Ids and a time only; a module keeps its own reading state by it (the messenger's Objects).
 */
export interface DiscussionSeen {
  discussionId: string;
  /** The object it is bound to; null — a standalone one. */
  subjectId: string | null;
  /** The newest message the reader saw at the bottom (its createdAt). */
  lastMessageAt: string;
}
export type DiscussionSeenSlot = (seen: DiscussionSeen) => void;

/** A section of a person's profile: what the module knows about that person (their open tasks). Draws its own heading. */
export type PersonSection = ComponentType<{ accountId: string }>;

/**
 * A module's bottom tab in the mobile shell (ADR 0018 §7, D47): Inbox · <the modules' tabs by `order`> · Search · You. `View`
 * is the tab's root screen, drawn inside the module's `ModuleLocationProvider` at the module's root — `useModulePath().navigate`
 * from it opens a screen on the stack (a channel, a task). `useBadge` — the count on the tab (default: the module's own
 * `useBadge`, the rail's).
 */
export interface MobileTab {
  title: string;
  icon: IconName;
  View: ComponentType;
  /** Smaller first; ties — the registry's order. The messenger's Chats is 10, Tasks 20 (D47). */
  order?: number;
  useBadge?: () => number;
}

/** The `mobile` slot (ADR 0018 §7): the module's tab and, for its addresses, the screens it draws on a phone. */
export interface MobileSlot {
  tab?: MobileTab;
  /**
   * The phone screen for an address inside the module (`['c', id]`, `['t', 'KOL-12']`) when it differs from the module's
   * `View`; null — the stack draws the module's `View` at that address (MB1: every module; MB2 brings its own screens).
   */
  screens?: (segments: readonly string[]) => ComponentType | null;
}

/** The slots a client module declares (`defineClientModule({ slots })`). */
export interface ClientSlots {
  messageActions?: MessageActionsSlot;
  cards?: CardsSlot;
  linkify?: LinkifyRule[];
  /** The module's sections of its group in the inbox: an item lands in the section it names (or whose `kinds` hold its kind). */
  inboxSections?: InboxSection[];
  /** Sections of a person's profile, drawn only while the module is enabled (ADR 0018 §7). */
  personSections?: PersonSection[];
  /** Told when the person has read a discussion to its end, wherever it is shown (T1, D31). */
  discussionSeen?: DiscussionSeenSlot;
  /**
   * Entity types of this module whose bound discussion it shows on its own screen (a task's Discussion tab): its `openEntity`
   * given the id of such a `core.discussion` opens it there. Another module that lists discussions (the messenger's Objects)
   * hands them over instead of drawing them itself.
   */
  discussionViews?: readonly string[];
  /** The module on a phone (MB1): its bottom tab and its own screens for its addresses. */
  mobile?: MobileSlot;
}

/* ------------------------------------------------------------------ the module's sidebar (W2) */

/** A row of a module's sidebar: a place in the module (`sub` — its address under `/m/<module>/`). */
export interface SidebarRow {
  /** Stable within the module (a key for React and the keyboard). */
  id: string;
  label: string;
  /** Where the row goes inside the module: `today`, `p/WEB/list`. */
  sub: string;
  icon?: ReactNode;
  /** The row shows where the pane is. */
  active?: boolean;
  count?: number;
  countHint?: string;
  /** A small mark after the label (a lock of a private project). */
  extra?: ReactNode;
  /** Something new is there (a channel with unread messages): the label is drawn bold (M1). */
  unread?: boolean;
  /**
   * The row takes what a module's screen drags with the browser's drag and drop (M4, D39: a message dropped on a channel is
   * forwarded there): the data of `type` goes to `drop`; `label` says what the drop does while it is over the row. The
   * keyboard's way to the same is the module's own (a menu item).
   */
  accept?: { type: string; drop: (data: string) => void; label?: string };
  testId?: string;
}

/** A section of a module's sidebar. */
export interface SidebarSection {
  id: string;
  /** The heading (none — the rows follow the previous section after a gap). */
  title?: string;
  rows: SidebarRow[];
  /** A button in the heading (“New project”). */
  action?: { label: string; icon: ReactNode; run: () => void; testId?: string };
  /** A section that folds: its heading is the toggle; `'closed'` — folded until opened. */
  fold?: 'open' | 'closed';
  toggleTestId?: string;
  /**
   * The section takes a row of this module's sidebar (M1: Starred, the order of Channels): dropped on one of its rows — before
   * that row, on its heading — at the end; ⌥↑ / ⌥↓ on a row move it within the section. The module rearranges and the
   * rows come back rearranged; a row it does not know it ignores.
   */
  drop?: (rowId: string, beforeRowId: string | null) => void;
}

/** The slots of a set of modules, with who declared each. */
export interface CollectedSlots {
  personSections: Array<{ module: string; Section: PersonSection }>;
  messageActions: Array<{ module: string; slot: MessageActionsSlot }>;
  /** By entity type; the first module that declares a card for a type draws it. */
  cards: Map<string, { module: string; Card: ComponentType<{ id: string }> }>;
  linkify: Array<{ module: string; rule: LinkifyRule }>;
  inboxSections: Array<{ module: string; section: InboxSection }>;
  discussionSeen: Array<{ module: string; slot: DiscussionSeenSlot }>;
  /** Entity type → the module that shows its discussion itself. */
  discussionViews: Map<string, string>;
  /** The modules' `mobile` slots, in the order of the modules. */
  mobile: Array<{ module: string; slot: MobileSlot }>;
}

/** Gather the slots of `modules` (the enabled ones — the caller decides which are). */
export function collectSlots(modules: ReadonlyArray<Pick<ClientModule, 'name' | 'slots'>>): CollectedSlots {
  const out: CollectedSlots = { messageActions: [], cards: new Map(), linkify: [], inboxSections: [], personSections: [], discussionSeen: [], discussionViews: new Map(), mobile: [] };
  for (const m of modules) {
    const s = m.slots;
    if (!s) continue;
    if (s.messageActions) out.messageActions.push({ module: m.name, slot: s.messageActions });
    for (const [type, Card] of Object.entries(s.cards ?? {})) if (!out.cards.has(type)) out.cards.set(type, { module: m.name, Card });
    for (const rule of s.linkify ?? []) out.linkify.push({ module: m.name, rule });
    for (const section of s.inboxSections ?? []) out.inboxSections.push({ module: m.name, section });
    for (const Section of s.personSections ?? []) out.personSections.push({ module: m.name, Section });
    if (s.discussionSeen) out.discussionSeen.push({ module: m.name, slot: s.discussionSeen });
    for (const type of s.discussionViews ?? []) if (!out.discussionViews.has(type)) out.discussionViews.set(type, m.name);
    if (s.mobile) out.mobile.push({ module: m.name, slot: s.mobile });
  }
  return out;
}

/** Tell the modules a discussion was read to its end; a slot that throws is isolated (logged). */
export function tellDiscussionSeen(slots: CollectedSlots, seen: DiscussionSeen) {
  for (const { module, slot } of slots.discussionSeen) {
    try {
      slot(seen);
    } catch (e) {
      console.error(`the discussionSeen slot of module “${module}” failed`, e);
    }
  }
}

/**
 * The menu items the modules give a message. A module whose slot throws gives none (logged); an item that names a command
 * the person may not run is left out (`can`).
 */
export function messageActionsFor(slots: CollectedSlots, message: DiscussionMessage, ctx: SlotContext, can: (command: string) => boolean): Array<MessageAction & { module: string }> {
  const out: Array<MessageAction & { module: string }> = [];
  for (const { module, slot } of slots.messageActions) {
    try {
      for (const a of slot(message, ctx)) if (!a.command || can(a.command)) out.push({ ...a, module });
    } catch (e) {
      console.error(`the messageActions slot of module “${module}” failed`, e);
    }
  }
  return out;
}

/** A piece of text that a `linkify` rule resolved to an object. */
export interface EntityLink {
  text: string;
  id: string;
  module: string;
}

/**
 * Split `text` into plain strings and links to objects by the `linkify` rules: every match of every rule, earlier first,
 * overlaps skipped; a match that resolves to nothing (or whose rule throws) stays text.
 */
export function linkifyText(text: string, rules: CollectedSlots['linkify'], ctx: LinkifyContext): Array<string | EntityLink> {
  if (!rules.length || !text) return [text];
  const found: Array<{ at: number; end: number; text: string; module: string; rule: LinkifyRule }> = [];
  for (const { module, rule } of rules) {
    const re = new RegExp(rule.pattern.source, rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`);
    for (const m of text.matchAll(re)) if (m[0]) found.push({ at: m.index, end: m.index + m[0].length, text: m[0], module, rule });
  }
  found.sort((a, b) => a.at - b.at || b.end - a.end);
  const out: Array<string | EntityLink> = [];
  let pos = 0;
  for (const f of found) {
    if (f.at < pos) continue;
    let id: string | null = null;
    try {
      id = f.rule.resolve(f.text, ctx);
    } catch (e) {
      console.error(`the linkify slot of module “${f.module}” failed`, e);
    }
    if (!id) continue;
    if (f.at > pos) out.push(text.slice(pos, f.at));
    out.push({ text: f.text, id, module: f.module });
    pos = f.end;
  }
  if (pos < text.length) out.push(text.slice(pos));
  return out;
}

/* ------------------------------------------------------------------ the host */

/** How the shell opens a person's profile (an @-mention, a person in a slot). */
export interface PersonLinks {
  open: (accountId: string) => void;
  href: (accountId: string) => string | undefined;
}

/** What the shell gives the slots' hosts: the enabled modules' slots and how to open / link an object. */
export interface SlotsHost {
  modules: readonly ClientModule[];
  slots: CollectedSlots;
  /** Open an object where its module shows it (a task → its page). */
  open: (entityId: string) => void;
  /** The address of an object, for a real link (open in a new tab); undefined — no address of its own. */
  href: (entityId: string) => string | undefined;
  /** A person's profile; none outside the shell (a mention is then plain text). */
  person?: PersonLinks;
}

const EMPTY: SlotsHost = { modules: [], slots: collectSlots([]), open: () => undefined, href: () => undefined };
const SlotsCtx = createContext<SlotsHost>(EMPTY);

/** The shell wraps a space in this with the enabled modules; a screen may nest one to add modules (a dev probe). */
export function SlotsProvider({ modules, open, href, person, children }: { modules: readonly ClientModule[]; open?: SlotsHost['open']; href?: SlotsHost['href']; person?: PersonLinks; children: ReactNode }) {
  const outer = useContext(SlotsCtx);
  const people = person ?? outer.person;
  const value = useMemo<SlotsHost>(() => ({ modules, slots: collectSlots(modules), open: open ?? EMPTY.open, href: href ?? EMPTY.href, ...(people ? { person: people } : {}) }), [modules, open, href, people]);
  return createElement(SlotsCtx.Provider, { value }, children);
}

/** The slots of the enabled modules and the host's navigation (empty outside a `SlotsProvider`). */
export function useSlots(): SlotsHost {
  return useContext(SlotsCtx);
}

/**
 * The store as `linkify` reads it. The object is stable (a feed of 1 000 rows does not re-render on every change of the
 * store): it reads the store when called; the store keeps each type's list until an entity of the type changes.
 */
export function useLinkifyContext(): LinkifyContext {
  const store = useStore();
  return useMemo(() => linkifyContextOf(store), [store]);
}

/** A `LinkifyContext` over a store (see `useLinkifyContext`). */
export function linkifyContextOf(store: SyncStore): LinkifyContext {
  return { get: (id) => store.visible().get(id), entities: (type) => store.entitiesOf(type) };
}

/** Isolates a slot's component: when it throws, a quiet placeholder takes its place and the host screen goes on. */
export class SlotBoundary extends Component<{ slot: string; module: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(e: Error, info: ErrorInfo) {
    console.error(`the ${this.props.slot} slot of module “${this.props.module}” failed`, e, info.componentStack);
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    return createElement('div', { 'data-testid': 'slot-failed', className: 'text-[11px] text-zinc-400 italic' }, `${this.props.module}: this preview is unavailable`);
  }
}
