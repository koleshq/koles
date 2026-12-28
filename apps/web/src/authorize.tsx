/**
 * `/oauth/authorize` (ADR 0024): an application asks to act for the person. The page says who asks and where the answer goes,
 * the person picks one space and what the application may do there; the server checks all of it again and says where to go next.
 * Deleting and administering are never ticked beforehand, whatever the application asked for.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { api, ApiError, listAccounts, type DeviceAccount } from '@koles/client';
import { Card, CodeStep, ghostCls, primaryCls, rememberNext } from './login.tsx';

/** Read before the router starts: it rewrites a query it can parse, and `state` must come back letter for letter. */
const asked = location.pathname === '/oauth/authorize' ? location.search : '';

type Scope = 'read' | 'write' | 'delete' | 'admin';
interface Space {
  slug: string;
  name: string;
  kind: 'personal' | 'team';
  no: 'guest' | 'off' | null;
  scopes: Scope[];
  days?: number;
}
interface Ask {
  client: { name: string; uri: string | null; target: { kind: 'site' | 'device'; host: string }; documented: string | null };
  problem: { message: string; redirect: string } | null;
  account?: { id: string; email: string };
  asked?: Scope[];
  spaces?: Space[];
}

const SCOPES: Array<{ scope: Scope; label: string; hint: string }> = [
  { scope: 'read', label: 'Read', hint: 'what you can see in this space' },
  { scope: 'write', label: 'Create and change', hint: 'tasks, messages, files' },
  { scope: 'delete', label: 'Delete', hint: 'whatever you may delete' },
  { scope: 'admin', label: 'Administer', hint: 'members, access and settings' },
];
const WHY = { guest: 'you are a guest here', off: 'API access is off' } as const;

/** The query as the server takes it; null — a parameter is given twice, and which one is meant is anyone's guess. */
function requestOf(search: string): Record<string, string> | null {
  const p = new URLSearchParams(search);
  const names = [...p.keys()];
  return new Set(names).size === names.length ? Object.fromEntries(p) : null;
}

const signIn = (path: string) => {
  rememberNext(`/oauth/authorize${asked || location.search}`);
  location.assign(path);
};

