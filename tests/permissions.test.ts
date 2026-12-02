import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hookTimeout, hooksStatus, withWidgetHooks } from '../src/hub/claude/hooks-installer';
import { PermissionDesk } from '../src/hub/claude/permissions';
import { reduceClaudeHook } from '../src/hub/claude/reducer';
import { ClaudeSource } from '../src/hub/claude/source';
import { HubServer } from '../src/hub/server';
import { SettingsStore, parseSettings } from '../src/hub/settings';
import { SessionStore } from '../src/hub/store';
import type { HubState } from '../src/shared/types';

const TOKEN = 'p'.repeat(48);
const auth = { 'x-agent-widget-token': TOKEN };
const line = (o: unknown): string => JSON.stringify(o);

/** A running hub with a transcript folder, so sessions get a real host. */
interface TestHub {
  base: string;
  store: SessionStore;
  settings: SettingsStore;
  desk: PermissionDesk;
  server: HubServer;
  root: string;
  transcript: (id: string, entrypoint: string) => string;
}

async function startHub(maxHoldMs = 60_000): Promise<TestHub> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-perm-'));
  fs.mkdirSync(path.join(root, 'p'));
  const store = new SessionStore();
  const settings = new SettingsStore();
  const claude = new ClaudeSource(store, Date.now, root);
  const desk = new PermissionDesk(store, settings, (id) => claude.hostOf(id), () => undefined, maxHoldMs);
  const uiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-perm-ui-'));
  const server = new HubServer({ config: { port: 0, token: TOKEN }, store, claude, version: 'test', uiDir, log: () => undefined, onShutdown: () => undefined, permissions: desk, settings });
  await server.listen();
  const transcript = (id: string, entrypoint: string): string => {
    const file = path.join(root, 'p', `${id}.jsonl`);
    fs.writeFileSync(file, `${line({ type: 'user', entrypoint, cwd: root })}\n`);
    return file;
  };
  return { base: `http://127.0.0.1:${server.port()}`, store, settings, desk, server, root, transcript };
}

async function stopHub(hub: TestHub): Promise<void> {
  hub.desk.dispose();
  await hub.server.close();
  fs.rmSync(hub.root, { recursive: true, force: true });
}

const bash = (command: string): { tool_name: string; tool_input: { command: string } } => ({ tool_name: 'Bash', tool_input: { command } });

/** Sends a hook event and returns the pending response, so a held call can be observed. */
function hook(hub: TestHub, body: Record<string, unknown>): Promise<{ status: number; text: string; ms: number }> {
  const start = Date.now();
  return fetch(`${hub.base}/hooks/claude`, { method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify(body) }).then(async (r) => ({
    status: r.status,
    text: await r.text(),
    ms: Date.now() - start,
  }));
}

