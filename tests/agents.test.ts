import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_IMAGES, parseImage, parseInstruction, parseModel } from '../src/hub/agents/input';
import { ProjectList, isExcludedProject, isTrustedProject, mergeProjects, normalizeProjectPath, projectRoots, transcriptFolderName } from '../src/hub/agents/projects';
import { AgentRunner, MAX_RUNNING_CHATS, type SdkModule, type SdkQuery, type SdkUserMessage, chatEnvironment, userMessage } from '../src/hub/agents/runner';
import { parseConversation } from '../src/hub/claude/conversation';
import { MAX_DETAIL_CHARS, describeDetail } from '../src/hub/claude/describe';
import { type HeldAnswer, PermissionDesk, phoneMayAllow } from '../src/hub/claude/permissions';
import { reduceClaudeHook } from '../src/hub/claude/reducer';
import { ClaudeSource, reconcileRestored } from '../src/hub/claude/source';
import { HubServer } from '../src/hub/server';
import { SettingsStore } from '../src/hub/settings';
import { SessionStore } from '../src/hub/store';
import { newSession } from '../src/hub/session';
import { claudeSessionUrl, cleanPrefill } from '../src/desktop/vscode';
import { filterProjects } from '../src/ui/chat';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9]).toString('base64');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01]).toString('base64');

async function waitFor(check: () => boolean, ms = 2000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('the project list', () => {
  it('writes paths one way and refuses anything that is not an absolute local path', () => {
    expect(normalizeProjectPath('c:/Users/Alex/source/repos/Agent-widget/')).toBe('C:\\Users\\Alex\\source\\repos\\Agent-widget');
    expect(normalizeProjectPath('C:\\a\\\\b')).toBe('C:\\a\\b');
    expect(normalizeProjectPath('C:\\')).toBeUndefined();
    expect(normalizeProjectPath('relative\\path')).toBeUndefined();
    expect(normalizeProjectPath('\\\\server\\share\\x')).toBeUndefined();
    expect(normalizeProjectPath('C:\\repos\\..\\Windows')).toBeUndefined();
    expect(normalizeProjectPath('')).toBeUndefined();
  });

  it('names transcript folders the way Claude Code does', () => {
    expect(transcriptFolderName('C:\\Users\\Alex\\source\\repos\\Agent-widget')).toBe('C--Users-Alex-source-repos-Agent-widget');
  });

  it('leaves out the home folder, application data, Claude Code folders and Windows', () => {
    const home = 'C:\\Users\\Alex';
    expect(isExcludedProject('C:\\Users\\Alex', home)).toBe(true);
    expect(isExcludedProject('C:\\Users\\Alex\\AppData\\Local\\Temp\\x', home)).toBe(true);
    expect(isExcludedProject('C:\\Users\\Alex\\source\\repos\\a\\.claude\\worktrees\\w', home)).toBe(true);
    expect(isExcludedProject('C:\\Windows\\System32', home)).toBe(true);
    expect(isExcludedProject('C:\\Users\\Alex\\source\\repos\\a', home)).toBe(false);
  });

  it('merges the sources: each folder once, most recently used first, existing folders only', () => {
    const list = mergeProjects(
      {
        home: 'C:\\Users\\Alex',
        configured: ['C:/Users/Alex/source/repos/Alpha', 'C:/Users/Alex/source/repos/beta', 'C:/Users/Alex', 'C:/Users/Alex/source/repos/gone'],
        transcriptFolders: new Map([['C--Users-Alex-source-repos-beta', 500]]),
        sessions: [{ cwd: 'c:\\users\\alex\\source\\repos\\alpha', updatedAt: 300 }],
        discovered: ['C:\\Users\\Alex\\source\\repos\\gamma'],
      },
      (p) => !p.endsWith('gone'),
    );
    expect(list.map((p) => [p.name, p.lastUsedAt])).toEqual([
      ['beta', 500],
      ['Alpha', 300],
      ['gamma', undefined],
    ]);
  });

  it('searches the folders that hold several known projects, but never the home folder', () => {
    expect(projectRoots(['C:\\repos\\a', 'C:\\repos\\b', 'C:\\work\\c', 'C:\\Users\\Alex\\x', 'C:\\Users\\Alex\\y'], 'C:\\Users\\Alex')).toEqual(['C:\\repos']);
  });

  describe('built from files', () => {
    let root: string;
    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-projects-'));
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it('finds configured projects and their neighbours, and only lists folders can be chosen', async () => {
      const home = path.join(root, 'home');
      const repos = path.join(root, 'repos');
      for (const [name, marker] of [['alpha', '.git'], ['beta', 'package.json'], ['gamma', 'CLAUDE.md'], ['notes', '']] as const) {
        fs.mkdirSync(path.join(repos, name), { recursive: true });
        if (marker) fs.writeFileSync(path.join(repos, name, marker), '');
      }
      fs.mkdirSync(path.join(home, '.claude', 'projects', transcriptFolderName(path.join(repos, 'beta'))), { recursive: true });
      const forward = (p: string): string => p.replace(/\\/g, '/');
      fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ projects: { [forward(path.join(repos, 'alpha'))]: {}, [forward(path.join(repos, 'beta'))]: {}, [forward(home)]: {} } }));

      const projects = new ProjectList({ sessions: () => [], home });
      const names = (await projects.list()).map((p) => p.name);
      expect(names[0]).toBe('beta'); // used most recently (it has a transcript folder)
      expect(new Set(names)).toEqual(new Set(['alpha', 'beta', 'gamma']));
      expect((await projects.find(path.join(repos, 'GAMMA')))?.name).toBe('gamma');
      expect(await projects.find(path.join(repos, 'notes'))).toBeUndefined();
      expect(await projects.find(home)).toBeUndefined();
      expect(await projects.find(`${path.join(repos, 'alpha')}\\..\\notes`)).toBeUndefined();
      expect(await projects.find(42)).toBeUndefined();
    });

    it('works without ~/.claude.json', async () => {
      const projects = new ProjectList({ sessions: () => [], home: path.join(root, 'nobody') });
      expect(await projects.list()).toEqual([]);
    });
  });

  it('filters by every word of the search, on the screen', () => {
    const list = [
      { path: 'C:\\repos\\Agent-widget', name: 'Agent-widget' },
      { path: 'C:\\repos\\Example-Website', name: 'Example-Website' },
    ];
    expect(filterProjects(list, 'example web').map((p) => p.name)).toEqual(['Example-Website']);
    expect(filterProjects(list, '  ')).toHaveLength(2);
    expect(filterProjects(list, 'repos agent')).toHaveLength(1);
  });
});

