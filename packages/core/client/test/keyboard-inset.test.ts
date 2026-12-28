/**
 * The on-screen keyboard's inset (MB2): how much of the window's bottom it covers — the layout viewport less the
 * visual one (a phone's keyboard shrinks only the visual viewport, `100dvh` does not see it). The phone's shell ends above
 * it, a bottom sheet rides above it; a pinch-zoom or a browser bar's jitter is not a keyboard.
 */
import { describe, expect, it } from 'vitest';
import { keyboardInset } from '../src/mobile.ts';

describe('keyboardInset', () => {
  it('the keyboard: the covered height', () => {
    expect(keyboardInset({ innerHeight: 844, visualViewport: { height: 508, offsetTop: 0 } })).toBe(336);
    // iOS scrolls the visual viewport up to the field: what is above it is not covered
    expect(keyboardInset({ innerHeight: 844, visualViewport: { height: 508, offsetTop: 120 } })).toBe(216);
  });
  it('no keyboard, no visual viewport, a browser bar’s few pixels — 0', () => {
    expect(keyboardInset({ innerHeight: 844, visualViewport: { height: 844, offsetTop: 0 } })).toBe(0);
    expect(keyboardInset({ innerHeight: 844, visualViewport: null })).toBe(0);
    expect(keyboardInset({ innerHeight: 844 })).toBe(0);
    expect(keyboardInset({ innerHeight: 844, visualViewport: { height: 790, offsetTop: 0 } })).toBe(0);
  });
});
