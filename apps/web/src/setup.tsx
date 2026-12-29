/**
 * The first administrator of a server without a mail server or without KOLES_ADMIN_EMAIL (ADR 0026): the server prints `/setup#token=…` once in its log
 * while nobody has an account. The person says who they are and names the first space; the answer signs them in.
 *
 * The token leaves the address bar at once (history, screenshots, a shared screen) and is sent only in the request. A wrong,
 * late or used link gets one answer from the server, and this screen says how to get a new one.
 */
import { useEffect, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { authConfig, claimSetup, spacePath, type AuthConfig } from '@koles/client';
import { Card, inputCls, primaryCls } from './login.tsx';

const labelCls = 'mb-1 block text-[13px] font-medium text-fg';
const field = `${inputCls} !border-line-strong !bg-surface !text-fg`;

const tokenInHash = () => new URLSearchParams(location.hash.slice(1)).get('token') ?? '';

export function Setup() {
  const nav = useNavigate();
  const [token, setToken] = useState(tokenInHash);
  const [cfg, setCfg] = useState<AuthConfig | null>(null);
  const [failed, setFailed] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [space, setSpace] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const load = () => {
      if (location.hash) history.replaceState(history.state, '', '/setup');
      void authConfig().then((c) => (setCfg(c), setFailed(false)), () => setFailed(true));
    };
    // a new link opened in the tab of the old one: only the fragment changes
    const onHash = () => {
      const next = tokenInHash();
      if (!next) return;
      setToken(next);
      setError(null);
      load();
    };
    load();
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  if (failed) return <Card title="Set up this server" subtitle="The server does not answer. Check that it is running and reload the page.">{null}</Card>;
  if (!cfg) return null;
  const waits = !!cfg.setup && !cfg.setup.expired;
  if (!cfg.setup || !waits || !token) {
    return (
      <Card
        title={waits ? 'Open the link from the server’s log' : 'This setup link does not work'}
        subtitle={waits ? 'The first administrator comes in by the setup link the server printed when it started.' : cfg.setup ? 'It is older than an hour.' : 'It was used, it is older than an hour, or the server already has its first administrator.'}
      >
        <div className="space-y-3 text-sm text-muted" data-testid="setup-closed">
          <p>
            If nobody has signed in yet, restart the server — <code className="font-mono text-[12.5px] text-fg">docker compose restart</code>, or Restart in your hosting panel — and open the new link from its log.
          </p>
          <a href="/login" className="inline-block font-medium text-accent-ink hover:underline" data-testid="setup-to-login">
            Go to sign-in
          </a>
        </div>
      </Card>
    );
  }

  const asks = cfg.setup.email === 'ask';
  const create = async () => {
    if (!name.trim()) return setError('Enter your name');
    if (asks && !/^\S+@\S+\.\S+$/.test(email.trim())) return setError('Enter your email address');
    if (!space.trim()) return setError('Name the space');
    setBusy(true);
    setError(null);
    try {
      const r = await claimSetup({ token, name: name.trim(), space: space.trim(), ...(asks && { email: email.trim() }) });
      await nav({ href: r.space ? spacePath(r.space.slug) : '/new' });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
    return undefined;
  };

  return (
    <Card title="Set up this server" subtitle="You are its first administrator. This link works once.">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
        className="space-y-4"
        data-testid="setup-form"
      >
        <label className="block">
          <span className={labelCls}>Your name</span>
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" maxLength={80} className={field} data-testid="setup-name" />
        </label>
        {asks ? (
          <label className="block">
            <span className={labelCls}>Email</span>
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" placeholder="you@example.com" className={field} data-testid="setup-email" />
            <span className="mt-1 block text-[12px] text-muted">{cfg.emailCode ? 'Your sign-in address: codes will go there, so check it.' : 'Your sign-in address, once the server has a mail server.'}</span>
          </label>
        ) : (
          <p className="text-[13px] text-muted" data-testid="setup-email-fixed">
            Your sign-in address is the one in <code className="font-mono text-[12px] text-fg">KOLES_ADMIN_EMAIL</code>.
          </p>
        )}
        <label className="block">
          <span className={labelCls}>First space</span>
          <input value={space} onChange={(e) => setSpace(e.target.value)} placeholder="Your team or company" maxLength={80} className={field} data-testid="setup-space" />
        </label>
        <button type="submit" className={primaryCls} disabled={busy} data-testid="setup-create">
          {busy ? 'Setting up…' : 'Create the account and the space'}
        </button>
        {error && (
          <p className="text-sm text-red-600" role="alert" data-testid="setup-error">
            {error}
          </p>
        )}
      </form>
      {!cfg.emailCode && <p className="mt-6 text-[12px] text-muted">There is no mail server yet: stay signed in on this device. To invite people and to sign in elsewhere, set KOLES_SMTP_* and restart.</p>}
    </Card>
  );
}
