/**
 * Tasks on a phone (MB2, ADR 0018 §7 — the `mobile` slot; plan § MB2, § 1.3, D37, D47; grill P2; prototype
 * `mobile/MobileTasks.tsx` — behaviour, not code): capture, read, tick off, move — not the desktop in miniature.
 *
 *  - the Tasks tab: **Today** (missed deadlines, then today's) · **Upcoming** (the next 14 days by day, then Later — the
 *    phone's read-only calendar) · **My tasks** (by project) · **Projects**; the segment is kept for the browser tab;
 *  - a project: its list by status (`p/KEY`, any layout — the board, the calendar and the Gantt are the desktop's); a
 *    development project leads with its cycle in focus (tap → the cycle's page);
 *  - a row swipes left — done, right — move (`rows.tsx`), Undo in the toast; a tap opens the task on the stack (`t/KEY` —
 *    the module's own task page with its Overview / Discussion tabs, T1);
 *  - ＋ opens the quick add with the screen's defaults (`domain/defaults.ts`).
 */
import { useMemo, useState } from 'react';
import { useModulePath } from '@koles/client';
import { quickDefaults, type QuickDefaults } from '../../domain/defaults.ts';
import { cycleName, focusCycle, sumPoints } from '../../domain/cycles.ts';
import { isMobileSegment, MOBILE_SEGMENTS, projectListTasks, type MobileSegment } from '../../domain/mobile.ts';
import { groupTasks, isMine, isOpen, sortTasks } from '../../domain/query.ts';
import { dayName, shortDay, todaySections, upcomingDays } from '../../domain/screens.ts';
import { OPEN_COUNT_HINT, useTasksData, type Project } from '../model.ts';
import { cycleWhen } from '../cycle/parts.tsx';
import { cx, Icon, ProjectDot } from '../ui.tsx';
import { AddButton, MobileTaskRow, MobileTasksProvider, QuickAddSheet, Section, useMobile } from './rows.tsx';

/** The Tasks tab's badge: today's open tasks of mine, missed deadlines included (the Today segment's rows). */
export function useTodayCount(): number {
  const data = useTasksData();
  return useMemo(() => {
    const s = todaySections(data.tasks, data.today, data.me, data.dayOf);
    return s.overdue.length + s.today.length;
  }, [data.tasks, data.today, data.me, data.dayOf]);
}

const SEGMENT_KEY = 'koles:mobile-tasks-segment';
const savedSegment = (): MobileSegment => {
  try {
    const s = sessionStorage.getItem(SEGMENT_KEY) ?? undefined;
    return isMobileSegment(s) ? s : 'today';
  } catch {
    return 'today';
  }
};

/** The Tasks tab's root: the segments and the list of the one chosen. */
export function MobileTasksTab() {
  return (
    <MobileTasksProvider>
      <Segmented />
    </MobileTasksProvider>
  );
}

/**
 * A screen of the module on the phone's stack (`mobile.screens`): a segment by its address (`today`, `upcoming`, `mine`,
 * `projects`) or a project (`p/KEY/<any layout>`); the task and the cycle pages are the module's own (null here).
 */
export function mobileScreen(segments: readonly string[]) {
  const [a, b] = segments;
  if (isMobileSegment(a) && segments.length === 1) return MobileSegmentScreen;
  if (a === 'p' && b) return MobileProjectScreen;
  return null;
}

function MobileSegmentScreen() {
  const path = useModulePath();
  const seg = path.segments[0];
  return <MobileTasksProvider>{isMobileSegment(seg) && <SegmentBody seg={seg} lifted={false} />}</MobileTasksProvider>;
}

function MobileProjectScreen() {
  const path = useModulePath();
  return (
    <MobileTasksProvider>
      <ProjectScreen projectKey={(path.segments[1] ?? '').toUpperCase()} />
    </MobileTasksProvider>
  );
}

function Segmented() {
  const [seg, setSeg] = useState<MobileSegment>(savedSegment);
  const pick = (s: MobileSegment) => {
    setSeg(s);
    try {
      sessionStorage.setItem(SEGMENT_KEY, s);
    } catch {
      // not kept: the next visit starts at Today
    }
  };
  return (
    <div className="flex min-h-full flex-col" data-testid="mobile-tasks" data-segment={seg}>
      <div className="flex shrink-0 gap-1.5 overflow-x-auto px-4 pt-1 pb-2" role="tablist" aria-label="Tasks">
        {MOBILE_SEGMENTS.map(([k, label]) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={seg === k}
            onClick={() => pick(k)}
            data-testid="mobile-tasks-segment"
            data-segment={k}
            className={cx('h-8 shrink-0 rounded-md px-3 text-[13px] font-medium', seg === k ? 'bg-fg text-bg' : 'border border-line text-muted active:bg-hover')}
          >
            {label}
          </button>
        ))}
      </div>
      <SegmentBody seg={seg} lifted />
    </div>
  );
}

