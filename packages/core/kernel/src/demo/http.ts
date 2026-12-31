/**
 * The door of the demo (ADR 0028) and what stands in front of every request while it is one. `POST /v1/demo/enter` gives the
 * browser a workspace of its own, or brings it back to the one it has. The rest of the surface is made smaller here: sign-in by
 * code, provider or password does not exist, a body is small, a file is a picture.
 */
import type { Context, Hono } from 'hono';
import type { Auth } from '../auth.ts';
import { KolesError } from '../kernel.ts';
import { startingAfresh, type Demo } from './demo.ts';
import { DEMO_LIMITS, networkOf, pictureOf } from './policy.ts';

interface Deps {
  auth: () => Auth;
  clientIp: (c: Context) => string | null;
}

/** What an answer carries. One without a length of its own is JSON of ours and is in memory already. */
async function bodyBytes(c: Context): Promise<number> {
  if (c.req.method === 'HEAD') return 0;
  const told = c.res.headers.get('content-length');
  return told === null ? (await c.res.clone().arrayBuffer()).byteLength : Number(told);
}

/** Before the other routes and before a body is read: these answers come first. */
// oxlint-disable-next-line typescript/no-explicit-any -- the variables of the app are none of its business
export function mountDemo(app: Hono<any>, demo: Demo, { auth, clientIp }: Deps): void {
  app.use('*', async (c, next) => {
    const { path, method } = c.req;
    // the platform asks this one, from an address of its own
    if (path === '/v1/health') return next();
    const api = /^\/(?:v1|api)\//.test(path);
    const data = api && path !== '/v1/auth-config';
    const ip = clientIp(c);
    try {
      demo.budget.address(ip, method === 'GET' && /^\/v1\/files\/(?!usage$)[^/]+$/.test(path));
    } catch (e) {
      // a person who opens the page reads a sentence, not JSON
      if (api || !(e instanceof KolesError)) throw e;
      return c.text(e.message, e.code === 'unavailable' ? 503 : 429, { 'retry-after': String((e.details as { retryAfter: number }).retryAfter), 'cache-control': 'no-store' });
    }
    // A body without a length would be read whole into memory before anyone asks who sends it, and may never end. An upload has a
    // reader of its own, with a size and a time.
    if (c.req.header('transfer-encoding') !== undefined && path !== '/v1/files') throw new KolesError('length_required', 'the demo takes a request body only with its Content-Length');
    // whoever asks who they are is nobody by now: the app shows the door
    if (demo.closed && ['/v1/me', '/v1/accounts'].includes(path)) throw new KolesError('unauthenticated', 'the demo is starting afresh');
    if (demo.closed && data) throw startingAfresh();
    await next();
    // their names have a hash of what is in them; without this every visit sends the whole app again
    if (path.startsWith('/assets/') && c.res.ok) c.header('cache-control', 'public, max-age=31536000, immutable');
    demo.budget.sent(await bodyBytes(c), { accountId: c.get('visitor'), ip });
  });

  // Signing out is all that is left of the sign-in: codes, providers and profile changes have no use without mail and people.
  app.all('/api/auth/*', async (c, next) => {
    if (c.req.path !== '/api/auth/sign-out') throw new KolesError('not_found', 'the demo has no such endpoint');
    await next();
  });

  app.post('/v1/demo/enter', async (c) => {
    const here = await auth().device(c.req.raw.headers);
    const mine = await demo.placeOf(here.map((d) => d.accountId));
    if (mine) return c.json({ space: mine.slug });
    const wait = demo.entries.take(networkOf(clientIp(c)));
    if (wait) throw new KolesError('rate_limited', `Too many new workspaces from your address. Try again in ${Math.ceil(wait / 60)} min.`, { retryAfter: wait });
    const place = await demo.claim();
    // without the cookies of earlier lives: they are of no use, and Better Auth would count them as other accounts
    const entered = await auth().enter(new Headers(), place.email);
    if (!entered.ok) {
      // a reset took the workspace on the way from the list to the visitor
      console.warn(`[demo] the sign-in answered ${entered.status}`);
      throw startingAfresh();
    }
    const headers = new Headers({ 'content-type': 'application/json', 'cache-control': 'no-store' });
    for (const line of entered.headers.getSetCookie()) headers.append('set-cookie', line);
    return new Response(JSON.stringify({ space: place.slug }), { status: 201, headers });
  });
}

interface Upload {
  body: Request['body'];
  length: number | null;
  mime: string | undefined;
}
/** An upload of the demo: a picture within its limits, stored with the type its bytes have. */
export async function demoUpload<T>(demo: Demo, who: { tenantId: string; accountId: string; ip: string | null }, file: Upload, store: (file: Upload) => Promise<T>): Promise<T> {
  return demo.budget.upload(who, async (stored) => {
    const { bytes, mime } = await pictureOf(file.body, file.length);
    stored(bytes.byteLength);
    return store({ body: new Response(bytes).body!, length: bytes.byteLength, mime });
  });
}

/** For Node's server: no request stays unfinished for long, and connections have an end. The sockets of a full demo fit. */
export const demoServer = { requestTimeout: DEMO_LIMITS.requestMs, headersTimeout: DEMO_LIMITS.headersMs, connectionsCheckingInterval: 5000 };
export const demoConnections = (demo: Demo) => demo.mode.spaces * DEMO_LIMITS.sockets + DEMO_LIMITS.connections;

export const demoBodyBytes = DEMO_LIMITS.bodyBytes;
export const demoSockets = DEMO_LIMITS.sockets;
