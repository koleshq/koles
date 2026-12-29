/**
 * Dev builds only (`/<space>/dev/discussion[/<id>]`): the discussion UI of the core on its own (K3, ADR 0018 §2) — for hand
 * checks and `tests/e2e/discussion.spec.ts`. Standalone discussions of the space (create one — for everyone or only me),
 * one of them open; “Fill with 1 000 messages” posts through the ordinary commands in batches of 100 (pagination).
 * A dev probe module adds client slots (ADR 0018 §7) the modules do not have yet: a menu item, a card for tasks, and a
 * card that throws (`dev:broken` in a message) to show the slot's isolation.
 * AI v1 (K5, ADR 0018 §4), minimal until the messenger's own panel (M3): “Ask AI” — a question about this discussion,
 * answered for everyone here (shared) or for me; “Catch up” — its last 50 messages; a message action “Extract tasks (AI)”
 * opens the plan confirmation. A cited message is scrolled to and outlined; a cited object opens in its module.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import {
  Icon,
  AiAnswerView,
  AiSourceBadge,
  AnswerText,
  Citations,
  Discussion,
  SlotsProvider,
  useAi,
  useAiAsk,
  useCatchup,
  useEntities,
  useEntity,
  useMe,
  useSlots,
  useStore,
  type AiCitation,
  type ClientModule,
  type DiscussionData,
} from '@koles/client';
import { useShell } from './shell.tsx';
import { usePaneAddress } from './workspace.tsx';

const FILL = 1000;
const BATCH = 100;

function DevTaskCard({ id }: { id: string }) {
  const e = useEntity<{ key?: string; category?: string }>(id);
  if (!e) return null;
  return (
    <div data-testid="dev-card" className="inline-flex max-w-md items-center gap-2 rounded-md border border-zinc-200 bg-white px-2 py-1 text-[12px]">
      <span className="font-mono text-zinc-500">{e.data.key}</span>
      <span className="truncate font-medium">{e.title}</span>
      <span className="text-zinc-400">{e.data.category}</span>
    </div>
  );
}

function BrokenCard(): never {
  throw new Error('dev: this card is broken on purpose');
}

export function DevDiscussion() {
  const id = usePaneAddress()?.segments[2]; // the tab's address (a pane is not the router's match)
  const { base } = useShell();
  const nav = useNavigate();
  const store = useStore();
  const me = useMe();
  const host = useSlots();
  const all = useEntities<DiscussionData>('core.discussion');
  const list = useMemo(() => all.filter((d) => !d.data.subjectId).toSorted((a, b) => b.data.createdAt.localeCompare(a.data.createdAt)), [all]);
  const current = list.find((d) => d.id === id);
  const [title, setTitle] = useState('');
  const [onlyMe, setOnlyMe] = useState(false);
  const [fill, setFill] = useState<string | null>(null);
  const [probe, setProbe] = useState<string | null>(null);
  const ai = useAi();
  const [panel, setPanel] = useState<'ask' | 'catchup' | null>(null);
  const [cited, setCited] = useState<string | null>(null);

  // A cited message of a discussion shown here: open that discussion, scroll to the message, outline it for a moment.
  const openCitation = useCallback(
    (c: AiCitation) => {
      const standalone = list.some((d) => d.id === c.entityId);
      if (!c.messageId || !standalone) {
        host.open(c.entityId);
        return;
      }
      if (c.entityId !== id) void nav({ href: `${base}/dev/discussion/${c.entityId}` });
      setCited(c.messageId);
    },
    [list, host, id, nav, base],
  );
  useEffect(() => {
    if (!cited) return undefined;
    let tries = 0;
    const t = setInterval(() => {
      const el = document.querySelector<HTMLElement>(`[data-testid="feed"] [data-msg="${cited}"]`);
      if (!el && ++tries < 40) return;
      clearInterval(t);
      if (!el) return;
      el.scrollIntoView({ block: 'center' });
      el.dataset.cited = 'true';
      el.style.outline = '2px solid rgb(129 140 248)';
      setTimeout(() => {
        delete el.dataset.cited;
        el.style.outline = '';
      }, 4000);
      setCited(null);
    }, 50);
    return () => clearInterval(t);
  }, [cited]);

  const dev = useMemo<ClientModule>(
    () => ({
      name: 'dev',
      title: 'Dev probe',
      icon: 'code',
      View: () => null,
      predictors: {},
      slots: {
        messageActions: (m) => [
          { id: 'show-id', title: 'Dev: show message id', icon: 'search' as const, run: () => setProbe(m.id) },
          ...(ai ? [{ id: 'ai-extract', title: 'Extract tasks (AI)', icon: 'ai' as const, run: () => ai.plan(m.body || 'extract', { intent: 'extract', sources: [m.id] }) }] : []),
        ],
        cards: { 'tasks.task': DevTaskCard, 'core.discussion': BrokenCard },
        linkify: [{ pattern: /\bdev:broken\b/, resolve: () => id ?? null }],
      },
    }),
    [id, ai],
  );
  // the probe first: its cards win over the enabled modules' (tasks draws its own task card since M2)
  const modules = useMemo(() => [dev, ...host.modules], [host.modules, dev]);

  const open = (d: string) => void nav({ href: `${base}/dev/discussion/${d}` });
  const create = () => {
    const name = title.trim();
    if (!name) return;
    const d = crypto.randomUUID();
    store.run('core.discussion.create', { id: d, title: name, audience: onlyMe ? [me.account.id] : null });
    setTitle('');
    open(d);
  };
  const fillWith = async () => {
    if (!current) return;
    const t0 = Date.now();
    for (let i = 0; i < FILL; i += BATCH) {
      setFill(`${i} / ${FILL}…`);
      const steps = Array.from({ length: Math.min(BATCH, FILL - i) }, (_, j) => ({
        command: 'core.message.post',
        input: { id: crypto.randomUUID(), discussionId: current.id, body: `Seed message #${i + j + 1} — ${['status update', 'a question', 'notes from the call', 'a quick idea'][(i + j) % 4]}` },
      }));
      try {
        await store.runBatch(steps);
      } catch (e) {
        setFill(`failed at ${i}: ${(e as Error).message}`);
        return;
      }
    }
    setFill(`${FILL} messages in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  };

  return (
    <div className="flex h-full min-h-0">
      <aside className="flex w-60 shrink-0 flex-col border-r border-zinc-200 bg-zinc-50/60">
        <div className="border-b border-zinc-200 p-2">
          <div className="mb-1 text-[11px] font-medium text-zinc-500">New discussion</div>
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && create()}
            placeholder="Title"
            data-testid="dev-discussion-title"
            className="w-full rounded border border-zinc-300 bg-white px-2 py-1 text-[13px] outline-none focus:border-copper-400"
          />
          <label className="mt-1 flex items-center gap-1.5 text-[12px] text-zinc-600">
            <input type="checkbox" checked={onlyMe} onChange={(e) => setOnlyMe(e.target.checked)} data-testid="dev-discussion-only-me" /> Only me
          </label>
          <button type="button" onClick={create} data-testid="dev-discussion-create" className="mt-1 w-full rounded bg-primary px-2 py-1 text-[12.5px] font-medium text-on-primary hover:bg-primary-hover">
            Create
          </button>
        </div>
        <nav className="min-h-0 flex-1 overflow-y-auto p-1" data-testid="dev-discussions">
          {list.map((d) => (
            <button
              key={d.id}
              type="button"
              onClick={() => open(d.id)}
              data-testid="dev-discussion-item"
              className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] ${d.id === id ? 'bg-copper-50 text-copper-800' : 'hover:bg-zinc-100'}`}
            >
              <span className="min-w-0 flex-1 truncate">{d.title}</span>
              {d.data.audience && <span title="Only its audience sees it"><Icon name="lock" size={12} /></span>}
              <span className="text-[11px] text-zinc-400 tabular-nums">{d.data.messageCount}</span>
            </button>
          ))}
          {!list.length && <div className="p-2 text-[12px] text-zinc-400">No discussions yet.</div>}
        </nav>
      </aside>
      <section className="min-w-0 flex-1">
        {current ? (
          <SlotsProvider modules={modules} open={host.open} href={host.href}>
            <Discussion
              key={current.id}
              discussionId={current.id}
              header={
                <>
                <div className="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-200 px-4">
                  <span className="truncate text-[14px] font-semibold whitespace-nowrap" data-testid="dev-discussion-heading">
                    {current.title}
                  </span>
                  <span className="truncate text-[12px] whitespace-nowrap text-zinc-400">{current.data.audience ? `${current.data.audience.length} can see it` : 'Everyone in the space'}</span>
                  <span className="flex-1" />
                  {probe && (
                    <output data-testid="dev-probe" className="font-mono text-[11px] text-zinc-500">
                      {probe}
                    </output>
                  )}
                  {fill && (
                    <span data-testid="dev-fill-status" className="text-[12px] text-zinc-500">
                      {fill}
                    </span>
                  )}
                  {ai && <><button type="button" onClick={() => setPanel(panel === 'ask' ? null : 'ask')} data-testid="dev-ai-ask" aria-pressed={panel === 'ask'} className="shrink-0 rounded border border-copper-300 px-2 py-0.5 text-[12px] whitespace-nowrap text-copper-700 hover:bg-copper-50">
                    <Icon name="ai" size={12} /> Ask AI about this discussion
                  </button>
                  <button type="button" onClick={() => setPanel(panel === 'catchup' ? null : 'catchup')} data-testid="dev-ai-catchup" aria-pressed={panel === 'catchup'} className="shrink-0 rounded border border-copper-300 px-2 py-0.5 text-[12px] whitespace-nowrap text-copper-700 hover:bg-copper-50">
                    <Icon name="ai" size={12} /> Catch up
                  </button></>}
                  <button type="button" onClick={() => void fillWith()} data-testid="dev-fill" className="shrink-0 rounded border border-zinc-300 px-2 py-0.5 text-[12px] whitespace-nowrap hover:bg-zinc-100">
                    Fill with 1 000 messages
                  </button>
                </div>
                {panel && <DevAiPanel key={`${current.id}:${panel}`} kind={panel} discussionId={current.id} onOpen={openCitation} onClose={() => setPanel(null)} />}
                </>
              }

            />
          </SlotsProvider>
        ) : (
          <div className="flex h-full items-center justify-center text-[13px] text-zinc-400" data-testid="dev-discussion-none">
            {id ? 'This discussion is not available.' : 'Pick or create a discussion.'}
          </div>
        )}
      </section>
    </div>
  );
}

/** The minimal AI panel of the dev screen: a question (shared or personal) or the catch-up, with sources that open. */
function DevAiPanel({ kind, discussionId, onOpen, onClose }: { kind: 'ask' | 'catchup'; discussionId: string; onOpen: (c: AiCitation) => void; onClose: () => void }) {
  const ask = useAiAsk();
  const catchup = useCatchup(discussionId, { limit: 50, auto: kind === 'catchup' });
  const [question, setQuestion] = useState('');
  const [shared, setShared] = useState(true);
  const submit = () => void ask.ask(question, { scope: discussionId, shared });
  const error = kind === 'ask' ? ask.error : catchup.error;
  return (
    <div data-testid="dev-ai-panel" data-kind={kind} className="max-h-[45vh] shrink-0 overflow-y-auto border-b border-zinc-200 bg-copper-50/30 px-4 py-2">
      {kind === 'ask' && (
        <div className="flex items-center gap-2">
          <input
            autoFocus
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submit();
              if (e.key === 'Escape') onClose();
            }}
            placeholder="Ask about this discussion…"
            data-testid="dev-ai-question"
            className="min-w-0 flex-1 rounded border border-zinc-300 bg-white px-2 py-1 text-[13px] outline-none focus:border-copper-400"
          />
          <label className="flex items-center gap-1 text-[12px] whitespace-nowrap text-zinc-600">
            <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} data-testid="dev-ai-shared" /> For everyone here
          </label>
          <button type="button" onClick={submit} disabled={!question.trim() || ask.busy} data-testid="dev-ai-submit" className="rounded bg-primary px-2 py-1 text-[12px] font-medium text-on-primary disabled:opacity-50">
            Ask
          </button>
        </div>
      )}
      {(kind === 'ask' ? ask.busy : catchup.busy) && <div className="py-1 text-[12px] text-zinc-400"><Icon name="ai" size={12} /> thinking…</div>}
      {error && (
        <div data-testid="dev-ai-error" className="py-1 text-[12px] text-red-600">
          {error}
        </div>
      )}
      {kind === 'ask' && ask.answer && (
        <div className="pt-2">
          <AiAnswerView answer={ask.answer} onOpen={onOpen} />
        </div>
      )}
      {kind === 'catchup' && catchup.catchup && (
        <div data-testid="dev-catchup" className="pt-1">
          <div className="mb-1">
            <AiSourceBadge source={catchup.catchup.source} model={catchup.catchup.model} />
          </div>
          <AnswerText text={catchup.catchup.summary} citations={catchup.catchup.citations} onOpen={onOpen} />
          <Citations citations={catchup.catchup.citations} onOpen={onOpen} />
        </div>
      )}
    </div>
  );
}
