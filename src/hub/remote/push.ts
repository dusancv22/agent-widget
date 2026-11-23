import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentSession, PushStatus } from '../../shared/types';
import type { SessionStore } from '../store';
import type { DeviceRegistry } from './devices';
import { MAX_PAYLOAD_BYTES, type PushOptions, type PushTarget, type VapidKeys, generateVapidKeys, parseSubscription, pushRequest, topicFor, validVapidKeys } from './webpush';

/**
 * Notifications on paired phones: "needs you" when an agent waits on a prompt or a question, and
 * "finished" when it has ended its turn.
 *
 * A phone subscribes from the phone page (through the phone door, so only a paired phone can),
 * and the subscription belongs to that phone: unpairing it, or taking its account off the phone
 * door's list, ends its notifications. When the push service ends a subscription (Android may do
 * so when the page is added to the home screen), the hub remembers it, and the phone's page
 * subscribes again by itself when it next opens, or tells the user that notifications stopped.
 * Messages are encrypted for the phone's browser and signed
 * with the hub's own key (webpush.ts). They carry the project, the chat's title (which may be the
 * start of the first instruction) and a tool's name, never a command, a path or file contents.
 *
 * The phone stays quiet while the user is at the computer, where the widget already shows and
 * sounds everything: the desktop shell reports every 15 seconds how long the computer has had no
 * input and whether it is locked. A state is announced once it has lasted a few seconds (an
 * agent that moves on at once does not buzz the phone), and once the user is away, which may be
 * later: a prompt that is still waiting when the user walks off is announced then.
 */

/** A state must last this long before it is announced. */
const SETTLE_MS = 5_000;
/** How often waiting states are checked against the user's presence. */
const CHECK_MS = 5_000;
/** The user counts as away after this long without touching the computer, or when it is locked. */
export const AWAY_AFTER_SECONDS = 120;
/** Without a report from the desktop shell for this long (widget closed), the user counts as away. */
const PRESENCE_STALE_MS = 60_000;
/**
 * After the hub starts, nothing is sent until the desktop shell has reported or this long has
 * passed: without a report the user would count as away, and a restart would buzz the phone.
 */
const STARTUP_GRACE_MS = 45_000;
/** A prompt is still announced when the user leaves this long after it appeared. */
const NEEDS_MAX_MS = 12 * 60 * 60 * 1000;
/** A finished chat is announced only this long after it finished. */
const FINISHED_MAX_MS = 30 * 60 * 1000;
/** A failed delivery is tried again this many times in all, waiting this long times the attempts so far. */
const MAX_ATTEMPTS = 3;
const RETRY_MS = 30_000;
/** At most this many notifications per phone in any minute. */
const SENDS_PER_MINUTE = 12;
const SEND_TIMEOUT_MS = 10_000;
const MAX_SUBSCRIPTIONS = 20;

/** What a notification is about. */
export type NoticeKind = 'needs' | 'question' | 'finished' | 'test';

/** One notification's content, and the state it stands for. */
export interface Notice {
  kind: NoticeKind;
  /** Identifies the state: a new prompt in the same chat is a new notice. Stays the same for the whole life of one prompt. */
  key: string;
  title: string;
  body: string;
}

/** A phone's subscription, as kept on disk. */
export interface PushSubscriptionRecord extends PushTarget {
  deviceId: string;
  /** Also announce chats that finished, not only those waiting for an answer. */
  finished: boolean;
  /** Also while the user is at the computer. */
  atComputer: boolean;
  /** When it was made. Only states that began afterwards are announced to it. */
  createdAt: number;
}

/**
 * A subscription the push service ended (404 or 410), kept until the phone turns notifications on
 * again or off, so its page can say so or subscribe again by itself.
 */
export interface EndedSubscription {
  deviceId: string;
  at: number;
  /** `endpointHash` of the subscription that ended. The address itself is not kept. */
  endpointHash: string;
  finished: boolean;
  atComputer: boolean;
}

