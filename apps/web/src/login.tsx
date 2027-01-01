/**
 * Sign-in (ADR 0012 §2): email → 6-digit code; Google only when the server says it is configured.
 * The letter's secondary link opens this screen as `/login#email=…&code=…` with the code filled in; the person confirms the
 * account with a button. A link never signs in by itself: anyone can send one with a code to their own account.
 * `/login?add=1` adds another account to the device (≤ 5) without signing the others out (ADR 0012 §6).
 * The code step is shared with the 7-day re-check of team spaces (`CodeStep`).
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { Icon, authConfig, demoSignIn, listAccounts, loadAccount, sendCode, signInWithGoogle, syncTimeZone, verifyCode, type AuthConfig, type DeviceAccount } from '@koles/client';
import { DemoDoor } from './demo.tsx';

const RESEND_S = 30;

/** Where to return after sign-in (a deep link that sent us here). */
export function rememberNext(path: string) {
  sessionStorage.setItem('koles.next', path);
}
export function takeNext(): string {
  const n = sessionStorage.getItem('koles.next');
  sessionStorage.removeItem('koles.next');
  return n && n.startsWith('/') && !n.startsWith('/login') ? n : '/';
}

/** The consent page is loaded anew: the router would rewrite the application's query on the way (authorize.tsx). */
const go = async (nav: ReturnType<typeof useNavigate>, href: string) => (href.startsWith('/oauth/') ? location.replace(href) : nav({ href }));

export function Card({ title, subtitle, children }: { title: string; subtitle?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-screen items-start justify-center px-4 pt-[18vh]">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center gap-2 text-sm font-semibold tracking-tight text-zinc-900">
          <img src="/icons/icon.svg" alt="" width={28} height={28} />
          Koles
        </div>
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-zinc-500">{subtitle}</p>}
        <div className="mt-6">{children}</div>
      </div>
    </div>
  );
}

export const inputCls = 'w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm outline-none focus:border-zinc-500 focus:ring-2 focus:ring-zinc-200';
export const primaryCls = 'w-full rounded-md bg-primary px-3 py-2 text-sm font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50';
export const ghostCls = 'rounded-md px-2 py-1 text-sm text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-40';

function fromHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  return { email: h.get('email') ?? '', code: (h.get('code') ?? '').replace(/\D/g, '').slice(0, 6) };
}

