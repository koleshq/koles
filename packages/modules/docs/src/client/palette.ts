/** Documents in the command palette, and the address of one a search or an inbox item opens. */
import type { OpenEntityNav, PaletteItem, PaletteSource } from '@koles/client';
import { DOC } from '../shared.ts';
import { docPath } from './model.ts';

export const palette: PaletteSource = (ctx) => {
  const items: PaletteItem[] = [{ id: 'docs.home', title: 'Documents', group: 'navigation', icon: 'fileText', hint: 'Docs', keywords: ['docs', 'notes', 'wiki', 'pages'], run: (c) => c.navigate('/m/docs') }];
  for (const e of ctx.entities(DOC)) items.push({ id: `docs.go.${e.id}`, title: e.title, group: 'navigation', icon: 'fileText', hint: 'Docs', keywords: ['document'], run: (c) => c.navigate(`/m/docs/${docPath(e.id)}`) });
  return items;
};

export const openEntity = (id: string, nav: OpenEntityNav) => nav.navigate(docPath(id));
