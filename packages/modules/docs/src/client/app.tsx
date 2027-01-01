/** The module's screen: `/m/docs` — the list, `/m/docs/d/<id>` — a document. */
import { useModulePath } from '@koles/client';
import { DocScreen } from './doc.tsx';
import { DocsHome } from './home.tsx';
import { openIdOf } from './model.ts';

export function DocsApp() {
  const id = openIdOf(useModulePath().segments);
  return id ? <DocScreen key={id} id={id} /> : <DocsHome />;
}
