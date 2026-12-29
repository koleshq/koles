/**
 * The messenger, M4 (plan § M4, D30, D39, D40; ADR 0018 §4) in a real Chrome with a fake microphone
 * (`--use-fake-device-for-media-stream`, `--use-fake-ui-for-media-stream` in playwright.config.ts), Alex and Maria:
 * a voice message recorded for 3 s → an audio/webm `core.file` of the message → the player (its length, speed) and the
 * fake transcript under it, live for Maria → the author corrects it → found by search (⌘K) and opened at the message;
 * Cancel drops a recording; “Forward…” from the menu to another channel (Alex reads the original, Maria — not in the
 * private channel — reads “a message in a private channel” and no text), its Undo; a message dragged onto a channel's row
 * in the sidebar is forwarded there, “View original” opens the original scrolled to; a quote from another channel opens
 * it; the status — Maria out of office from her profile → “Out until …” in Alex's DM header with her local time, the mark
 * on her DM row and avatar; an archived channel offers no recording and takes no forward.
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { command, meId } from './tasks-helpers.ts';

test.describe.configure({ mode: 'serial' });

/**
 * Alex's microphone: a steady tone from Web Audio, recorded by the real `MediaRecorder` into audio/webm. Chrome's own fake
 * device (the flags in playwright.config.ts) cannot be relied on: on macOS the capture still waits for the host app's system
 * microphone permission, and while it waits, no `AudioContext` of the page starts (the player could not decode either).
 * Everything after `getUserMedia` — recorder, upload, transcript, player — is the product's own path.
 */
function SYNTHETIC_MICROPHONE() {
  const md = navigator.mediaDevices;
  const real = md.getUserMedia.bind(md);
  md.getUserMedia = async (c?: MediaStreamConstraints) => {
    if (!c?.audio || c.video) return real(c);
    const ctx = new AudioContext();
    (window as unknown as { __mic?: AudioContext }).__mic = ctx; // kept alive: a collected context goes silent
    const tone = ctx.createOscillator();
    const gain = ctx.createGain();
    gain.gain.value = 0.3;
    const out = ctx.createMediaStreamDestination();
    tone.connect(gain).connect(out);
    tone.start();
    await ctx.resume();
    return out.stream;
  };
}

let alex: Page, maria: Page;
let mariaId = '';
const RUN = Math.random().toString(36).slice(2, 7);
const PUB = `m4-${RUN}`; // chat, both in it
const TWO = `m4-two-${RUN}`; // chat, both in it (a drop target)
const PRIV = `m4-private-${RUN}`; // Alex only
const OLD = `m4-old-${RUN}`; // archived
let pub = { id: '', discussionId: '' };
let two = { id: '', discussionId: '' };
let priv = { id: '', discussionId: '' };
let old = { id: '', discussionId: '' };

async function open(p: Page, path = '/acme/m/messenger') {
  await p.waitForTimeout(300); // a pending save of the workspace lands first
  await p.evaluate(() => window.__koles?.store.setLocal('workspace', undefined));
  await p.goto(path);
  await expect(p.getByTestId('conn')).toHaveText('online');
}

async function openChannel(p: Page, id: string) {
  await open(p, `/acme/m/messenger/c/${id}`);
  await expect(p.getByTestId('messenger-channel')).toHaveAttribute('data-channel', id);
}

async function createChannel(p: Page, input: Record<string, unknown>) {
  return p.evaluate(async (i) => {
    const id = crypto.randomUUID();
    const discussionId = crypto.randomUUID();
    await window.__koles!.store.runBatch([{ command: 'messenger.channel.create', input: { id, discussionId, ...i } }]);
    return { id, discussionId };
  }, input);
}

async function post(p: Page, discussionId: string, body: string) {
  return p.evaluate(
    async ({ d, b }) => {
      const id = crypto.randomUUID();
      await window.__koles!.store.runBatch([{ command: 'core.message.post', input: { id, discussionId: d, body: b } }]);
      return id;
    },
    { d: discussionId, b: body },
  );
}

