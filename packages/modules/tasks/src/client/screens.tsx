/**
 * The personal screens (prototype tasks/Screens.tsx, plan §3): Today, Upcoming, My tasks, Trash, Templates. "Today"
 * is the person's calendar day in their time zone (`me.timeZone`, else the browser's).
 */
import { useEffect, useState, type ReactNode } from 'react';
import { useDroppable } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { useStore } from '@koles/client';
import { groupTasks, isMine, isOpen, sortTasks } from '../domain/query.ts';
import { dayName, shortDay, todaySections, upcomingDays } from '../domain/screens.ts';
import { TRASH_DAYS } from '../shared.ts';
import { GroupHeader, TaskRow, TaskSections, useList, type RowDrag } from './list.tsx';
import type { Task } from './model.ts';
import { PlanDayCard } from './plan-day.tsx';
import { QuickAdd } from './quick-add.tsx';
import { cx, Icon, ProjectDot } from './ui.tsx';

function Scroll({ children, testId }: { children: ReactNode; testId: string }) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto pb-24" data-testid={testId}>
      {children}
    </div>
  );
}

/** A flat block of rows (no reorder: these screens are ordered by date / priority, not by hand). */
function Rows({ tasks, listId, day }: { tasks: Task[]; listId: string; day?: string }) {
  const drag: RowDrag = { kind: 'row', listId, items: tasks.map((t) => ({ id: t.id, rank: t.rank })), reorder: false, day };
  return (
    <SortableContext id={listId} items={tasks.map((t) => t.id)} strategy={verticalListSortingStrategy}>
      {tasks.map((t) => (
        <TaskRow key={t.id} task={t} crumb showProject drag={drag} />
      ))}
    </SortableContext>
  );
}

export function ScreenHeader({ icon, title, right, sub }: { icon: ReactNode; title: string; right?: ReactNode; sub?: ReactNode }) {
  return (
    <div className="flex h-12 shrink-0 items-center gap-2 border-b border-zinc-200 px-4">
      <span className="text-zinc-400">{icon}</span>
      <h1 className="truncate text-[14px] font-semibold" data-testid="tasks-title">
        {title}
      </h1>
      {sub && <span className="text-[12.5px] whitespace-nowrap text-zinc-400">{sub}</span>}
      <span className="flex-1" />
      {right}
    </div>
  );
}

/* ------------------------------------------------------------------ Today */

export function TodayScreen() {
  const { data, openTask } = useList();
  const s = todaySections(data.tasks, data.today, data.me, data.dayOf);
  const [showDone, setShowDone] = useState(false);
  const date = new Date(`${data.today}T12:00:00`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  return (
    <>
      <ScreenHeader icon={<Icon.sun />} title="Today" sub={`· ${date}`} right={<PlanDayCard onOpen={openTask} />} />
      <QuickAdd defaults={{ assigneeId: data.me, startOn: data.today, projectId: null }} placeholder="New task for today — “Call the bank at 3pm p2” · paste a list" />
      <Scroll testId="today">
        {s.overdue.length > 0 && (
          <section data-section="overdue" data-testid="today-overdue">
            <GroupHeader label="Overdue deadlines" count={s.overdue.length} tone="danger" testId="overdue-header" />
            <Rows tasks={s.overdue} listId="today:overdue" />
          </section>
        )}
        <section data-section="today" data-testid="today-list">
          <GroupHeader label="Today" count={s.today.length} right={<span className="font-normal text-zinc-400">late plans roll in here — no red</span>} />
          <Rows tasks={s.today} listId="today:today" />
          {!s.today.length && !s.overdue.length && (
            <div className="mx-auto max-w-[420px] px-6 py-10 text-center">
              <Icon.sun size={22} className="mx-auto text-copper-500" />
              <div className="mt-2 text-[14px] font-medium">Nothing planned for today</div>
              <p className="mt-1 text-[12.5px] text-zinc-500">Add one line above, or plan something from Upcoming. Tasks you plan for a day show up here on that day.</p>
            </div>
          )}
        </section>
        {s.doneToday.length > 0 && (
          <section>
            <button type="button" onClick={() => setShowDone(!showDone)} className="w-full px-4 py-2 text-left text-[12.5px] text-zinc-500 hover:bg-zinc-50 hover:text-zinc-900" data-testid="done-today">
              {showDone ? 'Hide' : 'Show'} completed today ({s.doneToday.length})
            </button>
            {showDone && <Rows tasks={s.doneToday} listId="today:done" />}
          </section>
        )}
      </Scroll>
    </>
  );
}

/* ------------------------------------------------------------------ Upcoming */

function DaySection({ day, tasks, children }: { day: string; tasks: Task[]; children?: ReactNode }) {
  const { data, dragging } = useList();
  const { setNodeRef, isOver } = useDroppable({ id: `day:${day}`, data: { kind: 'day', day } });
  const [adding, setAdding] = useState(false);
  const name = dayName(day, data.today);
  return (
    <section ref={setNodeRef} data-day={day} data-testid="upcoming-day" className={cx(isOver && dragging && 'bg-copper-50/70')}>
      <div className="sticky top-0 z-[1] flex h-8 items-center gap-2 border-b border-zinc-100 bg-zinc-50/95 px-4 text-[12px] backdrop-blur">
        <span className="font-semibold text-zinc-800">{name}</span>
        <span className="text-zinc-500">{shortDay(day, data.today)}</span>
        <span className="text-zinc-400 tabular-nums">{tasks.length || ''}</span>
        <span className="flex-1" />
        {dragging && <span className="text-[11px] text-copper-500">drop to plan it for this day</span>}
        <button type="button" onClick={() => setAdding(true)} className="rounded p-0.5 text-zinc-400 hover:bg-zinc-200/60 hover:text-zinc-900" aria-label={`Add a task on ${name}`} data-testid="day-add">
          <Icon.plus size={13} />
        </button>
      </div>
      {adding && (
        <div onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setAdding(false)} className="border-b border-zinc-100 bg-copper-50/40 px-4 py-1">
          <QuickAdd variant="inline" defaults={{ startOn: day, assigneeId: data.me, projectId: null }} autoFocus testId="day-add-input" placeholder={`New task on ${name} — Enter to add, Esc to close`} templates={false} />
        </div>
      )}
      {children}
    </section>
  );
}

