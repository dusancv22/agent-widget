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
 * Whether notifications reach this phone: `on`; `off` (never turned on, or turned off); or
 * `stopped` (turned on, but they no longer arrive, and a tap is needed to bring them back).
 */
export type PushState = 'on' | 'off' | 'stopped';

/** The outcome of a check: the state, and the hub's status after any repair. */
export interface PushCheck {
  state: PushState;
  status: PushStatus;
}

let lastState: PushState | undefined;
const stateListeners = new Set<() => void>();

function publish(state: PushState): void {
  lastState = state;
  for (const listener of stateListeners) listener();
}

/** The latest known state of this phone's notifications, or undefined before the first check. */
export function usePushState(): PushState | undefined {
  const [, setVersion] = useState(0);
  useEffect(() => {
    const update = (): void => setVersion((v) => v + 1);
    stateListeners.add(update);
    return () => {
      stateListeners.delete(update);
    };
  }, []);
  return lastState;
}

/** Where to allow notifications again once they were blocked. */
export function blockedText(): string {
  return isInstalled()
    ? "Notifications are blocked for this app. Allow them in the phone's settings: touch and hold the app's icon, then App info › Notifications."
    : 'Notifications are blocked for this site. In Chrome, open ⋮ › Settings › Site settings › Notifications and allow this site.';
}

/** The registered worker once it is active, which subscribing needs, or undefined when there is none. */
async function activeWorker(): Promise<ServiceWorkerRegistration | undefined> {
  const worker = await registerWorker();
  if (worker && !worker.active) await Promise.race([navigator.serviceWorker.ready, new Promise((resolve) => setTimeout(resolve, 10_000))]);
  return worker;
}

/**
 * This browser's subscription for the hub's current key, made now if there is none. One made for
 * an earlier key, or the one the push service ended, can receive nothing and is replaced. Needs
 * notification permission already granted, and then asks nothing.
 */
async function usableSubscription(worker: ServiceWorkerRegistration, status: PushStatus): Promise<PushSubscription> {
  const key = keyBytes(status.publicKey);
  let subscription = await worker.pushManager.getSubscription();
  const ended = subscription && status.ended !== undefined && (await addressHash(subscription.endpoint)) === status.ended.endpointHash;
  if (subscription && (ended || !sameBytes(subscription.options.applicationServerKey, key))) {
    await subscription.unsubscribe();
    subscription = null;
  }
  return subscription ?? worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
}

function postSubscription(subscription: PushSubscription, options: { finished?: boolean; atComputer?: boolean } = {}): Promise<Response> {
  return fetch('/api/push', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subscription: subscription.toJSON(), ...options }) });
}

async function check(status: PushStatus): Promise<PushCheck> {
  if (!status.on && status.ended === undefined) return { state: 'off', status };
  if (pushSupport() !== 'ok' || Notification.permission !== 'granted') return { state: 'stopped', status };
  try {
    const worker = await activeWorker();
    if (!worker) return { state: 'stopped', status };
    if (status.on) {
      const current = await worker.pushManager.getSubscription();
      if (current && sameBytes(current.options.applicationServerKey, keyBytes(status.publicKey)) && (await addressHash(current.endpoint)) === status.endpointHash) return { state: 'on', status };
    }
    // The browser still allows notifications, so it subscribes again without asking.
    const response = await postSubscription(await usableSubscription(worker, status));
    if (!response.ok) return { state: 'stopped', status };
    return { state: 'on', status: (await response.json()) as PushStatus };
  } catch {
    return { state: 'stopped', status };
  }
}

/**
 * Whether notifications really reach this browser, repaired where the page can: the hub must hold
 * this browser's current subscription. A browser can renew its subscription by itself, and the
 * push service can end one (Android may when the page is added to the home screen). While the
 * browser still allows notifications, the page then subscribes again without asking; otherwise
 * the state is `stopped` and the page asks the user to turn them on again.
 */
export async function checkSubscription(status: PushStatus): Promise<PushCheck> {
  const result = await check(status);
  publish(result.state);
  return result;
}

let checking: Promise<PushCheck | null> | undefined;

/**
 * Fetches this phone's status from the hub and checks it (see `checkSubscription`), one check at
 * a time. Null when the hub cannot be reached.
 */
export function checkPush(): Promise<PushCheck | null> {
  checking ??= (async () => {
    try {
      const status = await fetchPushStatus();
      return status ? await checkSubscription(status) : null;
    } finally {
      checking = undefined;
    }
  })();
  return checking;
}

/**
 * Turns notifications on: asks the browser for permission (this must run inside a tap), subscribes
 * it with the hub's key, and gives the subscription to the hub.
 * @returns the hub's new status, or what went wrong in words for the screen
 */
export async function turnOn(status: PushStatus, options: { finished: boolean; atComputer: boolean }): Promise<PushStatus | string> {
  // Asked first, while the tap still counts as the user's own action.
  const permission = await Notification.requestPermission();
  if (permission === 'denied') return blockedText();
  if (permission !== 'granted') return 'Notifications were not allowed.';
  try {
    const worker = await activeWorker();
    if (!worker) return 'This browser could not set up notifications.';
    const response = await postSubscription(await usableSubscription(worker, status), options);
    if (!response.ok) return await errorOf(response);
    publish('on');
    return (await response.json()) as PushStatus;
  } catch (error) {
    return `The browser could not subscribe: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Turns notifications off at the hub and in the browser, and forgets ones the push service ended. */
export async function turnOff(): Promise<string | null> {
  try {
    const response = await fetch('/api/push', { method: 'DELETE' });
    if (!response.ok) return await errorOf(response);
    publish('off');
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

/** The outcome of a test: sent, or what went wrong, and whether the hub holds no working subscription for this phone. */
export interface TestResult {
  error?: string;
  /** The hub has no subscription for this phone (409), or the push service just ended it. */
  off?: boolean;
}

/** Asks the hub for a test notification. */
export async function sendTest(): Promise<TestResult> {
  try {
    const response = await fetch('/api/push/test', { method: 'POST' });
    if (response.ok) return {};
    const body = (await response.json().catch(() => ({}))) as { error?: unknown; reason?: unknown };
    return { error: typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`, off: response.status === 409 || body.reason === 'gone' };
  } catch {
    return { error: 'Could not reach the hub.' };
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
