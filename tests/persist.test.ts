import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeSource, reconcileRestored } from '../src/hub/claude/source';
import { SessionPersister, loadSessions, parseSessions, serialiseSessions } from '../src/hub/persist';
import { newSession, setStatus } from '../src/hub/session';
import { SessionStore } from '../src/hub/store';
import type { AgentSession, SessionStatus } from '../src/shared/types';

const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;
const line = (o: unknown): string => JSON.stringify(o);

function session(id: string, status: SessionStatus, updatedAt: number): AgentSession {
  const s = newSession(id, 'claude-code', 'C:\\repo\\Demo', updatedAt);
  setStatus(s, status, updatedAt);
  return s;
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-persist-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('saving and loading the session list', () => {
  it('gives back what was saved', () => {
    const now = 100 * HOUR;
    const saved = [session('a', 'idle', now - HOUR), { ...session('b', 'working', now - MIN), unread: true, dismissed: true }];
    expect(parseSessions(serialiseSessions(saved, now), now)).toEqual(saved);
  });

  it('drops closed sessions and ones untouched for more than twelve hours', () => {
    const now = 100 * HOUR;
    const text = serialiseSessions([session('fresh', 'idle', now - 11 * HOUR), session('old', 'idle', now - 13 * HOUR), session('closed', 'ended', now - MIN)], now);
    expect(parseSessions(text, now).map((s) => s.id)).toEqual(['fresh']);
  });

  it('skips entries that are not sessions and survives a damaged file', () => {
    const now = 100 * HOUR;
    const good = session('good', 'idle', now);
    const text = JSON.stringify({ version: 1, sessions: [null, 'x', { id: 'half' }, { ...good, status: 'dancing' }, { ...good, steps: 'none' }, good] });
    expect(parseSessions(text, now).map((s) => s.id)).toEqual(['good']);
    expect(parseSessions('{ "version": 1, "sessions": [', now)).toEqual([]);
    expect(parseSessions(JSON.stringify({ version: 99, sessions: [good] }), now)).toEqual([]);
    expect(loadSessions(path.join(dir, 'missing.json'), now)).toEqual([]);
  });

  it('keeps a saved model and effort only when they look like one', () => {
    const now = 100 * HOUR;
    const sessions = [
      { ...session('good', 'idle', now), model: 'claude-opus-5-5', effort: 'xhigh' },
      { ...session('object', 'idle', now), model: { toString: 'x' }, effort: 'xhigh' },
      { ...session('long-effort', 'idle', now), model: 'gpt-6-astra', effort: 'x'.repeat(40) },
    ];
    const loaded = parseSessions(JSON.stringify({ version: 1, sessions }), now);
    expect(loaded.map((s) => [s.id, s.model, s.effort])).toEqual([
      ['good', 'claude-opus-5-5', 'xhigh'],
      ['object', undefined, undefined],
      ['long-effort', 'gpt-6-astra', undefined],
    ]);
  });

  it('writes the store to disk, including dismissed sessions, and leaves no temporary file', () => {
    const file = path.join(dir, 'state', 'sessions.json');
    const store = new SessionStore();
    store.mutate('a', () => session('a', 'idle', Date.now()));
    store.mutate('b', () => session('b', 'working', Date.now()));
    store.dismiss('a');
    new SessionPersister(store, file).flush();

    const loaded = loadSessions(file, Date.now());
    expect(loaded.map((s) => `${s.id}:${s.dismissed}`).sort()).toEqual(['a:true', 'b:false']);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['sessions.json']);
  });
});

describe('store.restore', () => {
  it('adds a saved session but never replaces one that is already there', () => {
    const store = new SessionStore();
    const seen: string[] = [];
    store.on('session', (s) => seen.push(s.id));
    expect(store.restore(session('a', 'idle', 1))).toBe(true);
    expect(store.restore({ ...session('a', 'working', 2), title: 'stale copy' })).toBe(false);
    expect(store.get('a')?.status).toBe('idle');
    expect(store.restore({ ...session('hidden', 'idle', 3), dismissed: true })).toBe(true);
    expect(seen).toEqual(['a']);
    expect(store.visible().map((s) => s.id)).toEqual(['a']);
  });
});

