import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { installHooks, isWidgetHandler, withWidgetHooks, withoutWidgetHooks, type ClaudeSettings } from '../src/hub/claude/hooks-installer';
import { ClaudeSource } from '../src/hub/claude/source';
import { parseTranscriptMeta } from '../src/hub/claude/transcript';
import { CodexWatcher } from '../src/hub/codex/watcher';
import { hubProof, isOurHub } from '../src/hub/config';
import { HubServer } from '../src/hub/server';
import { SessionStore } from '../src/hub/store';
import { clampPanelHeight } from '../src/ui/drag';
import { yourTurnLabel } from '../src/ui/format';
import { orderSessions } from '../src/ui/hub';
import { newSession, setStatus } from '../src/hub/session';
import type { AgentSession } from '../src/shared/types';

const CONFIG = { port: 47615, token: 'd'.repeat(48) };
const line = (o: unknown): string => JSON.stringify(o);

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-hard-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('hook installer safety', () => {
  it('leaves an HTTP hook at the same address alone when it does not carry our header', () => {
    const foreign = { type: 'http', url: 'http://127.0.0.1:47615/hooks/claude', headers: { authorization: 'x' } };
    expect(isWidgetHandler(foreign)).toBe(false);
    const settings: ClaudeSettings = { hooks: { Stop: [{ hooks: [foreign] }] } };
    const installed = withWidgetHooks(settings, CONFIG);
    expect(installed.hooks?.Stop).toHaveLength(2);
    expect(withoutWidgetHooks(installed)).toEqual(settings);
  });

  it('refuses settings whose hooks section has a shape it does not understand', () => {
    expect(() => withWidgetHooks({ hooks: [] as never }, CONFIG)).toThrow(/not an object/);
    expect(() => withWidgetHooks({ hooks: { Stop: 'echo done' as never } }, CONFIG)).toThrow(/not a list/);
    expect(() => withWidgetHooks({ hooks: null as never }, CONFIG)).toThrow();
  });

  it('copes with odd entries inside a hook list without losing them', () => {
    const settings = { hooks: { Stop: [null, { matcher: 'x' }, { hooks: [] }] } } as unknown as ClaudeSettings;
    expect(withoutWidgetHooks(withWidgetHooks(settings, CONFIG))).toEqual(settings);
  });

  it('reads a settings file that starts with a byte order mark', () => {
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, `${String.fromCharCode(0xfeff)}${JSON.stringify({ model: 'opus' })}`);
    expect(installHooks(file, CONFIG).changed).toBe(true);
    const written = JSON.parse(fs.readFileSync(file, 'utf8')) as ClaudeSettings;
    expect(written.model).toBe('opus');
    expect(Object.keys(written.hooks ?? {}).length).toBeGreaterThan(0);
  });

  it('leaves no temporary file behind and keeps an exact copy of the previous file', () => {
    const file = path.join(dir, 'settings.json');
    const original = '{\n    "model":   "opus"\n}\n';
    fs.writeFileSync(file, original);
    const result = installHooks(file, CONFIG);
    expect(fs.readFileSync(result.backupPath as string, 'utf8')).toBe(original);
    expect(fs.readdirSync(dir).filter((n) => n.includes('.agent-widget-tmp-'))).toEqual([]);
  });
});

describe('transcript end state', () => {
  const user = line({ type: 'user', message: { role: 'user', content: 'hi' } });
  const toolCall = line({ type: 'assistant', message: { stop_reason: 'tool_use' } });
  const done = line({ type: 'assistant', message: { stop_reason: 'end_turn' } });
  const sidechain = line({ type: 'assistant', isSidechain: true, message: { stop_reason: 'tool_use' } });

  it('is finished after a normal reply and working after a tool request or a user message', () => {
    expect(parseTranscriptMeta('', [user, toolCall, done].join('\n')).lastTurn).toBe('finished');
    expect(parseTranscriptMeta('', [user, done, user, toolCall].join('\n')).lastTurn).toBe('working');
    expect(parseTranscriptMeta('', [done, user].join('\n')).lastTurn).toBe('working');
  });

  it('ignores subagent messages and lines that say nothing', () => {
    const title = line({ type: 'ai-title', aiTitle: 'T' });
    expect(parseTranscriptMeta('', [done, sidechain, title].join('\n')).lastTurn).toBe('finished');
    expect(parseTranscriptMeta('', title).lastTurn).toBeUndefined();
  });
});