export function UpcomingScreen() {
  const { data } = useList();
  const u = upcomingDays(data.tasks, data.today, data.me);
  return (
    <>
      <ScreenHeader icon={<Icon.upcoming />} title="Upcoming" sub="· next 14 days — drag a task onto a day to plan it" />
      <Scroll testId="upcoming">
        {u.days.map((d) => (
          <DaySection key={d.day} day={d.day} tasks={d.tasks}>
            <Rows tasks={d.tasks} listId={`day:${d.day}`} day={d.day} />
          </DaySection>
        ))}
        {u.later.length > 0 && (
          <section data-testid="upcoming-later">
            <GroupHeader label="Later" count={u.later.length} />
            <Rows tasks={u.later} listId="later" />
          </section>
        )}
      </Scroll>
    </>
  );
}

/* ------------------------------------------------------------------ My tasks */

export function MineScreen() {
  const { data } = useList();
  const [showDone, setShowDone] = useState(false);
  const mine = data.tasks.filter((t) => isMine(t, data.me));
  const open = mine.filter(isOpen);
  const list = showDone ? mine : open;
  const groups = groupTasks(sortTasks(list, 'manual'), 'project', data.qctx);
  const closed = mine.length - open.length;
  return (
    <>
      <ScreenHeader icon={<Icon.user />} title="My tasks" sub={`· ${open.length} open`} />
      <QuickAdd defaults={{ assigneeId: data.me, projectId: null }} placeholder="New task, private to you until it goes to a project — “Renew the passport by oct 30”" />
      <Scroll testId="mine">
        <TaskSections
          groups={groups}
          listId="mine"
          reorder
          showProject={false}
          empty={
            <div className="mx-auto max-w-[420px] p-10 text-center">
              <div className="text-[14px] font-medium">Nothing on your plate</div>
              <p className="mt-1 text-[12.5px] text-zinc-500">Tasks assigned to you, and your own tasks without a project, gather here.</p>
            </div>
          }
        />
        {closed > 0 && (
          <button type="button" onClick={() => setShowDone(!showDone)} data-testid="toggle-completed" className="w-full px-4 py-2 text-left text-[12.5px] text-zinc-500 hover:bg-zinc-50 hover:text-zinc-900">
            {showDone ? 'Hide completed' : `Show completed (${closed})`}
          </button>
        )}
      </Scroll>
    </>
  );
}

/* ------------------------------------------------------------------ Trash (T5) */

interface TrashItem {
  id: string;
  key: string;
  title: string;
  projectId: string | null;
  parentId: string | null;
  deletedAt: string;
  subtasks: number;
  daysLeft: number;
}

const ago = (iso: string) => {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
};

