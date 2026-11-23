import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { PendingPairing } from '../../shared/types';

/**
 * Phones that may use the phone door, and phones asking to be allowed.
 *
 * Signing in at the tunnel's login is not enough on its own: a phone must also be paired once.
 * Pairing proves that whoever holds the phone can see the computer's screen:
 *
 * 1. The phone asks to pair. The hub makes a request with a six-digit code and a secret. The
 *    secret goes to the phone (in a cookie); the code is shown only in the widget on the computer.
 * 2. The user types the code on the phone. With the right code (three tries) and the secret, the
 *    phone gets its device key, and from then on sends it in a cookie with every request.
 *
 * Someone who has stolen the login but cannot see the computer's screen cannot finish. There is
 * no Approve button to click by mistake; the widget offers only Refuse.
 *
 * Only fingerprints (SHA-256) of keys and secrets are kept, a key is tied to the account the
 * phone signed in with, each account has at most one request waiting and ten an hour, and
 * requests expire after five minutes.
 */

/** `__Host-` cookies can only be set by this exact host, over HTTPS, for the whole site. */
export const DEVICE_COOKIE = '__Host-aw_device';
export const PAIRING_COOKIE = '__Host-aw_pairing';
/** How long a paired phone stays paired without being used. */
export const DEVICE_MAX_IDLE_MS = 180 * 24 * 60 * 60 * 1000;
const PAIRING_MS = 5 * 60 * 1000;
const MAX_PENDING = 5;
const MAX_REQUESTS_PER_HOUR = 10;
const MAX_TRIES = 3;
const MAX_DEVICES = 20;
/** Last-seen times are written to disk at most this often. */
const SAVE_SEEN_MS = 10 * 60 * 1000;

/** A paired phone, as kept on disk. */
export interface PairedDevice {
  id: string;
  name: string;
  email: string;
  keyHash: string;
  pairedAt: number;
  lastSeenAt: number;
}

interface PairingRequest extends PendingPairing {
  secretHash: string;
  status: 'waiting' | 'refused';
  expiresAt: number;
  tries: number;
}

/** How a phone's pairing request stands. */
export type PairingState = 'waiting' | 'refused' | 'gone';

/** What happens when the phone types a code. */
export type ConfirmResult = { state: 'paired'; key: string; device: PairedDevice } | { state: 'wrong'; triesLeft: number } | { state: 'refused' } | { state: 'gone' };

const fingerprint = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');

