/**
 * API tokens and MCP (ADR 0023): the personal tokens an agent (Claude Code, Cursor…) works with — for this person in this
 * space. List, create, revoke. A new token is shown once, with ready configs for the clients. Creating one asks for the
 * emailed code again when the last sign-in is over 24 hours old (the server decides). Applications connected by signing in
 * (OAuth, ADR 0024) are listed above them. A pane screen at
 * `/<space>/settings/tokens`, opened from the profile menu, the phone's You and the palette.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { ApiError, useMe, useStore } from '@koles/client';
import { CodeStep } from './login.tsx';

export const TOKENS_PATH = '/settings/tokens';

type Scope = 'read' | 'write' | 'delete' | 'admin';
interface Token {
  id: string;
  name: string;
  hint: string;
  scopes: Scope[];
  modules: string[] | null;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
}
interface Listing {
  tokens: Token[];
  policy: { enabled: boolean; maxDays: number; maxScopes: Scope[] };
  /** The server's operator may have switched `/mcp` off (KOLES_MCP=0). */
  mcp: boolean;
}

const SCOPES: Array<{ scope: Scope; label: string; hint: string }> = [
  { scope: 'read', label: 'Read', hint: 'what you can see here' },
  { scope: 'write', label: 'Create and change', hint: 'tasks, messages, files; it can undo its own changes' },
  { scope: 'delete', label: 'Delete', hint: 'whatever you may delete' },
  { scope: 'admin', label: 'Administer', hint: 'members, access and settings your role lets you manage' },
];
const DAYS = [7, 30, 90];

export const btn = 'h-8 rounded-lg px-3 text-[13px] font-medium disabled:opacity-50';
export const primary = `${btn} bg-primary text-on-primary hover:bg-primary-hover`;
export const outline = `${btn} border border-line hover:bg-hover`;
export const field = 'h-8 min-w-0 rounded-lg border border-line bg-bg px-2.5 text-[13px] outline-none focus:border-accent';

export const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

export function ApiTokensScreen() {
  const me = useMe();
  const store = useStore();
  const [data, setData] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fresh, setFresh] = useState<{ token: string; name: string } | null>(null);
  const [turn, setTurn] = useState(0);
  const load = () => setTurn((n) => n + 1);
  useEffect(() => {
    void store.http<Listing>('GET', '/v1/tokens').then(
      (d) => {
        setData(d);
        setError(null);
      },
      (e: Error) => setError(e.message),
    );
  }, [store, turn]);

  const guest = me.role === 'guest';
  return (
    <div className="h-full overflow-y-auto" data-testid="api-tokens">
      <div className="mx-auto max-w-2xl p-6 text-sm">
        <h1 className="text-[17px] font-semibold">API tokens and MCP</h1>
        <p className="mt-1 text-[13px] text-muted">
          Connect Claude, ChatGPT, Cursor or another AI application to {me.tenant.name}. It acts as you, in this space only, and never sees more than you do. Restricted fields stay closed to it.
        </p>
        {error && (
          <p className="mt-3 text-[13px] text-red-600" role="alert">
            {error}
          </p>
        )}
        {data && !data.mcp && <Notice testId="mcp-off">MCP is switched off on this server (KOLES_MCP=0): tokens do not work until its operator turns it on.</Notice>}
        {data && !data.policy.enabled && <Notice testId="api-off">API access is switched off in this space by its owner or an admin.</Notice>}
        {guest && <Notice testId="tokens-guest">Guests cannot create API tokens.</Notice>}
        {data?.mcp && !guest && data.policy.enabled && <Apps />}
        {fresh && <Fresh token={fresh.token} name={fresh.name} onDone={() => setFresh(null)} />}
        {data && !guest && data.policy.enabled && !fresh && (
          <Create
            policy={data.policy}
            onCreated={(t) => {
              setFresh(t);
              load();
            }}
          />
        )}
        {data && <List tokens={data.tokens} onChanged={load} />}
      </div>
    </div>
  );
}

interface App {
  id: string;
  clientName: string;
  scopes: Scope[];
  expiresAt: string;
  lastUsedAt: string | null;
}