export function TrashScreen() {
  const { data, actions } = useList();
  const store = useStore();
  const [list, setList] = useState<TrashItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Trash is a query (it is not in the synced graph): read again whenever the tasks change
  const version = data.tasks;
  useEffect(() => {
    const ac = new AbortController();
    const t = setTimeout(() => {
      store
        .http<{ result: TrashItem[] }>('POST', '/v1/queries/tasks.task.trash', { input: {} }, { signal: ac.signal })
        .then((r) => {
          setList(r.result);
          setError(null);
        })
        .catch((e: unknown) => !ac.signal.aborted && setError((e as Error).message));
    }, 150);
    return () => {
      clearTimeout(t);
      ac.abort();
    };
  }, [store, version]);
  return (
    <>
      <ScreenHeader icon={<Icon.trash />} title="Trash" />
      <Scroll testId="trash">
        <div className="px-4 py-2 text-[12.5px] text-zinc-500">Deleted tasks stay here for {TRASH_DAYS} days, then they are gone. Subtasks deleted with their parent come back with it.</div>
        {error && <div className="px-4 py-2 text-[12.5px] text-red-600">Could not read Trash: {error}</div>}
        {list && !list.length && <div className="p-10 text-center text-[13px] text-zinc-400">Trash is empty.</div>}
        {list?.map((t) => {
          const p = t.projectId ? data.projectById.get(t.projectId) : undefined;
          return (
            <div key={t.id} className="group flex h-9 items-center gap-2 border-b border-zinc-100 px-4 text-[13px]" data-testid="trash-row" data-title={t.title}>
              <span className="w-[58px] shrink-0 truncate font-mono text-[11px] text-zinc-400">{t.key}</span>
              <span className="min-w-0 flex-1 truncate text-zinc-600">{t.title}</span>
              {t.subtasks > 0 && (
                <span className="shrink-0 text-[11.5px] text-zinc-400" data-testid="trash-subtasks">
                  + {t.subtasks} subtask{t.subtasks === 1 ? '' : 's'}
                </span>
              )}
              <span className="hidden w-28 shrink-0 items-center gap-1.5 truncate text-[11.5px] text-zinc-400 md:inline-flex">
                <ProjectDot p={p} size={8} /> <span className="truncate">{p?.name ?? 'No project'}</span>
              </span>
              <span className="shrink-0 text-[11.5px] text-zinc-400 tabular-nums" data-testid="trash-left">
                deleted {ago(t.deletedAt)} · {t.daysLeft}d left
              </span>
              <button type="button" onClick={() => actions.restore(t.id, t.key || t.title)} data-testid="trash-restore" className="inline-flex shrink-0 items-center gap-1 rounded-md border border-zinc-200 px-1.5 py-0.5 text-[12px] hover:bg-zinc-100">
                Restore
              </button>
              {actions.canPurge() ? (
                <button
                  type="button"
                  onClick={() => {
                    if (confirm(`Delete “${t.title}”${t.subtasks ? ` and its ${t.subtasks} subtasks` : ''} for good? This cannot be undone.`)) actions.purge(t.id);
                  }}
                  data-testid="trash-purge"
                  className="shrink-0 rounded-md px-1.5 py-0.5 text-[12px] text-zinc-400 opacity-0 group-hover:opacity-100 hover:bg-red-50 hover:text-red-600"
                >
                  Delete forever
                </button>
              ) : null}
            </div>
          );
        })}
      </Scroll>
    </>
  );
}

/* ------------------------------------------------------------------ Templates (K4) */

export function TemplatesScreen({ onUsed }: { onUsed: (projectKey: string | null) => void }) {
  const { data, actions } = useList();
  return (
    <>
      <ScreenHeader icon={<Icon.stack />} title="Templates" />
      <Scroll testId="templates">
        <p className="px-4 pt-3 pb-2 text-[12.5px] text-zinc-500">A template is a one-shot copy: using it creates a normal task with its subtasks. Save a task as a template from its full view.</p>
        {!data.templates.length && <div className="p-8 text-center text-[13px] text-zinc-400">No templates yet.</div>}
        <div className="grid gap-3 px-4 py-2 lg:grid-cols-2">
          {data.templates.map((tp) => {
            const p = tp.projectId ? data.projectById.get(tp.projectId) : undefined;
            return (
              <div key={tp.id} className="rounded-lg border border-zinc-200 p-3" data-testid="template" data-name={tp.name}>
                <div className="flex items-center gap-2">
                  <Icon.stack size={14} className="text-zinc-400" />
                  <span className="font-medium">{tp.name}</span>
                  <span className="flex-1" />
                  {p && (
                    <span className="inline-flex items-center gap-1 text-[11.5px] text-zinc-400">
                      <ProjectDot p={p} size={8} /> {p.name}
                    </span>
                  )}
                </div>
                <div className="mt-1 text-[12.5px] text-zinc-500">“{tp.title}”</div>
                {tp.subtasks.length > 0 && (
                  <ul className="mt-1.5 list-inside list-disc text-[12px] text-zinc-500">
                    {tp.subtasks.map((x, i) => (
                      <li key={i}>{x.title}</li>
                    ))}
                  </ul>
                )}
                <div className="mt-2 flex gap-2">
                  <button
                    type="button"
                    data-testid="template-use"
                    onClick={() => {
                      actions.applyTemplate(tp.id);
                      onUsed(p?.key ?? null);
                    }}
                    className="rounded-md bg-primary px-2.5 py-1 text-[12.5px] font-medium text-on-primary hover:bg-primary-hover"
                  >
                    Use template
                  </button>
                  {tp.ownerId === data.me && (
                    <button type="button" data-testid="template-delete" onClick={() => actions.deleteTemplate(tp.id)} className="rounded-md px-2 py-1 text-[12.5px] text-zinc-500 hover:bg-zinc-100 hover:text-red-600">
                      Delete
                    </button>
                  )}
                </div>
                <div className="mt-1.5 text-[11px] text-zinc-400">by {data.personName(tp.ownerId)}</div>
              </div>
            );
          })}
        </div>
      </Scroll>
    </>
  );
}
