/**
 * What one person may use in one space right now (ADR 0023), built for every request from the manifests: their role and
 * groups ∩ the modules switched on ∩ the token's scopes and modules. Fail-closed: whatever is not in the catalogue does not
 * exist for the caller — no name, no schema, no hint that something was left out. The bus checks every call again.
 */
import { z } from 'zod';
import { CORE_QUERIES } from '../core-queries.ts';
import { as, CORE_ROLE } from '../db.ts';
import { groupActions, type FieldClasses } from '../fields.ts';
import { CORE_ENTITIES, ENDPOINT_ONLY } from '../files.ts';
import { scopeOf, type Grant, type Scope } from '../grant.ts';
import { KolesError, type Kernel } from '../kernel.ts';
import { actionsOf, type AgentViews, type Effect, type Role } from '../manifest.ts';
import { compact, prune, type Json } from './schema.ts';

export interface Capability {
  name: string;
  module: string;
  kind: 'command' | 'query';
  effect: Effect | 'read';
  description: string;
  /** Without the fields closed to a token. */
  input: Json;
  examples: readonly unknown[];
  /** `ai: false` in the manifest: listed after the rest. */
  minor: boolean;
  /** Its module runs in another process: no batch, no undo. */
  remote: boolean;
}

export interface EntityKind {
  name: string;
  module: string;
  title: string;
  searchable: readonly string[];
}

export interface Catalog {
  role: Role;
  classes: FieldClasses;
  /** The modules the person has anything to do in; the core is always the last. */
  modules: Array<{ name: string; title: string }>;
  commands: ReadonlyMap<string, Capability>;
  queries: ReadonlyMap<string, Capability>;
  types: ReadonlyMap<string, EntityKind>;
  /** Ready-made views of the modules above (ADR 0024), with the full names of their types. */
  agent: { work?: NonNullable<AgentViews['work']> & { module: string }; decision?: NonNullable<AgentViews['decision']>; unread?: NonNullable<AgentViews['unread']>; messagePath?: string };
  /** Names of a module's `restricted` fields in this space (D63): cut everywhere, by name. */
  closed(module: string): ReadonlySet<string>;
}

export const CORE_TITLE = 'Messages, files, inbox';
/** Operations MCP adds on top of the bus; `tools.ts` runs them. */
export const UNDO = 'core.undo';
export const UPLOAD = 'core.file.upload';
export const DOWNLOAD = 'core.file.download';

const extras: Record<string, { kind: 'command' | 'query'; description: string; input: z.ZodType; examples: unknown[] }> = {
  [UNDO]: { kind: 'command', description: 'Undo a transaction this token made (the `tx` of a result), within the undo window.', input: z.object({ tx: z.uuid() }), examples: [] },
  [UPLOAD]: {
    kind: 'command',
    description: 'Attach a file to an object: returns a link that takes the bytes once, by HTTP PUT, within 5 minutes.',
    input: z.object({ parent: z.uuid(), name: z.string().min(1).max(255), size: z.number().int().nonnegative(), mime: z.string().min(3).max(255) }),
    examples: [],
  },
  [DOWNLOAD]: { kind: 'query', description: 'Read a file: a short text comes in the answer, anything else as a link that works for 5 minutes.', input: z.object({ id: z.uuid() }), examples: [] },
};
export const EXTRA_INPUT = (name: string) => extras[name]!.input;

const schemas = new WeakMap<z.ZodType, Json>();
/** The JSON Schema of a core input; the same every time. */
export function schemaOf(input: z.ZodType): Json {
  let s = schemas.get(input);
  if (!s) {
    s = compact(z.toJSONSchema(input, { target: 'draft-2020-12', unrepresentable: 'any', io: 'input' }));
    schemas.set(input, s);
  }
  return s;
}

const NOTHING: ReadonlySet<string> = new Set();

