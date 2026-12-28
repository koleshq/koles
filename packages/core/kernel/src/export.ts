/**
 * Manifest → JSON: the language-neutral form of a module (ADR 0004, O3). Used for AI tools, OpenAPI,
 * and for a process that hosts a module remotely — the caller learns the module from this, not from its code.
 */
import { z } from 'zod';
import type { AgentViews, Effect, EntityTypeDef, ModuleManifest, RelationTypeDef, Role, Source } from './manifest.ts';

export interface CommandJson {
  description: string;
  action: string;
  ai: boolean;
  system: boolean;
  input: unknown;
  /** ADR 0023; absent in a manifest of a process that predates them — then the strictest reading applies. */
  effect?: Effect;
  sources?: readonly Source[];
  examples?: readonly unknown[];
  /** Of a paid module: works without a license (ADR 0025). */
  unlicensed?: true;
}

export interface QueryJson {
  description: string;
  input: unknown;
  action?: string;
  examples?: readonly unknown[];
}

export interface ManifestJson {
  name: string;
  version: string;
  title: string;
  entities: Record<string, EntityTypeDef>;
  /** Relation types (ADR 0018 §1), by local name; absent in a manifest of a process that predates them. */
  relations?: Record<string, RelationTypeDef>;
  /** Roles' actions and the module's groups (ADR 0018 §6). */
  permissions: { roles: Partial<Record<Role, string[]>>; groups?: Record<string, string[]> };
  /** `system` — run only by the system actor (ADR 0017 §1); such a command has no action (`''`) and is never an AI tool. */
  commands: Record<string, CommandJson>;
  queries: Record<string, QueryJson>;
  events: Record<string, unknown>;
  subscribes: string[];
  /** Job name → its cron and system command (ADR 0017 §1); the process hosting the module schedules them. */
  jobs: Record<string, { schedule: string; command: string }>;
  /** The kinds of space it is switched on in at creation (`ModuleManifest.spaces`); absent = both. */
  spaces?: Array<'personal' | 'team'>;
  /** Ready-made views for agents (ADR 0024). */
  agent?: AgentViews;
  /** The license feature a paid module needs (ADR 0025); here too, so a module of another process is gated alike. */
  license?: { feature: string };
}

const schema = (s: z.ZodType) => z.toJSONSchema(s, { target: 'draft-2020-12', unrepresentable: 'any', io: 'input' });

export function exportManifest(m: ModuleManifest): ManifestJson {
  return {
    name: m.name,
    version: m.version,
    title: m.title,
    entities: m.entities,
    relations: m.relations ?? {},
    permissions: m.permissions,
    commands: Object.fromEntries(
      Object.entries(m.commands).map(([k, c]) => [
        k,
        {
          description: c.description,
          action: c.action ?? '',
          ai: c.ai !== false && !c.system,
          system: c.system === true,
          input: schema(c.input),
          ...(c.effect ? { effect: c.effect } : {}),
          ...(c.sources ? { sources: c.sources } : {}),
          ...(c.examples ? { examples: c.examples } : {}),
          ...(c.unlicensed ? { unlicensed: true as const } : {}),
        },
      ]),
    ),
    queries: Object.fromEntries(Object.entries(m.queries ?? {}).map(([k, q]) => [k, { description: q.description, input: schema(q.input), ...(q.action ? { action: q.action } : {}), ...(q.examples ? { examples: q.examples } : {}) }])),
    events: Object.fromEntries(Object.entries(m.events?.publishes ?? {}).map(([k, e]) => [k, schema(e)])),
    subscribes: Object.keys(m.subscribes ?? {}),
    jobs: Object.fromEntries(Object.entries(m.jobs ?? {}).map(([k, j]) => [k, { schedule: j.schedule, command: j.command }])),
    ...(m.spaces ? { spaces: [...m.spaces] } : {}),
    ...(m.agent ? { agent: m.agent } : {}),
    ...(m.license ? { license: { feature: m.license.feature } } : {}),
  };
}
