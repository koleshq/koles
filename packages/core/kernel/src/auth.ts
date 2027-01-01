/**
 * Sign-in (ADR 0012 §2, ADR 0016 §8): Better Auth for the primitives only — a 6-digit code by email, Google when
 * configured, device sessions (≤ 5 accounts per device), 30-day sliding sessions. No passwords, no `organization`
 * plugin (ADR 0004): spaces and membership are ours, in `core` (spaces.ts).
 *
 * Better Auth writes the four global identity tables of `core` through its drizzle adapter over a small pool of its
 * own whose connections run as the core role — the request pool (`Db`) starts every transaction role-less.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { betterAuth, type BetterAuthPlugin } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { emailOTP, multiSession } from 'better-auth/plugins';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { adminEmailOf, authSecretOf, DEV_AUTH_SECRET, registrationModeOf } from './config.ts';
import { CORE_ROLE, surviveLostConnections } from './db.ts';
import type { Kernel } from './kernel.ts';
import type { Mailer } from './mailer.ts';
import { limitFromEnv, RateLimit } from './rate-limit.ts';
import { hasAccount, hasPeople, mayRegister, type Registration } from './registration.ts';
import * as schema from './schema.ts';
import { hasControls, NAME_MAX, onAccountCreated, plainName } from './spaces.ts';
import { isSystemEmail, SYSTEM_ACTOR_ID } from './system.ts';

/** Sign-in entry points that name an address in the body: the system actor's is refused there, before a code is sent. */
const ADDRESS_PATHS = new Set(['/email-otp/send-verification-otp', '/sign-in/email-otp', '/email-otp/check-verification-otp', '/email-otp/verify-email']);

export const OTP_TTL_S = 10 * 60;
export const OTP_ATTEMPTS = 5;
export const MAX_DEVICE_SESSIONS = 5;
export const SESSION_DAYS = 30;
/** Team spaces ask for the code again when the last sign-in proof is older than this (ADR 0012, consequences). */
export const REAUTH_DAYS = 7;
/** Sign-in codes: how many may be asked for within this window, per address and per client (KOLES_LOGIN_CODES_PER_*). */
export const CODE_WINDOW_S = 15 * 60;
export const CODE_LIMITS: CodeLimits = { perEmail: 5, perIp: 30 };
/** The client's address as this server established it (http.ts); whatever the client itself sent here is dropped. */
export const CLIENT_IP_HEADER = 'x-koles-client-ip';

export interface CodeLimits {
  perEmail: number;
  perIp: number;
}

export interface AuthOptions {
  kernel: Kernel;
  mailer: Mailer;
  /** Where the web app is served; links in letters and the sign-in origin check use it. */
  publicUrl: string;
  /** KOLES_DEV=1: a fixed dev secret is allowed. Otherwise KOLES_AUTH_SECRET must be set. */
  dev?: boolean;
  secret?: string;
  google?: { clientId: string; clientSecret: string } | null;
  /** Who may create an account; default: anyone in development, otherwise invited people only. */
  registration?: Registration;
  /** False: a server without a mail server (ADR 0026) — no codes, and nobody is asked for one again. Default: there is mail. */
  mail?: boolean;
  /** Null: no limits (development, where every request comes from this machine). */
  codeLimits?: CodeLimits | null;
  /** How long a session lives, used or not, and a stricter cookie: the demo's. Default: 30 days from the last use, `lax`. */
  session?: { seconds: number; sameSite: 'strict' };
  /** More ways to sign in, of a Pro build (ADR 0025). They come after the core's own and add; none of the guards here is theirs to lift. */
  plugins?: readonly BetterAuthPlugin[];
}

type AuthEnv = Pick<AuthOptions, 'secret' | 'google' | 'dev' | 'registration' | 'codeLimits'>;

/** Env → options (KOLES_AUTH_SECRET, KOLES_GOOGLE_CLIENT_ID/SECRET, KOLES_REGISTRATION_MODE, …). Throws at startup when a production secret is missing. */
export function authEnv(dev: boolean, source: Record<string, string | undefined> = process.env): AuthEnv {
  const env: Record<string, string | undefined> = { ...source, KOLES_DEV: dev ? '1' : undefined };
  const id = env.KOLES_GOOGLE_CLIENT_ID;
  const secret = env.KOLES_GOOGLE_CLIENT_SECRET;
  const limit = (name: string, dflt: number) => limitFromEnv(env, name, dflt);
  return {
    dev,
    secret: authSecretOf(env),
    google: id && secret ? { clientId: id, clientSecret: secret } : null,
    registration: { mode: registrationModeOf(env), adminEmail: adminEmailOf(env), ...(dev && { freeFirst: true }) },
    codeLimits: dev ? null : { perEmail: limit('KOLES_LOGIN_CODES_PER_EMAIL', CODE_LIMITS.perEmail), perIp: limit('KOLES_LOGIN_CODES_PER_IP', CODE_LIMITS.perIp) },
  };
}