/** One segment's list, with ＋ (not on Projects). `lifted` — the tab bar is under it. */
function SegmentBody({ seg, lifted }: { seg: MobileSegment; lifted: boolean }) {
  const { data } = useMobile();
  const [adding, setAdding] = useState(false);
  const ctx = { today: data.today, me: data.me };
  const defaults: QuickDefaults = seg === 'today' ? quickDefaults({ kind: 'today' }, ctx) : seg === 'upcoming' ? quickDefaults({ kind: 'upcoming' }, ctx) : quickDefaults({ kind: 'mine' }, ctx);
  return (
    <div className="pb-28" data-testid={`mobile-tasks-${seg}`}>
      {seg === 'today' && <TodayList />}
      {seg === 'upcoming' && <UpcomingList />}
      {seg === 'mine' && <MineList />}
      {seg === 'projects' && <ProjectsList />}
      {seg !== 'projects' && <AddButton onClick={() => setAdding(true)} lifted={lifted} />}
      {adding && <QuickAddSheet defaults={defaults} focus={[]} onClose={() => setAdding(false)} />}
    </div>
  );
}

function Empty({ title, text }: { title: string; text: string }) {
  return (
    <div className="px-8 py-14 text-center" data-testid="mobile-tasks-empty">
      <div className="text-[16px] font-semibold">{title}</div>
      <p className="mt-1 text-[14px] text-muted">{text}</p>
    </div>
  );
}

function TodayList() {
  const { data } = useMobile();
  const s = useMemo(() => todaySections(data.tasks, data.today, data.me, data.dayOf), [data]);
  return (
    <div data-testid="mobile-today">
      {!s.overdue.length && !s.today.length ? (
        <Empty title="Nothing planned for today" text="Tap + to add one — “call mom tomorrow”." />
      ) : (
        <>
          {s.overdue.length > 0 && (
            <Section label="Missed deadlines" count={s.overdue.length} tone="danger" testId="mobile-today-overdue">
              {s.overdue.map((t) => (
                <MobileTaskRow key={t.id} task={t} />
              ))}
            </Section>
          )}
          <Section label="Today" count={s.today.length} testId="mobile-today-list">
            {s.today.map((t) => (
              <MobileTaskRow key={t.id} task={t} />
            ))}
          </Section>
        </>
      )}
    </div>
  );
}

/** Upcoming — the phone's read-only calendar: an agenda by day, then Later. */
function UpcomingList() {
  const { data } = useMobile();
  const u = useMemo(() => upcomingDays(data.tasks, data.today, data.me), [data]);
  const days = u.days.filter((d) => d.tasks.length);
  if (!days.length && !u.later.length) return <Empty title="Nothing planned" text="Tasks with a When or a Deadline in the next two weeks show here by day." />;
  return (
    <>
      {days.map((d) => (
        <Section key={d.day} label={`${dayName(d.day, data.today)} · ${shortDay(d.day, data.today)}`} count={d.tasks.length} testId="mobile-upcoming-day">
          {d.tasks.map((t) => (
            <MobileTaskRow key={t.id} task={t} />
          ))}
        </Section>
      ))}
      {u.later.length > 0 && (
        <Section label="Later" count={u.later.length} testId="mobile-upcoming-later">
          {u.later.map((t) => (
            <MobileTaskRow key={t.id} task={t} />
          ))}
        </Section>
      )}
    </>
  );
}

function MineList() {
  const { data } = useMobile();
  const groups = useMemo(() => {
    const open = data.tasks.filter((t) => isMine(t, data.me) && isOpen(t));
    return groupTasks(sortTasks(open, 'deadline'), 'project', data.qctx);
  }, [data]);
  if (!groups.length) return <Empty title="Nothing on your plate" text="Tasks assigned to you, and your own tasks without a project, gather here." />;
  return (
    <>
      {groups.map((g) => (
        <Section key={g.key} label={g.label} count={g.tasks.length} testId="mobile-mine-group">
          {g.tasks.map((t) => (
            <MobileTaskRow key={t.id} task={t} showProject={false} />
          ))}
        </Section>
      ))}
    </>
  );
}

