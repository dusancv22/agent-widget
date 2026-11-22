import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PermissionDesk, buildAnswers } from '../src/hub/claude/permissions';
import { reduceClaudeHook } from '../src/hub/claude/reducer';
import { ClaudeSource } from '../src/hub/claude/source';
import { parseSessions } from '../src/hub/persist';
import { HubServer } from '../src/hub/server';
import { newSession } from '../src/hub/session';
import { SettingsStore } from '../src/hub/settings';
import { SessionStore } from '../src/hub/store';
import type { PendingQuestion } from '../src/shared/types';
import { emptyDraft, isAnswerable, isComplete, sendsOnClick, setTyped, toReplies, toggleChoice } from '../src/ui/questions';

const TOKEN = 'q'.repeat(48);
const auth = { 'x-agent-widget-token': TOKEN };

/** Claude's tool input for two questions, the second allowing several choices. */
const TWO_QUESTIONS = {
  questions: [
    {
      question: 'Which library?',
      header: 'Library',
      multiSelect: false,
      options: [
        { label: 'date-fns', description: 'Small' },
        { label: 'Luxon', description: 'Time zones' },
      ],
    },
    {
      question: 'Which features?',
      header: 'Features',
      multiSelect: true,
      options: [{ label: 'Parsing' }, { label: 'Formatting' }, { label: 'Zones' }],
    },
  ],
};

describe('buildAnswers', () => {
  it('turns option positions into the labels of the original question', () => {
    expect(buildAnswers(TWO_QUESTIONS, [{ choices: [1] }, { choices: [0, 2] }])).toEqual({
      'Which library?': 'Luxon',
      'Which features?': 'Parsing, Zones',
    });
  });

  it('uses typed text, alone or after the chosen options', () => {
    expect(buildAnswers(TWO_QUESTIONS, [{ choices: [], text: '  Temporal  ' }, { choices: [1], text: 'Durations' }])).toEqual({
      'Which library?': 'Temporal',
      'Which features?': 'Formatting, Durations',
    });
  });

  it('refuses replies that do not fit the questions', () => {
    const bad: unknown[] = [
      [{ choices: [0] }], // one reply for two questions
      [{ choices: [0, 1] }, { choices: [0] }], // two answers to a single-choice question
      [{ choices: [0], text: 'and this' }, { choices: [0] }], // option and text for a single choice
      [{ choices: [5] }, { choices: [0] }], // no such option
      [{ choices: [-1] }, { choices: [0] }],
      [{ choices: [0.5] }, { choices: [0] }],
      [{ choices: [] }, { choices: [0] }], // nothing chosen
      [{ choices: [], text: '   ' }, { choices: [0] }],
      [{ choices: [0], text: 'x'.repeat(2001) }, { choices: [0] }],
      [{ choices: [0], text: 7 }, { choices: [0] }],
      [{ choices: '0' }, { choices: [0] }],
      [null, { choices: [0] }],
      'not a list',
    ];
    for (const replies of bad) expect(buildAnswers(TWO_QUESTIONS, replies)).toBeUndefined();
    expect(buildAnswers({ questions: [] }, [])).toBeUndefined();
    expect(buildAnswers(null, [{ choices: [0] }])).toBeUndefined();
    // Two questions with the same text cannot both be answered: the answers are keyed by text.
    const twins = { questions: [TWO_QUESTIONS.questions[0], TWO_QUESTIONS.questions[0]] };
    expect(buildAnswers(twins, [{ choices: [0] }, { choices: [1] }])).toBeUndefined();
  });

  it('keeps a question text that looks like a prototype field as a plain key', () => {
    const odd = { questions: [{ question: '__proto__', options: [{ label: 'A' }, { label: 'B' }] }] };
    const answers = buildAnswers(odd, [{ choices: [1] }]);
    expect(Object.keys(answers ?? {})).toEqual(['__proto__']);
    expect(JSON.parse(JSON.stringify(answers))).toEqual(JSON.parse('{"__proto__":"B"}'));
  });
});

