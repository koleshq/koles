/**
 * New project / project settings (prototype tasks/ProjectDialog.tsx, grill T4, D13): name, key (made from the name,
 * checked against the keys in sight — the server has the last word), colour, Private with its members (people of the
 * space; the creator always stays), the workflow preset for a new project (simple / team / development), and for an
 * existing one the workflow editor: add, rename, category, order (drag or ↑↓), remove — a status with tasks asks where
 * they go (`tasks.project.setWorkflow` `remap`); the last To do / Done can not go. Saving is one batch: the project's
 * fields, then its workflow — one Undo. The project menu (⋯ in its header): settings, duplicate, archive.
 *
 * Development (ADR 0015, L5d): on / off, the development workflow preset, the rhythm of cycles (length, start day,
 * cooldown, how many ahead — `tasks.cadence.update`), “same cycles as …” (`tasks.project.shareCadence`), and WIP limits of
 * statuses — the WIP field shows only in a development project. All of it in the same batch.
 */
import { useMemo, useState, type ReactNode } from 'react';
import { closestCenter, DndContext, PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { arrayMove, SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { useAiEnabled, useMe } from '@koles/client';
import { isProjectKey, suggestProjectKey } from '../domain/keys.ts';
import { CATEGORY_LABEL } from '../domain/query.ts';
import { DEFAULT_CADENCE } from '../domain/cycles.ts';
import { presetStatuses, removalBlocked, withNewStatus, workflowError } from '../domain/workflow.ts';
import { CATEGORIES, type StatusCategory } from '../shared.ts';
import { CycleGlyph } from './dev.tsx';
import { useList } from './list.tsx';
import type { Project } from './model.ts';
import { Avatar, CatIcon, cx, Floating, hueColor, Icon } from './ui.tsx';

const HUES = [250, 200, 150, 100, 45, 20, 330, 280];

interface EditStatus {
  id: string;
  name: string;
  category: StatusCategory;
  wipLimit: number | null;
}

/** Who sees a project and its archive are up to its creator and the space's owners and admins — the server checks the same. */
function useManages(project: Project | undefined): boolean {
  const me = useMe();
  return !project || project.createdBy === me.account.id || me.role === 'owner' || me.role === 'admin';
}

export function ProjectDialog({ id, onClose, onCreated }: { id: string; onClose: () => void; onCreated: (key: string) => void }) {
  const { data, actions } = useList();
  const ai = useAiEnabled();
  const project = id === 'new' ? undefined : data.projectById.get(id);
  const creator = project?.createdBy ?? data.me;
  const manages = useManages(project);
  const [name, setName] = useState(project?.name ?? '');
  const taken = useMemo(() => new Set([...data.projectById.values()].filter((p) => p.id !== project?.id).map((p) => p.key)), [data.projectById, project?.id]);
  const [keyTyped, setKeyTyped] = useState<string | null>(null);
  const key = project?.key ?? keyTyped ?? (name.trim() ? (suggestProjectKey(name, taken) ?? '') : '');
  const [hue, setHue] = useState(project?.color ?? HUES[new Date().getSeconds() % HUES.length]!);
  const [priv, setPriv] = useState(!!project?.isPrivate);
  const [members, setMembers] = useState<ReadonlySet<string>>(() => new Set(project?.isPrivate ? project.memberIds : [data.me]));
  const [preset, setPreset] = useState<'simple' | 'team' | 'development'>(data.people.length <= 1 ? 'simple' : 'team');
  // development: on / off, the rhythm it shares ('' = keep the one it has, '~own' = a rhythm of its own again, or a project id)
  const [dev, setDev] = useState(!!project?.development);
  const own = project?.cadenceId ? data.cadenceById.get(project.cadenceId) : undefined;
  const [cad, setCad] = useState({ weeks: own?.weeks ?? DEFAULT_CADENCE.weeks, startDay: own?.startDay ?? DEFAULT_CADENCE.startDay, cooldownWeeks: own?.cooldownWeeks ?? DEFAULT_CADENCE.cooldownWeeks, ahead: own?.ahead ?? DEFAULT_CADENCE.ahead });
  const [share, setShare] = useState('');
  const devOn = project ? dev : preset === 'development';
  const [statuses, setStatuses] = useState<EditStatus[]>(() => project?.statuses.map((s) => ({ ...s })) ?? []);
  const [remap, setRemap] = useState<Record<string, string>>({});
  const [removing, setRemoving] = useState<{ status: EditStatus; to: string } | null>(null);
  const solo = data.people.length <= 1;
  const count = (sid: string) => data.tasks.filter((t) => t.statusId === sid).length;

  const keyError = project ? null : !key ? (name.trim() && keyTyped === null ? 'No free key for this name: type one' : null) : !isProjectKey(key) ? 'Two to six capital letters or digits, starting with a letter' : taken.has(key) ? `${key} is taken` : null;
  const wfError = project ? (workflowError(statuses) ?? (statuses.some((s) => !s.name.trim()) ? 'Every status needs a name' : null)) : null;
  const valid = !!name.trim() && !keyError && !wfError && !!key;
  const wfChanged = !!project && JSON.stringify(statuses.map((s) => [s.id, s.name.trim(), s.category, s.wipLimit])) !== JSON.stringify(project.statuses.map((s) => [s.id, s.name, s.category, s.wipLimit]));
  // rhythms of the other development projects this one could share (one line per rhythm), and who shares this one now
  const devProjects = data.projects.filter((p) => p.id !== project?.id && p.development && p.cadenceId);
  const rhythms = devProjects.filter((p, i, all) => p.cadenceId !== project?.cadenceId && all.findIndex((x) => x.cadenceId === p.cadenceId) === i);
  const sharedWith = project?.development && project.cadenceId ? devProjects.filter((p) => p.cadenceId === project.cadenceId) : [];
  const namesOf = (cadenceId: string | null) => devProjects.filter((p) => p.cadenceId === cadenceId).map((p) => p.name).join(', ');
  const base = own ?? DEFAULT_CADENCE;
  const cadChanged = cad.weeks !== base.weeks || cad.startDay !== base.startDay || cad.cooldownWeeks !== base.cooldownWeeks || cad.ahead !== base.ahead;
  const devPlan = devOn ? { ...(share ? { share: share === '~own' ? null : share } : {}), ...(!share && cadChanged ? { cadence: cad } : {}) } : undefined;

  const save = () => {
    if (!valid) return;
    const memberIds = priv ? [...new Set([...members, creator])] : [];
    if (!project) {
      const nid = crypto.randomUUID();
      actions.createProject({ id: nid, name: name.trim(), key, color: hue, isPrivate: priv, memberIds, preset }, devPlan);
      onClose();
      onCreated(key);
      return;
    }
    const patch: Record<string, unknown> = {};
    if (name.trim() !== project.name) patch.name = name.trim();
    if (hue !== project.color) patch.color = hue;
    if (priv !== project.isPrivate) patch.isPrivate = priv;
    if (priv && JSON.stringify([...memberIds].toSorted()) !== JSON.stringify([...project.memberIds].toSorted())) patch.memberIds = memberIds;
    if (dev !== project.development) patch.development = dev;
    const live = new Set(statuses.map((s) => s.id));
    const usedRemap = Object.fromEntries(Object.entries(remap).filter(([from, to]) => !live.has(from) && live.has(to)));
    actions.saveProject(project.id, patch, wfChanged ? { statuses: statuses.map((s) => ({ id: s.id, name: s.name.trim(), category: s.category, wipLimit: s.wipLimit })), remap: usedRemap } : undefined, devPlan);
    onClose();
  };

  const remove = (s: EditStatus) => {
    const n = count(s.id);
    if (!n) return setStatuses(statuses.filter((x) => x.id !== s.id));
    const same = statuses.find((x) => x.id !== s.id && x.category === s.category) ?? statuses.find((x) => x.id !== s.id)!;
    setRemoving({ status: s, to: same.id });
  };
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const onDragEnd = (e: DragEndEvent) => {
    if (!e.over || e.active.id === e.over.id) return;
    const from = statuses.findIndex((s) => s.id === e.active.id);
    const to = statuses.findIndex((s) => s.id === e.over!.id);
    if (from >= 0 && to >= 0) setStatuses(arrayMove(statuses, from, to));
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-start justify-center bg-zinc-900/25 p-4 pt-[8vh]" onPointerDown={onClose} data-testid="project-dialog-backdrop">
      <div
        role="dialog"
        aria-label={project ? `${project.name} settings` : 'New project'}
        data-testid="project-dialog"
        className="flex max-h-[84vh] w-[580px] max-w-full flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white text-zinc-900 shadow-2xl shadow-zinc-900/20"
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onClose();
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save();
        }}
      >
        <div className="flex items-center gap-2 border-b border-zinc-200 px-4 py-3">
          <h2 className="text-[15px] font-semibold">{project ? `${project.name} · settings` : 'New project'}</h2>
          {project && <span className="font-mono text-[11.5px] text-zinc-400">{project.key}</span>}
          <span className="flex-1" />
          <button type="button" onClick={onClose} className="rounded p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900" aria-label="Close">
            <Icon.x size={13} />
          </button>
        </div>
        <div className="space-y-4 overflow-y-auto px-4 py-3 text-[13px]">
          <div className="grid grid-cols-[1fr_120px] gap-3">
            <label className="block">
              <span className="text-[12px] font-medium text-zinc-500">Name</span>
              <input autoFocus value={name} data-testid="project-name" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && save()} className="mt-1 h-8 w-full rounded-md border border-zinc-200 px-2 outline-none focus:border-copper-300" placeholder="e.g. Website redesign" />
            </label>
            <label className="block">
              <span className="text-[12px] font-medium text-zinc-500" title="Task keys start with it: KEY-1, KEY-2…">Key</span>
              <input
                value={key}
                disabled={!!project}
                data-testid="project-key"
                onChange={(e) => setKeyTyped(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6))}
                className={cx('mt-1 h-8 w-full rounded-md border px-2 font-mono uppercase outline-none disabled:bg-zinc-50 disabled:text-zinc-500', keyError ? 'border-red-300' : 'border-zinc-200 focus:border-copper-300')}
                title={project ? 'The key of a project does not change — old links keep working' : undefined}
              />
            </label>
          </div>
          {keyError && (
            <p className="-mt-2 text-[12px] text-red-600" data-testid="project-key-error">
              {keyError}
            </p>
          )}
          <div>
            <span className="text-[12px] font-medium text-zinc-500">Colour</span>
            <div className="mt-1 flex gap-1.5">
              {HUES.map((h) => (
                <button type="button" key={h} onClick={() => setHue(h)} aria-label={`Colour ${h}`} aria-pressed={hue === h} className={cx('size-6 rounded-md', hue === h && 'ring-2 ring-copper-500 ring-offset-2')} style={{ background: hueColor(h) }} />
              ))}
            </div>
          </div>
          {!solo && (
            <div>
              <label className="flex items-start gap-2">
                <input type="checkbox" checked={priv} disabled={!manages} onChange={(e) => setPriv(e.target.checked)} className="mt-0.5 accent-copper-600" data-testid="project-private" />
                <span>
                  <span className="inline-flex items-center gap-1 font-medium">
                    <Icon.lock size={12} /> Private project
                  </span>
                  <span className="block text-[12px] text-zinc-500">Only its members see it and its tasks — everywhere, including search{ai && ' and AI'}.{!manages && ' Only its creator, an owner or an admin changes this.'}</span>
                </span>
              </label>
              {priv && (
                <div className="mt-2 ml-6 rounded-md border border-zinc-200 p-1.5" data-testid="project-members">
                  <div className="px-1 pb-1 text-[11px] font-semibold tracking-wide text-zinc-400 uppercase">Members</div>
                  {data.people.map((p) => {
                    const fixed = p.id === creator;
                    const on = fixed || members.has(p.id);
                    return (
                      <label key={p.id} className={cx('flex items-center gap-2 rounded px-1 py-1', !fixed && 'hover:bg-zinc-50')} data-member={p.name}>
                        <input
                          type="checkbox"
                          checked={on}
                          disabled={fixed || !manages}
                          aria-label={`Member: ${p.name}`}
                          onChange={() => {
                            const n = new Set(members);
                            if (n.has(p.id)) n.delete(p.id);
                            else n.add(p.id);
                            setMembers(n);
                          }}
                          className="accent-copper-600"
                        />
                        <Avatar id={p.id} name={p.name} size={18} />
                        <span className="flex-1">
                          {p.name}
                          {p.id === data.me && <span className="text-zinc-400"> (you)</span>}
                        </span>
                        {fixed && <span className="text-[11px] text-zinc-400">created it · always a member</span>}
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          )}
          {!project ? (
            <div>
              <span className="text-[12px] font-medium text-zinc-500">Workflow</span>
              <div className="mt-1 grid grid-cols-2 gap-2">
                {(
                  [
                    ['simple', 'Simple', 'To do → Done. A checkbox.'],
                    ['team', 'Team', 'Backlog · To do · In progress · In review · Done'],
                    ...(solo ? [] : ([['development', 'Development', 'Team workflow with WIP limits + type, story points, two-week cycles']] as const)),
                  ] as const
                ).map(([k, label, hint]) => (
                  <button type="button" key={k} data-preset={k} aria-pressed={preset === k} onClick={() => setPreset(k)} className={cx('rounded-lg border p-2.5 text-left', preset === k ? 'border-copper-400 bg-copper-50/60' : 'border-zinc-200 hover:bg-zinc-50')}>
                    <div className="font-medium">{label}</div>
                    <div className="text-[12px] text-zinc-500">{hint}</div>
                  </button>
                ))}
              </div>
              <p className="mt-1.5 text-[12px] text-zinc-400">You can rename, add and reorder statuses later in the settings.</p>
            </div>
          ) : (
            <div data-testid="workflow-editor">
              <div className="flex items-center">
                <span className="text-[12px] font-medium text-zinc-500">Workflow — board columns, in order</span>
                <span className="flex-1" />
                <button type="button" data-testid="workflow-add" onClick={() => setStatuses(withNewStatus(statuses, { id: crypto.randomUUID(), name: 'New status', category: 'doing', wipLimit: null }))} className="inline-flex items-center gap-1 text-[12px] text-copper-600 hover:underline">
                  <Icon.plus size={11} /> Add status
                </button>
              </div>
              <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
                <SortableContext items={statuses.map((s) => s.id)} strategy={verticalListSortingStrategy}>
                  <ul className="mt-1 space-y-1">
                    {statuses.map((st, i) => (
                      <StatusRow
                        key={st.id}
                        st={st}
                        count={count(st.id)}
                        blocked={removalBlocked(statuses, st.id)}
                        first={i === 0}
                        last={i === statuses.length - 1}
                        onChange={(patch) => setStatuses(statuses.map((x) => (x.id === st.id ? { ...x, ...patch } : x)))}
                        onMove={(d) => setStatuses(arrayMove(statuses, i, i + d))}
                        onRemove={() => remove(st)}
                        wip={dev}
                      />
                    ))}
                  </ul>
                </SortableContext>
              </DndContext>
              {removing && (
                <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-2 py-1.5 text-[12.5px]" data-testid="status-remap">
                  {count(removing.status.id)} task{count(removing.status.id) === 1 ? '' : 's'} in “{removing.status.name}” move to
                  <select value={removing.to} onChange={(e) => setRemoving({ ...removing, to: e.target.value })} className="h-6 rounded border border-zinc-200 bg-white px-1 outline-none" data-testid="status-remap-to">
                    {statuses
                      .filter((x) => x.id !== removing.status.id)
                      .map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.name} · {CATEGORY_LABEL[x.category]}
                        </option>
                      ))}
                  </select>
                  <span className="ml-auto flex items-center gap-1.5">
                  <button type="button" onClick={() => setRemoving(null)} className="rounded px-1.5 py-0.5 text-zinc-500 hover:bg-amber-100">
                    Keep it
                  </button>
                  <button
                    type="button"
                    data-testid="status-remove-confirm"
                    onClick={() => {
                      setRemap({ ...remap, [removing.status.id]: removing.to });
                      setStatuses(statuses.filter((x) => x.id !== removing.status.id));
                      setRemoving(null);
                    }}
                    className="rounded bg-amber-600 px-2 py-0.5 font-medium text-white hover:bg-amber-500"
                  >
                    Remove status
                  </button>
                  </span>
                </div>
              )}
              {wfError && (
                <p className="mt-1.5 text-[12px] text-red-600" data-testid="workflow-error">
                  {wfError}
                </p>
              )}
              {Object.keys(remap).filter((r) => !statuses.some((s) => s.id === r)).length > 0 && (
                <p className="mt-1.5 text-[11.5px] text-zinc-500" data-testid="workflow-remap-note">
                  {Object.entries(remap)
                    .filter(([r]) => !statuses.some((s) => s.id === r))
                    .map(([from, to]) => `${project.statuses.find((s) => s.id === from)?.name ?? 'A status'} → ${statuses.find((s) => s.id === to)?.name ?? '?'}`)
                    .join(' · ')}{' '}
                  on Save.
                </p>
              )}
              <p className="mt-1.5 text-[11.5px] text-zinc-400">The category is what reports and “is it done?” read. Statuses record what happened — they don’t forbid transitions.</p>
            </div>
          )}
          {(project || preset === 'development') && (
            <div data-testid="development-settings" className="rounded-lg border border-zinc-200 p-3">
              {project ? (
                <label className="flex items-start gap-2">
                  <input type="checkbox" checked={dev} onChange={(e) => setDev(e.target.checked)} className="mt-0.5 accent-copper-600" data-testid="project-development" />
                  <span>
                    <span className="inline-flex items-center gap-1 font-medium">
                      <CycleGlyph size={13} /> Development
                    </span>
                    <span className="block text-[12px] text-zinc-500">Task type (Epic · Story · Task · Bug · Spike), story points and cycles. Off: none of these fields show; the data stays.</span>
                  </span>
                </label>
              ) : (
                <div className="inline-flex items-center gap-1 font-medium">
                  <CycleGlyph size={13} /> Development — cycles
                </div>
              )}
              {devOn && (
                <div className="mt-3 space-y-2 pl-6 text-[12.5px]" data-testid="cadence-settings">
                  {project && !statuses.some((s) => s.wipLimit !== null) && (
                    <button
                      type="button"
                      data-testid="use-dev-workflow"
                      onClick={() => {
                        // the development workflow; a status keeps its id when its name and category match (its tasks stay)
                        const next = presetStatuses('development').map((sp) => {
                          const same = statuses.find((x) => x.name.trim().toLowerCase() === sp.name.toLowerCase() && x.category === sp.category);
                          return { id: same?.id ?? crypto.randomUUID(), name: sp.name, category: sp.category, wipLimit: sp.wipLimit ?? null };
                        });
                        setStatuses(next);
                      }}
                      className="text-[12px] text-copper-600 hover:underline"
                    >
                      Use the development workflow (Todo · In progress · In review · QA · Done, with WIP limits)
                    </button>
                  )}
                  <label className="flex items-center gap-2">
                    <span className="w-24 shrink-0 text-zinc-500">Cycles</span>
                    <select value={share} onChange={(e) => setShare(e.target.value)} data-testid="cadence-share" className="h-7 flex-1 rounded border border-zinc-200 bg-white px-1.5 outline-none">
                      <option value="">{sharedWith.length ? `Shared with ${sharedWith.map((p) => p.name).join(', ')}` : project?.development ? 'Own rhythm' : 'A rhythm of its own'}</option>
                      {sharedWith.length > 0 && <option value="~own">A rhythm of its own (Cycle 1 from this week)</option>}
                      {rhythms.map((p) => (
                        <option key={p.id} value={p.id} data-share={p.key}>
                          Same cycles as {namesOf(p.cadenceId)}
                        </option>
                      ))}
                    </select>
                  </label>
                  {!share &&
                    (
                      [
                        ['weeks', 'Length', [1, 2, 3, 4].map((n) => [n, `${n} week${n === 1 ? '' : 's'}`])],
                        ['startDay', 'Starts on', ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((d, i) => [i, d])],
                        ['cooldownWeeks', 'Cooldown', [[0, 'None'], [1, '1 week after each cycle']]],
                        ['ahead', 'Plan ahead', [1, 2, 3, 4].map((n) => [n, `${n} upcoming cycle${n === 1 ? '' : 's'}`])],
                      ] as Array<[keyof typeof cad, string, Array<[number, string]>]>
                    ).map(([k, label, opts]) => (
                      <label key={k} className="flex items-center gap-2">
                        <span className="w-24 shrink-0 text-zinc-500">{label}</span>
                        <select value={cad[k]} onChange={(e) => setCad({ ...cad, [k]: Number(e.target.value) })} data-cadence={k} className="h-7 flex-1 rounded border border-zinc-200 bg-white px-1.5 outline-none">
                          {opts.map(([v, l]) => (
                            <option key={v} value={v}>
                              {l}
                            </option>
                          ))}
                        </select>
                      </label>
                    ))}
                  <p className="text-[11.5px] text-zinc-400">
                    {sharedWith.length && !share ? 'Changes apply to every project in this rhythm. ' : ''}
                    {share && share !== '~own' ? 'Open work keeps its place in time: the running cycle → the running one, the next → the next. ' : ''}
                    The running cycle keeps its dates; upcoming ones move. Open work rolls into the next cycle by itself when a cycle ends.
                  </p>
                </div>
              )}
            </div>
          )}
        </div>
        <div className="flex items-center gap-2 border-t border-zinc-200 px-4 py-3">
          <span className="text-[11.5px] text-zinc-400">{project ? 'One Undo for all the changes' : `Tasks will be ${key || 'KEY'}-1, ${key || 'KEY'}-2…`}</span>
          <span className="flex-1" />
          <button type="button" onClick={onClose} className="rounded-md px-3 py-1.5 text-[13px] text-zinc-600 hover:bg-zinc-100">
            Cancel
          </button>
          <button type="button" disabled={!valid} onClick={save} data-testid="project-save" className="rounded-md bg-primary px-3 py-1.5 text-[13px] font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50">
            {project ? 'Save' : 'Create project'}
          </button>
        </div>
      </div>
    </div>
  );
}

function StatusRow({ st, count, blocked, first, last, onChange, onMove, onRemove, wip }: { st: EditStatus; count: number; blocked: string | null; first: boolean; last: boolean; onChange: (p: Partial<EditStatus>) => void; onMove: (d: -1 | 1) => void; onRemove: () => void; wip: boolean }) {
  const sortable = useSortable({ id: st.id });
  return (
    <li
      ref={(n) => sortable.setNodeRef(n)}
      style={{ transform: CSS.Translate.toString(sortable.transform), transition: sortable.transition }}
      className={cx('flex items-center gap-1.5 rounded bg-white', sortable.isDragging && 'z-10 shadow-md ring-1 ring-copper-200')}
      data-status-row={st.name}
    >
      <span {...sortable.listeners} {...sortable.attributes} className="cursor-grab text-zinc-300 hover:text-zinc-600" aria-label={`Drag ${st.name}`} title="Drag to reorder">
        <Icon.grip size={12} />
      </span>
      <CatIcon cat={st.category} size={14} />
      <input value={st.name} onChange={(e) => onChange({ name: e.target.value })} className="h-7 min-w-0 flex-1 rounded border border-zinc-200 px-2 outline-none focus:border-copper-300" aria-label="Status name" data-testid="status-name" />
      <select value={st.category} onChange={(e) => onChange({ category: e.target.value as StatusCategory })} className="h-7 rounded border border-zinc-200 bg-white px-1 text-[12px] outline-none" aria-label={`Category of ${st.name}`} data-testid="status-category">
        {CATEGORIES.map((c) => (
          <option key={c} value={c}>
            {CATEGORY_LABEL[c]}
          </option>
        ))}
      </select>
      {wip && (
        <input
          type="number"
          min={1}
          max={999}
          value={st.wipLimit ?? ''}
          placeholder="WIP"
          aria-label={`WIP limit of ${st.name}`}
          title="WIP limit — the column turns red above it (development projects)"
          data-wip-input={st.name}
          onChange={(e) => {
            const n = Number(e.target.value);
            onChange({ wipLimit: e.target.value && n > 0 ? Math.min(999, Math.round(n)) : null });
          }}
          className="h-7 w-14 rounded border border-zinc-200 px-1 text-center text-[12px] tabular-nums outline-none focus:border-copper-300"
        />
      )}
      <span className="w-8 text-right text-[11px] text-zinc-400 tabular-nums" title="Tasks in this status">
        {count || ''}
      </span>
      <button type="button" disabled={first} onClick={() => onMove(-1)} className="rounded p-0.5 text-zinc-400 hover:text-zinc-900 disabled:opacity-30" aria-label={`Move ${st.name} up`}>
        <Icon.up size={11} />
      </button>
      <button type="button" disabled={last} onClick={() => onMove(1)} className="rounded p-0.5 text-zinc-400 hover:text-zinc-900 disabled:opacity-30" aria-label={`Move ${st.name} down`}>
        <Icon.down size={11} />
      </button>
      <span title={blocked ?? `Remove ${st.name}`}>
        <button type="button" disabled={!!blocked} onClick={onRemove} className="rounded p-0.5 text-zinc-400 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-30" aria-label={`Remove ${st.name}`} data-testid="status-remove">
          <Icon.trash size={12} />
        </button>
      </span>
    </li>
  );
}

/** ⋯ in a project's header: settings, duplicate, archive / restore. */
export function ProjectMenu({ project, onSettings, onDuplicated }: { project: Project; onSettings: () => void; onDuplicated: (key: string) => void }) {
  const { actions } = useList();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const can = actions.can('tasks.project.update');
  const manages = useManages(project);
  if (!can) return null;
  const item = (label: string, icon: ReactNode, run: () => void, test: string) => (
    <button
      type="button"
      data-menu={test}
      onClick={() => {
        setAnchor(null);
        run();
      }}
      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-zinc-100"
    >
      <span className="text-zinc-400">{icon}</span> {label}
    </button>
  );
  return (
    <>
      <button type="button" onClick={(e) => setAnchor(anchor ? null : e.currentTarget)} className="rounded-md p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900" aria-label="Project menu" data-testid="project-menu">
        <Icon.more size={15} />
      </button>
      {anchor && (
        <Floating anchor={anchor} onClose={() => setAnchor(null)} width={210} testId="project-menu-popover">
          {item('Settings…', <Icon.gear size={13} />, onSettings, 'settings')}
          {actions.can('tasks.project.duplicate') && item('Duplicate', <Icon.copy size={13} />, () => actions.duplicateProject(project.id, onDuplicated), 'duplicate')}
          {manages && project.key !== 'GEN' && item(project.archived ? 'Restore from archive' : 'Archive', <Icon.archive size={13} />, () => actions.archiveProject(project.id, !project.archived), 'archive')}
        </Floating>
      )}
    </>
  );
}
