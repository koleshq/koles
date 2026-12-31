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

/** Before the other routes: these answers come first. */
// oxlint-disable-next-line typescript/no-explicit-any -- the variables of the app are none of its business
export function mountDemo(app: Hono<any>, demo: Demo, { auth, clientIp }: Deps): void {
  app.use('*', async (c, next) => {
    const data = /^\/(?:v1|api)\//.test(c.req.path) && !['/v1/health', '/v1/auth-config'].includes(c.req.path);
    if (data) demo.budget.address(clientIp(c));
    // whoever asks who they are is nobody by now: the app shows the door
    if (demo.closed && ['/v1/me', '/v1/accounts'].includes(c.req.path)) throw new KolesError('unauthenticated', 'the demo is starting afresh');
    if (demo.closed && data) throw startingAfresh();
    await next();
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
export async function demoUpload<T>(demo: Demo, who: { tenantId: string; accountId: string }, file: Upload, store: (file: Upload) => Promise<T>): Promise<T> {
  return demo.budget.upload(who, async (stored) => {
    const { bytes, mime } = await pictureOf(file.body, file.length);
    stored(bytes.byteLength);
    return store({ body: new Response(bytes).body!, length: bytes.byteLength, mime });
  });
}

export const demoBodyBytes = DEMO_LIMITS.bodyBytes;
export const demoSockets = DEMO_LIMITS.sockets;