/** Whether the user is at the computer, as the desktop shell last reported it. */
export interface Presence {
  idleSeconds: number;
  locked: boolean;
}

export interface PushDeskOptions {
  /** Where the signing key and subscriptions are kept, or undefined for memory only (tests). */
  file?: string;
  store: SessionStore;
  devices: DeviceRegistry;
  log: (message: string) => void;
  fetch?: typeof fetch;
  now?: () => number;
}

/** What `start` needs to know about the phone door. */
export interface PushStart {
  /** The phone door's address, such as `https://agents.example.com`, named as the contact in signatures. */
  subject: string;
  /** The accounts the phone door lets in. A phone paired by any other account gets nothing. */
  allowedEmails: readonly string[];
  /** When the hub process started. A prompt that appeared since, while the hub was still starting, is announced. */
  since: number;
}

interface Entry {
  notice: Notice;
  since: number;
  /** Phones this state was sent to, or is being sent to. */
  sentTo: Set<string>;
  /** Failed deliveries per phone: how many, and when the last one failed. */
  failures: Map<string, { count: number; at: number }>;
  /** Not to be announced (it existed before the hub started, or it is too old). */
  settled: boolean;
}

/** Removes control and invisible formatting characters, folds spaces, and clips with an ellipsis. */
function cleanText(value: string, max: number): string {
  const text = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/**
 * The notification a session's current state calls for, or undefined when it calls for none
 * (working, quiet, seen, answered, dismissed). Pure.
 *
 * The key names the state by when it began and by the tool call's own fingerprint, never by the
 * hub's request id, which comes and goes while the same prompt waits (held, let go, answered in
 * VS Code before the tool has finished).
 */
export function noticeFor(session: AgentSession): Notice | undefined {
  if (session.dismissed) return undefined;
  const project = cleanText(session.project, 40) || 'An agent';
  const chat = cleanText(session.title, 60);
  if (session.status === 'needs_permission') {
    const prompt = session.permission;
    if (prompt?.answeredWith) return undefined;
    const tool = cleanText(prompt?.toolName ?? '', 40);
    const asks = tool ? `wants to use ${tool}` : 'waits for your permission';
    return {
      kind: 'needs',
      key: `permission:${session.statusSince}:${prompt?.key ?? prompt?.requestedAt ?? ''}`,
      title: `${project} needs you`,
      body: chat ? `${chat}: ${asks}` : asks.charAt(0).toUpperCase() + asks.slice(1),
    };
  }
  if (session.status === 'asking') {
    const question = session.question;
    if (question?.answered) return undefined;
    return { kind: 'question', key: `question:${session.statusSince}:${question?.key ?? question?.askedAt ?? ''}`, title: `${project} has a question`, body: chat || 'Waiting for your answer' };
  }
  if (session.status === 'idle' && session.unread) {
    return { kind: 'finished', key: `finished:${session.statusSince}`, title: `${project} finished`, body: chat ? `${chat}: your turn` : 'Your turn' };
  }
  return undefined;
}

/** How long the push service keeps a message, and how urgently it delivers it. */
function deliveryFor(kind: NoticeKind, sessionId?: string): PushOptions {
  if (kind === 'test') return { ttlSeconds: 300, urgency: 'high' };
  const topic = sessionId ? topicFor(sessionId) : undefined;
  return kind === 'finished' ? { ttlSeconds: 30 * 60, urgency: 'normal', topic } : { ttlSeconds: 60 * 60, urgency: 'high', topic };
}

/** The message the phone's service worker turns into a notification (src/ui/public/sw.js). */
function payloadFor(notice: Notice, sessionId: string | undefined, now: number): string {
  const payload = {
    v: 1,
    kind: notice.kind,
    title: notice.title,
    body: notice.body,
    tag: sessionId ? `aw-${sessionId}` : `aw-${notice.kind}`,
    url: sessionId ? `/?open=${encodeURIComponent(sessionId)}` : '/',
    sessionId,
    at: now,
  };
  const text = JSON.stringify(payload);
  return Buffer.byteLength(text) <= MAX_PAYLOAD_BYTES ? text : JSON.stringify({ ...payload, body: '' });
}

export const endpointHash = (endpoint: string): string => crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 16);

