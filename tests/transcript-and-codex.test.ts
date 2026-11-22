import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findRecentTranscripts, hostFromEntrypoint, parseTranscriptMeta, readTranscriptMeta } from '../src/hub/claude/transcript';
import { newCodexSession, parseCodexMeta, reduceCodexLine, type CodexLine } from '../src/hub/codex/reducer';
import { CodexWatcher } from '../src/hub/codex/watcher';
import { SessionStore } from '../src/hub/store';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-files-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const line = (o: unknown): string => JSON.stringify(o);

describe('Claude Code transcript reader', () => {
  it('maps entrypoints to hosts', () => {
    expect(hostFromEntrypoint('claude-vscode')).toBe('vscode');
    expect(hostFromEntrypoint('claude-desktop')).toBe('desktop');
    expect(hostFromEntrypoint('cli')).toBe('terminal');
    expect(hostFromEntrypoint('sdk-cli')).toBe('sdk');
    expect(hostFromEntrypoint(undefined)).toBe('unknown');
  });

  it('takes the latest generated title and unescapes the Windows folder', () => {
    const head = line({ type: 'user', entrypoint: 'claude-vscode', cwd: 'c:\\Users\\me\\My Repo' });
    const tailText = ['{"type":"ai-ti', line({ type: 'ai-title', aiTitle: 'First title' }), line({ type: 'ai-title', aiTitle: 'Second title' })].join('\n');
    expect(parseTranscriptMeta(head, tailText)).toEqual({ title: 'Second title', cwd: 'c:\\Users\\me\\My Repo', entrypoint: 'claude-vscode' });
  });

  it('prefers a name the user gave the session', () => {
    const tailText = [line({ type: 'custom-title', customTitle: 'My name' }), line({ type: 'ai-title', aiTitle: 'Generated' })].join('\n');
    expect(parseTranscriptMeta('', tailText).title).toBe('My name');
  });

  it('reads the model and effort of the latest reply in the main conversation', () => {
    const reply = (model: string, extra: Record<string, unknown> = {}): string =>
      line({ type: 'assistant', effort: 'xhigh', perTurnEffort: 'xhigh', message: { model, stop_reason: 'end_turn' }, ...extra });
    const tailText = [
      '"type":"assistant","cut in half',
      reply('claude-fable-5-2', { effort: 'high' }),
      reply('claude-opus-5-5'),
      // A subagent's reply and Claude Code's own placeholder do not count.
      reply('claude-haiku-5-5', { isSidechain: true }),
      line({ type: 'assistant', perTurnEffort: 'xhigh', message: { model: '<synthetic>' } }),
      line({ type: 'user', message: { content: 'next question' } }),
    ].join('\n');
    expect(parseTranscriptMeta('', tailText)).toMatchObject({ model: 'claude-opus-5-5', effort: 'xhigh' });
  });

  it('falls back to the per-turn effort and leaves out what is missing or malformed', () => {
    expect(parseTranscriptMeta('', line({ type: 'assistant', perTurnEffort: 'High', message: { model: 'claude-sonnet-5-5' } }))).toMatchObject({
      model: 'claude-sonnet-5-5',
      effort: 'high',
    });
    expect(parseTranscriptMeta('', line({ type: 'assistant', message: { model: 'claude-haiku-5-5' } })).effort).toBeUndefined();
    const junk = parseTranscriptMeta('', line({ type: 'assistant', effort: 'xhigh', message: { model: 'not a <model> id' } }));
    expect(junk.model).toBeUndefined();
    expect(junk.effort).toBeUndefined();
    expect(parseTranscriptMeta('', line({ type: 'assistant', effort: '<b>bold</b>', message: { model: 'claude-opus-5-5' } })).effort).toBeUndefined();
  });

  it('reads a real file and returns nothing for a missing one', async () => {
    const file = path.join(dir, 'abc.jsonl');
    fs.writeFileSync(file, [line({ type: 'user', entrypoint: 'claude-desktop', cwd: '/repo' }), line({ type: 'ai-title', aiTitle: 'Hello' })].join('\n'));
    expect(await readTranscriptMeta(file)).toEqual({ title: 'Hello', cwd: '/repo', entrypoint: 'claude-desktop', lastTurn: 'working' });
    expect(await readTranscriptMeta(path.join(dir, 'missing.jsonl'))).toEqual({});
  });

  it('finds only recently changed transcripts', async () => {
    const project = path.join(dir, 'c--repo');
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(project, 'new.jsonl'), '{}');
    fs.writeFileSync(path.join(project, 'old.jsonl'), '{}');
    fs.writeFileSync(path.join(project, 'notes.txt'), 'x');
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(path.join(project, 'old.jsonl'), hourAgo, hourAgo);
    const found = await findRecentTranscripts(dir, 10 * 60 * 1000, Date.now());
    expect(found.map((f) => f.sessionId)).toEqual(['new']);
    expect(await findRecentTranscripts(path.join(dir, 'nope'), 1000, Date.now())).toEqual([]);
  });
});

