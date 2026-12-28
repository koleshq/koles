/**
 * A cycle's page, `cycle/<id>` (L5d-2; grill C4 — the cycle is an object of the graph; prototype views/CyclePage.tsx):
 * Cycle N, its dates, name and goal; Scope / Done / Added after the start / Rolled in / Rolled out — frozen for a closed
 * cycle (`closedStats`, plan D18: a later change of an estimate never moves them), live for the running one; the burnup;
 * people and capacity (the velocity of the last three cycles, overridden per cycle → `tasks.cycle.update {capacity}`); the
 * work of the cycle by status or by epic, what rolled in and out; the neighbouring cycles. T1 (D19, ADR 0015 §2): the tab
 * “Retro & discussion” (`cycle/<id>/discussion`) — the cycle's own discussion, the core's bound to the cycle (plan it,
 * hold the retro), seen by whoever sees the cycle.
 *
 * Opened from the Cycle view (“Cycle page”), the cycle bands of the Gantt, ⌘K “Go to the current cycle”, and the search
 * (`openEntity` of `tasks.cycle`).
 */
import { useState, type ReactNode } from 'react';
import { useModulePath } from '@koles/client';
import { ObjectDiscussion, ObjectTabs } from '../discussion.tsx';
import { burnup, cycleName, cycleState, cycleStats, cyclesOf, epicOf, isEpic, sumPoints, velocity } from '../../domain/cycles.ts';
import { groupTasks, sortTasks, type Group } from '../../domain/query.ts';
import { CycleGlyph } from '../dev.tsx';
import { TaskSections, useList } from '../list.tsx';
import { isClosed, type Cycle, type Task } from '../model.ts';
import { Avatar, cx, Icon, ProjectDot } from '../ui.tsx';
import { shortDay } from '../../domain/screens.ts';
import { Burnup, capacityIn, cycleFocus, cycleWhen, stateLabel } from './parts.tsx';

export function CyclePage({ id, tab = 'overview', onProject }: { id: string; tab?: 'overview' | 'discussion'; onProject: (key: string) => void }) {
  const { data } = useList();
  const cycle = data.cycleById.get(id);
  const projects = cycle ? data.projects.filter((p) => p.development && p.cadenceId === cycle.cadenceId) : [];
  if (!cycle || !projects.length)
    return <div className="flex flex-1 items-center justify-center p-10 text-[13px] text-zinc-500">Nothing at this cycle — it may have been removed, or you may not have access to its projects.</div>;
  return <Page key={cycle.id} cycle={cycle} projects={projects} tab={tab} onProject={onProject} />;
}

const pts = (n: number) => `${n} pts`;
const tasksN = (n: number) => `${n} task${n === 1 ? '' : 's'}`;
const stat = (key: string, label: string, value: ReactNode, sub?: string, hint?: string) => (
  <div className="min-w-[128px] rounded-lg border border-zinc-200 px-3 py-2" title={hint} data-stat={key}>
    <div className="text-[11px] text-zinc-500">{label}</div>
    <div className="text-[18px] font-semibold tabular-nums" data-testid={`stat-${key}`}>
      {value}
    </div>
    {sub && <div className="text-[11px] text-zinc-400 tabular-nums">{sub}</div>}
  </div>
);

function unassignedOf(s: NonNullable<Cycle['closedStats']>) {
  const sum = (k: 'scope' | 'done' | 'rolledOut') => Object.values(s.people).reduce((n, p) => n + p[k], 0);
  return { scope: s.scope - sum('scope'), done: s.done - sum('done'), rolledOut: s.rolledOut - sum('rolledOut') };
}

