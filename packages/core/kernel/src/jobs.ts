/**
 * Module jobs (ADR 0017 §1): declarations are checked here when the kernel is built — a bad cron, a command that is
 * not a system command of the same module or an input its schema rejects stops the server with the module and job
 * named. Scheduling (pg-boss `job.<module>.<name>`) lives in outbox.ts next to the event queues; one tick in every
 * enabled space is `Kernel.runJob`.
 */
import type { ModuleManifest } from './manifest.ts';

/** The pg-boss queue of a job; also the name of its schedule. */
export const jobQueue = (module: string, name: string) => `job.${module}.${name}`;
export const JOB_PREFIX = 'job.';

const JOB_NAME = /^[a-z][a-zA-Z0-9_-]{0,62}$/;
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
/** minute, hour, day of month, month, day of week (0 and 7 are Sunday). */
const FIELDS: Array<{ name: string; min: number; max: number; names?: string[]; base?: number }> = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTHS, base: 1 },
  { name: 'day of week', min: 0, max: 7, names: DAYS, base: 0 },
];

/** Why a 5-field cron expression is not valid; null when it is. `*`, `a`, `a-b`, `* /n`, `a-b/n`, lists, JAN / MON names. */
export function cronError(expr: string): string | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return `a cron needs 5 fields (minute hour day month weekday), got ${parts.length}`;
  for (const [i, part] of parts.entries()) {
    const f = FIELDS[i]!;
    const value = (v: string) => {
      const n = f.names?.indexOf(v.toUpperCase()) ?? -1;
      if (n >= 0) return n + f.base!;
      return /^\d+$/.test(v) ? Number(v) : NaN;
    };
    for (const item of part.split(',')) {
      const m = /^(\*|[A-Za-z0-9]+(?:-[A-Za-z0-9]+)?)(?:\/(\d+))?$/.exec(item);
      if (!m) return `bad ${f.name} "${item}"`;
      if (m[2] !== undefined && Number(m[2]) < 1) return `bad step in ${f.name} "${item}"`;
      if (m[1] === '*') continue;
      const [a, b] = m[1]!.split('-').map(value);
      if (!Number.isInteger(a) || a! < f.min || a! > f.max) return `${f.name} "${item}" is out of ${f.min}–${f.max}`;
      if (b !== undefined && (!Number.isInteger(b) || b < a! || b > f.max)) return `bad ${f.name} range "${item}"`;
    }
  }
  return null;
}

/** Throws (a startup error) on the first job of a local module that breaks ADR 0017 §1. */
export function checkJobs(m: ModuleManifest) {
  for (const [name, job] of Object.entries(m.jobs ?? {})) {
    const where = `module ${m.name}, job ${name}`;
    if (!JOB_NAME.test(name)) throw new Error(`${where}: a job name is letters, digits, - and _ starting with a letter`);
    const cron = cronError(job.schedule);
    if (cron) throw new Error(`${where}: schedule "${job.schedule}": ${cron}`);
    if (!job.command.startsWith(`${m.name}.`)) throw new Error(`${where}: runs ${job.command}, which is not a command of ${m.name}`);
    const cmd = Object.hasOwn(m.commands, job.command) ? m.commands[job.command] : undefined;
    if (!cmd) throw new Error(`${where}: unknown command ${job.command}`);
    if (!cmd.system) throw new Error(`${where}: ${job.command} must be a system command (system: true)`);
    const parsed = cmd.input.safeParse(job.input ?? {});
    if (!parsed.success) throw new Error(`${where}: its input does not match ${job.command}: ${parsed.error.message}`);
  }
}

/** The tick a delivered job stands for: the minute it was created in (cron resolution), as ISO. */
export const tickOf = (at: Date) => new Date(Math.floor(at.getTime() / 60_000) * 60_000).toISOString();
