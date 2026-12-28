/** The widgets and the shape of the tools (ADR 0024): what a client and a catalogue of MCP servers check before anything runs. */
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { toolList } from '../src/mcp/server.ts';
import { readUi, UI_MIME, uiResources, widgetMeta, WIDGETS } from '../src/mcp/ui.ts';

const PUBLIC = 'https://koles.example.com';

const names = (s: Parameters<typeof toolList>[0]) => toolList(s).map((t) => t.name).slice(7);

describe('the four pages', () => {
  it('are listed with their addresses, type and policy, and tied to their tools', () => {
    const list = uiResources(PUBLIC);
    expect(list.map((r) => r.name)).toEqual(['koles-task', 'koles-board', 'koles-digest', 'koles-thread']);
    const tools = toolList(['read', 'write', 'delete', 'admin'], undefined, true);
    for (const r of list) {
      expect(r.uri).toMatch(/^ui:\/\/koles\/[a-z]+-[0-9a-f]{8}\.html$/);
      expect(r).toMatchObject({ mimeType: 'text/html;profile=mcp-app', _meta: { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] } }, 'openai/widgetCSP': { connect_domains: [], resource_domains: [] } } });
      const tool = tools.find((t) => t.name === r.name.replace('-', '_'))!;
      expect(tool._meta).toMatchObject({ ui: { resourceUri: r.uri, visibility: ['model', 'app'] }, 'openai/outputTemplate': r.uri, 'openai/widgetAccessible': true });
    }
    for (const w of WIDGETS) for (const s of [widgetMeta(w)['openai/toolInvocation/invoking'], widgetMeta(w)['openai/toolInvocation/invoked']]) expect(s.length).toBeLessThanOrEqual(64);
  });

  it.each(WIDGETS)('%s: one HTML page, its own policy by hashes, no address of any server, no HTML from data', (name) => {
    const { uri } = uiResources(PUBLIC).find((r) => r.name === `koles-${name}`)!;
    const page = readUi(uri, PUBLIC)!;
    const html = page.text;
    expect(page).toMatchObject({ uri, mimeType: UI_MIME });
    expect(html).toMatch(/^<!doctype html>\n<html lang="en">/);
    for (const t of ['html', 'head', 'body', 'style', 'script', 'main', 'title', 'svg']) expect([html.match(new RegExp(`<${t}[\\s>]`, 'g'))?.length, html.match(new RegExp(`</${t}>`, 'g'))?.length], t).toEqual([1, 1]);
    const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)![1]!;
    const sha = (tag: string) => `'sha256-${createHash('sha256').update(new RegExp(`<${tag}>([\\s\\S]*)</${tag}>`).exec(html)![1]!).digest('base64')}'`;
    expect(csp).toBe(`default-src 'none'; script-src ${sha('script')}; style-src ${sha('style')}; base-uri 'none'; form-action 'none'`);
    expect(html).not.toMatch(/https?:\/\/|\/\/[a-z0-9-]+\.[a-z]|url\(|@import|<link|<img|<iframe|\ssrc=|\shref=|\son[a-z]+=/i);
    expect(html).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|\bfetch\(|XMLHttpRequest|WebSocket|localStorage/);
    expect(html).toContain("data-theme='dark'");
    expect(html).toContain("data-theme='light'");
    expect(html).toContain('prefers-reduced-motion: reduce');
    expect(html.length).toBeLessThan(40_000);
    expect(() => new vm.Script(/<script>([\s\S]*)<\/script>/.exec(html)![1]!)).not.toThrow();
  });

  it('an address of an earlier version gives the page of today; anything else — nothing', () => {
    expect(readUi('ui://koles/task-00000000.html', PUBLIC)!.text).toBe(readUi(uiResources(PUBLIC)[0]!.uri, PUBLIC)!.text);
    expect(readUi('ui://koles/task.html', PUBLIC)).not.toBeNull();
    for (const u of ['ui://koles/other.html', 'ui://koles/constructor.html', 'ui://koles/../task.html', 'ui://other/task.html', 'https://koles/task.html', '']) expect(readUi(u, PUBLIC), u).toBeNull();
  });
});

describe('what the catalogues ask of a tool', () => {
  const tools = toolList(['read', 'write', 'delete', 'admin'], undefined, true);
  it('a title, all three hints, a short name; reading and changing never in one tool', () => {
    for (const t of tools) {
      expect(t.title.length, t.name).toBeGreaterThan(3);
      expect(t.name.length).toBeLessThanOrEqual(64);
      expect(Object.values(t.annotations).every((x) => typeof x === 'boolean')).toBe(true);
      expect(t.annotations.readOnlyHint).toBe(!t.annotations.destructiveHint);
      expect(t.inputSchema.type).toBe('object');
    }
    expect(tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name)).toEqual(['koles_context', 'koles_discover', 'koles_query', 'koles_digest', 'koles_task', 'koles_board', 'koles_thread']);
    expect(tools.filter((t) => t.annotations.openWorldHint).map((t) => t.name)).toEqual(['koles_admin']);
    expect(tools.find((t) => t.name === 'koles_delete')!._meta).toEqual({ securitySchemes: [{ type: 'oauth2', scopes: ['read', 'delete'] }] });
  });
  it('each scope brings its own tools', () => {
    expect(names(['read'])).toEqual([]);
    expect(names(['read', 'write'])).toEqual(['koles_execute', 'koles_batch']);
    expect(names(['read', 'delete'])).toEqual(['koles_execute', 'koles_batch', 'koles_delete']);
  });
});
