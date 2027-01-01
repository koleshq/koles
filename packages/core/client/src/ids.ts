/** Ids of new objects: the client makes them, so that a command shows at once and a resend runs once. */
let prefix = '';

/** What the ids of this workspace begin with (`me.demo.ids`, ADR 0029): only in a public demo, anywhere else nothing. */
export const idsBeginWith = (p = '') => {
  prefix = p;
};

/** The id of something new that a command makes. Not for idempotency keys: those are nobody's id. */
export const newId = () => prefix + crypto.randomUUID().slice(prefix.length);
