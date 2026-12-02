import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { type AgentSession, type HubEvent, type HubSettings, type HubState, canInstruct } from '../shared/types';
import type { AgentRunner } from './agents/runner';
import type { ProjectList } from './agents/projects';
import { MAX_INSTRUCTION_BODY, parseInstruction, parseModel } from './agents/input';
import type { PermissionDesk } from './claude/permissions';
import type { ClaudeSource } from './claude/source';
import { CLAUDE_HOOK_PATH, HOOK_EVENTS } from './claude/hooks-installer';
import { TOKEN_COOKIE, TOKEN_HEADER, type HubConfig, hubProof } from './config';
import { DEFAULT_SETTINGS, type SettingsStore } from './settings';
import type { SessionStore } from './store';
import type { DeviceRegistry } from './remote/devices';
import type { PushDesk } from './remote/push';
import type { UsageMonitor } from './usage/monitor';

/**
 * Who a request comes from: a screen on this computer (the widget, with the hub's token), or a
 * paired phone through the phone door (src/hub/remote/door.ts), which has already checked the
 * phone's login and pairing. Some routes and some events are for screens on the computer only.
 */
export type Scope = 'local' | 'remote';

/** What the phone door tells the hub about a request it let through. */
export interface ScreenContext {
  /** The paired phone making the request. */
  deviceId?: string;
  /** When the phone's login token expires. A live stream is closed by then, so it signs in again. */
  validUntil?: number;
  /** Adds a word to the phone door's record of this request, such as the decision taken. */
  note?: (text: string) => void;
}

/** A phone's live stream is closed after this long at most; it reconnects and is checked again. */
const REMOTE_STREAM_MAX_MS = 15 * 60 * 1000;
/** A phone may have this many live streams; opening another closes its oldest. */
const REMOTE_STREAMS_PER_DEVICE = 4;

interface StreamInfo {
  scope: Scope;
  deviceId?: string;
  timer?: NodeJS.Timeout;
}

/** Largest hook body the hub will parse. Tool results can carry whole files. */
const MAX_HOOK_BODY = 16 * 1024 * 1024;
/** Largest body accepted on the screens' API. */
const MAX_API_BODY = 16 * 1024;
/**
 * Answers to a question may hold up to 2000 typed characters for each of several questions,
 * which in a script like Chinese is three bytes a character.
 */
const MAX_ANSWER_BODY = 64 * 1024;
/** Changes to one session are sent to screens at most this often. */
const COALESCE_MS = 100;
/** Comment line sent on idle event streams so proxies and browsers keep them open. */
const HEARTBEAT_MS = 25_000;
/** A screen that has this much unsent data queued has stopped reading and is disconnected. */
const MAX_STREAM_BACKLOG = 1024 * 1024;

const KNOWN_EVENTS = new Set<string>(HOOK_EVENTS);

/** Sent with the UI page: it may only load its own files and talk to this hub. */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.woff2': 'font/woff2',
};

export interface HubServerOptions {
  config: HubConfig;
  store: SessionStore;
  claude: ClaudeSource;
  version: string;
  /** Folder with the built web UI. */
  uiDir: string;
  log: (message: string) => void;
  /** Called when a screen or the CLI asks the hub to stop. */
  onShutdown: () => void;
  /** Holds permission prompts so screens can answer them. Without it, no prompt is ever held. */
  permissions?: PermissionDesk;
  /** The user's settings. Without it, the defaults apply and cannot be changed. */
  settings?: SettingsStore;
  /** Plan usage of Claude and Codex. Without it, screens get an empty list. */
  usage?: UsageMonitor;
  /** Paired phones and phones asking to pair. Without it, there is nothing to approve. */
  devices?: DeviceRegistry;
  /** Runs the chats Agent Widget starts itself. Without it, new chats cannot be started. */
  runner?: AgentRunner;
  /** Folders a new chat can be started in. */
  projects?: ProjectList;
  /** Notifications on paired phones. Without it, phones cannot turn them on. */
  push?: PushDesk;
}