/** Seconds of sound the microphone has given: under load it runs slower than the clock on the wall. */
const heard = (p: Page) => p.evaluate(() => (window as unknown as { __mic: AudioContext }).__mic.currentTime);

/** The files of a message in the person's store. */
async function filesOf(p: Page, messageId: string) {
  return p.evaluate(
    (m) =>
      [...window.__koles!.store.visible().values()]
        .filter((e) => e.type === 'core.file' && (e.data as { parentId: string }).parentId === m)
        .map((e) => ({ id: e.id, ...(e.data as { mime: string; name: string; transcript?: string; transcriptBy?: string }) })),
    messageId,
  );
}

/** The newest top-level message of a channel's feed on screen. */
const lastRow = (p: Page) => p.getByTestId('feed').locator('[data-testid=message]').last();
const row = (p: Page, id: string) => p.locator(`[data-msg="${id}"]`);
/** The time on a clock far from the test machine's (Maria's, in (f)). */
const theirs = () => new Intl.DateTimeFormat('en-US', { timeZone: 'Pacific/Kiritimati', hour: 'numeric', minute: '2-digit' }).format(Date.now());

async function menuAction(p: Page, messageId: string, title: string) {
  const r = row(p, messageId);
  await r.hover();
  await r.getByTestId('message-more').click();
  await p.getByTestId('message-slot-action').filter({ hasText: title }).click();
}

test.beforeAll(async ({ browser }) => {
  const a = await newSession(browser, EMAIL.Alex);
  // a context made by hand does not take the config's `use.permissions`
  await a.ctx.grantPermissions(['microphone']);
  await a.ctx.addInitScript(SYNTHETIC_MICROPHONE);
  await a.page.reload();
  alex = a.page;
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  for (const p of [alex, maria]) await p.setViewportSize({ width: 1440, height: 900 });
  mariaId = await meId(maria);
  await open(alex);
  pub = await createChannel(alex, { name: PUB, mode: 'chat', memberIds: [mariaId] });
  two = await createChannel(alex, { name: TWO, mode: 'chat', memberIds: [mariaId] });
  priv = await createChannel(alex, { name: PRIV, mode: 'chat', isPrivate: true });
  old = await createChannel(alex, { name: OLD, mode: 'chat', memberIds: [mariaId] });
  await alex.evaluate((id) => window.__koles!.store.runBatch([{ command: 'messenger.channel.archive', input: { id } }]), old.id);
});