/** The code field: auto-submits on the 6th digit typed (a code from a link waits for the button), resend with a timer. Sends the first code itself when `autoSend`. */
export function CodeStep({ email, initialCode = '', autoSend = false, onSignedIn, onBack, inviteOnly = false, title = 'Check your email', note, backLabel = 'Another email' }: {
  email: string;
  initialCode?: string;
  autoSend?: boolean;
  onSignedIn: (user: { id: string; email: string }) => Promise<void> | void;
  onBack?: () => void;
  backLabel?: string;
  /** The server sends codes only to people with an account or an invite — and does not tell which it was. */
  inviteOnly?: boolean;
  title?: string;
  note?: ReactNode;
}) {
  const [code, setCode] = useState(initialCode);
  const [linked, setLinked] = useState(!!initialCode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wait, setWait] = useState(autoSend ? RESEND_S : initialCode ? 0 : RESEND_S);
  const sent = useRef(false);

  const send = async () => {
    setError(null);
    try {
      await sendCode(email);
      setCode('');
      setWait(RESEND_S);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  useEffect(() => {
    if (autoSend && !sent.current) {
      sent.current = true;
      void send();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // A letter link opened in a tab that is already here: only the fragment changes.
  useEffect(() => {
    const onHash = () => {
      const h = fromHash();
      if (!h.code) return;
      history.replaceState(null, '', location.pathname + location.search);
      setLinked(true);
      setCode(h.code);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  useEffect(() => {
    if (wait <= 0) return undefined;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  const verify = async (otp: string) => {
    setBusy(true);
    setError(null);
    try {
      const r = await verifyCode(email, otp);
      await onSignedIn(r.user);
    } catch {
      setError('Wrong or expired code — check the letter or send a new one');
      setCode('');
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (code.length === 6 && !busy && !linked) void verify(code);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code]);

  return (
    <Card
      title={title}
      subtitle={
        <>
          {note}
          {inviteOnly ? 'If this address has an account or an invite, a 6-digit code is on its way to' : 'We sent a 6-digit code to'} <b className="font-medium text-zinc-700" data-testid="login-sent-to">{email.trim().toLowerCase()}</b>
        </>
      }
    >
      <input
        autoFocus
        data-testid="login-code"
        inputMode="numeric"
        autoComplete="one-time-code"
        maxLength={6}
        value={code}
        disabled={busy}
        onChange={(e) => {
          setLinked(false);
          setCode(e.target.value.replace(/\D/g, '').slice(0, 6));
        }}
        placeholder="••••••"
        aria-label="6-digit code"
        className={`${inputCls} text-center font-mono text-2xl tracking-[0.5em]`}
      />
      {linked && code.length === 6 && (
        <button className={`${primaryCls} mt-3 break-words`} disabled={busy} onClick={() => void verify(code)} data-testid="login-confirm">
          {busy ? 'Signing in…' : `Sign in as ${email.trim().toLowerCase()}`}
        </button>
      )}
      {error && (
        <p className="mt-2 text-sm text-red-600" data-testid="login-error">
          {error}
        </p>
      )}
      <div className="mt-4 flex items-center justify-between">
        {onBack ? (
          <button className={ghostCls} onClick={onBack} data-testid="login-other-email">
            <Icon name="arrowLeft" size={14} /> {backLabel}
          </button>
        ) : (
          <span />
        )}
        <button className={ghostCls} disabled={wait > 0 || busy} onClick={() => void send()} data-testid="login-resend">
          {wait > 0 ? `Send again in ${wait}s` : 'Send again'}
        </button>
      </div>
    </Card>
  );
}

export function Login() {
  const nav = useNavigate();
  const [hash] = useState(fromHash);
  const [initialCode, setInitialCode] = useState(hash.code);
  const adding = new URLSearchParams(location.search).get('add') === '1';
  const [cfg, setCfg] = useState<AuthConfig | null>(null);
  const [device, setDevice] = useState<{ accounts: DeviceAccount[]; max: number } | null>(null);
  const [step, setStep] = useState<'email' | 'code'>(hash.email && hash.code ? 'code' : 'email');
  const [email, setEmail] = useState(hash.email);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (location.hash) history.replaceState(null, '', location.pathname + location.search); // the code must not linger in the address bar
    void authConfig().then(setCfg, () => setCfg({ google: false, emailCode: true, dev: false, registration: 'open' }));
    void listAccounts().then(setDevice);
    // Already signed in (e.g. a second tab) and not adding an account: go on.
    if (!adding) void loadAccount().then((a) => a && !hash.code && void go(nav, takeNext()));
  }, [nav, adding, hash.code]);

  // The letter's link opened in a tab that is already on the email step.
  useEffect(() => {
    const onHash = () => {
      const h = fromHash();
      if (!h.email || !h.code || step === 'code') return;
      history.replaceState(null, '', location.pathname + location.search);
      setInitialCode(h.code);
      setEmail(h.email);
      setStep('code');
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [step]);

  const full = adding && !!device && device.accounts.length >= device.max;
  const already = device?.accounts.find((a) => a.account.email === email.trim().toLowerCase());

  const send = async () => {
    if (!/^\S+@\S+\.\S+$/.test(email.trim())) return setError('Enter your email address');
    if (already) return void nav({ href: `/?account=${already.account.id}` }); // signed in already: just go there
    if (full) return setError(`Up to ${device.max} accounts can be signed in on this device — sign out of one first`);
    setBusy(true);
    setError(null);
    try {
      await sendCode(email);
      setInitialCode('');
      setStep('code');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
    return undefined;
  };

  const done = async (user: { id: string }) => {
    // The browser's time zone goes to the server at sign-in (ADR 0017 §2); the shell re-checks it on every start.
    void loadAccount(user.id).then((a) => a && syncTimeZone(a.account.timeZone, user.id));
    const next = takeNext();
    await go(nav, next === '/' ? `/?account=${user.id}` : next);
  };

  if (cfg?.demoMode) return <DemoDoor demo={cfg.demoMode} />;
  if (step === 'code') {
    return <CodeStep email={email} initialCode={initialCode} onSignedIn={done} onBack={() => setStep('email')} inviteOnly={cfg?.registration === 'invite_only'} />;
  }

  return (
    <Card title={adding ? 'Add an account' : 'Sign in to Koles'} subtitle={adding ? 'The accounts already signed in on this device stay signed in.' : cfg && (!cfg.emailCode || cfg.setup) ? undefined : 'No password — we email you a code.'}>
      {full && (
        <p className="mb-3 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800" data-testid="login-limit">
          {device.max} accounts are already signed in on this device — the most it holds. Sign out of one to add another.
        </p>
      )}
      {cfg && (!cfg.emailCode || cfg.setup) ? <NoMail setup={!!cfg.setup} google={cfg.google} /> : <form
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
        className="space-y-3"
      >
        <input autoFocus type="email" data-testid="login-email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" aria-label="Email" autoComplete="email" className={inputCls} />
        <button type="submit" className={primaryCls} disabled={busy || (full && !already)} data-testid="login-continue">
          {busy ? 'Sending…' : 'Continue with email'}
        </button>
        {error && <p className="text-sm text-red-600">{error}</p>}
      </form>}
      {cfg?.google && !full && (
        <>
          <div className="my-4 flex items-center gap-3 text-xs text-zinc-400">
            <div className="h-px flex-1 bg-zinc-200" /> or <div className="h-px flex-1 bg-zinc-200" />
          </div>
          <button className={`${primaryCls} !bg-white !text-zinc-800 ring-1 ring-zinc-300 hover:!bg-zinc-50`} onClick={() => void signInWithGoogle(`${location.origin}${takeNext()}`)} data-testid="login-google">
            Continue with Google
          </button>
        </>
      )}
      {cfg?.demo && <DemoForm onSignedIn={done} />}
      {adding && (
        <button className={`${ghostCls} mt-4`} onClick={() => history.back()} data-testid="login-cancel">
          <Icon name="arrowLeft" size={14} /> Back
        </button>
      )}
      {cfg?.registration === 'invite_only' && !adding && (
        <p className="mt-6 text-xs text-zinc-400" data-testid="login-invite-only">
          This server is invite-only: a new account needs an invite from someone who is already here.
        </p>
      )}
      {cfg?.dev && <p className="mt-6 text-xs text-zinc-400">Dev: the code is printed by the server and served at /v1/dev/mail?to=…</p>}
    </Card>
  );
}

/** No code can come: there is no mail server, or the first administrator has to open the setup link first (ADR 0026). Say what to do instead of a form that always fails. */
function NoMail({ setup, google }: { setup: boolean; google: boolean }) {
  return (
    <div className="rounded-md border border-line bg-surface px-3 py-2.5 text-sm text-muted" data-testid="login-no-mail">
      {setup ? (
        <>
          <b className="font-medium text-fg">This server is waiting for its first administrator.</b> Open the setup link from the server’s log — it works once, for an hour. A restart prints a new one.
        </>
      ) : (
        <>
          <b className="font-medium text-fg">This server cannot send sign-in codes:</b> it has no mail server.{google ? ' Sign in with Google, or ask' : ' Ask'} whoever runs it to set <code className="font-mono text-[12.5px]">KOLES_SMTP_*</code>.
        </>
      )}
    </div>
  );
}

/** The one demo account of a public stand (KOLES_DEMO_LOGIN=1): a password instead of a letter, for whoever has no mailbox here. */
function DemoForm({ onSignedIn }: { onSignedIn: (user: { id: string }) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!open) {
    return (
      <button className={`${ghostCls} mt-4`} onClick={() => setOpen(true)} data-testid="demo-open">
        Sign in with a demo account
      </button>
    );
  }
  const enter = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSignedIn((await demoSignIn(email, password)).user);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="mt-6 space-y-3 border-t border-zinc-200 pt-5"
      onSubmit={(e) => {
        e.preventDefault();
        void enter();
      }}
    >
      <h2 className="text-sm font-medium">Demo account</h2>
      <input autoFocus type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Demo email" aria-label="Demo email" autoComplete="username" className={inputCls} data-testid="demo-email" />
      <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Password" aria-label="Demo password" autoComplete="current-password" className={inputCls} data-testid="demo-password" />
      <button type="submit" className={primaryCls} disabled={busy || !email || !password} data-testid="demo-enter">
        {busy ? 'Signing in…' : 'Sign in'}
      </button>
      {error && (
        <p className="text-sm text-red-600" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
