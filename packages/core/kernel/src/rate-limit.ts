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
