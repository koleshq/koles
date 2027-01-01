/**
 * Composition root — the only place that knows which module packages exist. The build profile decides
 * which of them this process hosts (KOLES_MODULES) and which live in another process (KOLES_REMOTE). Self-Hosted Pro is
 * another build with an entry point of its own: it calls `run` with its modules, and no code here knows them (ADR 0025).
 *
 * Every variable is described in `.env.example`; the checks are in the core's `config.ts`. In short:
 *
 *   KOLES_MODULES=tasks,messenger   modules hosted here (this is the default)
 *   KOLES_REMOTE=tasks=http://localhost:4011   modules hosted by another process; both need the same KOLES_INTERNAL_SECRET,
 *     without which a server has no /internal/* endpoints at all
 *   KOLES_AUTH_SECRET (or KOLES_AUTH_SECRET_FILE), KOLES_PUBLIC_URL   required outside development
 *   KOLES_SMTP_*   the mail server; without it, or without KOLES_ADMIN_EMAIL, a fresh server prints a link for its first administrator (ADR 0026)
 *   KOLES_PUSH=0   switches web push off; KOLES_VAPID_* are its keys, made and kept in the database when not set
 *   KOLES_WEBHOOKS=0   switches off webhooks, outgoing and incoming (ADR 0027); KOLES_WEBHOOKS_ALLOW_PRIVATE=1 lets the outgoing
 *     ones reach a private network
 *   KOLES_REGISTRATION_MODE=invite_only|open, KOLES_ADMIN_EMAIL   who may create an account
 *   KOLES_DEV=1   development on this machine: dev mailbox (GET /v1/dev/mail?to=, letters also printed here), a fixed auth
 *     secret; refused with NODE_ENV=production or a public KOLES_PUBLIC_URL. KOLES_SEED=1 adds the demo identity and data.
 *   KOLES_ANTHROPIC_API_KEY   turns AI on with your own key (ADR 0016 §4); without it AI is off and hidden
 *   KOLES_MCP=0   switches off MCP for agents at /mcp (ADR 0023); KOLES_MCP_* are its limits
 *   KOLES_OAUTH=0   leaves /mcp with personal tokens only (ADR 0024); KOLES_DEMO_LOGIN=1 with KOLES_DEMO_EMAIL and
 *     KOLES_DEMO_PASSWORD   a password for one demo account of a public stand; off unless all three are set
 *   KOLES_DEMO=1   a public demo on a database of its own: a workspace for every visitor, everything wiped every
 *     KOLES_DEMO_RESET_HOURS (ADR 0029)
 *   KOLES_LICENSE_KEY, KOLES_LICENSE_REFRESH   Self-Hosted Pro (ADR 0025); Community needs neither and does not change with them
 *   Files (ADR 0016 §1): KOLES_BLOB=fs|s3. Jobs (ADR 0017 §1): the jobs of the modules hosted here are scheduled in pg-boss
 *     (UTC cron) and run as the system actor in every space where the module is enabled; a bad job declaration stops the start.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  aiLimitsFromEnv,
  aiRateFromEnv,
  authEnv,
  authSecretOf,
  blobStoreFromEnv,
  Budget,
  ConfigError,
  createAuth,
  createHttp,
  Db,
  dbConfigFromEnv,
  Demo,
  DEMO_LIMITS,
  DevMailer,
  EventBus,
  fileLimitsFromEnv,
  installCore,
  installModule,
  inviteRateFromEnv,
  isLoopbackUrl,
  issueSetupToken,
  Kernel,
  NoMailer,
  pickProvider,
  Push,
  RealtimeHub,
  refuseDemoData,
  refuseRealData,
  seedDev,
  serverConfig,
  setupNotice,
  SmtpMailer,
  tenantBySlug,
  ticketKeyFrom,
  waitForDb,
  Webhooks,
  type AuthOptions,
  type Edition,
  type LicenseKeys,
  type ManifestJson,
  type ModuleManifest,
} from '@koles/core';

type Load = () => Promise<{ default: ModuleManifest }>;

const KNOWN: Record<string, Load> = {
  tasks: () => import('@koles/mod-tasks/server'),
  messenger: () => import('@koles/mod-messenger/server'),
  docs: () => import('@koles/mod-docs/server'), // not among the default ones: ADR 0030 §9
};

async function fetchManifest(url: string, secret: string): Promise<ManifestJson[]> {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(`${url}/internal/manifest`, { headers: { 'x-koles-internal': secret } });
      if (res.ok) return (await res.json()) as ManifestJson[];
    } catch {
      /* host not up yet */
    }
    if (i > 60) throw new Error(`remote module host ${url} did not answer`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** What a build adds to Community (ADR 0025 §5). Community passes nothing. */
export interface StartOptions {
  /** More modules by name; hosted by default, and `KOLES_MODULES` / `KOLES_REMOTE` name them like the others. */
  modules?: Record<string, Load>;
  /** More ways to sign in; the kernel is there for `license.canWrite` and the administrator's address. */
  authPlugins?: (k: Kernel) => NonNullable<AuthOptions['plugins']>;
  /** One more reason to let an address register (`Registration.also`). */
  mayRegister?: (k: Kernel, email: string) => Promise<boolean>;
  /** `pro` — the app shows the license. */
  edition?: Edition;
  /** Paid features of the build that are not modules, e.g. `sso.oidc`. */
  features?: readonly string[];
  /** For tests: whose signature on a license key is good. Code only — no environment variable leads here. */
  licenseKeys?: LicenseKeys;
}

/** Starts the server from the environment; a wrong setting is a `ConfigError`. */
export async function startServer(opts: StartOptions = {}): Promise<{ kernel: Kernel; stop: () => Promise<void> }> {
  const known: Record<string, Load> = { ...KNOWN, ...opts.modules };
  const { dev, seed, publicUrl, host, port, modules: hosted, remotes: remoteSpec, internalSecret, smtp, mcp, oauth, push, webhooks, demo, demoMode, adminEmail, license } = serverConfig(process.env, Object.keys(opts.modules ?? {}));
  const cfg = dbConfigFromEnv();

  const modules: ModuleManifest[] = [];
  for (const name of hosted) {
    const load = Object.hasOwn(known, name) ? known[name] : undefined;
    if (!load) throw new ConfigError(`KOLES_MODULES: unknown module ${JSON.stringify(name)} (known: ${Object.keys(known).join(', ')})`);
    modules.push((await load()).default);
  }

  const migrates = process.env.KOLES_MIGRATE !== '0';
  // a server that does not migrate may have no administrator's address at all
  const dbUrl = migrates || seed ? cfg.adminUrl : cfg.appUrl;
  await waitForDb(dbUrl, { onWait: (why) => console.log(`waiting for Postgres (${why})`) });
  // before anything is written: a refused server leaves the database and the files of the other one as they were
  const here = path.dirname(fileURLToPath(import.meta.url));
  const blobs = blobStoreFromEnv(path.resolve(here, '../../../.local/files'));
  await (demoMode ? refuseRealData : refuseDemoData)(dbUrl, blobs);
  if (migrates) {
    await installCore(cfg.adminUrl, cfg);
    for (const m of modules) await installModule(cfg.adminUrl, m);
  }

  const remotes = [];
  for (const [name, url] of Object.entries(remoteSpec)) {
    const manifests = await fetchManifest(url, internalSecret!);
    const manifest = manifests.find((m) => m.name === name);
    if (!manifest) throw new Error(`${url} does not host ${name}`);
    remotes.push({ url, manifest });
  }

  const db = new Db(cfg.appUrl);
  const undoMinutes = Math.max(30, Number(process.env.KOLES_UNDO_MINUTES) || 30);
  const mailer = smtp ? new SmtpMailer(smtp) : dev ? new DevMailer() : new NoMailer();
  const budget = demoMode && new Budget(Date.now, demoMode.trafficMb * 1024 * 1024);
  const k = new Kernel({ db, modules, remotes, internalSecret, mailer, publicUrl, blobs, files: demoMode ? { maxBytes: DEMO_LIMITS.fileBytes } : fileLimitsFromEnv(), ...(budget && { guard: budget.guard, meter: budget.meter }), undoWindowMs: undoMinutes * 60_000, inviteRate: inviteRateFromEnv(), adminEmail, edition: opts.edition, features: opts.features, license: { ...license, publicKeys: opts.licenseKeys } });
  const mail = dev || !!smtp;
  if (push) k.push = new Push(k, { ...push, mail }); // before the events and the endpoints, which look for it once
  if (webhooks) k.webhooks = new Webhooks(k, webhooks);
  await k.license.fresh();
  if (!demoMode) k.license.start();
  const ai = demoMode ? null : pickProvider();
  const env = authEnv(dev);
  const { mayRegister } = opts;
  const auth = createAuth({
    kernel: k,
    mailer: k.mailer,
    publicUrl,
    mail,
    ...env,
    ...(mayRegister && env.registration && { registration: { ...env.registration, also: (email: string) => mayRegister(k, email) } }),
    plugins: opts.authPlugins?.(k),
  });
  const events = new EventBus(k, cfg.queueUrl);
  // Events of every module + the schedules of the jobs of the modules hosted here (ADR 0017 §1). A demo has none: they walk every
  // workspace every minute, which is more than the smallest servers can do, and nothing in a demo lives long enough to need them.
  await events.start({ jobs: !demoMode });
  const hub = new RealtimeHub(k, cfg.appUrl);
  await hub.start();
  if (seed) {
    await seedDev(cfg.adminUrl, k);
    // the messenger's demo (D46): channels, a DM, topics and a few hundred messages in Acme — through its own commands
    if (hosted.includes('messenger')) await (await import('@koles/mod-messenger/seed')).seedMessenger(k);
  }

  const publicDemo = demoMode && budget ? new Demo(k, cfg.adminUrl, demoMode, budget) : null;
  await publicDemo?.start();
  // accounts come and go with every reset: an administrator's link would hand the demo to whoever reads the log
  const setupLink = auth.setupLink && !demoMode;

  const webDist = process.env.KOLES_WEB_DIST ?? path.resolve(here, '../../web/dist');
  const http = createHttp(k, hub, { dev, auth, ai, aiLimits: aiLimitsFromEnv(), aiRate: dev ? null : aiRateFromEnv(), mcp, oauth, demo, demoMode: publicDemo, setup: setupLink ? { adminEmail: auth.registration.adminEmail } : null, clientIpHeader: process.env.KOLES_CLIENT_IP_HEADER?.trim() || undefined, ticketKey: ticketKeyFrom(authSecretOf()), trustProxy: process.env.KOLES_TRUST_PROXY === '1', webDist: process.env.KOLES_SERVE_WEB === '1' ? webDist : undefined });
  // Before the first answer: whoever sees the server up may stop it, or look for the link in the log.
  const stop = async () => {
    k.license.stop();
    await publicDemo?.stop();
    await events.stop();
    await hub.stop();
    await auth.close();
    await db.close();
  };
  const exit = () => void stop().then(() => process.exit(0));
  process.on('SIGINT', exit);
  process.on('SIGTERM', exit);
  const setupToken = setupLink ? await issueSetupToken(k) : null;
  http.listen(port, host);
  console.log(`koles server ${host}:${port} hosts [${hosted.join(', ')}] remote [${Object.keys(remoteSpec).join(', ')}] files [${blobs.kind}] ai [${ai ? `${ai.name}/${ai.model}` : 'off'}] registration [${auth.registration.mode}]${k.edition === 'pro' ? ` license [${k.license.state()}]` : ''}`);
  if (mcp && (await tenantBySlug(k, 'mcp'))) console.warn('a space has the address /mcp, which now belongs to MCP: its pages open from inside the app but not by a direct link; KOLES_MCP=0 gives the address back');
  if (mcp && oauth && !publicUrl.startsWith('https://') && !isLoopbackUrl(publicUrl)) console.warn('OAuth for /mcp is off: KOLES_PUBLIC_URL is not https; personal tokens work');
  if (webhooks?.allowPrivate) console.warn('KOLES_WEBHOOKS_ALLOW_PRIVATE=1: owners and admins of every space can make this server send requests into its private network, over http too; this machine and its containers have private addresses too; loopback, link-local and cloud metadata addresses stay closed');
  if (demo) console.warn(`demo sign-in by a password is ON for ${demo.email}: only for a stand without real data`);
  if (publicDemo && publicUrl.startsWith('https:') && !process.env.KOLES_CLIENT_IP_HEADER?.trim() && process.env.KOLES_TRUST_PROXY !== '1') console.warn('KOLES_DEMO=1: a platform with https stands in front of this server and nothing says how it names a visitor: all of them share the limits of one address. Set KOLES_CLIENT_IP_HEADER, or KOLES_TRUST_PROXY=1');
  if (publicDemo) console.warn(`KOLES_DEMO=1: a demo open to everyone; all of its data is wiped every ${demoMode!.resetHours} h, next at ${publicDemo.nextResetAt.toISOString()}`);
  if (dev) console.warn('development mode: sign-in codes are printed here and served at /v1/dev/mail — never expose this server');
  if (setupLink) {
    // the only time this token is shown: the database keeps its hash
    if (setupToken) console.log(setupNotice(publicUrl, setupToken, mail));
    else if (!mail) console.warn('no mail server (KOLES_SMTP_HOST): people who are signed in stay so, but nobody can sign in with a code or be invited');
  }
  // A wrong mail setting is worth a loud line, but a mail server that is down for a minute must not keep the app down.
  if (mailer instanceof SmtpMailer) mailer.verify().catch((e: Error) => console.error(`SMTP check failed, sign-in codes will not arrive: ${e.message}`));
  return { kernel: k, stop };
}

/** The entry point of a build: a refusal to start is one line, not a stack. */
export function run(opts?: StartOptions): void {
  startServer(opts).catch((e: unknown) => {
    console.error(e instanceof ConfigError ? `koles: ${e.message}` : e);
    process.exit(1);
  });
}
