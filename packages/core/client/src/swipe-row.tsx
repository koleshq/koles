/**
 * A row a finger — or a mouse — swipes (MB1; prototype `mobile/MobileApp.tsx:514-570`, behaviour not code): the press
 * decides its axis after `SWIPE_LOCK_PX` — across the row it stays the list's scroll (`touch-action: pan-y`), along it the
 * row follows the pointer; released past `SWIPE_THRESHOLD_PX` it slides out and its side's action runs, short of it —
 * springs back. The side it uncovers shows what the release will do. A click that ends a swipe does not reach the row's
 * own buttons. Every action must also be reachable without a swipe (a button in the row) — the swipe is the shortcut.
 *
 * Shared by the phone's lists (Inbox — MB1; tasks — MB2): `left` is the action of a swipe to the left (Inbox: Done),
 * `right` — to the right (Inbox: Later).
 */
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { SWIPE_THRESHOLD_PX, swipeAxis, swipeOutcome, swipeResist } from './mobile.ts';

export interface SwipeAction {
  label: string;
  icon?: ReactNode;
  /** The colour of the uncovered side: done — green, later — amber, danger — red. */
  tone: 'done' | 'later' | 'danger' | 'neutral';
  run: () => void;
}

const TONE: Record<SwipeAction['tone'], string> = {
  done: 'bg-emerald-700',
  later: 'bg-amber-700',
  danger: 'bg-red-700',
  neutral: 'bg-zinc-600',
};

/** Keep the pointer's moves while it swipes (a synthetic event's pointer is not active — nothing to capture then). */
export function capturePointer(el: Element, pointerId: number) {
  try {
    el.setPointerCapture(pointerId);
  } catch {
    // not an active pointer
  }
}

/** How long the row takes to slide out before its action runs (ms). */
const LEAVE_MS = 180;

export function SwipeRow({ left, right, children, threshold = SWIPE_THRESHOLD_PX, attrs }: { left?: SwipeAction; right?: SwipeAction; children: ReactNode; threshold?: number; attrs?: Record<string, string | undefined> }) {
  const [dx, setDx] = useState(0);
  const [leaving, setLeaving] = useState(false);
  const [dragging, setDragging] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const press = useRef<{ id: number; x: number; y: number; axis: 'x' | 'y' | null } | null>(null);
  const dxRef = useRef(0);
  const swiped = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sides = { left: !!left, right: !!right };
  useEffect(() => () => clearTimeout(timer.current), []);

  const move = (d: number) => {
    dxRef.current = d;
    setDx(d);
  };
  const finish = (side: 'left' | 'right') => {
    const w = ref.current?.offsetWidth ?? 400;
    setLeaving(true);
    move(side === 'left' ? -w : w);
    timer.current = setTimeout(() => {
      (side === 'left' ? left : right)?.run();
      // still here (the item stayed in the list): back in place
      setLeaving(false);
      move(0);
    }, LEAVE_MS);
  };
  const release = () => {
    const p = press.current;
    press.current = null;
    setDragging(false);
    if (p?.axis !== 'x') return;
    const out = swipeOutcome(dxRef.current, sides, threshold);
    if (out) finish(out);
    else move(0);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (leaving || (e.pointerType === 'mouse' && e.button !== 0)) return;
    press.current = { id: e.pointerId, x: e.clientX, y: e.clientY, axis: null };
    swiped.current = false;
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = press.current;
    if (!p || p.id !== e.pointerId) return;
    const mx = e.clientX - p.x;
    if (p.axis === null) {
      p.axis = swipeAxis(mx, e.clientY - p.y);
      if (p.axis === 'x') {
        // along the row: the row takes the pointer (and the click that ends it is not a press of its buttons)
        swiped.current = true;
        setDragging(true);
        capturePointer(e.currentTarget, e.pointerId);
      } else if (p.axis === 'y') press.current = null; // the list scrolls
    }
    if (p.axis === 'x') move(swipeResist(mx, sides));
  };

  const shown = dx < 0 ? left : dx > 0 ? right : undefined;
  const armed = Math.abs(dx) >= threshold && !!shown;
  return (
    <div className="relative overflow-hidden" data-swipe-row data-swiping={dx !== 0 || undefined} {...attrs}>
      {shown && (
        <div className={`absolute inset-0 flex items-center px-5 text-[13px] font-semibold text-white ${TONE[shown.tone]} ${dx < 0 ? 'justify-end' : 'justify-start'}`} aria-hidden="true" data-testid="swipe-reveal">
          <span className={`flex items-center gap-1.5 transition-transform ${armed ? 'scale-105' : 'opacity-80'}`}>
            {dx > 0 && shown.icon}
            {shown.label}
            {dx < 0 && shown.icon}
          </span>
        </div>
      )}
      <div
        ref={ref}
        className="relative bg-bg select-none"
        style={{ transform: dx ? `translateX(${dx}px)` : undefined, transition: dragging ? 'none' : `transform ${LEAVE_MS}ms ease`, touchAction: 'pan-y' }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={release}
        onPointerCancel={() => {
          press.current = null;
          setDragging(false);
          move(0);
        }}
        onClickCapture={(e) => {
          if (!swiped.current) return;
          swiped.current = false;
          e.stopPropagation();
          e.preventDefault();
        }}
        onDragStart={(e) => e.preventDefault()}
      >
        {children}
      </div>
    </div>
  );
}
