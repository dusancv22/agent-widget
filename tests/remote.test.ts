import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { phoneMayAllow } from '../src/hub/claude/permissions';
import { ClaudeSource } from '../src/hub/claude/source';
import { HubServer } from '../src/hub/server';
import { SettingsStore } from '../src/hub/settings';
import { SessionStore } from '../src/hub/store';
import { type AccessIdentity, type AccessKey, AccessVerifier, verifyAccessToken } from '../src/hub/remote/access';
import { parseRemoteSettings } from '../src/hub/remote/config';
import { DeviceRegistry, deviceName, readDevices } from '../src/hub/remote/devices';
import { RemoteDoor } from '../src/hub/remote/door';
import { newSession } from '../src/hub/session';

const NOW = Date.parse('2026-11-22T19:00:00Z');
const TEAM = 'testteam.cloudflareaccess.com';
const AUD = 'a'.repeat(64);
const SETTINGS = { teamDomain: TEAM, audience: AUD };
const EMAIL = 'owner@example.com';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const JWK = { ...(publicKey.export({ format: 'jwk' }) as AccessKey), kid: 'key-1' };
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

/** A Cloudflare Access style token, signed with the test key unless told otherwise. */
function token(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}, key: crypto.KeyObject = privateKey): string {
  const head = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'key-1', typ: 'JWT', ...header })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ aud: [AUD], iss: `https://${TEAM}`, email: EMAIL, sub: 'user-1', iat: NOW / 1000 - 10, exp: NOW / 1000 + 3600, ...claims })).toString('base64url');
  const signature = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url');
  return `${head}.${body}.${signature}`;
}

describe('checking the Cloudflare Access login', () => {
  it('accepts a token signed with the team key for this application', () => {
    expect(verifyAccessToken(token(), [JWK], SETTINGS, NOW)).toEqual({ email: EMAIL, subject: 'user-1', expiresAt: NOW + 3_600_000 });
    expect(verifyAccessToken(token({ aud: AUD, email: 'Owner@Example.com' }), [JWK], SETTINGS, NOW)?.email).toBe(EMAIL);
  });

  it('refuses tokens that are forged, expired, for another app or team, or without a person', () => {
    const bad = [
      token({}, {}, other.privateKey), // signed with another key
      token({ exp: NOW / 1000 - 120 }), // expired
      token({ nbf: NOW / 1000 + 600 }), // not valid yet
      token({ aud: ['another-app'] }), // another application
      token({ iss: 'https://otherteam.cloudflareaccess.com' }), // another team
      token({ email: undefined }), // a service token has no email
      token({ email: 'not an email' }),
      token({}, { alg: 'HS256' }), // another method
      token({}, { kid: 'unknown' }), // a key that is not known
      `${token().split('.').slice(0, 2).join('.')}.`, // no signature
      'abc',
      '',
    ];
    for (const t of bad) expect(verifyAccessToken(t, [JWK], SETTINGS, NOW)).toBeUndefined();
    const [h, , s] = token().split('.');
    const changed = Buffer.from(JSON.stringify({ aud: [AUD], iss: `https://${TEAM}`, email: 'attacker@example.com', exp: NOW / 1000 + 60 })).toString('base64url');
    expect(verifyAccessToken(`${h}.${changed}.${s}`, [JWK], SETTINGS, NOW)).toBeUndefined();
    const none = `${Buffer.from('{"alg":"none","kid":"key-1"}').toString('base64url')}.${token().split('.')[1]}.`;
    expect(verifyAccessToken(none, [JWK], SETTINGS, NOW)).toBeUndefined();
  });

  it('fetches the team keys without following redirects, and again when a token names a new key', async () => {
    const calls: Array<{ url: string; redirect?: string }> = [];
    let keys = [{ ...JWK, kid: 'old' }];
    const fetchImpl = (async (url: string, init: { redirect?: string }) => {
      calls.push({ url, redirect: init.redirect });
      return new Response(JSON.stringify({ keys }), { status: 200 });
    }) as unknown as typeof fetch;
    let now = NOW;
    const verifier = new AccessVerifier(SETTINGS, fetchImpl, () => now);
    expect(await verifier.verify(token())).toBeUndefined();
    expect(calls[0]).toEqual({ url: `https://${TEAM}/cdn-cgi/access/certs`, redirect: 'error' });
    keys = [JWK];
    now += 61_000;
    expect((await verifier.verify(token()))?.email).toBe(EMAIL);
    expect(calls).toHaveLength(2);
    expect(await verifier.verify(undefined)).toBeUndefined();
  });
});