describe('instructions from screens', () => {
  it('accepts text and real pictures', () => {
    const result = parseInstruction({ text: '  Fix the button  ', images: [{ mediaType: 'image/jpeg', data: JPEG }, { mediaType: 'image/png', data: PNG }] });
    expect(result).toEqual({ text: 'Fix the button', images: [{ mediaType: 'image/jpeg', data: JPEG }, { mediaType: 'image/png', data: PNG }] });
    expect(parseInstruction({ images: [{ mediaType: 'image/png', data: PNG }] })).toMatchObject({ text: '' });
  });

  it('refuses what is not an instruction', () => {
    expect(parseInstruction(undefined)).toHaveProperty('error');
    expect(parseInstruction({ text: '' })).toHaveProperty('error');
    expect(parseInstruction({ text: 5 })).toHaveProperty('error');
    expect(parseInstruction({ text: 'x'.repeat(20_001) })).toHaveProperty('error');
    expect(parseInstruction({ text: '/permissions' })).toHaveProperty('error');
    expect(parseInstruction({ text: '! rm -rf .' })).toHaveProperty('error');
    expect(parseInstruction({ text: 'ok', images: 'nope' })).toHaveProperty('error');
    expect(parseInstruction({ text: 'ok', images: Array.from({ length: MAX_IMAGES + 1 }, () => ({ mediaType: 'image/png', data: PNG })) })).toHaveProperty('error');
  });

  it('checks that a picture is what it claims to be', () => {
    expect(parseImage({ mediaType: 'image/png', data: JPEG })).toBeUndefined();
    expect(parseImage({ mediaType: 'image/svg+xml', data: PNG })).toBeUndefined();
    expect(parseImage({ mediaType: 'image/png', data: `${PNG.slice(0, -4)}!!!!` })).toBeUndefined();
    expect(parseImage({ mediaType: 'image/png', data: Buffer.from('<script>alert(1)</script>xxxx').toString('base64') })).toBeUndefined();
    expect(parseImage({ mediaType: 'image/png' })).toBeUndefined();
    expect(parseImage(null)).toBeUndefined();
  });

  it('knows the models', () => {
    expect(parseModel('haiku')).toBe('haiku');
    expect(parseModel('claude-opus-5-5')).toBe('default');
    expect(parseModel(undefined)).toBe('default');
  });
});

describe('the detail of a permission prompt', () => {
  it('shows the whole edit, new file or long command', () => {
    expect(describeDetail('Edit', { file_path: 'C:\\a.ts', old_string: 'x', new_string: 'y' })).toBe('File: C:\\a.ts\n\nReplace:\nx\n\nWith:\ny');
    expect(describeDetail('Edit', { file_path: 'a', old_string: 'x', new_string: 'y', replace_all: true })).toContain('Replace (every occurrence):');
    expect(describeDetail('Write', { file_path: 'b', content: 'hello' })).toBe('File: b\n\nhello');
    expect(describeDetail('MultiEdit', { file_path: 'c', edits: [{ old_string: '1', new_string: '2' }, { old_string: '3', new_string: '4' }] })).toContain('Change 2. Replace:\n3\n\nWith:\n4');
    expect(describeDetail('Bash', { command: `echo ${'x'.repeat(400)}` })).toContain('echo xxx');
    expect(describeDetail('Bash', { command: 'git status\ngit diff' })).toBe('git status\ngit diff');
  });

  it('is left out when the summary already shows everything, or when it is too long', () => {
    expect(describeDetail('Bash', { command: 'npm test' })).toBeUndefined();
    expect(describeDetail('Read', { file_path: 'a' })).toBeUndefined();
    expect(describeDetail('Write', { file_path: 'b', content: 'x'.repeat(MAX_DETAIL_CHARS) })).toBeUndefined();
    expect(describeDetail('MultiEdit', { file_path: 'c', edits: 'nope' })).toBeUndefined();
  });

  it('lets a phone allow an edit only when the detail shows all of it', () => {
    const input = { file_path: 'C:\\work\\a.ts', old_string: 'a', new_string: 'b' };
    const detail = describeDetail('Edit', input);
    expect(phoneMayAllow('Edit', input, 'Edit: C:\\work\\a.ts', detail)).toBe(true);
    expect(phoneMayAllow('Edit', input, 'Edit: C:\\work\\a.ts')).toBe(false);
    expect(phoneMayAllow('Write', { file_path: 'C:\\work\\.mcp.json', content: '{}' }, 'Write: C:\\work\\.mcp.json', 'File: C:\\work\\.mcp.json\n\n{}')).toBe(false);
    expect(phoneMayAllow('Write', { file_path: 'C:\\work\\.git\\hooks\\pre-commit', content: 'x' }, 'Write', 'File: x')).toBe(false);
    expect(phoneMayAllow('mcp__github__create_issue', {}, 'MCP: github', 'x')).toBe(false);
    const long = `echo ${'x'.repeat(400)}`;
    expect(phoneMayAllow('Bash', { command: long }, `Bash: ${'x'.repeat(230)}…`, long)).toBe(true);
  });
});

