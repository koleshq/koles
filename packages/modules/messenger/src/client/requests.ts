/**
 * Requests to the module's screen from outside it (the sidebar's “+”, the palette): open the new channel / new message
 * dialog. A tiny store the screen reads; it keeps the last request, so a screen that mounts after the request still sees it.
 */
import { useSyncExternalStore } from 'react';

export type Dialog = 'channel' | 'dm' | null;

let current: { dialog: Dialog; n: number } = { dialog: null, n: 0 };
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
const get = () => current;

export const dialogRequest = {
  open(dialog: Exclude<Dialog, null>) {
    current = { dialog, n: current.n + 1 };
    for (const l of listeners) l();
  },
  close() {
    if (!current.dialog) return;
    current = { dialog: null, n: current.n + 1 };
    for (const l of listeners) l();
  },
  use() {
    return useSyncExternalStore(subscribe, get).dialog;
  },
};
