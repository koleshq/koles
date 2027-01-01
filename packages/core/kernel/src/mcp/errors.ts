/**
 * Refusals as a token's holder hears them (ADR 0023). One sentence covers everything that is not theirs — never existed,
 * switched off, not for their role, outside the token's scopes — byte for byte, so asking about a name tells nothing.
 */
import { randomBytes } from 'node:crypto';
import { KolesError, UnknownField, type Kernel, type VersionConflict } from '../kernel.ts';
import type { Catalog } from './catalog.ts';
import { clean } from './shape.ts';

export const NO_CAPABILITY = 'no such capability';
export const NO_OBJECT = 'object not found';

/** The caller hears `NO_CAPABILITY`; `reason` goes to the space's journal. */
export class Unavailable extends KolesError {
  readonly reason: string;
  constructor(reason: string) {
    super('not_found', NO_CAPABILITY);
    this.reason = reason;
  }
}

/** A refusal of one step of a batch before anything ran. */
export class AtStep extends Error {
  readonly step: number;
  constructor(step: number, cause: unknown) {
    super('step', { cause });
    this.step = step;
  }
}

export interface PublicError {
  code: string;
  message: string;
  step?: number;
  fields?: string[];
  retryAfter?: number;
  ref?: string;
  /** Of a `version_conflict`: the version now, and the values that stand in the way. */
  version?: number;
  current?: Record<string, unknown>;
}

/** zod's tree of errors as lines `path: what was expected`. */
function lines(tree: unknown, at = '', out: string[] = []): string[] {
  if (!tree || typeof tree !== 'object' || out.length > 20) return out;
  const t = tree as { errors?: string[]; properties?: Record<string, unknown>; items?: unknown[] };
  for (const e of t.errors ?? []) out.push(at ? `${at}: ${e}` : e);
  for (const [k, x] of Object.entries(t.properties ?? {})) lines(x, at ? `${at}.${k}` : k, out);
  for (const [i, x] of (t.items ?? []).entries()) lines(x, `${at}[${i}]`, out);
  return out;
}

/** A longer text is not repeated in a refusal: the caller reads the object again. */
const CURRENT_MAX = 4000;

/** The refusal of a change made from an older version. Fields that are not public stay out: a read of them is journalled, a refusal is not. */
function versionConflict(cat: Catalog | null, d: VersionConflict): Pick<PublicError, 'message' | 'version' | 'current'> {
  const open = d.fields.filter((f) => cat?.classes.classOf(d.type, f) === 'public');
  const current = clean(Object.fromEntries(open.map((f) => [f, d.current[f]])));
  const fits = open.length > 0 && JSON.stringify(current).length <= CURRENT_MAX;
  return {
    message: `someone changed ${open.length ? open.join(', ') : 'it'} since version ${d.expectedVersion}: ${fits ? 'put your change into the current value' : 'read it again'} and send expectedVersion ${d.currentVersion}`,
    version: d.currentVersion,
    ...(fits && { current }),
  };
}

const word = (s: string) => new RegExp(`(?<![\\w])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w])`);

/** Names a refusal must not say: fields closed here, and anything of a module the caller does not see. */
function telling(k: Kernel, cat: Catalog | null, text: string): boolean {
  const seen = new Set(cat?.modules.map((m) => m.name));
  if (k.moduleNames.some((m) => !seen.has(m) && new RegExp(`(?<![\\w.])${m}(?![\\w])`).test(text))) return true;
  return [...seen].some((m) => [...cat!.closed(m)].some((f) => word(f).test(text)));
}

/** An error → what the caller hears and what the journal keeps. `single` — not a batch: no step to name. */
export function publicError(k: Kernel, cat: Catalog | null, e: unknown, single = true): { error: PublicError; outcome: string } {
  if (e instanceof AtStep) {
    const inner = publicError(k, cat, e.cause);
    return { ...inner, error: { ...inner.error, step: e.step } };
  }
  if (e instanceof Unavailable) return { error: { code: 'not_found', message: NO_CAPABILITY }, outcome: e.reason };
  if (!(e instanceof KolesError)) {
    const ref = randomBytes(4).toString('hex');
    console.error(`[mcp] ${ref}`, e);
    return { error: { code: 'internal', message: 'internal error', ref }, outcome: 'internal' };
  }
  if (e instanceof UnknownField) return { error: { code: 'bad_input', message: clean(e.message) }, outcome: 'bad_input' };
  const inBatch = /^step (\d+) \([^)]*\):? /.exec(e.message);
  const step = !single && inBatch ? { step: Number(inBatch[1]) } : {};
  const message = inBatch ? e.message.slice(inBatch[0].length) : e.message;
  const details = inBatch ? (e.details as { details?: unknown } | undefined)?.details : e.details;
  const outcome = e.code;
  switch (e.code) {
    case 'unknown_command':
    case 'module_disabled':
    case 'license_required':
    case 'not_a_member':
      return { error: { code: 'not_found', message: NO_CAPABILITY, ...step }, outcome };
    case 'not_found':
      return { error: { code: 'not_found', message: message === NO_CAPABILITY ? NO_CAPABILITY : NO_OBJECT, ...step }, outcome };
    case 'version_conflict':
      return { error: { code: e.code, ...versionConflict(cat, details as VersionConflict), ...step }, outcome };
    case 'rate_limited':
      return { error: { code: e.code, message, retryAfter: (details as { retryAfter?: number } | undefined)?.retryAfter ?? 60 }, outcome };
    default: {
      const fields = e.code === 'bad_input' ? lines(details).filter((l) => !telling(k, cat, l)).slice(0, 20) : [];
      return { error: { code: e.code, message: telling(k, cat, message) ? 'this change is not allowed' : clean(message), ...step, ...(fields.length && { fields }) }, outcome };
    }
  }
}