const META = { id: 'thread-1', cwd: 'C:\\work\\Demo', originator: 'Codex Desktop', source: 'vscode', thread_source: 'user' };
const event = (payload: Record<string, unknown>, ordinal = 1): CodexLine => ({ type: 'event_msg', ordinal, payload });

describe('Codex reducer', () => {
  it('reads session metadata and recognises internal threads', () => {
    expect(parseCodexMeta(META)).toEqual({ id: 'thread-1', cwd: 'C:\\work\\Demo', host: 'codex-desktop', userThread: true });
    expect(parseCodexMeta({ ...META, thread_source: 'guardian_review', source: { subagent: {} } })?.userThread).toBe(false);
    expect(parseCodexMeta({ cwd: 'x' })).toBeUndefined();
  });

  it('follows a turn from start to finish', () => {
    const meta = parseCodexMeta(META);
    if (!meta) throw new Error('no meta');
    let session = newCodexSession(meta, 1);
    expect(session).toMatchObject({ provider: 'codex', host: 'codex-desktop', project: 'Demo', status: 'idle' });

    session = reduceCodexLine(session, event({ type: 'task_started' }), 2);
    expect(session).toMatchObject({ status: 'working', activity: 'Thinking…' });

    session = reduceCodexLine(session, event({ type: 'item_completed', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: 'Make a chair' }] } }), 3);
    expect(session).toMatchObject({ title: 'Make a chair', titleSource: 'prompt' });

    session = reduceCodexLine(
      session,
      event({ type: 'item_completed', item: { type: 'CommandExecution', id: 'c1', command: ['powershell', '-Command', 'dir'], status: 'failed', aggregated_output: 'a\nb\n' } }),
      4,
    );
    expect(session.steps).toEqual([expect.objectContaining({ id: 'c1', kind: 'terminal', label: 'Run dir', status: 'failed' })]);
    expect(session.terminal).toEqual({ command: 'dir', output: 'a\nb', running: false, failed: true });
    expect(session.activity).toBe('Run dir');

    session = reduceCodexLine(session, event({ type: 'item_completed', item: { type: 'FileChange', id: 'f1', changes: { 'C:\\work\\Demo\\a.py': {}, 'C:\\work\\Demo\\b.py': {} } } }), 5);
    expect(session.steps[1]?.label).toBe('Edit a.py and 1 more');

    session = reduceCodexLine(session, event({ type: 'item_completed', item: { type: 'McpToolCall', id: 'm1', server: 'cua_repl', tool: 'js', arguments: { title: 'Finding the window' } } }), 6);
    expect(session.steps[2]).toMatchObject({ kind: 'mcp', label: 'cua repl: Finding the window' });

    session = reduceCodexLine(session, event({ type: 'task_complete', last_agent_message: 'Done.' }), 7);
    expect(session).toMatchObject({ status: 'idle', lastMessage: 'Done.', activity: 'Finished, waiting for you' });
  });

  it('takes the model and effort from the context line of each turn', () => {
    const meta = parseCodexMeta(META);
    if (!meta) throw new Error('no meta');
    const context = (payload: Record<string, unknown>): CodexLine => ({ type: 'turn_context', payload });
    const session = newCodexSession(meta, 1);

    const first = reduceCodexLine(session, context({ model: 'gpt-6-astra', effort: 'xhigh', summary: 'none' }), 2);
    // Knowing the model is not activity, so the session does not look busier than it is.
    expect(first).toMatchObject({ model: 'gpt-6-astra', effort: 'xhigh', updatedAt: 1, status: 'idle' });
    expect(reduceCodexLine(first, context({ model: 'gpt-6-astra', effort: 'xhigh' }), 3)).toBe(first);

    const fromMode = reduceCodexLine(first, context({ model: 'gpt-5.1-codex-max', collaboration_mode: { mode: 'default', settings: { reasoning_effort: 'high' } } }), 4);
    expect(fromMode).toMatchObject({ model: 'gpt-5.1-codex-max', effort: 'high' });
    expect(reduceCodexLine(fromMode, context({ model: 42, effort: 'low' }), 5)).toBe(fromMode);
    expect(reduceCodexLine(fromMode, { type: 'turn_context' }, 5)).toBe(fromMode);
  });

  it('returns the same object for lines it does not use', () => {
    const meta = parseCodexMeta(META);
    if (!meta) throw new Error('no meta');
    const session = newCodexSession(meta, 1);
    expect(reduceCodexLine(session, { type: 'response_item', payload: { type: 'reasoning' } }, 2)).toBe(session);
    expect(reduceCodexLine(session, event({ type: 'token_count' }), 2)).toBe(session);
  });
});

