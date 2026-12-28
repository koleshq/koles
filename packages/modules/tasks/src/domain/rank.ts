/**
 * Fractional ranks (the `fractional-indexing` scheme, own ~100 lines, no npm): base-62 strings compared by code units
 * (`<`, SQL `collate "C"`). A rank = an integer part of variable length + a fraction:
 *  - the integer part starts with its length: `a`…`z` = 2…27 characters (positive), `A`…`Z` = 27…2 (negative), so
 *    `a0 < a1 < … < az < b00 < … < zz…z` and `Zz > Zy > … > Z0 > Yzz …`;
 *  - the fraction never ends in "0" (there is always room below a rank).
 * Appending at the end / start increments / decrements the integer: the length grows as log₆₂(n) (10 000 appends → 4
 * characters), not linearly. Between two ranks the fraction is split in half, as before, so a drag changes one row.
 * Ranks of the first scheme (plain fractions like `V`) are not valid here — the demo seed is regenerated (no prod data).
 */

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const LAST = DIGITS[DIGITS.length - 1]!;
const ZERO = 'a0';
/** The smallest integer part: no rank goes below it (a fraction is appended instead). */
const SMALLEST = `A${'0'.repeat(26)}`;
const MAX_LEN = 64;

const digit = (c: string) => DIGITS.indexOf(c);

function intLength(head: string): number | null {
  if (head >= 'a' && head <= 'z') return head.charCodeAt(0) - 97 + 2;
  if (head >= 'A' && head <= 'Z') return 90 - head.charCodeAt(0) + 2;
  return null;
}

function intPart(key: string): string {
  const n = intLength(key[0] ?? '');
  if (n === null || n > key.length) throw new Error(`bad rank ${key}`);
  return key.slice(0, n);
}

/** Why `s` is not a rank; null when it is one. */
function rankError(s: string): string | null {
  if (!s || s.length > MAX_LEN || !/^[0-9A-Za-z]+$/.test(s)) return 'not a base-62 string of 1–64 characters';
  const n = intLength(s[0]!);
  if (n === null || n > s.length) return 'the integer part is incomplete';
  if (s === SMALLEST) return 'the smallest integer part is reserved';
  if (s.length > n && s.endsWith('0')) return 'the fraction ends in 0';
  return null;
}

export const isRank = (s: string) => rankError(s) === null;

function check(s: string | null) {
  if (s === null) return;
  const e = rankError(s);
  if (e) throw new Error(`bad rank ${s}: ${e}`);
}

/** A fraction strictly between fractions `a` and `b` (b null = 1). Neither ends in 0. */
function midpoint(a: string, b: string | null): string {
  if (b !== null && a >= b) throw new Error(`rank ${a} is not before ${b}`);
  if (b !== null) {
    let n = 0;
    while ((a[n] ?? '0') === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const lo = a ? digit(a[0]!) : 0;
  const hi = b !== null ? digit(b[0]!) : DIGITS.length;
  if (hi - lo > 1) return DIGITS[Math.round((lo + hi) / 2)]!;
  // adjacent digits
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return DIGITS[lo]! + midpoint(a.slice(1), null);
}

function increment(int: string): string | null {
  const head = int[0]!;
  const ds = int.slice(1).split('');
  let carry = true;
  for (let i = ds.length - 1; carry && i >= 0; i--) {
    const d = digit(ds[i]!) + 1;
    if (d === DIGITS.length) ds[i] = '0';
    else {
      ds[i] = DIGITS[d]!;
      carry = false;
    }
  }
  if (!carry) return head + ds.join('');
  if (head === 'Z') return ZERO;
  if (head === 'z') return null;
  const h = String.fromCharCode(head.charCodeAt(0) + 1);
  if (h > 'a') ds.push('0');
  else ds.pop();
  return h + ds.join('');
}

function decrement(int: string): string | null {
  const head = int[0]!;
  const ds = int.slice(1).split('');
  let borrow = true;
  for (let i = ds.length - 1; borrow && i >= 0; i--) {
    const d = digit(ds[i]!) - 1;
    if (d === -1) ds[i] = LAST;
    else {
      ds[i] = DIGITS[d]!;
      borrow = false;
    }
  }
  if (!borrow) return head + ds.join('');
  if (head === 'a') return `Z${LAST}`;
  if (head === 'A') return null;
  const h = String.fromCharCode(head.charCodeAt(0) - 1);
  if (h < 'Z') ds.push(LAST);
  else ds.pop();
  return h + ds.join('');
}

/** A rank strictly between `a` and `b` (null = open end). */
export function rankBetween(a: string | null, b: string | null): string {
  check(a);
  check(b);
  if (a !== null && b !== null && a >= b) throw new Error(`rank ${a} is not before ${b}`);
  let out: string;
  if (a === null && b === null) out = ZERO;
  else if (a === null) {
    const ib = intPart(b!);
    const fb = b!.slice(ib.length);
    if (ib === SMALLEST) out = ib + midpoint('', fb);
    else if (ib < b!) out = ib;
    else {
      const d = decrement(ib);
      if (d === null) throw new Error('rank too long');
      out = d;
    }
  } else if (b === null) {
    const ia = intPart(a);
    const i = increment(ia);
    out = i ?? ia + midpoint(a.slice(ia.length), null);
  } else {
    const ia = intPart(a);
    const ib = intPart(b);
    if (ia === ib) out = ia + midpoint(a.slice(ia.length), b.slice(ib.length));
    else {
      const i = increment(ia);
      out = i !== null && i < b ? i : ia + midpoint(a.slice(ia.length), null);
    }
  }
  if (out.length > MAX_LEN) throw new Error('rank too long');
  return out;
}

export const rankAfter = (a: string | null) => rankBetween(a, null);
export const rankBefore = (b: string | null) => rankBetween(null, b);

/** Ascending order of ranks (code units — the same as SQL `collate "C"`). */
export const compareRank = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
