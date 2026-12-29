/** What the app says about a license (ADR 0025), apart from the screen so that it can be tested. */
import type { LicenseInfo } from '@koles/client';

export const DAY_MS = 86_400_000;
/** The administrator is reminded this long before the end. */
export const REMIND_DAYS = 30;

const FEATURES: Record<string, string> = { audit: 'Audit log', 'sso.oidc': 'SSO (OIDC)', 'sso.saml': 'SSO (SAML, beta)' };
/** A feature this build has no title for is shown by its id. */
export const featureTitle = (name: string) => FEATURES[name] ?? name;

export const day = (iso: string, year = true) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(year && { year: 'numeric' }), timeZone: 'UTC' });
export const daysLeft = (iso: string, now: number) => Math.max(0, Math.ceil((Date.parse(iso) - now) / DAY_MS));
const days = (n: number) => `${n} ${n === 1 ? 'day' : 'days'}`;

export const validity = (l: LicenseInfo, now: number) => (l.expiresAt ? `${day(l.expiresAt)} · ${days(daysLeft(l.expiresAt, now))} left` : '');

const PROBLEMS: Record<NonNullable<LicenseInfo['problem']>, string> = {
  malformed: 'The license key is damaged or incomplete.',
  signature: 'The license key is not signed by a key this server knows.',
  expired: 'The license key has expired.',
};

/** One sentence on where the license stands; null — active, and the dates say it all. */
export function statusText(l: LicenseInfo): string | null {
  if (l.problem) return `${PROBLEMS[l.problem]} Paid features are read-only until it is replaced.`;
  if (l.state === 'community') return 'No license. Chat and tasks work without one.';
  if (l.state === 'grace' && !l.expiresAt) return 'The license has expired. Pro keeps working for a few more days.';
  if (l.state === 'grace') return `Expired on ${day(l.expiresAt!, false)}. Pro keeps working until ${day(l.graceUntil!, false)}.`;
  if (l.state === 'readonly') return 'Pro is read-only. Nothing was deleted: you can view and export it.';
  return null;
}

export const peopleText = (l: LicenseInfo) =>
  l.people === null ? '—' : l.seats === null ? `${l.people}` : l.people > l.seats ? `${l.people} of ${l.seats} people. Nobody is blocked — contact us to extend.` : `${l.people} of ${l.seats}`;

/** Who changes the key, when it is not done with the form here. */
export function manageText(l: LicenseInfo): string | null {
  if (l.manage === 'env') return `Set by KOLES_LICENSE_KEY.${l.renewable ? ' A renewed key is ready: update the variable and restart the server.' : ''}`;
  if (l.manage === 'unset') return 'Set KOLES_ADMIN_EMAIL or KOLES_LICENSE_KEY to manage the license.';
  if (l.manage === 'admin') return 'The administrator of the server manages the license.';
  return null;
}

/** The strip on top of the app, for the administrator of the server alone. */
export function bannerOf(l: LicenseInfo | undefined, now: number): { text: string; urgent: boolean } | null {
  if (!l?.admin) return null;
  if (l.state === 'grace') return { text: `The Koles Pro license expired on ${day(l.expiresAt!, false)}. Pro keeps working until ${day(l.graceUntil!, false)}.`, urgent: true };
  if (l.state === 'active' && daysLeft(l.expiresAt!, now) <= REMIND_DAYS) return { text: `The Koles Pro license ends on ${day(l.expiresAt!)}, in ${days(daysLeft(l.expiresAt!, now))}.`, urgent: false };
  return null;
}
