/**
 * Decisions in the browser (ADR 0010, plan § M2; prototype `views/DecisionsView.tsx`, `ObjectCard#DecisionCard`,
 * `store.confirmExtraction`): the log of a channel, of a project or of every decision the person sees — the decision, who,
 * when, active / superseded (with a link to its replacement), its source message —, filtered Active / Superseded; the
 * “Record decision” form (a message's menu, the log, a supersede) and the edit form, drawn by the module's background
 * over any screen; the `messageActions` item and the `linkify` rule (`D-3` in a text is a link to that decision).
 *
 * Every write is one command with the shared Undo toast. A decision's project is a relation of the graph
 * (`messenger.decision_project`); the projects offered are the `tasks.project` objects the person sees — read from the store
 * by type, never imported.
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react';
import {
  Icon,
  Avatar,
  RichText,
  excerpt,
  useAiEnabled,
  useEntities,
  useMe,
  useModulePath,
  usePeople,
  useRelations,
  useStore,
  useToasts,
  useUndoToast,
  type LinkifyRule,
  type MessageActionsSlot,
  type MessageData,
} from '@koles/client';
import { DECISION, DECISION_KEY, DECISION_PROJECT, DECISION_TEXT_MAX, type DecisionData } from '../shared.ts';
import { decisionIn, sentences } from '../domain/suggest.ts';
import { channelName, decisionsPath, useChannels } from './model.ts';
import { Dialog } from './new-channel.tsx';
import { dataOf, snap } from './snapshot.ts';

export type Decision = DecisionData & { id: string };

/** Every decision the person sees, newest first. */
export function useDecisions(): Decision[] {
  const list = useEntities<DecisionData>(DECISION);
  return useMemo(() => list.map((e) => ({ ...snap(e).data, id: e.id })).toSorted((a, b) => b.number - a.number), [list]);
}

/** The projects the person sees (the tasks module's objects, by their type in the graph), oldest first — for the pickers. */
export const PROJECT_TYPE = 'tasks.project';
export function useProjects(): Array<{ id: string; name: string; key: string }> {
  const list = useEntities<{ name?: string; key?: string; archived?: boolean; createdAt?: string }>(PROJECT_TYPE);
  return useMemo(
    () =>
      list
        .filter((e) => !e.data.archived)
        .toSorted((a, b) => (a.data.createdAt ?? '').localeCompare(b.data.createdAt ?? ''))
        .map((e) => ({ id: e.id, name: e.data.name ?? e.title, key: e.data.key ?? '' })),
    [list],
  );
}

const shortDate = (iso: string) =>
  Number.isNaN(Date.parse(iso)) ? '—' : new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: new Date(iso).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });

/** What a message says was decided (the extraction's rule), else its first sentence — the form's first draft. */
export function draftText(body: string): string {
  return (decisionIn(body) ?? sentences(body)[0] ?? '').slice(0, DECISION_TEXT_MAX);
}

/* ------------------------------------------------------------------ the form, drawn over any screen */

export interface DecisionDraft {
  sourceMessageId?: string;
  channelId?: string;
  supersedes?: string;
  text?: string;
  decidedBy?: string[];
  projectId?: string | null;
}
export type DecisionRequest = { mode: 'record'; draft: DecisionDraft } | { mode: 'edit'; id: string };

let current: { request: DecisionRequest | null; n: number } = { request: null, n: 0 };
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
/** Opens the decision form (a message's menu lives in any module's screen: the messenger's background draws it). */
export const decisionRequest = {
  open(request: DecisionRequest) {
    current = { request, n: current.n + 1 };
    for (const l of listeners) l();
  },
  close() {
    if (!current.request) return;
    current = { request: null, n: current.n + 1 };
    for (const l of listeners) l();
  },
  use() {
    return useSyncExternalStore(subscribe, () => current);
  },
};

