/**
 * A popover of a message's row: the “…” menu, the reaction picker, “Earlier versions”. The feed scrolls, so it clips what
 * hangs out of it: under the last message a menu opened downward ended up below the feed's edge, behind the composer. So it
 * is drawn in the browser's top layer (`popover="manual"`) — nothing clips or covers it — and stands on the side of its
 * button where it fits. It stays where it is in the DOM: Tab goes from the button into it, and the row keeps its hover and
 * focus. Escape or a press outside closes it.
 */
import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export type PopoverSide = 'below' | 'above';
export type PopoverAlign = 'start' | 'end';

/** Between the button and its popover. */
const GAP = 4;
/** Between the popover and the window's edge. */
const EDGE = 8;

/**
 * Where a popover of `size` stands by its `anchor`: on the `prefer` side if it fits between the button and the feed's edge
 * (the composer stays visible), else on the other side; when the feed has room on neither, on the side with more of the
 * window, over what is there and no taller than that room (it scrolls). Never past the window's edges. Viewport coordinates.
 */
export function placePopover(
  anchor: Box,
  size: { width: number; height: number },
  feed: Box,
  view: Box,
  prefer: PopoverSide = 'below',
  align: PopoverAlign = 'end',
): { side: PopoverSide; left: number; top: number; maxHeight: number } {
  const room = (edge: { top: number; bottom: number }) => ({ below: edge.bottom - anchor.bottom - GAP, above: anchor.top - GAP - edge.top });
  const inView = room({ top: view.top + EDGE, bottom: view.bottom - EDGE });
  const inFeed = room({ top: Math.max(feed.top, view.top + EDGE), bottom: Math.min(feed.bottom, view.bottom - EDGE) });
  const other = prefer === 'below' ? 'above' : 'below';
  const side = size.height <= inFeed[prefer] ? prefer : size.height <= inFeed[other] ? other : inView[prefer] >= inView[other] ? prefer : other;
  const maxHeight = Math.max(0, inView[side]);
  const height = Math.min(size.height, maxHeight);
  const left = align === 'end' ? anchor.right - size.width : anchor.left;
  return {
    side,
    left: Math.max(view.left + EDGE, Math.min(left, view.right - EDGE - size.width)),
    top: side === 'below' ? anchor.bottom + GAP : anchor.top - GAP - height,
    maxHeight,
  };
}

/** The part of the window a person sees: without what an on-screen keyboard covers. */
function visibleWindow(): Box {
  const vv = window.visualViewport;
  const left = vv?.offsetLeft ?? 0;
  const top = vv?.offsetTop ?? 0;
  return { left, top, right: left + (vv?.width ?? window.innerWidth), bottom: top + (vv?.height ?? window.innerHeight) };
}

function scrollerOf(el: HTMLElement): HTMLElement {
  for (let p = el.parentElement; p; p = p.parentElement) if (/auto|scroll/.test(getComputedStyle(p).overflowY)) return p;
  return document.documentElement;
}

export interface RowPopoverProps {
  onClose: () => void;
  prefer?: PopoverSide;
  align?: PopoverAlign;
  role?: string;
  testId?: string;
  className?: string;
  onClick?: () => void;
  children: ReactNode;
}

/** Hangs from its parent element, which holds the button that opens it. */
export function RowPopover({ onClose, prefer = 'below', align = 'end', role, testId, className = '', onClick, children }: RowPopoverProps) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  useLayoutEffect(() => {
    close.current = onClose;
  });

  useLayoutEffect(() => {
    const el = ref.current;
    const anchor = el?.parentElement;
    if (!el || !anchor) return undefined;
    const scroller = scrollerOf(anchor);
    const place = () => {
      const a = anchor.getBoundingClientRect();
      const feed = scroller.getBoundingClientRect();
      // its message was scrolled out of the feed: there is nothing for it to stand by
      if (a.bottom <= feed.top || a.top >= feed.bottom) return close.current();
      const at = el.scrollTop; // without the limit it may not scroll at all, and would start from its top again
      el.style.maxHeight = ''; // its own height first
      const size = { width: el.offsetWidth, height: el.offsetHeight };
      const p = placePopover(a, size, feed, visibleWindow(), prefer, align);
      el.style.left = `${p.left}px`;
      el.style.top = `${p.top}px`;
      if (size.height > p.maxHeight) el.style.maxHeight = `${p.maxHeight}px`;
      el.scrollTop = at;
      el.dataset.side = p.side;
    };
    const onScroll = (e: Event) => {
      if (!el.contains(e.target as Node)) place(); // not its own scrolling
    };
    el.showPopover?.(); // a browser without popovers draws it `fixed`, which the feed does not clip either
    place();
    const resized = new ResizeObserver(place); // what it shows may come later (the earlier versions)
    resized.observe(el);
    resized.observe(scroller); // the composer grew, the keyboard came up
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', place);
    window.visualViewport?.addEventListener('resize', place);
    window.visualViewport?.addEventListener('scroll', place);
    return () => {
      resized.disconnect();
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('scroll', place);
      el.hidePopover?.();
    };
  }, [prefer, align]);

  useEffect(() => {
    // a press on the button that opened it is the button's own: it closes what it opened
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.parentElement?.contains(e.target as Node)) close.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const el = ref.current;
      // the focus was inside what closes: it goes back to the button, not to the top of the page
      if (el?.contains(document.activeElement)) el.parentElement?.querySelector<HTMLElement>('button')?.focus();
      close.current();
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  return (
    <div
      ref={ref}
      popover="manual"
      role={role}
      data-testid={testId}
      onClick={onClick}
      style={{ position: 'fixed', inset: 'auto', maxWidth: `calc(100vw - ${2 * EDGE}px)` }}
      className={`z-30 rounded-lg border border-zinc-200 bg-white p-1 text-left text-zinc-900 shadow-lg ${className}`}
    >
      {children}
    </div>
  );
}
