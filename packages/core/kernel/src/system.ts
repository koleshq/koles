/**
 * The system actor (ADR 0017 §1): the one `core.account` row with `kind = 'system'` per installation, created by the
 * core migration 0013_system_actor with this fixed id. The core runs module jobs as it. It is not a person: it cannot
 * sign in (no code is sent, no session is created), cannot be invited or added to a space, and has no role anywhere.
 * The bus lets it past role, action and object-visibility checks only on its internal entry points — a job tick and
 * a subscriber of an event it caused; tenant isolation (RLS), the module switch and input validation still apply.
 */
export const SYSTEM_ACTOR_ID = '00000000-0000-4000-8000-000000000001';
/** `.invalid` is a reserved top-level domain (RFC 2606): no letter can ever be delivered to it. */
export const SYSTEM_EMAIL = 'system@koles.invalid';
export const SYSTEM_NAME = 'Система';

export const isSystemEmail = (email: string | null | undefined) => (email ?? '').trim().toLowerCase() === SYSTEM_EMAIL;

/**
 * The members marker of an audience (ADR 0019 §1): in an `audience` list it stands for every member of the space whose role
 * is not `guest` — now, read against core.membership on every read (a role change rewrites no entity). `[AUDIENCE_MEMBERS]`
 * — the space without its guests; `[AUDIENCE_MEMBERS, guest]` — and that guest. Next to the system actor's id; never an
 * account (`account_not_reserved`, 0027_members_audience).
 */
export const AUDIENCE_MEMBERS = '00000000-0000-4000-8000-000000000002';