describe('the question in the session', () => {
  const base = { session_id: 's', cwd: 'C:\\r' };
  const ask = { tool_name: 'AskUserQuestion', tool_input: TWO_QUESTIONS };

  it('keeps every question with its options and explanations', () => {
    const session = reduceClaudeHook(undefined, { ...base, hook_event_name: 'PreToolUse', tool_use_id: 'q', ...ask }, 1);
    expect(session?.status).toBe('asking');
    expect(session?.question?.items).toHaveLength(2);
    expect(session?.question?.items[0]).toEqual({
      header: 'Library',
      question: 'Which library?',
      multiSelect: false,
      options: [
        { label: 'date-fns', description: 'Small' },
        { label: 'Luxon', description: 'Time zones' },
      ],
    });
    expect(session?.question?.items[1]?.multiSelect).toBe(true);
  });

  it('does not replace the question when its permission request arrives, so a held id survives', () => {
    let session = reduceClaudeHook(undefined, { ...base, hook_event_name: 'PreToolUse', tool_use_id: 'q', ...ask }, 1);
    session = { ...session!, question: { ...session!.question!, requestId: 'held' } };
    session = reduceClaudeHook(session, { ...base, hook_event_name: 'PermissionRequest', ...ask }, 2);
    expect(session?.question?.requestId).toBe('held');
  });

  it('stops blocking once answered from a screen, and clears when the call finishes', () => {
    let session = reduceClaudeHook(undefined, { ...base, hook_event_name: 'PreToolUse', tool_use_id: 'q', ...ask }, 1);
    session = { ...session!, status: 'working', question: { ...session!.question!, answered: true } };
    session = reduceClaudeHook(session, { ...base, hook_event_name: 'PostToolUse', tool_use_id: 'r', tool_name: 'Read', tool_input: { file_path: 'a' } }, 2);
    expect(session?.status).toBe('working');
    expect(session?.activity).toBe('You answered. Continuing…');
    session = reduceClaudeHook(session, { ...base, hook_event_name: 'PostToolUse', tool_use_id: 'q', ...ask }, 3);
    expect(session?.question).toBeUndefined();
  });

  it('drops saved questions in the old shape and never restores a held id', () => {
    const now = 1_000_000;
    const old = { ...newSession('a', 'claude-code', 'C:\\r', now), status: 'asking', question: { question: 'Which?', options: ['A'], total: 1, askedAt: now } };
    const held = { ...newSession('b', 'claude-code', 'C:\\r', now), status: 'asking', question: { items: [{ question: 'Which?', options: [], multiSelect: false }], askedAt: now, requestId: 'x' } };
    const [first, second] = parseSessions(JSON.stringify({ version: 1, sessions: [old, held] }), now);
    expect(first?.question).toBeUndefined();
    expect(second?.question?.items).toHaveLength(1);
    expect(second?.question?.requestId).toBeUndefined();
  });
});

