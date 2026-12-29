/**
 * Draft with confirmation (ADR 0016 §4, [[ai-layer]] guardrail 2). Three calls, none of which trusts the one before:
 *
 *   plan    request → context (caller's rights) → provider → PLAN: steps `{command, input, summary}`, ≤ 20.
 *           Writes nothing and stores nothing; the `runId` only attributes a later apply.
 *   apply   the steps the person kept → every command is re-validated and re-checked against the caller's CURRENT
 *           tools/role, then the whole plan runs as ONE command transaction (`Kernel.executeBatch`), audited
 *           `source=ai` with `{runId, provider, model}`.
 *   undo    the command transaction as one operation (`Kernel.undo`), conflicts reported.
 *
 * `suggest` is the inline assistant: text in → text out, nothing written (the field saves it with an ordinary command).
 */
import { randomUUID } from 'node:crypto';
import { KolesError, type BatchResult, type Kernel } from '../kernel.ts';
import { actionsOf, type Role } from '../manifest.ts';
import type { ManifestJson } from '../export.ts';
import { AI_LIMITS, buildContext, type AiLimits } from './context.ts';
import { groupActions } from '../fields.ts';
import { loadSources } from './extract.ts';
import type { AiContext, AiIntent, AiProvider, AiSuggestAction, AiTool, AiUsage } from './providers.ts';

/**
 * Tools = commands of the ENABLED modules the caller's ROLE (or group, ADR 0018 §6) may run (manifest permissions), minus those a module keeps
 * away from AI (`ai: false`) and system commands (ADR 0017 §1: run only by the system actor). Without `enabled`/`role` — every AI command of every manifest (docs, OpenAPI checks).
 */
export function toolsFrom(manifests: ManifestJson[], enabled?: ReadonlySet<string>, role?: Role, byGroups?: ReadonlyMap<string, readonly string[]>): AiTool[] {
  return manifests
    .filter((m) => !enabled || enabled.has(m.name))
    .flatMap((m) =>
      Object.entries(m.commands)
        .filter(([, c]) => c.ai && !c.system && (!role || actionsOf(m.permissions.roles, role).includes(c.action) || !!byGroups?.get(m.name)?.includes(c.action)))
        .map(([name, c]) => ({ name: name.replaceAll('.', '__'), command: name, description: c.description, input_schema: c.input as Record<string, unknown> })),
    );
}

/** The caller's tools in a space, as of now. */
export async function toolsFor(k: Kernel, tenantId: string, actorId: string): Promise<{ tools: AiTool[]; role: Role }> {
  const { enabled, role, byGroups } = await k.db.tx(tenantId, actorId, async (tx) => {
    const r = await k.roleOf(tx, actorId);
    if (!r) throw new KolesError('forbidden', 'not a member of this space');
    const on = await k.enabledModules(tx);
    // a group's actions add to the role's (ADR 0018 §6)
    const groups = new Map<string, string[]>();
    for (const m of on) groups.set(m, await groupActions(k, tx, m, actorId, r));
    return { enabled: on, role: r, byGroups: groups };
  });
  await k.licenseFor(enabled);
  const tools = toolsFrom(k.manifests(), enabled, role, byGroups);
  // ADR 0025: a paid module without a license takes no commands, so AI is not offered them
  return { tools: tools.filter((t) => k.writable(t.command.split('.')[0]!, t.command)), role };
}

export interface PlanStep {
  command: string;
  input: Record<string, unknown>;
  /** One line for the confirmation screen. */
  summary: string;
}

export interface Plan {
  /** Attribution id of this plan; apply passes it back. Nothing is stored under it until then. */
  runId: string;
  provider: string;
  model: string;
  message: string;
  steps: PlanStep[];
  /** The provider proposed more than `maxSteps`; the rest was cut. */
  truncated: boolean;
  /** Proposed calls that were dropped before the person saw them: not the caller's tool, or invalid input. */
  dropped: Array<{ command: string; reason: string }>;
  usage: AiUsage;
  context: { focus: number; candidates: number; tokens: number; truncated: boolean };
}

export interface PlanRequest {
  tenantId: string;
  actorId: string;
  text: string;
  focus?: string[];
  intent?: AiIntent;
  /** `extract`: the messages to extract from (ADR 0018 §4); `text`, when given, is a selection inside the single one. */
  sources?: string[];
  /** The caller's calendar day; default: the server's. */
  today?: string;
}

const serverToday = () => new Date().toISOString().slice(0, 10);