export class PushDesk {
  private keys?: VapidKeys;
  private subscriptions: PushSubscriptionRecord[];
  private ended: EndedSubscription[];
  private readonly entries = new Map<string, Entry>();
  private presence?: Presence & { at: number };
  private door?: PushStart & { startedAt: number };
  private timer?: NodeJS.Timeout;
  private disposed = false;
  private readonly sends = new Map<string, number[]>();
  /** When each phone last turned "finished" on: earlier finished chats are not announced to it. */
  private readonly finishedFrom = new Map<string, number>();
  private readonly now: () => number;
  private readonly fetch: typeof fetch;
  private readonly onSession = (session: AgentSession): void => this.observe(session);
  private readonly onRemoved = (id: string): void => {
    this.entries.delete(id);
  };
  private readonly onRevoked = (ids: string[]): void => {
    if (this.keepOnly((deviceId) => !ids.includes(deviceId))) this.save();
  };

  constructor(private readonly options: PushDeskOptions) {
    this.now = options.now ?? Date.now;
    this.fetch = options.fetch ?? fetch;
    const saved = options.file ? readPushFile(options.file) : { subscriptions: [], ended: [] };
    this.keys = saved.keys;
    // Phones unpaired while the hub was stopped (devices.json removed) lose their notifications too.
    const paired = new Set(options.devices.list().map((d) => d.id));
    this.subscriptions = saved.subscriptions.filter((s) => paired.has(s.deviceId));
    this.ended = saved.ended.filter((e) => paired.has(e.deviceId));
    // An unpaired phone gets nothing more.
    options.devices.on('revoked', this.onRevoked);
  }

  /** Number of phones with notifications on. */
  count(): number {
    return this.subscriptions.length;
  }

  /** True when this phone has notifications on. */
  has(deviceId: string): boolean {
    return this.subscriptions.some((s) => s.deviceId === deviceId);
  }

  /**
   * Starts announcing. Called once the phone door is open, after the saved sessions were brought
   * back and Codex's files were read once: what was already waiting or finished then is not
   * announced again.
   */
  start(door: PushStart): void {
    if (this.door || this.disposed) return;
    this.door = { ...door, startedAt: this.now() };
    // Phones of accounts the phone door no longer lets in lose their notifications.
    if (this.keepOnly((deviceId) => this.mayNotify(deviceId))) this.save();
    for (const session of this.options.store.all()) {
      const notice = noticeFor(session);
      if (!notice) continue;
      // A prompt that appeared while the hub was starting is still news; anything older is not.
      const fresh = notice.kind !== 'finished' && session.statusSince >= door.since;
      this.entries.set(session.id, { notice, since: this.now(), sentTo: new Set(), failures: new Map(), settled: !fresh });
    }
    this.options.store.on('session', this.onSession);
    this.options.store.on('removed', this.onRemoved);
    this.timer = setInterval(() => this.check(), CHECK_MS);
    this.timer.unref();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    this.options.store.off('session', this.onSession);
    this.options.store.off('removed', this.onRemoved);
    this.options.devices.off('revoked', this.onRevoked);
  }

  /** What one phone's page needs to show and change its notifications. */
  status(deviceId: string): PushStatus {
    const publicKey = this.publicKey();
    const own = this.subscriptions.find((s) => s.deviceId === deviceId);
    const ended = own ? undefined : this.ended.find((e) => e.deviceId === deviceId);
    return {
      publicKey,
      on: Boolean(own),
      finished: own?.finished ?? ended?.finished ?? true,
      atComputer: own?.atComputer ?? ended?.atComputer ?? false,
      endpointHash: own ? endpointHash(own.endpoint) : undefined,
      ended: ended ? { at: ended.at, endpointHash: ended.endpointHash } : undefined,
    };
  }

