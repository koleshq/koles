/** A counter's text on a navigation icon: one digit, then "9+". The exact number belongs in its label. */
export const navCount = (n: number): string => (n > 9 ? '9+' : String(n));
