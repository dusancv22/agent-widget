import { describe, expect, it } from 'vitest';
import { reduceClaudeHook, sanitizeClaudePayload, toolKey, type ClaudeHookPayload } from '../src/hub/claude/reducer';
import { newCodexSession, parseCodexMeta, reduceCodexLine } from '../src/hub/codex/reducer';
import { newSession, setStatus } from '../src/hub/session';
import { SessionStore } from '../src/hub/store';
import type { AgentSession } from '../src/shared/types';
import { isYourTurn } from '../src/shared/types';

const BASE = { session_id: 's1', cwd: 'C:\\repos\\Demo' };

/** Applies events at explicit times, so rules that depend on timing can be tested. */
function at(events: Array<[number, ClaudeHookPayload]>, start?: AgentSession): AgentSession {
  let session = start;
  for (const [time, event] of events) session = reduceClaudeHook(session, { ...BASE, ...event }, time);
  if (!session) throw new Error('no session');
  return session;
}

const bash = (command: string): { tool_name: string; tool_input: { command: string } } => ({ tool_name: 'Bash', tool_input: { command } });

describe('finished and waiting to be read', () => {
  it('marks a session unread when its turn ends, and clears that when it works again', () => {
    const finished = at([[1, { hook_event_name: 'UserPromptSubmit', prompt: 'go' }], [2, { hook_event_name: 'Stop' }]]);
    expect(finished.unread).toBe(true);
    expect(isYourTurn(finished)).toBe(true);

    const again = at([[3, { hook_event_name: 'UserPromptSubmit', prompt: 'more' }]], finished);
    expect(again.unread).toBe(false);
    expect(isYourTurn(again)).toBe(false);
  });

  it('is not unread when the session simply starts or ends', () => {
    expect(at([[1, { hook_event_name: 'SessionStart', source: 'startup' }]]).unread).toBe(false);
    expect(at([[1, { hook_event_name: 'Stop' }], [2, { hook_event_name: 'SessionEnd' }]]).unread).toBe(false);
  });

  it('lets the store record that the user has looked', () => {
    const store = new SessionStore();
    store.mutate('s1', () => at([[1, { hook_event_name: 'Stop' }]]));
    const changes: boolean[] = [];
    store.on('session', (s) => changes.push(s.unread));
    expect(store.markSeen('s1')).toBe(true);
    expect(store.markSeen('s1')).toBe(true);
    expect(changes).toEqual([false]);
    expect(store.markSeen('missing')).toBe(false);
  });
});

describe('a permission prompt stays until its own tool call is settled', () => {
  const waiting = (): AgentSession =>
    at([
      [1000, { hook_event_name: 'PreToolUse', tool_use_id: 'a', ...bash('npm publish') }],
      [1001, { hook_event_name: 'PermissionRequest', ...bash('npm publish') }],
    ]);

  it('survives another tool call finishing in parallel', () => {
    const session = at(
      [
        [1002, { hook_event_name: 'PreToolUse', tool_use_id: 'b', tool_name: 'Read', tool_input: { file_path: 'C:\\x\\a.md' } }],
        [1003, { hook_event_name: 'PostToolUse', tool_use_id: 'b', tool_name: 'Read', tool_input: { file_path: 'C:\\x\\a.md' } }],
      ],
      waiting(),
    );
    expect(session.status).toBe('needs_permission');
    expect(session.permission?.summary).toBe('Bash: npm publish');
  });

  it('survives tool calls made by a subagent, however much later', () => {
    const session = at(
      [
        [9000, { hook_event_name: 'PreToolUse', agent_id: 'sub1', tool_use_id: 'c', ...bash('ls') }],
        [9001, { hook_event_name: 'PostToolUse', agent_id: 'sub1', tool_use_id: 'c', ...bash('ls') }],
      ],
      waiting(),
    );
    expect(session.status).toBe('needs_permission');
  });

  it('clears when that tool call finishes', () => {
    const session = at([[5000, { hook_event_name: 'PostToolUse', tool_use_id: 'a', ...bash('npm publish') }]], waiting());
    expect(session.status).toBe('working');
    expect(session.permission).toBeUndefined();
  });

  it('clears when the same agent moves on to a new call, which means it was denied or done', () => {
    const session = at([[5000, { hook_event_name: 'PreToolUse', tool_use_id: 'd', ...bash('git status') }]], waiting());
    expect(session.status).toBe('working');
    expect(session.permission).toBeUndefined();
  });

  it('clears when Claude Code reports that it is idle at its prompt', () => {
    const session = at([[70_000, { hook_event_name: 'Notification', notification_type: 'idle_prompt' }]], waiting());
    expect(session.status).toBe('idle');
    expect(session.permission).toBeUndefined();
    // The user was involved in ending this turn, so it is not flagged as an unread result.
    expect(session.unread).toBe(false);
  });

  it('gives different tool calls different fingerprints', () => {
    expect(toolKey('Bash', { command: 'a' })).toBe(toolKey('Bash', { command: 'a' }));
    expect(toolKey('Bash', { command: 'a' })).not.toBe(toolKey('Bash', { command: 'b' }));
    expect(toolKey('Bash', { command: 'a' })).not.toBe(toolKey('Edit', { command: 'a' }));
    expect(toolKey('Bash', undefined)).toBe(toolKey('Bash', null));
  });
});

