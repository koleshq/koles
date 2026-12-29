/**
 * Notifications of this browser (web push, ADR 0026): off until the person turns them on, per account × device. The browser
 * holds one subscription for the origin; the server keeps a row of it for every account that asked. The row belongs to the
 * session, so signing out ends it — and the browser forgets that the account wanted it (`forgetLastSpace` in the client).
 *
 * The service worker shows the notification and opens its address (`public/sw.js`).
 */
import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, PUSH_FLAG } from '@koles/client';
import { isInstalled } from './pwa.ts';

/** `none` — this browser or this server has no push; `install` — an iPhone or iPad gives it to an installed app only. */
export type PushState = 'none' | 'install' | 'blocked' | 'off' | 'on';

const flag = (accountId: string) => `${PUSH_FLAG}${accountId}`;
const wanted = (accountId: string) => {
  try {
    return localStorage.getItem(flag(accountId)) === '1';
  } catch {
    return false;
  }
};
const others = (accountId: string) => {
  try {
    return Object.keys(localStorage).some((k) => k.startsWith(PUSH_FLAG) && k !== flag(accountId));
  } catch {
    return true; // cannot tell: leave the browser's subscription alone
  }
};

const appleTouch = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

const bytes = (b64url: string) => Uint8Array.from(atob(b64url.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));

async function serverKey(accountId: string): Promise<string | null> {
  try {
    return (await api<{ publicKey: string }>('GET', '/v1/push/vapid-public-key', undefined, { account: accountId })).publicKey;
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null; // turned off on this server
    throw e;
  }
}

/** The browser's subscription under the server's current key; one made under another key (the keys changed) is replaced. */
async function subscription(key: string): Promise<PushSubscription> {
  const { pushManager } = await navigator.serviceWorker.ready;
  const want = bytes(key);
  const now = await pushManager.getSubscription();
  if (now) {
    const has = now.options.applicationServerKey;
    if (!has || (has.byteLength === want.length && new Uint8Array(has).every((b, i) => b === want[i]))) return now;
    await now.unsubscribe();
  }
  return pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: want });
}

const save = (s: PushSubscription, accountId: string) => {
  const { endpoint, keys } = s.toJSON();
  return api('POST', '/v1/push/subscribe', { endpoint, keys }, { account: accountId });
};

export async function pushState(accountId: string): Promise<PushState> {
  if (!supported()) return appleTouch() && !isInstalled() ? 'install' : 'none';
  if (!(await navigator.serviceWorker.getRegistration()) || !(await serverKey(accountId))) return 'none';
  if (Notification.permission === 'denied') return 'blocked';
  return Notification.permission === 'granted' && wanted(accountId) ? 'on' : 'off';
}

/** Ask the browser's permission (from a click only) and tell the server where to send. */
export async function turnOnPush(accountId: string): Promise<PushState> {
  const allowed = await Notification.requestPermission();
  if (allowed !== 'granted') return allowed === 'denied' ? 'blocked' : 'off';
  const key = await serverKey(accountId);
  if (!key) return 'none';
  await save(await subscription(key), accountId);
  localStorage.setItem(flag(accountId), '1');
  return 'on';
}

export async function turnOffPush(accountId: string): Promise<PushState> {
  const s = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
  if (s) {
    await api('DELETE', '/v1/push/subscribe', { endpoint: s.endpoint }, { account: accountId });
    if (!others(accountId)) await s.unsubscribe();
  }
  // last: a request that failed leaves the switch on, as the server still sends
  localStorage.removeItem(flag(accountId));
  return 'off';
}

/**
 * On every start of the shell: the browser may have changed its subscription, the server its keys, and a new session has no
 * row yet. Best effort — the next start tries again.
 */
export async function resyncPush(accountId: string): Promise<void> {
  if (!supported() || !wanted(accountId) || Notification.permission !== 'granted') return;
  if (!(await navigator.serviceWorker.getRegistration())) return;
  const key = await serverKey(accountId);
  if (key) await save(await subscription(key), accountId);
}

/** The switch of the profile menu and the phone's You. */
export function usePush(accountId: string) {
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let gone = false;
    pushState(accountId).then(
      (s) => !gone && setState(s),
      () => !gone && setState('none'), // offline: nothing to switch now
    );
    return () => void (gone = true);
  }, [accountId]);
  const set = useCallback(
    async (on: boolean) => {
      setBusy(true);
      setError(null);
      try {
        setState(await (on ? turnOnPush(accountId) : turnOffPush(accountId)));
      } catch (e) {
        setError(e instanceof ApiError ? e.message : 'The browser could not subscribe. Try again later.');
      } finally {
        setBusy(false);
      }
    },
    [accountId],
  );
  return { state, busy, error, set };
}