describe('holding a question', () => {
  let store: SessionStore;
  let settings: SettingsStore;
  let desk: PermissionDesk;
  let server: HubServer;
  let root: string;
  let base: string;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-question-'));
    fs.mkdirSync(path.join(root, 'p'));
    store = new SessionStore();
    settings = new SettingsStore();
    settings.update({ answerPrompts: true });
    const claude = new ClaudeSource(store, Date.now, root);
    desk = new PermissionDesk(store, settings, (id) => claude.hostOf(id), () => undefined, 60_000);
    const uiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-question-ui-'));
    server = new HubServer({ config: { port: 0, token: TOKEN }, store, claude, version: 'test', uiDir, log: () => undefined, onShutdown: () => undefined, permissions: desk, settings });
    await server.listen();
    base = `http://127.0.0.1:${server.port()}`;
  });
  afterEach(async () => {
    desk.dispose();
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const post = (pathname: string, body: unknown): Promise<Response> =>
    fetch(`${base}${pathname}`, { method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify(body) });

  /** Starts a session that asks TWO_QUESTIONS and returns the pending PermissionRequest call. */
  async function asking(id: string, entrypoint = 'claude-vscode'): Promise<{ pending: Promise<string> }> {
    const transcript_path = path.join(root, 'p', `${id}.jsonl`);
    fs.writeFileSync(transcript_path, `${JSON.stringify({ type: 'user', entrypoint, cwd: root })}\n`);
    const event = { session_id: id, transcript_path, tool_name: 'AskUserQuestion', tool_input: TWO_QUESTIONS };
    await post('/hooks/claude', { ...event, hook_event_name: 'PreToolUse', tool_use_id: `t-${id}` });
    return { pending: post('/hooks/claude', { ...event, hook_event_name: 'PermissionRequest' }).then((r) => r.text()) };
  }

  async function heldId(id: string): Promise<string> {
    const until = Date.now() + 2000;
    while (!store.get(id)?.question?.requestId) {
      if (Date.now() > until) throw new Error('the question was not held');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return store.get(id)!.question!.requestId!;
  }

  it('sends the answers back on the held call, with the original questions', async () => {
    const { pending } = await asking('s1');
    const requestId = await heldId('s1');
    const response = await post('/api/sessions/s1/question', { requestId, answers: [{ choices: [1] }, { choices: [0], text: 'Durations' }] });
    expect(response.status).toBe(200);
    expect(JSON.parse(await pending)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior: 'allow',
          updatedInput: { ...TWO_QUESTIONS, answers: { 'Which library?': 'Luxon', 'Which features?': 'Parsing, Durations' } },
        },
      },
    });
    expect(store.get('s1')).toMatchObject({ status: 'working', activity: 'You answered. Continuing…', question: { answered: true } });
    expect(store.get('s1')?.question?.requestId).toBeUndefined();
    // A second click, or a stale one, is refused.
    expect((await post('/api/sessions/s1/question', { requestId, answers: [{ choices: [0] }, { choices: [0] }] })).status).toBe(409);
  });

  it('refuses answers that do not fit, and keeps holding', async () => {
    const { pending } = await asking('s1');
    const requestId = await heldId('s1');
    expect((await post('/api/sessions/s1/question', { requestId, answers: [{ choices: [0, 1] }, { choices: [0] }] })).status).toBe(400);
    expect((await post('/api/sessions/s1/question', { requestId, answers: 'Luxon' })).status).toBe(400);
    expect((await post('/api/sessions/s1/question', { answers: [] })).status).toBe(400);
    expect(store.get('s1')?.question?.requestId).toBe(requestId);
    expect((await post('/api/sessions/s1/question', { requestId, answers: [{ choices: [0] }, { choices: [2] }] })).status).toBe(200);
    expect(JSON.parse(await pending).hookSpecificOutput.decision.updatedInput.answers).toEqual({ 'Which library?': 'date-fns', 'Which features?': 'Zones' });
  });

  it('lets go as soon as the question was answered in the chat', async () => {
    const { pending } = await asking('s1');
    const requestId = await heldId('s1');
    await post('/hooks/claude', { session_id: 's1', hook_event_name: 'PostToolUse', tool_use_id: 't-s1', tool_name: 'AskUserQuestion', tool_input: TWO_QUESTIONS });
    expect(await pending).toBe('');
    expect(store.get('s1')?.question).toBeUndefined();
    expect((await post('/api/sessions/s1/question', { requestId, answers: [{ choices: [0] }, { choices: [0] }] })).status).toBe(409);
    expect(desk.size()).toBe(0);
  });

  it('keeps a question and a permission prompt apart', async () => {
    await asking('s1');
    const requestId = await heldId('s1');
    // The Allow route cannot answer a question.
    expect((await post('/api/sessions/s1/permission', { requestId, decision: 'allow' })).status).toBe(409);
    expect(store.get('s1')?.question?.requestId).toBe(requestId);
  });

  it('keeps the question answerable after the six-second permission notice', async () => {
    const { pending } = await asking('s1');
    const requestId = await heldId('s1');
    await post('/hooks/claude', { session_id: 's1', hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use AskUserQuestion' });
    expect(store.get('s1')).toMatchObject({ status: 'asking', question: { requestId } });
    expect(store.get('s1')?.permission).toBeUndefined();
    expect((await post('/api/sessions/s1/question', { requestId, answers: [{ choices: [1] }, { choices: [0] }] })).status).toBe(200);
    expect(JSON.parse(await pending).hookSpecificOutput.decision.updatedInput.answers['Which library?']).toBe('Luxon');
  });

  it('keeps holding while subagents run tools in parallel', async () => {
    const { pending } = await asking('s1');
    const requestId = await heldId('s1');
    const read = { session_id: 's1', agent_id: 'sub', tool_use_id: 'r', tool_name: 'Read', tool_input: { file_path: 'a' } };
    await post('/hooks/claude', { ...read, hook_event_name: 'PreToolUse' });
    await post('/hooks/claude', { ...read, hook_event_name: 'PostToolUse' });
    expect(store.get('s1')?.question?.requestId).toBe(requestId);
    expect(store.get('s1')?.status).toBe('asking');
    expect((await post('/api/sessions/s1/question', { requestId, answers: [{ choices: [0] }, { choices: [1] }] })).status).toBe(200);
    expect(JSON.parse(await pending).hookSpecificOutput.decision.behavior).toBe('allow');
  });

  it('stays marigold after Allow on a subagent prompt while the question is still open', async () => {
    const { pending: question } = await asking('s1');
    await heldId('s1');
    // A subagent asks for permission: the hold moves to the newer prompt.
    const permission = post('/hooks/claude', { session_id: 's1', agent_id: 'sub', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm test' } }).then((r) => r.text());
    expect(await question).toBe('');
    const until = Date.now() + 2000;
    while (!store.get('s1')?.permission?.requestId && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
    const requestId = store.get('s1')!.permission!.requestId!;
    expect((await post('/api/sessions/s1/permission', { requestId, decision: 'allow' })).status).toBe(200);
    expect(JSON.parse(await permission).hookSpecificOutput.decision.behavior).toBe('allow');
    // Claude is still waiting on the question in the chat.
    expect(store.get('s1')?.status).toBe('asking');
  });

  it('does not hold a question while another agent\'s permission prompt is open', async () => {
    const transcript_path = path.join(root, 'p', 's1.jsonl');
    fs.writeFileSync(transcript_path, `${JSON.stringify({ type: 'user', entrypoint: 'claude-vscode', cwd: root })}\n`);
    // The subagent's prompt arrives while answering is off, so it is not held but stays open.
    settings.update({ answerPrompts: false });
    await post('/hooks/claude', { session_id: 's1', transcript_path, agent_id: 'sub', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm test' } });
    settings.update({ answerPrompts: true });
    const event = { session_id: 's1', transcript_path, tool_name: 'AskUserQuestion', tool_input: TWO_QUESTIONS };
    await post('/hooks/claude', { ...event, hook_event_name: 'PreToolUse', tool_use_id: 'q' });
    expect(await (await post('/hooks/claude', { ...event, hook_event_name: 'PermissionRequest' })).text()).toBe('');
    expect(store.get('s1')?.status).toBe('needs_permission');
    expect(desk.size()).toBe(0);
  });

  it('accepts long typed answers in scripts that take several bytes a character', async () => {
    const { pending } = await asking('s1');
    const requestId = await heldId('s1');
    const long = '答'.repeat(2000);
    const response = await post('/api/sessions/s1/question', { requestId, answers: [{ choices: [], text: long }, { choices: [], text: long }] });
    expect(response.status).toBe(200);
    expect(JSON.parse(await pending).hookSpecificOutput.decision.updatedInput.answers['Which library?']).toBe(long);
  });

  it('never holds a question from a terminal session, or while the setting is off', async () => {
    expect(await (await asking('cli', 'cli')).pending).toBe('');
    settings.update({ answerPrompts: false });
    expect(await (await asking('s2')).pending).toBe('');
    expect(desk.size()).toBe(0);
  });
});

describe('the question form', () => {
  const question: PendingQuestion = {
    items: [
      { question: 'Which library?', options: [{ label: 'date-fns' }, { label: 'Luxon' }], multiSelect: false },
      { question: 'Which features?', options: [{ label: 'Parsing' }, { label: 'Formatting' }, { label: 'Zones' }], multiSelect: true },
    ],
    askedAt: 1,
    key: 'AskUserQuestion:x',
    requestId: 'r',
  };

  it('keeps one pick for a single choice and toggles picks for several', () => {
    let draft = emptyDraft(question);
    draft = toggleChoice(draft, 0, 0, false);
    draft = toggleChoice(draft, 0, 1, false);
    expect(draft[0]).toEqual({ choices: [1], text: '' });
    draft = toggleChoice(draft, 1, 2, true);
    draft = toggleChoice(draft, 1, 0, true);
    draft = toggleChoice(draft, 1, 2, true);
    expect(draft[1]).toEqual({ choices: [0], text: '' });
  });

  it('lets typed text replace a single pick, and add to several', () => {
    let draft = toggleChoice(emptyDraft(question), 0, 1, false);
    draft = setTyped(draft, 0, 'Temporal', false);
    expect(draft[0]).toEqual({ choices: [], text: 'Temporal' });
    draft = toggleChoice(draft, 0, 0, false);
    expect(draft[0]).toEqual({ choices: [0], text: '' });
    draft = setTyped(toggleChoice(draft, 1, 1, true), 1, ' Durations ', true);
    expect(draft[1]).toEqual({ choices: [1], text: ' Durations ' });
  });

  it('is ready to send only when every question has an answer', () => {
    let draft = emptyDraft(question);
    expect(isComplete(draft)).toBe(false);
    draft = toggleChoice(draft, 0, 0, false);
    expect(isComplete(draft)).toBe(false);
    draft = setTyped(draft, 1, '   ', true);
    expect(isComplete(draft)).toBe(false);
    draft = setTyped(draft, 1, 'Durations', true);
    expect(isComplete(draft)).toBe(true);
    expect(toReplies(draft)).toEqual([{ choices: [0] }, { choices: [], text: 'Durations' }]);
  });

  it('sends on one click only for a single question with a single choice', () => {
    expect(sendsOnClick(question)).toBe(false);
    expect(sendsOnClick({ ...question, items: [question.items[0]!] })).toBe(true);
    expect(sendsOnClick({ ...question, items: [question.items[1]!] })).toBe(false);
  });

  it('knows a question from a notification cannot be answered here', () => {
    expect(isAnswerable(question)).toBe(true);
    expect(isAnswerable({ items: [{ question: 'Waiting for input', options: [], multiSelect: false }], askedAt: 1 })).toBe(false);
  });
});
