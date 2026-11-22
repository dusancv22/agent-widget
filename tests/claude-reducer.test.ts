import { describe, expect, it } from 'vitest';
import { applyTaskTool, reduceClaudeHook, type ClaudeHookPayload } from '../src/hub/claude/reducer';
import type { AgentSession } from '../src/shared/types';

const BASE = { session_id: 's1', cwd: 'C:\\repos\\My Project', transcript_path: 'C:\\t\\s1.jsonl' };

/** Feeds a list of hook events through the reducer, one millisecond apart. */
function run(events: ClaudeHookPayload[], start?: AgentSession): AgentSession {
  let session = start;
  events.forEach((event, index) => {
    session = reduceClaudeHook(session, { ...BASE, ...event }, 1000 + index);
  });
  if (!session) throw new Error('reducer returned no session');
  return session;
}

describe('reduceClaudeHook', () => {
  it('ignores a payload without a session id', () => {
    expect(reduceClaudeHook(undefined, { hook_event_name: 'Stop' }, 1)).toBeUndefined();
  });

  it('creates a session named after its folder and waits for a prompt', () => {
    const session = run([{ hook_event_name: 'SessionStart', source: 'startup' }]);
    expect(session).toMatchObject({ id: 's1', provider: 'claude-code', project: 'My Project', title: 'My Project', status: 'idle', activity: 'Ready' });
  });

  it('uses the first line of the prompt as a title until a better one exists', () => {
    const session = run([{ hook_event_name: 'UserPromptSubmit', prompt: 'Fix the login bug\nand add tests' }]);
    expect(session).toMatchObject({ status: 'working', title: 'Fix the login bug', titleSource: 'prompt', activity: 'Thinking…' });
  });

  it('does not let a later prompt replace a generated title', () => {
    const titled = { ...run([{ hook_event_name: 'SessionStart' }]), title: 'Login fix', titleSource: 'ai' as const };
    const session = run([{ hook_event_name: 'UserPromptSubmit', prompt: 'now do something else' }], titled);
    expect(session.title).toBe('Login fix');
  });

  it('tracks a shell command from start to finish', () => {
    const started = run([
      { hook_event_name: 'UserPromptSubmit', prompt: 'build it' },
      { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'npm run build', description: 'Build the app' } },
    ]);
    expect(started.activity).toBe('Build the app');
    expect(started.steps).toEqual([expect.objectContaining({ id: 't1', kind: 'terminal', status: 'running', label: 'Build the app' })]);
    expect(started.terminal).toEqual({ command: 'npm run build', running: true });

    const finished = run(
      [{ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'npm run build' }, tool_response: { stdout: 'line 1\nline 2\n', stderr: '' } }],
      started,
    );
    expect(finished.steps[0]).toMatchObject({ status: 'done', label: 'Build the app' });
    expect(finished.terminal).toEqual({ command: 'npm run build', output: 'line 1\nline 2', running: false, failed: false });
    expect(finished.activity).toBe('Thinking…');
  });

  it('marks a failed tool call as failed', () => {
    const session = run([
      { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'exit 1' } },
      { hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'exit 1' } },
    ]);
    expect(session.steps[0]?.status).toBe('failed');
    expect(session.terminal?.failed).toBe(true);
    expect(session.status).toBe('working');
  });

  it('shows a permission request and clears it when the tool runs', () => {
    const waiting = run([
      { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'rm -rf build' } },
      { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf build' } },
    ]);
    expect(waiting.status).toBe('needs_permission');
    expect(waiting.permission).toMatchObject({ toolName: 'Bash', summary: 'Bash: rm -rf build' });

    const allowed = run([{ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'rm -rf build' } }], waiting);
    expect(allowed.status).toBe('working');
    expect(allowed.permission).toBeUndefined();
  });

  it('shows a question with its options and clears it once answered', () => {
    const input = { questions: [{ header: 'Hook', question: 'Which one?', multiSelect: false, options: [{ label: 'First' }, { label: 'Second' }] }] };
    const asking = run([
      { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_use_id: 'q1', tool_input: input },
      { hook_event_name: 'PermissionRequest', tool_name: 'AskUserQuestion', tool_input: input },
    ]);
    expect(asking.status).toBe('asking');
    expect(asking.question?.items).toEqual([
      { header: 'Hook', question: 'Which one?', multiSelect: false, options: [{ label: 'First' }, { label: 'Second' }] },
    ]);
    expect(asking.question?.key).toMatch(/^AskUserQuestion:/);

    const answered = run([{ hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_use_id: 'q1', tool_input: input }], asking);
    expect(answered.status).toBe('working');
    expect(answered.question).toBeUndefined();
  });

  it('finishes the turn on Stop and keeps an excerpt of the last message', () => {
    const session = run([
      { hook_event_name: 'UserPromptSubmit', prompt: 'go' },
      { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 't1', tool_input: { file_path: 'C:\\a\\notes.md' } },
      { hook_event_name: 'Stop', last_assistant_message: 'All done.' },
    ]);
    expect(session).toMatchObject({ status: 'idle', lastMessage: 'All done.', activity: 'Finished, waiting for you' });
    expect(session.steps[0]?.status).toBe('done');
  });

  it('counts subagents and never goes below zero', () => {
    const session = run([{ hook_event_name: 'SubagentStart' }, { hook_event_name: 'SubagentStart' }, { hook_event_name: 'SubagentStop' }]);
    expect(session.subagents).toBe(1);
    expect(run([{ hook_event_name: 'SubagentStop' }, { hook_event_name: 'SubagentStop' }], session).subagents).toBe(0);
  });

  it('marks the session as ended on SessionEnd', () => {
    expect(run([{ hook_event_name: 'UserPromptSubmit', prompt: 'x' }, { hook_event_name: 'SessionEnd', reason: 'other' }]).status).toBe('ended');
  });

  it('brings a dismissed session back when it works again, but not on a late notification', () => {
    const dismissed = { ...run([{ hook_event_name: 'Stop' }]), dismissed: true };
    expect(run([{ hook_event_name: 'Notification', notification_type: 'idle_prompt' }], dismissed).dismissed).toBe(true);
    expect(run([{ hook_event_name: 'UserPromptSubmit', prompt: 'again' }], dismissed).dismissed).toBe(false);
  });

  it('keeps working through a mid-turn compaction', () => {
    const session = run([{ hook_event_name: 'UserPromptSubmit', prompt: 'x' }, { hook_event_name: 'SessionStart', source: 'compact' }]);
    expect(session.status).toBe('working');
  });

  it('does not modify the session passed in', () => {
    const before = run([{ hook_event_name: 'UserPromptSubmit', prompt: 'x' }]);
    const copy = structuredClone(before);
    run([{ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 't9', tool_input: { command: 'ls' } }], before);
    expect(before).toEqual(copy);
  });

  it('uses the task in progress as the activity line', () => {
    const session = run([
      { hook_event_name: 'UserPromptSubmit', prompt: 'x' },
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'TodoWrite',
        tool_use_id: 't1',
        tool_input: { todos: [{ content: 'Write code', status: 'completed' }, { content: 'Run tests', activeForm: 'Running tests', status: 'in_progress' }] },
      },
    ]);
    expect(session.tasks.map((t) => t.status)).toEqual(['completed', 'in_progress']);
    expect(session.activity).toBe('Running tests');
  });
});

