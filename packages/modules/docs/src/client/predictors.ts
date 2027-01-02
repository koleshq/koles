/** What a command shows before the server answers (ADR 0004). */
import type { ClientEntity, Patch, Predictor } from '@koles/client';
import { DOC, type DocData } from '../shared.ts';

const upsert = (entity: ClientEntity): Patch[] => [{ op: 'upsert', entity }];

export const predictors: Record<string, Predictor> = {
  'docs.doc.create': (i: { id?: string; title: string; private?: boolean }, ctx) => {
    if (!i.id) return [];
    const data: DocData = { private: !!i.private, createdBy: ctx.actorId, createdAt: ctx.now, editedBy: ctx.actorId, editedAt: ctx.now };
    return upsert({ id: i.id, type: DOC, module: 'docs', title: i.title, state: 'open', version: 0, data: { ...data } });
  },
  'docs.doc.update': (i: { id: string; title?: string; private?: boolean }, ctx) => {
    const e = ctx.get(i.id);
    return e ? upsert({ ...e, title: i.title ?? e.title, data: { ...e.data, ...(i.private !== undefined && { private: i.private }) } }) : [];
  },
  'docs.doc.delete': (i: { id: string }) => [{ op: 'delete', id: i.id }],
};