describe('the phone door settings', () => {
  const good = { enabled: true, hostname: 'Agents.Example.com', teamDomain: TEAM, audience: AUD, allowedEmails: ['Owner@Example.com'] };

  it('opens only when enabled, every value is valid, and someone is allowed', () => {
    expect(parseRemoteSettings(JSON.stringify(good)).settings).toEqual({ port: 47616, hostname: 'agents.example.com', teamDomain: TEAM, audience: AUD, allowedEmails: [EMAIL] });
    expect(parseRemoteSettings(JSON.stringify({ ...good, enabled: false })).problem).toMatch(/off/);
    expect(parseRemoteSettings(JSON.stringify({ ...good, hostname: 'localhost' })).problem).toMatch(/hostname/);
    expect(parseRemoteSettings(JSON.stringify({ ...good, teamDomain: 'evil.example.com' })).problem).toMatch(/teamDomain/);
    expect(parseRemoteSettings(JSON.stringify({ ...good, audience: 'x' })).problem).toMatch(/audience/);
    expect(parseRemoteSettings(JSON.stringify({ ...good, port: 47615 })).problem).toMatch(/port/);
    expect(parseRemoteSettings('{').problem).toMatch(/JSON/);
  });

  it('accepts ordinary addresses, whatever letters they contain', () => {
    // A damaged pattern once refused every address with the letter "s" in it.
    const emails = ['dusan@howtorhino.com', 'first.last+tag@sub.example.co.uk', 'Sam.Smith@Example.org'];
    expect(parseRemoteSettings(JSON.stringify({ ...good, allowedEmails: emails })).settings?.allowedEmails).toEqual(emails.map((e) => e.toLowerCase()));
  });

  it('stays closed without a list of allowed accounts, or with a broken entry in it', () => {
    for (const allowedEmails of [undefined, [], ['not-an-email'], [EMAIL, 'typo@'], 'owner@example.com']) {
      expect(parseRemoteSettings(JSON.stringify({ ...good, allowedEmails })).problem).toMatch(/allowedEmails/);
    }
  });
});