  /**
   * Saves a phone's subscription (`{ subscription, finished?, atComputer? }`), replacing its
   * earlier one. Options not given keep their earlier value, also those of a subscription the
   * push service ended. That ended subscription itself is refused: it can receive nothing.
   */
  subscribe(deviceId: string, body: Record<string, unknown>): 'ok' | { error: string } {
    const target = parseSubscription(body.subscription);
    if ('error' in target) return target;
    this.publicKey();
    const previous = this.subscriptions.find((s) => s.deviceId === deviceId);
    const ended = this.ended.find((e) => e.deviceId === deviceId);
    if (ended && endpointHash(target.endpoint) === ended.endpointHash) return { error: 'The push service has ended this subscription. Turn notifications on again.' };
    // One subscription per phone, and per browser: a browser that paired again keeps only its newest.
    const others = this.subscriptions.filter((s) => s.deviceId !== deviceId && s.endpoint !== target.endpoint);
    while (others.length >= MAX_SUBSCRIPTIONS) others.shift();
    const record: PushSubscriptionRecord = {
      deviceId,
      ...target,
      finished: typeof body.finished === 'boolean' ? body.finished : (previous?.finished ?? ended?.finished ?? true),
      atComputer: typeof body.atComputer === 'boolean' ? body.atComputer : (previous?.atComputer ?? ended?.atComputer ?? false),
      // A renewed subscription of the same phone keeps its start, so nothing waiting is announced
      // twice or skipped. After one ended, only what begins from now on is announced, as when
      // notifications are first turned on.
      createdAt: previous?.createdAt ?? this.now(),
    };
    this.subscriptions = [...others, record];
    if (ended) {
      this.ended = this.ended.filter((e) => e !== ended);
      this.options.log('a phone whose notifications had ended turned them on again');
    }
    this.save();
    return 'ok';
  }

  /** Changes a phone's options. False when it has no subscription. */
  setOptions(deviceId: string, body: Record<string, unknown>): boolean {
    const own = this.subscriptions.find((s) => s.deviceId === deviceId);
    if (!own) return false;
    if (typeof body.finished === 'boolean') {
      if (body.finished && !own.finished) this.finishedFrom.set(deviceId, this.now());
      own.finished = body.finished;
    }
    if (typeof body.atComputer === 'boolean') own.atComputer = body.atComputer;
    this.save();
    return true;
  }

  /** Ends a phone's notifications, and forgets one the push service ended. False when it had neither. */
  unsubscribe(deviceId: string): boolean {
    if (!this.keepOnly((id) => id !== deviceId)) return false;
    this.save();
    return true;
  }

  /** Sends a test notification to one phone straight away. */
  async test(deviceId: string): Promise<'ok' | 'none' | 'gone' | 'failed' | 'busy'> {
    const own = this.subscriptions.find((s) => s.deviceId === deviceId);
    if (!own || !this.mayNotify(deviceId)) return 'none';
    if (!this.allowSend(deviceId, this.now())) return 'busy';
    const notice: Notice = { kind: 'test', key: 'test', title: 'Notifications are on', body: 'This phone will hear from Agent Widget when an agent needs you.' };
    return this.deliver(own, payloadFor(notice, undefined, this.now()), deliveryFor('test'));
  }

  /** The desktop shell's latest report of whether the user is at the computer. */
  setPresence(presence: Presence): void {
    const wasHere = this.atComputer(this.now());
    this.presence = { ...presence, at: this.now() };
    // Leaving the computer announces what is waiting at once, not at the next check.
    if (wasHere && !this.atComputer(this.now())) this.check();
  }

  /** True while the shell reports recent input and an unlocked computer. */
  atComputer(now: number): boolean {
    const presence = this.presence;
    if (!presence || now - presence.at > PRESENCE_STALE_MS) return false;
    return !presence.locked && presence.idleSeconds < AWAY_AFTER_SECONDS;
  }