export function signInLetter(publicUrl: string, email: string, otp: string) {
  // Secondary link (ADR 0012 §2): opens the code screen pre-filled. In the fragment, so it never reaches a server log.
  const link = `${publicUrl}/login#email=${encodeURIComponent(email)}&code=${otp}`;
  return {
    to: email,
    subject: `Your Koles sign-in code: ${otp}`,
    text: `Your sign-in code is ${otp}\nIt expires in ${OTP_TTL_S / 60} minutes.\n\nOr open this link on the same device:\n${link}\n\nIf you did not try to sign in, ignore this letter.`,
    html: `<p>Your sign-in code is</p><p style="font-size:24px;letter-spacing:4px"><b>${otp}</b></p><p>It expires in ${OTP_TTL_S / 60} minutes.</p><p><a href="${link}">Sign in on this device</a></p>`,
  };
}

/** One signed-in account on this device. */
export interface DeviceSession {
  token: string;
  accountId: string;
  email: string;
  name: string;
  emailVerified: boolean;
  /** Last sign-in proof (ms since epoch). */
  verifiedAt: number;
  /** The device's default session. */
  active: boolean;
}

export function createAuth(opts: AuthOptions) {
  const secret = opts.secret ?? (opts.dev ? DEV_AUTH_SECRET : undefined);
  if (!secret) throw new Error('KOLES_AUTH_SECRET is required (a dev default exists only with KOLES_DEV=1)');
  const url = opts.kernel.db.pool.options.connectionString;
  // The role is a startup parameter, so every connection is the core role before its first query.
  const pool = surviveLostConnections(new pg.Pool({ connectionString: url, max: 5, allowExitOnIdle: true, options: `-c role=${CORE_ROLE}` }), 'auth');
  const k = opts.kernel;
  const mail = opts.mail ?? true;
  const registration: Registration = opts.registration ?? { mode: opts.dev ? 'open' : 'invite_only', adminEmail: null, ...(opts.dev && { freeFirst: true }) };
  let toldOfSetup = false;
  /** Set while the holder of the setup link gets their account: the link is the right to register. */
  const enrolling = new AsyncLocalStorage<true>();
  const limits = opts.codeLimits === undefined ? (opts.dev ? null : CODE_LIMITS) : opts.codeLimits;
  const perEmail = limits && new RateLimit(limits.perEmail, CODE_WINDOW_S * 1000);
  /** Better Auth logs a failed letter and answers "sent" — `handler` reads the failure here and tells the person. */
  const sending = new AsyncLocalStorage<{ failed: boolean }>();

  const customRules: Record<string, { window: number; max: number }> = limits
    ? {
        '/email-otp/send-verification-otp': { window: CODE_WINDOW_S, max: limits.perIp },
        '/sign-in/email-otp': { window: CODE_WINDOW_S, max: limits.perIp * 2 },
      }
    : {};

  const auth = betterAuth({
    appName: 'Koles',
    baseURL: opts.publicUrl,
    basePath: '/api/auth',
    secret,
    trustedOrigins: [opts.publicUrl],
    database: drizzleAdapter(drizzle({ client: pool }), {
      provider: 'pg',
      schema: { account: schema.account, auth_identity: schema.authIdentity, session: schema.session, verification: schema.verification },
    }),
    user: { modelName: 'account' },
    account: { modelName: 'auth_identity', accountLinking: { enabled: true } },
    session: { modelName: 'session', expiresIn: opts.session?.seconds ?? SESSION_DAYS * 24 * 3600, updateAge: 24 * 3600, disableSessionRefresh: !!opts.session },
    verification: { modelName: 'verification' },
    // `uuid`, not a function of ours: an id the library derives itself (its lock while it takes over an account whose address was
    // never proven, as an import makes them) then fits the column too. The ids of new rows are the schema's defaults.
    advanced: { database: { generateId: 'uuid' }, cookiePrefix: 'koles', ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] }, ...(opts.session && { defaultCookieAttributes: { sameSite: opts.session.sameSite } }) },
    // Per client address. Sending and trying codes have their own budgets; the rest of the endpoints share the default one.
    rateLimit: {
      enabled: !!limits,
      storage: 'memory',
      window: 10,
      max: 100,
      customRules,
    },
    emailAndPassword: { enabled: false },
    // The system actor (ADR 0017 §1) never signs in: no code is sent to its address, and no session is ever created for
    // it — the second guard also covers Google, whose address comes from the provider rather than the request body.
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        // The name goes into the letters this server sends and to everyone in the person's spaces.
        if (ctx.path === '/update-user') {
          const { name, image } = (ctx.body ?? {}) as { name?: unknown; image?: unknown };
          if (image !== undefined) throw new APIError('BAD_REQUEST', { message: 'a profile picture cannot be set' });
          if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > NAME_MAX || hasControls(name))) throw new APIError('BAD_REQUEST', { message: `a name is 1 to ${NAME_MAX} characters of plain text` });
          return;
        }
        if (!ADDRESS_PATHS.has(ctx.path)) return;
        const email = (ctx.body as { email?: unknown } | undefined)?.email;
        if (typeof email !== 'string') return; // the endpoint's own validation answers
        if (isSystemEmail(email)) throw new APIError('FORBIDDEN', { message: 'this address cannot sign in' });
        // to everyone alike: it does not tell who has an account
        if (ctx.path === '/email-otp/send-verification-otp' && !mail) throw new APIError('SERVICE_UNAVAILABLE', { message: 'This server cannot send email yet. Its administrator has to set a mail server.' });
        if (ctx.path === '/email-otp/send-verification-otp' && perEmail) {
          const wait = perEmail.take(email.trim().toLowerCase());
          if (wait) throw new APIError('TOO_MANY_REQUESTS', { message: `Too many codes for this address. Try again in ${Math.ceil(wait / 60)} min.` });
        }
      }),
    },
    socialProviders: opts.google ? { google: { clientId: opts.google.clientId, clientSecret: opts.google.clientSecret } } : {},
    plugins: [
      emailOTP({
        otpLength: 6,
        expiresIn: OTP_TTL_S,
        allowedAttempts: OTP_ATTEMPTS,
        storeOTP: 'hashed',
        sendVerificationOTP: async ({ email, otp, type }) => {
          if (type !== 'sign-in') return;
          // The answer is the same "sent" either way: it must not tell who has an account here.
          if (!(await hasAccount(k, email)) && !(await mayRegister(k, registration, email))) {
            // the screen says "sent" to everybody: the log tells the operator why nothing arrives on a new server
            if (!toldOfSetup && !registration.adminEmail && !(await hasPeople(k))) {
              toldOfSetup = true;
              console.warn('a sign-in code was asked for and not sent: nobody has an account yet. Open the setup link from this log; a restart prints a new one');
            }
            return;
          }
          try {
            await opts.mailer.send(signInLetter(opts.publicUrl, email, otp));
          } catch (e) {
            const state = sending.getStore();
            if (state) state.failed = true;
            console.error('[mail] the sign-in code was not sent:', (e as Error).message);
          }
        },
      }),
      multiSession({ maximumSessions: MAX_DEVICE_SESSIONS }),
      // typed as nothing: the core calls only the endpoints of its own two
      ...((opts.plugins ?? []) as []),
    ],
    databaseHooks: {
      session: { create: { before: async (s) => (s.userId === SYSTEM_ACTOR_ID ? false : undefined) } },
      user: {
        create: {
          before: async (user) => {
            if (isSystemEmail(user.email)) return false;
            // The guard for every way in, Google included: a code or a provider proves the address, not the right to register.
            if (!enrolling.getStore() && !(await mayRegister(k, registration, user.email))) throw new APIError('FORBIDDEN', { message: 'This server is invite-only: ask an administrator for an invite.' });
            return { data: { ...user, email: user.email.toLowerCase(), name: plainName(user.name) || user.email.split('@')[0]!.slice(0, NAME_MAX) } };
          },
          // First sign-in of this address: the personal space rule (ADR 0012 §3).
          after: async (user) => {
            await onAccountCreated(k, { id: user.id, email: user.email, emailVerified: user.emailVerified }).catch((e: unknown) => console.error('[auth] personal space', e));
          },
        },
      },
    },
  });

  type Raw = { session: { token: string }; user: { id: string; email: string; name: string; emailVerified: boolean } };
  /** Sign-in proof times; sessions are created only by a sign-in, so `verified_at` defaults to the insert time. */
  async function withProof(list: Raw[], activeToken: string | null): Promise<DeviceSession[]> {
    if (!list.length) return [];
    const rows = (await pool.query(`select token, verified_at from core.session where token = any($1)`, [list.map((s) => s.session.token)])).rows as Array<{ token: string; verified_at: Date }>;
    const at = new Map(rows.map((r) => [r.token, new Date(r.verified_at).getTime()]));
    return list
      .filter((s) => at.has(s.session.token))
      .map((s) => ({
        token: s.session.token,
        accountId: s.user.id,
        email: s.user.email,
        name: s.user.name,
        emailVerified: s.user.emailVerified,
        verifiedAt: at.get(s.session.token)!,
        active: s.session.token === activeToken,
      }));
  }

  return {
    auth,
    google: !!opts.google,
    /** Whether codes can be sent. */
    mail,
    /** The first administrator comes in by the printed link: codes cannot be sent, or nothing says whose the server is (ADR 0026). */
    setupLink: !opts.dev && (!mail || !registration.adminEmail),
    registration,
    /** Better Auth's endpoints (`/api/auth/*`) for one request; `clientIp` — as the server established it, null if it could not. */
    async handler(req: Request, clientIp: string | null): Promise<Response> {
      const headers = new Headers(req.headers);
      headers.delete(CLIENT_IP_HEADER);
      if (clientIp) headers.set(CLIENT_IP_HEADER, clientIp);
      const state = { failed: false };
      const res = await sending.run(state, () => auth.handler(new Request(req, { headers })));
      return state.failed ? Response.json({ message: 'We could not send the email. Try again later or tell your administrator.' }, { status: 502 }) : res;
    },
    /** A session without a letter, for an account that exists: the demo sign-in, whose caller has checked the password. */
    async enter(headers: Headers, email: string): Promise<Response> {
      const otp = await auth.api.createVerificationOTP({ body: { email, type: 'sign-in' } });
      return auth.api.signInEmailOTP({ headers, body: { email, otp }, asResponse: true });
    },
    /** The first administrator's account with a session, for whoever claimed the setup link (bootstrap.ts). */
    async enroll(headers: Headers, person: { email: string; name: string }): Promise<Response> {
      return enrolling.run(true, async () => {
        const otp = await auth.api.createVerificationOTP({ body: { email: person.email, type: 'sign-in' } });
        return auth.api.signInEmailOTP({ headers, body: { email: person.email, otp, name: person.name }, asResponse: true });
      });
    },
    /** The active session of the device (the one Better Auth's cookie names), or null. */
    async active(headers: Headers): Promise<DeviceSession | null> {
      const s = (await auth.api.getSession({ headers })) as Raw | null;
      return s ? ((await withProof([s], s.session.token))[0] ?? null) : null;
    },
    /** Every account signed in on this device (≤ 5, multi-session), the active one first. */
    async device(headers: Headers): Promise<DeviceSession[]> {
      const [active, list] = await Promise.all([auth.api.getSession({ headers }) as Promise<Raw | null>, auth.api.listDeviceSessions({ headers }) as Promise<Raw[]>]);
      const all = [...(active ? [active] : []), ...list.filter((s) => s.user.id !== active?.user.id)];
      return withProof(all, active?.session.token ?? null);
    },
    /** Make one device session the default one (the response carries the cookie). */
    setActive: (headers: Headers, sessionToken: string) => auth.api.setActiveSession({ headers, body: { sessionToken }, asResponse: true }),
    /** Sign one account out of this device; Better Auth moves the default to another session (the response carries the cookies). */
    revoke: (headers: Headers, sessionToken: string) => auth.api.revokeDeviceSession({ headers, body: { sessionToken }, asResponse: true }),
    /** Dev/test hook: pretend the last sign-in proof of these sessions happened `days` earlier. */
    age: (tokens: string[], days: number) => pool.query(`update core.session set verified_at = verified_at - make_interval(days => $2) where token = any($1)`, [tokens, days]),
    close: () => pool.end(),
  };
}

export type Auth = ReturnType<typeof createAuth>;
