/**
 * The license of the server (ADR 0025): a section of the space's settings and a strip on top of the app. Both live on
 * `me.license`, which only a Pro build sends, and only to owners, admins and the administrator of the server — in
 * Community there is nothing to draw. The key goes one way: it is entered here and never comes back.
 */
import { useState } from 'react';
import { Icon, useMe, useStore, type LicenseInfo } from '@koles/client';
import { bannerOf, featureTitle, manageText, peopleText, statusText, validity } from './license-text.ts';
import { btn, field, outline, primary, Section } from './settings-kit.tsx';

const BADGE: Record<LicenseInfo['state'], { text: string; look: string }> = {
  community: { text: 'No license', look: 'bg-hover text-muted' },
  active: { text: 'Active', look: 'bg-emerald-50 text-emerald-800' },
  grace: { text: 'Expired', look: 'bg-amber-50 text-amber-800' },
  readonly: { text: 'Read-only', look: 'bg-amber-50 text-amber-800' },
};

export function LicenseSection() {
  const license = useMe().license;
  const [now] = useState(() => Date.now());
  if (!license) return null;
  const badge = BADGE[license.state];
  const status = statusText(license);
  const manage = manageText(license);
  const rows: Array<[string, string]> = license.expiresAt
    ? [
        ...(license.state === 'active' ? [['Valid until', validity(license, now)] as [string, string]] : []),
        ['People', peopleText(license)],
        ['Includes', license.features.filter((f) => f.built).map((f) => featureTitle(f.name)).join(' · ') || '—'],
      ]
    : [];
  const missing = license.features.filter((f) => !f.built);
  return (
    <Section title="License" testId="settings-license" right={<span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${badge.look}`} data-testid="license-state">{badge.text}</span>}>
      {license.org && (
        <p className="mb-2 text-[13px] font-medium" data-testid="license-org">
          {license.org} · {license.tier === 'pro' ? 'Pro' : license.tier}
        </p>
      )}
      {status && (
        <p className="mb-2 text-[13px] text-muted" data-testid="license-status">
          {status}
        </p>
      )}
      {!!rows.length && (
        <dl className="grid grid-cols-[7rem_1fr] gap-y-1 text-[13px]" data-testid="license-facts">
          {rows.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-muted">{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {missing.map((f) => (
        <p key={f.name} className="mt-1 text-[12.5px] text-muted" data-testid="license-missing">
          {featureTitle(f.name)}: Included in your license, but not in this build.
        </p>
      ))}
      {license.revoked && (
        <p className="mt-2 text-[12.5px] text-amber-800" data-testid="license-revoked">
          The subscription of this license was cancelled or refunded. The key works until its own end.
        </p>
      )}
      {manage && (
        <p className="mt-2 text-[12.5px] text-muted" data-testid="license-manage">
          {manage}
        </p>
      )}
      {license.manage === 'here' && <KeyForm has={license.state !== 'community' || license.problem !== null} />}
    </Section>
  );
}

function KeyForm({ has }: { has: boolean }) {
  const store = useStore();
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The answer reaches `me` with the resync the command causes.
  const run = async (name: 'core.license.set' | 'core.license.remove', input: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await store.http('POST', `/v1/commands/${name}`, { input });
      setKey('');
      setOpen(false);
      setAsking(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-3 space-y-2">
      {!has || open ? (
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (key.trim()) void run('core.license.set', { key });
          }}
        >
          <input value={key} onChange={(e) => setKey(e.target.value)} placeholder="License key" aria-label="License key" autoComplete="off" spellCheck={false} className={`${field} font-mono`} data-testid="license-key" />
          <button type="submit" disabled={busy || !key.trim()} className={primary} data-testid="license-save">
            {busy ? 'Checking…' : 'Save'}
          </button>
          {has && (
            <button type="button" onClick={() => setOpen(false)} className={`${btn} text-muted hover:bg-hover`}>
              Cancel
            </button>
          )}
        </form>
      ) : asking ? (
        <div className="flex flex-wrap items-center gap-2 text-[13px]">
          <span>Remove the key? Pro becomes read-only; nothing is deleted.</span>
          <button type="button" disabled={busy} onClick={() => void run('core.license.remove', {})} className={outline} data-testid="license-remove-confirm">
            Remove
          </button>
          <button type="button" onClick={() => setAsking(false)} className={`${btn} text-muted hover:bg-hover`}>
            Cancel
          </button>
        </div>
      ) : (
        <div className="flex gap-2">
          <button type="button" onClick={() => setOpen(true)} className={outline} data-testid="license-replace">
            Replace key…
          </button>
          <button type="button" onClick={() => setAsking(true)} className={`${btn} text-muted hover:bg-hover`} data-testid="license-remove">
            Remove
          </button>
        </div>
      )}
      {error && (
        <p className="text-[12px] text-red-600" role="alert" data-testid="license-error">
          {error}
        </p>
      )}
    </div>
  );
}

export function LicenseBanner() {
  const license = useMe().license;
  const [now] = useState(() => Date.now());
  const [hidden, setHidden] = useState(false);
  const banner = bannerOf(license, now);
  if (!banner || (hidden && !banner.urgent)) return null;
  return (
    <div className={`flex items-center gap-2 px-3 py-1.5 text-[12.5px] ${banner.urgent ? 'bg-amber-100 text-amber-900' : 'border-b border-line bg-hover text-fg'}`} role="status" data-testid="license-banner">
      <span className="min-w-0 flex-1">{banner.text}</span>
      {!banner.urgent && (
        <button type="button" onClick={() => setHidden(true)} className="rounded px-1.5 text-muted hover:text-fg" aria-label="Hide the reminder">
          <Icon name="x" size={14} />
        </button>
      )}
    </div>
  );
}
