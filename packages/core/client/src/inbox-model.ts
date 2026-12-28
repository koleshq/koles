/**
 * The inbox of the core as the client sees it (ADR 0018 §3): the `core.inbox_item` snapshot, the optimistic predictions of
 * the recipient's commands (done / later / not for me / restore — the row leaves or comes back at once), the "later"
 * presets, and the layout of the screen — groups by module, sections of each module (the core's own and the
 * `inboxSections` slot of the enabled modules), then Later, then what was handled. No React here (the store imports it).
 */
import type { ClientEntity, Patch, PredictContext, Predictor } from './store.ts';

export const INBOX_TYPE = 'core.inbox_item';
export type InboxState = 'open' | 'later' | 'done' | 'not_for_me';
export type LaterPreset = 'in3h' | 'tomorrow9' | 'monday9';

/** The snapshot of an item (the kernel's `InboxItemData`). */
export interface InboxItemData {
  recipientId: string;
  kind: string;
  group: string;
  section: string;
  subjectId: string;
  subjectType: string;
  /** What opening the item opens: the object a message's discussion is about, the discussion, or the subject. */
  openId: string;
  /** Where it happened (the discussion's or the object's title). */
  context: string;
  /** Who caused it; null — the system. */
  actorId: string | null;
  title: string;
  preview: string | null;
  state: InboxState;
  laterUntil: string | null;
  count: number;
  createdAt: string;
  updatedAt: string;
  stateAt: string;
  parentModule?: string;
  /** The producer that closed it on the server (ADR 0020 `ctx.inbox.resolve`): shown in Done as “Resolved”. */
  resolvedBy?: string;
}
export type InboxEntity = ClientEntity & { data: InboxItemData };

/** A section of a module's group in the inbox (the `inboxSections` slot, ADR 0018 §7). */
export interface InboxSection {
  id: string;
  title: string;
  /** Kinds it gathers besides the items that name it as their `section`. */
  kinds: string[];
  /**
   * Kinds whose open (and later) rows draw their subject's card — the module's `cards` slot — under the text, so the
   * person acts right in the inbox (e.g. Approve / Decline a request). Other kinds: text only.
   */
  cardKinds?: string[];
}

/** The modules' kinds whose rows draw their subject's card (`InboxSection.cardKinds`). */
export function cardKindsOf(sections: ReadonlyArray<{ section: InboxSection }>): ReadonlySet<string> {
  return new Set(sections.flatMap((s) => s.section.cardKinds ?? []));
}

/** The core's own group and sections: mentions (ADR 0018 §2 → §3), join requests (ADR 0012 §4: to admins; "approved" to the person). */
export const CORE_GROUP = { group: 'core', title: 'General' } as const;
export const CORE_INBOX_SECTIONS: InboxSection[] = [
  { id: 'mentions', title: 'Mentions', kinds: ['core.mention'] },
  { id: 'requests', title: 'Join requests', kinds: ['core.join_request', 'core.join_approved'] },
];

export const LATER_OPTIONS: ReadonlyArray<{ preset: LaterPreset; label: string }> = [
  { preset: 'in3h', label: 'In 3 hours' },
  { preset: 'tomorrow9', label: 'Tomorrow 9:00' },
  { preset: 'monday9', label: 'Next Monday 9:00' },
];

/* ------------------------------------------------------------------ time */

function partsIn(timeZone: string | undefined, at: Date) {
  let f: Intl.DateTimeFormat;
  try {
    f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', weekday: 'short' });
  } catch {
    return partsIn('UTC', at);
  }
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), h: Number(p.hour), min: Number(p.minute), s: Number(p.second), wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday!) };
}
const offsetMin = (tz: string | undefined, at: Date) => {
  const p = partsIn(tz, at);
  return Math.round((Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(at.getTime() / 1000) * 1000) / 60_000);
};

/**
 * When a preset ends in a time zone (the browser's when omitted) — the same rule the server applies in the recipient's zone:
 * in 3 hours; tomorrow 9:00; next Monday 9:00 (a week on when today is Monday).
 */
export function laterPresetTime(preset: LaterPreset, timeZone?: string, now = new Date()): Date {
  if (preset === 'in3h') return new Date(now.getTime() + 3 * 3_600_000);
  const p = partsIn(timeZone, now);
  const ahead = preset === 'tomorrow9' ? 1 : (8 - p.wd) % 7 || 7;
  const day = new Date(Date.UTC(p.y, p.m - 1, p.d + ahead));
  const guess = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 9);
  const first = guess - offsetMin(timeZone, new Date(guess)) * 60_000;
  return new Date(guess - offsetMin(timeZone, new Date(first)) * 60_000);
}

/** "now", "5m", "3h", "Yesterday", "Mon", "12 Sep" — how long ago an item asked. */
export function ageLabel(iso: string, now = Date.now()): string {
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  if (s < 2 * 86_400) return 'Yesterday';
  const d = new Date(iso);
  if (s < 6 * 86_400) return d.toLocaleDateString('en-US', { weekday: 'short' });
  return d.toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
}

const localDay = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();

/** "Today 15:00", "Tomorrow 9:00", "Mon 9:00", "12 Oct 9:00" — when a later item comes back. */
export function untilLabel(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit' });
  const day = localDay;
  const diff = Math.round((day(d) - day(now)) / 86_400_000);
  if (diff === 0) return `Today ${time}`;
  if (diff === 1) return `Tomorrow ${time}`;
  if (diff > 1 && diff < 7) return `${d.toLocaleDateString('en-US', { weekday: 'short' })} ${time}`;
  return `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${time}`;
}