export async function planFor(k: Kernel, ai: AiProvider, req: PlanRequest, limits: AiLimits = AI_LIMITS): Promise<Plan> {
  let text = req.text.trim();
  const intent = req.intent ?? 'auto';
  if (req.sources?.length && intent !== 'extract') throw new KolesError('bad_input', 'sources go with intent: extract');
  // Extraction reads its messages whole, in the caller's rights; their objects join the focus (the project new tasks go into).
  let sources = intent === 'extract' && req.sources?.length ? await loadSources(k, req.tenantId, req.actorId, req.sources) : undefined;
  if (sources) {
    const selection = sources.length === 1 && text && sources[0]!.body.includes(text);
    if (selection) sources = [{ ...sources[0]!, body: text }];
    text = sources.map((m) => m.body).join('\n\n');
  }
  if (!text) throw new KolesError('bad_input', intent === 'extract' ? 'say what to extract from: messages or a text' : 'say what to do');
  const { tools } = await toolsFor(k, req.tenantId, req.actorId);
  const focus = [...(req.focus ?? []), ...(sources ?? []).map((m) => m.subjectId ?? m.discussionId)];
  const context = await buildContext(k, { tenantId: req.tenantId, actorId: req.actorId, text, focus, today: req.today ?? serverToday() }, limits);
  const out = await ai.plan({ text, intent, tools, context, ...(sources && { sources }) });

  const dropped: Plan['dropped'] = [];
  const valid: PlanStep[] = [];
  for (const s of out.steps) {
    const tool = tools.find((t) => t.command === s.command);
    if (!tool) {
      dropped.push({ command: s.command, reason: 'not available to you' });
      continue;
    }
    const v = k.validate(s.command, s.input);
    if (!v.ok) {
      dropped.push({ command: s.command, reason: v.error.message });
      continue;
    }
    valid.push({ command: s.command, input: s.input, summary: s.summary?.trim() || summarize(s.command, s.input, context) });
  }
  const truncated = valid.length > limits.maxSteps;
  const steps = valid.slice(0, limits.maxSteps);
  let message = out.message;
  if (truncated) message = `${message ? `${message} ` : ''}The plan had ${valid.length} steps; only the first ${limits.maxSteps} are shown — ask for the rest separately.`;
  if (dropped.length) message = `${message ? `${message} ` : ''}${dropped.length} proposed ${dropped.length === 1 ? 'call was' : 'calls were'} dropped.`;
  return {
    runId: randomUUID(),
    provider: ai.name,
    model: ai.model,
    message,
    steps,
    truncated,
    dropped,
    usage: out.usage,
    context: { focus: context.focus.length, candidates: context.candidates.length, tokens: context.tokens, truncated: context.truncated },
  };
}

/** A human line for a step: “Create task “Call the bank” · due 2026-09-29”. Generic over commands. */
export function summarize(command: string, input: Record<string, unknown>, ctx?: Pick<AiContext, 'focus' | 'candidates' | 'members'>): string {
  const parts = command.split('.');
  const verb = parts.at(-1) ?? command;
  const noun = parts.length > 2 ? parts.slice(1, -1).join(' ') : parts[0]!;
  const known = [...(ctx?.focus ?? []), ...(ctx?.candidates ?? [])];
  const named = (id: unknown) => (typeof id === 'string' ? known.find((e) => e.id === id)?.title : undefined);
  const title = typeof input.title === 'string' ? input.title : (named(input.id) ?? '');
  let line = `${verb[0]!.toUpperCase()}${verb.slice(1).replaceAll('_', ' ')} ${noun}${title ? ` “${title}”` : ''}`;
  if (typeof input.dueOn === 'string') line += ` · due ${input.dueOn}`;
  if (typeof input.assigneeId === 'string') line += ` · for ${ctx?.members.find((m) => m.id === input.assigneeId)?.name ?? 'someone'}`;
  const parent = named(input.parentId) ?? named(input.projectId);
  if (parent) line += ` · in ${parent}`;
  if (verb === 'complete' && input.done === false) line = line.replace(/^Complete/, 'Reopen');
  return line;
}

export interface ApplyRequest {
  tenantId: string;
  actorId: string;
  runId: string;
  steps: Array<{ command: string; input: unknown }>;
}

/** Apply the steps the person kept, as one transaction attributed to the AI run. */
export async function applyPlan(k: Kernel, ai: AiProvider, req: ApplyRequest, limits: AiLimits = AI_LIMITS): Promise<BatchResult> {
  if (!req.steps.length) throw new KolesError('bad_input', 'nothing to apply');
  if (req.steps.length > limits.maxSteps) throw new KolesError('bad_input', `a plan has at most ${limits.maxSteps} steps`);
  // Rights as of NOW, not as of planning: a role lowered in between shrinks the tools and the plan is refused.
  const { tools, role } = await toolsFor(k, req.tenantId, req.actorId);
  for (const [i, s] of req.steps.entries()) {
    if (!tools.some((t) => t.command === s.command)) throw new KolesError('forbidden', `step ${i + 1}: ${role} may not run ${s.command}`, { step: i });
  }
  return k.executeBatch({ tenantId: req.tenantId, actorId: req.actorId, source: 'ai', steps: req.steps, txId: req.runId, meta: { runId: req.runId, provider: ai.name, model: ai.model } });
}

export interface SuggestRequest {
  tenantId: string;
  actorId: string;
  text: string;
  action: AiSuggestAction;
  focus?: string[];
  today?: string;
}

export async function suggestFor(k: Kernel, ai: AiProvider, req: SuggestRequest, limits: AiLimits = AI_LIMITS) {
  const text = req.text.trim();
  if (!text) throw new KolesError('bad_input', 'nothing to rewrite');
  const context = await buildContext(k, { tenantId: req.tenantId, actorId: req.actorId, text, focus: req.focus, today: req.today ?? serverToday() }, limits);
  const out = await ai.suggest({ text, action: req.action, context });
  return { text: out.text, provider: ai.name, model: ai.model, usage: out.usage };
}