/** Resolves true if the promise settles within `ms`, false if it is still pending. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return Promise.race([promise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);
}

async function waitFor(check: () => boolean, ms = 2000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const answer = (hub: TestHub, id: string, requestId: string, decision: string): Promise<Response> =>
  fetch(`${hub.base}/api/sessions/${id}/permission`, { method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify({ requestId, decision }) });

describe('holding permission prompts', () => {
  let hub: TestHub;
  beforeEach(async () => {
    hub = await startHub();
  });
  afterEach(async () => {
    await stopHub(hub);
  });

  /**
   * Starts a VS Code session that is asking for permission to run `command`. The pending
   * hook call is wrapped in an object, because an async function would otherwise wait for it.
   */
  async function prompt(id: string, command: string, entrypoint = 'claude-vscode'): Promise<{ pending: Promise<{ status: number; text: string; ms: number }> }> {
    const transcript_path = hub.transcript(id, entrypoint);
    await hook(hub, { session_id: id, transcript_path, hook_event_name: 'PreToolUse', tool_use_id: `t-${command}`, ...bash(command) });
    return { pending: hook(hub, { session_id: id, transcript_path, hook_event_name: 'PermissionRequest', ...bash(command) }) };
  }

  it('answers at once while the setting is off', async () => {
    const result = await (await prompt('s1', 'npm publish')).pending;
    expect(result).toMatchObject({ status: 200, text: '' });
    expect(hub.store.get('s1')?.permission?.requestId).toBeUndefined();
    expect(hub.store.get('s1')?.status).toBe('needs_permission');
  });

  it('holds the prompt when the setting is on, and sends Allow back on the same call', async () => {
    hub.settings.update({ answerPrompts: true });
    const { pending } = await prompt('s1', 'npm publish');
    expect(await settlesWithin(pending, 300)).toBe(false);

    await waitFor(() => Boolean(hub.store.get('s1')?.permission?.requestId));
    const requestId = hub.store.get('s1')?.permission?.requestId as string;
    const state = (await (await fetch(`${hub.base}/api/state`, { headers: auth })).json()) as HubState;
    expect(state.settings.answerPrompts).toBe(true);
    expect(state.sessions[0]?.permission?.requestId).toBe(requestId);

    expect((await answer(hub, 's1', requestId, 'allow')).status).toBe(200);
    const result = await pending;
    expect(JSON.parse(result.text)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
    expect(hub.store.get('s1')).toMatchObject({ status: 'working', activity: 'You allowed it. Continuing…', permission: { answeredWith: 'allow' } });

    // A second click, or a stale one, is refused.
    expect((await answer(hub, 's1', requestId, 'deny')).status).toBe(409);
  });

  it('sends Deny with a reason for the agent', async () => {
    hub.settings.update({ answerPrompts: true });
    const { pending } = await prompt('s1', 'rm -rf build');
    await waitFor(() => Boolean(hub.store.get('s1')?.permission?.requestId));
    await answer(hub, 's1', hub.store.get('s1')?.permission?.requestId as string, 'deny');
    const decision = JSON.parse((await pending).text).hookSpecificOutput.decision;
    expect(decision).toMatchObject({ behavior: 'deny' });
    expect(typeof decision.message).toBe('string');
  });

  it('lets go as soon as the prompt was answered in the chat', async () => {
    hub.settings.update({ answerPrompts: true });
    const { pending } = await prompt('s1', 'npm publish');
    await waitFor(() => Boolean(hub.store.get('s1')?.permission?.requestId));
    const requestId = hub.store.get('s1')?.permission?.requestId as string;

    // VS Code allowed it: the command finished.
    await hook(hub, { session_id: 's1', hook_event_name: 'PostToolUse', tool_use_id: 't-npm publish', ...bash('npm publish') });
    const result = await pending;
    expect(result).toMatchObject({ status: 200, text: '' });
    expect(hub.store.get('s1')?.permission).toBeUndefined();
    expect((await answer(hub, 's1', requestId, 'allow')).status).toBe(409);
  });

  it('keeps holding while an unrelated tool call finishes in parallel', async () => {
    hub.settings.update({ answerPrompts: true });
    const { pending } = await prompt('s1', 'npm publish');
    await waitFor(() => Boolean(hub.store.get('s1')?.permission?.requestId));
    await hook(hub, { session_id: 's1', hook_event_name: 'PostToolUse', tool_use_id: 'other', tool_name: 'Read', tool_input: { file_path: 'C:\\a.md' } });
    expect(await settlesWithin(pending, 200)).toBe(false);
    expect(hub.store.get('s1')?.status).toBe('needs_permission');
  });

  it('lets go when the turn ends or the session closes', async () => {
    hub.settings.update({ answerPrompts: true });
    const { pending: first } = await prompt('s1', 'a');
    await waitFor(() => Boolean(hub.store.get('s1')?.permission?.requestId));
    await hook(hub, { session_id: 's1', hook_event_name: 'Stop' });
    expect((await first).text).toBe('');

    const { pending: second } = await prompt('s2', 'b');
    await waitFor(() => Boolean(hub.store.get('s2')?.permission?.requestId));
    await hook(hub, { session_id: 's2', hook_event_name: 'SessionEnd' });
    expect((await second).text).toBe('');
    expect(hub.desk.size()).toBe(0);
  });

  it('replaces an older held prompt of the same session with the newer one', async () => {
    hub.settings.update({ answerPrompts: true });
    const { pending: older } = await prompt('s1', 'first');
    await waitFor(() => Boolean(hub.store.get('s1')?.permission?.requestId));
    const newer = hook(hub, { session_id: 's1', hook_event_name: 'PermissionRequest', ...bash('second') });
    expect((await older).text).toBe('');
    expect(await settlesWithin(newer, 200)).toBe(false);
    expect(hub.store.get('s1')?.permission?.summary).toBe('Bash: second');
  });

  it('never holds prompts from terminal sessions or plan approvals', async () => {
    hub.settings.update({ answerPrompts: true });
    expect((await (await prompt('cli', 'ls', 'cli')).pending).text).toBe('');

    const transcript_path = hub.transcript('q', 'claude-vscode');
    const plan = await hook(hub, { session_id: 'q', transcript_path, hook_event_name: 'PermissionRequest', tool_name: 'ExitPlanMode', tool_input: { plan: 'x' } });
    expect(plan.text).toBe('');
    expect(hub.desk.size()).toBe(0);
  });

  it('lets a phone allow only what it could see in full, and always deny', async () => {
    hub.settings.update({ answerPrompts: true });
    const { pending } = await prompt('s1', 'npm test');
    await waitFor(() => Boolean(hub.store.get('s1')?.permission?.requestId));
    expect(hub.store.get('s1')?.permission?.phoneMayAllow).toBe(true);
    expect(hub.desk.answer('s1', hub.store.get('s1')!.permission!.requestId!, 'allow', 'remote')).toBe('ok');
    expect(JSON.parse((await pending).text).hookSpecificOutput.decision.behavior).toBe('allow');

    // A small edit carries its whole text as the prompt's detail, so a phone may allow it.
    const small = hub.transcript('s3', 'claude-vscode');
    const smallEdit = { tool_name: 'Edit', tool_input: { file_path: 'C:\\work\\a.ts', old_string: 'a', new_string: 'b' } };
    const smallHeld = hook(hub, { session_id: 's3', transcript_path: small, hook_event_name: 'PermissionRequest', ...smallEdit });
    await waitFor(() => Boolean(hub.store.get('s3')?.permission?.requestId));
    expect(hub.store.get('s3')?.permission?.detail).toContain('Replace:\na\n\nWith:\nb');
    expect(hub.store.get('s3')?.permission?.phoneMayAllow).toBe(true);
    expect(hub.desk.answer('s3', hub.store.get('s3')!.permission!.requestId!, 'allow', 'remote')).toBe('ok');
    expect(JSON.parse((await smallHeld).text).hookSpecificOutput.decision.behavior).toBe('allow');

    // An edit too long to show in full is decided at the computer.
    const transcript_path = hub.transcript('s2', 'claude-vscode');
    const edit = { tool_name: 'Edit', tool_input: { file_path: 'C:\\work\\a.ts', old_string: 'a', new_string: 'b'.repeat(7000) } };
    await hook(hub, { session_id: 's2', transcript_path, hook_event_name: 'PreToolUse', tool_use_id: 'e1', ...edit });
    const held = hook(hub, { session_id: 's2', transcript_path, hook_event_name: 'PermissionRequest', ...edit });
    await waitFor(() => Boolean(hub.store.get('s2')?.permission?.requestId));
    const requestId = hub.store.get('s2')!.permission!.requestId!;
    expect(hub.store.get('s2')?.permission?.phoneMayAllow).toBe(false);
    expect(hub.desk.answer('s2', requestId, 'allow', 'remote')).toBe('refused');
    expect(await settlesWithin(held, 150)).toBe(false);
    expect(hub.desk.answer('s2', requestId, 'deny', 'remote')).toBe('ok');
    expect(JSON.parse((await held).text).hookSpecificOutput.decision.behavior).toBe('deny');
  });

  it('lets go of held prompts when answering is switched off, and a phone answers nothing then', async () => {
    hub.settings.update({ answerPrompts: true });
    const { pending } = await prompt('s1', 'npm test');
    await waitFor(() => Boolean(hub.store.get('s1')?.permission?.requestId));
    const requestId = hub.store.get('s1')!.permission!.requestId!;
    hub.settings.update({ answerPrompts: false });
    // Released with "no opinion": the chat's own prompt decides from now on.
    expect((await pending).text).toBe('');
    expect(hub.desk.size()).toBe(0);
    expect(hub.desk.answer('s1', requestId, 'allow', 'remote')).toBe('gone');
  });

  it('lets go of everything when the hub stops', async () => {
    hub.settings.update({ answerPrompts: true });
    const { pending } = await prompt('s1', 'npm publish');
    await waitFor(() => hub.desk.size() === 1);
    hub.desk.dispose();
    expect((await pending).text).toBe('');
  });

  it('validates answers', async () => {
    const bad = (body: unknown): Promise<Response> =>
      fetch(`${hub.base}/api/sessions/s1/permission`, { method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify(body) });
    expect((await bad({ requestId: 'x', decision: 'maybe' })).status).toBe(400);
    expect((await bad({ decision: 'allow' })).status).toBe(400);
    expect((await bad({ requestId: 'x', decision: 'allow' })).status).toBe(409);
    const crossOrigin = await fetch(`${hub.base}/api/sessions/s1/permission`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example', ...auth },
      body: JSON.stringify({ requestId: 'x', decision: 'allow' }),
    });
    expect(crossOrigin.status).toBe(403);
  });
});

