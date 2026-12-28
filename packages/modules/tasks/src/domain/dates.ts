/**
 * Dates of tasks are floating calendar days (`YYYY-MM-DD`, D15) — no time zone; the client passes its `today`.
 * One `plusDays` for everything (prototype tasks/model.ts:175-221 mixed ms and local dates).
 */

const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isIsoDate(s: string): boolean {
  const m = ISO.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === s;
}

const toUtc = (s: string) => {
  if (!isIsoDate(s)) throw new Error(`not a date: ${s}`);
  return Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)));
};

export function plusDays(day: string, n: number): string {
  return new Date(toUtc(day) + n * 86_400_000).toISOString().slice(0, 10);
}

export const daysBetween = (a: string, b: string) => Math.round((toUtc(b) - toUtc(a)) / 86_400_000);

/** 0 = Sunday … 6 = Saturday */
export const weekday = (day: string) => new Date(toUtc(day)).getUTCDay();

/** The calendar day of an instant in UTC — the server's fallback when the client sent no `today`. */
export const utcDay = (at: Date | string = new Date()) => new Date(at).toISOString().slice(0, 10);

/** When is at most one day; a time needs a day. */
export function whenError(startOn: string | null, startTime: string | null): string | null {
  return startTime && !startOn ? 'a time of day needs a When date' : null;
}

/** The calendar day of an instant in an IANA time zone (`ctx.timeZoneOf`, ADR 0017 §2) — "today" of a person on the server. */
export function dayIn(timeZone: string, at: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
  } catch {
    return utcDay(at);
  }
}
