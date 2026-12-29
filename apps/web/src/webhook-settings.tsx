/**
 * Webhooks of a space (ADR 0027), for its owners and admins: addresses events are sent to, with the log of what was sent and
 * a button to send it again, and addresses other services post messages to, in Slack's format. A signing secret and an
 * incoming address are shown once. A pane screen at `/<space>/settings/webhooks`.
 */
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, useEntities, useMe, useStore } from '@koles/client';
import { btn, Copyable, day, field, outline, primary, Row } from './api-settings.tsx';

export const WEBHOOKS_PATH = '/settings/webhooks';

interface Hook {
  id: string;
  name: string;
  url: string;
  events: string[];
  enabled: boolean;
  disabledReason: string | null;
  dropped: number;
  lastState: Delivery['state'] | null;
  lastAt: string | null;
}
interface Delivery {
  id: string;
  event: string;
  state: 'pending' | 'delivered' | 'failed' | 'skipped';
  attempts: number;
  status: number | null;
  error: string | null;
  durationMs: number | null;
  preview: unknown;
  createdAt: string;
  nextAttemptAt: string | null;
}
interface Incoming {
  id: string;
  name: string;
  hint: string;
  conversation: string | null;
  lastUsedAt: string | null;
}

const STATE: Record<Delivery['state'], string> = { pending: 'waiting', delivered: 'delivered', failed: 'failed', skipped: 'not sent' };
const time = (iso: string) => new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

export function WebhooksScreen() {
  const me = useMe();
  const store = useStore();
  const [data, setData] = useState<{ webhooks: Hook[]; events: string[]; allowPrivate: boolean; hooks: Incoming[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [off, setOff] = useState(false);
  const [turn, setTurn] = useState(0);
  const load = () => setTurn((n) => n + 1);
  const manager = me.role === 'owner' || me.role === 'admin';
  useEffect(() => {
    if (!manager) return;
    void Promise.all([store.http<{ webhooks: Hook[]; events: string[]; allowPrivate: boolean }>('GET', '/v1/webhooks'), store.http<{ hooks: Incoming[] }>('GET', '/v1/incoming-webhooks')]).then(
      ([a, b]) => {
        setData({ ...a, ...b });
        setError(null);
      },
      // a server with KOLES_WEBHOOKS=0 has no such addresses
      (e: Error) => (e instanceof ApiError && e.status === 404 ? setOff(true) : setError(e.message)),
    );
  }, [store, manager, turn]);

  return (
    <div className="h-full overflow-y-auto" data-testid="webhooks">
      <div className="mx-auto max-w-2xl p-6 text-sm">
        <h1 className="text-[17px] font-semibold">Webhooks</h1>
        {!manager && <p className="mt-3 text-[13px] text-muted">Only an owner or an admin of the space sees its webhooks.</p>}
        {off && <p className="mt-3 text-[13px] text-muted">Webhooks are switched off on this server (KOLES_WEBHOOKS=0).</p>}
        <Problem text={error} />
        {data && (
          <>
            <Outgoing hooks={data.webhooks} events={data.events} allowPrivate={data.allowPrivate} onChanged={load} />
            <IncomingHooks hooks={data.hooks} onChanged={load} />
          </>
        )}
      </div>
    </div>
  );
}

function Problem({ text }: { text: string | null }) {
  return text ? (
    <p className="mt-2 text-[12px] text-red-600" role="alert">
      {text}
    </p>
  ) : null;
}

/** Runs one thing at a time and keeps its error for the reader. */
function useAct(): [busy: boolean, error: string | null, act: (fn: () => Promise<unknown>) => Promise<void>] {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return [busy, error, act];
}

/** A secret, once. */
function Once({ title, label, text, testId, onDone, children }: { title: string; label: string; text: string; testId: string; onDone: () => void; children?: ReactNode }) {
  return (
    <div className="my-3 space-y-3 rounded-lg border border-line p-4" data-testid={`${testId}-fresh`}>
      <div>
        <h3 className="text-[14px] font-semibold">{title}</h3>
        <p className="mt-0.5 text-[12.5px] text-muted">Copy it now: it is shown once. {children}</p>
      </div>
      <Copyable label={label} text={text} testId={`${testId}-value`} />
      <button type="button" onClick={onDone} className={outline} data-testid={`${testId}-done`}>
        Done, I copied it
      </button>
    </div>
  );
}

/* ------------------------------------------------------------------ outgoing */

function Outgoing({ hooks, events, allowPrivate, onChanged }: { hooks: Hook[]; events: string[]; allowPrivate: boolean; onChanged: () => void }) {
  const store = useStore();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, error, act] = useAct();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void act(async () => {
      const r = await store.http<{ secret: string }>('POST', '/v1/webhooks', { name: name.trim(), url: url.trim(), events: picked.length ? picked : ['*'] });
      setSecret(r.secret);
      setName('');
      setUrl('');
      setPicked([]);
      onChanged();
    });
  };
  return (
    <section className="mt-5 border-t border-line pt-5">
      <h2 className="text-[14px] font-semibold">Koles tells other services</h2>
      <p className="mt-0.5 mb-2 text-[12.5px] text-muted">Events go to a public https address{allowPrivate && ' or one in the server’s private network'}, signed. Only what every member of the space sees is sent: never private channels, direct messages or private projects.</p>
      {secret && (
        <Once title="Signing secret" label="Secret" text={secret} testId="webhook-secret" onDone={() => setSecret(null)}>
          The receiver checks with it that a request is from here.
        </Once>
      )}
      <ul className="divide-y divide-line">
        {hooks.map((h) => (
          <OutgoingRow key={h.id} h={h} onChanged={onChanged} onSecret={setSecret} />
        ))}
      </ul>
      <form onSubmit={submit} className="mt-3 space-y-2" data-testid="webhook-form">
        <div className="flex flex-wrap gap-2">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" maxLength={80} aria-label="Webhook name" className={`${field} basis-40`} data-testid="webhook-name" />
          <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/hooks/koles" type="url" aria-label="Webhook address" className={`${field} flex-1 basis-60`} data-testid="webhook-url" />
        </div>
        <details className="text-[13px]">
          <summary className="cursor-pointer text-muted" data-testid="webhook-events">
            {picked.length ? `${picked.length} chosen events` : 'All events'}
          </summary>
          <fieldset className="mt-1 grid gap-1 sm:grid-cols-2">
            <legend className="sr-only">Events to send</legend>
            {events.map((e) => (
              <label key={e} className="flex items-center gap-2 font-mono text-[12px]">
                <input type="checkbox" className="accent-copper-600" checked={picked.includes(e)} onChange={(x) => setPicked((p) => (x.target.checked ? [...p, e] : p.filter((y) => y !== e)))} />
                {e}
              </label>
            ))}
          </fieldset>
        </details>
        <button type="submit" disabled={busy || !name.trim() || !url.trim()} className={primary} data-testid="webhook-create">
          Add webhook
        </button>
        <Problem text={error} />
      </form>
    </section>
  );
}