describe('Claude Code source', () => {
  it('only opens transcripts inside its own folder', async () => {
    const root = path.join(dir, 'projects');
    fs.mkdirSync(path.join(root, 'p'), { recursive: true });
    const inside = path.join(root, 'p', 'a.jsonl');
    const outside = path.join(dir, 'elsewhere.jsonl');
    const content = [
      line({ type: 'user', entrypoint: 'claude-vscode', cwd: 'C:\\x' }),
      line({ type: 'assistant', effort: 'xhigh', message: { model: 'claude-opus-5-5', stop_reason: 'end_turn' } }),
      line({ type: 'ai-title', aiTitle: 'From file' }),
    ].join('\n');
    fs.writeFileSync(inside, content);
    fs.writeFileSync(outside, content);

    const store = new SessionStore();
    const source = new ClaudeSource(store, Date.now, root);
    source.handleHook({ session_id: 'in', hook_event_name: 'UserPromptSubmit', prompt: 'p', transcript_path: inside });
    source.handleHook({ session_id: 'out', hook_event_name: 'UserPromptSubmit', prompt: 'p', transcript_path: outside });
    source.handleHook({ session_id: 'tricky', hook_event_name: 'UserPromptSubmit', prompt: 'p', transcript_path: path.join(root, '..', 'elsewhere.jsonl') });
    expect(store.get('in')?.transcriptPath).toBe(inside);
    expect(store.get('out')?.transcriptPath).toBeUndefined();
    expect(store.get('tricky')?.transcriptPath).toBeUndefined();

    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(store.get('in')).toMatchObject({ title: 'From file', host: 'vscode', model: 'claude-opus-5-5', effort: 'xhigh' });
    expect(store.get('out')?.title).toBe('p');
    expect(store.get('out')?.model).toBeUndefined();
    source.dispose();
  });

  it('discovers open sessions with their end state, and skips ones whose folder is gone', async () => {
    const root = path.join(dir, 'projects');
    const project = path.join(root, 'p');
    fs.mkdirSync(project, { recursive: true });
    const head = (cwd: string): string => line({ type: 'user', entrypoint: 'claude-vscode', cwd, message: { content: 'x' } });
    fs.writeFileSync(path.join(project, 'finished.jsonl'), [head(dir), line({ type: 'assistant', effort: 'high', message: { model: 'claude-fable-5-2', stop_reason: 'end_turn' } })].join('\n'));
    fs.writeFileSync(path.join(project, 'working.jsonl'), [head(dir), line({ type: 'assistant', message: { stop_reason: 'tool_use' } })].join('\n'));
    fs.writeFileSync(path.join(project, 'gone.jsonl'), head(path.join(dir, 'deleted-folder')));
    fs.writeFileSync(path.join(project, 'script.jsonl'), line({ type: 'user', entrypoint: 'sdk-cli', cwd: dir }));

    const store = new SessionStore();
    expect(await new ClaudeSource(store, Date.now, root).discover()).toBe(2);
    expect(store.get('finished')).toMatchObject({ status: 'idle', activity: 'Finished, waiting for you', unread: false, model: 'claude-fable-5-2', effort: 'high' });
    expect(store.get('working')).toMatchObject({ status: 'working' });
    expect(store.get('gone')).toBeUndefined();
    expect(store.get('script')).toBeUndefined();
  });
});

