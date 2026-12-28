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

  /** Counts a hit, or `n` of them at once — all or none; returns 0 when allowed, otherwise the seconds until they are. */
  take(key: string, n = 1): number {
    const now = this.now();
    if (this.hits.size > 10_000) this.prune(now);
    const recent = (this.hits.get(key) ?? []).filter((t) => t > now - this.windowMs);
    if (recent.length + n > this.max) {
      this.hits.set(key, recent);
      // room appears when the oldest hits in the way are out; more than the limit itself never fits
      const until = recent[Math.min(recent.length + n - this.max, recent.length) - 1] ?? now;
      return Math.max(1, Math.ceil((until + this.windowMs - now) / 1000));
    }
    for (let i = 0; i < n; i++) recent.push(now);
    this.hits.set(key, recent);
    return 0;
  }

  /** The next hit would be refused. Counts nothing. */
  full(key: string): boolean {
    const now = this.now();
    return (this.hits.get(key) ?? []).filter((t) => t > now - this.windowMs).length >= this.max;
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

/** Calls through API tokens (ADR 0023). */
export interface McpRate {
  /** Calls of one token in a minute. */
  perToken: number;
  /** Commands of one token in a minute; a batch counts every step. */
  writes: number;
  /** Calls of one space in an hour. */
  perSpace: number;
}
export const MCP_RATE: McpRate = { perToken: 120, writes: 30, perSpace: 6000 };

export const mcpRateFromEnv = (env: Record<string, string | undefined> = process.env): McpRate => ({
  perToken: limitFromEnv(env, 'KOLES_MCP_PER_TOKEN_PER_MINUTE', MCP_RATE.perToken),
  writes: limitFromEnv(env, 'KOLES_MCP_WRITES_PER_MINUTE', MCP_RATE.writes),
  perSpace: limitFromEnv(env, 'KOLES_MCP_PER_SPACE_PER_HOUR', MCP_RATE.perSpace),
});

/** How many run at the same time: so many per key and in all, the rest wait their turn. */
export class Gate {
  private readonly running = new Map<string, number>();
  private readonly waiting: Array<{ key: string; go: () => void }> = [];
  private all = 0;
  private readonly perKey: number;
  private readonly total: number;
  constructor(perKey: number, total: number) {
    this.perKey = perKey;
    this.total = total;
  }

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    if (this.free(key)) this.enter(key);
    else await new Promise<void>((go) => void this.waiting.push({ key, go }));
    try {
      return await fn();
    } finally {
      this.all--;
      const left = this.running.get(key)! - 1;
      if (left) this.running.set(key, left);
      else this.running.delete(key);
      this.wake();
    }
  }

  private free(key: string) {
    return this.all < this.total && (this.running.get(key) ?? 0) < this.perKey;
  }
  private enter(key: string) {
    this.all++;
    this.running.set(key, (this.running.get(key) ?? 0) + 1);
  }
  private wake() {
    for (let i = 0; i < this.waiting.length && this.all < this.total; ) {
      const w = this.waiting[i]!;
      if (!this.free(w.key)) {
        i++;
        continue;
      }
      this.waiting.splice(i, 1);
      this.enter(w.key);
      w.go();
    }
  }
}