function OutgoingRow({ h, onChanged, onSecret }: { h: Hook; onChanged: () => void; onSecret: (s: string) => void }) {
  const store = useStore();
  const [open, setOpen] = useState(false);
  const [turn, setTurn] = useState(0);
  const [busy, error, act] = useAct();
  const state = h.enabled ? (h.lastState && h.lastAt ? `last ${STATE[h.lastState]} ${time(h.lastAt)}` : 'nothing sent yet') : `off${h.disabledReason ? `: ${h.disabledReason}` : ''}`;
  const small = `${btn} h-7 px-2 text-[12px] border border-line hover:bg-hover`;
  return (
    <>
      <Row
        testId="webhook-row"
        name={h.name}
        about={`${h.url} · ${h.events.includes('*') ? 'all events' : h.events.join(', ')} · ${state}${h.dropped ? ` · ${h.dropped} not sent, over the hourly limit` : ''}`}
        verb="Delete"
        onRevoke={() => store.http('DELETE', `/v1/webhooks/${h.id}`).then(onChanged)}
      />
      <li className="border-t-0! pb-3">
        <div className="flex flex-wrap gap-1.5">
          <button type="button" disabled={busy} className={small} onClick={() => setOpen(!open)} aria-expanded={open} aria-label={`Deliveries of ${h.name}`} data-testid="webhook-log">
            Deliveries
          </button>
          <button
            type="button"
            disabled={busy || !h.enabled}
            className={small}
            onClick={() =>
              void act(async () => {
                await store.http('POST', `/v1/webhooks/${h.id}/ping`);
                setOpen(true);
                setTurn((n) => n + 1);
              })
            }
            data-testid="webhook-ping"
          >
            Send a test
          </button>
          <button type="button" disabled={busy} className={small} onClick={() => void act(async () => onSecret((await store.http<{ secret: string }>('POST', `/v1/webhooks/${h.id}/secret`)).secret))} data-testid="webhook-rotate">
            New secret
          </button>
          <button type="button" disabled={busy} className={small} onClick={() => void act(() => store.http('PATCH', `/v1/webhooks/${h.id}`, { enabled: !h.enabled }).then(onChanged))} data-testid="webhook-toggle">
            {h.enabled ? 'Turn off' : 'Turn on'}
          </button>
        </div>
        <Problem text={error} />
        {open && <Deliveries id={h.id} turn={turn} />}
      </li>
    </>
  );
}

