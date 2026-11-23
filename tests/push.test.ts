import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeSource } from '../src/hub/claude/source';
import { HubServer } from '../src/hub/server';
import { newSession } from '../src/hub/session';
import { SettingsStore } from '../src/hub/settings';
import { SessionStore } from '../src/hub/store';
import { DeviceRegistry } from '../src/hub/remote/devices';
import { RemoteDoor } from '../src/hub/remote/door';
import { PushDesk, type PushStart, endpointHash, noticeFor, readPushFile } from '../src/hub/remote/push';
import { encryptPayload, generateVapidKeys, parseSubscription, pushRequest, topicFor, validVapidKeys, vapidAuthorization } from '../src/hub/remote/webpush';

/** RFC 8291, appendix A: every input of one encrypted message, and the exact result. */
const RFC = {
  plaintext: 'When I grow up, I want to be a watermelon',
  senderPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  browserPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  browserPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

/** Decrypts a message the way a browser does, to check messages with random salts and keys. */
function browserDecrypt(body: Buffer, browserPrivate: Buffer, auth: Buffer): string {
  const salt = body.subarray(0, 16);
  const idLength = body[20]!;
  const senderKey = body.subarray(21, 21 + idLength);
  const record = body.subarray(21 + idLength);
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(browserPrivate);
  const shared = ecdh.computeSecret(senderKey);
  const zero = Buffer.from([0]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, auth, Buffer.concat([Buffer.from('WebPush: info'), zero, ecdh.getPublicKey(), senderKey]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm'), zero]), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.concat([Buffer.from('Content-Encoding: nonce'), zero]), 12));
  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(record.subarray(record.length - 16));
  const plain = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()]);
  expect(plain[plain.length - 1]).toBe(2);
  return plain.subarray(0, plain.length - 1).toString('utf8');
}

/** A browser's subscription with a real key pair. */
function browser(endpoint = 'https://fcm.googleapis.com/fcm/send/abc123') {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return { privateKey: ecdh.getPrivateKey(), auth, json: { endpoint, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } } };
}

describe('web push encryption and signing', () => {
  it('reproduces the encrypted message of RFC 8291, appendix A, byte for byte', () => {
    const body = encryptPayload(Buffer.from(RFC.plaintext), { p256dh: RFC.browserPublic, auth: RFC.auth }, Buffer.from(RFC.salt, 'base64url'), Buffer.from(RFC.senderPrivate, 'base64url'));
    expect(body.toString('base64url')).toBe(RFC.body);
    expect(browserDecrypt(body, Buffer.from(RFC.browserPrivate, 'base64url'), Buffer.from(RFC.auth, 'base64url'))).toBe(RFC.plaintext);
  });

  it('encrypts every message with a new salt and key that only the browser can read', () => {
    const phone = browser();
    const a = encryptPayload(Buffer.from('{"title":"x"}'), phone.json.keys);
    const b = encryptPayload(Buffer.from('{"title":"x"}'), phone.json.keys);
    expect(a.equals(b)).toBe(false);
    expect(browserDecrypt(a, phone.privateKey, phone.auth)).toBe('{"title":"x"}');
    const stranger = browser();
    expect(() => browserDecrypt(a, stranger.privateKey, stranger.auth)).toThrow();
  });

  it('signs with the hub key: ES256, the push service as audience, 12 hours, no personal address', () => {
    const keys = generateVapidKeys();
    expect(validVapidKeys(keys)).toBe(true);
    const now = Date.UTC(2026, 10, 23, 12);
    const header = vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', keys, 'https://agents.example.com', now);
    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
    expect(match).not.toBeNull();
    const [, head, claims, signature, k] = match!;
    expect(k).toBe(keys.publicKey);
    expect(JSON.parse(Buffer.from(head!, 'base64url').toString())).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(JSON.parse(Buffer.from(claims!, 'base64url').toString())).toEqual({ aud: 'https://fcm.googleapis.com', exp: now / 1000 + 12 * 3600, sub: 'https://agents.example.com' });
    const point = Buffer.from(keys.publicKey, 'base64url');
    const publicKey = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') }, format: 'jwk' });
    expect(crypto.verify('sha256', Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature!, 'base64url'))).toBe(true);
  });

  it('refuses a key pair whose halves do not belong together', () => {
    const a = generateVapidKeys();
    const b = generateVapidKeys();
    expect(validVapidKeys({ publicKey: a.publicKey, privateKey: b.privateKey })).toBe(false);
    expect(validVapidKeys({ publicKey: 'short', privateKey: a.privateKey })).toBe(false);
    expect(validVapidKeys(null)).toBe(false);
  });

  it('builds the request a push service expects', () => {
    const phone = browser();
    const target = parseSubscription(phone.json);
    if ('error' in target) throw new Error(target.error);
    const request = pushRequest(target, '{"title":"hello"}', generateVapidKeys(), 'https://agents.example.com', { ttlSeconds: 3600, urgency: 'high', topic: topicFor('s1') }, Date.now());
    const headers = request.init.headers as Record<string, string>;
    expect(request.url).toBe(phone.json.endpoint);
    expect(headers['content-encoding']).toBe('aes128gcm');
    expect(headers.ttl).toBe('3600');
    expect(headers.urgency).toBe('high');
    expect(headers.topic).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(browserDecrypt(Buffer.from(request.init.body as Uint8Array), phone.privateKey, phone.auth)).toBe('{"title":"hello"}');
  });
});

