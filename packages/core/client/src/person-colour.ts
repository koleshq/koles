/**
 * The colour of a person: one hue per account id everywhere (the shell, a discussion, a task, a board coloured by assignee),
 * so the same person looks the same on every screen. The disc follows the theme through the shell's `--avatar-*` variables.
 */
export function personHue(id: string): number {
  let h = 7;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) % 360;
  return h;
}

/** Background and text of a person's avatar. */
export function personColours(id: string): { background: string; color: string } {
  const h = personHue(id);
  return { background: `hsl(${h} 55% var(--avatar-l, 86%))`, color: `hsl(${h} 45% var(--avatar-fg-l, 26%))` };
}