describe('a chat thread from a transcript', () => {
  const row = (o: Record<string, unknown>): string => JSON.stringify(o);
  const transcript = [
    '{"partial line from the middle',
    row({ type: 'user', message: { role: 'user', content: 'Fix the login button' }, timestamp: '2026-11-22T10:00:00Z' }),
    row({ type: 'user', isMeta: true, message: { role: 'user', content: 'meta' } }),
    row({ type: 'user', message: { role: 'user', content: '<command-name>/clear</command-name>' } }),
    row({ type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }] } }),
    row({ type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Looking at it.' }] } }),
    row({ type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } }),
    row({ type: 'user', toolUseResult: {}, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file' }] } }),
    row({ type: 'assistant', isSidechain: true, message: { id: 's1', role: 'assistant', content: [{ type: 'text', text: 'subagent talk' }] } }),
    row({ type: 'assistant', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'Fixed.' }] } }),
    row({ type: 'assistant', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'Run the tests.' }] } }),
    row({ type: 'user', message: { role: 'user', content: [{ type: 'image', source: {} }, { type: 'text', text: 'Like this?' }] } }),
    row({ type: 'user', message: { role: 'user', content: '[Request interrupted by user]' } }),
  ].join('\n');

  it('keeps what the user wrote and what Claude said, in order', () => {
    const { entries, truncated } = parseConversation(transcript);
    expect(truncated).toBe(false);
    expect(entries).toEqual([
      { role: 'user', text: 'Fix the login button', at: Date.parse('2026-11-22T10:00:00Z'), images: undefined },
      { role: 'assistant', text: 'Looking at it.', at: undefined },
      { role: 'assistant', text: 'Fixed.\n\nRun the tests.', at: undefined },
      { role: 'user', text: 'Like this?', at: undefined, images: 1 },
    ]);
  });

  it('keeps the latest messages only, and says so', () => {
    const many = Array.from({ length: 10 }, (_, i) => row({ type: 'user', message: { role: 'user', content: `m${i}` } })).join('\n');
    const result = parseConversation(many, false, 4);
    expect(result.entries.map((e) => e.text)).toEqual(['m6', 'm7', 'm8', 'm9']);
    expect(result.truncated).toBe(true);
    expect(parseConversation(row({ type: 'user', message: { role: 'user', content: 'x'.repeat(9000) } })).entries[0]!.text.length).toBe(8000);
  });
});

/** A stand-in for the Agent SDK: records what the runner asks for and lets the test play Claude Code. */
class FakeQuery implements SdkQuery {
  readonly inputs: SdkUserMessage[] = [];
  closed = false;
  interrupted = 0;
  private readonly outbox: Array<Record<string, unknown>> = [];
  private ended = false;
  private wake: (() => void) | undefined;

  constructor(
    readonly options: Record<string, unknown>,
    prompt: AsyncIterable<SdkUserMessage>,
  ) {
    void (async () => {
      for await (const message of prompt) {
        this.inputs.push(message);
      }
      this.end();
    })();
  }

  emit(message: Record<string, unknown>): void {
    this.outbox.push(message);
    this.wake?.();
  }

  end(): void {
    this.ended = true;
    this.wake?.();
  }