function Page({ cycle, projects, tab, onProject }: { cycle: Cycle; projects: ReturnType<typeof useList>['data']['projects']; tab: 'overview' | 'discussion'; onProject: (key: string) => void }) {
  const { data, actions, openCycle } = useList();
  const path = useModulePath();
  const [by, setBy] = useState<'status' | 'epic'>('status');
  const all = [...data.cycleById.values()];
  const list = cyclesOf(all, cycle.cadenceId);
  const prev = list.find((c) => c.number === cycle.number - 1);
  const next = list.find((c) => c.number === cycle.number + 1);
  const st = cycleState(cycle, data.today);
  const closed = !!cycle.closedAt;
  const stats = cycleStats(cycle, all, data.tasks, data.points);
  const inCycle = data.tasks.filter((t) => t.cycleId === cycle.id && !isEpic(t));
  const rolledOut = (cycle.rolledOut ?? []).map((r) => data.byId.get(r.id)).filter((t): t is Task => !!t);
  const rolledIn = (prev?.rolledOut ?? []).map((r) => data.byId.get(r.id)).filter((t): t is Task => !!t && t.cycleId === cycle.id);
  const points = burnup(cycle, data.tasks, data.today, { idx: data.points, dayOf: data.dayOf });
  const who = closed && cycle.closedStats ? [...Object.keys(cycle.closedStats.people), ...(unassignedOf(cycle.closedStats).scope > 0 ? [''] : [])] : inCycle.map((t) => t.assigneeId ?? '');
  const people = [...new Set(who)].toSorted((a, b) => (!a ? 1 : !b ? -1 : data.personName(a).localeCompare(data.personName(b))));
  const shared = projects.length > 1;
  const ordered = sortTasks(inCycle, 'manual');
  const groups: Group<Task>[] = by === 'status' ? groupTasks(ordered, 'status', data.qctx) : byEpic(ordered);
  function byEpic(ts: Task[]): Group<Task>[] {
    const m = new Map<string, Group<Task>>();
    for (const t of ts) {
      const e = epicOf(data.byId, t);
      const k = e ? `e-${e.rank}-${e.id}` : '~none';
      if (!m.has(k)) m.set(k, { key: k, label: e ? `${e.key} ${e.title}` : 'No epic', tasks: [] });
      m.get(k)!.tasks.push(t);
    }
    return [...m.values()].toSorted((a, b) => (a.key < b.key ? -1 : 1));
  }
  const openInView = (key: string, projectId: string) => {
    cycleFocus.set((f) => ({ ...f, [projectId]: cycle.id }));
    onProject(key);
  };
  const saveCapacity = (pid: string, raw: string) => {
    const v = raw.trim();
    const n = v === '' ? undefined : Math.max(0, Math.round(Number(v)));
    if (n !== undefined && Number.isNaN(n)) return;
    if (n === cycle.capacity?.[pid]) return;
    const capacity: Record<string, number> = { ...cycle.capacity };
    if (n === undefined) delete capacity[pid];
    else capacity[pid] = n;
    actions.updateCycle(cycle.id, { capacity: Object.keys(capacity).length ? capacity : null });
  };

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="cycle-page" data-cycle={cycle.number} data-state={st} data-closed={closed || undefined}>
      <div className="shrink-0 border-b border-zinc-100 px-5 pt-3 pb-2.5">
        <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-zinc-500">
          {projects.map((p) => (
            <button type="button" key={p.id} onClick={() => openInView(p.key, p.id)} data-testid="cycle-page-project" className="inline-flex items-center gap-1 rounded px-1 hover:bg-zinc-100 hover:text-zinc-900" title={`${p.name} — the Cycle view of this cycle`}>
              <ProjectDot p={p} size={9} /> {p.name}
            </button>
          ))}
          <span className="text-zinc-400">· {shared ? 'shared cycles' : 'cycles of the project'}</span>
        </div>
        <div className="mt-1 flex items-center gap-2">
          <button type="button" disabled={!prev} onClick={() => prev && openCycle(prev.id)} aria-label="Previous cycle" data-testid="cycle-page-prev" className="rounded p-0.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-30">
            <Icon.chevron size={14} className="rotate-180" />
          </button>
          <CycleGlyph size={18} className={st === 'current' ? 'text-copper-600' : 'text-zinc-400'} />
          <span className="text-[17px] font-semibold whitespace-nowrap" data-testid="cycle-page-number">
            Cycle {cycle.number}
          </span>
          <input
            key={`${cycle.id}:${cycle.name ?? ''}`}
            defaultValue={cycle.name ?? ''}
            placeholder="Name it (optional)"
            aria-label="Name of the cycle"
            data-testid="cycle-page-name"
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
            onBlur={(e) => {
              const v = e.currentTarget.value.trim();
              if (v !== (cycle.name ?? '')) actions.updateCycle(cycle.id, { name: v || null });
            }}
            className="min-w-0 flex-1 rounded bg-transparent px-1 text-[15px] text-zinc-700 outline-none placeholder:text-zinc-300 focus:bg-zinc-50"
          />
          <span className={cx('rounded px-1.5 py-0.5 text-[11px] font-medium', st === 'current' ? 'bg-copper-50 text-copper-600' : 'bg-zinc-100 text-zinc-500')} data-testid="cycle-page-state">
            {stateLabel(cycle, data.today)}
          </span>
          <button type="button" disabled={!next} onClick={() => next && openCycle(next.id)} aria-label="Next cycle" data-testid="cycle-page-next" className="rounded p-0.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-30">
            <Icon.chevron size={14} />
          </button>
        </div>
        <div className="mt-0.5 text-[12.5px] text-zinc-500" data-testid="cycle-page-when">
          {cycleWhen(cycle, data.today)}
        </div>
        <ObjectTabs subjectId={cycle.id} tab={tab} label="Retro & discussion" onTab={(t) => path.navigate(`cycle/${cycle.id}${t === 'discussion' ? '/discussion' : ''}`)} />
      </div>
      {tab === 'discussion' ? (
        <ObjectDiscussion subjectId={cycle.id} what="cycle" placeholder={`Message about ${cycleName(cycle)}`} />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto pb-16" data-testid="cycle-overview">
          <div className="mx-auto max-w-[920px] space-y-6 px-5 py-5">
            <section>
              <h3 className="mb-1 flex items-center gap-1.5 text-[12.5px] font-semibold text-zinc-500">
                <Icon.flag size={12} /> Goal
              </h3>
              <textarea
                key={`${cycle.id}:${cycle.goal ?? ''}`}
                defaultValue={cycle.goal ?? ''}
                placeholder="What must be true when this cycle closes?"
                data-testid="cycle-page-goal"
                rows={2}
                disabled={closed}
                onKeyDown={(e) => e.stopPropagation()}
                onBlur={(e) => {
                  const v = e.currentTarget.value.trim();
                  if (v !== (cycle.goal ?? '')) actions.updateCycle(cycle.id, { goal: v || null });
                }}
                className="w-full resize-none rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 text-[13.5px] outline-none focus:border-copper-300 disabled:bg-zinc-50 disabled:text-zinc-600"
              />
            </section>

            <section>
              <div className="flex flex-wrap gap-2" data-testid="cycle-stats" data-frozen={stats.frozen || undefined}>
                {stat('scope', 'Scope', pts(stats.scope), tasksN(stats.count.scope), 'Everything the cycle carried, in story points (only the lowest estimated level counts)')}
                {stat('done', 'Done', pts(stats.done), tasksN(stats.count.done))}
                {stat('added', 'Added after the start', stats.count.added ? `+${stats.added} pts` : '—', stats.count.added ? tasksN(stats.count.added) : undefined, 'Work that joined after the first day (not rolled in)')}
                {stat('rolled-in', 'Rolled in', stats.count.rolledIn ? pts(stats.rolledIn) : '—', stats.count.rolledIn ? `${tasksN(stats.count.rolledIn)}${prev ? ` from Cycle ${prev.number}` : ''}` : undefined, 'Open work the previous cycle rolled into this one')}
                {stat('rolled-out', 'Rolled out', closed ? (stats.count.rolledOut ? pts(stats.rolledOut) : '—') : '—', closed && stats.count.rolledOut ? `${tasksN(stats.count.rolledOut)}${next ? ` to Cycle ${next.number}` : ''}` : closed ? undefined : 'when it closes', 'Open work that went on to the next cycle when this one closed')}
              </div>
              <p className="mt-1.5 text-[11.5px] text-zinc-400" data-testid="cycle-stats-note">
                {stats.frozen ? 'Frozen when the cycle closed — later changes to the tasks do not move these numbers.' : 'Live — counted from the tasks as they are now; frozen when the cycle closes.'}
              </p>
            </section>

            {st !== 'upcoming' && (
              <section>
                <h3 className="mb-2 text-[12.5px] font-semibold text-zinc-500">Burnup</h3>
                <Burnup cycle={cycle} points={points} width={560} height={130} labels today={data.today} totals={stats.frozen ? { scope: stats.scope, done: stats.done } : undefined} />
                <div className="mt-1 flex w-[560px] max-w-full justify-between gap-2 text-[10.5px] text-zinc-400">
                  <span>{shortDay(cycle.startOn, data.today)}</span>
                  <span>{shortDay(cycle.endOn, data.today)}</span>
                </div>
                <p className="mt-0.5 text-[11px] text-zinc-400">grey — scope · copper — done · dashed — the ideal line{closed ? ' · the lines are drawn from the tasks as they are now; the numbers are the frozen ones' : ''}</p>
              </section>
            )}

            <section>
              <h3 className="mb-2 text-[12.5px] font-semibold text-zinc-500">People and capacity</h3>
              <div className="overflow-hidden rounded-lg border border-zinc-200" data-testid="cycle-people">
                {people.map((pid) => {
                  // a closed cycle: its frozen numbers per person; the unassigned work is what the people do not account for
                  const frozen = closed && cycle.closedStats ? (pid ? cycle.closedStats.people[pid] : unassignedOf(cycle.closedStats)) : undefined;
                  const live = pid ? capacityIn(cycle, pid, data) : null;
                  const theirs = inCycle.filter((t) => (t.assigneeId ?? '') === pid);
                  const open = frozen ? 0 : sumPoints(data.points, theirs.filter((t) => !isClosed(t.category)));
                  const done = frozen ? frozen.done : sumPoints(data.points, theirs.filter((t) => t.category === 'done'));
                  const load = frozen ? frozen.scope : open + done;
                  const cap = live?.cap;
                  const vel = pid ? velocity(all, cycle.cadenceId, pid) : undefined;
                  const over = cap !== undefined && load > cap;
                  return (
                    <div key={pid || 'none'} className="flex items-center gap-3 border-b border-zinc-100 px-3 py-2 text-[13px] last:border-b-0" data-person-row={pid ? data.personName(pid) : 'Unassigned'}>
                      <Avatar id={pid || null} name={pid ? data.personName(pid) : ''} size={22} />
                      <span className="w-40 truncate">{pid ? data.personName(pid) : 'Unassigned'}</span>
                      <span className="w-36 text-[12px] text-zinc-500 tabular-nums">
                        {done} done · {frozen ? `${frozen.rolledOut} rolled out` : `${open} open`}
                      </span>
                      <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-100">{cap !== undefined && <span className={cx('block h-full rounded-full', over ? 'bg-red-500' : 'bg-emerald-500')} style={{ width: `${Math.min(100, (load / Math.max(1, cap)) * 100)}%` }} />}</span>
                      {pid ? (
                        <label className={cx('flex items-center gap-1 text-[12px] tabular-nums', over ? 'text-red-600' : 'text-zinc-500')} title={vel !== undefined ? `Velocity — the average of the last 3 cycles: ${vel}. Type a number to set the capacity for this cycle; empty = the velocity.` : 'No history yet — type a capacity for this cycle'}>
                          {load} /
                          <input
                            key={`${cycle.id}-${pid}-${cycle.capacity?.[pid] ?? ''}`}
                            defaultValue={cycle.capacity?.[pid] ?? ''}
                            placeholder={vel !== undefined ? String(vel) : '–'}
                            aria-label={`Capacity of ${data.personName(pid)}`}
                            data-capacity-input={data.personName(pid)}
                            disabled={closed}
                            inputMode="numeric"
                            onKeyDown={(e) => {
                              e.stopPropagation();
                              if (e.key === 'Enter') e.currentTarget.blur();
                            }}
                            onBlur={(e) => saveCapacity(pid, e.currentTarget.value)}
                            className="h-6 w-10 rounded border border-zinc-200 bg-white px-1 text-right outline-none placeholder:text-zinc-400 focus:border-copper-300 disabled:bg-zinc-50"
                          />
                          pts
                        </label>
                      ) : (
                        <span className="w-[76px]" />
                      )}
                    </div>
                  );
                })}
                {!people.length && <div className="px-3 py-3 text-[12.5px] text-zinc-400">Nothing planned into this cycle yet.</div>}
              </div>
            </section>

            {rolledIn.length > 0 && (
              <section data-testid="cycle-rolled-in">
                <h3 className="mb-1 flex items-center gap-1.5 text-[12.5px] font-semibold text-amber-600">
                  <Icon.repeat size={12} /> Rolled in from Cycle {prev?.number}
                </h3>
                <div className="overflow-hidden rounded-lg border border-zinc-200">
                  <TaskSections groups={[{ key: 'in', label: '', tasks: rolledIn }]} reorder={false} listId={`cycle-in:${cycle.id}`} showProject={shared} />
                </div>
              </section>
            )}
            {closed && rolledOut.length > 0 && (
              <section data-testid="cycle-rolled-out">
                <h3 className="mb-1 flex items-center gap-1.5 text-[12.5px] font-semibold text-amber-600">
                  <Icon.repeat size={12} /> Rolled over to Cycle {next?.number}
                </h3>
                <div className="overflow-hidden rounded-lg border border-zinc-200">
                  <TaskSections groups={[{ key: 'out', label: '', tasks: rolledOut }]} reorder={false} listId={`cycle-out:${cycle.id}`} showProject={shared} />
                </div>
              </section>
            )}
            <section>
              <div className="mb-1 flex items-center gap-2">
                <h3 className="text-[12.5px] font-semibold text-zinc-500">Work in this cycle</h3>
                <span className="text-[11.5px] text-zinc-400 tabular-nums">
                  {inCycle.length} · {sumPoints(data.points, inCycle)} pts
                </span>
                <span className="flex-1" />
                <div className="inline-flex rounded-md border border-zinc-200 p-0.5 text-[12px]" role="radiogroup" aria-label="Group the work" data-testid="cycle-group-by">
                  {(['status', 'epic'] as const).map((k) => (
                    <button type="button" key={k} role="radio" aria-checked={by === k} onClick={() => setBy(k)} className={cx('h-6 rounded px-2', by === k ? 'bg-zinc-100 font-medium text-zinc-900' : 'text-zinc-500 hover:text-zinc-900')}>
                      By {k}
                    </button>
                  ))}
                </div>
              </div>
              <div className="overflow-hidden rounded-lg border border-zinc-200" data-testid="cycle-work">
                <TaskSections groups={groups} reorder={false} listId={`cycle:${cycle.id}`} showProject={shared} empty={<div className="px-3 py-3 text-[12.5px] text-zinc-400">Nothing planned into this cycle yet.</div>} />
              </div>
            </section>

            <nav className="flex items-center justify-between text-[12.5px]">
              {prev ? (
                <button type="button" onClick={() => openCycle(prev.id)} className="inline-flex items-center gap-1 text-zinc-500 hover:text-zinc-900">
                  <Icon.chevron size={12} className="rotate-180" /> {cycleName(prev)}
                </button>
              ) : (
                <span />
              )}
              {next && (
                <button type="button" onClick={() => openCycle(next.id)} className="inline-flex items-center gap-1 text-zinc-500 hover:text-zinc-900">
                  {cycleName(next)} <Icon.chevron size={12} />
                </button>
              )}
            </nav>
          </div>
        </div>
      )}
    </div>
  );
}