describe('checking a subscription sent by a phone', () => {
  it('accepts the push services of the usual browsers', () => {
    for (const endpoint of ['https://fcm.googleapis.com/fcm/send/x', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://web.push.apple.com/x', 'https://wns2-db5p.notify.windows.com/w/?token=x']) {
      expect('error' in parseSubscription(browser(endpoint).json)).toBe(false);
    }
  });

  it('refuses any other address, so a phone cannot make the hub call something else', () => {
    for (const endpoint of [
      'http://fcm.googleapis.com/fcm/send/x',
      'https://fcm.googleapis.com:8443/fcm/send/x',
      'https://user:pw@fcm.googleapis.com/fcm/send/x',
      'https://fcm.googleapis.com.evil.example/x',
      'https://evil.example/fcm.googleapis.com',
      'https://127.0.0.1:47615/api/shutdown',
      'https://localhost/x',
      'https://notify.windows.com.evil.example/x',
      'not a url',
    ]) {
      expect('error' in parseSubscription(browser(endpoint).json)).toBe(true);
    }
  });

  it('refuses keys of the wrong size or off the curve', () => {
    const good = browser().json;
    expect('error' in parseSubscription({ ...good, keys: { ...good.keys, auth: 'AAAA' } })).toBe(true);
    expect('error' in parseSubscription({ ...good, keys: { ...good.keys, p256dh: Buffer.alloc(65, 4).toString('base64url') } })).toBe(true);
    expect('error' in parseSubscription({ ...good, keys: { ...good.keys, p256dh: 'not base64!' } })).toBe(true);
    expect('error' in parseSubscription({ endpoint: good.endpoint })).toBe(true);
    expect('error' in parseSubscription('x')).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// The notifier: which states reach a phone, when, and to which phones.
// ---------------------------------------------------------------------------------------------

const EMAIL = 'owner@example.com';
const NOW = Date.parse('2026-11-23T12:00:00Z');

/** Pairs a phone the way the phone door does, and returns its id and cookie key. */
function pair(devices: DeviceRegistry): { id: string; key: string } {
  const request = devices.startPairing(EMAIL, 'Mozilla/5.0 (Linux; Android 15; Pixel) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36')!;
  const code = devices.pending()[0]!.code;
  const result = devices.confirm(request.id, request.secret, EMAIL, code);
  if (result.state !== 'paired') throw new Error('not paired');
  return { id: result.device.id, key: result.key };
}

function working(store: SessionStore, id = 's1', title = 'Fix the login bug'): void {
  store.mutate(id, (prev) => ({ ...(prev ?? newSession(id, 'claude-code', 'C:\\work\\demo', Date.now())), title, status: 'working', statusSince: Date.now(), permission: undefined, question: undefined, unread: false }));
}

function blocked(store: SessionStore, id = 's1', requestId = 'r1'): void {
  store.mutate(id, (prev) => ({ ...prev!, status: 'needs_permission', statusSince: Date.now(), permission: { toolName: 'Bash', summary: 'npm test', requestedAt: Date.now(), requestId } }));
}

function finished(store: SessionStore, id = 's1'): void {
  store.mutate(id, (prev) => ({ ...prev!, status: 'idle', statusSince: Date.now(), permission: undefined, unread: true }));
}

describe('what a notification says', () => {
  const base = { ...newSession('s1', 'claude-code', 'C:\\work\\Agent-widget', NOW), title: 'Fix the login bug' };

  it('names the project, the chat and the tool, nothing more', () => {
    const notice = noticeFor({ ...base, status: 'needs_permission', permission: { toolName: 'Bash', summary: 'rm -rf build && npm test', detail: 'secret', requestedAt: NOW, requestId: 'r1' } });
    // The key is when the prompt began and the tool call's own time or fingerprint, never the hub's request id.
    expect(notice).toEqual({ kind: 'needs', key: `permission:${NOW}:${NOW}`, title: 'Agent-widget needs you', body: 'Fix the login bug: wants to use Bash' });
    expect(JSON.stringify(notice)).not.toContain('npm');
    expect(noticeFor({ ...base, status: 'asking', question: { items: [], askedAt: NOW, requestId: 'q1', key: 'ask-1' } })).toMatchObject({ kind: 'question', key: `question:${NOW}:ask-1`, title: 'Agent-widget has a question' });
    expect(noticeFor({ ...base, status: 'idle', unread: true, statusSince: NOW })).toMatchObject({ kind: 'finished', title: 'Agent-widget finished', body: 'Fix the login bug: your turn' });
  });

  it('calls for nothing while working, once seen, answered or dismissed', () => {
    expect(noticeFor({ ...base, status: 'working' })).toBeUndefined();
    expect(noticeFor({ ...base, status: 'idle', unread: false })).toBeUndefined();
    expect(noticeFor({ ...base, status: 'needs_permission', permission: { toolName: 'Bash', summary: 'x', requestedAt: NOW, answeredWith: 'allow' } })).toBeUndefined();
    expect(noticeFor({ ...base, status: 'asking', question: { items: [], askedAt: NOW, answered: true } })).toBeUndefined();
    expect(noticeFor({ ...base, status: 'idle', unread: true, dismissed: true })).toBeUndefined();
  });

  it('strips invisible characters and clips long titles', () => {
    const notice = noticeFor({ ...base, title: `Fix${String.fromCharCode(0x202e)} the\nlogin ${'x'.repeat(100)}`, status: 'idle', unread: true });
    expect(notice!.body).not.toContain(String.fromCharCode(0x202e));
    expect(notice!.body).not.toContain('\n');
    expect(notice!.body.length).toBeLessThanOrEqual(80);
    expect(notice!.body).toContain('…');
  });
});

describe('sending notifications to phones', () => {
  let store: SessionStore;
  let devices: DeviceRegistry;
  let desk: PushDesk;
  let phone: ReturnType<typeof browser>;
  let deviceId: string;
  let sent: Array<{ url: string; headers: Record<string, string>; message: Record<string, unknown> }>;
  let reply: number;
  const logs: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    store = new SessionStore();
    devices = new DeviceRegistry(undefined);
    deviceId = pair(devices).id;
    phone = browser();
    sent = [];
    reply = 201;
    logs.length = 0;
    const fakeFetch = (async (url: string, init: RequestInit) => {
      const message = JSON.parse(browserDecrypt(Buffer.from(init.body as Uint8Array), phone.privateKey, phone.auth)) as Record<string, unknown>;
      sent.push({ url, headers: init.headers as Record<string, string>, message });
      return new Response(null, { status: reply });
    }) as unknown as typeof fetch;
    working(store);
    desk = new PushDesk({ store, devices, log: (m) => logs.push(m), fetch: fakeFetch });
    desk.start({ subject: 'https://agents.example.com', allowedEmails: [EMAIL], since: NOW - 60_000 });
    expect(desk.subscribe(deviceId, { subscription: phone.json })).toBe('ok');
    // The desktop shell has reported, and the user has been away for ten minutes.
    desk.setPresence({ idleSeconds: 600, locked: false });
  });

  /** A second notifier on its own store, subscribed for the paired phone, counting what it sends. */
  function another(): { desk: PushDesk; store: SessionStore; sends: () => number; begin: (start?: Partial<PushStart>) => void } {
    const own = new SessionStore();
    let count = 0;
    const counting = (async () => {
      count += 1;
      return new Response(null, { status: 201 });
    }) as unknown as typeof fetch;
    const other = new PushDesk({ store: own, devices, log: () => undefined, fetch: counting });
    other.subscribe(deviceId, { subscription: phone.json });
    const begin = (start: Partial<PushStart> = {}): void => other.start({ subject: 'https://agents.example.com', allowedEmails: [EMAIL], since: NOW - 60_000, ...start });
    return { desk: other, store: own, sends: () => count, begin };
  }
  afterEach(() => {
    desk.dispose();
    vi.useRealTimers();
  });

  it('announces a prompt that has waited a few seconds, once, with a link to the chat', async () => {
    blocked(store);
    await vi.advanceTimersByTimeAsync(3000);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(phone.json.endpoint);
    expect(sent[0]!.headers.urgency).toBe('high');
    expect(sent[0]!.message).toMatchObject({ kind: 'needs', title: 'demo needs you', body: 'Fix the login bug: wants to use Bash', tag: 'aw-s1', url: '/?open=s1', sessionId: 's1' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(1);
  });

  it('stays quiet when the agent moves on within a few seconds', async () => {
    blocked(store);
    await vi.advanceTimersByTimeAsync(2000);
    working(store);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sent).toHaveLength(0);
  });

  it('announces a new prompt in the same chat again', async () => {
    blocked(store, 's1', 'r1');
    await vi.advanceTimersByTimeAsync(6000);
    blocked(store, 's1', 'r2');
    await vi.advanceTimersByTimeAsync(6000);
    expect(sent.map((s) => s.message.kind)).toEqual(['needs', 'needs']);
  });

  it('keeps the phone quiet while the user is at the computer, and announces once they leave', async () => {
    desk.setPresence({ idleSeconds: 5, locked: false });
    blocked(store);
    await vi.advanceTimersByTimeAsync(10_000);
    desk.setPresence({ idleSeconds: 20, locked: false });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toHaveLength(0);
    // Locking the computer announces it at once.
    desk.setPresence({ idleSeconds: 0, locked: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(1);
  });

  it('counts the user as away after two idle minutes, or when the desktop shell stops reporting', async () => {
    desk.setPresence({ idleSeconds: 119, locked: false });
    expect(desk.atComputer(Date.now())).toBe(true);
    desk.setPresence({ idleSeconds: 120, locked: false });
    expect(desk.atComputer(Date.now())).toBe(false);
    desk.setPresence({ idleSeconds: 1, locked: false });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(desk.atComputer(Date.now())).toBe(false);
  });

  it('notifies at the computer too when the phone asked for it', async () => {
    desk.setOptions(deviceId, { atComputer: true });
    desk.setPresence({ idleSeconds: 1, locked: false });
    blocked(store);
    await vi.advanceTimersByTimeAsync(6000);
    expect(sent).toHaveLength(1);
  });

  it('announces finished chats unless the phone turned that off', async () => {
    finished(store);
    await vi.advanceTimersByTimeAsync(6000);
    expect(sent.map((s) => [s.message.kind, s.headers.urgency])).toEqual([['finished', 'normal']]);
    desk.setOptions(deviceId, { finished: false });
    working(store);
    finished(store);
    await vi.advanceTimersByTimeAsync(6000);
    expect(sent).toHaveLength(1);
  });

  it('does not announce what was already waiting before the hub started, but does a prompt that came while it started', async () => {
    const old = another();
    working(old.store, 'old');
    blocked(old.store, 'old');
    working(old.store, 'old-done');
    finished(old.store, 'old-done');
    old.begin({ since: Date.now() + 1 });
    old.desk.setPresence({ idleSeconds: 600, locked: false });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(old.sends()).toBe(0);
    old.desk.dispose();

    const starting = another();
    working(starting.store, 'new');
    blocked(starting.store, 'new');
    starting.begin({ since: Date.now() - 1000 });
    starting.desk.setPresence({ idleSeconds: 600, locked: false });
    await vi.advanceTimersByTimeAsync(6000);
    expect(starting.sends()).toBe(1);
    starting.desk.dispose();
  });

  it('waits for the desktop shell to report after the hub starts, instead of taking the user for away', async () => {
    const fresh = another();
    fresh.begin();
    working(fresh.store, 'x');
    blocked(fresh.store, 'x');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fresh.sends()).toBe(0);
    // No report at all within 45 seconds: the widget is not running, so the user is away.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fresh.sends()).toBe(1);
    fresh.desk.dispose();
  });

  it('sends one notification for one prompt, however often the hub holds it and lets it go', async () => {
    blocked(store, 's1', 'r1');
    await vi.advanceTimersByTimeAsync(6000);
    store.mutate('s1', (prev) => ({ ...prev!, permission: { ...prev!.permission!, requestId: undefined } }));
    await vi.advanceTimersByTimeAsync(6000);
    store.mutate('s1', (prev) => ({ ...prev!, permission: { ...prev!.permission!, requestId: 'r1-again' } }));
    await vi.advanceTimersByTimeAsync(6000);
    expect(sent).toHaveLength(1);
  });

  it('tries a failed delivery again, up to three times in all', async () => {
    reply = 503;
    blocked(store);
    await vi.advanceTimersByTimeAsync(6000);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(sent).toHaveLength(3);
    expect(logs.join('\n')).toContain('fcm.googleapis.com refused a notification (503)');
  });

  it('stops after a retry that worked', async () => {
    reply = 503;
    blocked(store);
    await vi.advanceTimersByTimeAsync(6000);
    reply = 201;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(sent).toHaveLength(2);
  });

  it('does not replay what was waiting before the phone subscribed, or finished before it asked for finished chats', async () => {
    desk.unsubscribe(deviceId);
    blocked(store);
    await vi.advanceTimersByTimeAsync(6000);
    desk.subscribe(deviceId, { subscription: phone.json, finished: false });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sent).toHaveLength(0);

    finished(store);
    await vi.advanceTimersByTimeAsync(6000);
    desk.setOptions(deviceId, { finished: true });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sent).toHaveLength(0);

    working(store);
    finished(store);
    await vi.advanceTimersByTimeAsync(6000);
    expect(sent.map((s) => s.message.kind)).toEqual(['finished']);
  });

  it('notifies only phones of accounts the phone door lets in', async () => {
    const elsewhere = another();
    elsewhere.begin({ allowedEmails: ['someone@else.example'] });
    expect(elsewhere.desk.count()).toBe(0);
    expect(await elsewhere.desk.test(deviceId)).toBe('none');
    elsewhere.desk.dispose();
  });

  it('sends nothing more once disposed', async () => {
    blocked(store);
    desk.dispose();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sent).toHaveLength(0);
  });

  it('refuses to follow a redirect from a push service', async () => {
    let options: RequestInit | undefined;
    const watching = new PushDesk({
      store,
      devices,
      log: () => undefined,
      fetch: (async (_url: string, init: RequestInit) => {
        options = init;
        return new Response(null, { status: 201 });
      }) as unknown as typeof fetch,
    });
    watching.start({ subject: 'https://agents.example.com', allowedEmails: [EMAIL], since: 0 });
    watching.subscribe(deviceId, { subscription: phone.json });
    expect(await watching.test(deviceId)).toBe('ok');
    expect(options?.redirect).toBe('error');
    watching.dispose();
  });

  it('removes a subscription the push service no longer knows', async () => {
    reply = 410;
    blocked(store);
    await vi.advanceTimersByTimeAsync(6000);
    expect(desk.status(deviceId).on).toBe(false);
    expect(logs.join('\n')).toContain('fcm.googleapis.com (410)');
    // The address is a secret: only its host is ever logged.
    expect(logs.join('\n')).not.toContain('abc123');
  });

  it('remembers a subscription the push service ended, so the phone can subscribe again with its old options', async () => {
    desk.setOptions(deviceId, { atComputer: true, finished: false });
    reply = 410;
    blocked(store);
    await vi.advanceTimersByTimeAsync(6000);
    const endedAt = Date.now() - 1000;
    expect(desk.status(deviceId)).toMatchObject({ on: false, atComputer: true, finished: false, endpointHash: undefined });
    expect(desk.status(deviceId).ended).toEqual({ at: expect.any(Number), endpointHash: endpointHash(phone.json.endpoint) });
    expect(desk.status(deviceId).ended!.at).toBeGreaterThanOrEqual(endedAt);

    // The ended subscription can receive nothing, so it is refused.
    expect(desk.subscribe(deviceId, { subscription: phone.json })).toEqual({ error: expect.stringContaining('ended') });
    expect(desk.count()).toBe(0);

    // A new one keeps the old options, and only what begins from now on is announced to it.
    reply = 201;
    phone = browser('https://fcm.googleapis.com/fcm/send/def456');
    expect(desk.subscribe(deviceId, { subscription: phone.json })).toBe('ok');
    expect(desk.status(deviceId)).toMatchObject({ on: true, atComputer: true, finished: false, ended: undefined });
    expect(logs.join('\n')).toContain('turned them on again');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sent).toHaveLength(1);
    blocked(store, 's1', 'r2');
    await vi.advanceTimersByTimeAsync(6000);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.url).toBe('https://fcm.googleapis.com/fcm/send/def456');
  });

  it('forgets an ended subscription once the phone turns notifications off or is unpaired', async () => {
    reply = 410;
    expect(await desk.test(deviceId)).toBe('gone');
    expect(desk.status(deviceId).ended).toBeDefined();
    expect(desk.unsubscribe(deviceId)).toBe(true);
    expect(desk.status(deviceId).ended).toBeUndefined();
    expect(desk.unsubscribe(deviceId)).toBe(false);

    phone = browser('https://fcm.googleapis.com/fcm/send/ghi789');
    expect(desk.subscribe(deviceId, { subscription: phone.json })).toBe('ok');
    expect(await desk.test(deviceId)).toBe('gone');
    expect(desk.status(deviceId).ended).toBeDefined();
    devices.forgetAll();
    expect(desk.status(deviceId).ended).toBeUndefined();
  });

  it('does not mark a subscription ended when the phone subscribed again while a message was on its way', async () => {
    let answer: (response: Response) => void = () => undefined;
    const slow = new PushDesk({ store, devices, log: () => undefined, fetch: (() => new Promise<Response>((resolve) => (answer = resolve))) as unknown as typeof fetch });
    slow.start({ subject: 'https://agents.example.com', allowedEmails: [EMAIL], since: 0 });
    slow.subscribe(deviceId, { subscription: phone.json });
    const result = slow.test(deviceId);
    slow.subscribe(deviceId, { subscription: browser('https://fcm.googleapis.com/fcm/send/new1').json });
    answer(new Response(null, { status: 410 }));
    expect(await result).toBe('gone');
    expect(slow.status(deviceId)).toMatchObject({ on: true, ended: undefined });
    slow.dispose();
  });

  it('stops notifying a phone once it is unpaired', async () => {
    devices.forgetAll();
    expect(desk.status(deviceId).on).toBe(false);
    blocked(store);
    await vi.advanceTimersByTimeAsync(6000);
    expect(sent).toHaveLength(0);
  });

  it('sends a test notification on request', async () => {
    expect(await desk.test(deviceId)).toBe('ok');
    expect(sent[0]!.message).toMatchObject({ kind: 'test', title: 'Notifications are on', url: '/' });
    desk.unsubscribe(deviceId);
    expect(await desk.test(deviceId)).toBe('none');
  });

  it('keeps one subscription per phone and per browser', () => {
    const second = pair(devices).id;
    expect(desk.subscribe(second, { subscription: phone.json, finished: false })).toBe('ok');
    expect(desk.count()).toBe(1);
    expect(desk.status(deviceId).on).toBe(false);
    expect(desk.status(second)).toMatchObject({ on: true, finished: false, atComputer: false });
    expect(desk.subscribe(second, { subscription: { endpoint: 'https://127.0.0.1/x', keys: phone.json.keys } })).toEqual({ error: expect.any(String) });
  });
});

