import fs from 'node:fs';
import http from 'node:http';
import type { HubServer } from '../server';
import { ACCESS_HEADER, type AccessIdentity } from './access';
import type { RemoteSettings } from './config';
import { DEVICE_COOKIE, DEVICE_MAX_IDLE_MS, type DeviceRegistry, PAIRING_COOKIE, type PairedDevice } from './devices';

/**
 * The phone door: a second, separate listener that only the Cloudflare Tunnel connects to.
 *
 * The widget keeps using the hub's own port with its token. This door has none of that. Every
 * request must pass, in this order:
 *
 * 1. the right address: the `Host` must be exactly the configured public hostname;
 * 2. a valid Cloudflare Access login, checked with Cloudflare's public keys, not just trusted;
 * 3. an account on the hub's own list (`allowedEmails`), whatever the Access policy allows;
 * 4. for changes, the page's own origin, and no more than 60 a minute;
 * 5. for anything but the page's files and pairing itself, a paired phone: a device key that
 *    belongs to that account (see devices.ts for how pairing proves the phone can see the
 *    computer's screen).
 *
 * What a paired phone can then do is a short list: read the state and its live updates, answer
 * a prompt or a question, dismiss or mark a chat as seen, switch answering prompts off, read a
 * chat's thread and the project list, start, write to and stop the hub's own chats, and turn its
 * own notifications on and off (push.ts). While answering is off it answers nothing and cannot
 * start or write to chats; it can still stop them.
 * Hook events, statistics, stopping the hub, the paired-phone list and refusing pairings are not
 * reachable here, and the hub refuses them for the door a second time. A phone may not allow a
 * prompt it could not see in full (see phoneMayAllow in permissions.ts). Every change and every
 * refusal is written to the remote log with who made it.
 */

/** Routes a paired phone may use, besides the page's files and pairing. */
const PHONE_ROUTES: Array<[string, RegExp]> = [
  ['GET', /^\/api\/state$/],
  ['GET', /^\/api\/events$/],
  ['GET', /^\/api\/settings$/],
  ['POST', /^\/api\/settings$/],
  ['POST', /^\/api\/sessions\/[^/]+\/(permission|question|dismiss|seen|message|interrupt)$/],
  ['GET', /^\/api\/sessions\/[^/]+\/conversation$/],
  ['GET', /^\/api\/projects$/],
  ['POST', /^\/api\/agents$/],
  ['GET', /^\/api\/push$/],
  ['POST', /^\/api\/push(\/test)?$/],
  ['DELETE', /^\/api\/push$/],
];

const CHANGES_PER_MINUTE = 60;
/** The same kind of refusal for the same account is written down at most this often. */
const REFUSAL_LOG_MS = 60 * 1000;
const MAX_PAIR_BODY = 1024;

/** Anything that can check the Access login. AccessVerifier in production. */
export interface AccessCheck {
  verify(token: string | undefined): Promise<AccessIdentity | undefined>;
}

export interface RemoteDoorOptions {
  settings: RemoteSettings;
  hub: HubServer;
  devices: DeviceRegistry;
  access: AccessCheck;
  /** Where remote actions are recorded. Undefined keeps no record (tests). */
  auditFile?: string;
  log: (message: string) => void;
  now?: () => number;
}

function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text), ...headers });
  res.end(text);
}

/** Cookies by name. When a name appears twice, the first one wins, as browsers send the most specific first. */
function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at <= 0) continue;
    const name = part.slice(0, at).trim();
    if (name in cookies) continue;
    try {
      cookies[name] = decodeURIComponent(part.slice(at + 1).trim());
    } catch {
      // A malformed cookie is ignored.
    }
  }
  return cookies;
}