describe('other status rules', () => {
  it('does not make a finished session look busy when a background subagent keeps working', () => {
    const idle = at([[1, { hook_event_name: 'UserPromptSubmit', prompt: 'x' }], [2, { hook_event_name: 'Stop' }]]);
    const session = at(
      [
        [3, { hook_event_name: 'PreToolUse', agent_id: 'bg', tool_use_id: 'z', ...bash('sleep 5') }],
        [4, { hook_event_name: 'PostToolUse', agent_id: 'bg', tool_use_id: 'z', ...bash('sleep 5') }],
      ],
      idle,
    );
    expect(session.status).toBe('idle');
    expect(session.unread).toBe(true);
    expect(session.steps).toHaveLength(1);
  });

  it('treats a resumed session as waiting at its prompt, whatever it was doing before', () => {
    const working = at([
      [1, { hook_event_name: 'UserPromptSubmit', prompt: 'x' }],
      [2, { hook_event_name: 'SubagentStart' }],
      [3, { hook_event_name: 'PreToolUse', tool_use_id: 'a', ...bash('build') }],
    ]);
    const resumed = at([[4, { hook_event_name: 'SessionStart', source: 'resume' }]], working);
    expect(resumed).toMatchObject({ status: 'idle', subagents: 0 });
    expect(resumed.steps[0]?.status).toBe('done');
  });

  it('shows the output under the command of the same call when two commands overlap', () => {
    const session = at([
      [1, { hook_event_name: 'PreToolUse', tool_use_id: 'a', ...bash('first') }],
      [2, { hook_event_name: 'PreToolUse', tool_use_id: 'b', ...bash('second') }],
      [3, { hook_event_name: 'PostToolUse', tool_use_id: 'a', ...bash('first'), tool_response: { stdout: 'from first' } }],
    ]);
    expect(session.terminal).toMatchObject({ command: 'first', output: 'from first' });
  });

  it('treats a question from the same agent as moving on from its old prompt', () => {
    const question = { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] } };
    // A prompt that was denied in the chat leaves no PostToolUse behind.
    const asked = at([
      [1000, { hook_event_name: 'PermissionRequest', ...bash('rm x') }],
      [5000, { hook_event_name: 'PreToolUse', tool_use_id: 'q', ...question }],
    ]);
    expect(asked.permission).toBeUndefined();
    expect(asked.status).toBe('asking');

    // Another agent's prompt is unrelated to the main agent's question and stays.
    const parallel = at([
      [1000, { hook_event_name: 'PermissionRequest', agent_id: 'sub', ...bash('rm x') }],
      [5000, { hook_event_name: 'PreToolUse', tool_use_id: 'q', ...question }],
    ]);
    expect(parallel.permission?.agentId).toBe('sub');
    expect(parallel.status).toBe('needs_permission');
  });

  it('takes the six-second permission notice during a question as part of that question', () => {
    const question = { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] } };
    const notice = { hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use AskUserQuestion' };
    let session = at([
      [1000, { hook_event_name: 'PreToolUse', tool_use_id: 'q', ...question }],
      [1100, { hook_event_name: 'PermissionRequest', ...question }],
    ]);
    session = { ...session, question: { ...session.question!, requestId: 'held' } };
    session = at([[7100, notice]], session);
    expect(session.permission).toBeUndefined();
    expect(session.status).toBe('asking');
    expect(session.question?.requestId).toBe('held');
    expect(session.question?.items[0]?.options).toHaveLength(2);

    // The same notice with no question seen yet still means a question, not a permission.
    const alone = at([[1, notice]]);
    expect(alone.permission).toBeUndefined();
    expect(alone.status).toBe('asking');

    // Any other tool's notice is a permission prompt as before.
    const bashNotice = at([[1, { ...notice, message: 'Claude needs your permission to use Bash' }]]);
    expect(bashNotice.status).toBe('needs_permission');
  });

  it('caps very long commands, task lists and option lists', () => {
    const huge = at([[1, { hook_event_name: 'PreToolUse', tool_use_id: 'a', ...bash('x'.repeat(50_000)) }]]);
    expect(huge.terminal?.command.length).toBeLessThanOrEqual(2001);

    const todos = Array.from({ length: 500 }, (_, i) => ({ content: `task ${i}`, status: 'pending' }));
    const tasks = at([[1, { hook_event_name: 'PostToolUse', tool_use_id: 't', tool_name: 'TodoWrite', tool_input: { todos } }]]);
    expect(tasks.tasks).toHaveLength(100);

    const options = Array.from({ length: 40 }, (_, i) => ({ label: `option ${i}` }));
    const asked = at([[1, { hook_event_name: 'PreToolUse', tool_use_id: 'q', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: '?', options }] } }]]);
    expect(asked.question?.items[0]?.options).toHaveLength(12);
  });
});

