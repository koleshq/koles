/** The words of the public demo (ADR 0029) about its clock. */
import type { DemoInfo } from '@koles/client';

const every = (hours: number) => (hours === 1 ? 'every hour' : hours === 24 ? 'every day' : `every ${hours} hours`);

/** How long until `at`, as a person would say it. */
export function untilText(at: string, now: number): string {
  const min = Math.ceil((Date.parse(at) - now) / 60_000);
  if (min <= 1) return 'in a minute';
  if (min < 60) return `in ${min} min`;
  const h = Math.floor(min / 60);
  return min % 60 && h < 6 ? `in ${h} h ${min % 60} min` : `in ${Math.round(min / 60)} h`;
}

/** The hour it happens, on the clock of the person who reads. */
export const clockText = (at: string, timeZone?: string) => new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone });

export const resetText = (d: DemoInfo) => `data resets ${every(d.resetHours)}`;
export const nextText = (d: DemoInfo, now: number, timeZone?: string) => `next at ${clockText(d.nextResetAt, timeZone)}, ${untilText(d.nextResetAt, now)}`;
