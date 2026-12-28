/**
 * The module that shows an entity: its own, or — for a core entity a module set up (a channel's discussion and its messages,
 * `data.parentModule`, ADR 0018 §2) — that module (M1: an inbox item of a mention opens the channel).
 */
export function ownerModuleOf(e: { module: string; data: Record<string, unknown> } | undefined): string | undefined {
  if (!e) return undefined;
  if (e.module !== 'core') return e.module;
  const p = e.data.parentModule;
  return typeof p === 'string' && p !== 'core' ? p : undefined;
}