/** Applications connected by signing in (OAuth, ADR 0024). A server without it answers 404: then only tokens are shown. */
function Apps() {
  const store = useStore();
  const [apps, setApps] = useState<App[] | null>(null);
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    void store.http<{ grants: App[] }>('GET', '/v1/oauth/grants').then((d) => setApps(d.grants), () => setApps(null));
  }, [store, turn]);
  if (!apps) return null;
  return (
    <section className="mt-5 border-t border-line pt-5" data-testid="apps">
      <h2 className="text-[14px] font-semibold">Connected applications</h2>
      <p className="mt-0.5 mb-3 text-[12.5px] text-muted">Give the application this address. It opens Koles, you sign in and choose what it may do.</p>
      <Copyable label="Address of the connector" text={`${location.origin}/mcp`} testId="connector-url" />
      <ul className="mt-2 divide-y divide-line">
        {apps.map((a) => (
          <Row
            key={a.id}
            testId="app-row"
            name={a.clientName}
            about={`${a.scopes.join(', ')} · until ${day(a.expiresAt)} · ${a.lastUsedAt ? `last used ${day(a.lastUsedAt)}` : 'never used'}`}
            verb="Disconnect"
            onRevoke={() => store.http('DELETE', `/v1/oauth/grants/${a.id}`).then(() => setTurn((n) => n + 1))}
          />
        ))}
      </ul>
    </section>
  );
}

/** A thing with access and the button that ends it, asked twice. */
export function Row({ name, about, verb, testId, onRevoke }: { name: ReactNode; about: string; verb: string; testId: string; onRevoke: () => Promise<unknown> }) {
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <li className="py-2.5" data-testid={testId}>
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium">{name}</div>
          <div className="text-[12px] text-muted">{about}</div>
        </div>
        {asking ? (
          <>
            <button type="button" onClick={() => void onRevoke().catch((e: Error) => setError(e.message))} className={`${btn} bg-red-600 text-white hover:bg-red-700`} data-testid={`${testId}-confirm`}>
              {verb}
            </button>
            <button type="button" onClick={() => setAsking(false)} className={`${btn} text-muted hover:bg-hover`}>
              Keep
            </button>
          </>
        ) : (
          <button type="button" onClick={() => setAsking(true)} className={outline} data-testid={`${testId}-revoke`}>
            {verb}…
          </button>
        )}
      </div>
      {error && (
        <p className="mt-1 text-[12px] text-red-600" role="alert">
          {error}
        </p>
      )}
    </li>
  );
}

function Notice({ children, testId }: { children: ReactNode; testId: string }) {
  return (
    <p className="mt-3 rounded-md bg-hover px-3 py-2 text-[13px]" data-testid={testId}>
      {children}
    </p>
  );
}