describe('sanitizeClaudePayload', () => {
  it('rejects anything that is not an object with a session id', () => {
    for (const bad of [null, undefined, 'text', 42, [], {}, { session_id: 7 }, { session_id: '' }, { session_id: 'x'.repeat(300) }]) {
      expect(sanitizeClaudePayload(bad)).toBeUndefined();
    }
  });

  it('drops fields of the wrong type instead of passing them on', () => {
    const payload = sanitizeClaudePayload({ session_id: 's1', cwd: 12, tool_name: ['Bash'], message: { a: 1 }, prompt: 'hello', tool_input: { command: 'ls' } });
    expect(payload).toEqual({ session_id: 's1', prompt: 'hello', tool_input: { command: 'ls' }, tool_response: undefined });
  });
});

describe('the sweep leaves blocked sessions alone', () => {
  const DAY = 24 * 60 * 60 * 1000;

  it('keeps a session that has waited on a prompt for a whole day', () => {
    const store = new SessionStore();
    store.mutate('a', () => {
      const session = newSession('a', 'claude-code', 'C:\\repo', 0);
      setStatus(session, 'needs_permission', 0);
      session.permission = { toolName: 'Bash', summary: 'Bash: deploy', requestedAt: 0 };
      return session;
    });
    store.sweep(DAY);
    expect(store.get('a')).toMatchObject({ status: 'needs_permission', permission: { summary: 'Bash: deploy' } });
  });
});

describe('Codex interrupted turn', () => {
  it('ends the turn without flagging an unread result', () => {
    const meta = parseCodexMeta({ id: 't1', cwd: 'C:\\w', originator: 'Codex Desktop', thread_source: 'user' });
    if (!meta) throw new Error('no meta');
    let session = newCodexSession(meta, 1);
    session = reduceCodexLine(session, { type: 'event_msg', payload: { type: 'task_started' } }, 2);
    session = reduceCodexLine(session, { type: 'event_msg', payload: { type: 'turn_aborted' } }, 3);
    expect(session).toMatchObject({ status: 'idle', unread: false });

    session = reduceCodexLine(session, { type: 'event_msg', payload: { type: 'task_started' } }, 4);
    session = reduceCodexLine(session, { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'ok' } }, 5);
    expect(session).toMatchObject({ status: 'idle', unread: true });
  });
});