describe('Codex watcher robustness', () => {
  const META = { id: 'thread-9', cwd: 'C:\\w', originator: 'Codex Desktop', thread_source: 'user' };
  const event = (payload: Record<string, unknown>): unknown => ({ type: 'event_msg', payload });

  function dayFolder(home: string, daysAgo: number): string {
    const d = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000);
    const folder = path.join(home, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    fs.mkdirSync(folder, { recursive: true });
    return folder;
  }

  it('picks up a file whose first line was still being written when first seen', async () => {
    const file = path.join(dayFolder(dir, 0), 'rollout-a.jsonl');
    const meta = line({ type: 'session_meta', payload: META });
    fs.writeFileSync(file, meta.slice(0, 20));
    const store = new SessionStore();
    const watcher = new CodexWatcher(store, dir);
    await watcher.poll();
    expect(store.get('thread-9')).toBeUndefined();

    fs.writeFileSync(file, `${meta}\n${line(event({ type: 'task_started' }))}\n`);
    await watcher.poll();
    expect(store.get('thread-9')?.status).toBe('working');
  });

  it('finds a thread that is resumed in a file from weeks ago', async () => {
    const file = path.join(dayFolder(dir, 20), 'rollout-old.jsonl');
    fs.writeFileSync(file, `${line({ type: 'session_meta', payload: META })}\n${line(event({ type: 'task_started' }))}\n`);
    const store = new SessionStore();
    await new CodexWatcher(store, dir).poll();
    expect(store.get('thread-9')?.status).toBe('working');
  });

  it('does not break a character that arrives split across two reads', async () => {
    const file = path.join(dayFolder(dir, 0), 'rollout-b.jsonl');
    fs.writeFileSync(file, `${line({ type: 'session_meta', payload: META })}\n${line(event({ type: 'task_started' }))}\n`);
    const store = new SessionStore();
    const watcher = new CodexWatcher(store, dir);
    await watcher.poll();

    const bytes = Buffer.from(`${line(event({ type: 'task_complete', last_agent_message: 'Fertig: Größe geändert' }))}\n`, 'utf8');
    const cut = bytes.indexOf(Buffer.from('ö')) + 1; // in the middle of the two-byte character
    fs.appendFileSync(file, bytes.subarray(0, cut));
    await watcher.poll();
    fs.appendFileSync(file, bytes.subarray(cut));
    await watcher.poll();
    expect(store.get('thread-9')).toMatchObject({ status: 'idle', lastMessage: 'Fertig: Größe geändert' });
  });

  it('carries on when a file disappears between two polls', async () => {
    const file = path.join(dayFolder(dir, 0), 'rollout-c.jsonl');
    fs.writeFileSync(file, `${line({ type: 'session_meta', payload: META })}\n`);
    const store = new SessionStore();
    const watcher = new CodexWatcher(store, dir);
    await watcher.poll();
    fs.rmSync(file);
    await expect(watcher.poll()).resolves.toBeUndefined();
  });
});