  /** Drops the subscriptions and ended subscriptions of the phones `keep` refuses. True when any were dropped. */
  private keepOnly(keep: (deviceId: string) => boolean): boolean {
    const before = this.subscriptions.length + this.ended.length;
    this.subscriptions = this.subscriptions.filter((s) => keep(s.deviceId));
    this.ended = this.ended.filter((e) => keep(e.deviceId));
    return this.subscriptions.length + this.ended.length !== before;
  }

  /** A paired phone of an account the phone door lets in. */
  private mayNotify(deviceId: string): boolean {
    const email = this.options.devices.pairedEmail(deviceId);
    return email !== undefined && (!this.door || this.door.allowedEmails.includes(email));
  }

  private publicKey(): string {
    if (!this.keys) {
      this.keys = generateVapidKeys();
      // Subscriptions belong to the key they were made with.
      this.subscriptions = [];
      this.ended = [];
      this.save();
      this.options.log('made a new signing key for phone notifications');
    }
    return this.keys.publicKey;
  }

  private observe(session: AgentSession): void {
    const notice = noticeFor(session);
    const entry = this.entries.get(session.id);
    if (!notice) {
      this.entries.delete(session.id);
      return;
    }
    if (entry && entry.notice.key === notice.key) {
      entry.notice = notice;
      return;
    }
    this.entries.set(session.id, { notice, since: this.now(), sentTo: new Set(), failures: new Map(), settled: false });
    if (this.subscriptions.length > 0) setTimeout(() => this.check(), SETTLE_MS + 50).unref();
  }

  /** Sends every state that has lasted long enough to every phone that wants it now. */
  private check(): void {
    const door = this.door;
    if (this.disposed || !door || !this.keys || this.subscriptions.length === 0) return;
    const now = this.now();
    // Until the desktop shell has reported, whether the user is here is not known yet.
    if (!this.presence && now - door.startedAt < STARTUP_GRACE_MS) return;
    const here = this.atComputer(now);
    for (const [sessionId, entry] of this.entries) {
      if (entry.settled) continue;
      const age = now - entry.since;
      if (age < SETTLE_MS) continue;
      if (age > (entry.notice.kind === 'finished' ? FINISHED_MAX_MS : NEEDS_MAX_MS)) {
        entry.settled = true;
        continue;
      }
      for (const subscription of [...this.subscriptions]) {
        const phone = subscription.deviceId;
        if (entry.sentTo.has(phone)) continue;
        // Only what began after the phone subscribed (or turned "finished" on) is news to it.
        if (entry.since < subscription.createdAt) continue;
        if (entry.notice.kind === 'finished' && (!subscription.finished || entry.since < (this.finishedFrom.get(phone) ?? 0))) continue;
        if (here && !subscription.atComputer) continue;
        if (!this.mayNotify(phone)) continue;
        const failed = entry.failures.get(phone);
        if (failed && (failed.count >= MAX_ATTEMPTS || now - failed.at < RETRY_MS * failed.count)) continue;
        if (!this.allowSend(phone, now)) continue;
        entry.sentTo.add(phone);
        void this.deliver(subscription, payloadFor(entry.notice, sessionId, now), deliveryFor(entry.notice.kind, sessionId)).then((result) => {
          if (result !== 'failed') return;
          // Tried again later: a network drop or a busy push service must not lose a prompt.
          entry.sentTo.delete(phone);
          entry.failures.set(phone, { count: (failed?.count ?? 0) + 1, at: this.now() });
        });
      }
    }
  }

  private allowSend(deviceId: string, now: number): boolean {
    const recent = (this.sends.get(deviceId) ?? []).filter((at) => now - at < 60_000);
    if (recent.length >= SENDS_PER_MINUTE) {
      this.sends.set(deviceId, recent);
      return false;
    }
    recent.push(now);
    this.sends.set(deviceId, recent);
    return true;
  }

