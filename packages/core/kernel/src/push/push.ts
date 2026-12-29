/**
 * Web push (ADR 0026): what the inbox asks of a person, shown by their browser while Koles is closed. No service of ours or
 * of anyone's in between but the browser vendor's own, which carries an encrypted message.
 *
 *   subscribe   a person turns it on in one browser; the row belongs to their session there and goes with it on sign-out.
 *               The address is named by the browser, so it is treated as a stranger's: https and public addresses only,
 *               checked when it is saved and again, with the connection pinned, whenever something is sent (oauth/net.ts)
 *   deliver     a job per inbox item (`Kernel.pushAfter` → pg-boss, after the commit). Several go at the same time, one at a
 *               time per person: a push service that never answers holds up the person who named it, nobody else. The item is read again as
 *               its recipient: done, hidden or gone by now — nothing is sent
 *               A browser whose last sign-in proof is too old to open a team space hears that something came, not what
 *   failures    404 / 410: the browser took the subscription back, the row goes. 429, 5xx or no answer: again later, that
 *               browser alone, a few times. The rest is logged
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { REAUTH_DAYS } from '../auth.ts';
import { as, CORE_ROLE, type Tx } from '../db.ts';
import { entityById } from '../graph.ts';
import type { InboxItemData } from '../inbox.ts';
import { KolesError, type Kernel } from '../kernel.ts';
import { FetchRefused, POST_NET, postTo, publicAddress, type PostNet } from '../oauth/net.ts';
import { plainName, spacePathOf } from '../spaces.ts';
import { SYSTEM_ACTOR_ID } from '../system.ts';
import { areBrowserKeys, encryptPush, type BrowserKeys } from './encrypt.ts';
import { storedVapidKeys, vapidHeader, type VapidKeys } from './vapid.ts';

/** The pg-boss queue of the deliveries. */
export const PUSH_QUEUE = 'core.push.send';
/** Browsers of one person; the oldest gives way. */
export const PUSH_PER_ACCOUNT = 20;
/** A browser that is off gets what it missed within a day. */
const TTL_S = 24 * 3600;
const ATTEMPTS = 4;

export const PushSubscriptionInput = z.object({ endpoint: z.string().min(1).max(2048), keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }) });
export type PushSubscriptionInput = z.infer<typeof PushSubscriptionInput>;

/** Deliveries at the same time in one process, and how long one of them waits for an answer. */
export const PUSH_WORKERS = 8;
const TIMEOUT_MS = 5000;

export interface PushJob {
  tenantId: string;
  /** Whose items these are: the deliveries to one person wait for each other. */
  recipient: string;
  items: string[];
  /** A repeat: only these subscriptions, and which try it is. */
  to?: string[];
  attempt?: number;
}

/** What the service worker gets (`apps/web/public/sw.js`). */
export interface PushMessage {
  title: string;
  body: string;
  /** One notification per inbox item: a repeat replaces it. */
  tag: string;
  /** A path of this server. */
  url: string;
}

interface Target extends BrowserKeys {
  id: string;
  endpoint: string;
  /** The person has to confirm it is them before this browser opens the space (`reauth_required`). */
  stale: boolean;
}

export interface PushOptions {
  /** The server sends codes, so it asks for one every REAUTH_DAYS in a team space; without mail it cannot. */
  mail?: boolean;
  /** KOLES_VAPID_*; absent — the pair kept in the database. */
  keys?: VapidKeys | null;
  /** Who the push service may write to about this server: its https address or a mailto. */
  subject?: string;
  net?: PostNet;
}

export class Push {
  private readonly k: Kernel;
  private readonly net: PostNet;
  private readonly subject: string;
  private readonly mail: boolean;
  private pair: Promise<VapidKeys> | undefined;
  readonly metrics = { sent: 0, gone: 0, failed: 0 };

