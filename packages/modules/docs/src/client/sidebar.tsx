/** The module's sidebar: documents of the space, and the person's own private ones. */
import { useMemo } from 'react';
import { Icon, useModulePath, type SidebarSection } from '@koles/client';
import { useDocActions, useMay } from './actions.ts';
import { docPath, openIdOf, useDocs, type Doc } from './model.ts';

export function useDocsSidebar(): SidebarSection[] {
  const docs = useDocs();
  const { segments } = useModulePath();
  const { create } = useDocActions();
  const mayCreate = useMay('docs.doc.create');
  const openId = openIdOf(segments);
  return useMemo(() => {
    const row = (d: Doc) => ({ id: d.id, label: d.title, sub: docPath(d.id), icon: <Icon name={d.private ? 'lock' : 'fileText'} size={14} />, active: d.id === openId, testId: `docs-nav-${d.title}` });
    const mine = docs.filter((d) => d.private);
    const add = (label: string, isPrivate: boolean, testId: string) => (mayCreate ? { action: { label, icon: <Icon name="plus" size={14} />, run: () => create(isPrivate), testId } } : {});
    return [
      { id: 'all', rows: [{ id: 'all', label: 'All documents', sub: '', icon: <Icon name="list" size={14} />, active: !segments.length, testId: 'docs-nav-all' }] },
      { id: 'docs', title: 'Documents', rows: docs.filter((d) => !d.private).map(row), ...add('New document', false, 'docs-new') },
      { id: 'private', title: 'Only me', rows: mine.map(row), ...add('New private document', true, 'docs-new-private') },
    ];
  }, [docs, segments, openId, create, mayCreate]);
}
