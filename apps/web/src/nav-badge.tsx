/** The counter on an icon of the navigation: the rail and the phone's tabs. */
import { navCount } from './nav-count.ts';

const LOOK = {
  rail: '-top-[8px] ring-rail bg-accent text-on-accent',
  // the phone's tabs: a little lower, clear of the line over the open tab
  tab: '-top-[4px] ring-bg bg-accent text-on-accent',
  // quiet: the tint is translucent, so it lies on the bar's own colour and the icon does not show through
  tabQuiet: '-top-[4px] ring-bg bg-bg bg-linear-to-r from-active to-active text-fg',
};

/**
 * A count in the middle of its pill, whatever the font: 11 px digits in a pill 16 px high. `line-height` centres the font's
 * own box, and digits are not in the middle of that box: in Segoe UI and San Francisco they sit low. Here the line is an
 * empty strut of 8 px standing on the baseline (the text itself takes no height), and a digit of 11 px is 7.7–8 px tall. So
 * the baseline is always 4 px from the bottom, a whole pixel: browsers round it, and a half would go up in one font and
 * down in another. The parent centres the line: `inline-flex h-[16px] items-center justify-center text-[11px]`, side padding equal.
 * All in px, none in rem: with a larger default font of the browser a mix of the two would stretch the pill.
 */
export function CountText({ children }: { children: string }) {
  // the flag of a "1" puts its ink left of the middle of its cell; in most fonts by half a pixel
  const nudge = children === '1' ? 'pl-[0.4px]' : '';
  return <span className={`block leading-[0] whitespace-nowrap tabular-nums before:inline-block before:h-[8px] before:w-0 before:content-[''] ${nudge}`}>{children}</span>;
}

/**
 * Its centre is on the top-right corner of the nearest positioned parent, which has to be the icon's tile, not the whole
 * item with its name. It takes no room. Placed by whole pixels (half of 16 or 22),
 * not by a `translate` of its own size: a browser rounds the pill and the text apart there. The ring has the colour of the bar behind.
 * Not read out: the item says its name and the exact count itself, in that order (`countedName`).
 */
export function NavBadge({ n, look = 'rail', testId, tab }: { n: number; look?: keyof typeof LOOK; testId: string; tab?: string }) {
  if (n <= 0) return null;
  const text = navCount(n);
  return (
    <span
      className={`pointer-events-none absolute inline-flex h-[16px] ${text.length > 1 ? '-right-[11px] min-w-[22px]' : '-right-[8px] min-w-[16px]'} items-center justify-center rounded-full px-[3px] text-[11px] font-semibold ring-2 ${LOOK[look]}`}
      data-testid={testId}
      data-tab={tab}
      data-count={n}
      aria-hidden="true"
    >
      <CountText>{text}</CountText>
    </span>
  );
}