/** A `__Host-` cookie: this host only, HTTPS only, whole site, out of reach of the page's scripts. */
function cookie(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Strict`;
}

function readSmallJson(req: http.IncomingMessage): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve) => {
    let text = '';
    let tooLarge = false;
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      text += chunk;
      if (text.length > MAX_PAIR_BODY) {
        tooLarge = true;
        req.destroy();
      }
    });
    req.on('end', () => {
      if (tooLarge) return resolve(undefined);
      try {
        const value: unknown = JSON.parse(text);
        resolve(value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
      } catch {
        resolve(undefined);
      }
    });
    req.on('error', () => resolve(undefined));
  });
}

export class RemoteDoor {
  private readonly server: http.Server;
  private readonly changes = new Map<string, number[]>();
  private readonly refusalsLogged = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly options: RemoteDoorOptions) {
    // The door must never run on settings that were not checked: an empty hostname or an empty
    // list of accounts would let the wrong requests through.
    const { hostname, allowedEmails } = options.settings;
    if (!hostname || hostname.length < 4 || !hostname.includes('.')) throw new Error('the phone door needs a public hostname');
    if (!Array.isArray(allowedEmails) || allowedEmails.length === 0) throw new Error('the phone door needs at least one allowed email');
    this.now = options.now ?? Date.now;
    this.server = http.createServer((req, res) => {
      this.route(req, res).catch((error: unknown) => {
        options.log(`phone door request failed: ${error instanceof Error ? error.message : String(error)}`);
        if (!res.headersSent) send(res, 500, { error: 'internal error' });
        else res.end();
      });
    });
    this.server.on('error', (error) => options.log(`phone door error: ${error.message}`));
  }

  /** Starts listening on 127.0.0.1 only. The tunnel connects from this computer. */
  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.options.settings.port, '127.0.0.1', () => {
        this.server.off('error', reject);
        resolve();
      });
    });
  }

  port(): number {
    const address = this.server.address();
    return typeof address === 'object' && address ? address.port : this.options.settings.port;
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
  }

  private async route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const { settings, devices, hub } = this.options;
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://door');
    } catch {
      return send(res, 400, { error: 'bad request' });
    }
    const method = req.method ?? 'GET';
    const pathname = url.pathname;

    // 1. Exactly the address the phone opened (Cloudflare sends it without a port).
    const host = (req.headers.host ?? '').toLowerCase();
    if (host !== settings.hostname && host !== `${settings.hostname}:443`) return send(res, 403, { error: 'forbidden host' });

    // 2. The Access login, checked here rather than trusted.
    const header = req.headers[ACCESS_HEADER];
    const identity = await this.options.access.verify(typeof header === 'string' ? header : undefined);
    if (!identity) return send(res, 403, { error: 'Sign in through the Cloudflare Access login first.' });

    // 3. One of the hub's own accounts, whatever the Access policy lets through.
    if (!settings.allowedEmails.includes(identity.email)) {
      this.refused(identity.email, 'account not on the list', method, pathname, 403);
      return send(res, 403, { error: 'This account may not use this computer.' });
    }

    // 4. Changes come from the page itself, and not too many of them.
    const changing = method !== 'GET' && method !== 'HEAD';
    if (changing) {
      if (req.headers.origin !== `https://${settings.hostname}`) {
        this.refused(identity.email, 'wrong origin', method, pathname, 403);
        return send(res, 403, { error: 'cross-origin request refused' });
      }
      if (!this.allowChange(identity.email)) {
        this.refused(identity.email, 'too many changes', method, pathname, 429);
        return send(res, 429, { error: 'too many requests' });
      }
    }

    const cookies = parseCookies(req.headers.cookie);
    const device = devices.check(cookies[DEVICE_COOKIE], identity.email);

    if (pathname === '/api/pair/status' && method === 'GET') return this.pairStatus(res, identity, device, cookies[DEVICE_COOKIE], cookies[PAIRING_COOKIE]);
    if (pathname === '/api/pair/start' && method === 'POST') return this.pairStart(req, res, identity, device);
    if (pathname === '/api/pair/confirm' && method === 'POST') return this.pairConfirm(req, res, identity, device, cookies[PAIRING_COOKIE]);

    if (pathname.startsWith('/api/')) {
      // 5. A paired phone.
      if (!device) {
        this.refused(identity.email, 'not paired', method, pathname, 401);
        return send(res, 401, { error: 'not paired' });
      }
      if (!PHONE_ROUTES.some(([m, pattern]) => m === method && pattern.test(pathname))) {
        this.refused(identity.email, 'route not allowed', method, pathname, 404);
        return send(res, 404, { error: 'not found' });
      }
      const notes: string[] = [];
      if (changing) {
        // Written once, when the answer has gone out or the connection closed.
        let written = false;
        const write = (): void => {
          if (written) return;
          written = true;
          this.audit(identity.email, device, `${method} ${pathname}${notes.length > 0 ? ` (${notes.join(', ')})` : ''}`, res.statusCode);
        };
        res.on('finish', write);
        res.on('close', write);
      }
      await hub.handleScreen(method, pathname, req, res, 'remote', { deviceId: device.id, validUntil: identity.expiresAt, note: (text) => notes.push(text) });
      return;
    }

    // The page's own files carry no data, and the page is needed to pair at all.
    if (method === 'GET' && !pathname.startsWith('/hooks/')) {
      await hub.handleScreen(method, pathname, req, res, 'remote');
      return;
    }
    send(res, 404, { error: 'not found' });
  }

  private async pairStart(req: http.IncomingMessage, res: http.ServerResponse, identity: AccessIdentity, device: PairedDevice | undefined): Promise<void> {
    if (device) return send(res, 200, { paired: true });
    const request = this.options.devices.startPairing(identity.email, req.headers['user-agent']);
    if (!request) {
      this.refused(identity.email, 'too many pairing requests', 'POST', '/api/pair/start', 429);
      return send(res, 429, { error: 'Too many pairing requests. Try again later.' });
    }
    this.audit(identity.email, undefined, 'asked to pair', 200);
    // The code is not sent: the phone must type the one the computer shows.
    send(res, 200, { paired: false, waiting: true }, { 'set-cookie': cookie(PAIRING_COOKIE, `${request.id}.${request.secret}`, 300) });
  }

  private async pairStatus(res: http.ServerResponse, identity: AccessIdentity, device: PairedDevice | undefined, deviceKey: string | undefined, pairing: string | undefined): Promise<void> {
    // A paired phone's cookie gets a fresh lifetime whenever the page loads, so a phone in use
    // stays paired. The hub keeps only the key's fingerprint, so the phone's own key is sent back.
    if (device && deviceKey) return send(res, 200, { paired: true }, { 'set-cookie': cookie(DEVICE_COOKIE, deviceKey, Math.floor(DEVICE_MAX_IDLE_MS / 1000)) });
    const [id, secret] = (pairing ?? '').split('.');
    if (!id || !secret) return send(res, 200, { paired: false });
    const state = this.options.devices.status(id, secret, identity.email);
    if (state === 'waiting') return send(res, 200, { paired: false, waiting: true });
    const clear = cookie(PAIRING_COOKIE, '', 0);
    if (state === 'refused') {
      this.audit(identity.email, undefined, 'pairing refused on the computer', 200);
      return send(res, 200, { paired: false, refused: true }, { 'set-cookie': clear });
    }
    send(res, 200, { paired: false }, { 'set-cookie': clear });
  }

  private async pairConfirm(req: http.IncomingMessage, res: http.ServerResponse, identity: AccessIdentity, device: PairedDevice | undefined, pairing: string | undefined): Promise<void> {
    if (device) return send(res, 200, { paired: true });
    const body = await readSmallJson(req);
    const code = typeof body?.code === 'string' ? body.code.slice(0, 20) : '';
    const [id, secret] = (pairing ?? '').split('.');
    if (!id || !secret || !code) return send(res, 400, { error: 'expected { code } with a pairing request' });
    const result = this.options.devices.confirm(id, secret, identity.email, code);
    const clear = cookie(PAIRING_COOKIE, '', 0);
    if (result.state === 'paired') {
      this.audit(identity.email, result.device, 'paired', 200);
      return send(res, 200, { paired: true }, { 'set-cookie': [cookie(DEVICE_COOKIE, result.key, Math.floor(DEVICE_MAX_IDLE_MS / 1000)), clear] });
    }
    if (result.state === 'wrong') {
      this.audit(identity.email, undefined, `typed a wrong pairing code, ${result.triesLeft} tries left`, 200);
      return send(res, 200, { paired: false, waiting: true, wrong: true, triesLeft: result.triesLeft });
    }
    this.audit(identity.email, undefined, result.state === 'refused' ? 'pairing refused on the computer' : 'pairing request ended', 200);
    send(res, 200, { paired: false, refused: result.state === 'refused' }, { 'set-cookie': clear });
  }

  /** At most CHANGES_PER_MINUTE changes per account in any minute. */
  private allowChange(email: string): boolean {
    const now = this.now();
    const recent = (this.changes.get(email) ?? []).filter((at) => now - at < 60_000);
    if (recent.length >= CHANGES_PER_MINUTE) {
      this.changes.set(email, recent);
      return false;
    }
    recent.push(now);
    this.changes.set(email, recent);
    return true;
  }

  /** Records a refused request from a signed-in account, at most once a minute per reason. */
  private refused(email: string, reason: string, method: string, pathname: string, status: number): void {
    const key = `${email}\t${reason}`;
    const last = this.refusalsLogged.get(key) ?? 0;
    if (this.now() - last < REFUSAL_LOG_MS) return;
    this.refusalsLogged.set(key, this.now());
    this.audit(email, undefined, `refused: ${reason}: ${method} ${pathname}`, status);
  }

  /** One line per remote action. The content of answers is never written down. */
  private audit(email: string, device: PairedDevice | undefined, action: string, status: number): void {
    if (!this.options.auditFile) return;
    const who = device ? `${device.name} [${device.id.slice(0, 8)}]` : '-';
    const line = `${new Date(this.now()).toISOString()}\t${email}\t${who}\t${action.replace(/[\t\r\n]/g, ' ')}\t${status}\n`;
    try {
      fs.appendFileSync(this.options.auditFile, line, { mode: 0o600 });
    } catch (error) {
      this.options.log(`could not write the remote log: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
