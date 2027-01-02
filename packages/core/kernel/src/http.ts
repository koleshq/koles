/**
 * HTTP + WebSocket surface generated from the registry (principle 9: the SPA is the first consumer of this API).
 *   POST /v1/commands/:name   POST /v1/queries/:name   (module commands and the space-scoped core.* commands)
 *   GET  /v1/sync/bootstrap   GET  /v1/sync/changes?since=   WS /v1/ws?space=<slug>
 *   GET  /v1/openapi.json     GET  /v1/ai/tools   (what the caller may use in the space, nothing about the rest — ADR 0023)
 *   POST /v1/ai/plan  POST /v1/ai/apply  POST /v1/ai/undo  POST /v1/ai/suggest   (AI v0: draft → confirm → one transaction → undo)
 *   POST /v1/ai/ask   POST /v1/ai/catchup   (AI v1, ADR 0018 §4: an answer with citations, in the viewers' shared rights; a catch-up)
 *                     (`/v1/ai/ask { post: true, discussionId, messageId }` — `@ai`: the server posts the answer, `source: ai`, D52)
 *   POST /v1/batch            POST /v1/undo                 (command transaction of several commands; undo it as one, ADR 0016 §4)
 *   GET  /v1/me               PUT  /v1/modules/:name        (owner/admin: enable/disable for the space)
 *   PUT  /v1/me/time-zone     (the account's IANA time zone, ADR 0017 §2 — the client sends the browser's)
 *   GET  /v1/search?q=&types=&limit=                         (entities of the space the caller may read, ADR 0016 §2)
 *   GET  /v1/entities/page?type=&aclRef=&parent=&before=&limit=   GET /v1/entities?owner=&type=&cursor=   (pages, ADR 0018 §1)
 *   GET  /v1/entities/:id/restricted?fields=               (the audited read of restricted fields, ADR 0018 §5; channel ui | api)
 *   GET  /v1/entities/:id/reads?field=&before=&limit=      (the audit of those reads for one object and what is seen through it,
 *   GET  /v1/reads?types=&field=&before=&limit=            and for the space — owners/admins and the type's `readAudit`, ADR 0021)
 *   GET  /v1/messages/:id/revisions                         (earlier texts of a message, to its viewers — ADR 0018 §2, D42)
 *   GET  /v1/inbox/signals                                  ("not for me" per producer and kind — owners/admins, ADR 0018 §3)
 *   POST /v1/files?parent=&name=[&durationMs=]   GET /v1/files/usage     GET /v1/files/:id[?download=1&account=]   (files, ADR 0016 §1;
 *     an audio upload is queued for its transcript — the job `core.file.transcribe`, ADR 0018 §4 / D40)
 *   POST /v1/spaces           GET  /v1/space/invites        GET /v1/invites/:token   POST /v1/invites/accept
 *   POST /v1/join             (join a team space through your mail domain, ADR 0012 §4 — at once or as a request)
 *   GET  /v1/auth-config      /api/auth/*                   (Better Auth: email code, Google, device sessions)
 *   GET  /v1/accounts         POST /v1/accounts/active      POST /v1/accounts/sign-out   (accounts signed in on this device)
 *   POST /mcp                 (MCP for agents, by a personal token instead of cookies — ADR 0023, mcp/server.ts)
 *   GET  /v1/tokens  POST /v1/tokens  DELETE /v1/tokens/:id      (the caller's tokens in the space; the token is shown once)
 *   GET  /v1/space/tokens  GET|PUT /v1/space/api-policy  GET /v1/space/api-calls   (owners and admins)
 *   GET|PUT /v1/files/ticket/:ticket   (a file's bytes by a link an agent got, 5 minutes)
 *   /.well-known/oauth-*  /oauth/*  /v1/oauth/*  GET /v1/space/oauth-grants   (OAuth 2.1 for MCP — ADR 0024, oauth/http.ts)
 *   POST /v1/demo/sign-in     (KOLES_DEMO_LOGIN=1 only: the one demo account of a public stand, by a password — ADR 0024)
 *   POST /v1/demo/enter       (KOLES_DEMO=1 only: a workspace of the demo for this browser — ADR 0029, demo/http.ts)
 *   POST /v1/auth/bootstrap   (a server without accounts, and without SMTP or KOLES_ADMIN_EMAIL: the first administrator, by the link it printed — ADR 0026)
 *   GET  /v1/push/vapid-public-key  POST|DELETE /v1/push/subscribe   (web push of the caller's account in this browser — ADR 0026)
 *   /v1/webhooks*  /v1/incoming-webhooks*  POST /v1/hooks/:token   (webhooks, outgoing and incoming — ADR 0027, webhooks/http.ts)
 *   GET  /v1/dev/mail?to=     POST /v1/dev/age-session      (KOLES_DEV=1 only: the dev mailbox, the 7-day re-check hook)
 *   POST /v1/dev/reset-space  (KOLES_DEV=1 only: recreate the space's data with a new epoch — clients drop their caches)
 *   POST /internal/commands/:name  POST /internal/queries/:name  GET /internal/manifest   (process-to-process)
 *
 * Who: the device's Better Auth session cookies (≤ 5 accounts) → the account that is a member of the space, or the one
 * pinned by `x-koles-account`. Where: the space slug in `x-koles-space` (WebSocket: `?space=&account=`) → tenant,
 * checked against core.membership on every request (ADR 0012, grill R6). No session → 401 `unauthenticated`; none of
 * the accounts is a member (or no such space — a link never tells which) → 403 `not_a_member`; a team space whose last
 * sign-in proof is older than 7 days → 401 `reauth_required`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import type { Server } from 'node:http';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createNodeWebSocket } from '@hono/node-ws';
import { serve, type HttpBindings } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { as, CORE_ROLE } from './db.ts';
import { Kernel, KolesError } from './kernel.ts';
import { bootstrap, changes, needsReset, syncHead } from './sync.ts';
import { entityById, page } from './graph.ts';
import { revisions } from './discussion.ts';
import { inboxSignals } from './inbox.ts';
import { search } from './search.ts';
import { RealtimeHub } from './realtime.ts';
import type { CollabMessage } from './collab-hub.ts';
import { openapi } from './openapi.ts';
import { AI_LIMITS, applyPlan, askFor, catchupOf, postAnswer, CATCHUP_LIMIT, planFor, pickProvider, QUESTION_MAX, suggestFor, toolsFor, type AiLimits, type AiProvider } from './ai.ts';
import { authEnv, createAuth, MAX_DEVICE_SESSIONS, REAUTH_DAYS, type Auth, type DeviceSession } from './auth.ts';
import { DevMailer } from './mailer.ts';
import { domainSpacesFor, inviteByToken, inviteTenant, pendingInvitesFor, spacesOf, tenantBySlug } from './spaces.ts';
import { downloadHeaders, ENDPOINT_ONLY, fileSpace, fileUsage, parseRange, readableFile, uploadFile } from './files.ts';
import { BlobError } from './blob/index.ts';
import { actionsOf, type Role, type Source } from './manifest.ts';
import { declaredGroups, fieldReads, groupActions, readRestricted, sessionIdOf, typeDef } from './fields.ts';
import { guardUpgrades } from './upgrade.ts';
import { isLoopbackUrl, type DemoLogin } from './config.ts';
import type { Demo } from './demo/demo.ts';
import { demoBodyBytes, demoConnections, demoServer, demoSockets, mountDemo } from './demo/http.ts';
import { DEMO_COMMANDS, ownIds } from './demo/policy.ts';
import { AI_RATE, RateLimit, type AiRate, type McpRate } from './rate-limit.ts';
import { openInvites } from './core-queries.ts';
import { apiPolicyOf, authenticate, callerOf, listTokens, newToken, TOKEN_PROOF_MS, tokenHash, TokenRequest, type TokenCaller } from './tokens.ts';
import { catalogFor, grantOf } from './mcp/catalog.ts';
import { listCalls } from './mcp/audit.ts';
import { createMcp, MCP_BODY_MAX } from './mcp/server.ts';
import { ticketKeyFrom, Tickets } from './mcp/tickets.ts';
import { authenticateAccess, isSecret } from './oauth/grants.ts';
import { mountOAuth, oauthPossible, type OAuthOptions } from './oauth/http.ts';
import { hasControls, NAME_MAX, plainName } from './spaces.ts';
import { hasAccount, hasPeople } from './registration.ts';
import { claimSetup, releaseSetup, setupOpen, setupValid } from './bootstrap.ts';
import { PushSubscriptionInput } from './push/push.ts';
import { HOOK_BODY_MAX } from './webhooks/incoming.ts';
import { mountWebhooks } from './webhooks/http.ts';
import { isSystemEmail } from './system.ts';
import { licenseView } from './license-store.ts';
import { z } from 'zod';

export interface Account {
  id: string;
  email: string;
  emailVerified: boolean;
}

/** The request context every space-scoped endpoint gets: who, in which space, as what. */
export interface Session {
  accountId: string;
  tenantId: string;
  slug: string;
  role: Role;
  /** The device session's id for the audit of restricted reads (a hash, never the token); '' outside a session. */
  sid: string;
  email: string;
  /** The last sign-in proof, ms. */
  verifiedAt: number;
}

export const SPACE_HEADER = 'x-koles-space';
/** Optional: which of the device's signed-in accounts a tab works as (ADR 0012 §6 — a tab lives in one space). */
export const ACCOUNT_HEADER = 'x-koles-account';

