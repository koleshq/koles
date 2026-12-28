/**
 * What the module tells a person through the inbox (T1; ADR 0018 §3, D19, D28; prototype store.ts:1113-1128 “Unblocked”,
 * 1470-1514 reminders and the deadline digest) — the pure rules, shared by the commands and the tests:
 *
 *   unblocked   the last open blocker of a task closes → its assignee (else its creator) hears “Unblocked — X is done”;
 *               a blocker that reopens takes the note back (the command withdraws it, ADR 0020 §1).
 *   digest      once a day in a person's own time zone: one item with their open deadlines of tomorrow, if any.
 *   reminder    a reminder of mine went off (the job `remind`).
 */
import { dayIn, plusDays } from './dates.ts';

/** Who hears about a task: its assignee, else whoever created it. */
export const ownerOf = (t: { assigneeId: string | null; createdBy: string }) => t.assigneeId ?? t.createdBy;

export const unblockedKey = (blockedId: string) => `unblocked:${blockedId}`;
export const unblockedTitle = (blockerKey: string, statusName: string) => `Unblocked — ${blockerKey} is ${statusName.toLowerCase()}`;
export const reminderKey = (reminderId: string) => `reminder:${reminderId}`;
export const REMINDER_TITLE = 'Reminder you set';
export const digestKey = (day: string) => `digest:${day}`;

/** A person's local “today” and “tomorrow” at `now`. */
export function localDays(timeZone: string, now: Date): { today: string; tomorrow: string } {
  const today = dayIn(timeZone, now);
  return { today, tomorrow: plusDays(today, 1) };
}

export interface DigestTask {
  id: string;
  key: string;
  title: string;
  assigneeId: string | null;
  createdBy: string;
  dueOn: string;
}

export interface Digest {
  personId: string;
  /** the person's local day it is for (the dedup key; the day recorded as done) */
  day: string;
  /** the item's subject: the first of the tasks (opening it opens that task) */
  subjectId: string;
  title: string;
  preview: string;
  taskIds: string[];
}

/** The title of a digest of `n` deadlines. */
export const digestTitle = (n: number) => (n === 1 ? 'Deadline tomorrow' : `${n} deadlines tomorrow`);

/**
 * The digests due at `now`: for each person whose last digest day (`last`) is not their local today, their open tasks due
 * on their local tomorrow (`open` — the candidates, already open and live), by key. `due` lists every person whose day
 * turned — their day is recorded even when they have no deadline, so the digest runs once a day whatever the ticks.
 */
export function digestsAt(now: Date, people: ReadonlyArray<{ id: string; timeZone: string }>, last: ReadonlyMap<string, string>, open: readonly DigestTask[]): { due: Array<{ personId: string; day: string }>; digests: Digest[] } {
  const due: Array<{ personId: string; day: string }> = [];
  const digests: Digest[] = [];
  for (const p of people) {
    const { today, tomorrow } = localDays(p.timeZone, now);
    if (last.get(p.id) === today) continue;
    due.push({ personId: p.id, day: today });
    const mine = open.filter((t) => ownerOf(t) === p.id && t.dueOn === tomorrow).toSorted((a, b) => a.key.localeCompare(b.key, 'en', { numeric: true }));
    if (!mine.length) continue;
    digests.push({
      personId: p.id,
      day: today,
      subjectId: mine[0]!.id,
      title: digestTitle(mine.length),
      preview: mine.map((t) => `${t.key} ${t.title}`).join(' · '),
      taskIds: mine.map((t) => t.id),
    });
  }
  return { due, digests };
}
