/**
 * The first administrator by a link (ADR 0026): on a server without a mail server, where sign-in codes cannot be sent, and on one
 * without KOLES_ADMIN_EMAIL, where the first stranger to sign in would otherwise be the first administrator. While nobody has an account, each start makes one link `<KOLES_PUBLIC_URL>/setup?token=…` and prints it
 * once: whoever reads the server's log runs the server. The link works for an hour and once, and never when an account exists.
 *
 * Only the SHA-256 of the token is stored. The claim is one conditional UPDATE, so of two requests at the same moment one wins.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { as, CORE_ROLE, type Tx } from './db.ts';
import type { Kernel } from './kernel.ts';

export const SETUP_TTL_MS = 3_600_000;

const PEOPLE = `select 1 from core.account where kind = 'person'`;
const digest = (token: string) => createHash('sha256').update(token).digest();
const inCore = <T>(k: Kernel, fn: (tx: Tx) => Promise<T>) =>
  k.db.systemTx(async (tx) => {
    await as(tx, CORE_ROLE);
    return fn(tx);
  });

/** A new link's token in place of the last one; null when somebody has an account already. */
export async function issueSetupToken(k: Kernel, now = Date.now()): Promise<string | null> {
  const token = randomBytes(32).toString('base64url');
  const made = await inCore(k, (tx) =>
    tx.query(
      `insert into core.bootstrap_token (token_hash, created_at, expires_at) select $1, $2, $3 where not exists (${PEOPLE})
       on conflict (id) do update set token_hash = excluded.token_hash, created_at = excluded.created_at, expires_at = excluded.expires_at, claimed_at = null`,
      [digest(token).toString('hex'), new Date(now), new Date(now + SETUP_TTL_MS)],
    ),
  );
  return made.rowCount ? token : null;
}

/** Whether a link is waiting to be used. */
export function setupOpen(k: Kernel, now = Date.now()): Promise<boolean> {
  return inCore(k, async (tx) => !!(await tx.query(`select 1 from core.bootstrap_token where claimed_at is null and expires_at > $1 and not exists (${PEOPLE})`, [new Date(now)])).rowCount);
}

/** Takes the link: true for exactly one caller with the right token, while it is valid and nobody has an account. */
export function claimSetup(k: Kernel, token: string, now = Date.now()): Promise<boolean> {
  return inCore(k, async (tx) => {
    const row = (await tx.query(`select token_hash from core.bootstrap_token`)).rows[0] as { token_hash: string } | undefined;
    const given = digest(token);
    // compared even when there is none, so the time of an answer says nothing
    const right = timingSafeEqual(given, row ? Buffer.from(row.token_hash, 'hex') : Buffer.alloc(given.length));
    if (!right) return false;
    const taken = await tx.query(`update core.bootstrap_token set claimed_at = $2 where token_hash = $1 and claimed_at is null and expires_at > $2 and not exists (${PEOPLE})`, [given.toString('hex'), new Date(now)]);
    return taken.rowCount === 1;
  });
}

/** The account was not created: the same link may be tried again. Does nothing once somebody has an account. */
export async function releaseSetup(k: Kernel, token: string): Promise<void> {
  await inCore(k, (tx) => tx.query(`update core.bootstrap_token set claimed_at = null where token_hash = $1 and not exists (${PEOPLE})`, [digest(token).toString('hex')]));
}

/** What the start prints. The only place the token is ever shown. */
export const setupNotice = (publicUrl: string, token: string, mail = false) =>
  [
    '',
    '────────────────────────────────────────────────────────────',
    `Koles has no accounts yet and ${mail ? 'KOLES_ADMIN_EMAIL is not set' : 'no mail server (KOLES_SMTP_HOST)'}.`,
    'Open this link to create the first administrator:',
    '',
    `  ${publicUrl}/setup?token=${token}`,
    '',
    'It works once, for one hour. Restart the server for a new one.',
    '────────────────────────────────────────────────────────────',
    '',
  ].join('\n');