const STATUS: Record<KolesError['code'], 400 | 401 | 402 | 403 | 404 | 409 | 410 | 411 | 413 | 429 | 502 | 503> = {
  bad_input: 400,
  unauthenticated: 401,
  reauth_required: 401,
  license_required: 402,
  forbidden: 403,
  not_a_member: 403,
  invite_email_mismatch: 403,
  not_found: 404,
  unknown_command: 404,
  module_disabled: 409,
  conflict: 409,
  version_conflict: 409,
  last_owner: 409,
  ai_disabled: 409,
  invite_invalid: 410,
  file_too_large: 413,
  quota_exceeded: 413,
  body_too_large: 413,
  length_required: 411,
  rate_limited: 429,
  mail_failed: 502,
  unavailable: 503,
};

export interface HttpOptions {
  /** Serve the built SPA from here (production image). */
  webDist?: string;
  /** Dev conveniences: the dev mailbox endpoint and the fixed dev auth secret (never in production). */
  dev?: boolean;
  /** The AI provider; default `pickProvider()` — null (AI is off) unless KOLES_ANTHROPIC_API_KEY is set. */
  ai?: AiProvider | null;
  /** Context budget and plan size (ADR 0016 §4); default 8 000 tokens, 20 candidates, 20 steps. */
  aiLimits?: AiLimits;
  /** How often AI may be asked; default `AI_RATE`, in development no limit. Null: no limit. */
  aiRate?: AiRate | null;
  /** Sign-in; created from the kernel and env on first use when not given. */
  auth?: Auth;
  /** Behind a reverse proxy: the client's address is the last one in X-Forwarded-For (KOLES_TRUST_PROXY=1). */
  trustProxy?: boolean;
  /** MCP at `/mcp` (ADR 0023); null — off, the path answers 404. Its limits: absent — the defaults, null — none. */
  mcp?: { rate?: McpRate | null; maxChars?: number } | null;
  /** OAuth for `/mcp` (ADR 0024); null — off, only personal tokens. Never without https, except on this machine. */
  oauth?: OAuthOptions | null;
  /** The demo account of a public stand (KOLES_DEMO_LOGIN=1); absent — there is no such way in. */
  demo?: DemoLogin | null;
  /** A public demo (KOLES_DEMO=1, ADR 0029); absent — an ordinary server. */
  demoMode?: Demo | null;
  /** The setup link of a server without a mail server or without KOLES_ADMIN_EMAIL (bootstrap.ts); absent — there is no such way in. */
  setup?: { adminEmail: string | null } | null;
  /** The header in which the operator's platform names the client (KOLES_CLIENT_IP_HEADER); wins over `trustProxy`. */
  clientIpHeader?: string;
  /** Signs the links to files agents get; absent — a key of this process. */
  ticketKey?: Buffer;
  /** The clock (ms) for the 7-day re-check of team spaces; tests move it. */
  now?: () => number;
}

const MiB = 1024 * 1024;
/** The largest request body, read into memory whole. A file upload is streamed and has limits of its own. */
export const BODY_MAX_BYTES = { auth: 64 * 1024, api: 4 * MiB, internal: 16 * MiB } as const;
/** The largest message a client may send over the WebSocket: an edit of a document (`COLLAB_LIMITS.updateBytes`) in base64. */
export const WS_MAX_BYTES = 1 * MiB;
/** Open sockets of one account — tabs and devices. */
export const WS_PER_ACCOUNT = 50;
/** While a person writes over a socket, the session behind it is looked at again this often. */
const WS_RECHECK_MS = 60_000;
const IDEMPOTENCY_KEY_MAX = 200;

/**
 * A client's idempotency key in the space's log. The person's own prefix keeps it apart from other people's keys and from
 * the ones the server makes for jobs, events and batches.
 */
function clientKey(accountId: string, key: string | undefined): string | undefined {
  if (!key) return undefined;
  if (key.length > IDEMPOTENCY_KEY_MAX) throw new KolesError('bad_input', `an idempotency key is at most ${IDEMPOTENCY_KEY_MAX} characters`);
  return `c:${accountId}:${key}`;
}

const Focus = z.array(z.uuid()).max(20).optional();
const Today = z.iso.date().optional();
const PlanBody = z
  .object({ text: z.string().max(20_000).default(''), focus: Focus, intent: z.enum(['auto', 'items', 'breakdown', 'extract']).optional(), sources: z.array(z.uuid()).min(1).max(20).optional(), today: Today })
  .refine((b) => b.text.trim() || b.sources?.length, { message: 'text or sources', path: ['text'] });
const AskBody = z.object({ question: z.string().min(1).max(QUESTION_MAX), scope: z.uuid().optional(), shared: z.boolean().optional(), today: Today });
/** D52: `@ai` in a discussion — the server answers the caller's `@ai` message and posts the answer (`source: 'ai'`). */
const AskPostBody = z.object({ post: z.literal(true), discussionId: z.uuid(), messageId: z.uuid(), thread: z.boolean().optional(), today: Today });
const CatchupBody = z.object({ discussionId: z.uuid().optional(), since: z.iso.datetime({ offset: true }).optional(), limit: z.number().int().min(1).max(CATCHUP_LIMIT.max).optional() });
/** The version of the object a change was made from (docs/concurrent-edits.md). */
const ExpectedVersion = z.number().int().min(1).max(2_147_483_647);
const Step = z.object({ command: z.string().min(1).max(200), input: z.unknown(), expectedVersion: ExpectedVersion.optional() });
const ApplyBody = z.object({ runId: z.uuid(), steps: z.array(Step).min(1) });
const SuggestBody = z.object({ text: z.string().min(1).max(20_000), action: z.enum(['rephrase']), focus: Focus, today: Today });
/** `txId` — the client's own (ADR 0017 §4): a retry of the same txId by the same person returns the first result. */
const BatchBody = z.object({ txId: z.uuid().optional(), steps: z.array(Step).min(1) });

/** The first administrator of a server without a mail server: the token of the printed link, who they are, their first space. */
const SetupBody = z.object({
  token: z.string().min(1).max(200),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(320)
    .regex(/^\S+@\S+\.\S+$/)
    .optional(),
  name: z.string().trim().min(1).max(NAME_MAX).refine((s) => !hasControls(s)),
  space: z.string().trim().min(1).max(80).refine((s) => !hasControls(s)),
});

/** `?durationMs=` of an upload: a whole number of ms under a day, else none. */
const durationOf = (v: string | undefined) => {
  const ms = Number(v);
  return Number.isFinite(ms) && ms > 0 && ms < 86_400_000 ? Math.round(ms) : undefined;
};

/** `If-Match: "7"` says the same as `expectedVersion: 7` in the body; `*` — any version. */
function expectedOf(body: { expectedVersion?: unknown }, ifMatch: string | undefined): number | undefined {
  const { expectedVersion } = parseBody(z.object({ expectedVersion: ExpectedVersion.optional() }), { expectedVersion: body?.expectedVersion });
  if (ifMatch === undefined || ifMatch.trim() === '*') return expectedVersion;
  const tag = /^(?:W\/)?"?([1-9]\d{0,9})"?$/.exec(ifMatch.trim())?.[1];
  if (!tag) throw new KolesError('bad_input', 'If-Match is the version of the object: "7"');
  if (expectedVersion !== undefined && expectedVersion !== Number(tag)) throw new KolesError('bad_input', 'If-Match and expectedVersion name different versions');
  return parseBody(ExpectedVersion, Number(tag));
}

function parseBody<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body);
  if (!r.success) throw new KolesError('bad_input', 'invalid request body', z.treeifyError(r.error));
  return r.data;
}

const only = <T>(all: Record<string, T>, has: ReadonlyMap<string, unknown>) => Object.fromEntries(Object.entries(all).filter(([n]) => has.has(n)));
const numberOf = (v: string | undefined) => (v && /^\d{1,15}$/.test(v) ? Number(v) : undefined);

/** Refuses a request whose body is larger, before it is read. */
const limitBody = (maxSize: number) =>
  bodyLimit({
    maxSize,
    onError: () => {
      throw new KolesError('body_too_large', `a request body is at most ${maxSize} bytes`);
    },
  });