function Deliveries({ id, turn }: { id: string; turn: number }) {
  const store = useStore();
  const [list, setList] = useState<Delivery[] | null>(null);
  const [again, setAgain] = useState(0);
  const [busy, error, act] = useAct();
  const load = () => setAgain((n) => n + 1);
  const waiting = list?.some((d) => d.state === 'pending' && (!d.nextAttemptAt || Date.parse(d.nextAttemptAt) - Date.now() < 15_000));
  useEffect(() => {
    void act(async () => setList((await store.http<{ deliveries: Delivery[] }>('GET', `/v1/webhooks/${id}/deliveries`)).deliveries));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `act` only sets state
  }, [store, id, turn, again]);
  // one that is on its way is looked at again until it has arrived
  useEffect(() => {
    if (!waiting) return undefined;
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, [waiting]);
  return (
    <div className="mt-2" data-testid="webhook-deliveries">
      <Problem text={error} />
      {list?.length === 0 && <p className="text-[12.5px] text-muted">Nothing in the last 14 days.</p>}
      <ul className="space-y-1.5">
        {list?.map((d) => (
          <li key={d.id} className="rounded-md bg-hover px-3 py-2 text-[12.5px]" data-testid="webhook-delivery" data-state={d.state}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-[12px]">{d.event}</span>
              <span className={d.state === 'failed' ? 'text-red-600' : 'text-muted'}>
                {STATE[d.state]}
                {d.status ? ` · ${d.status}` : ''}
                {d.attempts > 1 ? ` · ${d.attempts} attempts` : ''} · {time(d.createdAt)}
                {d.state === 'pending' && d.attempts && d.nextAttemptAt ? ` · next ${time(d.nextAttemptAt)}` : ''}
              </span>
              <span className="flex-1" />
              <button type="button" disabled={busy || d.state === 'pending'} className="rounded px-1.5 py-0.5 font-medium text-accent-ink hover:bg-bg disabled:opacity-50" onClick={() => void act(() => store.http('POST', `/v1/webhooks/deliveries/${d.id}/redeliver`).then(load))} data-testid="webhook-redeliver">
                Send again
              </button>
            </div>
            {d.error && <div className="text-muted">{d.error}</div>}
            <details>
              <summary className="cursor-pointer text-muted">Contents, without texts</summary>
              <pre className="mt-1 overflow-x-auto font-mono text-[11.5px]">{JSON.stringify(d.preview, null, 2)}</pre>
            </details>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ------------------------------------------------------------------ incoming */

function IncomingHooks({ hooks, onChanged }: { hooks: Incoming[]; onChanged: () => void }) {
  const store = useStore();
  const places = useEntities<{ subjectId: string | null; readOnly?: boolean; archived?: boolean }>('core.discussion')
    .filter((d) => !d.data.subjectId && !d.data.readOnly && !d.data.archived)
    .toSorted((a, b) => a.title.localeCompare(b.title));
  const [name, setName] = useState('');
  const [place, setPlace] = useState('');
  const [url, setUrl] = useState<string | null>(null);
  const [busy, error, act] = useAct();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void act(async () => {
      setUrl((await store.http<{ url: string }>('POST', '/v1/incoming-webhooks', { name: name.trim(), discussionId: place })).url);
      setName('');
      onChanged();
    });
  };
  return (
    <section className="mt-6 border-t border-line pt-5">
      <h2 className="text-[14px] font-semibold">Other services write here</h2>
      <p className="mt-0.5 mb-2 text-[12.5px] text-muted">An address in the format of Slack’s incoming webhooks: a tool that posts to Slack posts here once you change its address.</p>
      {url && (
        <Once title="Address" label="Whoever has it can write to this conversation" text={url} testId="incoming" onDone={() => setUrl(null)} />
      )}
      <ul className="divide-y divide-line">
        {hooks.map((h) => (
          <li key={h.id} className="flex items-center gap-2">
            <ul className="min-w-0 flex-1">
              <Row
                testId="incoming-row"
                name={h.name}
                about={`${h.conversation ?? 'a conversation you do not see'} · …${h.hint} · ${h.lastUsedAt ? `last used ${day(h.lastUsedAt)}` : 'never used'}`}
                verb="Revoke"
                onRevoke={() => store.http('DELETE', `/v1/incoming-webhooks/${h.id}`).then(onChanged)}
              />
            </ul>
            {h.conversation !== null && (
              <button
                type="button"
                disabled={busy}
                className={outline}
                onClick={() =>
                  void act(async () => {
                    setUrl((await store.http<{ url: string }>('POST', `/v1/incoming-webhooks/${h.id}/token`)).url);
                    onChanged();
                  })
                }
                aria-label={`New address for ${h.name}`}
                data-testid="incoming-rotate"
              >
                New address
              </button>
            )}
          </li>
        ))}
      </ul>
      <form onSubmit={submit} className="mt-3 flex flex-wrap gap-2" data-testid="incoming-form">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name its messages carry, e.g. CI" maxLength={80} aria-label="Name of the incoming webhook" className={`${field} flex-1 basis-52`} data-testid="incoming-name" />
        <select value={place} onChange={(e) => setPlace(e.target.value)} aria-label="Conversation" className={field} data-testid="incoming-place">
          <option value="">Where to…</option>
          {places.map((p) => (
            <option key={p.id} value={p.id}>
              {p.title}
            </option>
          ))}
        </select>
        <button type="submit" disabled={busy || !name.trim() || !place} className={primary} data-testid="incoming-create">
          Create address
        </button>
      </form>
      <Problem text={error} />
    </section>
  );
}