test('(a) a 3 s voice message: audio/webm on the message, the player and the fake transcript live, corrected by its author, found by search', async () => {
  await openChannel(alex, pub.id);
  await openChannel(maria, pub.id);
  const composer = alex.getByTestId('composer');
  await composer.getByTestId('composer-record').click();
  const rec = composer.getByTestId('composer-recording');
  await expect(rec).toHaveAttribute('data-phase', 'recording');
  await expect(composer.getByTestId('composer-input')).toHaveCount(0); // the recorder holds the composer
  // 3 s of sound, not of waiting: a recording holds what the microphone gave
  const from = await heard(alex);
  await expect.poll(async () => (await heard(alex)) - from, { timeout: 15_000, intervals: [100] }).toBeGreaterThan(3.2);
  await expect(composer.getByTestId('composer-record-time')).toHaveText(/^0:(?:0[3-9]|1\d) /);
  await composer.getByTestId('composer-record-stop').click();
  await expect(composer.getByTestId('composer-input')).toBeVisible({ timeout: 10_000 }); // back to text once it is sent

  const voice = lastRow(alex).getByTestId('voice');
  await expect(voice).toBeVisible({ timeout: 10_000 });
  const messageId = (await lastRow(alex).getAttribute('data-msg'))!;
  const [file] = await filesOf(alex, messageId);
  expect(file).toMatchObject({ mime: 'audio/webm', name: 'Voice message.webm' });
  // the recording decodes to ~3 s; the speed switches; it plays
  await expect.poll(async () => Number(await voice.getAttribute('data-duration')), { timeout: 10_000 }).toBeGreaterThan(2);
  expect(Number(await voice.getAttribute('data-duration'))).toBeLessThan(6);
  await voice.getByTestId('voice-speed').click();
  await expect(voice.getByTestId('voice-speed')).toHaveText('1.5×');
  await voice.getByTestId('voice-play').click();
  await expect(voice.getByTestId('voice-play')).toHaveAttribute('data-playing', 'true');
  await voice.getByTestId('voice-play').click();

  // the transcript arrives by itself (the server's job, the fake transcriber), for Alex and live for Maria
  await expect(voice.getByTestId('voice-transcript')).toContainText('Voice note', { timeout: 10_000 });
  await expect(voice.getByTestId('voice-transcript-by')).toHaveAttribute('data-by', 'fake');
  const mariaVoice = row(maria, messageId).getByTestId('voice');
  await expect(mariaVoice.getByTestId('voice-transcript')).toContainText('Voice note', { timeout: 10_000 });
  await expect(mariaVoice.getByTestId('voice-transcript-edit')).toHaveCount(0); // not hers to correct

  // the author says what was said: marked as edited, live for Maria
  const word = `platypus${RUN}`;
  await voice.getByTestId('voice-transcript-edit').click();
  await voice.getByTestId('voice-transcript-input').fill(`The ${word} rollout starts on Monday`);
  await voice.getByTestId('voice-transcript-save').click();
  await expect(voice.getByTestId('voice-transcript')).toHaveText(`The ${word} rollout starts on Monday`);
  await expect(voice.getByTestId('voice-transcript-by')).toHaveAttribute('data-by', 'manual');
  await expect(mariaVoice.getByTestId('voice-transcript')).toHaveText(`The ${word} rollout starts on Monday`, { timeout: 5000 });

  // found by search, and the hit opens the message in its channel
  await openChannel(maria, two.id);
  await maria.keyboard.press('ControlOrMeta+k');
  await maria.getByTestId('palette-input').fill(word);
  const hit = maria.locator('[data-testid=palette-item][data-group=search]').filter({ hasText: 'Voice message.webm' });
  await expect(hit).toBeVisible({ timeout: 5000 });
  await hit.click();
  await expect(maria.getByTestId('messenger-channel')).toHaveAttribute('data-channel', pub.id, { timeout: 10_000 });
  await expect(row(maria, messageId).getByTestId('voice')).toBeVisible();
});

test('(b) Cancel drops a recording; nothing is sent', async () => {
  await openChannel(alex, pub.id);
  const before = await alex.getByTestId('feed').locator('[data-testid=message]').count();
  const composer = alex.getByTestId('composer');
  await composer.getByTestId('composer-record').click();
  await expect(composer.getByTestId('composer-recording')).toHaveAttribute('data-phase', 'recording');
  await alex.waitForTimeout(1200);
  await composer.getByTestId('composer-record-cancel').click();
  await expect(composer.getByTestId('composer-input')).toBeVisible();
  await alex.waitForTimeout(800);
  await expect(alex.getByTestId('feed').locator('[data-testid=message]')).toHaveCount(before);
});

