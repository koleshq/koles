/**
 * When each `Me` the shell holds was read from the server — `performance.now()` at the start of its `GET /v1/me`
 *. Resyncs overlap: the one started by an earlier change can land after a later one, and an optimistic control
 * (the module checkboxes) must not take such an answer for the server's word on the user's latest click.
 */
const readAt = new WeakMap<object, number>();

/** Remember when `me` was read; returns it. */
export function markRead<T extends object>(me: T, at: number): T {
  readAt.set(me, at);
  return me;
}

/** When `me` was read (0: unknown — the offline cache). */
export const meReadAt = (me: object): number => readAt.get(me) ?? 0;

/** The clock of `markRead` and of the clicks compared with it (monotonic, this tab). */
export const readClock = (): number => performance.now();
