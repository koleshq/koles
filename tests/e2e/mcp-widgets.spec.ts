/**
 * The four widgets (ADR 0024) in a frame as a host shows them: sandboxed, without an origin, talking by postMessage only. The
 * host here is a dozen lines that pass calls on to the real `/mcp`; what is clicked changes the real space.
 */
import { expect, test, type APIRequestContext, type FrameLocator, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';

const ACME = { 'x-koles-space': 'acme' };
let rpcId = 0;
async function mcp(request: APIRequestContext, token: string, method: string, params: unknown): Promise<any> {
  const r = await request.post('/mcp', { headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' }, data: { jsonrpc: '2.0', id: ++rpcId, method, params } });
  const text = await r.text();
  return JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text).result;
}

/** A page with the widget of a tool's answer in it. */
async function show(page: Page, request: APIRequestContext, token: string, tool: string, args: unknown, o: { theme?: 'light' | 'dark'; width?: number; acts?: boolean } = {}): Promise<{ frame: FrameLocator; opened: string[]; told: string[]; outside: string[] }> {
  const { tools } = await mcp(request, token, 'tools/list', {});
  const uri = tools.find((t: { name: string }) => t.name === tool)._meta.ui.resourceUri;
  const html = (await mcp(request, token, 'resources/read', { uri })).contents[0].text as string;
  const result = await mcp(request, token, 'tools/call', { name: tool, arguments: args });
  const [opened, told, outside]: string[][] = [[], [], []];
  const host = await page.context().newPage();
  await host.setViewportSize({ width: o.width ?? 720, height: 900 });
  // an address, as a real host has: a sandboxed frame inside about:blank, which has none, can take Chrome itself down
  await host.route('https://host.test/', (r) => r.fulfill({ contentType: 'text/html', body: `<!doctype html><body style="margin:0;padding:16px;background:${o.theme === 'dark' ? '#111113' : '#fafafa'}"><iframe id="w" sandbox="allow-scripts" style="width:100%;height:200px;border:0;color-scheme:normal"></iframe></body>` }));
  await host.goto('https://host.test/');
  host.on('request', (r) => { if (/^https?:/.test(r.url())) outside!.push(r.url()); });
  host.on('console', (m) => { if (m.type() === 'error') outside!.push(m.text()); });
  await host.exposeFunction('hostCall', (name: string, a: unknown) => mcp(request, token, 'tools/call', { name, arguments: a }));
  await host.exposeFunction('hostNote', (kind: string, v: string) => void (kind === 'open' ? opened! : told!).push(v));
  await host.evaluate(
    (given) => {
      const w = document.querySelector('iframe')!;
      const say = (m: object) => w.contentWindow!.postMessage({ jsonrpc: '2.0', ...m }, '*');
      const g = window as unknown as { hostCall(n: string, a: unknown): Promise<unknown>; hostNote(k: string, v: string): void };
      window.addEventListener('message', (e) => {
        if (e.source !== w.contentWindow) return;
        const m = e.data as { id?: number; method?: string; params?: any };
        if (m.method === 'ui/initialize') say({ id: m.id, result: { protocolVersion: '2026-01-26', hostInfo: { name: 'test', version: '1' }, hostCapabilities: { ...(given.acts && { serverTools: {} }), openLinks: {}, updateModelContext: {} }, hostContext: { theme: given.theme, locale: 'en-GB' } } });
        else if (m.method === 'ui/notifications/initialized') {
          say({ method: 'ui/notifications/tool-input', params: { arguments: given.args } });
          say({ method: 'ui/notifications/tool-result', params: given.result });
        } else if (m.method === 'ui/notifications/size-changed') w.style.height = `${m.params.height}px`;
        else if (m.method === 'tools/call') void g.hostCall(m.params.name, m.params.arguments).then((r) => say({ id: m.id, result: r }));
        else if (m.method === 'ui/open-link') {
          g.hostNote('open', m.params.url);
          say({ id: m.id, result: {} });
        }
        else if (m.method === 'ui/update-model-context') {
          g.hostNote('tell', m.params.content[0].text);
          say({ id: m.id, result: {} });
        }
      });
      w.srcdoc = given.html;
    },
    { html, result, args: args as object, theme: o.theme ?? 'light', acts: o.acts ?? true },
  );
  const frame = host.frameLocator('#w');
  await expect(frame.locator('h1')).toBeVisible();
  if (process.env.KOLES_E2E_SHOTS) {
    await host.waitForTimeout(150);
    await host.screenshot({ path: `${process.env.KOLES_E2E_SHOTS}/widget-${tool}-${o.theme ?? 'light'}-${o.width ?? 720}.png`, fullPage: true });
  }
  return { frame, opened: opened!, told: told!, outside: outside! };
}

const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

test('a card, a board, the digest and a thread: read, change, in both themes and narrow', async ({ browser, playwright, baseURL }) => {
  const { ctx, page } = await newSession(browser, EMAIL.Maria);
  const web = page.request;
  const app = await playwright.request.newContext({ baseURL });
  const { token } = await (await web.post('/v1/tokens', { headers: ACME, data: { name: 'widgets' } })).json();
  const run = async (command: string, input: unknown) => (await (await web.post(`/v1/commands/${command}`, { headers: ACME, data: { input } })).json()).result;
  const me = (await (await web.get('/v1/me')).json()).account.id as string;

  const project = (await run('tasks.project.create', { name: 'Widgets', key: 'WGT' })).id;
  const add = async (title: string, more: object = {}) => (await run('tasks.task.create', { projectId: project, title, ...more })).id as string;
  const task = await add('Agree the launch date with <img src=x onerror=alert(1)> partners', { priority: 'urgent', assigneeId: me, dueOn: day(-2), description: 'Three partners still have to confirm.\n\n1. Send the draft\n2. Collect the answers by Friday' });
  await add('Write the announcement', { priority: 'high', assigneeId: me, dueOn: day(0) });
  await add('Record a short demo', { priority: 'medium', dueOn: day(5) });
  await add('Check the pricing page');
  await run('tasks.task.update', { id: await add('Prepare the press kit', { assigneeId: me, dueOn: day(3) }), category: 'doing' });

  // a card
  for (const theme of ['light', 'dark'] as const) {
    const { frame, opened, told, outside } = await show(page, app, token, 'koles_task', { task }, { theme });
    await expect(frame.locator('h1')).toContainText('<img src=x onerror=alert(1)>'); // as people wrote it: text
    await expect(frame.locator('img')).toHaveCount(0);
    if (theme === 'light') {
      await frame.getByLabel('Priority').selectOption('low');
      await expect.poll(() => told.length).toBe(1);
      expect(told[0]).toContain('priority is low');
      await frame.getByRole('button', { name: 'Mark done' }).click();
      await expect(frame.getByLabel('Status')).toHaveValue('done');
      expect((await mcp(app, token, 'tools/call', { name: 'koles_task', arguments: { task } })).content[0].text).toContain('· Done · low ·');
      await run('tasks.task.update', { id: task, category: 'todo', priority: 'urgent' });
      await frame.getByRole('button', { name: 'Open in Koles' }).click();
      await expect.poll(() => opened[0]).toMatch(/\/acme\/m\/tasks\/t\/WGT-1$/);
    }
    expect(outside).toEqual([]);
  }

  // a board
  for (const [theme, width] of [['light', 720], ['dark', 720], ['light', 360]] as const) {
    const { frame, outside } = await show(page, app, token, 'koles_board', { project: 'WGT' }, { theme, width });
    await expect(frame.locator('.card')).toHaveCount(5);
    if (theme === 'light' && width === 720) {
      await frame.getByLabel('Any priority').selectOption('high');
      await expect(frame.locator('.card')).toHaveCount(1);
      await frame.getByLabel('Any priority').selectOption('');
      const card = frame.locator('.card').filter({ hasText: 'Check the pricing page' });
      await card.getByRole('combobox').selectOption('doing');
      await expect(frame.locator('.col').nth(1).locator('.card')).toHaveCount(2);
      await expect.poll(async () => (await mcp(app, token, 'tools/call', { name: 'koles_board', arguments: { project: 'WGT', status: 'doing' } })).content[0].text).toContain('Check the pricing page');
    }
    expect(outside).toEqual([]);
  }

  // a thread: one click to a task
  const channel = (await run('messenger.channel.create', { name: `widgets-${Date.now()}` })).id;
  const discussionId = (await (await web.get(`/v1/entities/page?type=messenger.channel`, { headers: ACME })).json()).entities.find((e: { id: string }) => e.id === channel).data.discussionId;
  const root = (await run('core.message.post', { discussionId, body: 'We need a page for partners before the launch.' })).id;
  await run('core.message.post', { discussionId, parentId: root, body: 'Draft the partner page by Thursday\nwith the logos they sent' });
  for (const theme of ['light', 'dark'] as const) {
    const { frame, outside } = await show(page, app, token, 'koles_thread', { message: root }, { theme });
    if (theme === 'light') {
      await frame.getByRole('button', { name: 'Turn into a task' }).nth(1).click();
      await expect(frame.getByRole('textbox')).toHaveValue('Draft the partner page by Thursday');
      await frame.getByRole('combobox', { name: 'Project' }).selectOption({ label: 'Widgets' });
      await frame.getByRole('button', { name: 'Create task' }).click();
      await expect(frame.locator('.linked').filter({ hasText: 'WGT-6' })).toBeVisible();
    }
    expect(outside).toEqual([]);
  }

  // the digest
  for (const [theme, width] of [['light', 720], ['dark', 720], ['light', 360]] as const) {
    const { frame, outside } = await show(page, app, token, 'koles_digest', {}, { theme, width });
    const late = frame.getByRole('checkbox', { name: /Agree the launch date/ });
    if (theme === 'light' && width === 720) {
      await late.check();
      await expect.poll(async () => (await mcp(app, token, 'tools/call', { name: 'koles_task', arguments: { task } })).content[0].text).toContain('· Done ·');
      await late.uncheck();
      await expect.poll(async () => (await mcp(app, token, 'tools/call', { name: 'koles_task', arguments: { task } })).content[0].text).toContain('· To do ·');
    }
    expect(outside).toEqual([]);
  }

  // a host that runs no tools: nothing is offered that would not work
  const { frame } = await show(page, app, token, 'koles_task', { task }, { acts: false });
  await expect(frame.getByRole('button')).toHaveCount(1);
  await expect(frame.getByRole('combobox')).toHaveCount(0);
  await ctx.close();
  await app.dispose();
});