function Create({ policy, onCreated }: { policy: Listing['policy']; onCreated: (t: { token: string; name: string }) => void }) {
  const store = useStore();
  const allowed = SCOPES.filter((s) => policy.maxScopes.includes(s.scope));
  const terms = DAYS.filter((d) => d <= policy.maxDays);
  if (!terms.length) terms.push(policy.maxDays);
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<Scope[]>(() => (['read', 'write'] as const).filter((s) => policy.maxScopes.includes(s)));
  const [days, setDays] = useState(terms.includes(30) ? 30 : terms.at(-1)!);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmAs, setConfirmAs] = useState<string | null>(null);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const { token } = await store.http<{ token: string }>('POST', '/v1/tokens', { name: name.trim(), scopes, days });
      setConfirmAs(null);
      onCreated({ token, name: name.trim() });
    } catch (e) {
      const email = e instanceof ApiError && e.code === 'reauth_required' ? (e.details as { email?: string } | undefined)?.email : undefined;
      if (email) setConfirmAs(email);
      else setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (confirmAs) {
    return (
      <div className="[&>div]:min-h-0 [&>div]:pt-8" data-testid="token-reauth">
        <CodeStep email={confirmAs} autoSend title="Confirm it’s you" note={<>A token opens your data to a program, so we check it is you. </>} onBack={() => setConfirmAs(null)} backLabel="← Cancel" onSignedIn={create} />
      </div>
    );
  }
  return (
    <form
      className="mt-5 space-y-3 border-t border-line pt-5"
      data-testid="token-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim() && !busy) void create();
      }}
    >
      <h2 className="text-[14px] font-semibold">New token</h2>
      <div className="flex flex-wrap gap-2">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name, e.g. Claude Code on my laptop" maxLength={80} aria-label="Token name" className={`${field} flex-1 basis-60`} data-testid="token-name" />
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Expires after" className={field} data-testid="token-days">
          {terms.map((d) => (
            <option key={d} value={d}>
              {d} days
            </option>
          ))}
        </select>
      </div>
      <fieldset className="space-y-1">
        <legend className="mb-1 text-[12.5px] text-muted">It may</legend>
        {allowed.map(({ scope, label, hint }) => (
          <label key={scope} className="flex items-baseline gap-2 text-[13px]">
            <input
              type="checkbox"
              className="translate-y-0.5 accent-copper-600"
              checked={scopes.includes(scope)}
              disabled={scope === 'read'}
              onChange={(e) => setScopes((s) => (e.target.checked ? [...s, scope] : s.filter((x) => x !== scope)))}
              data-testid={`token-scope-${scope}`}
            />
            <span>
              {label} <span className="text-muted">— {hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <button type="submit" disabled={busy || !name.trim()} className={primary} data-testid="token-create">
        {busy ? 'Creating…' : 'Create token'}
      </button>
      {error && (
        <p className="text-[12px] text-red-600" role="alert" data-testid="token-error">
          {error}
        </p>
      )}
    </form>
  );
}

/** The token, once: after «Done» nobody can show it again. */
function Fresh({ token, name, onDone }: { token: string; name: string; onDone: () => void }) {
  const url = `${location.origin}/mcp`;
  const cursor = JSON.stringify({ mcpServers: { koles: { url, headers: { Authorization: 'Bearer ${env:KOLES_TOKEN}' } } } }, null, 2);
  return (
    <section className="mt-5 space-y-4 rounded-lg border border-line p-4" data-testid="token-fresh">
      <div>
        <h2 className="text-[14px] font-semibold">“{name}” is ready</h2>
        <p className="mt-0.5 text-[12.5px] text-muted">Copy it now: it is shown once. Treat it like a password and keep it out of git.</p>
      </div>
      <Copyable label="Token" text={token} testId="token-value" />
      <Copyable label="1. Put it in your shell’s environment" text={`export KOLES_TOKEN='${token}'`} testId="token-env" />
      <Copyable label="2. Claude Code" text={`claude mcp add --transport http koles ${url} --header "Authorization: Bearer $KOLES_TOKEN"`} testId="token-claude" />
      <Copyable label="2. Or Cursor: .cursor/mcp.json" text={cursor} testId="token-cursor" />
      <button type="button" onClick={onDone} className={outline} data-testid="token-done">
        Done, I copied it
      </button>
    </section>
  );
}

export function Copyable({ label, text, testId }: { label: string; text: string; testId: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
    } catch {
      setState('failed'); // no clipboard over plain HTTP: the text is there to select
    }
  };
  return (
    <div>
      <div className="mb-1 flex items-center gap-2 text-[12.5px]">
        <span className="flex-1 text-muted">{label}</span>
        <button type="button" onClick={() => void copy()} className="rounded px-1.5 py-0.5 text-[12px] font-medium text-accent-ink hover:bg-hover" aria-label={`Copy: ${label}`}>
          {{ idle: 'Copy', copied: 'Copied', failed: 'Select and copy' }[state]}
        </button>
      </div>
      <pre className="overflow-x-auto rounded-md bg-hover px-3 py-2 font-mono text-[12px] select-all" data-testid={testId}>
        {text}
      </pre>
    </div>
  );
}

function List({ tokens, onChanged }: { tokens: Token[]; onChanged: () => void }) {
  const store = useStore();
  const [asking, setAsking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const revoke = async (id: string) => {
    try {
      await store.http('DELETE', `/v1/tokens/${id}`);
      setAsking(null);
      setError(null);
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <section className="mt-6 border-t border-line pt-5">
      <h2 className="mb-2 text-[14px] font-semibold">Your tokens in this space</h2>
      {!tokens.length && (
        <p className="text-[13px] text-muted" data-testid="tokens-empty">
          None yet.
        </p>
      )}
      <ul className="divide-y divide-line">
        {tokens.map((t) => (
          <li key={t.id} className="flex items-center gap-3 py-2.5" data-testid="token-row">
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">
                {t.name} <span className="font-mono text-[12px] font-normal text-muted">…{t.hint}</span>
              </div>
              <div className="text-[12px] text-muted">
                {t.scopes.join(', ')}
                {t.modules && ` · only ${t.modules.join(', ')}`} · expires {day(t.expiresAt)} · {t.lastUsedAt ? `last used ${day(t.lastUsedAt)}` : 'never used'}
              </div>
            </div>
            {asking === t.id ? (
              <>
                <button type="button" onClick={() => void revoke(t.id)} className={`${btn} bg-red-600 text-white hover:bg-red-700`} data-testid="token-revoke-confirm">
                  Revoke
                </button>
                <button type="button" onClick={() => setAsking(null)} className={`${btn} text-muted hover:bg-hover`}>
                  Keep
                </button>
              </>
            ) : (
              <button type="button" onClick={() => setAsking(t.id)} className={outline} aria-label={`Revoke ${t.name}`} data-testid="token-revoke">
                Revoke…
              </button>
            )}
          </li>
        ))}
      </ul>
      {error && (
        <p className="mt-2 text-[12px] text-red-600" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
