import crypto from 'node:crypto';

/**
 * Web Push, written against the standards with Node's own crypto instead of a library:
 *
 * - RFC 8291 and RFC 8188: the message is encrypted for the one browser that subscribed
 *   (`aes128gcm`), so the push service (Google's, for Chrome on Android) carries it without
 *   being able to read it;
 * - RFC 8292 (VAPID): every message is signed with the hub's own key, and the push service only
 *   accepts messages signed with the key the browser subscribed with.
 *
 * No package is used because the hub holds the user's tokens, and these few functions are
 * checked against the example in RFC 8291, appendix A (tests/push.test.ts).
 */

/** The hub's signing key pair: the public key as an uncompressed P-256 point, the private key's scalar. Both base64url. */
export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

/** A browser's push subscription, checked and decoded. */
export interface PushTarget {
  /** The push service's address for this one browser. Treated as a secret: whoever has it (and the keys) can send. */
  endpoint: string;
  /** The browser's public key for this subscription (65 bytes, base64url). */
  p256dh: string;
  /** The browser's authentication secret (16 bytes, base64url). */
  auth: string;
}

/** How long a push service keeps an undelivered message, how urgent it is, and which older message it replaces. */
export interface PushOptions {
  ttlSeconds: number;
  urgency: 'very-low' | 'low' | 'normal' | 'high';
  /** At most 32 base64url characters. A newer message with the same topic replaces an undelivered older one. */
  topic?: string;
}

/**
 * Push services the hub will send to. The endpoint comes from a phone, so it is untrusted: without
 * this list a paired phone could make the hub send requests to any address, including the hub's
 * own ports on this computer.
 */
const PUSH_SERVICES: RegExp[] = [
  /^fcm\.googleapis\.com$/, // Chrome, Edge on Android, Samsung Internet
  /^updates\.push\.services\.mozilla\.com$/, // Firefox
  /^web\.push\.apple\.com$/, // Safari
  /^[a-z0-9-]+\.notify\.windows\.com$/, // Edge on Windows
];

/** Records are this large at most; a notification is far smaller, so it is always one record. */
const RECORD_SIZE = 4096;
/** Largest payload the hub sends: one record, minus the padding delimiter and the authentication tag. */
export const MAX_PAYLOAD_BYTES = RECORD_SIZE - 17 - 86;
const MAX_ENDPOINT = 2048;
const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/;

/** Decodes base64url, or returns undefined for anything that is not. */
function decode(value: unknown): Buffer | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200 || !BASE64URL.test(value)) return undefined;
  return Buffer.from(value.replace(/=+$/, ''), 'base64url');
}

const encodeJson = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

/** Left-pads a big-endian number to its full length (JWK may drop leading zero bytes in some encoders). */
function fixedLength(bytes: Buffer, length: number): Buffer {
  if (bytes.length === length) return bytes;
  if (bytes.length > length) throw new Error('key part too long');
  return Buffer.concat([Buffer.alloc(length - bytes.length), bytes]);
}

/** Makes a new signing key pair for the hub. */
export function generateVapidKeys(): VapidKeys {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  const x = fixedLength(Buffer.from(String(jwk.x), 'base64url'), 32);
  const y = fixedLength(Buffer.from(String(jwk.y), 'base64url'), 32);
  const d = fixedLength(Buffer.from(String(jwk.d), 'base64url'), 32);
  return { publicKey: Buffer.concat([Buffer.from([4]), x, y]).toString('base64url'), privateKey: d.toString('base64url') };
}

/** The private key as Node can use it, or undefined when the pair is not a valid P-256 pair. */
function signingKey(keys: VapidKeys): crypto.KeyObject | undefined {
  const point = decode(keys.publicKey);
  const d = decode(keys.privateKey);
  if (!point || point.length !== 65 || point[0] !== 4 || !d || d.length !== 32) return undefined;
  try {
    // The public half must belong to the private half, or every message would be refused. Node
    // takes the public half of a JWK as given, so it is derived from the private half here.
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(d);
    if (!ecdh.getPublicKey().equals(point)) return undefined;
    return crypto.createPrivateKey({
      key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url'), d: d.toString('base64url') },
      format: 'jwk',
    });
  } catch {
    return undefined;
  }
}

/** True when the pair can sign. Used to check a pair read from disk. */
export function validVapidKeys(value: unknown): value is VapidKeys {
  const keys = value as Partial<VapidKeys> | null;
  return Boolean(keys) && typeof keys!.publicKey === 'string' && typeof keys!.privateKey === 'string' && signingKey(keys as VapidKeys) !== undefined;
}