  constructor(k: Kernel, opts: PushOptions = {}) {
    this.k = k;
    this.net = opts.net ?? POST_NET;
    this.mail = opts.mail ?? false;
    this.subject = opts.subject ?? k.publicUrl.replace(/^http:/, 'https:');
    if (opts.keys) this.pair = Promise.resolve(opts.keys);
  }

  private keys(): Promise<VapidKeys> {
    if (!this.pair) {
      const reading = storedVapidKeys(this.k);
      this.pair = reading;
      // a database that was away for a moment is asked again
      reading.catch(() => (this.pair = undefined));
    }
    return this.pair;
  }

  async publicKey(): Promise<string> {
    return (await this.keys()).publicKey;
  }

  private core<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.k.db.systemTx(async (tx) => {
      await as(tx, CORE_ROLE);
      return fn(tx);
    });
  }

  /** This browser of this person, by its session; the same browser again refreshes its keys and session. */
  async subscribe(who: { accountId: string; sessionToken: string }, raw: PushSubscriptionInput, userAgent?: string | null): Promise<{ id: string }> {
    if (!areBrowserKeys(raw.keys)) throw new KolesError('bad_input', 'the subscription’s keys are wrong');
    try {
      await publicAddress(raw.endpoint, this.net);
    } catch (e) {
      if (e instanceof FetchRefused) throw new KolesError('bad_input', `the push service cannot be used: ${e.message}`);
      throw e;
    }
    return this.core(async (tx) => {
      const row = (
        await tx.query(
          `insert into core.push_subscriptions (id, account_id, session_id, endpoint, p256dh, auth, user_agent)
           select $1, s.account_id, s.id, $4, $5, $6, $7 from core.session s where s.token = $2 and s.account_id = $3
           on conflict (account_id, endpoint) do update set session_id = excluded.session_id, p256dh = excluded.p256dh, auth = excluded.auth, user_agent = excluded.user_agent
           returning id`,
          [randomUUID(), who.sessionToken, who.accountId, raw.endpoint, raw.keys.p256dh, raw.keys.auth, plainName(userAgent) || null],
        )
      ).rows[0] as { id: string } | undefined;
      if (!row) throw new KolesError('unauthenticated', 'sign in first');
      await tx.query(
        `delete from core.push_subscriptions where account_id = $1 and id <> $2 and id not in
           (select id from core.push_subscriptions where account_id = $1 and id <> $2 order by created_at desc, id limit $3)`,
        [who.accountId, row.id, PUSH_PER_ACCOUNT - 1],
      );
      return row;
    });
  }

  /** The caller's own subscription only; one that is not there is off already. */
  async unsubscribe(accountId: string, endpoint: string): Promise<{ removed: boolean }> {
    return this.core(async (tx) => ({ removed: !!(await tx.query(`delete from core.push_subscriptions where account_id = $1 and endpoint = $2`, [accountId, endpoint])).rowCount }));
  }

  /** One job. Returns what has to be tried again. */
  async deliver(job: PushJob): Promise<PushJob[]> {
    const again: PushJob[] = [];
    for (const item of job.items) {
      const failed = await this.deliverItem(job, item);
      if (!failed.length) continue;
      const attempt = (job.attempt ?? 1) + 1;
      if (attempt <= ATTEMPTS) again.push({ tenantId: job.tenantId, recipient: job.recipient, items: [item], to: failed, attempt });
      else console.error(`[push] given up on ${failed.length} browser(s) after ${ATTEMPTS} attempts`);
    }
    return again;
  }

  private async deliverItem(job: PushJob, itemId: string): Promise<string[]> {
    const recipient = await this.k.db.tx(job.tenantId, SYSTEM_ACTOR_ID, async (tx) => {
      await as(tx, CORE_ROLE);
      return (await tx.query(`select recipient_id from core.inbox_item where id = $1 and state = 'open' and archived_at is null`, [itemId])).rows[0]?.recipient_id as string | undefined;
    });
    if (!recipient) return [];
    const targets = await this.targets(job.tenantId, recipient, job.to);
    if (!targets.length) return [];
    const message = await this.messageFor(job.tenantId, recipient, itemId);
    if (!message) return [];
    const results = await Promise.all(targets.map((t) => this.send(t, t.stale ? { ...message, title: 'Something new in Koles', body: 'Open Koles and confirm it is you to read it.' } : message, itemId)));
    return targets.filter((_, i) => results[i] === 'again').map((t) => t.id);
  }

  /** The person's browsers where they are still signed in. */
  private targets(tenantId: string, accountId: string, only?: string[]): Promise<Target[]> {
    return this.core(
      async (tx) =>
        (
          await tx.query(
            `select p.id, p.endpoint, p.p256dh, p.auth,
                    $3 and s.verified_at < now() - make_interval(days => $4) and exists (select 1 from core.tenant t where t.id = $5 and t.kind = 'team') as stale
             from core.push_subscriptions p join core.session s on s.id = p.session_id
             where p.account_id = $1 and s.expires_at > now() and ($2::uuid[] is null or p.id = any($2::uuid[]))`,
            [accountId, only ?? null, this.mail, REAUTH_DAYS, tenantId],
          )
        ).rows as Target[],
    );
  }

  /** What the recipient sees of the item right now; null — nothing any more. */
  private async messageFor(tenantId: string, recipient: string, itemId: string): Promise<PushMessage | null> {
    const e = await entityById(this.k, tenantId, recipient, itemId).catch((err: unknown) => {
      if (err instanceof KolesError) return null; // they left the space
      throw err;
    });
    if (!e) return null;
    const d = e.data as unknown as InboxItemData;
    const { slug, name } = await this.k.db.tx(tenantId, recipient, async (tx) => {
      await as(tx, CORE_ROLE);
      return (await tx.query(`select t.slug, (select a.name from core.account a where a.id = $2) as name from core.tenant t where t.id = $1`, [tenantId, d.actorId])).rows[0] as { slug: string; name: string | null };
    });
    return {
      title: name ? `${name} ${d.title}` : d.title,
      body: [d.context, d.preview].filter(Boolean).join('\n'),
      tag: itemId,
      url: `${spacePathOf(slug)}/inbox`,
    };
  }

  private async send(t: Target, message: PushMessage, itemId: string): Promise<'done' | 'again'> {
    const host = new URL(t.endpoint).host; // the rest of the address is a secret of the browser
    let status: number;
    try {
      ({ status } = await postTo(
        t.endpoint,
        {
          authorization: vapidHeader(await this.keys(), t.endpoint, this.subject),
          'content-encoding': 'aes128gcm',
          'content-type': 'application/octet-stream',
          ttl: String(TTL_S),
          urgency: 'high',
          // a newer push about the same item takes the place of one that has not arrived
          topic: itemId.replaceAll('-', ''),
        },
        encryptPush(JSON.stringify(message), t),
        this.net,
        { timeoutMs: TIMEOUT_MS },
      ));
    } catch (e) {
      this.metrics.failed++;
      if (e instanceof FetchRefused && /public/.test(e.message)) {
        console.error(`[push] ${host} is not a public address any more: not sent`);
        return 'done';
      }
      return 'again';
    }
    if (status >= 200 && status < 300) {
      this.metrics.sent++;
      await this.core((tx) => tx.query(`update core.push_subscriptions set last_used_at = now() where id = $1`, [t.id]));
      return 'done';
    }
    if (status === 404 || status === 410) {
      this.metrics.gone++;
      await this.core((tx) => tx.query(`delete from core.push_subscriptions where id = $1`, [t.id]));
      return 'done';
    }
    this.metrics.failed++;
    if (status === 429 || status >= 500) return 'again';
    console.error(`[push] ${host} refused a message: ${status}`);
    return 'done';
  }
}