/** Counters that show whether events are arriving. Read by `hub:status` and the proof test. */
export interface HubStats {
  startedAt: number;
  hooksReceived: number;
  hooksRejected: number;
  lastHookAt?: number;
  byEvent: Record<string, number>;
  screens: number;
}

/**
 * The hub's HTTP server. It binds to the loopback address only and has three jobs:
 * - receive hook events from Claude Code (`POST /hooks/claude`)
 * - give screens the state and a live event stream (`/api/*`)
 * - serve the web UI files
 *
 * Every route except the health check and the static UI files requires the shared token.
 */
export class HubServer {
  readonly stats: HubStats;
  private readonly server: http.Server;
  /** Open event streams, whether each belongs to a screen on the computer or a phone, and which phone. */
  private readonly streams = new Map<http.ServerResponse, StreamInfo>();
  private readonly pending = new Map<string, NodeJS.Timeout>();
  private heartbeat?: NodeJS.Timeout;

  constructor(private readonly options: HubServerOptions) {
    this.stats = { startedAt: Date.now(), hooksReceived: 0, hooksRejected: 0, byEvent: {}, screens: 0 };
    this.server = http.createServer((req, res) => {
      this.route(req, res).catch((error: unknown) => {
        options.log(`request failed: ${error instanceof Error ? error.message : String(error)}`);
        if (!res.headersSent) send(res, 500, { error: 'internal error' });
        else res.end();
      });
    });
    // Without a listener, a server error after start-up would end the process.
    this.server.on('error', (error) => options.log(`server error: ${error.message}`));
    options.store.on('session', (session) => this.queueSession(session));
    options.store.on('removed', (id) => this.broadcast({ type: 'removed', id }));
    options.settings?.on('change', (settings) => this.broadcast({ type: 'settings', settings }));
    options.usage?.on('change', (usage) => this.broadcast({ type: 'usage', usage }));
    // Phones asking to pair are shown on the computer only: approving one is never done remotely.
    options.devices?.on('pairing', (pairing) => this.broadcast({ type: 'pairing', pairing }, 'local'));
    // An unpaired phone loses its live streams at once, not when they next reconnect.
    options.devices?.on('revoked', (ids) => this.closeRemoteStreams(ids));
  }

