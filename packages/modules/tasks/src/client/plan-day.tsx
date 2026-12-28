/**
 * “Plan my day” on Today (grill A2, plan §4, prototype tasks/Screens.tsx PlanDayCard): the local rules of
 * `domain/ai-local.ts` over my open tasks → a draft of suggestions with a checkbox each → Apply sends the chosen ones as
 * commands of the model to `/v1/ai/apply` under a fresh run id — one transaction attributed to AI (source = ai) and one
 * Undo. Nothing changes until the person applies.
 */
import { useState } from 'react';
import { isMine, isOpen } from '../domain/query.ts';
import { useAiEnabled } from '@koles/client';
import { planDay, suggestionStep, SUGGESTION_LABEL, type DayPlan, type PlanTask } from '../domain/ai-local.ts';
import { useList } from './list.tsx';
import type { Task, TasksData } from './model.ts';
import { cx, Icon } from './ui.tsx';

/** My open tasks as the planner sees them, and who in a task's project carries the fewest open tasks. */
export function planInput(data: TasksData): { tasks: PlanTask[]; leastLoaded: (t: PlanTask) => { id: string; name: string } | undefined } {
  const mine = data.tasks.filter((t) => isMine(t, data.me) && isOpen(t));
  const tasks = mine.map((t) => ({ id: t.id, key: t.key, title: t.title, priority: t.priority, startOn: t.startOn, dueOn: t.dueOn, projectId: t.projectId, blockedBy: (data.blockers.get(t.id) ?? []).map((b) => b.key) }));
  const load = new Map<string, number>();
  for (const t of data.tasks) if (t.assigneeId && isOpen(t)) load.set(t.assigneeId, (load.get(t.assigneeId) ?? 0) + 1);
  const leastLoaded = (t: PlanTask) => {
    const p = t.projectId ? data.projectById.get(t.projectId) : undefined;
    if (!p) return undefined;
    const pool = (p.isPrivate ? p.memberIds : data.people.map((x) => x.id)).filter((id) => id !== data.me);
    const who = pool.toSorted((a, b) => (load.get(a) ?? 0) - (load.get(b) ?? 0))[0];
    return who ? { id: who, name: data.personName(who) } : undefined;
  };
  return { tasks, leastLoaded };
}

/** Applied as an AI plan, so a server without AI does not offer it. */
export function PlanDayCard({ onOpen }: { onOpen: (t: Task) => void }) {
  return useAiEnabled() ? <Card onOpen={onOpen} /> : null;
}

function Card({ onOpen }: { onOpen: (t: Task) => void }) {
  const { data, actions } = useList();
  const [plan, setPlan] = useState<(DayPlan & { off: ReadonlySet<string> }) | null>(null);
  const run = () => {
    const { tasks, leastLoaded } = planInput(data);
    setPlan({ ...planDay(tasks, { today: data.today, leastLoaded }), off: new Set() });
  };
  if (!plan)
    return (
      <button type="button" onClick={run} data-testid="plan-day" className="inline-flex h-7 items-center gap-1.5 rounded-md border border-copper-200 px-2 text-[12.5px] text-copper-700 hover:bg-copper-50">
        <Icon.sparkles size={12} /> Plan my day
      </button>
    );
  const chosen = plan.suggestions.filter((s) => !plan.off.has(s.taskId) && data.byId.has(s.taskId));
  const apply = () => {
    const steps = chosen.map((s) => suggestionStep(s, data.today));
    void actions.applyAi(crypto.randomUUID(), steps, `Planned my day · ${steps.length} change${steps.length === 1 ? '' : 's'}`);
    setPlan(null);
  };
  return (
    <div className="absolute top-12 right-4 z-30 w-[460px] max-w-[calc(100%-2rem)] rounded-lg border border-copper-200 bg-white p-3 shadow-lg shadow-zinc-900/10" data-testid="plan-card" role="dialog" aria-label="Plan my day">
      <div className="flex items-start gap-2">
        <Icon.sparkles size={14} className="mt-0.5 text-copper-500" />
        <span className="flex-1 text-[13px] font-medium" data-testid="plan-summary">
          {plan.summary}
        </span>
        <button type="button" onClick={() => setPlan(null)} className="rounded p-0.5 text-zinc-400 hover:text-zinc-900" aria-label="Close the plan" data-testid="plan-close">
          <Icon.x size={12} />
        </button>
      </div>
      {plan.suggestions.length === 0 && <p className="mt-1.5 text-[12.5px] text-zinc-500">No changes suggested — go.</p>}
      <ul className="mt-2 space-y-1">
        {plan.suggestions.map((s) => {
          const t = data.byId.get(s.taskId);
          if (!t) return null;
          const on = !plan.off.has(s.taskId);
          return (
            <li key={s.taskId} className={cx('flex items-center gap-2 rounded-md bg-zinc-50 px-2 py-1.5 text-[12.5px]', !on && 'opacity-60')} data-suggestion={t.key} data-action={s.action}>
              <input
                type="checkbox"
                checked={on}
                aria-label={`${SUGGESTION_LABEL(s)}: ${t.title}`}
                onChange={() => {
                  const off = new Set(plan.off);
                  if (on) off.add(s.taskId);
                  else off.delete(s.taskId);
                  setPlan({ ...plan, off });
                }}
                className="accent-copper-600"
              />
              <span className="min-w-0 flex-1">
                <button type="button" onClick={() => onOpen(t)} className="max-w-full truncate text-left hover:underline">
                  <span className="font-mono text-[11px] text-zinc-400">{t.key}</span> {t.title}
                </button>
                <span className="block truncate text-[11.5px] text-zinc-500">{s.reason}</span>
              </span>
              <span className="shrink-0 rounded bg-white px-1.5 py-0.5 text-[11.5px] font-medium text-copper-700 ring-1 ring-copper-100">{SUGGESTION_LABEL(s)}</span>
            </li>
          );
        })}
      </ul>
      <div className="mt-2 flex items-center gap-2">
        {plan.suggestions.length > 0 && (
          <button type="button" onClick={apply} disabled={!chosen.length} data-testid="plan-apply" className="shrink-0 rounded-md bg-primary px-2.5 py-1 whitespace-nowrap text-[12.5px] font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50">
            Apply {chosen.length}
          </button>
        )}
        <span className="text-[11px] text-zinc-400">Suggestions only — nothing changes until you apply; one Undo for all.</span>
      </div>
    </div>
  );
}
