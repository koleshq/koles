/**
 * The site is written by hand, page by page: every link, anchor and image of it leads somewhere, every page is reachable from
 * the front page and in the sitemap, and a comparison says who wrote it and where its facts come from. No network.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const site = path.resolve(import.meta.dirname, '../../site');
const pages = (fs.readdirSync(site, { recursive: true }) as string[]).filter((f) => f.endsWith('.html')).toSorted();
const html = (page: string) => fs.readFileSync(path.join(site, page), 'utf8');
/** What a page points to: links, scripts, styles, images in every size, posters, and its own pictures for previews. */
const hrefs = (page: string) => [
  ...[...html(page).matchAll(/\s(?:href|src|poster)="([^"]+)"/g)].map((m) => m[1]!),
  ...[...html(page).matchAll(/\ssrcset="([^"]+)"/g)].flatMap((m) => m[1]!.split(',').map((x) => x.trim().split(/\s+/)[0]!)),
  ...[...html(page).matchAll(/<meta property="og:(?:image|url)" content="([^"]+)"/g)].map((m) => m[1]!),
];

/** The file behind an address of the site, as Cloudflare Pages finds it; null — there is none. */
function fileOf(from: string, raw: string): string | null {
  const url = new URL(raw, `https://koles.app/${from.replace(/index\.html$/, '')}`);
  const at = decodeURIComponent(url.pathname).slice(1);
  const found = [at, `${at}.html`, path.join(at, 'index.html')].find((f) => f && fs.existsSync(path.join(site, f)) && fs.statSync(path.join(site, f)).isFile());
  return found ?? null;
}
const inside = (raw: string) => !/^(?:mailto:|data:)/.test(raw) && new URL(raw, 'https://koles.app/').host === 'koles.app';

describe('the site', () => {
  it.each(pages)('%s: links, anchors and images lead somewhere', (page) => {
    const broken = hrefs(page)
      .filter(inside)
      .filter((raw) => {
        const [to, anchor] = raw.split('#') as [string, string?];
        const file = to ? fileOf(page, to) : page;
        return !file || (!!anchor && !html(file).includes(`id="${anchor}"`));
      });
    expect(broken).toEqual([]);
  });

  it('links to files of this repository name files that are there', () => {
    const links = pages.flatMap((page) => [...html(page).matchAll(/href="https:\/\/github\.com\/koleshq\/koles\/(tree|blob)\/main\/([^"#?]+)/g)].map((m) => ({ page, kind: m[1]!, file: decodeURIComponent(m[2]!) })));
    expect(links.length).toBeGreaterThan(20);
    const missing = links.filter((l) => !fs.statSync(path.join(site, '..', l.file), { throwIfNoEntry: false })?.[l.kind === 'tree' ? 'isDirectory' : 'isFile']());
    expect(missing).toEqual([]);
  });

  it.each(pages)('%s: has the policy of the site, and loads nothing from another host', (page) => {
    const policy = (p: string) => /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html(p))?.[1];
    expect(policy(page)).toContain("default-src 'none'");
    expect(policy(page)).toBe(policy('index.html'));
    const loaded = [
      ...[...html(page).matchAll(/\s(?:src|poster)="([^"]+)"/g)].map((m) => m[1]!),
      ...[...html(page).matchAll(/\ssrcset="([^"]+)"/g)].flatMap((m) => m[1]!.split(',').map((x) => x.trim().split(/\s+/)[0]!)),
      ...[...html(page).matchAll(/<link\b[^>]*>/g)].filter((m) => !/rel="(?:canonical|alternate)"/.test(m[0])).map((m) => /href="([^"]+)"/.exec(m[0])![1]!),
    ];
    expect(loaded.length).toBeGreaterThan(0);
    expect(loaded.filter((raw) => !raw.startsWith('data:') && !inside(raw))).toEqual([]);
  });

  // a search engine and a screen reader get the text of a link without the sentence around it
  it.each(pages)('%s: no link has a web address as its text', (page) => {
    expect([...html(page).matchAll(/<a\b[^>]*>\s*(https?:\/\/[^<]*)<\/a>/g)].map((m) => m[1]!)).toEqual([]);
    // a short one, such as example.com/pricing, is the address that opens
    const short = [...html(page).matchAll(/<a\b[^>]*\shref="https:\/\/(?:www\.)?([^"]+)"[^>]*>([\w-]+(?:\.[\w-]+)+\/[^<\s]+)<\/a>/g)];
    expect(short.filter(([, to, text]) => to!.replace(/\/$/, '') !== text).map((m) => m[0])).toEqual([]);
  });

  it('files that styles and scripts name are there', () => {
    const files = (fs.readdirSync(path.join(site, 'assets'), { recursive: true }) as string[]).filter((f) => /\.(?:css|js)$/.test(f));
    const named = files.flatMap((f) => [...fs.readFileSync(path.join(site, 'assets', f), 'utf8').matchAll(/url\(["']?(\/[^"')]+)|['"](\/assets\/[^'"$]+)['"]/g)].map((m) => m[1] ?? m[2]!));
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((raw) => !fileOf('index.html', raw))).toEqual([]);
  });

  it('every page is reachable from the front page and in the sitemap', () => {
    const seen = new Set(['index.html']);
    for (const page of seen) for (const raw of hrefs(page).filter(inside)) {
      const file = fileOf(page, raw.split('#')[0] || `/${page}`);
      if (file?.endsWith('.html')) seen.add(file);
    }
    const wanted = pages.filter((p) => p !== '404.html');
    expect([...seen].filter((p) => p !== '404.html').toSorted()).toEqual(wanted);
    const map = fs.readFileSync(path.join(site, 'sitemap.xml'), 'utf8');
    expect([...map.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => fileOf('index.html', m[1]!) ?? m[1]!).toSorted()).toEqual(wanted);
  });

  // web push is there since v0.4.0; what is missing is native apps
  it.each(pages)('%s: does not deny notifications, nor ask for a mail server in the quick start', (page) => {
    const text = html(page).replace(/<[^>]+>/g, '');
    const denied = (text.match(/[^.\n]*\b(?:notifications?|push)\b[^.\n]*/gi) ?? []).filter((s) => /\bKoles\b[^,;]*\b(?:does not have|has no|have no|without|lacks|not yet)\b(?! native)|\bnot have them\b/i.test(s));
    expect(denied).toEqual([]);
    const starts = [...html(page).matchAll(/<code>([\s\S]*?)<\/code>/g)].map((m) => m[1]!).filter((code) => code.includes('cp .env.example .env'));
    if (/^(?:index\.html|docs\/install\/|vs\/.+\/|migrate\/.+\/)/.test(page)) expect(starts.length).toBeGreaterThan(0);
    for (const code of starts) expect(code).not.toContain('SMTP');
  });

  it.each(pages.filter((p) => /^vs\/.+\//.test(p)))('%s: says whose text it is, and names its sources', (page) => {
    const text = html(page);
    expect(text).toMatch(/We are not affiliated with [^<]+ is a trademark of /);
    const sources = /<h2 id="sources">[\s\S]*?<\/section>/.exec(text)?.[0] ?? '';
    expect((sources.match(/<a href="https:\/\//g) ?? []).length).toBeGreaterThanOrEqual(3);
  });
});