/* ------------------------------------------------------------------ predictions */

function moved(e: ClientEntity, ctx: PredictContext, state: InboxState, laterUntil: string | null = null): ClientEntity {
  const d = e.data as unknown as InboxItemData;
  const { resolvedBy: _producer, ...own } = d; // the recipient's own state replaces a producer's (ADR 0020)
  const data: InboxItemData = { ...own, state, laterUntil: state === 'later' ? laterUntil : null, stateAt: ctx.now };
  return { ...e, state: state === 'open' || state === 'later' ? 'open' : 'closed', data: data as unknown as Record<string, unknown> };
}

const move =
  (state: InboxState): Predictor =>
  (i: { id: string }, ctx) => {
    const e = ctx.get(i.id);
    return e ? [{ op: 'upsert', entity: moved(e, ctx, state) }] : [];
  };

export const INBOX_PREDICTORS: Record<string, Predictor> = {
  'core.inbox.done': move('done'),
  'core.inbox.not_for_me': move('not_for_me'),
  'core.inbox.later': (i: { id: string; until?: string; preset?: LaterPreset }, ctx): Patch[] => {
    const e = ctx.get(i.id);
    if (!e) return [];
    const until = i.until ?? laterPresetTime(i.preset ?? 'tomorrow9', undefined, new Date(ctx.now)).toISOString();
    return [{ op: 'upsert', entity: moved(e, ctx, 'later', until) }];
  },
  'core.inbox.restore': (i: { id: string; state?: InboxState; laterUntil?: string | null }, ctx): Patch[] => {
    const e = ctx.get(i.id);
    if (!e) return [];
    let state = i.state ?? 'open';
    if (state === 'later' && (!i.laterUntil || Date.parse(i.laterUntil) <= Date.parse(ctx.now))) state = 'open';
    return [{ op: 'upsert', entity: moved(e, ctx, state, i.laterUntil ?? null) }];
  },
};

/* ------------------------------------------------------------------ layout */

export interface InboxSectionView {
  id: string;
  title: string;
  items: InboxEntity[];
}
export interface InboxGroupView {
  group: string;
  title: string;
  sections: InboxSectionView[];
}
export interface InboxLayout {
  /** Open items: groups by module (the core's first, then the modules in their order), sections inside. */
  groups: InboxGroupView[];
  /** Put off, soonest back first. */
  later: InboxEntity[];
  /** Done and not for me, latest first (restorable until archived). */
  handled: InboxEntity[];
  /** Open items — the badge. */
  open: number;
  /** The open items in screen order (J / K walk this). */
  order: InboxEntity[];
}

const newestFirst = (a: InboxEntity, b: InboxEntity) => b.data.updatedAt.localeCompare(a.data.updatedAt) || b.id.localeCompare(a.id);

/**
 * The screen's layout. `sections` — the modules' `inboxSections` (the enabled ones), `titles` — the modules' titles. An
 * item goes to the section it names, else to the first section gathering its kind, else to its group's "Other"; a group
 * of a module the client does not know is titled by its name.
 */
export function inboxLayout(items: readonly InboxEntity[], sections: ReadonlyArray<{ module: string; section: InboxSection }> = [], titles: Record<string, string> = {}): InboxLayout {
  const declared = new Map<string, InboxSection[]>([[CORE_GROUP.group, [...CORE_INBOX_SECTIONS]]]);
  for (const { module, section } of sections) {
    if (module === CORE_GROUP.group) continue;
    const list = declared.get(module) ?? [];
    if (!list.some((s) => s.id === section.id)) list.push(section);
    declared.set(module, list);
  }
  const open = items.filter((i) => i.data.state === 'open').toSorted(newestFirst);
  const groups = new Map<string, InboxGroupView>();
  const groupOf = (g: string) => {
    let v = groups.get(g);
    if (!v) {
      v = { group: g, title: g === CORE_GROUP.group ? CORE_GROUP.title : (titles[g] ?? g), sections: (declared.get(g) ?? []).map((s) => ({ id: s.id, title: s.title, items: [] })) };
      groups.set(g, v);
    }
    return v;
  };
  for (const i of open) {
    const g = groupOf(i.data.group);
    const secs = declared.get(i.data.group) ?? [];
    const sec = secs.find((s) => s.id === i.data.section) ?? secs.find((s) => s.kinds.includes(i.data.kind));
    let target = g.sections.find((s) => s.id === (sec?.id ?? 'other'));
    if (!target) {
      target = { id: 'other', title: 'Other', items: [] };
      g.sections.push(target);
    }
    target.items.push(i);
  }
  const rank = [CORE_GROUP.group, ...declared.keys()];
  const at = (g: string) => (rank.includes(g) ? rank.indexOf(g) : rank.length);
  const list = [...groups.values()]
    .map((g) => ({ ...g, sections: g.sections.filter((s) => s.items.length) }))
    .filter((g) => g.sections.length)
    .toSorted((a, b) => at(a.group) - at(b.group) || a.group.localeCompare(b.group));
  return {
    groups: list,
    later: items.filter((i) => i.data.state === 'later').toSorted((a, b) => (a.data.laterUntil ?? '').localeCompare(b.data.laterUntil ?? '') || a.id.localeCompare(b.id)),
    handled: items.filter((i) => i.data.state === 'done' || i.data.state === 'not_for_me').toSorted((a, b) => b.data.stateAt.localeCompare(a.data.stateAt) || b.id.localeCompare(a.id)),
    open: open.length,
    order: list.flatMap((g) => g.sections.flatMap((s) => s.items)),
  };
}
