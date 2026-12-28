/**
 * The inbox's logic without a browser (K4, ADR 0018 §3 and §7): the layout — groups by module, the core's sections, the
 * modules' `inboxSections`, an unknown section → "Other", Later, handled, the order J / K walk — the optimistic predictions
 * of done / later / not for me / restore, and the "later" presets. The screen itself — `tests/e2e/inbox.spec.ts`.
 */
import { describe, expect, it } from 'vitest';
import { collectSlots } from '../src/slots.ts';
import { INBOX_PREDICTORS, INBOX_TYPE, inboxLayout, laterPresetTime, type InboxEntity, type InboxItemData } from '../src/inbox-model.ts';
import type { PredictContext } from '../src/store.ts';

const MARIA = '0199a000-0000-7000-8000-0000000a4a1a';
let n = 0;
function item(d: Partial<InboxItemData> & { at?: string } = {}): InboxEntity {
  n++;
  const at = d.at ?? `2026-09-28T10:${String(n).padStart(2, '0')}:00.000Z`;
  const data: InboxItemData = {
    recipientId: MARIA,
    kind: 'core.mention',
    group: 'core',
    section: 'mentions',
    subjectId: `s${n}`,
    subjectType: 'core.message',
    openId: `o${n}`,
    context: 'Design review',
    actorId: null,
    title: 'mentioned you',
    preview: null,
    state: 'open',
    laterUntil: null,
    count: 1,
    createdAt: at,
    updatedAt: at,
    stateAt: at,
    ...d,
  };
  return { id: `i${String(n).padStart(3, '0')}`, type: INBOX_TYPE, module: 'core', title: data.title, state: 'open', version: 1, data: data as unknown as Record<string, unknown> } as InboxEntity;
}

describe('inboxLayout', () => {
  it('groups by module (core first, then the modules in their order), sections from the slots, newest first', () => {
    const mention = item();
    const reminder = item({ kind: 'tasks.reminder', group: 'tasks', section: 'reminders' });
    const dm = item({ kind: 'messenger.dm', group: 'messenger', section: 'dms' });
    const byKind = item({ kind: 'messenger.thread', group: 'messenger', section: 'unknown' });
    const stray = item({ kind: 'crm.deal', group: 'crm', section: 'approvals' });
    const newer = item();
    const slots = collectSlots([
      { name: 'messenger', slots: { inboxSections: [{ id: 'dms', title: 'Direct messages', kinds: ['messenger.dm'] }, { id: 'threads', title: 'Threads', kinds: ['messenger.thread'] }] } },
      { name: 'tasks', slots: { inboxSections: [{ id: 'reminders', title: 'Reminders', kinds: ['tasks.reminder'] }] } },
    ]);
    const l = inboxLayout([mention, reminder, dm, byKind, stray, newer], slots.inboxSections, { messenger: 'Messages', tasks: 'Tasks' });
    expect(l.groups.map((g) => [g.group, g.title, g.sections.map((s) => [s.id, s.items.map((i) => i.id)])])).toEqual([
      ['core', 'General', [['mentions', [newer.id, mention.id]]]],
      ['messenger', 'Messages', [['dms', [dm.id]], ['threads', [byKind.id]]]],
      ['tasks', 'Tasks', [['reminders', [reminder.id]]]],
      ['crm', 'crm', [['other', [stray.id]]]],
    ]);
    expect(l.open).toBe(6);
    expect(l.order.map((i) => i.id)).toEqual([newer.id, mention.id, dm.id, byKind.id, reminder.id, stray.id]);
  });

  it('later — soonest back first; handled — latest first; neither counts in the badge', () => {
    const open = item();
    const l1 = item({ state: 'later', laterUntil: '2026-10-02T07:00:00.000Z' });
    const l2 = item({ state: 'later', laterUntil: '2026-09-29T07:00:00.000Z' });
    const d1 = item({ state: 'done', stateAt: '2026-09-28T11:00:00.000Z' });
    const d2 = item({ state: 'not_for_me', stateAt: '2026-09-28T12:00:00.000Z' });
    const l = inboxLayout([open, l1, l2, d1, d2]);
    expect(l.open).toBe(1);
    expect(l.later.map((i) => i.id)).toEqual([l2.id, l1.id]);
    expect(l.handled.map((i) => i.id)).toEqual([d2.id, d1.id]);
    expect(inboxLayout([]).groups).toEqual([]);
  });
});

describe('predictions of the recipient’s commands', () => {
  const now = '2026-09-28T10:00:00.000Z';
  const it1 = item();
  const ctx: PredictContext = { get: (id) => (id === it1.id ? it1 : undefined), actorId: MARIA, now };
  const after = (command: string, input: Record<string, unknown>) => {
    const [p] = INBOX_PREDICTORS[command]!({ id: it1.id, ...input }, ctx);
    return p?.op === 'upsert' ? (p.entity as InboxEntity) : null;
  };

  it('done / not for me close it; later puts it off (given time or a preset); restore brings it back', () => {
    expect(after('core.inbox.done', {})).toMatchObject({ state: 'closed', data: { state: 'done', stateAt: now } });
    expect(after('core.inbox.not_for_me', {})?.data.state).toBe('not_for_me');
    expect(after('core.inbox.later', { until: '2026-09-29T07:00:00.000Z' })).toMatchObject({ state: 'open', data: { state: 'later', laterUntil: '2026-09-29T07:00:00.000Z' } });
    expect(after('core.inbox.later', { preset: 'in3h' })?.data.laterUntil).toBe('2026-09-28T13:00:00.000Z');
    expect(after('core.inbox.restore', {})?.data).toMatchObject({ state: 'open', laterUntil: null });
    expect(after('core.inbox.restore', { state: 'later', laterUntil: '2026-09-28T09:00:00.000Z' })?.data.state).toBe('open'); // its time passed
    expect(after('core.inbox.restore', { state: 'done' })?.data.state).toBe('done'); // the undo of a restore
    expect(INBOX_PREDICTORS['core.inbox.done']!({ id: 'missing' }, ctx)).toEqual([]);
  });
});

const fmt = (d: Date, tz: string) => new Intl.DateTimeFormat('sv-SE', { timeZone: tz, dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' }).format(d);

describe('later presets', () => {
  it('tomorrow 9:00 and next Monday 9:00 on the given clock; in 3 hours', () => {
    const wed = new Date('2026-10-14T21:30:00Z');
    expect(fmt(laterPresetTime('tomorrow9', 'Europe/Berlin', wed), 'Europe/Berlin')).toBe('2026-10-15 09:00');
    expect(fmt(laterPresetTime('monday9', 'Asia/Tokyo', wed), 'Asia/Tokyo')).toBe('2026-10-19 09:00'); // Thu 06:30 in Tokyo
    expect(fmt(laterPresetTime('monday9', 'Europe/Berlin', new Date('2026-10-19T06:00:00Z')), 'Europe/Berlin')).toBe('2026-10-26 09:00');
    expect(laterPresetTime('in3h', 'UTC', wed).toISOString()).toBe('2026-10-15T00:30:00.000Z');
  });
});