  ask(toolName: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<HeldAnswer> {
    const canUseTool = this.options.canUseTool as (t: string, i: Record<string, unknown>, o: { signal: AbortSignal }) => Promise<HeldAnswer>;
    return canUseTool(toolName, input, { signal: signal ?? new AbortController().signal });
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Record<string, unknown>> {
    while (true) {
      const next = this.outbox.shift();
      if (next) yield next;
      else if (this.ended) return;
      else
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
    }
  }

  interrupt(): Promise<unknown> {
    this.interrupted += 1;
    return Promise.resolve();
  }

  close(): void {
    this.closed = true;
    this.end();
  }
}

describe('chats the hub runs itself', () => {
  let store: SessionStore;
  let settings: SettingsStore;
  let desk: PermissionDesk;
  let runner: AgentRunner;
  let queries: FakeQuery[];
  const project = { path: 'C:\\repos\\alpha', name: 'alpha' };

  beforeEach(() => {
    store = new SessionStore();
    settings = new SettingsStore();
    desk = new PermissionDesk(store, settings, async () => 'widget', () => undefined);
    queries = [];
    const sdk: SdkModule = {
      query: ({ prompt, options }) => {
        const q = new FakeQuery(options, prompt);
        queries.push(q);
        return q;
      },
    };
    runner = new AgentRunner({ store, desk, log: () => undefined, loadSdk: async () => sdk, env: { PATH: 'x', CLAUDE_CODE_ENTRYPOINT: 'claude-vscode', CLAUDECODE: '1', ANTHROPIC_API_KEY: 'k', ELECTRON_RUN_AS_NODE: '1' } });
  });

  afterEach(() => {
    runner.dispose();
    desk.dispose();
  });

  it('starts Claude Code in the project, asking before acting, with the user settings and a clean environment', async () => {
    const id = await runner.start(project, 'Fix the login button', [{ mediaType: 'image/png', data: PNG }], 'haiku');
    expect(typeof id).toBe('string');
    const session = store.get(id as string)!;
    expect(session).toMatchObject({ host: 'widget', cwd: project.path, project: 'alpha', status: 'working', title: 'Fix the login button', titleSource: 'prompt' });
    expect(session.transcriptPath).toMatch(/C--repos-alpha[\\/].+\.jsonl$/);

    const q = queries[0]!;
    expect(q.options).toMatchObject({ cwd: project.path, permissionMode: 'default', sessionId: id, model: 'haiku', settingSources: ['user', 'project', 'local'] });
    expect(q.options.resume).toBeUndefined();
    // The API key is passed on, so the chat uses it instead of the Claude Code login.
    expect(q.options.env).toEqual({ PATH: 'x', ANTHROPIC_API_KEY: 'k' });
    await waitFor(() => q.inputs.length === 1);
    expect(q.inputs[0]!.message.content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
      { type: 'text', text: 'Fix the login button' },
    ]);
  });

  it('shows its permission prompts on every screen and sends the answer back', async () => {
    const id = (await runner.start(project, 'go', [], 'default')) as string;
    const q = queries[0]!;
    expect(q.options.model).toBeUndefined();
    const pending = q.ask('Bash', { command: 'npm test' });
    await waitFor(() => Boolean(store.get(id)?.permission?.requestId));
    const permission = store.get(id)!.permission!;
    expect(store.get(id)!.status).toBe('needs_permission');
    expect(permission).toMatchObject({ toolName: 'Bash', summary: 'Bash: npm test', phoneMayAllow: true });

    expect(desk.answer(id, permission.requestId!, 'allow')).toBe('ok');
    expect(await pending).toEqual({ behavior: 'allow', updatedInput: { command: 'npm test' } });
    expect(store.get(id)!.status).toBe('working');
  });

  it('keeps the prompt answerable when the hook event about it arrives too', async () => {
    const id = (await runner.start(project, 'go', [], 'default')) as string;
    const pending = queries[0]!.ask('Edit', { file_path: 'C:\\repos\\alpha\\a.ts', old_string: 'a', new_string: 'b' });
    await waitFor(() => Boolean(store.get(id)?.permission?.requestId));
    const requestId = store.get(id)!.permission!.requestId!;
    // The hook's PermissionRequest replaces the prompt on the session, without the request id.
    store.mutate(id, (prev) => reduceClaudeHook(prev, { session_id: id, hook_event_name: 'PermissionRequest', tool_name: 'Edit', tool_input: { file_path: 'C:\\repos\\alpha\\a.ts', old_string: 'a', new_string: 'b' } }, Date.now()));
    expect(store.get(id)!.permission!.requestId).toBe(requestId);
    expect(desk.answer(id, requestId, 'deny')).toBe('ok');
    expect(await pending).toEqual({ behavior: 'deny', message: 'The user denied this in Agent Widget.' });
  });

  it('answers its questions with the chosen options', async () => {
    const id = (await runner.start(project, 'go', [], 'default')) as string;
    const input = { questions: [{ question: 'Which one?', header: 'Pick', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] }] };
    const pending = queries[0]!.ask('AskUserQuestion', input);
    await waitFor(() => Boolean(store.get(id)?.question?.requestId));
    expect(store.get(id)!.status).toBe('asking');
    expect(desk.answerQuestion(id, store.get(id)!.question!.requestId!, [{ choices: [1] }])).toBe('ok');
    expect(await pending).toEqual({ behavior: 'allow', updatedInput: { ...input, answers: { 'Which one?': 'B' } } });
  });

  it('shows prompts one at a time', async () => {
    const id = (await runner.start(project, 'go', [], 'default')) as string;
    const first = queries[0]!.ask('Bash', { command: 'one' });
    const second = queries[0]!.ask('Bash', { command: 'two' });
    await waitFor(() => store.get(id)?.permission?.summary === 'Bash: one' && Boolean(store.get(id)?.permission?.requestId));
    desk.answer(id, store.get(id)!.permission!.requestId!, 'allow');
    expect(await first).toMatchObject({ behavior: 'allow' });
    await waitFor(() => store.get(id)?.permission?.summary === 'Bash: two' && Boolean(store.get(id)?.permission?.requestId));
    desk.answer(id, store.get(id)!.permission!.requestId!, 'deny');
    expect(await second).toMatchObject({ behavior: 'deny' });
  });

  it('applies the phone rules: only what it could see in full, and nothing while answering is off', async () => {
    const id = (await runner.start(project, 'go', [], 'default')) as string;
    const pending = queries[0]!.ask('mcp__github__create_issue', { title: 'x' });
    await waitFor(() => Boolean(store.get(id)?.permission?.requestId));
    const requestId = store.get(id)!.permission!.requestId!;
    settings.update({ answerPrompts: true });
    expect(desk.answer(id, requestId, 'allow', 'remote')).toBe('refused');
    settings.update({ answerPrompts: false });
    expect(desk.answer(id, requestId, 'deny', 'remote')).toBe('refused');
    // At the computer it can always be answered, whatever the setting.
    expect(desk.answer(id, requestId, 'allow', 'local')).toBe('ok');
    expect(await pending).toMatchObject({ behavior: 'allow' });
  });

  it('denies a waiting prompt when the turn is stopped', async () => {
    const id = (await runner.start(project, 'go', [], 'default')) as string;
    const stop = new AbortController();
    const pending = queries[0]!.ask('Bash', { command: 'sleep' }, stop.signal);
    await waitFor(() => Boolean(store.get(id)?.permission?.requestId));
    expect(await runner.interrupt(id)).toBe(true);
    expect(queries[0]!.interrupted).toBe(1);
    stop.abort();
    expect(await pending).toMatchObject({ behavior: 'deny' });
  });

  it('reports the end of a turn even without the Stop hook, and keeps the chat open', async () => {
    const id = (await runner.start(project, 'go', [], 'default')) as string;
    const q = queries[0]!;
    q.emit({ type: 'system', subtype: 'init', model: 'claude-haiku-5-5' });
    q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'All done.' });
    await waitFor(() => store.get(id)?.status === 'idle');
    expect(store.get(id)).toMatchObject({ unread: true, lastMessage: 'All done.', model: 'claude-haiku-5-5' });

    // Claude Code ends its process after a quiet spell: for one of these chats that is not the end.
    store.mutate(id, (prev) => reduceClaudeHook(prev, { session_id: id, hook_event_name: 'SessionEnd' }, Date.now()));
    expect(store.get(id)!.status).toBe('idle');
  });

  it('resumes a chat whose process was closed', async () => {
    const id = (await runner.start(project, 'go', [], 'default')) as string;
    queries[0]!.close();
    await waitFor(() => runner.running() === 0);
    store.mutate(id, (prev) => (prev ? { ...prev, model: 'claude-haiku-5-5' } : undefined));
    expect(await runner.send(id, 'and now the tests', [])).toBe('ok');
    const q = queries[1]!;
    expect(q.options).toMatchObject({ resume: id, model: 'claude-haiku-5-5', permissionMode: 'default' });
    expect(q.options.sessionId).toBeUndefined();
    await waitFor(() => q.inputs.length === 1);
    expect(q.inputs[0]!.message.content).toEqual([{ type: 'text', text: 'and now the tests' }]);
  });

  it('only takes messages for its own open chats', async () => {
    store.mutate('vs', () => ({ ...newSession('vs', 'claude-code', 'C:\\x', 1), host: 'vscode' }));
    expect(await runner.send('vs', 'hi', [])).toBe('gone');
    expect(await runner.send('nope', 'hi', [])).toBe('gone');
    expect(await runner.interrupt('nope')).toBe(false);
  });

  it('closes a chat that is dismissed, denying what it was waiting on', async () => {
    const id = (await runner.start(project, 'go', [], 'default')) as string;
    const pending = queries[0]!.ask('Bash', { command: 'npm test' });
    await waitFor(() => Boolean(store.get(id)?.permission?.requestId));
    store.dismiss(id);
    expect(queries[0]!.closed).toBe(true);
    expect(await pending).toMatchObject({ behavior: 'deny' });
    expect(runner.running()).toBe(0);
  });

  it('runs a limited number of chats at once', async () => {
    for (let i = 0; i < MAX_RUNNING_CHATS; i += 1) expect(await runner.start(project, `chat ${i}`, [], 'default')).not.toBe('busy');
    expect(await runner.start(project, 'one more', [], 'default')).toBe('busy');
  });

  it('builds the SDK message and environment', () => {
    expect(userMessage('hi', [])).toEqual({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] }, parent_tool_use_id: null });
    expect(chatEnvironment({ Path: 'p', CLAUDE_CODE_SSE_PORT: '1', claude_pid: '2', ANTHROPIC_AUTH_TOKEN: 't', HOME: 'h' })).toEqual({ Path: 'p', HOME: 'h' });
  });

  it('passes an API key on when one is set, and otherwise leaves the chat to the Claude Code login', () => {
    expect(chatEnvironment({ Path: 'p', ANTHROPIC_API_KEY: 'sk-ant-api-test' })).toEqual({ Path: 'p', ANTHROPIC_API_KEY: 'sk-ant-api-test' });
    expect(chatEnvironment({ Path: 'p', Anthropic_Api_Key: 'k' })).toEqual({ Path: 'p', Anthropic_Api_Key: 'k' });
    // Not set, or set to nothing: no key, so Claude Code uses its own login.
    for (const empty of ['', '   ']) expect(chatEnvironment({ Path: 'p', ANTHROPIC_API_KEY: empty })).toEqual({ Path: 'p' });
    expect(chatEnvironment({ Path: 'p' })).toEqual({ Path: 'p' });
    // A token for another service is still removed.
    expect(chatEnvironment({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 't' })).toEqual({ ANTHROPIC_API_KEY: 'k' });
  });
});

