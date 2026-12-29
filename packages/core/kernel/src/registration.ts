/**
 * Who may create an account on this server (KOLES_REGISTRATION_MODE).
 *
 *   open         anyone who can receive a code at their address
 *   invite_only  the default outside development. An address gets in when it is KOLES_ADMIN_EMAIL, has a pending invite, or
 *                belongs to a mail domain that a team space has opened (ADR 0012 §4).
 *
 * In both, a server where nobody has an account and KOLES_ADMIN_EMAIL is not set lets nobody register: its first account comes
 * from the setup link in its log (ADR 0026), never from whoever is first to sign in. Development mode is free of this.
 *
 * Existing accounts always sign in. The sign-in screen answers the same for a refused address: it only says that codes go
 * to invited addresses, never whether this one is known.
 */
import type { Kernel } from './kernel.ts';
import { domainSpacesFor, pendingInvitesFor } from './spaces.ts';
import { as, CORE_ROLE } from './db.ts';
import { isSystemEmail } from './system.ts';

export type RegistrationMode = 'open' | 'invite_only';

export interface Registration {
  mode: RegistrationMode;
  /** The first administrator: may always register. */
  adminEmail: string | null;
  /** Development only: whoever is first may register without the setup link. */
  freeFirst?: boolean;
  /** One more reason to let an address in, of a Pro build (ADR 0025): its company's sign-in vouches for it. It never refuses. */
  also?: (email: string) => Promise<boolean>;
}

const NOBODY = '00000000-0000-0000-0000-000000000000';

export async function mayRegister(k: Kernel, reg: Registration, address: string): Promise<boolean> {
  const email = address.trim().toLowerCase();
  if (isSystemEmail(email)) return false;
  if (email === reg.adminEmail) return true;
  // an empty server is nobody's yet: only its setup link makes the first account, and no other reason below comes before that
  if (!reg.adminEmail && !(await hasPeople(k))) return !!reg.freeFirst;
  if (reg.mode === 'open') return true;
  if ((await pendingInvitesFor(k, email)).length || (await domainSpacesFor(k, NOBODY, email)).length) return true;
  return !!(await reg.also?.(email));
}

export function hasAccount(k: Kernel, address: string): Promise<boolean> {
  return k.db.systemTx(async (tx) => {
    await as(tx, CORE_ROLE);
    return !!(await tx.query(`select 1 from core.account where lower(email) = $1`, [address.trim().toLowerCase()])).rowCount;
  });
}

/** Whether anyone has registered yet (the system actor is not a person). */
export function hasPeople(k: Kernel): Promise<boolean> {
  return k.db.systemTx(async (tx) => {
    await as(tx, CORE_ROLE);
    return !!(await tx.query(`select 1 from core.account where kind = 'person' limit 1`)).rowCount;
  });
}
