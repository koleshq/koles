/**
 * The door of the demo (ADR 0029) and what stands in front of every request while it is one. `POST /v1/demo/enter` gives the
 * browser a workspace of its own, or brings it back to the one it has. Behind the door is only what `DEMO_ROUTES` lists, and only
 * for the session the workspace was given to (`Seats`): for everybody else a request comes without cookies.
 */
import type { Context, Hono } from 'hono';
import type { Auth, AuthOptions } from '../auth.ts';
import { KolesError } from '../kernel.ts';
import { startingAfresh, type Demo } from './demo.ts';
import { DEMO_LIMITS, demoAnswers, networkOf, originOf, switchedOff } from './policy.ts';

interface Deps {
  auth: () => Auth;
  clientIp: (c: Context) => string | null;
}

let warned = false;
function nobodysAddress(): KolesError {
  if (!warned) console.error('[demo] requests come without the header that names the visitor (KOLES_CLIENT_IP_HEADER, or X-Forwarded-For with KOLES_TRUST_PROXY=1): nobody is let in');
  warned = true;
  return new KolesError('unavailable', 'The demo cannot tell its visitors apart, so it is closed.', { retryAfter: 60 });
}

/** Cloudflare writes the country itself, whatever the visitor says; behind another proxy it says nothing. */
const cameFrom = (c: Context, ip: string | null) => originOf(ip, c.req.header('cf-ipcountry'), c.req.header('user-agent'));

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
      demo.budget.address(ip, method !== 'GET' && method !== 'HEAD');
    } catch (e) {
      // a person who opens the page reads a sentence, not JSON
      if (api || !(e instanceof KolesError)) throw e;
      return c.text(e.message, e.code === 'unavailable' ? 503 : 429, { 'retry-after': String((e.details as { retryAfter: number }).retryAfter), 'cache-control': 'no-store' });
    }
    // A body without a length would be read whole into memory before anyone asks who sends it, and may never end.
    if (c.req.header('transfer-encoding') !== undefined) throw new KolesError('length_required', 'the demo takes a request body only with its Content-Length');
    if (!demoAnswers(method, path)) throw switchedOff('not_found');
    // whoever asks who they are is nobody by now: the app shows the door
    if (demo.closed && ['/v1/me', '/v1/accounts'].includes(path)) throw new KolesError('unauthenticated', 'the demo is starting afresh');
    if (demo.closed && data) throw startingAfresh();
    // everybody would be in one network, and a copied cookie would open what is not theirs
    if (data && ip === null) throw nobodysAddress();
    const seat = data ? demo.seats.of(c.req.header('cookie'), cameFrom(c, ip)) : null;
    // everything behind this asks the cookies who is here, so they say nothing but what is true
    if (data && (c.req.header('cookie') ?? '') !== (seat?.cookies ?? '')) {
      const headers = new Headers(c.req.raw.headers);
      if (seat) headers.set('cookie', seat.cookies);
      else headers.delete('cookie');
      c.req.raw = new Request(c.req.raw, { headers });
    }
    if (seat) {
      c.set('seat', seat.id);
      // an open page connects again by itself
      if (path !== '/v1/ws') demo.seats.seen(seat.id);
    }
    await next();
    // the open pages of this session end with it
    if (seat && path.endsWith('/sign-out') && c.res.ok) demo.seats.leave(seat.id);
    // their names have a hash of what is in them; without this every visit sends the whole app again
    if (path.startsWith('/assets/') && c.res.ok) c.header('cache-control', 'public, max-age=31536000, immutable');
    demo.budget.sent(await bodyBytes(c), { accountId: c.get('visitor'), ip });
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
    demo.seats.give(((await entered.json()) as { token: string }).token, cameFrom(c, clientIp(c)));
    const headers = new Headers({ 'content-type': 'application/json', 'cache-control': 'no-store' });
    for (const line of entered.headers.getSetCookie()) headers.append('set-cookie', line);
    return new Response(JSON.stringify({ space: place.slug }), { status: 201, headers });
  });
}

/** The sign-in of a demo: nobody has an address here, and a session is over soon. Its cookie goes with no request of another site. */
export const demoAuth: Pick<AuthOptions, 'mail' | 'session'> = { mail: false, session: { seconds: DEMO_LIMITS.sessionMs / 1000, sameSite: 'strict' } };

/** For Node's server: no request stays unfinished for long, and connections have an end. The sockets of a full demo fit. */
export const demoServer = { requestTimeout: DEMO_LIMITS.requestMs, headersTimeout: DEMO_LIMITS.headersMs, connectionsCheckingInterval: 5000 };
export const demoConnections = (demo: Demo) => demo.mode.spaces * DEMO_LIMITS.sockets + DEMO_LIMITS.connections;

export const demoBodyBytes = DEMO_LIMITS.bodyBytes;
export const demoSockets = DEMO_LIMITS.sockets;
