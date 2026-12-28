/**
 * What a token lets its holder do (ADR 0023): the rights of the person ∩ the token's scopes ∩ the modules it reaches. A
 * grant only narrows. The bus checks it inside the command's transaction, whatever the caller checked before.
 */
import type { Effect } from './manifest.ts';

export const SCOPES = ['read', 'write', 'delete', 'admin'] as const;
export type Scope = (typeof SCOPES)[number];

export interface Grant {
  tokenId: string;
  scopes: readonly Scope[];
  /** The modules this call may touch; an empty list is no module at all. */
  modules: readonly string[];
}

/** The scope a command needs. One that does not say what it does needs more rights, not fewer. */
export const scopeOf = (effect: Effect | undefined): Scope => (effect === 'write' ? 'write' : effect === 'admin' ? 'admin' : 'delete');
