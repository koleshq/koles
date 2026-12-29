/** What the app says about a license, and to whom (ADR 0025). */
import { describe, expect, it } from 'vitest';
import type { LicenseInfo } from '@koles/client';
import { bannerOf, DAY_MS, featureTitle, manageText, peopleText, statusText, validity } from '../src/license-text.ts';

const EXPIRES = '2028-01-15T10:00:00.000Z';
const at = (days: number) => Date.parse(EXPIRES) + days * DAY_MS;
const info = (over: Partial<LicenseInfo> = {}): LicenseInfo => ({ state: 'active', problem: null, org: 'Acme Ltd', tier: 'pro', expiresAt: EXPIRES, graceUntil: '2028-01-29T10:00:00.000Z', seats: 50, people: 37, features: [], manage: 'here', admin: true, ...over });
const none = info({ state: 'community', org: null, tier: null, expiresAt: null, graceUntil: null, seats: null });

describe('the section', () => {
  it('each state in its own words', () => {
    expect(statusText(info())).toBeNull();
    expect(validity(info(), at(-383))).toBe('15 Jan 2028 · 383 days left');
    expect(validity(info(), at(-1))).toBe('15 Jan 2028 · 1 day left');
    expect(statusText(none)).toBe('No license. Chat and tasks work without one.');
    expect(statusText(info({ state: 'grace' }))).toBe('Expired on 15 Jan. Pro keeps working until 29 Jan.');
    expect(statusText(info({ state: 'readonly' }))).toBe('Pro is read-only. Nothing was deleted: you can view and export it.');
    expect(statusText({ ...none, problem: 'signature' })).toMatch(/not signed by a key this server knows/);
  });

  it('an owner who is not the administrator of the server gets no dates', () => {
    const theirs = info({ org: null, tier: null, expiresAt: null, graceUntil: null, seats: null, people: null, admin: false, manage: 'admin' });
    expect(statusText({ ...theirs, state: 'grace' })).toBe('The license has expired. Pro keeps working for a few more days.');
    expect(statusText({ ...theirs, state: 'readonly' })).toMatch(/read-only/);
    expect(bannerOf({ ...theirs, state: 'grace' }, 0)).toBeNull();
  });

  it('people over the package: said, and nobody is blocked', () => {
    expect(peopleText(info())).toBe('37 of 50');
    expect(peopleText(info({ people: 52 }))).toBe('52 of 50 people. Nobody is blocked — contact us to extend.');
    expect(peopleText(info({ people: null, seats: null }))).toBe('—');
    expect(peopleText(info({ seats: null }))).toBe('37');
  });

  it('a feature by its title, an unknown one by its id', () => {
    expect(featureTitle('sso.oidc')).toBe('SSO (OIDC)');
    expect(featureTitle('sso.saml')).toBe('SSO (SAML, beta)');
    expect(featureTitle('some.feature')).toBe('some.feature');
  });

  it('who changes the key', () => {
    expect(manageText(info())).toBeNull();
    expect(manageText(info({ manage: 'env' }))).toBe('Set by KOLES_LICENSE_KEY.');
    expect(manageText(info({ manage: 'env', renewable: true }))).toMatch(/update the variable/);
    expect(manageText(info({ manage: 'unset' }))).toBe('Set KOLES_ADMIN_EMAIL or KOLES_LICENSE_KEY to manage the license.');
  });
});

describe('the strip on top', () => {
  it('for the administrator: from 30 days before the end, and through the grace', () => {
    expect(bannerOf(info(), at(-31))).toBeNull();
    expect(bannerOf(info(), at(-30))).toEqual({ text: 'The Koles Pro license ends on 15 Jan 2028, in 30 days.', urgent: false });
    expect(bannerOf(info({ state: 'grace' }), at(3))).toMatchObject({ urgent: true });
    expect(bannerOf(info({ state: 'readonly' }), at(30))).toBeNull();
    expect(bannerOf(none, at(0))).toBeNull();
  });

  it('for nobody else, and never in Community', () => {
    expect(bannerOf(info({ state: 'grace', admin: false }), at(3))).toBeNull();
    expect(bannerOf(undefined, at(3))).toBeNull();
  });
});
