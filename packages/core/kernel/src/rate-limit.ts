/** A sliding-window counter in memory: at most `max` hits per key in `windowMs`. One process, lost on restart. */
export class RateLimit {
  private readonly hits = new Map<string, number[]>();

  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  constructor(max: number, windowMs: number, now: () => number = Date.now) {
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
  }

  /** Counts a hit; returns 0 when it is allowed, otherwise the seconds until the next one is. */
  take(key: string): number {
    const now = this.now();
    if (this.hits.size > 10_000) this.prune(now);
    const recent = (this.hits.get(key) ?? []).filter((t) => t > now - this.windowMs);
    if (recent.length >= this.max) {
      this.hits.set(key, recent);
      return Math.max(1, Math.ceil((recent[0]! + this.windowMs - now) / 1000));
    }
    recent.push(now);
    this.hits.set(key, recent);
    return 0;
  }

  private prune(now: number) {
    for (const [k, times] of this.hits) if (times.at(-1)! <= now - this.windowMs) this.hits.delete(k);
  }
}

/** AI requests: per person in a minute and per space in an hour. Every one of them is paid for by the operator's key. */
export interface AiRate {
  perPerson: number;
  perSpace: number;
}
export const AI_RATE: AiRate = { perPerson: 20, perSpace: 600 };

/** Letters with an invite, per hour: by one person over all their spaces, and from one space. */
export interface InviteRate {
  perPerson: number;
  perSpace: number;
}
export const INVITE_RATE: InviteRate = { perPerson: 50, perSpace: 100 };

/** A limit from the environment: a whole number above 0, or the default. Throws at start-up on anything else. */
export function limitFromEnv(env: Record<string, string | undefined>, name: string, dflt: number): number {
  const v = env[name]?.trim();
  if (!v) return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a whole number above 0, got ${JSON.stringify(v)}`);
  return n;
}

export const aiRateFromEnv = (env: Record<string, string | undefined> = process.env): AiRate => ({
  perPerson: limitFromEnv(env, 'KOLES_AI_PER_PERSON_PER_MINUTE', AI_RATE.perPerson),
  perSpace: limitFromEnv(env, 'KOLES_AI_PER_SPACE_PER_HOUR', AI_RATE.perSpace),
});

export const inviteRateFromEnv = (env: Record<string, string | undefined> = process.env): InviteRate => ({
  perPerson: limitFromEnv(env, 'KOLES_INVITES_PER_PERSON_PER_HOUR', INVITE_RATE.perPerson),
  perSpace: limitFromEnv(env, 'KOLES_INVITES_PER_SPACE_PER_HOUR', INVITE_RATE.perSpace),
});
