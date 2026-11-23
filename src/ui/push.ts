import { useEffect, useState } from 'react';
import { type AgentSession, type PushStatus, isYourTurn } from '../shared/types';

/**
 * Notifications and the home-screen app, on the phone page.
 *
 * The page registers a service worker (public/sw.js) that shows the hub's notifications and
 * opens the right chat when one is tapped. Turning notifications on asks the browser for
 * permission, subscribes it with the hub's public key, and gives the subscription to the hub
 * through the phone door. The desktop widget never registers the worker.
 */

/** Whether this browser can get notifications, and if not, why. */
export type PushSupport = 'ok' | 'unsupported' | 'install-first';

/** The browser's install prompt, which Chrome offers once the page qualifies as an app. */
interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let installEvent: InstallPromptEvent | undefined;
const installListeners = new Set<() => void>();

// Chrome fires this once, soon after the page loads, so it is caught as early as possible and
// kept for the "Add to home screen" button.
if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    installEvent = event as InstallPromptEvent;
    for (const listener of installListeners) listener();
  });
  window.addEventListener('appinstalled', () => {
    installEvent = undefined;
    for (const listener of installListeners) listener();
  });
}

/** True when the page runs as an installed app rather than in a browser tab. */
export function isInstalled(): boolean {
  return window.matchMedia?.('(display-mode: standalone)').matches === true || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

/** The browser's own install prompt, when it offers one. */
export function useInstallPrompt(): (() => Promise<void>) | undefined {
  const [, setVersion] = useState(0);
  useEffect(() => {
    const update = (): void => setVersion((v) => v + 1);
    installListeners.add(update);
    return () => {
      installListeners.delete(update);
    };
  }, []);
  if (!installEvent) return undefined;
  const event = installEvent;
  return async () => {
    await event.prompt();
    await event.userChoice.catch(() => undefined);
    installEvent = undefined;
    for (const listener of installListeners) listener();
  };
}

export function pushSupport(): PushSupport {
  const capable = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && window.isSecureContext;
  if (capable) return 'ok';
  // Safari on iPhone and iPad offers notifications only to pages added to the home screen.
  return /iPhone|iPad/.test(navigator.userAgent) && !isInstalled() ? 'install-first' : 'unsupported';
}

let registration: Promise<ServiceWorkerRegistration | undefined> | undefined;

/** Registers the service worker, once per page. Only the phone page calls this. */
export function registerWorker(): Promise<ServiceWorkerRegistration | undefined> {
  registration ??= 'serviceWorker' in navigator ? navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined) : Promise.resolve(undefined);
  return registration;
}

/** The hub's public key as the bytes `pushManager.subscribe` wants. */
function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const base64 = base64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (base64url.length % 4)) % 4);
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

function sameBytes(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a || a.byteLength !== b.length) return false;
  const left = new Uint8Array(a);
  return left.every((value, index) => value === b[index]);
}

/** First 16 hex characters of the SHA-256 of a subscription's address, as the hub reports it. */
async function addressHash(endpoint: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

async function errorOf(response: Response): Promise<string> {
  const body = (await response.json().catch(() => ({}))) as { error?: unknown };
  return typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`;
}

/** This phone's notifications as the hub has them, or null when the hub cannot be reached. */
export async function fetchPushStatus(): Promise<PushStatus | null> {
  try {
    const response = await fetch('/api/push');
    if (!response.ok) return null;
    return (await response.json()) as PushStatus;
  } catch {
    return null;
  }
}

/**
 * Whether notifications really reach this browser: the hub has a subscription, and it is this
 * browser's current one. A browser can renew its subscription by itself; then the new one is
 * given to the hub. Called when the phone page loads.
 */
export async function checkSubscription(status: PushStatus): Promise<boolean> {
  if (!status.on || pushSupport() !== 'ok' || Notification.permission !== 'granted') return false;
  const worker = await registerWorker();
  const current = await worker?.pushManager.getSubscription().catch(() => null);
  if (!current) return false;
  if (!sameBytes(current.options.applicationServerKey, keyBytes(status.publicKey))) return false;
  if ((await addressHash(current.endpoint)) === status.endpointHash) return true;
  const response = await fetch('/api/push', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subscription: current.toJSON() }) }).catch(() => undefined);
  return response?.ok === true;
}

/**
 * Turns notifications on: asks the browser for permission (this must run inside a tap), subscribes
 * it with the hub's key, and gives the subscription to the hub.
 * @returns the hub's new status, or what went wrong in words for the screen
 */
export async function turnOn(status: PushStatus, options: { finished: boolean; atComputer: boolean }): Promise<PushStatus | string> {
  // Asked first, while the tap still counts as the user's own action.
  const permission = await Notification.requestPermission();
  if (permission === 'denied') return 'Notifications are blocked for this site. In Chrome, open ⋮ › Settings › Site settings › Notifications and allow this site.';
  if (permission !== 'granted') return 'Notifications were not allowed.';
  const worker = await registerWorker();
  if (!worker) return 'This browser could not set up notifications.';
  await navigator.serviceWorker.ready;
  const key = keyBytes(status.publicKey);
  try {
    let subscription = await worker.pushManager.getSubscription();
    // A subscription made for an earlier key of the hub cannot receive anything.
    if (subscription && !sameBytes(subscription.options.applicationServerKey, key)) {
      await subscription.unsubscribe();
      subscription = null;
    }
    subscription ??= await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    const response = await fetch('/api/push', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subscription: subscription.toJSON(), ...options }) });
    if (!response.ok) return await errorOf(response);
    return (await response.json()) as PushStatus;
  } catch (error) {
    return `The browser could not subscribe: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Turns notifications off at the hub and in the browser. */
export async function turnOff(): Promise<string | null> {
  try {
    const response = await fetch('/api/push', { method: 'DELETE' });
    if (!response.ok) return await errorOf(response);
    const worker = await registerWorker();
    await (await worker?.pushManager.getSubscription())?.unsubscribe();
    return null;
  } catch {
    return 'Could not reach the hub.';
  }
}

/** Changes when this phone is notified. */
export async function saveOptions(options: { finished?: boolean; atComputer?: boolean }): Promise<PushStatus | string> {
  try {
    const response = await fetch('/api/push', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(options) });
    if (!response.ok) return await errorOf(response);
    return (await response.json()) as PushStatus;
  } catch {
    return 'Could not reach the hub.';
  }
}

/** Asks the hub for a test notification. */
export async function sendTest(): Promise<string | null> {
  try {
    const response = await fetch('/api/push/test', { method: 'POST' });
    return response.ok ? null : await errorOf(response);
  } catch {
    return 'Could not reach the hub.';
  }
}

/**
 * Takes notifications off the phone once what they announced is over, for example a prompt that
 * was answered at the computer. The hub cannot withdraw a notification itself.
 */
export async function closeSettledNotifications(sessions: AgentSession[]): Promise<void> {
  if (!('serviceWorker' in navigator)) return;
  const worker = await navigator.serviceWorker.getRegistration().catch(() => undefined);
  if (!worker) return;
  const shown = await worker.getNotifications().catch(() => [] as Notification[]);
  for (const notification of shown) {
    const data = notification.data as { sessionId?: unknown; kind?: unknown } | null;
    if (typeof data?.sessionId !== 'string' || !data.sessionId) continue;
    const session = sessions.find((s) => s.id === data.sessionId);
    const ongoing =
      session !== undefined &&
      ((data.kind === 'needs' && session.status === 'needs_permission') || (data.kind === 'question' && session.status === 'asking') || (data.kind === 'finished' && isYourTurn(session)));
    if (!ongoing) notification.close();
  }
}
