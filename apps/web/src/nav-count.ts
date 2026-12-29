/** A counter's text on a navigation icon: one digit, then "9+". The exact number belongs in its label. */
export const navCount = (n: number): string => (n > 9 ? '9+' : String(n));

/** What a screen reader says of an item with a counter: its name first, then the exact count — “Messages, 119 unread”. */
export const countedName = (name: string, n: number, count: string): string => (n > 0 ? `${name}, ${count}` : name);