describe('reconcileRestored', () => {
  const now = 100 * HOUR;

  it('leaves a session that was not busy exactly as it was', () => {
    const saved = { ...session('a', 'idle', now - HOUR), unread: true };
    expect(reconcileRestored(saved, 'working', MIN, now)).toEqual(saved);
  });

  it('flags a session that finished while the hub was not running', () => {
    const saved = session('a', 'working', now - HOUR);
    saved.steps.push({ id: 's', kind: 'terminal', label: 'Run build', status: 'running', startedAt: 1 });
    const result = reconcileRestored(saved, 'finished', 40 * MIN, now);
    expect(result).toMatchObject({ status: 'idle', unread: true, activity: 'Finished, waiting for you', statusSince: now - 40 * MIN });
    expect(result.steps[0]?.status).toBe('done');
  });

  it('keeps a working session working only if its transcript changed recently', () => {
    const saved = session('a', 'working', now - HOUR);
    expect(reconcileRestored(saved, 'working', 2 * MIN, now).status).toBe('working');
    expect(reconcileRestored(saved, 'working', 30 * MIN, now)).toMatchObject({ status: 'idle', unread: false });
  });

  it('keeps a session waiting on a prompt for as long as its turn is still open', () => {
    const saved = session('a', 'needs_permission', now - 5 * HOUR);
    saved.permission = { toolName: 'Bash', summary: 'Bash: deploy', requestedAt: 1 };
    expect(reconcileRestored(saved, 'working', 5 * HOUR, now)).toMatchObject({ status: 'needs_permission', permission: { summary: 'Bash: deploy' } });
    const ended = reconcileRestored(saved, 'finished', HOUR, now);
    expect(ended.status).toBe('idle');
    expect(ended.permission).toBeUndefined();
  });

  it('treats a busy session with no readable transcript as quiet, without flagging it', () => {
    expect(reconcileRestored(session('a', 'working', now - HOUR), undefined, undefined, now)).toMatchObject({ status: 'idle', unread: false });
  });
});

describe('ClaudeSource.restore', () => {
  it('checks each saved session against its transcript and ignores paths outside its folder', async () => {
    const root = path.join(dir, 'projects');
    fs.mkdirSync(path.join(root, 'p'), { recursive: true });
    const finishedFile = path.join(root, 'p', 'done.jsonl');
    fs.writeFileSync(finishedFile, line({ type: 'assistant', message: { stop_reason: 'end_turn' } }));
    const outside = path.join(dir, 'outside.jsonl');
    fs.writeFileSync(outside, line({ type: 'assistant', message: { stop_reason: 'end_turn' } }));

    const now = Date.now();
    const done = { ...session('done', 'working', now - HOUR), transcriptPath: finishedFile };
    const untrusted = { ...session('untrusted', 'working', now - HOUR), transcriptPath: outside };
    const codex: AgentSession = { ...session('codex', 'idle', now), provider: 'codex' };

    const store = new SessionStore();
    const source = new ClaudeSource(store, Date.now, root);
    expect(await source.restore([done, untrusted, codex])).toBe(2);
    expect(store.get('done')).toMatchObject({ status: 'idle', unread: true });
    expect(store.get('untrusted')).toMatchObject({ status: 'idle', unread: false, transcriptPath: undefined });
    expect(store.get('codex')).toBeUndefined();
  });

  it('picks up a model switched while the hub was away, and keeps the saved one when the transcript has none', async () => {
    const root = path.join(dir, 'projects');
    fs.mkdirSync(path.join(root, 'p'), { recursive: true });
    const switched = path.join(root, 'p', 'switched.jsonl');
    fs.writeFileSync(switched, line({ type: 'assistant', effort: 'high', message: { model: 'claude-fable-5-2', stop_reason: 'end_turn' } }));
    const empty = path.join(root, 'p', 'empty.jsonl');
    fs.writeFileSync(empty, line({ type: 'user', message: { content: 'hi' } }));

    const now = Date.now();
    const saved = (id: string, file: string): AgentSession => ({ ...session(id, 'idle', now), transcriptPath: file, model: 'claude-opus-5-5', effort: 'xhigh' });
    const store = new SessionStore();
    await new ClaudeSource(store, Date.now, root).restore([saved('switched', switched), saved('empty', empty)]);
    expect(store.get('switched')).toMatchObject({ model: 'claude-fable-5-2', effort: 'high' });
    expect(store.get('empty')).toMatchObject({ model: 'claude-opus-5-5', effort: 'xhigh' });
  });
});