describe('pairing phones', () => {
  it('pairs a phone that types the code shown on the computer, once', () => {
    let now = NOW;
    const registry = new DeviceRegistry(undefined, () => now);
    const announced: number[] = [];
    registry.on('pairing', (list) => announced.push(list.length));
    const request = registry.startPairing(EMAIL, 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/130.0 Mobile Safari/537.36')!;
    // The phone gets an id and a secret, never the code.
    expect(Object.keys(request).sort()).toEqual(['id', 'secret']);
    const [pending] = registry.pending();
    expect(pending).toMatchObject({ id: request.id, email: EMAIL, device: 'Android phone, Chrome' });
    expect(pending!.code).toMatch(/^\d{3} \d{3}$/);
    expect(registry.status(request.id, request.secret, EMAIL)).toBe('waiting');
    expect(registry.status(request.id, 'wrong secret', EMAIL)).toBe('gone');
    expect(registry.confirm(request.id, request.secret, 'someone@else.com', pending!.code)).toEqual({ state: 'gone' });

    const result = registry.confirm(request.id, request.secret, EMAIL, pending!.code.replace(' ', ''));
    expect(result.state).toBe('paired');
    const key = (result as { key: string }).key;
    expect(registry.confirm(request.id, request.secret, EMAIL, pending!.code)).toEqual({ state: 'gone' });
    expect(registry.check(key, EMAIL)?.name).toBe('Android phone, Chrome');
    expect(registry.check(key, 'someone@else.com')).toBeUndefined();
    expect(announced).toEqual([1, 0]);
    now += 181 * 24 * 60 * 60 * 1000;
    expect(registry.check(key, EMAIL)).toBeUndefined();
  });

  it('ends a request after three wrong codes, and on refusal or expiry', () => {
    let now = NOW;
    const registry = new DeviceRegistry(undefined, () => now);
    const guessed = registry.startPairing(EMAIL, undefined)!;
    const code = registry.pending()[0]!.code.replace(' ', '');
    const wrongCode = (n: number): string => String((Number(code) + n) % 1_000_000).padStart(6, '0');
    expect(registry.confirm(guessed.id, guessed.secret, EMAIL, wrongCode(1))).toEqual({ state: 'wrong', triesLeft: 2 });
    expect(registry.confirm(guessed.id, guessed.secret, EMAIL, wrongCode(2))).toEqual({ state: 'wrong', triesLeft: 1 });
    expect(registry.confirm(guessed.id, guessed.secret, EMAIL, wrongCode(3))).toEqual({ state: 'gone' });
    expect(registry.pending()).toEqual([]);

    const refused = registry.startPairing(EMAIL, undefined)!;
    expect(registry.refuse(refused.id)).toBe(true);
    expect(registry.status(refused.id, refused.secret, EMAIL)).toBe('refused');

    const late = registry.startPairing(EMAIL, undefined)!;
    now += 5 * 60 * 1000 + 1;
    expect(registry.status(late.id, late.secret, EMAIL)).toBe('gone');
    expect(deviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile Safari/604.1')).toBe('iPhone, Safari');
  });

  it('keeps one waiting request per account and ten an hour, so one account cannot lock out another', () => {
    let now = NOW;
    const registry = new DeviceRegistry(undefined, () => now);
    const first = registry.startPairing(EMAIL, undefined)!;
    const second = registry.startPairing(EMAIL, undefined)!;
    expect(registry.pending().map((p) => p.id)).toEqual([second.id]);
    expect(registry.status(first.id, first.secret, EMAIL)).toBe('gone');
    expect(registry.startPairing('other@example.com', undefined)).toBeDefined();
    for (let i = 0; i < 8; i += 1) expect(registry.startPairing(EMAIL, undefined)).toBeDefined();
    expect(registry.startPairing(EMAIL, undefined)).toBeUndefined();
    now += 60 * 60 * 1000 + 1;
    expect(registry.startPairing(EMAIL, undefined)).toBeDefined();
  });

  it('keeps paired phones on disk as fingerprints only, and announces unpairing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-devices-'));
    const file = path.join(dir, 'devices.json');
    const registry = new DeviceRegistry(file, () => NOW);
    const request = registry.startPairing(EMAIL, undefined)!;
    const { key, device } = registry.confirm(request.id, request.secret, EMAIL, registry.pending()[0]!.code) as { key: string; device: { id: string } };
    expect(fs.readFileSync(file, 'utf8')).not.toContain(key);
    expect(readDevices(file)).toHaveLength(1);
    expect(new DeviceRegistry(file, () => NOW).check(key, EMAIL)).toBeDefined();
    const revoked: string[][] = [];
    registry.on('revoked', (ids) => revoked.push(ids));
    expect(registry.forgetAll()).toBe(1);
    expect(revoked).toEqual([[device.id]]);
    expect(new DeviceRegistry(file, () => NOW).check(key, EMAIL)).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('what a phone may allow', () => {
  it('allows short, fully shown commands and reads, nothing else', () => {
    expect(phoneMayAllow('Bash', { command: 'npm test' }, 'Bash: npm test')).toBe(true);
    expect(phoneMayAllow('Read', { file_path: 'C:\\a.md' }, 'Read: C:\\a.md')).toBe(true);
    expect(phoneMayAllow('Bash', { command: 'x'.repeat(500) }, `Bash: ${'x'.repeat(233)}…`)).toBe(false);
    expect(phoneMayAllow('Edit', { file_path: 'a.ts', old_string: 'a', new_string: 'b' }, 'Edit: a.ts')).toBe(false);
    expect(phoneMayAllow('Write', { file_path: 'a.ts', content: 'x' }, 'Write: a.ts')).toBe(false);
    expect(phoneMayAllow('mcp__gmail__send', { to: 'x' }, 'MCP: send')).toBe(false);
    expect(phoneMayAllow('Agent', { prompt: 'x' }, 'Agent: x')).toBe(false);
    expect(phoneMayAllow('Bash', { command: 'echo {} > C:\\Users\\me\\.claude\\settings.json' }, 'Bash: echo {} > C:\\Users\\me\\.claude\\settings.json')).toBe(false);
    expect(phoneMayAllow('Bash', { command: 'claude --dangerously-skip-permissions' }, 'Bash: claude --dangerously-skip-permissions')).toBe(false);
  });
});

/** A raw request, so the Host header can be set exactly as the tunnel sends it. */
function request(port: number, method: string, pathname: string, headers: Record<string, string> = {}, body?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers: { host: 'agents.example.com', ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        text += chunk;
        if (res.headers['content-type']?.startsWith('text/event-stream') && text.includes('\n\n')) req.destroy();
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
      res.on('close', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/** Opens an event stream and reports its text and when the hub closed it. */
function openStream(port: number, headers: Record<string, string>): Promise<{ text: () => string; closed: Promise<void> }> {
  return new Promise((resolve, reject) => {
    let text = '';
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: '/api/events', headers: { host: 'agents.example.com', ...headers } }, (res) => {
      res.setEncoding('utf8');
      const closed = new Promise<void>((done) => res.on('close', () => done()));
      res.on('data', (chunk: string) => {
        text += chunk;
      });
      resolve({ text: () => text, closed });
    });
    req.on('error', reject);
    req.end();
  });
}

const closesWithin = (p: Promise<void>, ms: number): Promise<boolean> => Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);

describe('the phone door', () => {
  let dir: string;
  let store: SessionStore;
  let devices: DeviceRegistry;
  let settings: SettingsStore;
  let hub: HubServer;
  let door: RemoteDoor;
  let auditFile: string;
  /** What the stubbed Access check returns for the next requests. */
  let identity: AccessIdentity | undefined;
  const LOCAL = 'l'.repeat(48);
  const signedIn = { 'cf-access-jwt-assertion': 'checked-by-the-stub' };
  const fromPage = { origin: 'https://agents.example.com', 'content-type': 'application/json' };
  const doorSettings = { port: 0, hostname: 'agents.example.com', ...SETTINGS, allowedEmails: [EMAIL] };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-door-'));
    auditFile = path.join(dir, 'remote.log');
    fs.mkdirSync(path.join(dir, 'ui'));
    fs.writeFileSync(path.join(dir, 'ui', 'index.html'), '<!doctype html><title>Agent Widget</title>');
    store = new SessionStore();
    store.mutate('s1', () => ({ ...newSession('s1', 'claude-code', 'C:\\work\\demo', NOW), title: 'Demo chat' }));
    devices = new DeviceRegistry(undefined);
    settings = new SettingsStore();
    hub = new HubServer({ config: { port: 0, token: LOCAL }, store, claude: new ClaudeSource(store, Date.now, dir), version: 'test', uiDir: path.join(dir, 'ui'), log: () => undefined, onShutdown: () => undefined, devices, settings });
    await hub.listen();
    identity = { email: EMAIL, subject: 'user-1', expiresAt: Date.now() + 3_600_000 };
    door = new RemoteDoor({ settings: doorSettings, hub, devices, access: { verify: async (t) => (t ? identity : undefined) }, auditFile, log: () => undefined });
    await door.listen();
  });
  afterEach(async () => {
    await door.close();
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function startPairing(): Promise<string> {
    const started = await request(door.port(), 'POST', '/api/pair/start', { ...signedIn, ...fromPage });
    expect(JSON.parse(started.text)).toEqual({ paired: false, waiting: true });
    const pairingCookie = String(started.headers['set-cookie']?.[0]).split(';')[0]!;
    expect(pairingCookie.startsWith('__Host-aw_pairing=')).toBe(true);
    return pairingCookie;
  }

  async function codeOnComputer(): Promise<string> {
    const local = await (await fetch(`http://127.0.0.1:${hub.port()}/api/state`, { headers: { 'x-agent-widget-token': LOCAL } })).json();
    return local.pairing[0].code as string;
  }

  /** Pairs a phone by typing the code the computer shows, and returns its cookie. */
  async function pairPhone(): Promise<string> {
    const pairingCookie = await startPairing();
    const code = await codeOnComputer();
    const confirmed = await request(door.port(), 'POST', '/api/pair/confirm', { ...signedIn, ...fromPage, cookie: pairingCookie }, JSON.stringify({ code }));
    expect(JSON.parse(confirmed.text)).toEqual({ paired: true });
    const deviceCookie = confirmed.headers['set-cookie']!.find((c) => c.startsWith('__Host-aw_device='))!;
    expect(deviceCookie).toMatch(/Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=Strict/);
    return deviceCookie.split(';')[0]!;
  }

  it('refuses the wrong address, anyone not signed in, and accounts not on the list', async () => {
    expect((await request(door.port(), 'GET', '/api/state', { ...signedIn, host: 'evil.example.com' })).status).toBe(403);
    expect((await request(door.port(), 'GET', '/api/state', { ...signedIn, host: 'agents.example.com:47616' })).status).toBe(403);
    expect((await request(door.port(), 'GET', '/api/pair/status', { ...signedIn, host: 'agents.example.com:443' })).status).toBe(200);
    expect((await request(door.port(), 'GET', '/')).status).toBe(403);
    expect((await request(door.port(), 'GET', '/api/state', { 'x-agent-widget-token': LOCAL, cookie: `aw_token=${LOCAL}` })).status).toBe(403);
    identity = { email: 'stranger@example.com', subject: 'x', expiresAt: Date.now() + 60_000 };
    expect((await request(door.port(), 'POST', '/api/pair/start', { ...signedIn, ...fromPage })).status).toBe(403);
    expect(devices.pending()).toEqual([]);
    expect(fs.readFileSync(auditFile, 'utf8')).toContain('stranger@example.com\t-\trefused: account not on the list');
  });

  it('refuses to start without checked settings', () => {
    const access = { verify: async () => undefined };
    expect(() => new RemoteDoor({ settings: { ...doorSettings, hostname: '' }, hub, devices, access, log: () => undefined })).toThrow();
    expect(() => new RemoteDoor({ settings: { ...doorSettings, allowedEmails: [] }, hub, devices, access, log: () => undefined })).toThrow();
  });

  it('serves the page to a signed-in phone, but no data until it is paired', async () => {
    expect((await request(door.port(), 'GET', '/', signedIn)).status).toBe(200);
    expect((await request(door.port(), 'GET', '/api/state', signedIn)).status).toBe(401);
    expect(JSON.parse((await request(door.port(), 'GET', '/api/pair/status', signedIn)).text)).toEqual({ paired: false });
  });

  it('does not pair with a wrong code', async () => {
    const pairingCookie = await startPairing();
    const code = (await codeOnComputer()).replace(' ', '');
    const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
    const answer = await request(door.port(), 'POST', '/api/pair/confirm', { ...signedIn, ...fromPage, cookie: pairingCookie }, JSON.stringify({ code: wrong }));
    expect(JSON.parse(answer.text)).toEqual({ paired: false, waiting: true, wrong: true, triesLeft: 2 });
    expect(answer.headers['set-cookie']).toBeUndefined();
    expect(fs.readFileSync(auditFile, 'utf8')).toContain('typed a wrong pairing code, 2 tries left');
  });

  it('pairs with the code shown on the computer, then lets the phone read and act, and records it', async () => {
    const phone = await pairPhone();
    const state = JSON.parse((await request(door.port(), 'GET', '/api/state', { ...signedIn, cookie: phone })).text);
    expect(state.sessions[0].title).toBe('Demo chat');
    expect(state.screen).toBe('phone');
    expect(state.pairing).toBeUndefined();
    // Loading the page renews the phone's cookie with its own key.
    const status = await request(door.port(), 'GET', '/api/pair/status', { ...signedIn, cookie: phone });
    expect(status.headers['set-cookie']?.[0]?.startsWith(`${phone};`)).toBe(true);

    expect((await request(door.port(), 'POST', '/api/sessions/s1/dismiss', { ...signedIn, ...fromPage, cookie: phone })).status).toBe(200);
    const audit = fs.readFileSync(auditFile, 'utf8');
    expect(audit).toMatch(/owner@example\.com\tDevice \[[0-9a-f]{8}\]\tPOST \/api\/sessions\/s1\/dismiss\t200/);
    expect(audit).toMatch(/owner@example\.com\tDevice \[[0-9a-f]{8}\]\tpaired\t200/);
  });

  it('only lets a paired phone use its short list of routes', async () => {
    const phone = await pairPhone();
    const auth = { ...signedIn, ...fromPage, cookie: phone };
    for (const [method, pathname] of [
      ['POST', '/api/shutdown'],
      ['GET', '/api/stats'],
      ['GET', '/api/devices'],
      ['POST', '/api/devices/forget-all'],
      ['POST', `/api/pairing/${crypto.randomUUID()}/refuse`],
      ['POST', '/hooks/claude'],
      ['GET', '/hooks/claude'],
    ] as const) {
      const answer = await request(door.port(), method, pathname, auth, method === 'POST' ? '{}' : undefined);
      expect(`${method} ${pathname} ${answer.status}`).toBe(`${method} ${pathname} 404`);
    }
  });

  it('lets a phone switch answering off, but not on', async () => {
    const phone = await pairPhone();
    const auth = { ...signedIn, ...fromPage, cookie: phone };
    settings.update({ answerPrompts: true });
    expect((await request(door.port(), 'POST', '/api/settings', auth, JSON.stringify({ answerPrompts: false }))).status).toBe(200);
    expect(settings.get().answerPrompts).toBe(false);
    expect((await request(door.port(), 'POST', '/api/settings', auth, JSON.stringify({ answerPrompts: true }))).status).toBe(403);
    expect(settings.get().answerPrompts).toBe(false);
    expect(fs.readFileSync(auditFile, 'utf8')).toContain('POST /api/settings (answering off)\t200');
  });

  it('refuses changes from other sites, and too many of them', async () => {
    const phone = await pairPhone();
    expect((await request(door.port(), 'POST', '/api/sessions/s1/seen', { ...signedIn, cookie: phone })).status).toBe(403);
    expect((await request(door.port(), 'POST', '/api/sessions/s1/seen', { ...signedIn, cookie: phone, origin: 'https://evil.example.com' })).status).toBe(403);
    let last = 0;
    for (let i = 0; i < 62; i += 1) last = (await request(door.port(), 'POST', '/api/sessions/s1/seen', { ...signedIn, ...fromPage, cookie: phone })).status;
    expect(last).toBe(429);
    expect(fs.readFileSync(auditFile, 'utf8')).toContain('refused: too many changes');
  });

  it("closes a phone's live stream the moment it is unpaired", async () => {
    const phone = await pairPhone();
    const stream = await openStream(door.port(), { ...signedIn, cookie: phone });
    await new Promise((r) => setTimeout(r, 100));
    expect(stream.text()).toContain('"type":"snapshot"');
    devices.forgetAll();
    expect(await closesWithin(stream.closed, 1000)).toBe(true);
    expect((await request(door.port(), 'GET', '/api/state', { ...signedIn, cookie: phone })).status).toBe(401);
  });

  it("ends a phone's live stream when its login runs out, and keeps a few streams per phone", async () => {
    const phone = await pairPhone();
    identity = { email: EMAIL, subject: 'user-1', expiresAt: Date.now() + 1200 };
    const short = await openStream(door.port(), { ...signedIn, cookie: phone });
    expect(await closesWithin(short.closed, 3000)).toBe(true);

    identity = { email: EMAIL, subject: 'user-1', expiresAt: Date.now() + 3_600_000 };
    const streams = [];
    for (let i = 0; i < 5; i += 1) streams.push(await openStream(door.port(), { ...signedIn, cookie: phone }));
    expect(await closesWithin(streams[0]!.closed, 1000)).toBe(true);
    expect(await closesWithin(streams[4]!.closed, 200)).toBe(false);
  });

  it('keeps pairing requests, and refusing them, on the computer', async () => {
    await startPairing();
    const local = await (await fetch(`http://127.0.0.1:${hub.port()}/api/state`, { headers: { 'x-agent-widget-token': LOCAL } })).json();
    expect(local.pairing).toHaveLength(1);
    expect(local.screen).toBe('computer');
    expect(JSON.stringify(local.pairing)).not.toContain('secret');
    const refused = await fetch(`http://127.0.0.1:${hub.port()}/api/pairing/${local.pairing[0].id}/refuse`, { method: 'POST', headers: { 'x-agent-widget-token': LOCAL } });
    expect(refused.status).toBe(200);
    expect(devices.pending()).toEqual([]);
    // There is no approve route: pairing needs the code.
    const approve = await fetch(`http://127.0.0.1:${hub.port()}/api/pairing/${crypto.randomUUID()}/approve`, { method: 'POST', headers: { 'x-agent-widget-token': LOCAL } });
    expect(approve.status).toBe(404);
  });
});
