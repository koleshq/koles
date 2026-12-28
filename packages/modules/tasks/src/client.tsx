/**
 * tasks — browser side (loaded lazily, only when the module is enabled): the module's screen with its routes, the
 * optimistic predictors of its commands, its palette items, `openEntity` → the task's own address `t/KEY`, and the
 * `background` listener of reminders (announced whichever module is on screen), and the `linkify` slot (ADR 0018 §7): a task's
 * key in a message (`WEB-12`, or an old key after a move) becomes a link to the task. W2: the module's sidebar
 * (`useSidebar` — the shell draws it next to the screen) and the `personSections` slot (a person's open tasks). M2: the
 * `cards` slot (a task's live card in a message) and `messageActions` “Create task from message” (its form is drawn by the
 * background, with the reminders). T1: the `inboxSections` slot — the section Tasks of its group in the inbox (reminders,
 * “Unblocked”, the deadline digest; D28). MB1 (ADR 0018 §7, D47): the `mobile` slot — the Tasks tab of the phone with Today's
 * count on the tab. MB2: Today / Upcoming / My tasks /
 * Projects, a project as a list by status, swipes (left — done, right —
 * move) with Undo, ＋ quick add (`./client/mobile/*`); a task opens on the phone's stack (`t/KEY`, the module's page).
 * The client itself lives in `./client/*` (app — routes, keys, selection; list; screens; pickers; actions).
 */
import { defineClientModule, type LinkifyRule } from '@koles/client';
import { TasksApp } from './client/app.tsx';
import { openEntity, palette } from './client/palette.ts';
import { predictors } from './client/predictors.ts';
import { PersonTasks, useTasksSidebar } from './client/nav.tsx';
import { TaskCard } from './client/message-card.tsx';
import { TasksBackground, createTaskAction } from './client/from-message.tsx';
import { CYCLE, INBOX_KINDS, INBOX_SECTION, TASK, type TaskData } from './shared.ts';
import { MobileTasksTab, mobileScreen, useTodayCount } from './client/mobile/tasks.tsx';

const taskKeys: LinkifyRule = {
  pattern: /\b[A-Z][A-Z0-9]{0,9}-\d{1,7}\b/g,
  resolve: (key, ctx) => ctx.entities(TASK).find((e) => (e.data as unknown as TaskData).key === key || (e.data as unknown as TaskData).aliases?.includes(key))?.id ?? null,
};

const TASKS_ICON = (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="3" width="18" height="18" rx="3" />
    <path d="m8 12 3 3 5-6" />
  </svg>
);

export default defineClientModule({
  name: 'tasks',
  title: 'Tasks',
  icon: '☑',
  View: TasksApp,
  predictors,
  palette,
  openEntity,
  background: TasksBackground,
  // W2: its sidebar (Today, Upcoming, My tasks, Projects, Views, Trash, Templates) and its section of a person's profile
  useSidebar: useTasksSidebar,
  // M2: the live card of a task in a message, “Create task from message”
  // T1: its section of the inbox — reminders that went off, “Unblocked — X is done”, the deadlines of tomorrow
  slots: {
    linkify: [taskKeys],
    personSections: [PersonTasks],
    cards: { [TASK]: TaskCard },
    messageActions: createTaskAction,
    inboxSections: [{ id: INBOX_SECTION, title: 'Tasks', kinds: Object.values(INBOX_KINDS) }],
    // T1/D31: a task's and a cycle's discussion open in their own tabs (`openEntity(discussionId)`, `palette.ts#discussionAddress`)
    discussionViews: [TASK, CYCLE],
    // MB1/MB2: the phone's Tasks tab (after Chats in a team space, second in a personal one — D37, D47); a project on the
    // stack is a list by status (the board, calendar and Gantt stay on the desktop); a task is the module's screen at `t/KEY`
    mobile: {
      tab: { title: 'Tasks', icon: TASKS_ICON, View: MobileTasksTab, order: 20, useBadge: useTodayCount },
      screens: mobileScreen,
    },
  },
});
