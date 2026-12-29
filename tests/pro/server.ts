/**
 * A stand-in for a Pro build, for tests: the real one is another repository. It calls the server the way that one does,
 * with the paid probe module and a public key made for the run. The private half arrives nowhere: with KOLES_TEST_KEYS_OUT
 * the file gets ready keys, signed here, for the e2e scenario.
 */
import fs from 'node:fs';
import { run } from '../../apps/server/src/server.ts';
import { claimsOf, licenseKey, TEST_KEYS } from '../../packages/core/kernel/test/license-kit.ts';

const DAY = 86_400_000;
const until = (days: number) => ({ issuedAt: new Date(Date.now() - 400 * DAY).toISOString(), expiresAt: new Date(Date.now() + days * DAY).toISOString() });
const out = process.env.KOLES_TEST_KEYS_OUT;
if (out) fs.writeFileSync(out, JSON.stringify({ org: claimsOf().org, active: licenseKey({ ...until(300), features: ['probe', 'other'] }), ending: licenseKey(until(10)), grace: licenseKey(until(-3)), expired: licenseKey(until(-30)) }));

run({ edition: 'pro', licenseKeys: TEST_KEYS, modules: { probe_pro: () => import('../../packages/core/kernel/test/probe/probe-pro.ts') } });