describe('applyTaskTool', () => {
  it('adds a task with the id from the tool response', () => {
    const tasks = applyTaskTool([], 'TaskCreate', { subject: 'Ship it', activeForm: 'Shipping' }, { task: { id: '7', subject: 'Ship it' } });
    expect(tasks).toEqual([{ id: '7', subject: 'Ship it', activeForm: 'Shipping', status: 'pending' }]);
  });

  it('reads the id from a text response and falls back to the next number', () => {
    expect(applyTaskTool([], 'TaskCreate', { subject: 'A' }, 'Task #3 created successfully')[0]?.id).toBe('3');
    const two = applyTaskTool([{ id: '1', subject: 'A', status: 'pending' }], 'TaskCreate', { subject: 'B' }, undefined);
    expect(two.map((t) => t.id)).toEqual(['1', '2']);
  });

  it('updates and deletes tasks by id', () => {
    const start = [
      { id: '1', subject: 'A', status: 'pending' as const },
      { id: '2', subject: 'B', status: 'pending' as const },
    ];
    const updated = applyTaskTool(start, 'TaskUpdate', { taskId: '2', status: 'in_progress' }, undefined);
    expect(updated[1]?.status).toBe('in_progress');
    expect(applyTaskTool(updated, 'TaskUpdate', { taskId: '1', status: 'deleted' }, undefined).map((t) => t.id)).toEqual(['2']);
  });

  it('leaves the list alone for other tools and bad input', () => {
    const start = [{ id: '1', subject: 'A', status: 'pending' as const }];
    expect(applyTaskTool(start, 'Bash', { command: 'ls' }, undefined)).toBe(start);
    expect(applyTaskTool(start, 'TodoWrite', { todos: 'nope' }, undefined)).toBe(start);
  });
});