  /** Starts listening on 127.0.0.1. Rejects when the port is taken. */
  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.options.config.port, '127.0.0.1', () => {
        this.server.off('error', reject);
        this.heartbeat = setInterval(() => {
          for (const stream of this.streams.keys()) this.writeTo(stream, ': keep-alive\n\n');
        }, HEARTBEAT_MS);
        this.heartbeat.unref();
        resolve();
      });
    });
  }

  /** Port the server is listening on (useful when the configured port is 0 in tests). */
  port(): number {
    const address = this.server.address();
    return typeof address === 'object' && address ? address.port : this.options.config.port;
  }

  close(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    for (const [stream, info] of this.streams) {
      if (info.timer) clearTimeout(info.timer);
      stream.end();
    }
    this.streams.clear();
    return new Promise((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
  }

  private async route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      return send(res, 400, { error: 'bad request' });
    }
    const method = req.method ?? 'GET';
    const pathname = url.pathname;

    // Requests must be addressed to the loopback host. This blocks DNS-rebinding, where a
    // web page makes the browser talk to this server under another host name.
    if (!this.isLocalHostHeader(req.headers.host)) {
      send(res, 403, { error: 'forbidden host' });
      return;
    }

    if (method === 'GET' && pathname === '/api/health') {
      // A caller that sends a random `nonce` gets back a proof that this process holds the
      // token, so it can tell the real hub from another program on the same port.
      const nonce = url.searchParams.get('nonce');
      const proof = nonce && /^[0-9a-f]{16,64}$/.test(nonce) ? hubProof(this.options.config.token, nonce) : undefined;
      send(res, 200, { ok: true, name: 'agent-widget-hub', version: this.options.version, pid: process.pid, proof });
      return;
    }

    if (pathname === CLAUDE_HOOK_PATH) {
      if (method !== 'POST') return send(res, 405, { error: 'POST only' });
      // Hook calls come from Claude Code, never from a browser: only the header counts here.
      if (!sameSecret(headerToken(req), this.options.config.token)) {
        this.stats.hooksRejected += 1;
        return send(res, 401, { error: 'bad token' });
      }
      await this.handleClaudeHook(req, res);
      return;
    }

    if (pathname.startsWith('/api/')) {
      if (!this.authorised(req)) return send(res, 401, { error: 'bad token' });
      // State-changing calls from a browser must come from our own page.
      if (method !== 'GET' && !this.sameOrigin(req)) return send(res, 403, { error: 'cross-origin request refused' });
    }
    await this.handleScreen(method, pathname, req, res, 'local');
  }

  /**
   * Answers a request from a screen whose caller is already known to be allowed: the API, the
   * event stream and the UI's files. The phone door calls this after its own checks, with
   * scope 'remote', and routes meant for the computer alone answer "not found" then.
   */
  async handleScreen(method: string, pathname: string, req: http.IncomingMessage, res: http.ServerResponse, scope: Scope, context: ScreenContext = {}): Promise<void> {
    if (pathname.startsWith('/api/')) {
      await this.handleApi(method, pathname, req, res, scope, context);
      return;
    }
    if (method === 'GET') {
      this.serveStatic(pathname, res);
      return;
    }
    send(res, 404, { error: 'not found' });
  }

  /**
   * Receives one Claude Code hook event.
   *
   * Almost every call is answered at once with an empty 200, which to Claude Code means "no
   * opinion, carry on". The one exception is a permission prompt or question the user can
   * answer from a screen (setting on, VS Code or Claude app session): that call is kept open
   * by the PermissionDesk until the user answers or the chat moves on. Claude Code shows its
   * own prompt or question card at the same time, so holding never delays the agent.
   */
  private async handleClaudeHook(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await readBody(req, MAX_HOOK_BODY);
    let raw: unknown;
    try {
      raw = body === undefined ? undefined : JSON.parse(body);
    } catch {
      raw = undefined;
    }
    const desk = this.options.permissions;
    const mayHold = raw !== undefined && desk !== undefined && desk.isCandidate(raw);
    if (!mayHold) answerEmpty(res);
    if (raw === undefined) return;

    const name = raw && typeof raw === 'object' ? (raw as { hook_event_name?: unknown }).hook_event_name : undefined;
    const event = typeof name === 'string' && KNOWN_EVENTS.has(name) ? name : 'other';
    this.stats.hooksReceived += 1;
    this.stats.lastHookAt = Date.now();
    this.stats.byEvent[event] = (this.stats.byEvent[event] ?? 0) + 1;
    try {
      this.options.claude.handleHook(raw);
    } catch (error) {
      // One odd event must never take the hub down or affect the next one.
      this.options.log(`hook event dropped: ${error instanceof Error ? error.message : String(error)}`);
    }

    if (!mayHold || !desk) return;
    let held = false;
    try {
      held = await desk.tryHold(raw, res);
    } catch (error) {
      this.options.log(`could not hold a permission prompt: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!held) answerEmpty(res);
  }

  private async handleApi(method: string, pathname: string, req: http.IncomingMessage, res: http.ServerResponse, scope: Scope, context: ScreenContext): Promise<void> {
    if (method === 'GET' && pathname === '/api/state') {
      return send(res, 200, this.state(scope));
    }
    if (method === 'GET' && pathname === '/api/events') {
      return this.openStream(res, scope, context);
    }
    if (method === 'GET' && pathname === '/api/pair/status' && scope === 'local') {
      // A screen on the computer needs no pairing. The phone door answers this route itself.
      return send(res, 200, { paired: true });
    }
    if (scope === 'local') {
      const handled = await this.handleLocalOnly(method, pathname, req, res);
      if (handled) return;
    }
    if (pathname === '/api/push' || pathname === '/api/push/test') {
      return this.handlePush(method, pathname, req, res, scope, context);
    }
    if (method === 'GET' && pathname === '/api/projects') {
      return send(res, 200, { projects: (await this.options.projects?.list()) ?? [] });
    }
    if (method === 'POST' && pathname === '/api/agents') {
      return this.startChat(req, res, scope, context);
    }
    const chatAction = /^\/api\/sessions\/([^/]+)\/(message|interrupt|conversation)$/.exec(pathname);
    if (chatAction && (chatAction[2] === 'conversation' ? method === 'GET' : method === 'POST')) {
      let id: string;
      try {
        id = decodeURIComponent(chatAction[1] ?? '');
      } catch {
        return send(res, 400, { error: 'bad session id' });
      }
      if (chatAction[2] === 'conversation') {
        const conversation = await this.options.claude.conversation(id);
        return conversation ? send(res, 200, conversation) : send(res, 404, { error: 'This chat has no thread to show.' });
      }
      if (chatAction[2] === 'interrupt') {
        const ok = (await this.options.runner?.interrupt(id)) ?? false;
        context.note?.(ok ? 'stop' : 'stop (not running)');
        return send(res, ok ? 200 : 409, { ok });
      }
      return this.sendMessage(id, req, res, scope, context);
    }
    const action = /^\/api\/sessions\/([^/]+)\/(dismiss|seen)$/.exec(pathname);
    if (method === 'POST' && action) {
      let id: string;
      try {
        id = decodeURIComponent(action[1] ?? '');
      } catch {
        return send(res, 400, { error: 'bad session id' });
      }
      const ok = action[2] === 'dismiss' ? this.options.store.dismiss(id) : this.options.store.markSeen(id);
      return send(res, ok ? 200 : 404, { ok });
    }
    if (pathname === '/api/settings') {
      if (method === 'GET') return send(res, 200, this.settings());
      if (method !== 'POST') return send(res, 405, { error: 'GET or POST only' });
      if (!this.options.settings) return send(res, 409, { error: 'settings cannot be changed' });
      const patch = await readJson(req);
      if (patch === undefined) return send(res, 400, { error: 'expected a JSON object' });
      // From a phone, answering can be switched off but not on: whether prompts can be approved
      // away from the computer is decided at the computer.
      if (scope === 'remote' && patch.answerPrompts === true) return send(res, 403, { error: 'Answering from screens can only be turned on at the computer.' });
      if (typeof patch.answerPrompts === 'boolean') context.note?.(`answering ${patch.answerPrompts ? 'on' : 'off'}`);
      return send(res, 200, this.options.settings.update(patch));
    }
    const prompt = /^\/api\/sessions\/([^/]+)\/permission$/.exec(pathname);
    if (method === 'POST' && prompt) {
      let id: string;
      try {
        id = decodeURIComponent(prompt[1] ?? '');
      } catch {
        return send(res, 400, { error: 'bad session id' });
      }
      const body = (await readJson(req)) as { requestId?: unknown; decision?: unknown } | undefined;
      const decision = body?.decision;
      if (typeof body?.requestId !== 'string' || (decision !== 'allow' && decision !== 'deny')) {
        return send(res, 400, { error: 'expected { requestId, decision: "allow" | "deny" }' });
      }
      const result = this.options.permissions?.answer(id, body.requestId, decision, scope) ?? 'gone';
      context.note?.(`${decision}${result === 'ok' ? '' : ` (${result})`}`);
      // 403 when a phone may not allow this one (it stays open); 409 when it was already
      // answered in the chat, replaced, or closed.
      if (result === 'refused') return send(res, 403, { ok: false, error: 'Decide this one at the computer.' });
      return send(res, result === 'ok' ? 200 : 409, { ok: result === 'ok' });
    }
    const asked = /^\/api\/sessions\/([^/]+)\/question$/.exec(pathname);
    if (method === 'POST' && asked) {
      let id: string;
      try {
        id = decodeURIComponent(asked[1] ?? '');
      } catch {
        return send(res, 400, { error: 'bad session id' });
      }
      const body = (await readJson(req, MAX_ANSWER_BODY)) as { requestId?: unknown; answers?: unknown } | undefined;
      if (typeof body?.requestId !== 'string' || !Array.isArray(body.answers)) {
        return send(res, 400, { error: 'expected { requestId, answers: [{ choices: number[], text?: string }] }' });
      }
      const result = this.options.permissions?.answerQuestion(id, body.requestId, body.answers, scope) ?? 'gone';
      context.note?.(`answered${result === 'ok' ? '' : ` (${result})`}`);
      // 400 when the answers do not fit the question (it stays open); 403 when a phone may not
      // answer now; 409 when it was already answered in the chat, replaced, or closed.
      if (result === 'refused') return send(res, 403, { ok: false, error: 'Answering from screens is off. Turn it on at the computer.' });
      return send(res, result === 'ok' ? 200 : result === 'invalid' ? 400 : 409, { ok: result === 'ok' });
    }
    send(res, 404, { error: 'not found' });
  }

  /**
   * Starts a new chat in a listed project: `{ project, text, images, model }`. A phone may only
   * do this while answering from screens is on, which is switched on at the computer.
   */
  private async startChat(req: http.IncomingMessage, res: http.ServerResponse, scope: Scope, context: ScreenContext): Promise<void> {
    const runner = this.options.runner;
    const projects = this.options.projects;
    if (!runner || !projects) return send(res, 409, { error: 'New chats cannot be started from this hub.' });
    if (scope === 'remote' && !this.settings().answerPrompts) return send(res, 403, { error: 'Answering from screens is off. Turn it on at the computer.' });
    const body = await readJson(req, MAX_INSTRUCTION_BODY);
    const instruction = parseInstruction(body);
    if ('error' in instruction) return send(res, 400, { error: instruction.error });
    const project = await projects.find(body?.project);
    if (!project) return send(res, 400, { error: 'That folder is not on the project list.' });
    // A folder Claude Code was never told to trust is started at the computer only: its CLAUDE.md
    // could steer the agent, and the person approving would be looking at a phone.
    if (scope === 'remote' && !project.trusted) return send(res, 403, { error: 'Open this folder with Claude Code on the computer once first.' });
    const model = parseModel(body?.model);
    const result = await runner.start(project, instruction.text, instruction.images, model);
    context.note?.(`new chat in ${project.name}${instruction.images.length > 0 ? `, ${instruction.images.length} picture(s)` : ''}${result === 'busy' ? ' (busy)' : ''}`);
    if (result === 'busy') return send(res, 429, { error: 'Too many chats are busy. Wait for one to finish, or close one.' });
    send(res, 200, { ok: true, id: result });
  }

  /** Sends a follow-up instruction to one of the hub's own chats: `{ text, images }`. */
  private async sendMessage(id: string, req: http.IncomingMessage, res: http.ServerResponse, scope: Scope, context: ScreenContext): Promise<void> {
    const runner = this.options.runner;
    const session = this.options.store.get(id);
    if (!runner || !session) return send(res, 404, { error: 'not found' });
    if (!canInstruct(session.host)) return send(res, 409, { error: 'This chat runs in another program. Write to it there.' });
    if (scope === 'remote' && !this.settings().answerPrompts) return send(res, 403, { error: 'Answering from screens is off. Turn it on at the computer.' });
    const instruction = parseInstruction(await readJson(req, MAX_INSTRUCTION_BODY));
    if ('error' in instruction) return send(res, 400, { error: instruction.error });
    const result = await runner.send(id, instruction.text, instruction.images);
    context.note?.(`message${instruction.images.length > 0 ? `, ${instruction.images.length} picture(s)` : ''}${result === 'ok' ? '' : ` (${result})`}`);
    if (result === 'busy') return send(res, 429, { error: 'Too many chats are busy. Wait for one to finish, or close one.' });
    if (result === 'failed') return send(res, 502, { error: 'The chat could not take the message. Its last reply says why.' });
    send(res, result === 'ok' ? 200 : 409, { ok: result === 'ok' });
  }

  /**
   * A phone's own notifications: `GET` their state and the hub's public key, `POST` a subscription
   * and options (`{ subscription?, finished?, atComputer? }`), `DELETE` to turn them off, and
   * `POST /api/push/test` for a test notification. Only a paired phone has notifications, so
   * screens on the computer get "not found".
   */
  private async handlePush(method: string, pathname: string, req: http.IncomingMessage, res: http.ServerResponse, scope: Scope, context: ScreenContext): Promise<void> {
    const push = this.options.push;
    const deviceId = context.deviceId;
    if (!push || scope !== 'remote' || !deviceId) return send(res, 404, { error: 'not found' });
    if (pathname === '/api/push/test') {
      if (method !== 'POST') return send(res, 405, { error: 'POST only' });
      const result = await push.test(deviceId);
      context.note?.(`test notification${result === 'ok' ? '' : ` (${result})`}`);
      if (result === 'none') return send(res, 409, { ok: false, error: 'Notifications are off on this phone.' });
      if (result === 'busy') return send(res, 429, { ok: false, error: 'Too many notifications this minute. Try again shortly.' });
      // `reason` tells the page whether to check its subscription again (gone) or just wait (failed).
      if (result !== 'ok') return send(res, 502, { ok: false, reason: result, error: result === 'gone' ? 'The push service no longer knows this phone. Turn notifications on again.' : 'The push service did not take the notification. Try again in a minute.' });
      return send(res, 200, { ok: true });
    }
    if (method === 'GET') return send(res, 200, push.status(deviceId));
    if (method === 'DELETE') {
      const ok = push.unsubscribe(deviceId);
      context.note?.(`notifications off${ok ? '' : ' (were off)'}`);
      return send(res, 200, { ok: true });
    }
    if (method !== 'POST') return send(res, 405, { error: 'GET, POST or DELETE only' });
    const body = await readJson(req);
    if (body === undefined) return send(res, 400, { error: 'expected a JSON object' });
    if (body.subscription !== undefined) {
      // The page subscribes again by itself when the push service ended its subscription.
      const again = push.status(deviceId).ended !== undefined;
      const result = push.subscribe(deviceId, body);
      context.note?.(result === 'ok' ? (again ? 'notifications on again' : 'notifications on') : 'notifications refused');
      if (result !== 'ok') return send(res, 400, { error: result.error });
      return send(res, 200, push.status(deviceId));
    }
    const ok = push.setOptions(deviceId, body);
    context.note?.(`notification options${ok ? '' : ' (off)'}`);
    return ok ? send(res, 200, push.status(deviceId)) : send(res, 409, { error: 'Notifications are off on this phone.' });
  }

  /**
   * Routes for screens on the computer only: statistics, stopping the hub, approving or
   * refusing phones, and the desktop shell's report of whether the user is at the computer.
   * They do not exist for the phone door.
   * @returns true when the request was one of them and has been answered
   */
  private async handleLocalOnly(method: string, pathname: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    if (method === 'POST' && pathname === '/api/presence') {
      // `{ idleSeconds, locked }` from the desktop shell, every 15 seconds. Phones stay quiet while the user is here.
      const body = await readJson(req);
      const idle = body?.idleSeconds;
      if (typeof idle !== 'number' || !Number.isFinite(idle) || idle < 0 || typeof body?.locked !== 'boolean') {
        send(res, 400, { error: 'expected { idleSeconds, locked }' });
        return true;
      }
      this.options.push?.setPresence({ idleSeconds: Math.min(idle, 1e9), locked: body.locked });
      send(res, 200, { ok: true });
      return true;
    }
    if (method === 'GET' && pathname === '/api/stats') {
      // `planUsage`: whether AGENT_WIDGET_PLAN_USAGE turned plan usage on. The tray greys out its
      // "Show plan usage" item without it, since there would be nothing to show.
      send(res, 200, { ...this.stats, screens: this.streams.size, sessions: this.options.store.visible().length, planUsage: this.options.usage !== undefined });
      return true;
    }
    if (method === 'POST' && pathname === '/api/shutdown') {
      send(res, 200, { ok: true });
      setImmediate(() => this.options.onShutdown());
      return true;
    }
    // There is no "approve": a phone pairs by typing the code shown on this computer.
    const pairing = /^\/api\/pairing\/([0-9a-f-]{36})\/refuse$/.exec(pathname);
    if (method === 'POST' && pairing) {
      const ok = this.options.devices?.refuse(pairing[1]!) ?? false;
      if (ok) this.options.log("refused a phone's pairing request");
      send(res, ok ? 200 : 404, { ok });
      return true;
    }
    if (method === 'GET' && pathname === '/api/devices') {
      const push = this.options.push;
      send(res, 200, { devices: (this.options.devices?.list() ?? []).map((d) => ({ ...d, notifications: push?.has(d.id) ?? false })) });
      return true;
    }
    if (method === 'POST' && pathname === '/api/devices/forget-all') {
      const count = this.options.devices?.forgetAll() ?? 0;
      this.options.log(`unpaired ${count} phone(s)`);
      send(res, 200, { ok: true, count });
      return true;
    }
    return false;
  }

  private state(scope: Scope): HubState {
    const state: HubState = {
      hubVersion: this.options.version,
      sessions: this.options.store.visible(),
      settings: this.settings(),
      usage: this.options.usage?.get() ?? [],
      screen: scope === 'remote' ? 'phone' : 'computer',
    };
    if (scope === 'local' && this.options.devices) state.pairing = this.options.devices.pending();
    return state;
  }

  private settings(): HubSettings {
    return this.options.settings?.get() ?? { ...DEFAULT_SETTINGS };
  }

  /** Opens a Server-Sent Events stream: one snapshot, then every change as it happens. */
  private openStream(res: http.ServerResponse, scope: Scope, context: ScreenContext = {}): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const info: StreamInfo = { scope, deviceId: context.deviceId };
    if (scope === 'remote') {
      // A phone keeps a few streams at most: the oldest gives way.
      const own = [...this.streams].filter(([, other]) => other.scope === 'remote' && other.deviceId === context.deviceId);
      while (own.length >= REMOTE_STREAMS_PER_DEVICE) own.shift()?.[0].end();
      // And no stream lives past the login or 15 minutes. The page reconnects by itself, and
      // the reconnection goes through every check of the phone door again.
      const until = Math.min(context.validUntil ?? Date.now() + REMOTE_STREAM_MAX_MS, Date.now() + REMOTE_STREAM_MAX_MS);
      info.timer = setTimeout(() => res.end(), Math.max(1000, until - Date.now()));
      info.timer.unref();
    }
    this.streams.set(res, info);
    res.on('close', () => {
      if (info.timer) clearTimeout(info.timer);
      this.streams.delete(res);
    });
    this.writeTo(res, eventText({ type: 'snapshot', state: this.state(scope) }));
  }

  /** Closes phones' live streams: of the given phones, or of every phone. */
  closeRemoteStreams(deviceIds?: readonly string[]): void {
    for (const [stream, info] of this.streams) {
      if (info.scope === 'remote' && (!deviceIds || (info.deviceId !== undefined && deviceIds.includes(info.deviceId)))) stream.end();
    }
  }

  /** Sends a session update after a short delay, so a burst of changes becomes one message. */
  private queueSession(session: AgentSession): void {
    if (this.pending.has(session.id)) return;
    const timer = setTimeout(() => {
      this.pending.delete(session.id);
      const latest = this.options.store.get(session.id);
      if (latest && !latest.dismissed) this.broadcast({ type: 'session', session: latest });
    }, COALESCE_MS);
    this.pending.set(session.id, timer);
  }

  /** Sends an event to every open stream, or only to those of one scope. */
  private broadcast(event: HubEvent, only?: Scope): void {
    const text = eventText(event);
    for (const [stream, info] of this.streams) if (!only || info.scope === only) this.writeTo(stream, text);
  }

  /** Writes to one screen, and disconnects it if it has stopped reading. */
  private writeTo(stream: http.ServerResponse, text: string): void {
    if (stream.writableLength > MAX_STREAM_BACKLOG) {
      this.streams.delete(stream);
      stream.destroy();
      return;
    }
    stream.write(text);
  }

  private serveStatic(pathname: string, res: http.ServerResponse): void {
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const root = path.resolve(this.options.uiDir);
    const file = path.resolve(root, relative);
    // Refuse anything that resolves outside the UI folder.
    if (file !== root && !file.startsWith(root + path.sep)) return send(res, 403, { error: 'forbidden' });
    fs.readFile(file, (error, data) => {
      if (error) {
        send(res, 404, { error: 'not found' });
        return;
      }
      res.writeHead(200, {
        'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
        'content-security-policy': CONTENT_SECURITY_POLICY,
        'referrer-policy': 'no-referrer',
      });
      res.end(data);
    });
  }

  private isLocalHostHeader(host: string | undefined): boolean {
    if (!host) return false;
    const name = host.replace(/:\d+$/, '');
    return name === '127.0.0.1' || name === 'localhost';
  }

  /** Checks the shared token from the header (CLI) or the cookie (screens). */
  private authorised(req: http.IncomingMessage): boolean {
    const token = this.options.config.token;
    return sameSecret(headerToken(req), token) || sameSecret(parseCookies(req.headers.cookie)[TOKEN_COOKIE], token);
  }

  /** True when the request has no Origin (not a browser) or the Origin is this hub. */
  private sameOrigin(req: http.IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return true;
    return origin === `http://127.0.0.1:${this.port()}` || origin === `http://localhost:${this.port()}`;
  }
}

function headerToken(req: http.IncomingMessage): string | undefined {
  const header = req.headers[TOKEN_HEADER];
  return Array.isArray(header) ? header[0] : header;
}

function sameSecret(candidate: string | undefined, secret: string): boolean {
  if (typeof candidate !== 'string') return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(secret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const value = part.slice(index + 1).trim();
    try {
      cookies[part.slice(0, index).trim()] = decodeURIComponent(value);
    } catch {
      // A cookie with a broken escape sequence is ignored, like a missing one.
    }
  }
  return cookies;
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    // Session data can contain commands and their output: never cache it.
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(text);
}

/** Answers a hook call with "no opinion", unless it was already answered. */
function answerEmpty(res: http.ServerResponse): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(200, { 'content-length': '0' });
  res.end();
}

/** Reads a small JSON object from a request body. Returns undefined for anything else. */
async function readJson(req: http.IncomingMessage, limit = MAX_API_BODY): Promise<Record<string, unknown> | undefined> {
  const body = await readBody(req, limit);
  if (body === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(body);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function eventText(event: HubEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

/** Reads a request body. Returns undefined when it is larger than `limit` (the rest is discarded). */
function readBody(req: http.IncomingMessage, limit: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
      } else if (!tooLarge) {
        chunks.push(chunk);
      }
    });
    req.on('end', () => resolve(tooLarge ? undefined : Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(undefined));
  });
}
