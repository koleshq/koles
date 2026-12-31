/** What the demo says about its clock (ADR 0028). */
import { describe, expect, it } from 'vitest';
import { nextText, resetText, untilText } from '../src/demo-text.ts';

const at = '2026-12-31T18:00:00.000Z';
const before = (min: number) => Date.parse(at) - min * 60_000;

describe('the clock of the demo', () => {
  it('how often', () => {
    expect([1, 6, 24].map((resetHours) => resetText({ resetHours, nextResetAt: at }))).toEqual(['data resets every hour', 'data resets every 6 hours', 'data resets every day']);
  });

  it('how long is left: minutes near the end, hours far from it, never a negative number', () => {
    expect([-5, 0.5, 12, 60, 125, 359, 700].map((m) => untilText(at, before(m)))).toEqual(['in a minute', 'in a minute', 'in 12 min', 'in 1 h', 'in 2 h 5 min', 'in 5 h 59 min', 'in 12 h']);
  });

  it('at which hour, on the reader’s own clock', () => {
    expect(nextText({ resetHours: 6, nextResetAt: at }, before(125), 'UTC')).toBe('next at 18:00, in 2 h 5 min');
    expect(nextText({ resetHours: 6, nextResetAt: at }, before(125), 'Asia/Kolkata')).toBe('next at 23:30, in 2 h 5 min');
  });
});