describe('hub server hardening', () => {
  let server: HubServer;
  let store: SessionStore;
  let base: string;
  let uiDir: string;
  const TOKEN = 'e'.repeat(48);
  const auth = { 'x-agent-widget-token': TOKEN };

  beforeAll(async () => {
    uiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-ui2-'));
    fs.writeFileSync(path.join(uiDir, 'index.html'), '<!doctype html>');
    store = new SessionStore();
    server = new HubServer({ config: { port: 0, token: TOKEN }, store, claude: new ClaudeSource(store), version: 'test', uiDir, log: () => undefined, onShutdown: () => undefined });
    await server.listen();
    base = `http://127.0.0.1:${server.port()}`;
  });
  afterAll(async () => {
    await server.close();
    fs.rmSync(uiDir, { recursive: true, force: true });
  });

  it('proves its identity to a caller that knows the token, and to nobody else', async () => {
    expect(await isOurHub(base, TOKEN)).toBe(true);
    expect(await isOurHub(base, 'f'.repeat(48))).toBe(false);
    expect(await isOurHub('http://127.0.0.1:9', TOKEN, 300)).toBe(false);
    const body = (await (await fetch(`${base}/api/health?nonce=abcdef0123456789`)).json()) as { proof?: string };
    expect(body.proof).toBe(hubProof(TOKEN, 'abcdef0123456789'));
    expect(((await (await fetch(`${base}/api/health`)).json()) as { proof?: string }).proof).toBeUndefined();
  });

  it('accepts hook calls by header only, not by the screen cookie', async () => {
    const body = JSON.stringify({ session_id: 'h1', hook_event_name: 'Stop' });
    const viaCookie = await fetch(`${base}/hooks/claude`, { method: 'POST', headers: { cookie: `aw_token=${TOKEN}` }, body });
    expect(viaCookie.status).toBe(401);
    expect((await fetch(`${base}/hooks/claude`, { method: 'POST', headers: auth, body })).status).toBe(200);
  });

  it('survives hook bodies of every shape', async () => {
    for (const body of ['null', '[]', '"text"', '{"session_id":5}', '{"session_id":"h2","cwd":7,"tool_name":{},"hook_event_name":"PreToolUse"}']) {
      expect((await fetch(`${base}/hooks/claude`, { method: 'POST', headers: auth, body })).status).toBe(200);
    }
    expect(store.get('h2')).toMatchObject({ status: 'working', cwd: '' });
  });

  it('marks a session as seen, and answers bad ids politely', async () => {
    expect(store.get('h1')?.unread).toBe(true);
    expect((await fetch(`${base}/api/sessions/h1/seen`, { method: 'POST', headers: auth })).status).toBe(200);
    expect(store.get('h1')?.unread).toBe(false);
    expect((await fetch(`${base}/api/sessions/nope/seen`, { method: 'POST', headers: auth })).status).toBe(404);
    expect((await fetch(`${base}/api/sessions/%E0%A4%A/seen`, { method: 'POST', headers: auth })).status).toBe(400);
  });

  it('tells browsers not to cache session data and locks the page down', async () => {
    const state = await fetch(`${base}/api/state`, { headers: auth });
    expect(state.headers.get('cache-control')).toBe('no-store');
    const page = await fetch(`${base}/`);
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });
});

describe('UI ordering and sizing', () => {
  function session(id: string, status: AgentSession['status'], startedAt: number, statusSince: number, unread = false): AgentSession {
    const s = newSession(id, 'claude-code', 'C:\\r', startedAt);
    setStatus(s, status, statusSince);
    s.statusSince = statusSince;
    s.unread = unread;
    return s;
  }

  it('orders blocked first, then newly finished (latest first), then the rest by start', () => {
    const list = [
      session('working', 'working', 1, 1),
      session('finished-old', 'idle', 2, 100, true),
      session('seen', 'idle', 3, 50),
      session('finished-new', 'idle', 4, 300, true),
      session('asking', 'asking', 5, 200),
    ];
    expect(orderSessions(list).map((s) => s.id)).toEqual(['asking', 'finished-new', 'finished-old', 'working', 'seen']);
  });

  it('describes how long ago an agent finished', () => {
    expect(yourTurnLabel(session('a', 'idle', 0, 0, true), 10_000)).toBe('Finished just now, your turn');
    expect(yourTurnLabel(session('a', 'idle', 0, 0, true), 5 * 60_000)).toBe('Finished 5 min ago, your turn');
  });

  it('keeps a hand-set height between a usable minimum and the screen', () => {
    expect(clampPanelHeight(20, 1080)).toBe(150);
    expect(clampPanelHeight(600, 1080)).toBe(600);
    expect(clampPanelHeight(5000, 1080)).toBe(1040);
  });
});