/** The `messageActions` item: “Record decision” — not in a read-only conversation (an archived channel). */
export const decisionActions: MessageActionsSlot = (m, ctx) => {
  const disc = m.discussionId ? (ctx.store.visible().get(m.discussionId)?.data as { readOnly?: boolean; archived?: boolean } | undefined) : undefined;
  if (m.deleted || disc?.readOnly || disc?.archived) return [];
  return [
    {
      id: 'record-decision',
      title: 'Record decision',
      icon: 'decision',
      command: 'messenger.decision.record',
      run: () => decisionRequest.open({ mode: 'record', draft: { sourceMessageId: m.id, decidedBy: m.authorName ? [] : [m.authorId], text: draftText(m.body) } }),
    },
  ];
};

/** `D-3` in a text → that decision, when the reader sees it (else it stays text). */
export const decisionKeys: LinkifyRule = {
  pattern: DECISION_KEY,
  resolve: (key, ctx) => ctx.entities(DECISION).find((e) => dataOf<DecisionData>(e).key === key)?.id ?? null,
};

export interface DecisionValue {
  text: string;
  decidedBy: string[];
  projectId: string | null;
}

/** The fields of a decision: what was decided, who decided (one or several), its project. */
export function DecisionFields({ value, onChange }: { value: DecisionValue; onChange: (v: DecisionValue) => void }) {
  const people = usePeople();
  const projects = useProjects();
  return (
    <div className="flex flex-col gap-3 text-[13px]">
      <label className="flex flex-col gap-1">
        <span className="text-[11.5px] font-medium text-zinc-500">Decision</span>
        <textarea
          // oxlint-disable-next-line jsx-a11y/no-autofocus -- the form opens to be filled
          autoFocus
          rows={2}
          value={value.text}
          maxLength={DECISION_TEXT_MAX}
          onChange={(e) => onChange({ ...value, text: e.target.value })}
          className="w-full resize-none rounded-md border border-zinc-200 px-2 py-1.5 outline-none focus:border-copper-400"
          data-testid="decision-text"
        />
      </label>
      <div className="flex flex-col gap-1">
        <span className="text-[11.5px] font-medium text-zinc-500">Decided by</span>
        <div className="flex flex-wrap gap-1.5" data-testid="decision-by">
          {people.list.map((p) => {
            const on = value.decidedBy.includes(p.id);
            return (
              <button
                key={p.id}
                type="button"
                aria-pressed={on}
                onClick={() => onChange({ ...value, decidedBy: on ? value.decidedBy.filter((x) => x !== p.id) : [...value.decidedBy, p.id] })}
                className={`inline-flex h-6 items-center gap-1.5 rounded-full border px-2 text-[12px] ${on ? 'border-copper-300 bg-copper-50 text-copper-800' : 'border-zinc-200 text-zinc-500 hover:bg-zinc-50'}`}
                data-testid="decision-by-person"
                data-person={p.id}
              >
                <Avatar id={p.id} name={p.name} size={14} />
                {p.name}
              </button>
            );
          })}
        </div>
      </div>
      {projects.length > 0 && (
        <label className="flex flex-col gap-1">
          <span className="text-[11.5px] font-medium text-zinc-500">Project log</span>
          <select value={value.projectId ?? ''} onChange={(e) => onChange({ ...value, projectId: e.target.value || null })} className="h-7 rounded-md border border-zinc-200 px-1.5 outline-none" data-testid="decision-project">
            <option value="">No project</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}

/** Mounted by the module's background: the form the menu, the log or a card asked for. */
export function DecisionDialogHost() {
  const { request, n } = decisionRequest.use();
  if (!request) return null;
  return <DecisionDialog key={n} request={request} onClose={() => decisionRequest.close()} />;
}

function DecisionDialog({ request, onClose }: { request: DecisionRequest; onClose: () => void }) {
  const store = useStore();
  const me = useMe();
  const undo = useUndoToast();
  const toasts = useToasts();
  const people = usePeople();
  const found = request.mode === 'edit' ? store.visible().get(request.id) : undefined;
  const editing = found ? (snap(found) as unknown as { data: DecisionData }) : undefined;
  const draft = request.mode === 'record' ? request.draft : {};
  const source = draft.sourceMessageId ? (store.visible().get(draft.sourceMessageId)?.data as MessageData | undefined) : undefined;
  const was = draft.supersedes ? store.visible().get(draft.supersedes) : undefined;
  const replaced = was ? dataOf<DecisionData>(was) : undefined;
  const [value, setValue] = useState<DecisionValue>(() =>
    editing
      ? { text: editing.data.text, decidedBy: editing.data.decidedBy, projectId: editing.data.projectId }
      : { text: draft.text ?? '', decidedBy: draft.decidedBy ?? [me.account.id], projectId: draft.projectId ?? replaced?.projectId ?? null },
  );
  const [error, setError] = useState<string | null>(null);
  if (request.mode === 'edit' && !editing) return null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const text = value.text.trim();
    if (!text) return setError('Say what was decided.');
    if (!value.decidedBy.length) return setError('Pick who decided.');
    const step =
      request.mode === 'edit'
        ? { command: 'messenger.decision.update', input: { id: request.id, text, decidedBy: value.decidedBy, projectId: value.projectId } }
        : {
            command: 'messenger.decision.record',
            input: {
              id: crypto.randomUUID(),
              text,
              decidedBy: value.decidedBy,
              ...(value.projectId ? { projectId: value.projectId } : {}),
              ...(draft.sourceMessageId ? { sourceMessageId: draft.sourceMessageId } : {}),
              ...(draft.channelId && !draft.sourceMessageId ? { channelId: draft.channelId } : {}),
              ...(draft.supersedes ? { supersedes: draft.supersedes } : {}),
            },
          };
    const h = store.runBatch([step]);
    const label = request.mode === 'edit' ? 'Changed the decision' : `Recorded decision “${excerpt(text, 40)}”`;
    if (undo) undo.show(h.txId, label, h);
    h.catch((err: unknown) => toasts?.show({ id: `decision:${h.txId}`, text: `Not recorded: ${(err as Error).message}` }));
    onClose();
  };

  return (
    <Dialog title={request.mode === 'edit' ? `Edit ${editing!.data.key}` : replaced ? `Supersede ${replaced.key}` : 'Record decision'} onClose={onClose} testId="decision-dialog">
      <form onSubmit={submit} className="flex flex-col gap-3">
        {replaced && (
          <div className="rounded-md bg-zinc-50 px-2 py-1.5 text-[12px] text-zinc-600" data-testid="decision-replaces">
            Replaces <span className="font-mono">{replaced.key}</span>: <span className="line-through">{excerpt(replaced.text, 90)}</span>
          </div>
        )}
        <DecisionFields value={value} onChange={setValue} />
        {source && (
          <div className="rounded-md bg-zinc-50 px-2 py-1.5 text-[11.5px] text-zinc-500" data-testid="decision-source">
            <span className="font-medium">Source:</span> {people.author(source)} — “{excerpt(source.body, 90)}”
          </div>
        )}
        {error && <div className="text-[12px] text-red-600">{error}</div>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-md px-2.5 py-1 text-[12.5px] hover:bg-zinc-100">
            Cancel
          </button>
          <button type="submit" className="rounded-md bg-primary px-3 py-1 text-[12.5px] font-medium text-on-primary hover:bg-primary-hover" data-testid="decision-save">
            {request.mode === 'edit' ? 'Save' : 'Record'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ the log */

type Filter = 'all' | 'active' | 'superseded';

/** The status pill of a decision. */
export function StatusPill({ status }: { status: DecisionData['status'] }) {
  return (
    <span className={`rounded px-1.5 py-px text-[11px] font-medium ${status === 'active' ? 'bg-copper-50 text-copper-700' : 'bg-zinc-100 text-zinc-500'}`} data-testid="decision-status">
      {status === 'active' ? 'Active' : 'Superseded'}
    </span>
  );
}

export function DecisionsScreen({ channelId, projectId, focus }: { channelId?: string; projectId?: string; focus?: string }) {
  const path = useModulePath();
  const me = useMe();
  const ai = useAiEnabled();
  const all = useDecisions();
  const channels = useChannels();
  const projects = useProjects();
  const inProject = useRelations(projectId ?? null, DECISION_PROJECT);
  const [filter, setFilter] = useState<Filter>('all');
  const channel = channelId ? channels.byId.get(channelId) : undefined;
  const project = projectId ? projects.find((p) => p.id === projectId) : undefined;
  const scoped = useMemo(() => {
    if (channelId) return all.filter((d) => d.channelId === channelId);
    if (projectId) {
      const ids = new Set(inProject.filter((r) => r.toId === projectId).map((r) => r.fromId));
      return all.filter((d) => ids.has(d.id));
    }
    return all;
  }, [all, channelId, projectId, inProject]);
  const list = scoped.filter((d) => filter === 'all' || d.status === filter);
  const count = (f: Filter) => scoped.filter((d) => f === 'all' || d.status === f).length;
  const byId = useMemo(() => new Map(all.map((d) => [d.id, d])), [all]);
  const canRecord = me.commands.some((c) => c.name === 'messenger.decision.record');
  const canChange = me.commands.some((c) => c.name === 'messenger.decision.update');
  // scopes to switch to: the channels and projects that have decisions
  const scopes = useMemo(() => {
    const ch = [...new Set(all.flatMap((d) => (d.channelId ? [d.channelId] : [])))].flatMap((id) => channels.byId.get(id) ?? []);
    const pr = projects.filter((p) => all.some((d) => d.projectId === p.id) || p.id === projectId);
    return { channels: ch, projects: pr };
  }, [all, channels.byId, projects, projectId]);
  const scopeValue = channelId ? `c:${channelId}` : projectId ? `p:${projectId}` : '';
  const scopeTitle = channel ? channelName(channel, me) : project ? project.name : 'Every decision you can see';

  const rows = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focus) return;
    const el = rows.current?.querySelector<HTMLElement>(`[data-decision="${focus}"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'center' });
    el.animate?.([{ backgroundColor: '#fef3c7' }, { backgroundColor: 'rgba(254, 243, 199, 0)' }], { duration: 1800, easing: 'ease-out' });
  }, [focus, list.length]);

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="decisions" data-scope={scopeValue || 'all'}>
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-zinc-200 px-4">
        <Icon name="decision" size={16} className="text-zinc-400" />
        <span className="text-[14px] font-semibold">Decisions</span>
        <select
          value={scopeValue}
          onChange={(e) => {
            const v = e.target.value;
            path.navigate(decisionsPath(v.startsWith('c:') ? { channel: v.slice(2) } : v.startsWith('p:') ? { project: v.slice(2) } : {}));
          }}
          aria-label="Whose decisions"
          className="h-7 max-w-[240px] rounded-md border border-zinc-200 px-1.5 text-[12.5px] text-zinc-600 outline-none"
          data-testid="decisions-scope"
        >
          <option value="">All</option>
          {channel && !scopes.channels.some((c) => c.id === channel.id) && <option value={`c:${channel.id}`}>{channelName(channel, me)}</option>}
          {scopes.channels.map((c) => (
            <option key={c.id} value={`c:${c.id}`}>
              {channelName(c, me)}
            </option>
          ))}
          {scopes.projects.map((p) => (
            <option key={p.id} value={`p:${p.id}`}>
              Project · {p.name}
            </option>
          ))}
        </select>
        <span className="flex-1" />
        <div className="flex rounded-md border border-zinc-200 p-0.5" role="group" aria-label="Status">
          {(['all', 'active', 'superseded'] as const).map((f) => (
            <button
              key={f}
              type="button"
              aria-pressed={filter === f}
              onClick={() => setFilter(f)}
              className={`h-6 rounded px-2 text-[12px] ${filter === f ? 'bg-zinc-100 font-medium text-zinc-900' : 'text-zinc-500 hover:text-zinc-900'}`}
              data-testid={`decisions-filter-${f}`}
            >
              {f === 'all' ? 'All' : f === 'active' ? 'Active' : 'Superseded'} <span className="text-zinc-400 tabular-nums">{count(f)}</span>
            </button>
          ))}
        </div>
        {channel && canRecord && !channel.archived && (
          <button type="button" onClick={() => decisionRequest.open({ mode: 'record', draft: { channelId: channel.id } })} className="h-7 rounded-md bg-primary px-2.5 text-[12.5px] font-medium text-on-primary hover:bg-primary-hover" data-testid="decisions-record">
            Record decision
          </button>
        )}
      </div>
      <div className="px-4 pt-2 text-[12px] text-zinc-500" data-testid="decisions-title">
        {scopeTitle}
      </div>
      <div ref={rows} className="min-h-0 flex-1 overflow-y-auto">
        {list.length === 0 ? (
          <div className="p-10 text-center text-[13px] text-zinc-500" data-testid="decisions-empty">
            {scoped.length ? 'Nothing with this status.' : `No decisions yet. Record one from a message’s menu (More → Record decision)${ai ? ' or accept the AI’s “Looks like a decision”' : ''}.`}
          </div>
        ) : (
          <div className="mx-auto max-w-[920px] px-4 py-2">
            <div className="grid grid-cols-[64px_1fr_150px_80px_28px] gap-3 border-b border-zinc-200 px-2 pb-1.5 text-[11px] font-medium tracking-wide text-zinc-400 uppercase">
              <span>ID</span>
              <span>Decision</span>
              <span>By</span>
              <span>When</span>
              <span />
            </div>
            {list.map((d) => {
              // an archived channel's decisions are read (ADR 0019 §2): no change, no replacement there
              const writable = !(d.channelId && channels.byId.get(d.channelId)?.archived);
              return <DecisionRow key={d.id} d={d} byId={byId} showWhere={!channelId} canChange={canChange && writable} canRecord={canRecord && writable} scope={scoped} />;
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function DecisionRow({ d, byId, showWhere, canChange, canRecord, scope }: { d: Decision; byId: Map<string, Decision>; showWhere: boolean; canChange: boolean; canRecord: boolean; scope: readonly Decision[] }) {
  const path = useModulePath();
  const me = useMe();
  const people = usePeople();
  const channels = useChannels();
  const store = useStore();
  const undo = useUndoToast();
  const [menu, setMenu] = useState<'menu' | 'pick' | null>(null);
  const by = byId.get(d.supersededBy ?? '');
  const where = d.channelId ? channels.byId.get(d.channelId) : undefined;
  const others = scope.filter((x) => x.id !== d.id && x.status === 'active' && x.number > d.number);
  const supersede = (byId2: string) => {
    const h = store.runBatch([{ command: 'messenger.decision.supersede', input: { id: d.id, byId: byId2 } }]);
    if (undo) undo.show(h.txId, `${d.key} superseded`, h);
    setMenu(null);
  };
  return (
    <div className="grid grid-cols-[64px_1fr_150px_80px_28px] items-start gap-3 border-b border-zinc-100 px-2 py-2.5 hover:bg-zinc-50" data-testid="decision-row" data-decision={d.id} data-status={d.status}>
      <span className="pt-0.5 font-mono text-[11.5px] text-zinc-500" data-testid="decision-key">
        {d.key}
      </span>
      <div className="min-w-0">
        <div className={`text-[13.5px] font-medium ${d.status === 'superseded' ? 'text-zinc-400 line-through' : ''}`} data-testid="decision-text-view">
          <RichText text={d.text} />
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-[12px]">
          <StatusPill status={d.status} />
          {by && (
            <button type="button" className="text-zinc-500 hover:text-zinc-900 hover:underline" onClick={() => path.navigate(decisionsPath({ channel: by.channelId, d: by.id }))} data-testid="decision-superseded-by">
              by <span className="font-mono">{by.key}</span>
            </button>
          )}
          {showWhere && where && <span className="text-zinc-400">{channelName(where, me)}</span>}
          {d.sourceMessageId && (
            <button type="button" className="text-copper-700 hover:underline" onClick={() => path.navigate(`go/${d.sourceMessageId}`)} data-testid="decision-source-link">
              Source <Icon name="arrowOut" size={12} />
            </button>
          )}
        </div>
      </div>
      <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-[12.5px]">
        {d.decidedBy.map((id) => (
          <span key={id} className="inline-flex items-center gap-1">
            <Avatar id={id} name={people.name(id)} size={16} /> <span className="truncate">{people.name(id).split(' ')[0]}</span>
          </span>
        ))}
      </span>
      <span className="text-[12.5px] text-zinc-500">{shortDate(d.decidedAt)}</span>
      <span className="relative">
        {(canChange || canRecord) && (
          <button type="button" aria-label="Decision actions" onClick={() => setMenu(menu ? null : 'menu')} className="flex h-6 w-6 items-center justify-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800" data-testid="decision-menu">
            <Icon name="more" size={16} />
          </button>
        )}
        {menu === 'menu' && (
          <Popover onClose={() => setMenu(null)}>
            {canChange && (
              <MenuItem testId="decision-edit" onClick={() => {
                  setMenu(null);
                  decisionRequest.open({ mode: 'edit', id: d.id });
                }}>
                Edit
              </MenuItem>
            )}
            {canRecord && d.status === 'active' && (
              <MenuItem testId="decision-supersede-new" onClick={() => {
                  setMenu(null);
                  decisionRequest.open({ mode: 'record', draft: { supersedes: d.id, channelId: d.channelId ?? undefined, text: d.text, decidedBy: [me.account.id] } });
                }}>
                Supersede with a new decision…
              </MenuItem>
            )}
            {canChange && d.status === 'active' && others.length > 0 && (
              <MenuItem testId="decision-supersede-by" onClick={() => setMenu('pick')}>
                Mark superseded by…
              </MenuItem>
            )}
          </Popover>
        )}
        {menu === 'pick' && (
          <Popover onClose={() => setMenu(null)} wide>
            <div className="px-2 py-1 text-[11px] font-medium text-zinc-400">Superseded by</div>
            {others.map((o) => (
              <MenuItem key={o.id} testId="decision-pick" onClick={() => supersede(o.id)}>
                <span className="font-mono text-[11px] text-zinc-500">{o.key}</span> <span className="truncate">{o.text}</span>
              </MenuItem>
            ))}
          </Popover>
        )}
      </span>
    </div>
  );
}

function Popover({ onClose, wide, children }: { onClose: () => void; wide?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && onClose();
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [onClose]);
  return (
    <div ref={ref} role="menu" onKeyDown={(e) => e.key === 'Escape' && onClose()} className={`absolute top-7 right-0 z-30 rounded-lg border border-zinc-200 bg-white p-1 text-left shadow-lg ${wide ? 'w-80' : 'w-60'}`}>
      {children}
    </div>
  );
}

function MenuItem({ onClick, testId, children }: { onClick: () => void; testId: string; children: ReactNode }) {
  return (
    <button type="button" role="menuitem" onClick={onClick} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-zinc-800 hover:bg-zinc-100" data-testid={testId}>
      {children}
    </button>
  );
}