/** What a client says over the WebSocket, or null when it is not a message of ours. */
function parseMessage(raw: string): ({ cursor?: number; epoch?: string } & CollabMessage) | null {
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

const toAccount = (d: DeviceSession): Account => ({ id: d.accountId, email: d.email, emailVerified: d.emailVerified });

const digest = (v: string) => createHash('sha256').update(v).digest();

export function createHttp(k: Kernel, hub: RealtimeHub | null, opts: HttpOptions = {}) {
  const app = new Hono<{ Variables: { session: Session; account: Account; visitor?: string; seat?: string } }>();
  // Closures returned by @hono/node-ws, not `this`-bound methods.
  // eslint-disable-next-line typescript/unbound-method
  const { injectWebSocket, upgradeWebSocket, wss } = createNodeWebSocket({ app });
  // An open socket that breaks the protocol or drops: `ws` closes it, but an `error` without a listener would end the process.
  wss.on('connection', (ws: EventEmitter) => ws.on('error', () => {}));
  wss.options.maxPayload = WS_MAX_BYTES;
  const provider = opts.ai === undefined ? pickProvider() : opts.ai;
  const needAi = (): AiProvider => {
    if (!provider) throw new KolesError('ai_disabled', 'AI is off on this server: its administrator can turn it on with an API key');
    return provider;
  };
  const aiLimits = opts.aiLimits ?? AI_LIMITS;
  /** AI traffic reaches the console only in dev, and only as counters plus the caller's own words — never context objects. */
  const aiLog = (what: string, fields: Record<string, unknown>) => {
    if (opts.dev) console.log(`[ai] ${what}`, JSON.stringify(fields));
  };
  let ownAuth: Auth | undefined;
  const auth = () => opts.auth ?? (ownAuth ??= createAuth({ kernel: k, mailer: k.mailer, publicUrl: k.publicUrl, ...authEnv(!!opts.dev) }));

  app.onError((err, c) => {
    if (err instanceof KolesError && (err.code === 'rate_limited' || err.code === 'unavailable')) c.header('retry-after', String((err.details as { retryAfter?: number } | undefined)?.retryAfter ?? 60));
    if (err instanceof KolesError) return c.json({ error: { code: err.code, message: err.message, details: err.details } }, STATUS[err.code]);
    // Metadata without bytes (storage lost the object) reads as a missing file, not as a server fault.
    if (err instanceof BlobError && err.code === 'not_found') return c.json({ error: { code: 'not_found', message: 'file not found' } }, 404);
    // what went wrong inside is for the log: it may name tables, and what is in other spaces
    console.error('[http]', err);
    return c.json({ error: { code: 'internal', message: opts.dev ? err.message : 'something went wrong on the server' } }, 500);
  });

  const now = opts.now ?? Date.now;

  /* ------------------------------------------------------------ in front of every request */

  /** A browser says which page a request comes from; only the app's own pages may change anything. Other clients send no Origin. */
  const foreign = (origin: string | undefined) => !!origin && origin !== k.publicUrl && !(opts.dev && URL.canParse(origin) && isLoopbackUrl(origin));
  const checkOrigin = (c: Context) => {
    if (foreign(c.req.header('origin'))) throw new KolesError('forbidden', 'this request comes from another site');
  };
  const https = k.publicUrl.startsWith('https://');
  /** The app's page: its own scripts only, never inside a frame. The API and files answer with their own rules. */
  const PAGE_CSP = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    `connect-src 'self' ${k.publicUrl.replace(/^http/, 'ws')}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
  app.use('*', async (c, next) => {
    // the token endpoints know no cookies: what they do depends on the body alone, so the page asking does not matter
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && !/^\/oauth\/(?:token|register|revoke)$/.test(c.req.path)) checkOrigin(c);
    await next();
    c.header('x-content-type-options', 'nosniff');
    c.header('referrer-policy', 'strict-origin-when-cross-origin');
    if (https) c.header('strict-transport-security', 'max-age=31536000');
    if (!/^\/(?:v1|api|internal|mcp|\.well-known)(?:\/|$)/.test(c.req.path)) {
      c.header('x-frame-options', 'DENY');
      c.header('content-security-policy', PAGE_CSP);
    }
  });

  /** The socket's peer; the header is read only when the operator says a proxy of theirs sets it. */
  let warned = false;
  const clientIp = (c: Context): string | null => {
    const named = opts.clientIpHeader && c.req.header(opts.clientIpHeader)?.trim();
    if (named) return named;
    if (!opts.trustProxy && !opts.clientIpHeader && !opts.dev && !warned && c.req.header('x-forwarded-for')) {
      warned = true;
      console.warn('requests come through a proxy (X-Forwarded-For), but KOLES_TRUST_PROXY is not 1: the sign-in limit per client address counts everyone behind it as one');
    }
    const forwarded = opts.trustProxy ? c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim() : undefined;
    return forwarded || ((c.env as Partial<HttpBindings> | undefined)?.incoming?.socket.remoteAddress ?? null);
  };

  /** For a demo, where the address is half of a key: without the header the operator named it is unknown, and not the proxy's. */
  const visitorIp = (c: Context): string | null => (!opts.clientIpHeader && !opts.trustProxy) || c.req.header(opts.clientIpHeader ?? 'x-forwarded-for')?.trim() ? clientIp(c) : null;

  const { demoMode } = opts;
  if (demoMode) mountDemo(app, demoMode, { auth, clientIp: visitorIp });
  const apiBody = limitBody(demoMode ? demoBodyBytes : BODY_MAX_BYTES.api);
  app.use('/api/*', limitBody(BODY_MAX_BYTES.auth));
  app.use('/v1/*', (c, next) => (c.req.path === '/v1/files' || c.req.path.startsWith('/v1/files/ticket/') ? next() : apiBody(c, next)));
  app.use('/v1/hooks/*', limitBody(HOOK_BODY_MAX));
  app.use('/mcp', limitBody(MCP_BODY_MAX));
  app.use('/internal/*', limitBody(BODY_MAX_BYTES.internal));

  /** The account a request acts as: the pinned one (`x-koles-account`, must be signed in on this device) or the device default. */
  async function signedIn(headers: Headers, pin = headers.get(ACCOUNT_HEADER)): Promise<DeviceSession> {
    const active = await auth().active(headers);
    if (active && (!pin || pin === active.accountId)) return active;
    const all = await auth().device(headers);
    const d = pin ? all.find((x) => x.accountId === pin) : all[0];
    if (!d) throw new KolesError('unauthenticated', pin ? 'that account is not signed in on this device' : 'sign in first');
    return d;
  }

  const stale = (d: DeviceSession, kind: string) => auth().mail && kind === 'team' && now() - d.verifiedAt > REAUTH_DAYS * 86_400_000;

  /**
   * Account × space → role. The space opens through any account signed in on this device that is a member of it
   * (the pinned one, else the default, else any other) — the switcher changes the space, the account follows.
   * No member among them → 403 not_a_member (an unknown slug answers the same). A team space whose last sign-in
   * proof is older than 7 days → 401 reauth_required with the account's email. In a demo only the session of the seat the
   * request came from opens anything (`seat`, demo/seats.ts), whatever the cookies say.
   */
  async function inSpace(headers: Headers, slug: string | undefined, seat?: string): Promise<Session> {
    if (!slug) throw new KolesError('bad_input', `the ${SPACE_HEADER} header names the space`);
    const pin = headers.get(ACCOUNT_HEADER);
    const t = await tenantBySlug(k, slug);
    const rolesOf = async (ids: string[]) =>
      t
        ? await k.db.tx(t.id, ids[0]!, async (tx) => {
            await as(tx, CORE_ROLE);
            const rows = (await tx.query(`select account_id, role from core.membership where account_id = any($1)`, [ids])).rows;
            return new Map(rows.map((r) => [r.account_id as string, r.role as Role]));
          })
        : new Map<string, Role>();
    const active = await auth().active(headers);
    let cands: DeviceSession[] = active && (!pin || pin === active.accountId) ? [active] : [];
    let roles = cands.length ? await rolesOf([cands[0]!.accountId]) : new Map<string, Role>();
    if (!t || !roles.size || stale(cands[0]!, t.kind)) {
      const all = await auth().device(headers);
      if (!all.length) throw new KolesError('unauthenticated', 'sign in first');
      cands = pin ? all.filter((d) => d.accountId === pin) : all;
      if (!cands.length) throw new KolesError('unauthenticated', 'that account is not signed in on this device');
      roles = await rolesOf(cands.map((d) => d.accountId));
    }
    const members = cands.filter((d) => roles.has(d.accountId));
    if (!t || !members.length) throw new KolesError('not_a_member', 'none of your accounts is a member of this space', { accounts: cands.map((d) => d.email) });
    const d = members.find((m) => !stale(m, t.kind));
    if (!d) throw new KolesError('reauth_required', 'confirm it is you: enter the code we email you', { accountId: members[0]!.accountId, email: members[0]!.email });
    const sid = d.token ? sessionIdOf(d.token) : '';
    if (demoMode && (!seat || sid !== seat)) throw new KolesError('unauthenticated', 'sign in first');
    demoMode?.budget.request(d.accountId);
    return { accountId: d.accountId, tenantId: t.id, slug: t.slug, role: roles.get(d.accountId)!, sid, email: d.email, verifiedAt: d.verifiedAt };
  }

  const withAccount = async (c: Context, next: () => Promise<void>) => {
    c.set('account', toAccount(await signedIn(c.req.raw.headers)));
    await next();
  };
  /** A visitor of a demo waits for their turn; an ordinary server has none. */
  const inTurn = async (c: Context, accountId: string, next: () => Promise<void>) => {
    // `/x/*` stands for `/x` too: a request that comes here twice has its turn already
    if (!demoMode || c.get('visitor')) return next();
    c.set('visitor', accountId);
    await demoMode.budget.turn({ accountId, ip: clientIp(c) }, next);
  };
  const authed = async (c: Context, next: () => Promise<void>) => {
    const s = await inSpace(c.req.raw.headers, c.req.header(SPACE_HEADER), c.get('seat'));
    c.set('session', s);
    await inTurn(c, s.accountId, next);
  };
  // these find out for themselves who asks
  if (demoMode)
    for (const p of ['/v1/me', '/v1/accounts'])
      app.use(p, async (c, next) => {
        const d = await auth().active(c.req.raw.headers);
        await (d ? inTurn(c, d.accountId, next) : next());
      });
  // Hono middleware: return a Response to short-circuit, otherwise fall through to next().
  // eslint-disable-next-line typescript/consistent-return
  const internal = async (c: Context, next: () => Promise<void>) => {
    if (!k.checkInternal(c.req.header('x-koles-internal'))) return c.json({ error: { code: 'forbidden', message: 'internal only' } }, 403);
    await next();
  };
  const manager = (s: Session) => {
    if (s.role !== 'owner' && s.role !== 'admin') throw new KolesError('forbidden', 'only an owner or admin may do this');
  };

  /* ------------------------------------------------------------ sign-in */

  app.on(['GET', 'POST'], '/api/auth/*', (c) => auth().handler(c.req.raw, clientIp(c)));
  const { demo, setup } = opts;
  /** Nobody is here yet: how the first administrator comes in. After an hour the link is dead, and a sign-in form would still help nobody. */
  const waiting = async (): Promise<{ email: 'fixed' | 'ask'; expired?: true } | null> => {
    if (!setup) return null;
    const open = await setupOpen(k, now());
    if (!open && (await hasPeople(k))) return null;
    return { email: setup.adminEmail ? 'fixed' : 'ask', ...(!open && { expired: true }) };
  };
  app.get('/v1/auth-config', async (c) => {
    const first = await waiting();
    return c.json({
      google: auth().google,
      emailCode: auth().mail,
      dev: !!opts.dev,
      registration: auth().registration.mode,
      ...(demo && { demo: true }),
      ...(demoMode && { demoMode: demoMode.view() }),
      // says that a link waits and whether the address is set already — not which one
      ...(first && { setup: first }),
    });
  });

  if (setup) {
    const wrong = new RateLimit(10, 15 * 60_000, now);
    app.post('/v1/auth/bootstrap', async (c) => {
      const b = parseBody(SetupBody, await c.req.json().catch(() => ({})));
      const refuse = () => {
        const ip = clientIp(c) ?? 'unknown';
        if (wrong.full(ip)) throw new KolesError('rate_limited', 'too many attempts: try again in 15 min', { retryAfter: 900 });
        wrong.take(ip);
        // one answer for wrong, used, too late and "somebody is here already"
        throw new KolesError('forbidden', 'This setup link does not work: it is wrong, was used or is older than an hour. While the server has no accounts, restarting it prints a new one.');
      };
      // The link first: whoever does not have it learns nothing about KOLES_ADMIN_EMAIL and cannot shut out the one who has.
      if (!(await setupValid(k, b.token, now()))) refuse();
      const email = setup.adminEmail ?? b.email;
      if (!email) throw new KolesError('bad_input', 'enter your email address');
      if (isSystemEmail(email) || (b.email && b.email !== email)) throw new KolesError('bad_input', 'the first administrator is the address in KOLES_ADMIN_EMAIL');
      if (!(await claimSetup(k, b.token, now()))) refuse();
      let entered: Response;
      let user: { id: string; email: string };
      try {
        entered = await auth().enroll(c.req.raw.headers, { email, name: b.name });
        if (!entered.ok) throw new Error(`sign-in answered ${entered.status}`);
        ({ user } = (await entered.json()) as { user: { id: string; email: string } });
      } catch (e) {
        await releaseSetup(k, b.token);
        throw e;
      }
      // The account is there and signed in: a space that failed can be created on the next screen.
      const space = await k
        .execute({ tenantId: randomUUID(), actorId: user.id, source: 'ui', command: 'core.space.create', input: { name: b.space, kind: 'team' } })
        .then((r) => r.result as { slug: string; name: string })
        .catch((e: unknown) => (console.error('[setup] the first space was not created:', e), null));
      console.log('the first administrator is here: the setup link no longer works');
      const headers = new Headers({ 'content-type': 'application/json', 'cache-control': 'no-store' });
      for (const line of entered.headers.getSetCookie()) headers.append('set-cookie', line);
      return new Response(JSON.stringify({ user: { id: user.id, email: user.email }, space: space && { slug: space.slug, name: space.name } }), { status: 201, headers });
    });
  }

  if (demo) {
    const wrong = new RateLimit(10, 15 * 60_000, now);
    app.post('/v1/demo/sign-in', async (c) => {
      const ip = clientIp(c) ?? 'unknown';
      if (wrong.full(ip)) throw new KolesError('rate_limited', 'too many attempts: try again in 15 min', { retryAfter: 900 });
      const b = parseBody(z.object({ email: z.string().max(320), password: z.string().max(200) }), await c.req.json().catch(() => ({})));
      // both are always compared, so the time of an answer does not say which was wrong
      const email = timingSafeEqual(digest(b.email.trim().toLowerCase()), digest(demo.email));
      const password = timingSafeEqual(digest(b.password), digest(demo.password));
      if (!email || !password) {
        wrong.take(ip);
        throw new KolesError('unauthenticated', 'wrong email or password');
      }
      if (!(await hasAccount(k, demo.email))) throw new KolesError('unauthenticated', 'the demo account has not been created yet');
      return auth().enter(c.req.raw.headers, demo.email);
    });
  }

  /* ------------------------------------------------------------ public API */

  // a demo that cannot begin its next life needs a restart, and the platform gives one to a server that is not well
  app.get('/v1/health', (c) => (demoMode?.stuck ? c.json({ ok: false }, 503) : c.json({ ok: true })));
  // Only what the caller may use here (ADR 0023): neither a stranger nor a member learns of a module that is not theirs.
  app.use('/v1/openapi.json', authed);
  app.get('/v1/openapi.json', async (c) => {
    const s = c.get('session');
    const cat = await catalogFor(k, { tenantId: s.tenantId, actorId: s.accountId }, null);
    const seen = k.manifests().filter((m) => cat.modules.some((x) => x.name === m.name));
    return c.json(openapi(seen.map((m) => ({ ...m, commands: only(m.commands, cat.commands), queries: only(m.queries, cat.queries) })), (n) => cat.commands.has(n)));
  });

  const accountRow = (id: string) =>
    k.db.systemTx(async (tx) => {
      await as(tx, CORE_ROLE);
      return (await tx.query(`select id, email, name, image, email_verified as "emailVerified", time_zone as "timeZone" from core.account where id = $1`, [id])).rows[0] as {
        id: string;
        email: string;
        name: string;
        emailVerified: boolean;
        timeZone: string | null;
      };
    });
  const accountView = async (id: string, email: string, verified: boolean) => ({
    account: await accountRow(id),
    spaces: await spacesOf(k, id),
    invites: verified ? await pendingInvitesFor(k, email) : [],
    // team spaces bound to the address's domain (grill S8): only for a verified address
    domainSpaces: verified ? await domainSpacesFor(k, id, email) : [],
  });

  app.get('/v1/me', async (c) => {
    const slug = c.req.header(SPACE_HEADER);
    if (!slug) {
      const a = toAccount(await signedIn(c.req.raw.headers));
      return c.json(await accountView(a.id, a.email, a.emailVerified));
    }
    const s = await inSpace(c.req.raw.headers, slug, c.get('seat')); // the account follows the space
    const acc = await accountRow(s.accountId);
    const data = await k.db.tx(s.tenantId, s.accountId, async (tx) => {
      const enabled = [...(await k.enabledModules(tx))];
      await as(tx, CORE_ROLE);
      const tenant = (await tx.query(`select id, name, kind, slug from core.tenant where id = $1`, [s.tenantId])).rows[0];
      const members = (await tx.query(`select a.id, a.name, a.email, m.role, a.time_zone as "timeZone" from core.membership m join core.account a on a.id = m.account_id order by a.name`)).rows;
      // mail domains bound to the space and their policy (ADR 0012 §4) — every member sees how people get in
      const domains = (await tx.query(`select domain, policy from core.tenant_domain order by created_at, domain`)).rows;
      // Groups of modules (ADR 0018 §6): who is in which — every member sees who holds them; the caller's acting groups.
      const inGroups = (await tx.query(`select group_id as "group", account_id as "accountId" from core.group_member order by added_at, account_id`)).rows as Array<{ group: string; accountId: string }>;
      const acting = new Map<string, string[]>();
      for (const m of enabled) acting.set(m, await groupActions(k, tx, m, s.accountId, s.role));
      await as(tx, CORE_ROLE);
      // Field classes (ADR 0018 §5) for the owners and admins who set them: the declared non-public fields and the overrides.
      const overrides =
        s.role === 'owner' || s.role === 'admin'
          ? ((await tx.query(`select type, field, class, (applied_at is null or applied_at < changed_at) as pending from core.field_class_override order by type, field`)).rows as Array<{
              type: string;
              field: string;
              class: string;
              pending: boolean;
            }>)
          : null;
      return { tenant, members, domains, enabled, inGroups, acting, overrides };
    });
    const view = await accountView(acc.id, acc.email, acc.emailVerified);
    // ADR 0025: what a paid module without a license would refuse is not offered. A Community build says nothing of licenses.
    await k.licenseFor(data.enabled);
    const license = await licenseView(k, { tenantId: s.tenantId, actorId: s.accountId, role: s.role });
    // Commands of the enabled modules this role (or one of the caller's groups, ADR 0018 §6) may run — what the palette
    // offers (ADR 0016 §3); the bus re-checks on every call.
    const { inGroups, acting, overrides, ...rest } = data;
    const commands = k
      .manifests()
      .filter((m) => data.enabled.includes(m.name))
      .flatMap((m) =>
        Object.entries(m.commands)
          .filter(([name, cmd]) => !cmd.system && (!demoMode || DEMO_COMMANDS.has(name)) && k.writable(m.name, name) && (actionsOf(m.permissions.roles, s.role).includes(cmd.action) || (acting.get(m.name) ?? []).includes(cmd.action)))
          .map(([name, cmd]) => ({ name, module: m.name, description: cmd.description, needsInput: ((cmd.input as { required?: unknown[] }).required?.length ?? 0) > 0 })),
      );
    const groups = [...declaredGroups(k)]
      .filter(([, g]) => data.enabled.includes(g.module))
      .map(([name, g]) => ({ name, module: g.module, actions: g.actions, members: inGroups.filter((x) => x.group === name).map((x) => x.accountId) }));
    const fields = overrides && {
      // Every entity type of the enabled modules with its declared non-public fields; the admins' classes over them.
      types: k
        .manifests()
        .filter((m) => data.enabled.includes(m.name))
        .flatMap((m) => Object.entries(m.entities).map(([t, d]) => ({ type: `${m.name}.${t}`, title: d.title, declared: d.fields ?? {} }))),
      overrides: overrides.filter((o) => typeDef(k, o.type)),
    };
    return c.json({ ...view, ...rest, role: s.role, ai: { enabled: !!provider, transcripts: !!k.transcriber }, commands, groups, ...(fields ? { fields } : {}), ...(license ? { license } : {}), ...(demoMode ? { demo: { ...demoMode.view(), ids: ownIds(s.tenantId) } } : {}), ...(s.role === 'owner' || s.role === 'admin' ? { installed: k.manifests().map((m) => ({ name: m.name, title: m.title })) } : {}) });
  });

  // The account's time zone (ADR 0017 §2): an account-level core command — there is no space, so it is journalled under
  // the account's own id. Pinned by `x-koles-account` like every account request; 400 unless an IANA name.
  app.use('/v1/me/time-zone', withAccount);
  app.put('/v1/me/time-zone', async (c) => {
    const a = c.get('account');
    const body = (await c.req.json().catch(() => ({}))) as { timeZone?: unknown };
    const r = await k.execute({ tenantId: a.id, actorId: a.id, source: 'ui', command: 'core.account.setTimeZone', input: { timeZone: body.timeZone } });
    return c.json(r.result as { timeZone: string });
  });

  if (k.webhooks) mountWebhooks(app, k, k.webhooks, { now, clientIp, authed });

  /* ------------------------------------------------------------ web push (ADR 0026) */

  const { push } = k;
  if (push) {
    // each one looks a name up; a browser says who it is again at every start of the app
    const rate = new RateLimit(120, 3_600_000, now);
    app.use('/v1/push/*', withAccount);
    app.get('/v1/push/vapid-public-key', async (c) => c.json({ publicKey: await push.publicKey() }));
    app.post('/v1/push/subscribe', async (c) => {
      const d = await signedIn(c.req.raw.headers);
      const wait = rate.take(d.accountId);
      if (wait) throw new KolesError('rate_limited', `too many attempts: try again in ${Math.ceil(wait / 60)} min`, { retryAfter: wait });
      const body = parseBody(PushSubscriptionInput, await c.req.json().catch(() => ({})));
      return c.json(await push.subscribe({ accountId: d.accountId, sessionToken: d.token }, body, c.req.header('user-agent')), 201);
    });
    app.delete('/v1/push/subscribe', async (c) => {
      const { endpoint } = parseBody(PushSubscriptionInput.pick({ endpoint: true }), await c.req.json().catch(() => ({})));
      return c.json(await push.unsubscribe(c.get('account').id, endpoint));
    });
  }

  /* ------------------------------------------------------------ accounts on this device (ADR 0012 §6) */

  app.get('/v1/accounts', async (c) => {
    const all = await auth().device(c.req.raw.headers);
    const accounts = [];
    for (const d of all) accounts.push({ ...(await accountView(d.accountId, d.email, d.emailVerified)), active: d.active });
    return c.json({ accounts, max: MAX_DEVICE_SESSIONS });
  });
  const deviceSession = async (c: Context) => {
    const { accountId } = (await c.req.json().catch(() => ({}))) as { accountId?: string };
    const d = (await auth().device(c.req.raw.headers)).find((x) => x.accountId === accountId);
    if (!d) throw new KolesError('unauthenticated', 'that account is not signed in on this device');
    return d;
  };
  app.post('/v1/accounts/active', async (c) => auth().setActive(c.req.raw.headers, (await deviceSession(c)).token));
  app.post('/v1/accounts/sign-out', async (c) => auth().revoke(c.req.raw.headers, (await deviceSession(c)).token));

  /* ------------------------------------------------------------ spaces */

  app.use('/v1/spaces', withAccount);
  app.post('/v1/spaces', async (c) => {
    const a = c.get('account');
    const body = (await c.req.json().catch(() => ({}))) as { name?: unknown; kind?: unknown };
    const r = await k.execute({ tenantId: randomUUID(), actorId: a.id, source: 'ui', command: 'core.space.create', input: body });
    return c.json(r);
  });

  app.get('/v1/invites/:token', async (c) => {
    const inv = await inviteByToken(k, c.req.param('token'));
    if (!inv) throw new KolesError('invite_invalid', 'this invite does not exist');
    const { tenantId: _t, ...pub } = inv;
    return c.json(pub);
  });
  app.use('/v1/invites/accept', withAccount);
  app.post('/v1/invites/accept', async (c) => {
    const a = c.get('account');
    const body = (await c.req.json().catch(() => ({}))) as { token?: string; id?: string };
    const tenantId = body.token ? (await inviteByToken(k, body.token))?.tenantId : body.id ? await inviteTenant(k, body.id) : null;
    if (!tenantId) throw new KolesError('invite_invalid', 'this invite does not exist');
    const input = body.token ? { token: body.token } : { id: body.id };
    return c.json(await k.execute({ tenantId, actorId: a.id, source: 'ui', command: 'core.invite.accept', input }));
  });

  // Join a team space through the address's domain (ADR 0012 §4). The space is named by its id (from `domainSpaces`); one
  // the account may not join this way — or none at all — answers 404 not_found alike: the answer never tells it exists.
  app.use('/v1/join', withAccount);
  app.post('/v1/join', async (c) => {
    const a = c.get('account');
    const body = (await c.req.json().catch(() => ({}))) as { spaceId?: unknown };
    const spaceId = z.uuid().safeParse(body.spaceId);
    if (!spaceId.success) throw new KolesError('not_found', 'no such space');
    return c.json(await k.execute({ tenantId: spaceId.data, actorId: a.id, source: 'ui', command: 'core.join.request', input: {} }));
  });

  app.use('/v1/space/*', authed);
  app.get('/v1/space/invites', async (c) => {
    const s = c.get('session');
    manager(s);
    return c.json({ invites: await k.db.tx(s.tenantId, s.accountId, openInvites) });
  });

  /* ------------------------------------------------------------ API tokens and MCP (ADR 0023) */

  app.use('/v1/tokens', authed);
  app.use('/v1/tokens/*', authed);
  app.get('/v1/tokens', async (c) => {
    const s = c.get('session');
    return c.json({ tokens: await listTokens(k, s.tenantId, s.accountId), policy: await apiPolicyOf(k, s.tenantId, s.accountId), mcp: mcp !== null });
  });
  app.post('/v1/tokens', async (c) => {
    const s = c.get('session');
    const input = parseBody(TokenRequest, await c.req.json().catch(() => ({})));
    if (auth().mail && now() - s.verifiedAt > TOKEN_PROOF_MS) throw new KolesError('reauth_required', 'confirm it is you: enter the code we email you', { accountId: s.accountId, email: s.email });
    const token = newToken();
    // the bus writes its input and result down, so it gets the hash alone
    const r = await k.execute({ tenantId: s.tenantId, actorId: s.accountId, source: 'ui', command: 'core.token.create', input: { ...input, id: randomUUID(), hash: tokenHash(token), hint: token.slice(-4) } });
    c.header('cache-control', 'no-store');
    return c.json({ token, ...(r.result as object) }, 201);
  });
  app.delete('/v1/tokens/:id', async (c) => {
    const s = c.get('session');
    await k.execute({ tenantId: s.tenantId, actorId: s.accountId, source: 'ui', command: 'core.token.revoke', input: { id: c.req.param('id') } });
    return c.json({ ok: true });
  });
  app.get('/v1/space/tokens', async (c) => {
    const s = c.get('session');
    return c.json({ tokens: await listTokens(k, s.tenantId, s.accountId, true) });
  });
  app.get('/v1/space/api-policy', async (c) => {
    const s = c.get('session');
    manager(s);
    return c.json(await apiPolicyOf(k, s.tenantId, s.accountId));
  });
  app.put('/v1/space/api-policy', async (c) => {
    const s = c.get('session');
    const r = await k.execute({ tenantId: s.tenantId, actorId: s.accountId, source: 'ui', command: 'core.apiPolicy.set', input: await c.req.json().catch(() => ({})) });
    return c.json(r.result as object);
  });
  app.get('/v1/space/api-calls', async (c) => {
    const s = c.get('session');
    manager(s);
    return c.json(await listCalls(k, s.tenantId, s.accountId, { before: numberOf(c.req.query('before')), limit: numberOf(c.req.query('limit')) }));
  });

  const tickets = new Tickets(opts.ticketKey ?? ticketKeyFrom(undefined), now);
  const oauth =
    opts.mcp === null || opts.oauth === null || !oauthPossible(k.publicUrl, isLoopbackUrl(k.publicUrl))
      ? null
      : mountOAuth(app, k, { ...opts.oauth, ...(opts.oauth?.rate === undefined && opts.dev && { rate: null }) }, { now, clientIp, signedIn: (h) => signedIn(h), inSpace, canProve: () => auth().mail, isDemo: (email) => !!demo && email.toLowerCase() === demo.email });
  if (oauth) {
    app.use('/v1/oauth/grants', authed);
    app.use('/v1/oauth/grants/*', authed);
    app.get('/v1/oauth/grants', async (c) => {
      const s = c.get('session');
      return c.json({ grants: await oauth.list(s.tenantId, s.accountId) });
    });
    app.get('/v1/space/oauth-grants', async (c) => {
      const s = c.get('session');
      return c.json({ grants: await oauth.list(s.tenantId, s.accountId, true) });
    });
    app.delete('/v1/oauth/grants/:id', async (c) => {
      const s = c.get('session');
      await k.execute({ tenantId: s.tenantId, actorId: s.accountId, source: 'ui', command: 'core.oauth.revoke', input: { id: c.req.param('id') } });
      return c.json({ ok: true });
    });
  }
  const mcp = opts.mcp === null ? null : createMcp(k, { tickets, rate: opts.mcp?.rate === undefined && opts.dev ? null : opts.mcp?.rate, maxChars: opts.mcp?.maxChars, now, challenge: oauth?.challenge });
  if (mcp) {
    const failures = new RateLimit(30, 15 * 60_000, now);
    // Without a token, or with one of an application that ran out: how every OAuth client begins, many of them behind one address.
    const strangers = new RateLimit(600, 60_000, now);
    // The token is the whole identity here: cookies and the x-koles-* headers mean nothing.
    app.all('/mcp', async (c) => {
      checkOrigin(c); // GET too: a page of another site must not reach a server on this machine (DNS rebinding)
      const token = /^Bearer +(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
      const ordinary = !!oauth && (token === undefined ? !c.req.header('authorization') : isSecret('access', token));
      if (c.req.method !== 'POST' && !(ordinary && token === undefined)) return c.json({ error: { code: 'bad_input', message: 'POST only' } }, 405, { allow: 'POST' });
      let who: TokenCaller | null = null;
      if (token && oauth && isSecret('access', token)) {
        const r = await authenticateAccess(k, token, oauth.resource);
        who = r === 'expired' ? null : r;
      } else if (token) who = await authenticate(k, token);
      if (!who) {
        // only failures wait: people behind the same address with a good token are not held up by a bad one
        const wait = (ordinary ? strangers : failures).take(clientIp(c) ?? 'unknown');
        if (wait) throw new KolesError('rate_limited', `too many failed attempts: try again in ${Math.ceil(wait / 60)} min`, { retryAfter: wait });
        const how = oauth ? 'sign in with OAuth, or send a personal API token' : 'a valid Koles API token is required';
        return c.json({ error: { code: 'unauthenticated', message: `${how}: Authorization: Bearer koles_pat_…` } }, 401, { 'www-authenticate': oauth ? oauth.challenge(token === undefined ? {} : { error: 'invalid_token' }) : 'Bearer' });
      }
      return mcp.fetch(c.req.raw, who, plainName(c.req.header('user-agent')) || null);
    });
  }
  // Clients look for OAuth here; the web app's page must not pass for an answer.
  app.all('/.well-known/*', (c) => c.json({ error: { code: 'not_found', message: 'no such endpoint' } }, 404));

  app.use('/v1/commands/*', authed);
  app.post('/v1/commands/:name', async (c) => {
    const s = c.get('session');
    const body = (await c.req.json().catch(() => ({}))) as { input?: unknown; expectedVersion?: unknown };
    const source = (c.req.header('x-koles-source') as Source | undefined) === 'ui' ? 'ui' : 'api';
    const name = c.req.param('name');
    if (k.coreCommand(name)?.scope === 'account' || ENDPOINT_ONLY.has(name)) throw new KolesError('unknown_command', `${name} has its own endpoint`);
    const r = await k.execute({ tenantId: s.tenantId, actorId: s.accountId, source, command: c.req.param('name'), input: body.input ?? {}, key: clientKey(s.accountId, c.req.header('idempotency-key')), expectedVersion: expectedOf(body, c.req.header('if-match')) });
    return c.json(r);
  });

  app.use('/v1/queries/*', authed);
  app.post('/v1/queries/:name', async (c) => {
    const s = c.get('session');
    const body = (await c.req.json().catch(() => ({}))) as { input?: unknown };
    return c.json({ result: await k.query({ tenantId: s.tenantId, actorId: s.accountId, command: c.req.param('name'), input: body.input ?? {} }) });
  });

  app.use('/v1/sync/*', authed);
  app.get('/v1/sync/bootstrap', async (c) => {
    const s = c.get('session');
    return c.json(await bootstrap(k, s.tenantId, s.accountId));
  });
  app.get('/v1/sync/changes', async (c) => {
    const s = c.get('session');
    return c.json(await changes(k, s.tenantId, s.accountId, Number(c.req.query('since') ?? 0)));
  });

  // The graph (ADR 0018 §1): pages of entities newest first — a lazy type's history, a root's children, a thread — and a
  // person's objects. Both with the stream's read rule; relations of the page's entities come with it.
  app.use('/v1/entities', authed);
  app.use('/v1/entities/*', authed);
  app.get('/v1/entities/page', async (c) => {
    const s = c.get('session');
    const q = c.req.query();
    return c.json(await page(k, s.tenantId, s.accountId, { type: q.type || undefined, aclRef: q.aclRef || undefined, parent: q.parent || undefined, before: q.before || undefined, limit: q.limit }));
  });
  // ADR 0018 §5: restricted fields are never streamed — a screen that needs one reads it here, and the read is audited
  // (`core.field.read`, channel `ui` from the web app's `x-koles-source: ui`, else `api`).
  app.get('/v1/entities/:id/restricted', async (c) => {
    const s = c.get('session');
    const fields = (c.req.query('fields') ?? '').split(',').map((f) => f.trim()).filter(Boolean);
    const channel = c.req.header('x-koles-source') === 'ui' ? 'ui' : 'api';
    return c.json(await readRestricted(k, { tenantId: s.tenantId, actorId: s.accountId, id: c.req.param('id'), fields: fields.length ? fields : undefined, channel, sid: s.sid || null }));
  });
  // ADR 0021: who read the restricted fields of an object (and of the objects seen through it) — never the values; the
  // read of the audit is not itself audited
  app.get('/v1/entities/:id/reads', async (c) => {
    const s = c.get('session');
    const q = c.req.query();
    return c.json(await fieldReads(k, { tenantId: s.tenantId, actorId: s.accountId, entityId: c.req.param('id'), field: q.field || undefined, before: q.before || undefined, limit: q.limit }));
  });
  app.use('/v1/reads', authed);
  app.get('/v1/reads', async (c) => {
    const s = c.get('session');
    const q = c.req.query();
    const types = (q.types ?? '').split(',').map((t) => t.trim()).filter(Boolean);
    return c.json(await fieldReads(k, { tenantId: s.tenantId, actorId: s.accountId, types: types.length ? types : undefined, field: q.field || undefined, before: q.before || undefined, limit: q.limit }));
  });
  app.get('/v1/entities/:id', async (c) => {
    const s = c.get('session');
    const e = await entityById(k, s.tenantId, s.accountId, c.req.param('id'));
    if (!e) throw new KolesError('not_found', 'entity not found');
    c.header('ETag', `"${e.version}"`); // for the If-Match of a command
    return c.json({ entity: e });
  });
  app.get('/v1/entities', async (c) => {
    const s = c.get('session');
    const q = c.req.query();
    if (!q.owner) throw new KolesError('bad_input', 'owner=<accountId> is required');
    return c.json(await page(k, s.tenantId, s.accountId, { owner: q.owner, type: q.type || undefined, before: q.cursor || q.before || undefined, limit: q.limit }));
  });

  // Discussions (ADR 0018 §2): the commands are core.discussion.* / core.message.* on /v1/commands; messages are read in
  // pages (`/v1/entities/page?type=core.message&aclRef=<discussion>`); the earlier texts of an edited message here.
  app.use('/v1/messages/*', authed);
  app.get('/v1/messages/:id/revisions', async (c) => {
    const s = c.get('session');
    return c.json(await revisions(k, s.tenantId, s.accountId, c.req.param('id')));
  });

  // Inbox (ADR 0018 §3): items ride the sync (core.inbox_item), actions are core.inbox.* on /v1/commands; the producers'
  // quality signal — how often their items were "not for me" — here.
  app.use('/v1/inbox/*', authed);
  app.get('/v1/inbox/signals', async (c) => {
    const s = c.get('session');
    return c.json(await inboxSignals(k, s.tenantId, s.accountId));
  });

  app.use('/v1/search', authed);
  app.get('/v1/search', async (c) => {
    const s = c.get('session');
    const t0 = performance.now();
    const types = (c.req.query('types') ?? '').split(',').map((t) => t.trim()).filter(Boolean);
    const results = await search(k, s.tenantId, s.accountId, { q: c.req.query('q') ?? '', types, limit: c.req.query('limit') });
    return c.json({ results, ms: performance.now() - t0 });
  });

  /* ------------------------------------------------------------ files (ADR 0016 §1) */

  // Upload: the body is the file, streamed (never buffered whole); the type is the request's Content-Type.
  app.use('/v1/files', authed);
  app.post('/v1/files', async (c) => {
    const s = c.get('session');
    const len = c.req.header('content-length');
    const r = await uploadFile(k, s.tenantId, s.accountId, {
      parent: c.req.query('parent'),
      name: c.req.query('name'),
      mime: c.req.header('content-type'),
      length: len && /^\d+$/.test(len) ? Number(len) : null,
      body: c.req.raw.body,
      source: c.req.header('x-koles-source') === 'ui' ? 'ui' : 'api',
      key: clientKey(s.accountId, c.req.header('idempotency-key')),
      // a recording's length (M4): its transcript job — `core.file.transcribe`, queued by the commit — says it
      durationMs: durationOf(c.req.query('durationMs')),
    });
    return c.json(r, 201);
  });
  // A link from koles_query / koles_execute: it names who may do what, and everything about them is checked again.
  const byTicket = async (c: Context, op: 'get' | 'put') => {
    const t = tickets.read(c.req.param('ticket') ?? '');
    const who = t && mcp && t.op === op ? await callerOf(k, t.tenantId, t.actorId, t.tokenId) : null;
    if (!t || !who || !who.scopes.includes(op === 'get' ? 'read' : 'write')) throw new KolesError('not_found', 'this link does not work: it is wrong, used too late, or its token no longer does');
    return { t, who, grant: grantOf(who.tokenId, who.scopes, await catalogFor(k, who, who)) };
  };
  app.get('/v1/files/ticket/:ticket', async (c) => {
    const { t, grant } = await byTicket(c, 'get');
    if (t.op !== 'get' || !k.blobs) throw new KolesError('not_found', 'file not found');
    const f = await readableFile(k, t.tenantId, t.actorId, t.file, grant.modules);
    return new Response(await k.blobs.get(f.storageKey), { status: 200, headers: { ...downloadHeaders(f, true), 'content-length': String(f.size), 'cache-control': 'no-store' } });
  });
  app.put('/v1/files/ticket/:ticket', async (c) => {
    const { t, who, grant } = await byTicket(c, 'put');
    if (t.op !== 'put') throw new KolesError('not_found', 'file not found');
    const len = c.req.header('content-length');
    const length = len && /^\d+$/.test(len) ? Number(len) : null;
    if (length !== null && length !== t.size) throw new KolesError('bad_input', `the link is for ${t.size} bytes, the request has ${length}`);
    const r = await uploadFile(k, t.tenantId, t.actorId, { parent: t.parent, name: t.name, mime: t.mime, length: t.size, body: c.req.raw.body, source: 'api', key: `mcp-upload:${t.once}`, grant, meta: { via: 'mcp', tokenId: who.tokenId, tool: 'core.file.upload' } });
    return c.json({ id: r.id, name: r.name, size: r.size, sha256: r.sha256 }, 201);
  });
  app.use('/v1/files/usage', authed);
  app.get('/v1/files/usage', async (c) => {
    const s = c.get('session');
    return c.json(await fileUsage(k, s.tenantId, s.accountId));
  });
  // Download by link: the link carries only the file id (an <a href> cannot send the space header), so the space is the
  // file's own; the caller must be signed in, a member there and a reader of the parent. Any "no" is 404 (not 403).
  app.get('/v1/files/:id', async (c) => {
    const id = c.req.param('id');
    const headers = new Headers(c.req.raw.headers);
    const pin = c.req.query('account');
    if (pin) headers.set(ACCOUNT_HEADER, pin);
    await signedIn(headers); // 401 before anything about the file is looked up
    const where = await fileSpace(k, id);
    if (!where) throw new KolesError('not_found', 'file not found');
    const s = await inSpace(headers, where.slug).catch((e: unknown) => {
      throw e instanceof KolesError && e.code === 'not_a_member' ? new KolesError('not_found', 'file not found') : e;
    });
    const f = await readableFile(k, s.tenantId, s.accountId, id);
    const h = downloadHeaders(f, c.req.query('download') === '1');
    if (c.req.header('if-none-match') === h.etag) return new Response(null, { status: 304, headers: h });
    const range = parseRange(c.req.header('range'), f.size);
    if (range === 'invalid') return new Response(null, { status: 416, headers: { ...h, 'content-range': `bytes */${f.size}` } });
    if (!k.blobs) throw new KolesError('conflict', 'file storage is not configured');
    const body = await k.blobs.get(f.storageKey, range ?? undefined);
    if (!range) return new Response(body, { status: 200, headers: { ...h, 'content-length': String(f.size) } });
    return new Response(body, { status: 206, headers: { ...h, 'content-length': String(range.end - range.start + 1), 'content-range': `bytes ${range.start}-${range.end}/${f.size}` } });
  });

  app.use('/v1/modules/*', authed);
  app.put('/v1/modules/:name', async (c) => {
    const s = c.get('session');
    manager(s);
    const { enabled } = (await c.req.json()) as { enabled: boolean };
    await k.setEnabled(s.tenantId, s.accountId, c.req.param('name'), enabled);
    return c.json({ ok: true });
  });

  // AI v0 (ADR 0016 §4): the plan is a draft — nothing is written until the person applies it; apply is one transaction.
  app.use('/v1/ai/*', authed);
  const aiRate = opts.aiRate === undefined ? (opts.dev ? null : AI_RATE) : opts.aiRate;
  if (aiRate && provider) {
    const person = new RateLimit(aiRate.perPerson, 60_000, now);
    const space = new RateLimit(aiRate.perSpace, 3_600_000, now);
    for (const what of ['plan', 'ask', 'catchup', 'suggest'])
      app.use(`/v1/ai/${what}`, async (c, next) => {
        const s = c.get('session');
        const wait = person.take(s.accountId) || space.take(s.tenantId);
        if (wait) throw new KolesError('rate_limited', `Too many AI requests. Try again in ${wait < 120 ? `${wait} s` : `${Math.ceil(wait / 60)} min`}.`, { retryAfter: wait });
        await next();
      });
  }
  app.get('/v1/ai/tools', async (c) => {
    const s = c.get('session');
    const { tools } = await toolsFor(k, s.tenantId, s.accountId);
    return c.json({ provider: provider?.name ?? null, model: provider?.model ?? null, tools: provider ? tools : [] });
  });
  app.post('/v1/ai/plan', async (c) => {
    const s = c.get('session');
    const body = parseBody(PlanBody, await c.req.json().catch(() => ({})));
    const plan = await planFor(k, needAi(), { tenantId: s.tenantId, actorId: s.accountId, ...body }, aiLimits);
    aiLog('plan', { runId: plan.runId, provider: plan.provider, model: plan.model, text: body.text.slice(0, 200), steps: plan.steps.map((x) => x.summary), dropped: plan.dropped.length, context: plan.context, usage: plan.usage });
    return c.json(plan);
  });
  app.post('/v1/ai/apply', async (c) => {
    const s = c.get('session');
    const body = parseBody(ApplyBody, await c.req.json().catch(() => ({})));
    const r = await applyPlan(k, needAi(), { tenantId: s.tenantId, actorId: s.accountId, runId: body.runId, steps: body.steps }, aiLimits);
    aiLog('apply', { runId: body.runId, steps: body.steps.length, ms: Math.round(r.ms) });
    return c.json({ ...r, runId: body.runId });
  });
  app.post('/v1/ai/undo', async (c) => {
    const s = c.get('session');
    const { runId } = parseBody(z.object({ runId: z.uuid() }), await c.req.json().catch(() => ({})));
    return c.json(await k.undo({ tenantId: s.tenantId, actorId: s.accountId, txId: runId }));
  });
  // AI v1 (ADR 0018 §4): answers with citations and catch-ups — they write nothing, except `@ai` (D52): `{ post: true }` posts the answer.
  app.post('/v1/ai/ask', async (c) => {
    const s = c.get('session');
    const raw = (await c.req.json().catch(() => ({}))) as { post?: unknown };
    if (raw && typeof raw === 'object' && raw.post !== undefined) {
      const body = parseBody(AskPostBody, raw);
      const r = await postAnswer(k, needAi(), { tenantId: s.tenantId, actorId: s.accountId, discussionId: body.discussionId, messageId: body.messageId, thread: body.thread, today: body.today }, aiLimits);
      aiLog('ask.post', { source: r.source, viewers: r.viewers, found: r.found, citations: r.citations.length, question: body.messageId, answer: r.posted.messageId, replayed: r.replayed, usage: r.usage });
      return c.json(r);
    }
    const body = parseBody(AskBody, raw);
    const r = await askFor(k, needAi(), { tenantId: s.tenantId, actorId: s.accountId, ...body }, aiLimits);
    aiLog('ask', { source: r.source, shared: r.shared, viewers: r.viewers, found: r.found, citations: r.citations.length, question: body.question.slice(0, 200), context: r.context, usage: r.usage });
    return c.json(r);
  });
  app.post('/v1/ai/catchup', async (c) => {
    const s = c.get('session');
    const body = parseBody(CatchupBody, await c.req.json().catch(() => ({})));
    const r = await catchupOf(k, needAi(), { tenantId: s.tenantId, actorId: s.accountId, ...body });
    aiLog('catchup', { source: r.source, discussionId: r.discussionId, count: r.count, points: r.points.length, usage: r.usage });
    return c.json(r);
  });
  app.post('/v1/ai/suggest', async (c) => {
    const s = c.get('session');
    const body = parseBody(SuggestBody, await c.req.json().catch(() => ({})));
    const r = await suggestFor(k, needAi(), { tenantId: s.tenantId, actorId: s.accountId, ...body }, aiLimits);
    aiLog('suggest', { provider: r.provider, action: body.action, usage: r.usage });
    return c.json(r);
  });

  // A command transaction of several commands (bulk actions) and its undo — the same mechanism an AI plan uses.
  app.use('/v1/batch', authed);
  app.post('/v1/batch', async (c) => {
    const s = c.get('session');
    const body = parseBody(BatchBody, await c.req.json().catch(() => ({})));
    for (const st of body.steps) if (k.coreCommand(st.command)?.scope === 'account' || ENDPOINT_ONLY.has(st.command)) throw new KolesError('unknown_command', `${st.command} has its own endpoint`);
    const source = c.req.header('x-koles-source') === 'ui' ? 'ui' : 'api';
    return c.json(await k.executeBatch({ tenantId: s.tenantId, actorId: s.accountId, source, steps: body.steps, txId: body.txId, replay: body.txId !== undefined }));
  });
  app.use('/v1/undo', authed);
  app.post('/v1/undo', async (c) => {
    const s = c.get('session');
    const { txId } = parseBody(z.object({ txId: z.uuid() }), await c.req.json().catch(() => ({})));
    return c.json(await k.undo({ tenantId: s.tenantId, actorId: s.accountId, txId }));
  });

  /* ------------------------------------------------------------ realtime */

  if (hub) {
    const sockets = new Map<string, number>();
    const most = demoMode ? demoSockets : WS_PER_ACCOUNT;
    app.use('/v1/ws', async (c, next) => {
      checkOrigin(c);
      await next();
    });
    app.get(
      '/v1/ws',
      upgradeWebSocket(async (c) => {
        let session: Session | null = null;
        let detach: (() => void) | null = null;
        let greeting = false;
        let counted = false;
        let refusal: [code: number, reason: string] = [4001, 'unauthorized'];
        let collab: ReturnType<RealtimeHub['collab']['join']> | null = null;
        let checkedAt = Date.now();
        const headers = new Headers(c.req.raw.headers);
        try {
          const pin = c.req.query('account');
          if (pin) headers.set(ACCOUNT_HEADER, pin);
          session = await inSpace(headers, c.req.query('space'), c.get('seat'));
        } catch (err) {
          // 4001 is final: the client stops and asks who is signed in. What is not about that (the database is away) is
          // "try again later", or the page would never come back.
          if (!(err instanceof KolesError)) {
            console.error('[ws] open', err);
            refusal = [1013, 'try again later'];
          }
        }
        /** A demo's session ends by the clock too, and a socket outlives the request that opened it. */
        const over = () => !!demoMode && !demoMode.seats.has(c.get('seat'));
        const leave = (ws: { close: (code: number, reason: string) => void }) => {
          detach?.();
          ws.close(4001, 'unauthorized');
        };
        return {
          onOpen(_e, ws) {
            if (!session) return ws.close(...refusal);
            const open = sockets.get(session.accountId) ?? 0;
            if (open >= most) return ws.close(1013, 'too many connections');
            counted = true;
            sockets.set(session.accountId, open + 1);
          },
          onMessage(e, ws) {
            if (!session || !counted) return;
            if (over()) return leave(ws);
            try {
              demoMode?.budget.request(session.accountId);
            } catch {
              return ws.close(1008, 'too many messages');
            }
            // @hono/node-ws delivers text frames as a utf-8 string; a binary frame does not parse.
            // eslint-disable-next-line typescript/no-base-to-string
            const msg = parseMessage(String(e.data));
            if (!msg) return ws.close(1003, 'bad message');
            const s = session;
            /** A demo counts what goes out here too: a `hello` with an old cursor is answered with everything since. */
            const say = (d: string) => {
              if (over()) return leave(ws);
              if (demoMode) {
                const who = { accountId: s.accountId, ip: clientIp(c) };
                try {
                  demoMode.budget.allow(who);
                } catch {
                  detach?.();
                  return ws.close(1013, 'enough for today');
                }
                demoMode.budget.sent(Buffer.byteLength(d), who);
              }
              ws.send(d);
            };
            // A membership change (e.g. this person was removed) arrives as `resync`: re-check before anything else flows.
            const send = (d: string) => {
              if (d.includes('"resync"')) {
                void stillMember(s).then(
                  (ok) => {
                    if (ok) return say(d);
                    detach?.();
                    return ws.close(4003, 'not_a_member');
                  },
                  (err: unknown) => {
                    // Membership is unknown (the database is away): close, and the client comes back through the full check.
                    console.error('[ws] membership', err);
                    detach?.();
                    ws.close(1011, 'internal');
                  },
                );
              } else say(d);
            };
            // hello(cursor, epoch): a cache of another life of the data (new epoch, or a cursor ahead of the journal after a
            // restore) is told to reset — the client bootstraps and says hello again; nothing streams to it before that.
            if (msg.type === 'hello' && !detach && !greeting) {
              greeting = true;
              void syncHead(k, s.tenantId, s.accountId).then(
                (head) => {
                  greeting = false;
                  if (detach) return;
                  if (needsReset(head, msg)) return say(JSON.stringify({ type: 'reset', epoch: head.epoch, cursor: head.cursor }));
                  detach = hub.attach(s.tenantId, s.accountId, msg.cursor ?? 0, { send, close: () => ws.close() });
                },
                (err: unknown) => {
                  // not attached, so nothing would ever stream here: close, and the client says hello on a new socket
                  greeting = false;
                  console.error('[ws] hello', err);
                  ws.close(1011, 'internal');
                },
              );
            }
            if (msg.type === 'ping') say(JSON.stringify({ type: 'pong' }));
            // Texts people write together (ADR 0030). A demo has none: what goes through here is not counted against its limits.
            if (typeof msg.type === 'string' && msg.type.startsWith('doc.')) {
              if (demoMode) return say(JSON.stringify({ type: 'doc.refused', id: msg.id, code: 'forbidden', message: 'switched off in the demo' }));
              collab ??= hub.collab.join({
                tenantId: s.tenantId,
                accountId: s.accountId,
                send: say,
                close: (reason) => ws.close(1008, reason),
                // A socket outlives a sign-out on another device; until now it could only read.
                check: async () => {
                  if (Date.now() - checkedAt < WS_RECHECK_MS) return;
                  try {
                    await inSpace(headers, c.req.query('space'), c.get('seat'));
                    checkedAt = Date.now();
                  } catch (err) {
                    if (err instanceof KolesError) ws.close(err.code === 'not_a_member' ? 4003 : 4001, err.code);
                    throw err;
                  }
                },
              });
              collab.receive(msg);
            }
          },
          onClose() {
            detach?.();
            collab?.leave();
            if (!session || !counted) return;
            const left = sockets.get(session.accountId)! - 1;
            if (left) sockets.set(session.accountId, left);
            else sockets.delete(session.accountId);
          },
        };
      }),
    );
  }

  async function stillMember(s: Session) {
    return k.db.tx(s.tenantId, s.accountId, async (tx) => {
      await as(tx, CORE_ROLE);
      return !!(await tx.query(`select 1 from core.membership where account_id = $1`, [s.accountId])).rowCount;
    });
  }

  /* ------------------------------------------------------------ dev mailbox */

  if (opts.dev) {
    // Test hook: age the sign-in proof of this device's sessions (all, or one account's) to exercise the 7-day re-check.
    app.post('/v1/dev/age-session', async (c) => {
      const { days, accountId } = (await c.req.json().catch(() => ({}))) as { days?: number; accountId?: string };
      const all = (await auth().device(c.req.raw.headers)).filter((d) => !accountId || d.accountId === accountId);
      await auth().age(
        all.map((d) => d.token),
        days ?? 8,
      );
      return c.json({ aged: all.map((d) => d.email) });
    });
    // Test hook: the space's data starts a new life with a new epoch — as after the database was recreated.
    app.use('/v1/dev/reset-space', authed);
    app.post('/v1/dev/reset-space', async (c) => {
      const s = c.get('session');
      manager(s);
      const r = await k.resetSpaceData(s.tenantId, s.accountId);
      return c.json({ ...r, ...(await syncHead(k, s.tenantId, s.accountId)) });
    });
    app.get('/v1/dev/mail', (c) => {
      const to = c.req.query('to') ?? '';
      return c.json({ mail: k.mailer instanceof DevMailer ? k.mailer.inbox(to) : [] });
    });
  }

  /* ------------------------------------------------------------ process-to-process */

  // Off unless KOLES_INTERNAL_SECRET is set: without it the paths do not exist.
  if (k.internalEnabled) {
    app.use('/internal/*', internal);
    app.get('/internal/manifest', (c) => c.json(k.manifests().filter((m) => k.localModules.some((l) => l.name === m.name))));
    app.post('/internal/commands/:name', async (c) => {
      const req = (await c.req.json()) as { tenantId: string; actorId: string; source: Source; input: unknown; key?: string };
      return c.json(await k.execute({ ...req, command: c.req.param('name') }));
    });
    app.post('/internal/queries/:name', async (c) => {
      const req = (await c.req.json()) as { tenantId: string; actorId: string; input: unknown };
      return c.json({ result: await k.query({ ...req, command: c.req.param('name') }) });
    });
  }

  /* ------------------------------------------------------------ SPA */

  // An unknown API path is a 404, not the web app's page.
  for (const p of ['/v1/*', '/internal/*', '/api/*', '/oauth/token', '/oauth/register', '/oauth/revoke']) app.all(p, (c) => c.json({ error: { code: 'not_found', message: 'no such endpoint' } }, 404));

  if (opts.webDist && fs.existsSync(opts.webDist)) {
    const root = path.relative(process.cwd(), opts.webDist);
    // the image of the demo has its files compressed beside them: a third of the traffic
    app.use('/*', serveStatic({ root, precompressed: !!demoMode }));
    app.get('*', serveStatic({ path: path.join(root, 'index.html') }));
  }

  return {
    app,
    auth,
    listen(port: number, hostname?: string) {
      const server = serve({ fetch: app.fetch, port, hostname, ...(demoMode && { serverOptions: demoServer }) });
      if (demoMode) (server as Server).maxConnections = demoConnections(demoMode);
      guardUpgrades(server as Server, injectWebSocket);
      return server;
    },
    /** Closes the sign-in pool this surface created (none when `auth` was passed in). */
    close: async () => {
      await ownAuth?.close();
    },
  };
}
