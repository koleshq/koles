/** The counter on an icon of the navigation: the rail and the phone's tabs. */
import { navCount } from './nav-count.ts';

const LOOK = {
  rail: 'top-0 ring-rail bg-accent text-on-accent',
  // the phone's tabs: a little lower, clear of the line over the open tab
  tab: 'top-1 ring-bg bg-accent text-on-accent',
  // quiet: the tint is translucent, so it lies on the bar's own colour and the icon does not show through
  tabQuiet: 'top-1 ring-bg bg-bg bg-linear-to-r from-active to-active text-fg',
};

/**
 * Its centre is on the top-right corner of the nearest positioned parent, which has to be the icon's tile, not the whole
 * item with its name. It takes no room. The ring has the colour of the bar behind.
 */
export function NavBadge({ n, label, look = 'rail', testId, tab }: { n: number; label: string; look?: keyof typeof LOOK; testId: string; tab?: string }) {
  if (n <= 0) return null;
  return (
    <span
      className={`pointer-events-none absolute right-0 h-4 min-w-4 translate-x-1/2 -translate-y-1/2 rounded-full px-1 text-center text-[10px] leading-4 font-semibold whitespace-nowrap tabular-nums ring-2 ${LOOK[look]}`}
      data-testid={testId}
      data-tab={tab}
      role="img"
      aria-label={label}
    >
      {navCount(n)}
    </span>
  );
}