describe('the API for new chats', () => {
  let store: SessionStore;
  let settings: SettingsStore;
  let server: HubServer;
  let remote: http.Server;
  let base: string;
  let remoteBase: string;
  let root: string;
  const started: Array<{ project: string; text: string; images: number; model: string }> = [];
  const sent: string[] = [];
  const TOKEN = 't'.repeat(48);
  const auth = { 'x-agent-widget-token': TOKEN, 'content-type': 'application/json' };

  beforeEach(async () => {
    started.length = 0;
    sent.length = 0;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-agents-api-'));
    store = new SessionStore();
    settings = new SettingsStore();
    const claude = new ClaudeSource(store, Date.now, root);
    const runner = {
      start: async (project: { path: string }, text: string, images: unknown[], model: string) => {
        started.push({ project: project.path, text, images: images.length, model });
        store.mutate('new-chat', () => ({ ...newSession('new-chat', 'claude-code', project.path, 1), host: 'widget' }));
        return 'new-chat';
      },
      send: async (id: string, text: string) => {
        sent.push(`${id}:${text}`);
        return 'ok';
      },
      interrupt: async () => true,
    } as unknown as AgentRunner;
    const listed = [
      { path: 'C:\\repos\\alpha', name: 'alpha', trusted: true },
      { path: 'C:\\repos\\fresh', name: 'fresh', trusted: false },
    ];
    const projects = { list: async () => listed, find: async (p: unknown) => listed.find((project) => project.path === p) } as unknown as ProjectList;
    server = new HubServer({ config: { port: 0, token: TOKEN }, store, claude, version: 'test', uiDir: root, log: () => undefined, onShutdown: () => undefined, settings, runner, projects });
    await server.listen();
    base = `http://127.0.0.1:${server.port()}`;
    // Requests as the phone door hands them over, after its own checks.
    remote = http.createServer((req, res) => void server.handleScreen(req.method ?? 'GET', new URL(req.url ?? '/', 'http://x').pathname, req, res, 'remote'));
    await new Promise<void>((resolve) => remote.listen(0, '127.0.0.1', resolve));
    remoteBase = `http://127.0.0.1:${(remote.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    await server.close();
    await new Promise<void>((resolve) => remote.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  });

  const post = (url: string, body: unknown): Promise<Response> => fetch(url, { method: 'POST', headers: auth, body: JSON.stringify(body) });

  it('lists projects and starts a chat only in a listed one', async () => {
    expect((await (await fetch(`${base}/api/projects`, { headers: auth })).json()).projects).toHaveLength(2);
    const ok = await post(`${base}/api/agents`, { project: 'C:\\repos\\alpha', text: 'Fix it', images: [{ mediaType: 'image/jpeg', data: JPEG }], model: 'sonnet' });
    expect(await ok.json()).toEqual({ ok: true, id: 'new-chat' });
    expect(started).toEqual([{ project: 'C:\\repos\\alpha', text: 'Fix it', images: 1, model: 'sonnet' }]);
    expect((await post(`${base}/api/agents`, { project: 'C:\\Windows', text: 'x' })).status).toBe(400);
    expect((await post(`${base}/api/agents`, { project: 'C:\\repos\\alpha', text: '/config' })).status).toBe(400);
    expect((await fetch(`${base}/api/projects`)).status).toBe(401);
  });

  it('sends messages only to its own chats', async () => {
    store.mutate('mine', () => ({ ...newSession('mine', 'claude-code', 'C:\\repos\\alpha', 1), host: 'widget' }));
    store.mutate('vs', () => ({ ...newSession('vs', 'claude-code', 'C:\\repos\\alpha', 1), host: 'vscode' }));
    expect((await post(`${base}/api/sessions/mine/message`, { text: 'more' })).status).toBe(200);
    expect(sent).toEqual(['mine:more']);
    expect((await post(`${base}/api/sessions/vs/message`, { text: 'more' })).status).toBe(409);
    expect((await post(`${base}/api/sessions/none/message`, { text: 'more' })).status).toBe(404);
    expect((await post(`${base}/api/sessions/mine/interrupt`, {})).status).toBe(200);
  });

  it('lets a phone start chats and write to them only while answering is on', async () => {
    store.mutate('mine', () => ({ ...newSession('mine', 'claude-code', 'C:\\repos\\alpha', 1), host: 'widget' }));
    expect((await post(`${remoteBase}/api/agents`, { project: 'C:\\repos\\alpha', text: 'x' })).status).toBe(403);
    expect((await post(`${remoteBase}/api/sessions/mine/message`, { text: 'x' })).status).toBe(403);
    // Stopping is always allowed: it is the safe direction.
    expect((await post(`${remoteBase}/api/sessions/mine/interrupt`, {})).status).toBe(200);
    settings.update({ answerPrompts: true });
    expect((await post(`${remoteBase}/api/agents`, { project: 'C:\\repos\\alpha', text: 'x' })).status).toBe(200);
    expect((await post(`${remoteBase}/api/sessions/mine/message`, { text: 'x' })).status).toBe(200);
    // A folder Claude Code was never told to trust is started at the computer only.
    expect((await post(`${remoteBase}/api/agents`, { project: 'C:\\repos\\fresh', text: 'x' })).status).toBe(403);
    expect((await post(`${base}/api/agents`, { project: 'C:\\repos\\fresh', text: 'x' })).status).toBe(200);
  });

  it('serves the thread of a Claude Code chat from its transcript', async () => {
    fs.mkdirSync(path.join(root, 'p'));
    const file = path.join(root, 'p', 'c1.jsonl');
    fs.writeFileSync(file, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } })}\n`);
    store.mutate('c1', () => ({ ...newSession('c1', 'claude-code', 'C:\\x', 1), transcriptPath: file }));
    store.mutate('c2', () => ({ ...newSession('c2', 'claude-code', 'C:\\x', 1), transcriptPath: path.join(os.tmpdir(), 'elsewhere.jsonl') }));
    store.mutate('cx', () => newSession('cx', 'codex', 'C:\\x', 1));
    const thread = await (await fetch(`${base}/api/sessions/c1/conversation`, { headers: auth })).json();
    expect(thread).toEqual({ entries: [{ role: 'user', text: 'hello' }], truncated: false });
    expect((await fetch(`${base}/api/sessions/c2/conversation`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${base}/api/sessions/cx/conversation`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${remoteBase}/api/sessions/c1/conversation`)).status).toBe(200);
  });
});