test('(c) Forward… from the menu: the original in Alex’s rights, “a message in a private channel” for Maria; Undo', async () => {
  const secret = `Budget ${RUN} is 40k, keep it quiet`;
  const src = await post(alex, priv.discussionId, secret);
  await openChannel(alex, priv.id);
  await menuAction(alex, src, 'Forward…');
  const dialog = alex.getByTestId('forward-dialog');
  await expect(dialog).toBeVisible();
  // an archived channel is not offered
  await dialog.getByTestId('forward-search').fill('m4-old');
  await expect(dialog.getByTestId('forward-target')).toHaveCount(0);
  await dialog.getByTestId('forward-search').fill(PUB);
  await expect(dialog.locator(`[data-testid=forward-target][data-label="#${PUB}"]`)).toBeVisible();
  await dialog.getByTestId('forward-note').fill(`See this ${RUN}`);
  await dialog.getByTestId('forward-submit').click();
  await expect(alex.getByTestId('undo-toast')).toContainText(`Forwarded to #${PUB}`);

  await openChannel(alex, pub.id);
  const mine = alex.locator('[data-testid=forward]').last();
  await expect(mine).toBeVisible({ timeout: 5000 });
  await expect(mine).toContainText(secret);
  await expect(mine.getByTestId('forward-where')).toHaveText(`#${PRIV}`);
  await expect(lastRow(alex)).toContainText(`See this ${RUN}`);

  await openChannel(maria, pub.id);
  const hers = lastRow(maria);
  await expect(hers).toContainText(`See this ${RUN}`, { timeout: 5000 });
  await expect(hers.getByTestId('forward-private')).toContainText('a message in a private channel');
  await expect(hers).not.toContainText(secret);

  // Undo: gone for both
  await openChannel(alex, priv.id);
  await menuAction(alex, src, 'Forward…');
  await alex.getByTestId('forward-search').fill(PUB);
  await alex.getByTestId('forward-submit').click();
  await alex.getByTestId('undo-toast-undo').click();
  await expect(alex.getByTestId('undo-toast')).toContainText('Undone', { timeout: 5000 });
  await openChannel(maria, pub.id);
  await expect(maria.getByTestId('forward-private')).toHaveCount(1, { timeout: 5000 }); // the first forward only
});

test('(d) a message dragged onto a channel’s row in the sidebar is forwarded there; “View original” opens it, scrolled to', async () => {
  const said = `Launch ${RUN} moved to Thursday`;
  const src = await post(alex, pub.discussionId, said);
  await openChannel(alex, pub.id);
  const r = row(alex, src);
  await r.hover();
  await r.getByTestId('message-drag').dragTo(alex.getByTestId(`messenger-nav-channel-${TWO}`));
  await expect(alex.getByTestId('undo-toast')).toContainText(`Forwarded to #${TWO}`, { timeout: 5000 });
  // an archived channel's row takes nothing
  expect(await alex.getByTestId(`messenger-nav-channel-${OLD}`).count()).toBe(0);

  await openChannel(maria, two.id);
  const f = maria.locator('[data-testid=forward]').last();
  await expect(f).toContainText(said, { timeout: 5000 });
  await expect(f.getByTestId('forward-author')).toHaveText(/Alex/);
  await f.getByTestId('forward-open').click();
  await expect(maria.getByTestId('messenger-channel')).toHaveAttribute('data-channel', pub.id, { timeout: 10_000 });
  await expect(maria).toHaveURL(new RegExp(`m=${src}`));
  await expect(row(maria, src)).toBeInViewport();
});

test('(e) a quote from another channel opens its original; a quote of a private channel is plain for who cannot see it', async () => {
  const origin = await post(alex, pub.discussionId, `Original ${RUN} lives in the first channel`);
  const quoting = await alex.evaluate(
    async ({ d, q, run }) => {
      const id = crypto.randomUUID();
      await window.__koles!.store.runBatch([
        { command: 'core.message.post', input: { id, discussionId: d, body: `> **Alex**\n> Original ${run} lives in the first channel\n\nQuoted ${run}` } },
        { command: 'core.relation.link', input: { type: 'core.related', fromId: id, toId: q, meta: { kind: 'quote' } } },
      ]);
      return id;
    },
    { d: two.discussionId, q: origin, run: RUN },
  );
  await openChannel(maria, two.id);
  await row(maria, quoting).locator('button[data-testid=message-quote]').click();
  await expect(maria.getByTestId('messenger-channel')).toHaveAttribute('data-channel', pub.id, { timeout: 10_000 });
  await expect(maria).toHaveURL(new RegExp(`m=${origin}`));
  await expect(row(maria, origin)).toBeInViewport();

  // Alex quotes his private channel in a shared one: Maria gets the quoted words as plain text, no way to the original
  const hidden = await post(alex, priv.discussionId, `Private ${RUN} words`);
  const q2 = await alex.evaluate(
    async ({ d, q, run }) => {
      const id = crypto.randomUUID();
      await window.__koles!.store.runBatch([
        { command: 'core.message.post', input: { id, discussionId: d, body: `> **Alex**\n> Private ${run} words\n\nFrom the other room` } },
        { command: 'core.relation.link', input: { type: 'core.related', fromId: id, toId: q, meta: { kind: 'quote' } } },
      ]);
      return id;
    },
    { d: two.discussionId, q: hidden, run: RUN },
  );
  await openChannel(maria, two.id);
  await expect(row(maria, q2).getByTestId('message-quote')).toBeVisible({ timeout: 5000 });
  await expect(row(maria, q2).locator('button[data-testid=message-quote]')).toHaveCount(0);
  await openChannel(alex, two.id);
  await expect(row(alex, q2).locator('button[data-testid=message-quote]')).toHaveCount(1);
});