  /**
   * Hands one message to the phone's push service. A subscription the service no longer knows
   * (404 or 410) is removed. Redirects are refused: a push service never sends one, and following
   * it could lead anywhere. The address is a secret, so only its host is ever logged.
   */
  private async deliver(subscription: PushSubscriptionRecord, payload: string, delivery: PushOptions): Promise<'ok' | 'gone' | 'failed'> {
    const host = new URL(subscription.endpoint).hostname;
    if (!this.keys || !this.door || this.disposed) return 'failed';
    try {
      const request = pushRequest(subscription, payload, this.keys, this.door.subject, delivery, this.now());
      const response = await this.fetch(request.url, { ...request.init, redirect: 'error', signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 404 || response.status === 410) {
        // Unless the phone has subscribed again meanwhile, its page is told when it next opens.
        if (this.subscriptions.includes(subscription)) {
          this.subscriptions = this.subscriptions.filter((s) => s !== subscription);
          const { deviceId, finished, atComputer } = subscription;
          this.ended = [...this.ended.filter((e) => e.deviceId !== deviceId), { deviceId, at: this.now(), endpointHash: endpointHash(subscription.endpoint), finished, atComputer }].slice(-MAX_SUBSCRIPTIONS);
          this.save();
          this.options.log(`a phone's notifications ended at ${host} (${response.status}); its subscription was removed`);
        }
        return 'gone';
      }
      if (!response.ok) {
        this.options.log(`${host} refused a notification (${response.status})`);
        return 'failed';
      }
      return 'ok';
    } catch (error) {
      this.options.log(`could not send a notification to ${host}: ${error instanceof Error ? error.message : String(error)}`);
      return 'failed';
    }
  }

  private save(): void {
    const file = this.options.file;
    if (!file) return;
    const temporary = `${file}.tmp-${process.pid}`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, vapid: this.keys, subscriptions: this.subscriptions, ended: this.ended }, null, 2), { mode: 0o600 });
      fs.renameSync(temporary, file);
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      this.options.log(`could not save the notification settings: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/**
 * Reads the signing key, the subscriptions and the ended subscriptions, keeping only well-formed
 * entries. Without a valid key the subscriptions are dropped too, since they were made for the
 * key that is gone.
 */
export function readPushFile(file: string): { keys?: VapidKeys; subscriptions: PushSubscriptionRecord[]; ended: EndedSubscription[] } {
  let data: { vapid?: unknown; subscriptions?: unknown; ended?: unknown } | null;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8')) as typeof data;
  } catch {
    return { subscriptions: [], ended: [] };
  }
  if (!data || !validVapidKeys(data.vapid)) return { subscriptions: [], ended: [] };
  const keys = { publicKey: data.vapid.publicKey, privateKey: data.vapid.privateKey };
  const list: unknown[] = Array.isArray(data.subscriptions) ? data.subscriptions : [];
  const subscriptions: PushSubscriptionRecord[] = [];
  for (const item of list.slice(0, MAX_SUBSCRIPTIONS)) {
    const x = item as Record<string, unknown> | null;
    if (!x || typeof x.deviceId !== 'string' || x.deviceId.length > 64 || typeof x.createdAt !== 'number') continue;
    const target = parseSubscription({ endpoint: x.endpoint, keys: { p256dh: x.p256dh, auth: x.auth } });
    if ('error' in target) continue;
    subscriptions.push({ deviceId: x.deviceId, ...target, finished: x.finished !== false, atComputer: x.atComputer === true, createdAt: x.createdAt });
  }
  const endedList: unknown[] = Array.isArray(data.ended) ? data.ended : [];
  const ended: EndedSubscription[] = [];
  for (const item of endedList.slice(0, MAX_SUBSCRIPTIONS)) {
    const x = item as Record<string, unknown> | null;
    if (!x || typeof x.deviceId !== 'string' || x.deviceId.length > 64 || typeof x.at !== 'number' || typeof x.endpointHash !== 'string' || !/^[0-9a-f]{16}$/.test(x.endpointHash)) continue;
    if (subscriptions.some((s) => s.deviceId === x.deviceId)) continue;
    ended.push({ deviceId: x.deviceId, at: x.at, endpointHash: x.endpointHash, finished: x.finished !== false, atComputer: x.atComputer === true });
  }
  return { keys, subscriptions, ended };
}