describe('the saved key and subscriptions', () => {
  it('keeps the key and the subscriptions of paired phones, and drops them with a broken key', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-push-'));
    const file = path.join(dir, 'push.json');
    try {
      const store = new SessionStore();
      const devices = new DeviceRegistry(undefined);
      const id = pair(devices).id;
      const first = new PushDesk({ file, store, devices, log: () => undefined });
      const key = first.status(id).publicKey;
      first.subscribe(id, { subscription: browser().json, atComputer: true });
      if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);

      const again = new PushDesk({ file, store, devices, log: () => undefined });
      expect(again.status(id)).toMatchObject({ publicKey: key, on: true, atComputer: true, finished: true });
      // A phone that was unpaired while the hub was stopped loses its notifications.
      expect(new PushDesk({ file, store, devices: new DeviceRegistry(undefined), log: () => undefined }).count()).toBe(0);

      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      saved.vapid.privateKey = generateVapidKeys().privateKey;
      fs.writeFileSync(file, JSON.stringify(saved));
      const broken = new PushDesk({ file, store, devices, log: () => undefined });
      expect(broken.count()).toBe(0);
      expect(broken.status(id).publicKey).not.toBe(key);
      expect(readPushFile(path.join(dir, 'missing.json'))).toEqual({ subscriptions: [], ended: [] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps an ended subscription across a restart, without its address', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-push-'));
    const file = path.join(dir, 'push.json');
    try {
      const store = new SessionStore();
      const devices = new DeviceRegistry(undefined);
      const id = pair(devices).id;
      const first = new PushDesk({ file, store, devices, log: () => undefined, fetch: (async () => new Response(null, { status: 410 })) as unknown as typeof fetch });
      first.start({ subject: 'https://agents.example.com', allowedEmails: [EMAIL], since: 0 });
      const phone = browser();
      first.subscribe(id, { subscription: phone.json, atComputer: true });
      expect(await first.test(id)).toBe('gone');
      first.dispose();
      expect(fs.readFileSync(file, 'utf8')).not.toContain('abc123');

      const again = new PushDesk({ file, store, devices, log: () => undefined });
      expect(again.status(id)).toMatchObject({ on: false, atComputer: true, ended: { endpointHash: endpointHash(phone.json.endpoint) } });
      // A phone unpaired while the hub was stopped is forgotten here too.
      expect(new PushDesk({ file, store, devices: new DeviceRegistry(undefined), log: () => undefined }).status(id).ended).toBeUndefined();

      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      saved.ended.push({ deviceId: 'x', at: 1, endpointHash: 'not-a-hash' }, { deviceId: 7, at: 1, endpointHash: '0123456789abcdef' });
      fs.writeFileSync(file, JSON.stringify(saved));
      expect(readPushFile(file).ended).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('notification routes', () => {
  let dir: string;
  let store: SessionStore;
  let devices: DeviceRegistry;
  let push: PushDesk;
  let hub: HubServer;
  let door: RemoteDoor;
  let auditFile: string;
  let pushReply: number;
  const LOCAL = 'l'.repeat(48);
  const signedIn = { 'cf-access-jwt-assertion': 'checked-by-the-stub' };
  const fromPage = { origin: 'https://agents.example.com', 'content-type': 'application/json' };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-push-door-'));
    auditFile = path.join(dir, 'remote.log');
    fs.mkdirSync(path.join(dir, 'ui'));
    fs.writeFileSync(path.join(dir, 'ui', 'index.html'), '<!doctype html><title>Agent Widget</title>');
    fs.writeFileSync(path.join(dir, 'ui', 'manifest.webmanifest'), '{"name":"Agent Widget"}');
    store = new SessionStore();
    devices = new DeviceRegistry(undefined);
    pushReply = 201;
    push = new PushDesk({ store, devices, log: () => undefined, fetch: (async () => new Response(null, { status: pushReply })) as unknown as typeof fetch });
    hub = new HubServer({ config: { port: 0, token: LOCAL }, store, claude: new ClaudeSource(store, Date.now, dir), version: 'test', uiDir: path.join(dir, 'ui'), log: () => undefined, onShutdown: () => undefined, devices, settings: new SettingsStore(), push });
    await hub.listen();
    const identity = { email: EMAIL, subject: 'user-1', expiresAt: Date.now() + 3_600_000 };
    door = new RemoteDoor({ settings: { port: 0, hostname: 'agents.example.com', teamDomain: 'testteam.cloudflareaccess.com', audience: 'a'.repeat(64), allowedEmails: [EMAIL] }, hub, devices, access: { verify: async (t) => (t ? identity : undefined) }, auditFile, log: () => undefined });
    await door.listen();
    push.start({ subject: 'https://agents.example.com', allowedEmails: [EMAIL], since: 0 });
  });
  afterEach(async () => {
    push.dispose();
    await door.close();
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('lets a paired phone turn its notifications on, change them, test them and turn them off', async () => {
    const { key } = pair(devices);
    const auth = { ...signedIn, ...fromPage, cookie: `__Host-aw_device=${key}` };
    const before = JSON.parse((await request(door.port(), 'GET', '/api/push', auth)).text);
    expect(before).toMatchObject({ on: false, finished: true, atComputer: false });
    expect(Buffer.from(before.publicKey, 'base64url')).toHaveLength(65);

    const subscription = browser().json;
    const on = await request(door.port(), 'POST', '/api/push', auth, JSON.stringify({ subscription, finished: false }));
    expect(on.status).toBe(200);
    expect(JSON.parse(on.text)).toMatchObject({ on: true, finished: false, endpointHash: crypto.createHash('sha256').update(subscription.endpoint).digest('hex').slice(0, 16) });
    expect(JSON.parse((await request(door.port(), 'POST', '/api/push', auth, JSON.stringify({ atComputer: true }))).text)).toMatchObject({ on: true, atComputer: true });
    expect((await request(door.port(), 'POST', '/api/push/test', auth)).status).toBe(200);
    expect((await request(door.port(), 'DELETE', '/api/push', auth)).status).toBe(200);
    expect(push.count()).toBe(0);
    expect((await request(door.port(), 'POST', '/api/push/test', auth)).status).toBe(409);

    const audit = fs.readFileSync(auditFile, 'utf8');
    expect(audit).toContain('POST /api/push (notifications on)\t200');
    expect(audit).toContain('POST /api/push/test (test notification)\t200');
    expect(audit).toContain('DELETE /api/push (notifications off)\t200');
    // The subscription address is a secret and never written down.
    expect(audit).not.toContain('abc123');
  });

  it('tells the page when the push service ended its subscription, and takes a new one', async () => {
    const { key } = pair(devices);
    const auth = { ...signedIn, ...fromPage, cookie: `__Host-aw_device=${key}` };
    const first = browser().json;
    expect((await request(door.port(), 'POST', '/api/push', auth, JSON.stringify({ subscription: first, atComputer: true }))).status).toBe(200);
    pushReply = 410;
    const gone = await request(door.port(), 'POST', '/api/push/test', auth);
    expect(gone.status).toBe(502);
    // The page checks its subscription again on `gone`, and only waits on `failed`.
    expect(JSON.parse(gone.text)).toMatchObject({ ok: false, reason: 'gone' });

    const status = JSON.parse((await request(door.port(), 'GET', '/api/push', auth)).text);
    expect(status).toMatchObject({ on: false, atComputer: true, ended: { endpointHash: crypto.createHash('sha256').update(first.endpoint).digest('hex').slice(0, 16) } });
    expect((await request(door.port(), 'POST', '/api/push', auth, JSON.stringify({ subscription: first }))).status).toBe(400);
    pushReply = 201;
    const again = await request(door.port(), 'POST', '/api/push', auth, JSON.stringify({ subscription: browser('https://fcm.googleapis.com/fcm/send/renewed').json }));
    expect(JSON.parse(again.text)).toMatchObject({ on: true, atComputer: true });
    expect(JSON.parse(again.text).ended).toBeUndefined();

    const audit = fs.readFileSync(auditFile, 'utf8');
    expect(audit).toContain('POST /api/push/test (test notification (gone))\t502');
    expect(audit).toContain('POST /api/push (notifications refused)\t400');
    expect(audit).toContain('POST /api/push (notifications on again)\t200');
    expect(audit).not.toContain('renewed');
  });

  it('refuses a subscription to an unknown push service', async () => {
    const { key } = pair(devices);
    const auth = { ...signedIn, ...fromPage, cookie: `__Host-aw_device=${key}` };
    const answer = await request(door.port(), 'POST', '/api/push', auth, JSON.stringify({ subscription: browser('https://evil.example/push').json }));
    expect(answer.status).toBe(400);
    expect(push.count()).toBe(0);
  });

  it('keeps notifications from unpaired phones, other pages, and the computer', async () => {
    expect((await request(door.port(), 'GET', '/api/push', signedIn)).status).toBe(401);
    const { key } = pair(devices);
    const cookie = `__Host-aw_device=${key}`;
    expect((await request(door.port(), 'POST', '/api/push', { ...signedIn, cookie, origin: 'https://evil.example', 'content-type': 'application/json' }, JSON.stringify({ subscription: browser().json }))).status).toBe(403);
    // The presence report is the desktop shell's alone.
    expect((await request(door.port(), 'POST', '/api/presence', { ...signedIn, ...fromPage, cookie }, '{"idleSeconds":999,"locked":true}')).status).toBe(404);
    const local = { 'x-agent-widget-token': LOCAL, host: '127.0.0.1' };
    expect((await request(hub.port(), 'GET', '/api/push', local)).status).toBe(404);
    expect((await request(hub.port(), 'POST', '/api/presence', { ...local, 'content-type': 'application/json' }, '{"idleSeconds":3,"locked":false}')).status).toBe(200);
    expect((await request(hub.port(), 'POST', '/api/presence', { ...local, 'content-type': 'application/json' }, '{"idleSeconds":"x"}')).status).toBe(400);
    expect(push.atComputer(Date.now())).toBe(true);
  });

  it('serves the app manifest before pairing, with its own type', async () => {
    const manifest = await request(door.port(), 'GET', '/manifest.webmanifest', signedIn);
    expect(manifest.status).toBe(200);
    expect(manifest.headers['content-type']).toBe('application/manifest+json; charset=utf-8');
  });
});

function request(port: number, method: string, pathname: string, headers: Record<string, string> = {}, body?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers: { host: 'agents.example.com', ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        text += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