describe('time limit', () => {
  let hub: TestHub;
  beforeAll(async () => {
    hub = await startHub(300);
  });
  afterAll(async () => {
    await stopHub(hub);
  });

  it('lets go after the longest hold, and the buttons disappear', async () => {
    hub.settings.update({ answerPrompts: true });
    const transcript_path = hub.transcript('slow', 'claude-vscode');
    const pending = hook(hub, { session_id: 'slow', transcript_path, hook_event_name: 'PermissionRequest', ...bash('deploy') });
    const result = await pending;
    expect(result.text).toBe('');
    expect(result.ms).toBeGreaterThanOrEqual(250);
    expect(hub.store.get('slow')?.permission?.requestId).toBeUndefined();
    expect(hub.store.get('slow')?.status).toBe('needs_permission');
  });
});

describe('settings', () => {
  it('reads only known values and survives a damaged file', () => {
    expect(parseSettings('{"answerPrompts":true,"x":1}')).toEqual({ answerPrompts: true, showUsage: true });
    expect(parseSettings('{"answerPrompts":"yes"}')).toEqual({ answerPrompts: false, showUsage: true });
    expect(parseSettings('{')).toEqual({ answerPrompts: false, showUsage: true });
    expect(parseSettings('null')).toEqual({ answerPrompts: false, showUsage: true });
    expect(parseSettings('{"showUsage":false}')).toEqual({ answerPrompts: false, showUsage: false });
    expect(parseSettings('{"showUsage":0}')).toEqual({ answerPrompts: false, showUsage: true });
  });

  it('saves changes to disk and announces them', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-settings-'));
    const file = path.join(dir, 'settings.json');
    const store = new SettingsStore(file);
    const seen: boolean[] = [];
    store.on('change', (s) => seen.push(s.answerPrompts));
    expect(store.get()).toEqual({ answerPrompts: false, showUsage: true });
    store.update({ answerPrompts: true });
    store.update({ answerPrompts: true });
    store.update({ answerPrompts: 'no' });
    expect(seen).toEqual([true]);
    expect(new SettingsStore(file).get()).toEqual({ answerPrompts: true, showUsage: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('changes one setting without touching the other', () => {
    const store = new SettingsStore();
    const seen: string[] = [];
    store.on('change', (s) => seen.push(`${s.answerPrompts}/${s.showUsage}`));
    store.update({ answerPrompts: true });
    store.update({ showUsage: false });
    store.update({ showUsage: false });
    store.update({ showUsage: 'yes', answerPrompts: null });
    expect(store.get()).toEqual({ answerPrompts: true, showUsage: false });
    expect(seen).toEqual(['true/true', 'true/false']);
  });

  it('can be read and changed over the API, and screens are told', async () => {
    const hub = await startHub();
    const stream = await fetch(`${hub.base}/api/events`, { headers: auth });
    const reader = (stream.body as ReadableStream<Uint8Array>).getReader();
    await reader.read(); // snapshot

    const changed = await fetch(`${hub.base}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify({ answerPrompts: true }) });
    expect(await changed.json()).toEqual({ answerPrompts: true, showUsage: true });
    const text = new TextDecoder().decode((await reader.read()).value);
    expect(JSON.parse(text.replace(/^data: /, ''))).toEqual({ type: 'settings', settings: { answerPrompts: true, showUsage: true } });
    expect(await (await fetch(`${hub.base}/api/settings`, { headers: auth })).json()).toEqual({ answerPrompts: true, showUsage: true });
    const hidden = await fetch(`${hub.base}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify({ showUsage: false }) });
    expect(await hidden.json()).toEqual({ answerPrompts: true, showUsage: false });
    expect((await fetch(`${hub.base}/api/settings`, { method: 'POST', headers: auth, body: '[1]' })).status).toBe(400);
    await reader.cancel();
    await stopHub(hub);
  });
});

describe('hook timeouts and answered prompts', () => {
  it('gives the permission hook a long timeout and every other hook a short one', () => {
    const config = { port: 47615, token: TOKEN };
    const installed = withWidgetHooks({}, config);
    expect(installed.hooks?.PermissionRequest?.[0]?.hooks?.[0]?.timeout).toBe(1800);
    expect(installed.hooks?.PreToolUse?.[0]?.hooks?.[0]?.timeout).toBe(5);
    expect(hookTimeout('Stop')).toBe(5);

    // Hooks installed by the earlier version (5 s everywhere) count as out of date.
    const old = structuredClone(installed);
    (old.hooks?.PermissionRequest?.[0]?.hooks?.[0] as { timeout: number }).timeout = 5;
    expect(hooksStatus(old, config)).toMatchObject({ stale: true, missing: ['PermissionRequest'] });
  });

  it('does not treat a prompt answered from a screen as blocking when other tools report in', () => {
    const base = { session_id: 's', cwd: 'C:\\r' };
    let session = reduceClaudeHook(undefined, { ...base, hook_event_name: 'PermissionRequest', ...bash('x') }, 1);
    if (!session?.permission) throw new Error('no permission');
    session = { ...session, status: 'working', permission: { ...session.permission, answeredWith: 'allow' } };
    session = reduceClaudeHook(session, { ...base, hook_event_name: 'PostToolUse', tool_use_id: 'r', tool_name: 'Read', tool_input: { file_path: 'a' } }, 2);
    expect(session?.status).toBe('working');
    session = reduceClaudeHook(session, { ...base, hook_event_name: 'PostToolUse', tool_use_id: 'x', ...bash('x') }, 3);
    expect(session?.permission).toBeUndefined();
  });
});
