/** Where a message's popover stands (`placePopover`): beside its button, inside the feed, never past the window. */
import { describe, expect, it } from 'vitest';
import { placePopover, type Box } from '../src/discussion/row-popover.tsx';

// a phone, 375×667: the header above the feed, the composer and the tabs below it
const view: Box = { left: 0, top: 0, right: 375, bottom: 667 };
const feed: Box = { left: 0, top: 96, right: 375, bottom: 540 };
const button = (top: number, right = 359): Box => ({ left: right - 28, top, right, bottom: top + 28 });
const menu = { width: 208, height: 210 };

describe('placePopover', () => {
  it('stands below its button while it fits above the composer', () => {
    expect(placePopover(button(200), menu, feed, view)).toMatchObject({ side: 'below', top: 232, left: 151 });
    // to the pixel: a button's lower edge at 540 − 4 − 150 is the last one a menu of 150 fits under
    const short = { width: 208, height: 150 };
    expect(placePopover(button(386 - 28), short, feed, view).side).toBe('below');
    expect(placePopover(button(387 - 28), short, feed, view).side).toBe('above');
  });

  it('turns up by the last message: its lower edge stays above the button, so above the composer', () => {
    const p = placePopover(button(500), menu, feed, view);
    expect(p).toMatchObject({ side: 'above', top: 286 });
    expect(p.top + menu.height).toBeLessThan(feed.bottom);
  });

  it('a popover that prefers to stand above turns down by the first message', () => {
    expect(placePopover(button(400), menu, feed, view, 'above').side).toBe('above');
    expect(placePopover(button(110), menu, feed, view, 'above').side).toBe('below');
  });

  it('a feed with room on neither side: the roomier side of the window, no taller than that room', () => {
    const low: Box = { ...feed, top: 96, bottom: 250 }; // the keyboard is up
    const seen: Box = { ...view, bottom: 360 };
    const p = placePopover(button(200), { width: 208, height: 300 }, low, seen);
    expect(p).toMatchObject({ side: 'above', top: 8, maxHeight: 188 });
    expect(placePopover(button(100), { width: 208, height: 300 }, low, seen)).toMatchObject({ side: 'below', top: 132, maxHeight: 220 });
  });

  it('never goes past the window’s left or right edge', () => {
    expect(placePopover(button(200, 120), { width: 320, height: 90 }, feed, view).left).toBe(8);
    expect(placePopover(button(200, 340), { width: 220, height: 40 }, feed, view, 'below', 'start').left).toBe(147);
  });

  it('a part of the window moved by the keyboard or a zoom: coordinates stay inside it', () => {
    const moved: Box = { left: 0, top: 200, right: 375, bottom: 560 };
    const p = placePopover(button(480), { width: 208, height: 400 }, feed, moved);
    expect(p).toMatchObject({ side: 'above', top: 208, maxHeight: 268 });
  });
});