function ProjectsList() {
  const { data } = useMobile();
  const path = useModulePath();
  if (!data.projects.length) return <Empty title="No projects" text="Projects are created on the desktop." />;
  return (
    <div className="mt-1">
      {data.projects.map((p) => (
        <button
          key={p.id}
          type="button"
          onClick={() => path.navigate(`p/${p.key}`)}
          className="flex h-14 w-full items-center gap-3 px-4 text-left active:bg-hover"
          data-testid="mobile-project"
          data-key={p.key}
        >
          <ProjectDot p={p} size={12} />
          <span className="flex min-w-0 flex-1 items-center gap-2 self-stretch border-b border-line">
            <span className="min-w-0 flex-1 truncate text-[15px] font-medium">{p.name}</span>
            <span className="text-[12px] text-faint tabular-nums" title={OPEN_COUNT_HINT}>
              {data.openCount(p.id)} open
            </span>
            <Icon.chevron size={14} className="text-faint" />
          </span>
        </button>
      ))}
    </div>
  );
}

/** A project on a phone: a list by status; a development project leads with its cycle in focus. */
function ProjectScreen({ projectKey }: { projectKey: string }) {
  const { data } = useMobile();
  const project = data.projectByKey.get(projectKey);
  const [adding, setAdding] = useState(false);
  const cycle = useMemo(() => {
    if (!project?.development) return undefined;
    return focusCycle(data.cyclesOfProject(project.id), data.today);
  }, [project, data]);
  const groups = useMemo(() => {
    if (!project) return [];
    const list = projectListTasks(data.tasks, project.id, data.today, data.dayOf, cycle?.id);
    return groupTasks(sortTasks(list, 'manual'), 'status', data.qctx);
  }, [project, cycle, data]);
  if (!project) return <Empty title={`No project ${projectKey}`} text="It may have been removed, or you may not have access to it." />;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto pb-28" data-testid="mobile-project-list" data-key={project.key}>
      <div className="flex items-center gap-2 px-4 pt-3">
        <ProjectDot p={project} size={11} />
        <span className="truncate text-[17px] font-semibold">{project.name}</span>
      </div>
      {cycle ? <CycleCard project={project} cycleId={cycle.id} /> : <p className="px-4 pt-1 text-[12px] text-faint">The board, calendar and Gantt are on the desktop — here it reads as a list.</p>}
      {groups.length === 0 && <Empty title="Nothing here yet" text="Tap + to add the first task." />}
      {groups.map((g) => (
        <Section key={g.key} label={g.label} count={g.tasks.length} testId="mobile-project-status">
          {g.tasks.map((t) => (
            <MobileTaskRow key={t.id} task={t} showProject={false} />
          ))}
        </Section>
      ))}
      {!project.archived && <AddButton onClick={() => setAdding(true)} lifted={false} />}
      {adding && <QuickAddSheet defaults={{ ...quickDefaults({ kind: 'project', projectId: project.id }, { today: data.today, me: data.me }), ...(cycle && !cycle.closedAt && { cycleId: cycle.id }) }} focus={[project.id]} onClose={() => setAdding(false)} />}
    </div>
  );
}

/** The cycle in focus on a phone: name, dates, goal and points — the board stays on the desktop; tap → its page. */
function CycleCard({ project, cycleId }: { project: Project; cycleId: string }) {
  const { data } = useMobile();
  const path = useModulePath();
  const c = data.cycleById.get(cycleId);
  if (!c) return null;
  const list = data.tasks.filter((t) => t.cycleId === cycleId && t.projectId === project.id);
  const total = sumPoints(data.points, list);
  const done = sumPoints(
    data.points,
    list.filter((t) => t.category === 'done'),
  );
  return (
    <button type="button" onClick={() => path.navigate(`cycle/${cycleId}`)} className="mx-4 mt-2 mb-1 block w-[calc(100%-2rem)] rounded-xl border border-line p-3 text-left active:bg-hover" data-testid="mobile-cycle">
      <span className="flex items-center gap-1.5 text-[14px] font-semibold">
        {cycleName(c)}
        <Icon.chevron size={14} className="ml-auto text-faint" />
      </span>
      <span className="mt-0.5 block text-[12px] text-muted">{cycleWhen(c, data.today)}</span>
      {c.goal && <span className="mt-1 block text-[12.5px]">{c.goal}</span>}
      <span className="mt-1.5 block text-[12px] text-muted tabular-nums">
        <b className="text-fg">{done}</b> of {total} pts done
      </span>
    </button>
  );
}