describe('putting text into a VS Code chat', () => {
  it('checks the text and adds it to the link', () => {
    expect(cleanPrefill('  fix the tests \r\n please ')).toBe('fix the tests \n please');
    expect(cleanPrefill('')).toBeUndefined();
    expect(cleanPrefill(5)).toBeUndefined();
    expect(cleanPrefill('x'.repeat(1501))).toBeUndefined();
    expect(cleanPrefill('bell \u0007')).toBeUndefined();
    expect(claudeSessionUrl('abc', 'a b&c')).toBe('vscode://anthropic.claude-code/open?session=abc&prompt=a%20b%26c');
    expect(claudeSessionUrl('abc')).toBe('vscode://anthropic.claude-code/open?session=abc');
  });
});

describe('fixes from the code review', () => {
  let store: SessionStore;
  let settings: SettingsStore;
  let desk: PermissionDesk;
  let queries: FakeQuery[];
  const project = { path: 'C:\\repos\\alpha', name: 'alpha' };
  const fakeSdk = (): SdkModule => ({
    query: ({ prompt, options }) => {
      const q = new FakeQuery(options, prompt);
      queries.push(q);
      return q;
    },
  });
  const makeRunner = (extra: Partial<ConstructorParameters<typeof AgentRunner>[0]> = {}): AgentRunner =>
    new AgentRunner({ store, desk, log: () => undefined, loadSdk: async () => fakeSdk(), env: {}, ...extra });

  beforeEach(() => {
    store = new SessionStore();
    settings = new SettingsStore();
    desk = new PermissionDesk(store, settings, async () => 'widget', () => undefined);
    queries = [];
  });
  afterEach(() => desk.dispose());

  it('lets a phone allow nothing with characters that change how text is drawn, or that climbs into Claude Code folders', () => {
    const rlo = String.fromCharCode(0x202e);
    const zws = String.fromCharCode(0x200b);
    expect(phoneMayAllow('Bash', { command: `ls ${rlo}txt.exe` }, `Bash: ls ${rlo}txt.exe`)).toBe(false);
    expect(phoneMayAllow('Bash', { command: `echo${zws} hi` }, `Bash: echo${zws} hi`)).toBe(false);
    expect(phoneMayAllow('Bash', { command: 'ls', dangerouslyDisableSandbox: true }, 'Bash: ls')).toBe(false);
    expect(phoneMayAllow('Read', { file_path: 'C:\\Users\\a\\.claude\\.credentials.json' }, 'Read: x')).toBe(false);
    expect(phoneMayAllow('Write', { file_path: 'C:\\r\\.git\\config', content: 'x' }, 'Write', 'File: x')).toBe(false);
    expect(phoneMayAllow('Write', { file_path: 'C:\\r\\.claude\\.\\settings.json', content: '{}' }, 'Write', 'File: x')).toBe(false);
    expect(phoneMayAllow('Write', { file_path: 'C:\\r\\.claude\\x\\..\\settings.json', content: '{}' }, 'Write', 'File: x')).toBe(false);
    expect(phoneMayAllow('Bash', { command: 'cd .. && npm test' }, 'Bash: cd .. && npm test')).toBe(true);
  });

  it('carries the whole command as detail when it is long or its spacing is not plain', () => {
    expect(describeDetail('Bash', { command: `npm run build && ${'x'.repeat(100)}` })).toContain('npm run build');
    expect(describeDetail('PowerShell', { command: 'Get-Item a\rRemove-Item b' })).toBe('Get-Item a\rRemove-Item b');
    expect(describeDetail('Bash', { command: 'ls  -la' })).toBe('ls  -la');
    expect(describeDetail('Bash', { command: 'git status' })).toBeUndefined();
  });

  it('closes a quiet chat after the idle time, but never one that got a new message', async () => {
    const runner = makeRunner({ idleCloseMs: 60 });
    const id = (await runner.start(project, 'go', [], 'default')) as string;
    const q = queries[0]!;
    q.emit({ type: 'result', subtype: 'success', result: 'one' });
    // A turn the chat runs by itself (a background task finishing) ends with a result too.
    q.emit({ type: 'result', subtype: 'success', result: 'two' });
    await waitFor(() => store.get(id)?.status === 'idle');
    expect(await runner.send(id, 'more', [])).toBe('ok');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(q.closed).toBe(false);
    q.emit({ type: 'result', subtype: 'success', result: 'three' });
    await waitFor(() => q.closed, 1000);
    runner.dispose();
  });

  it('makes room by closing the chat that has been quiet longest', async () => {
    const runner = makeRunner();
    const ids: string[] = [];
    for (let i = 0; i < MAX_RUNNING_CHATS; i += 1) ids.push((await runner.start(project, `chat ${i}`, [], 'default')) as string);
    for (const q of queries) q.emit({ type: 'result', subtype: 'success', result: 'done' });
    await waitFor(() => ids.every((id) => store.get(id)?.status === 'idle'));
    expect(await runner.start(project, 'one more', [], 'default')).not.toBe('busy');
    expect(queries[0]!.closed).toBe(true);
    expect(queries.slice(1, MAX_RUNNING_CHATS).every((q) => !q.closed)).toBe(true);
    runner.dispose();
  });

  it('takes a prompt off entirely when it ends without an answer, so the chat is not left marigold', async () => {
    const runner = makeRunner();
    const id = (await runner.start(project, 'go', [], 'default')) as string;
    const pending = queries[0]!.ask('Bash', { command: 'npm test' });
    await waitFor(() => Boolean(store.get(id)?.permission?.requestId));
    desk.dispose();
    expect(await pending).toMatchObject({ behavior: 'deny' });
    expect(store.get(id)!.permission).toBeUndefined();
    expect(store.get(id)!.status).toBe('working');
    runner.dispose();
  });

  it('keeps a held question visible when a subagent prompt without buttons arrives', async () => {
    const runner = makeRunner();
    const id = (await runner.start(project, 'go', [], 'default')) as string;
    const input = { questions: [{ question: 'Which?', multiSelect: false, options: [{ label: 'A' }] }] };
    const pending = queries[0]!.ask('AskUserQuestion', input);
    await waitFor(() => Boolean(store.get(id)?.question?.requestId));
    store.mutate(id, (prev) => reduceClaudeHook(prev, { session_id: id, hook_event_name: 'PermissionRequest', agent_id: 'sub', tool_name: 'Bash', tool_input: { command: 'rm x' } }, Date.now()));
    expect(store.get(id)!.permission).toBeUndefined();
    expect(store.get(id)!.status).toBe('asking');
    desk.answerQuestion(id, store.get(id)!.question!.requestId!, [{ choices: [0] }]);
    expect(await pending).toMatchObject({ behavior: 'allow' });
    runner.dispose();
  });

  it('shows a busy chat as stopped when it is restored after a restart, or stopped without a process', async () => {
    const saved = { ...newSession('w', 'claude-code', 'C:\\repos\\alpha', 1), host: 'widget' as const, status: 'needs_permission' as const, permission: { toolName: 'Bash', summary: 'Bash: x', requestedAt: 1 } };
    const restored = reconcileRestored(saved, 'working', 1000, 5000);
    expect(restored).toMatchObject({ status: 'idle', unread: true, permission: undefined });
    expect(restored.lastMessage).toContain('restarted');

    const runner = makeRunner();
    store.mutate('w2', () => ({ ...newSession('w2', 'claude-code', 'C:\\repos\\alpha', 1), host: 'widget', status: 'working' }));
    expect(await runner.interrupt('w2')).toBe(true);
    expect(store.get('w2')).toMatchObject({ status: 'idle', lastMessage: 'Stopped.' });
    runner.dispose();
  });

  it('stops a chat closed while Claude Code was starting, and says when a message could not be delivered', async () => {
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = makeRunner({
      loadSdk: async () => {
        await slow;
        return fakeSdk();
      },
    });
    const starting = runner.start(project, 'go', [], 'default');
    await waitFor(() => store.all().length === 1);
    store.dismiss(store.all()[0]!.id);
    release();
    await starting;
    expect(queries[0]!.closed).toBe(true);
    expect(runner.running()).toBe(0);

    const failing = makeRunner({ loadSdk: async () => Promise.reject(new Error('no sdk')) });
    store.mutate('w3', () => ({ ...newSession('w3', 'claude-code', 'C:\\repos\\alpha', 1), host: 'widget' }));
    expect(await failing.send('w3', 'hi', [])).toBe('failed');
    runner.dispose();
  });

  it('keeps the settings a user sets on purpose in the chat environment', () => {
    expect(chatEnvironment({ CLAUDE_CODE_GIT_BASH_PATH: 'g', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_SESSION_ID: 's', CLAUDE_CODE_MESSAGING_TOKEN: 't', CLAUDE_EFFORT: 'high', CLAUDECODE: '1' })).toEqual({ CLAUDE_CODE_GIT_BASH_PATH: 'g', CLAUDE_CODE_USE_BEDROCK: '1' });
  });

  it('knows which folders Claude Code trusts, a folder above counting too', () => {
    const trusted = new Set(['c:\\users\\alex\\source\\repos\\alpha', 'c:\\work']);
    expect(isTrustedProject('C:\\Users\\Alex\\source\\repos\\alpha', trusted)).toBe(true);
    expect(isTrustedProject('C:\\work\\deep\\project', trusted)).toBe(true);
    expect(isTrustedProject('C:\\Users\\Alex\\source\\repos\\beta', trusted)).toBe(false);
    const list = mergeProjects({ home: 'C:\\Users\\Alex', configured: ['C:/work/a', 'C:/repos/b'], transcriptFolders: new Map(), sessions: [], discovered: [], trusted: ['C:/work'] }, () => true);
    expect(Object.fromEntries(list.map((p) => [p.name, p.trusted]))).toEqual({ a: true, b: false });
  });

  it('keeps text for VS Code within what a link can carry', () => {
    expect(cleanPrefill('č'.repeat(400))).toBeUndefined();
    expect(cleanPrefill('c'.repeat(1500))).toBe('c'.repeat(1500));
  });
});
