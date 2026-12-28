/**
 * The installable app (D44, ADR 0018 §7; prototype `lib/pwa.ts`): the service worker that keeps the shell (`public/sw.js`
 * — the page and its code, never data: data is the sync cache's) and the browser's install prompt, kept for «Install app»
 * (the profile menu, the phone's You). Notifications: `push.ts`.
 *
 * Production builds always register the worker. A dev server does only when asked —
 * `localStorage.setItem('koles:pwa', 'on')` (e2e, hand checks): a worker in dev would copy every module Vite serves into
 * the cache on every load; switched off, a dev worker left from earlier is removed.
 */
import { useSyncExternalStore } from 'react';

/** The dev switch of the service worker (see the header). */
export const PWA_DEV_FLAG = 'koles:pwa';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let deferred: BeforeInstallPromptEvent | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

/** Keep the browser's install prompt for later (called once, before the app renders). */
export function captureInstallPrompt() {
  addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // no mini-infobar: the app offers it where the person looks for it
    deferred = e as BeforeInstallPromptEvent;
    emit();
  });
  addEventListener('appinstalled', () => {
    deferred = null;
    emit();
  });
}

/** The app runs installed (its own window, not a browser tab). */
export const isInstalled = () =>
  (typeof matchMedia !== 'undefined' && matchMedia('(display-mode: standalone)').matches) || (navigator as Navigator & { standalone?: boolean }).standalone === true;

/** Show the browser's install dialog; true when the person accepted. */
export async function install(): Promise<boolean> {
  const d = deferred;
  if (!d) return false;
  await d.prompt();
  const { outcome } = await d.userChoice;
  deferred = null;
  emit();
  return outcome === 'accepted';
}

/** Whether the browser offers to install the app now (it does once the manifest and the worker qualify). */
export function useCanInstall(): boolean {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    () => !!deferred,
    () => false,
  );
}

/** Register the shell's service worker (see the header for dev). */
export function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  let on = import.meta.env.PROD;
  try {
    on ||= localStorage.getItem(PWA_DEV_FLAG) === 'on';
  } catch {
    // storage refused: stays off in dev
  }
  if (!on) {
    // dev: a worker from an earlier «on» goes, so the dev server is never answered from a cache
    void navigator.serviceWorker.getRegistrations().then((rs) => rs.forEach((r) => void r.unregister()), () => undefined);
    return;
  }
  if (document.readyState === 'complete') registerNow();
  else addEventListener('load', registerNow, { once: true });
}

const registerNow = () => void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((e: unknown) => console.warn('service worker not registered', e));