/**
 * The `Authorization` header for one push service: a JWT signed with the hub's key (ES256), naming
 * the push service as audience, valid for 12 hours, with `subject` as the contact the standard asks
 * for (the phone door's own address, so no personal address is sent).
 */
export function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, now: number): string {
  const key = signingKey(keys);
  if (!key) throw new Error('the push signing key is not valid');
  const unsigned = `${encodeJson({ typ: 'JWT', alg: 'ES256' })}.${encodeJson({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 60 * 60, sub: subject })}`;
  const signature = crypto.sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${signature.toString('base64url')}, k=${keys.publicKey}`;
}

/**
 * Encrypts one message for one browser (RFC 8291, `aes128gcm`).
 *
 * @param salt and senderPrivateKey are only given by the tests, to reproduce the RFC's example;
 *   otherwise both are new and random for every message
 * @returns the request body: a header with the salt, record size and the sender's one-time public
 *   key, then the single encrypted record
 */
export function encryptPayload(plaintext: Buffer, target: Pick<PushTarget, 'p256dh' | 'auth'>, salt = crypto.randomBytes(16), senderPrivateKey?: Buffer): Buffer {
  if (plaintext.length > MAX_PAYLOAD_BYTES) throw new Error('push payload too large');
  const browserKey = decode(target.p256dh);
  const authSecret = decode(target.auth);
  if (!browserKey || browserKey.length !== 65 || !authSecret || authSecret.length !== 16) throw new Error('bad subscription keys');
  const ecdh = crypto.createECDH('prime256v1');
  if (senderPrivateKey) ecdh.setPrivateKey(senderPrivateKey);
  else ecdh.generateKeys();
  const senderKey = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(browserKey);

  const zero = Buffer.from([0]);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info'), zero, browserKey, senderKey]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm'), zero]), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.concat([Buffer.from('Content-Encoding: nonce'), zero]), 12));

  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  // 0x02 marks the last (here the only) record; no further padding.
  const record = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = senderKey.length;
  return Buffer.concat([header, senderKey, record]);
}

/**
 * Checks a subscription sent by a phone (`PushSubscription.toJSON()`): an HTTPS address of a known
 * push service on its standard port, and keys of the right sizes that form a valid P-256 point.
 * @returns the decoded subscription, or the reason it was refused
 */
export function parseSubscription(value: unknown): PushTarget | { error: string } {
  const data = value as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
  if (!data || typeof data !== 'object' || typeof data.endpoint !== 'string' || data.endpoint.length > MAX_ENDPOINT) return { error: 'expected a push subscription' };
  let url: URL;
  try {
    url = new URL(data.endpoint);
  } catch {
    return { error: 'the subscription address is not valid' };
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port !== '' || !PUSH_SERVICES.some((pattern) => pattern.test(url.hostname))) {
    return { error: 'This browser uses a push service the hub does not send to.' };
  }
  const p256dh = decode(data.keys?.p256dh);
  const auth = decode(data.keys?.auth);
  if (!p256dh || p256dh.length !== 65 || p256dh[0] !== 4 || !auth || auth.length !== 16) return { error: 'the subscription keys are not valid' };
  try {
    // Throws when the key is not a point on the curve.
    const probe = crypto.createECDH('prime256v1');
    probe.generateKeys();
    probe.computeSecret(p256dh);
  } catch {
    return { error: 'the subscription keys are not valid' };
  }
  return { endpoint: url.href, p256dh: p256dh.toString('base64url'), auth: auth.toString('base64url') };
}

/** A topic for one chat: a hash of its id, so the push service sees no id, 32 characters as allowed. */
export function topicFor(value: string): string {
  return crypto.createHash('sha256').update(value).digest('base64url').slice(0, 32);
}

/** Everything `fetch` needs to deliver one message. */
export function pushRequest(target: PushTarget, payload: string, keys: VapidKeys, subject: string, options: PushOptions, now: number): { url: string; init: RequestInit } {
  const headers: Record<string, string> = {
    authorization: vapidAuthorization(target.endpoint, keys, subject, now),
    'content-encoding': 'aes128gcm',
    'content-type': 'application/octet-stream',
    ttl: String(Math.max(0, Math.floor(options.ttlSeconds))),
    urgency: options.urgency,
  };
  if (options.topic && /^[A-Za-z0-9_-]{1,32}$/.test(options.topic)) headers.topic = options.topic;
  return { url: target.endpoint, init: { method: 'POST', headers, body: new Uint8Array(encryptPayload(Buffer.from(payload, 'utf8'), target)) } };
}