test('(f) status: Maria out of office from her profile → “Out until …” in Alex’s DM with her local time, the marks; cleared', async () => {
  const { id: dm, discussionId: dmDiscussion } = await command<{ id: string; discussionId: string }>(alex, 'messenger.dm.open', { memberIds: [mariaId] });
  await post(alex, dmDiscussion, `Ping ${RUN}`); // Maria's next message starts a group of its own (her avatar and name)
  await post(maria, dmDiscussion, `Hi from Maria ${RUN}`);

  // from the profile menu → Your profile
  await open(maria);
  await maria.getByTestId('profile-button').click();
  await maria.getByTestId('menu-profile').click();
  await maria.getByTestId('person-status-edit').click();
  const form = maria.getByTestId('person-status-form');
  await form.getByTestId('person-status-preset').filter({ hasText: 'Out of office' }).click();
  await expect(form.getByTestId('person-status-away')).toBeChecked();
  await form.getByTestId('person-status-clear-after').selectOption('date');
  const until = new Date(Date.now() + 4 * 86_400_000);
  const ymd = `${until.getFullYear()}-${String(until.getMonth() + 1).padStart(2, '0')}-${String(until.getDate()).padStart(2, '0')}`;
  await form.getByTestId('person-status-until').fill(ymd);
  await form.getByTestId('person-status-save').click();
  const label = until.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  await expect(maria.getByTestId('person-status')).toContainText(`Out until ${label}`, { timeout: 5000 });

  // Maria's clock is far from Alex's: his DM shows her local time (her zone as the server knows it; put back at the end —
  // her next start of the shell would report her browser's anyway)
  const mariaZone = await maria.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const setZone = async (tz: string) => expect((await maria.request.put('/v1/me/time-zone', { data: { timeZone: tz } })).ok()).toBe(true);
  await setZone('Pacific/Kiritimati');

  await openChannel(alex, dm);
  await expect(alex.getByTestId('messenger-dm-status')).toContainText(`Out until ${label}`, { timeout: 5000 });
  await expect(alex.getByTestId('messenger-dm-localtime')).toContainText('local time');
  await expect.poll(async () => (await alex.getByTestId('messenger-dm-localtime').textContent())?.includes(theirs())).toBe(true);
  await expect(alex.getByTestId(`messenger-nav-dm-${dm}`).getByTestId('sidebar-status')).toHaveAttribute('data-away', 'true');
  await expect(lastRow(alex).getByTestId('status-mark')).toHaveAttribute('data-away', 'true');
  await expect(lastRow(alex).getByTestId('message-status')).toContainText('Out until');

  // her profile, as Alex sees it
  await open(alex, `/acme/people/${mariaId}`);
  await expect(alex.getByTestId('person-status')).toContainText(`Out until ${label}`);

  // cleared: gone live
  await maria.getByTestId('person-status-clear').click();
  await openChannel(alex, dm);
  await expect(alex.getByTestId('messenger-dm-status')).toHaveCount(0, { timeout: 5000 });
  await setZone(mariaZone || 'UTC');
});

test('(g) an archived channel: no recording, no composer', async () => {
  await openChannel(alex, old.id);
  await expect(alex.getByTestId('messenger-archived')).toBeVisible();
  await expect(alex.getByTestId('composer-record')).toHaveCount(0);
});
