/**
 * Reminders that went off (D15, D28): the job `remind` sets `firedAt` on my `tasks.reminder` and puts an item into my inbox
 * (section Tasks — the server's, once per reminder, T1); the sync stream brings both. Here, on top of the inbox item:
 * a toast "Reminder: <task>" (Open → the task's page) and a browser notification when the person allowed them (asked only
 * from their own "Remind me", never on start). It is the module's `background` (module-contract, ADR 0017): the shell keeps
 * it mounted while the space is open, so a reminder is announced whichever module is on screen. Each reminder is announced
 * once per device (kept in localStorage); one fired while the app was closed is announced on the next start if it is less
 * than a day old.
 */
import { useEffect, useRef } from 'react';
import { useEntities, useMe, useModulePath, useStore, useToasts } from '@koles/client';
import { REMINDER, type ReminderData, type TaskData } from '../shared.ts';

const DAY = 86_400_000;
const seenKey = (account: string) => `koles.tasks.reminders:${account}`;

function loadSeen(account: string): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(seenKey(account)) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
}
function saveSeen(account: string, seen: Set<string>) {
  try {
    localStorage.setItem(seenKey(account), JSON.stringify([...seen].slice(-500)));
  } catch {
    /* storage unavailable */
  }
}

function notify(title: string | undefined, key: string, reminderId: string) {
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    const n = new Notification(`Reminder: ${title ?? 'a task'}`, { body: key, tag: `koles-reminder-${reminderId}` });
    n.addEventListener('click', () => window.focus());
  } catch {
    /* not supported here */
  }
}

/** The tasks module's `background`: announces my reminders as they go off. Renders nothing itself. */
export function ReminderListener() {
  const me = useMe();
  const account = me.account.id;
  const store = useStore();
  const toasts = useToasts();
  const path = useModulePath();
  const reminders = useEntities<ReminderData>(REMINDER);
  const seen = useRef<Set<string> | null>(null);

  useEffect(() => {
    seen.current ??= loadSeen(account);
    const fresh = reminders.filter((e) => e.data.personId === account && e.data.firedAt && !seen.current!.has(e.id) && Date.now() - new Date(e.data.firedAt).getTime() < DAY);
    if (!fresh.length) return;
    for (const e of fresh) {
      seen.current.add(e.id);
      const task = store.visible().get(e.data.taskId)?.data as TaskData | undefined;
      notify(task?.title, task?.key ?? '', e.id);
      toasts?.show({
        id: `reminder:${e.id}`,
        icon: 'bell',
        text: `Reminder: ${task?.title ?? 'a task'}`,
        testId: 'reminder-toast',
        action: task ? { label: 'Open', run: () => path.navigate(`t/${task.key || e.data.taskId}`) } : undefined,
      });
    }
    saveSeen(account, seen.current);
  }, [reminders, account, store, toasts, path]);

  return null;
}