export function Authorize() {
  const [request] = useState(() => requestOf(asked || location.search));
  const [account, setAccount] = useState<string | undefined>();
  const [accounts, setAccounts] = useState<DeviceAccount[]>([]);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [error, setError] = useState<string | null>(request ? null : 'The application’s request is wrong: a parameter is given twice.');
  const [space, setSpace] = useState<string | null>(null);
  const [scopes, setScopes] = useState<Scope[]>([]);
  const [busy, setBusy] = useState(false);
  const [confirmAs, setConfirmAs] = useState<string | null>(null);
  const [gone, setGone] = useState<string | null>(null);

  useEffect(() => {
    if (!request) return;
    void listAccounts().then((d) => setAccounts(d.accounts), () => undefined);
    api<Ask>('POST', '/v1/oauth/authorize', request, { account }).then(
      (a) => {
        setAsk(a);
        setError(null);
        const open = (a.spaces ?? []).filter((s) => !s.no);
        setSpace(open.length === 1 ? open[0]!.slug : null);
        setScopes((['read', 'write'] as const).filter((s) => s === 'read' || a.asked?.includes(s)));
      },
      (e: Error) => {
        if (e instanceof ApiError && e.status === 401) signIn('/login');
        else setError(e.message);
      },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request, account]);

  const chosen = ask?.spaces?.find((s) => s.slug === space);
  const given = scopes.filter((s) => chosen?.scopes.includes(s));

  const decide = async (allow: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ redirect: string }>('POST', '/v1/oauth/authorize/decision', { request, allow, ...(allow && { space, scopes: given }) }, { account: ask?.account?.id });
      setConfirmAs(null);
      setGone(allow ? 'You can close this page and go back to the application.' : 'Nothing was allowed. You can close this page.');
      location.assign(r.redirect);
    } catch (e) {
      const email = e instanceof ApiError && e.code === 'reauth_required' ? (e.details as { email?: string } | undefined)?.email : undefined;
      if (email) setConfirmAs(email);
      else setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (confirmAs) {
    return <CodeStep email={confirmAs} autoSend title="Confirm it’s you" note={<>An application gets access to your data, so we check it is you. </>} onBack={() => setConfirmAs(null)} backLabel="← Back" onSignedIn={() => decide(true)} />;
  }
  if (gone) return <Card title="Back to the application" subtitle={gone}>{null}</Card>;
  if (error && !ask) {
    return (
      <Card title="This application cannot be connected" subtitle={error}>
        <p className="text-sm text-zinc-500" data-testid="authorize-error">
          Nothing was allowed and nothing was sent to it. Start again from the application.
        </p>
      </Card>
    );
  }
  if (!ask) return null;
  const { client } = ask;
  if (ask.problem) {
    const { redirect } = ask.problem;
    return (
      <Card title={`${client.name} asked for something this server does not do`} subtitle={ask.problem.message}>
        <button className={primaryCls} onClick={() => location.assign(redirect)} data-testid="authorize-return">
          Return to {client.target.host}
        </button>
      </Card>
    );
  }

  return (
    <Card title={`Connect ${client.name} to Koles?`} subtitle={<Where client={client} />}>
      <form
        className="space-y-5 pb-10"
        data-testid="authorize"
        onSubmit={(e) => {
          e.preventDefault();
          if (space && !busy) void decide(true);
        }}
      >
        <div className="flex flex-wrap items-center gap-x-2 text-sm">
          {accounts.length > 1 ? (
            <select aria-label="Account" value={ask.account!.id} onChange={(e) => setAccount(e.target.value)} className="min-w-0 flex-1 rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-sm" data-testid="authorize-account">
              {accounts.map((a) => (
                <option key={a.account.id} value={a.account.id}>
                  {a.account.email}
                </option>
              ))}
            </select>
          ) : (
            <span className="min-w-0 flex-1 break-words">
              As <b className="font-medium">{ask.account!.email}</b>
            </span>
          )}
          <button type="button" className={ghostCls} onClick={() => signIn('/login?add=1')}>
            Another account
          </button>
        </div>

        <Choice title="In one space">
          {ask.spaces!.map((s) => (
            <label key={s.slug} className={`flex items-baseline gap-2.5 px-3 py-2 text-sm ${s.no ? 'text-zinc-400' : 'cursor-pointer hover:bg-zinc-50'}`}>
              <input type="radio" name="space" className="translate-y-0.5 accent-indigo-600" checked={space === s.slug} disabled={!!s.no} onChange={() => setSpace(s.slug)} data-testid={`authorize-space-${s.slug}`} />
              <span className="min-w-0 break-words">
                {s.name} <span className="text-zinc-500">{s.no ? WHY[s.no] : s.kind === 'personal' ? 'personal' : ''}</span>
              </span>
            </label>
          ))}
          {!ask.spaces!.length && <p className="px-3 py-2 text-sm text-zinc-500">You have no space yet.</p>}
        </Choice>

        <Choice title="It may">
          {SCOPES.map(({ scope, label, hint }) => {
            const closed = !!chosen && !chosen.scopes.includes(scope);
            return (
              <label key={scope} className={`flex items-baseline gap-2.5 px-3 py-2 text-sm ${closed ? 'text-zinc-400' : 'cursor-pointer hover:bg-zinc-50'}`}>
                <input
                  type="checkbox"
                  className="translate-y-0.5 accent-indigo-600"
                  checked={scopes.includes(scope) && !closed}
                  disabled={scope === 'read' || closed}
                  onChange={(e) => setScopes((v) => (e.target.checked ? [...v, scope] : v.filter((x) => x !== scope)))}
                  data-testid={`authorize-scope-${scope}`}
                />
                <span>
                  {label} <span className="text-zinc-500">{closed ? 'not allowed in this space' : hint}</span>
                  {!closed && (scope === 'delete' || scope === 'admin') && ask.asked!.includes(scope) && <span className="ml-1.5 rounded bg-amber-50 px-1.5 py-0.5 text-xs text-amber-800">it asks for this</span>}
                </span>
              </label>
            );
          })}
        </Choice>

        <p className="text-xs text-zinc-500">
          It acts as you and sees what you see, except restricted fields.{chosen?.days ? ` Access ends in ${chosen.days} days at the latest.` : ''} You can disconnect it at any time in the space’s settings, under API tokens and MCP.
        </p>
        {error && (
          <p className="text-sm text-red-600" role="alert">
            {error}
          </p>
        )}
        <div className="flex gap-2">
          <button type="button" className={`${primaryCls} !bg-white !text-zinc-800 ring-1 ring-zinc-300 hover:!bg-zinc-50`} disabled={busy} onClick={() => void decide(false)} data-testid="authorize-deny">
            Cancel
          </button>
          <button type="submit" className={primaryCls} disabled={busy || !space} data-testid="authorize-allow">
            {busy ? 'Connecting…' : 'Allow'}
          </button>
        </div>
      </form>
    </Card>
  );
}

function Choice({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset>
      <legend className="mb-1.5 text-xs font-medium text-zinc-500">{title}</legend>
      <div className="max-h-64 divide-y divide-zinc-200 overflow-y-auto rounded-md border border-zinc-200">{children}</div>
    </fieldset>
  );
}

/** Its name is what it calls itself; the address is what is known for sure. */
function Where({ client }: { client: Ask['client'] }) {
  const { target, documented } = client;
  return (
    <span data-testid="authorize-target">
      {target.kind === 'site' ? (
        <>
          Access goes to <b className="font-medium text-zinc-700">{target.host}</b>.
        </>
      ) : (
        <>Access goes to a program on this device ({target.host}).</>
      )}{' '}
      {documented ? `It is described at ${documented}.` : 'Its name is not verified.'} Go on only if you started this yourself.
    </span>
  );
}