describe('CodexWatcher', () => {
  /** Builds a fake Codex home with one session file dated today. */
  function sessionFile(home: string, name: string, lines: unknown[]): string {
    const d = new Date();
    const folder = path.join(home, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, name);
    fs.writeFileSync(file, lines.map((l) => `${line(l)}\n`).join(''));
    return file;
  }

  it('lists a live user thread, names it from the index and follows appended lines', async () => {
    const file = sessionFile(dir, 'rollout-1.jsonl', [
      { type: 'session_meta', payload: META },
      { type: 'turn_context', payload: { model: 'gpt-6-astra', effort: 'xhigh' } },
      event({ type: 'task_started' }),
    ]);
    fs.writeFileSync(path.join(dir, 'session_index.jsonl'), `${line({ id: 'thread-1', thread_name: 'Chair design' })}\n`);
    const store = new SessionStore();
    const watcher = new CodexWatcher(store, dir);

    await watcher.poll();
    expect(store.get('thread-1')).toMatchObject({ title: 'Chair design', status: 'working', model: 'gpt-6-astra', effort: 'xhigh' });

    fs.appendFileSync(file, `${line(event({ type: 'task_complete', last_agent_message: 'Finished' }, 2))}\n`);
    await watcher.poll();
    expect(store.get('thread-1')).toMatchObject({ status: 'idle', lastMessage: 'Finished' });
  });

  it('ignores internal threads and old files', async () => {
    sessionFile(dir, 'rollout-internal.jsonl', [{ type: 'session_meta', payload: { ...META, id: 'internal', thread_source: 'guardian_review' } }]);
    const old = sessionFile(dir, 'rollout-old.jsonl', [{ type: 'session_meta', payload: { ...META, id: 'old' } }]);
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(old, hourAgo, hourAgo);
    const store = new SessionStore();
    await new CodexWatcher(store, dir).poll();
    expect(store.visible()).toEqual([]);
  });

  it('reports that Codex is not installed when there is no sessions folder', () => {
    expect(new CodexWatcher(new SessionStore(), path.join(dir, 'nothing')).start()).toBe(false);
  });
});