/** `token` null — the person themself (the OpenAPI document): every scope, and the queries that do not say who may ask. */
export async function catalogFor(k: Kernel, who: { tenantId: string; actorId: string }, token: { scopes: readonly Scope[]; modules: readonly string[] | null } | null): Promise<Catalog> {
  const has = (s: Scope) => !token || token.scopes.includes(s);
  await k.licenseFor(k.moduleNames);
  return k.db.tx(
    who.tenantId,
    who.actorId,
    async (tx) => {
      const role = await k.roleOf(tx, who.actorId);
      if (!role) throw new KolesError('not_a_member', 'not a member of this space');
      const enabled = await k.enabledModules(tx);
      const classes = await k.fieldClasses(tx);
      const closed = new Map<string, ReadonlySet<string>>();
      const modules: Catalog['modules'] = [];
      const commands = new Map<string, Capability>();
      const queries = new Map<string, Capability>();
      const types = new Map<string, EntityKind>();
      const agent: Catalog['agent'] = {};

      for (const m of k.manifests()) {
        if (!enabled.has(m.name)) continue;
        const actions = new Set([...actionsOf(m.permissions.roles, role), ...(await groupActions(k, tx, m.name, who.actorId, role))]);
        const callable = Object.entries(m.commands).filter(([name, c]) => !c.system && k.writable(m.name, name) && actions.has(c.action) && (!c.sources || c.sources.includes('api')));
        const askable = Object.entries(m.queries).filter(([, q]) => (q.action === undefined ? !token : q.action === '*' || actions.has(q.action)));
        // Nothing to do there: the module is not mentioned at all. A query that does not say who may ask is no reason to.
        if (!callable.length && !askable.some(([, q]) => q.action !== undefined)) continue;
        modules.push({ name: m.name, title: m.title });
        const names = new Set(Object.keys(m.entities).flatMap((t) => classes.restricted(`${m.name}.${t}`)));
        closed.set(m.name, names);
        const remote = !k.localModules.some((l) => l.name === m.name);
        const add = (to: Map<string, Capability>, c: Omit<Capability, 'module' | 'remote' | 'input'> & { schema: unknown }) => {
          // a field nobody may fill through a token is required: the command cannot be called, so it is not there
          const input = prune(c.schema, token ? names : NOTHING);
          if (!input) return;
          const { schema: _s, ...rest } = c;
          to.set(c.name, { ...rest, input: compact(input), module: m.name, remote });
        };
        for (const [name, c] of callable) {
          if (has(scopeOf(c.effect))) add(commands, { name, kind: 'command', effect: c.effect ?? 'destructive', description: c.description, schema: c.input, examples: c.examples ?? [], minor: !c.ai });
        }
        for (const [name, q] of askable) if (has('read')) add(queries, { name, kind: 'query', effect: 'read', description: q.description, schema: q.input, examples: q.examples ?? [], minor: false });
        for (const [t, d] of Object.entries(m.entities)) {
          if (d.action === undefined || actions.has(d.action)) types.set(`${m.name}.${t}`, { name: `${m.name}.${t}`, module: m.name, title: d.title, searchable: d.searchable ?? [] });
        }
        const full = (t: string) => `${m.name}.${t}`;
        const { work, decision, unread, messagePath } = m.agent ?? {};
        if (work && types.has(full(work.type)) && types.has(full(work.container))) agent.work ??= { ...work, type: full(work.type), container: full(work.container), module: m.name };
        if (decision && types.has(full(decision.type))) agent.decision ??= { ...decision, type: full(decision.type) };
        if (unread && types.has(full(unread.type))) agent.unread ??= { ...unread, type: full(unread.type) };
        agent.messagePath ??= messagePath;
      }

      const manager = role === 'owner' || role === 'admin';
      modules.push({ name: 'core', title: CORE_TITLE });
      for (const [name, c] of k.coreCommands()) {
        if (c.scope !== 'space' || ENDPOINT_ONLY.has(name) || (token && c.token === false)) continue;
        if (c.roles !== 'any' && !c.roles.includes(role)) continue;
        if (has(scopeOf(c.effect))) commands.set(name, { name, module: 'core', kind: 'command', effect: c.effect ?? 'destructive', description: c.description, input: schemaOf(c.input), examples: c.examples ?? [], minor: false, remote: false });
      }
      for (const [name, q] of Object.entries(CORE_QUERIES)) {
        if (q.roles.includes(role) && has(q.scope)) queries.set(name, { name, module: 'core', kind: 'query', effect: 'read', description: q.description, input: schemaOf(q.input), examples: [], minor: false, remote: false });
      }
      if (token) {
        for (const [name, x] of Object.entries(extras)) {
          if (x.kind === 'query' ? !has('read') : name === UNDO ? !token.scopes.some((s) => s !== 'read') : !has('write')) continue;
          (x.kind === 'query' ? queries : commands).set(name, { name, module: 'core', kind: x.kind, effect: x.kind === 'query' ? 'read' : 'write', description: x.description, input: schemaOf(x.input), examples: x.examples, minor: false, remote: false });
        }
      }
      for (const [t, d] of Object.entries(CORE_ENTITIES)) {
        if (t !== 'join_request' || manager) types.set(`core.${t}`, { name: `core.${t}`, module: 'core', title: d.title, searchable: d.searchable ?? [] });
      }
      await as(tx, CORE_ROLE);
      return { role, classes, modules, commands, queries, types, agent, closed: (m) => (token ? (closed.get(m) ?? NOTHING) : NOTHING) };
    },
    token?.modules,
  );
}

/** The modules a grant carries: those the person sees, whatever else is switched on. */
export const grantOf = (tokenId: string, scopes: readonly Scope[], c: Catalog): Grant => ({ tokenId, scopes, modules: c.modules.flatMap((m) => (m.name === 'core' ? [] : [m.name])) });
