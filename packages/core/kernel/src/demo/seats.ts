/**
 * Whose a workspace of the demo is (ADR 0029): of the one session that entered it, from where it came (`originOf`), while it is used. A
 * cookie is a word anybody can repeat, so alone it opens nothing: copied to another place it is no cookie at all, and after an
 * hour of silence, or four in all, it is none for its owner either. Kept in memory only: after a restart everybody is at the door again.
 */
import { sessionIdOf } from '../fields.ts';
import { DEMO_LIMITS, type Origin } from './policy.ts';

interface Seat {
  origin: Origin;
  since: number;
  seen: number;
}

/** Better Auth's session cookie, with the prefix it has on https. Beside it is one more for every account of the device. */
const SESSION = /^(?:__Secure-)?koles\.session_token$/;

/** A signed cookie is `<token>.<signature>`. */
function tokenOf(value: string): string | null {
  try {
    const v = decodeURIComponent(value);
    return v.slice(0, v.lastIndexOf('.')) || null;
  } catch {
    return null;
  }
}

/** From the address of the entry as it is; from another one only in the same place and with the same browser. */
const near = (seat: Origin, now: Origin) => seat.address === now.address || seat.place === now.place;

export class Seats {
  private readonly all = new Map<string, Seat>();
  private readonly now: () => number;
  constructor(now: () => number) {
    this.now = now;
  }

  /** From here on the workspace of this session is open to it, and to nobody else. */
  give(token: string, origin: Origin): void {
    const at = this.now();
    this.all.set(sessionIdOf(token), { origin, since: at, seen: at });
  }

  /** Whether it is still open. Asking does not keep it so: an open page that nobody uses asks too. */
  has(id: string | undefined): boolean {
    const s = id === undefined ? undefined : this.all.get(id);
    if (!s) return false;
    const at = this.now();
    if (at - s.since < DEMO_LIMITS.sessionMs && at - s.seen < DEMO_LIMITS.idleMs) return true;
    this.all.delete(id!);
    return false;
  }

  /**
   * The seat a request comes from, and the cookies to go on with: the session's own. One session, so one workspace, whatever else
   * the browser still keeps. The second cookie Better Auth wants beside it is made here, not taken: it believes any value it has
   * signed, so another person's session would come in under the name of this one. null — nobody's: another place, too late, left, or never
   * given.
   */
  of(cookies: string | null | undefined, origin: Origin): { id: string; cookies: string } | null {
    for (const pair of (cookies ?? '').split(';')) {
      const [name, value] = cut(pair);
      const token = SESSION.test(name) && tokenOf(value);
      if (!token) continue;
      const id = sessionIdOf(token);
      if (!this.has(id) || !near(this.all.get(id)!.origin, origin)) continue;
      return { id, cookies: `${name}=${value}; ${name}_multi-${token.toLowerCase()}=${value}` };
    }
    return null;
  }

  /** Its person did something. */
  seen(id: string): void {
    const s = this.all.get(id);
    if (s) s.seen = this.now();
  }

  leave(id: string): void {
    this.all.delete(id);
  }

  clear(): void {
    this.all.clear();
  }
}

const cut = (pair: string): [string, string] => {
  const i = pair.indexOf('=');
  return i < 0 ? [pair.trim(), ''] : [pair.slice(0, i).trim(), pair.slice(i + 1).trim()];
};