function sameFingerprint(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

/** "Android phone, Chrome" from a browser's user agent. */
export function deviceName(userAgent: string | undefined): string {
  const ua = (userAgent ?? '').slice(0, 512);
  const kind = /iPad/.test(ua) ? 'iPad' : /iPhone/.test(ua) ? 'iPhone' : /Android/.test(ua) ? (/Mobile/.test(ua) ? 'Android phone' : 'Android tablet') : /Windows/.test(ua) ? 'Windows computer' : /Mac OS X/.test(ua) ? 'Mac' : 'Device';
  const browser = /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox\//.test(ua) ? 'Firefox' : /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return browser ? `${kind}, ${browser}` : kind;
}

/** Six digits, shown as "482 913". */
function pairingCode(): string {
  const digits = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

const digitsOf = (code: string): string => code.replace(/\D/g, '');

export class DeviceRegistry extends EventEmitter<{ pairing: [PendingPairing[]]; revoked: [string[]] }> {
  private devices: PairedDevice[] = [];
  private readonly requests = new Map<string, PairingRequest>();
  /** When each account asked to pair, for the hourly limit. */
  private readonly asked = new Map<string, number[]>();
  private seenSavedAt = 0;

  /**
   * @param file where paired phones are kept, or undefined to keep them in memory only (tests)
   */
  constructor(
    private readonly file?: string,
    private readonly now: () => number = Date.now,
  ) {
    super();
    this.devices = file ? readDevices(file) : [];
  }

  /**
   * The paired phone a device key belongs to, if the key is valid for this account and the
   * phone has been used in the last 180 days.
   */
  check(key: string | undefined, email: string): PairedDevice | undefined {
    if (!key || key.length > 200) return undefined;
    const hash = fingerprint(key);
    const device = this.devices.find((d) => sameFingerprint(d.keyHash, hash));
    if (!device || device.email !== email || this.now() - device.lastSeenAt > DEVICE_MAX_IDLE_MS) return undefined;
    device.lastSeenAt = this.now();
    if (this.now() - this.seenSavedAt > SAVE_SEEN_MS) this.save();
    return device;
  }

  /**
   * Starts a pairing request. An account's earlier waiting request is replaced.
   * @returns the request's id and the secret for the phone (never the code), or undefined when
   *   this account asked too often or too many requests are waiting
   */
  startPairing(email: string, userAgent: string | undefined): { id: string; secret: string } | undefined {
    this.sweep();
    const now = this.now();
    const recent = (this.asked.get(email) ?? []).filter((at) => now - at < 60 * 60 * 1000);
    if (recent.length >= MAX_REQUESTS_PER_HOUR) return undefined;
    for (const [id, request] of this.requests) if (request.email === email) this.requests.delete(id);
    if (this.requests.size >= MAX_PENDING) return undefined;
    recent.push(now);
    this.asked.set(email, recent);
    const id = crypto.randomUUID();
    const secret = crypto.randomBytes(32).toString('base64url');
    this.requests.set(id, { id, code: pairingCode(), email, device: deviceName(userAgent), createdAt: now, secretHash: fingerprint(secret), status: 'waiting', expiresAt: now + PAIRING_MS, tries: 0 });
    this.announce();
    return { id, secret };
  }

  /** The user refused a request on the computer. */
  refuse(id: string): boolean {
    this.sweep();
    const request = this.requests.get(id);
    if (!request || request.status !== 'waiting') return false;
    request.status = 'refused';
    this.announce();
    return true;
  }

  /** How a request stands, for the phone that holds its secret. */
  status(id: string, secret: string, email: string): PairingState {
    this.sweep();
    const request = this.find(id, secret, email);
    if (!request) return 'gone';
    if (request.status === 'refused') {
      this.requests.delete(id);
      return 'refused';
    }
    return 'waiting';
  }

  /**
   * The phone typed a code. With the right one the phone is paired and gets its key, once.
   * Three wrong codes end the request.
   */
  confirm(id: string, secret: string, email: string, code: string): ConfirmResult {
    this.sweep();
    const request = this.find(id, secret, email);
    if (!request) return { state: 'gone' };
    if (request.status === 'refused') {
      this.requests.delete(id);
      return { state: 'refused' };
    }
    const typed = Buffer.from(digitsOf(code).padEnd(6, 'x').slice(0, 12));
    const expected = Buffer.from(digitsOf(request.code).padEnd(6, 'x').slice(0, 12));
    const right = typed.length === expected.length && crypto.timingSafeEqual(typed, expected);
    if (!right) {
      request.tries += 1;
      if (request.tries >= MAX_TRIES) {
        this.requests.delete(id);
        this.announce();
        return { state: 'gone' };
      }
      return { state: 'wrong', triesLeft: MAX_TRIES - request.tries };
    }

    this.requests.delete(id);
    if (this.devices.length >= MAX_DEVICES) {
      // Make room by forgetting the phone that was used least recently.
      this.devices.sort((a, b) => a.lastSeenAt - b.lastSeenAt);
      const evicted = this.devices.shift();
      if (evicted) this.emit('revoked', [evicted.id]);
    }
    const key = crypto.randomBytes(32).toString('base64url');
    const now = this.now();
    const device: PairedDevice = { id: crypto.randomUUID(), name: request.device, email: request.email, keyHash: fingerprint(key), pairedAt: now, lastSeenAt: now };
    this.devices.push(device);
    this.save();
    this.announce();
    return { state: 'paired', key, device };
  }

  /** Requests waiting for the user, without their secrets. */
  pending(): PendingPairing[] {
    this.sweep();
    return this.waiting();
  }

  /** The account a phone was paired with, while it is paired and has been used in the last 180 days. */
  pairedEmail(id: string): string | undefined {
    const device = this.devices.find((d) => d.id === id);
    return device !== undefined && this.now() - device.lastSeenAt <= DEVICE_MAX_IDLE_MS ? device.email : undefined;
  }

  /** Paired phones, without their key fingerprints. */
  list(): Array<Omit<PairedDevice, 'keyHash'>> {
    return this.devices.map(({ keyHash: _keyHash, ...rest }) => rest);
  }

  /** Unpairs every phone. Their open connections are told to close (the `revoked` event). */
  forgetAll(): number {
    const ids = this.devices.map((d) => d.id);
    this.devices = [];
    this.save();
    if (ids.length > 0) this.emit('revoked', ids);
    return ids.length;
  }

  private find(id: string, secret: string, email: string): PairingRequest | undefined {
    const request = this.requests.get(id);
    if (!request || request.email !== email || !sameFingerprint(request.secretHash, fingerprint(secret))) return undefined;
    return request;
  }

  private waiting(): PendingPairing[] {
    return [...this.requests.values()].filter((r) => r.status === 'waiting').map(({ id, code, email, device, createdAt }) => ({ id, code, email, device, createdAt }));
  }

  /** Drops expired requests, and announces the change if any was waiting. */
  private sweep(): void {
    const now = this.now();
    let changed = false;
    for (const [id, request] of this.requests) {
      if (request.expiresAt <= now) {
        if (request.status === 'waiting') changed = true;
        this.requests.delete(id);
      }
    }
    if (changed) this.announce();
  }

  private announce(): void {
    this.emit('pairing', this.waiting());
  }

  private save(): void {
    this.seenSavedAt = this.now();
    if (!this.file) return;
    const temporary = `${this.file}.tmp-${process.pid}`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, devices: this.devices }, null, 2), { mode: 0o600 });
      fs.renameSync(temporary, this.file);
    } catch {
      fs.rmSync(temporary, { force: true });
    }
  }
}

/** Reads paired phones from disk, keeping only well-formed entries. */
export function readDevices(file: string): PairedDevice[] {
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  const list = (data as { devices?: unknown } | null)?.devices;
  if (!Array.isArray(list)) return [];
  return list
    .filter((d): d is PairedDevice => {
      const x = d as Record<string, unknown> | null;
      return (
        Boolean(x) &&
        typeof x!.id === 'string' &&
        typeof x!.name === 'string' &&
        typeof x!.email === 'string' &&
        typeof x!.keyHash === 'string' &&
        /^[0-9a-f]{64}$/.test(x!.keyHash as string) &&
        typeof x!.pairedAt === 'number' &&
        typeof x!.lastSeenAt === 'number'
      );
    })
    .slice(0, MAX_DEVICES);
}
