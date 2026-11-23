import type { AgentSession, PendingQuestion, TaskItem } from '../../shared/types';
import { deriveActivity, finishRunningSteps, newSession, setStatus, upsertStep } from '../session';
import { clip, firstLine, str, tail } from '../text';
import { describeDetail, describePermission, describeTool, isShellTool } from './describe';

/**
 * The JSON body Claude Code sends for a hook event. Only the fields the widget reads are
 * listed. Everything is optional because the payload comes from outside the hub and its
 * shape varies by event and by Claude Code version.
 */
export interface ClaudeHookPayload {
  hook_event_name?: string;
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  /** Present when the event fired inside a subagent. */
  agent_id?: string;
  agent_type?: string;
  /** SessionStart: startup | resume | clear | compact | fork */
  source?: string;
  /** SessionEnd */
  reason?: string;
  /** UserPromptSubmit */
  prompt?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_response?: unknown;
  tool_use_id?: string;
  /** Notification */
  notification_type?: string;
  message?: string;
  /** Stop */
  last_assistant_message?: string;
}

const STRING_FIELDS = [
  'hook_event_name',
  'session_id',
  'transcript_path',
  'cwd',
  'agent_id',
  'agent_type',
  'source',
  'reason',
  'prompt',
  'tool_name',
  'tool_use_id',
  'notification_type',
  'message',
  'last_assistant_message',
] as const;

/** Limits that keep one odd event from bloating the state sent to every screen. */
const MAX_COMMAND_CHARS = 2000;
const MAX_TASKS = 100;
const MAX_OPTIONS = 12;
/** Claude asks at most four questions at a time. A few more are kept in case that changes. */
const MAX_QUESTIONS = 8;
/**
 * A tool call from the same agent this long after a permission prompt means the prompt was
 * answered. Shorter gaps can be a sibling call from the same parallel batch.
 */
const SIBLING_WINDOW_MS = 1500;

/**
 * Checks a raw hook body at the boundary and keeps only fields of the expected type, so the
 * rest of the hub can rely on strings being strings. Returns undefined for anything that
 * is not an object with a usable session id.
 */
export function sanitizeClaudePayload(raw: unknown): ClaudeHookPayload | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const payload: Record<string, unknown> = { tool_input: source.tool_input, tool_response: source.tool_response };
  for (const field of STRING_FIELDS) {
    if (typeof source[field] === 'string') payload[field] = source[field];
  }
  const id = payload.session_id;
  if (typeof id !== 'string' || id.length === 0 || id.length > 200) return undefined;
  return payload as ClaudeHookPayload;
}

/**
 * Applies one Claude Code hook event to a session and returns the updated session.
 *
 * Pure: the input session is not modified, and the clock is passed in. This is the single
 * place that decides what each hook event means for the widget.
 *
 * @param prev the session as it was, or undefined when this is the first event seen for it
 * @param payload the hook's JSON body, already passed through `sanitizeClaudePayload`
 * @param now current time in milliseconds
 * @returns the new session, or undefined when the payload has no session id
 */
export function reduceClaudeHook(
  prev: AgentSession | undefined,
  payload: ClaudeHookPayload,
  now: number,
): AgentSession | undefined {
  const id = payload.session_id;
  if (!id) return undefined;

  const event = payload.hook_event_name ?? '';
  const session: AgentSession = prev
    ? structuredClone(prev)
    : newSession(id, 'claude-code', payload.cwd ?? '', now);

  session.updatedAt = now;
  if (payload.transcript_path) session.transcriptPath = payload.transcript_path;
  if (!session.cwd && payload.cwd) {
    // First time we learn the folder: also fix the labels that were derived from it.
    const fresh = newSession(id, 'claude-code', payload.cwd, now);
    session.cwd = fresh.cwd;
    session.project = fresh.project;
    if (session.titleSource === 'folder') session.title = fresh.title;
  }

  /** Subagent that sent the event. Undefined for the main agent. */
  const agent = payload.agent_id;
  const toolName = payload.tool_name ?? '';
  const stepId = payload.tool_use_id ?? `${event}:${now}`;
  /**
   * A background subagent can keep using tools after the main agent has finished its turn.
   * Those events add steps but must not make a finished session look busy again.
   */
  const backgroundEvent = agent !== undefined && session.status === 'idle';

  switch (event) {
    case 'SessionStart': {
      if (payload.source === 'clear') {
        session.tasks = [];
        session.steps = [];
        session.terminal = undefined;
        session.lastMessage = undefined;
      }
      // A compaction fires SessionStart in the middle of a turn: keep everything then.
      // Any other start means the session is at its prompt, whatever it was doing before.
      if (payload.source !== 'compact') {
        finishRunningSteps(session, now);
        session.permission = undefined;
        session.question = undefined;
        session.subagents = 0;
        setStatus(session, 'idle', now);
      }
      break;
    }

    case 'UserPromptSubmit': {
      revive(session);
      session.permission = undefined;
      session.question = undefined;
      session.lastMessage = undefined;
      setStatus(session, 'working', now);
      // Until Claude Code writes its own title, the first line of the prompt is the best label.
      if (session.titleSource === 'folder' && payload.prompt && !payload.prompt.startsWith('<')) {
        session.title = firstLine(payload.prompt, 60) || session.title;
        session.titleSource = 'prompt';
      }
      break;
    }

    case 'PreToolUse': {
      const description = describeTool(toolName, payload.tool_input);
      upsertStep(session, {
        id: stepId,
        kind: description.kind,
        label: description.label,
        status: 'running',
        startedAt: now,
      });
      if (isShellTool(toolName)) {
        session.terminal = { command: capCommand(description.detail ?? ''), running: true };
      }
      const { permission, question } = session;
      if (toolName === 'AskUserQuestion') {
        session.question = parseQuestion(payload.tool_input, now);
      } else if (question && agent === undefined && now - question.askedAt > SIBLING_WINDOW_MS) {
        session.question = undefined;
      }
      // The same agent moving on to a new tool call, a question included, means its earlier
      // prompt was answered (allowed or denied). Other agents' calls say nothing about it.
      if (permission && permission.agentId === agent && now - permission.requestedAt > SIBLING_WINDOW_MS) {
        session.permission = undefined;
      }
      if (!backgroundEvent) {
        revive(session);
        settle(session, now);
      }
      break;
    }

    case 'PermissionRequest': {
      if (toolName === 'AskUserQuestion') {
        // Usually PreToolUse already showed this same question. Replacing it would drop a
        // held request's id, so it is only replaced when it is a different call.
        const key = toolKey(toolName, payload.tool_input);
        if (session.question?.key !== key) session.question = parseQuestion(payload.tool_input, now);
      } else {
        session.permission = {
          toolName,
          summary: describePermission(toolName, payload.tool_input),
          requestedAt: now,
          key: toolKey(toolName, payload.tool_input),
          agentId: agent,
          detail: describeDetail(toolName, payload.tool_input),
        };
      }
      revive(session);
      settle(session, now);
      break;
    }

    case 'PostToolUse':
    case 'PostToolUseFailure': {
      const failed = event === 'PostToolUseFailure';
      const existing = session.steps.find((s) => s.id === stepId);
      const description = describeTool(toolName, payload.tool_input);
      upsertStep(session, {
        id: stepId,
        kind: existing?.kind ?? description.kind,
        label: existing?.label ?? description.label,
        status: failed ? 'failed' : 'done',
        startedAt: existing?.startedAt ?? now,
        endedAt: now,
      });
      if (isShellTool(toolName)) {
        // Take the command from this same event, so output is never shown under another call's command.
        session.terminal = {
          command: capCommand(description.detail ?? session.terminal?.command ?? ''),
          output: tail(extractOutput(payload.tool_response), 6, 600) || undefined,
          running: false,
          failed,
        };
      }
      if (!failed) session.tasks = applyTaskTool(session.tasks, toolName, payload.tool_input, payload.tool_response);
      // Only the tool call a prompt belongs to clears it. Unrelated calls finishing in
      // parallel, or inside a subagent, leave it in place.
      if (session.permission?.key === toolKey(toolName, payload.tool_input)) session.permission = undefined;
      if (toolName === 'AskUserQuestion') session.question = undefined;
      if (!backgroundEvent) settle(session, now);
      break;
    }

    case 'Notification': {
      const kind = payload.notification_type;
      if (kind === 'permission_prompt') {
        // Claude Code sends this for any prompt left unanswered for about six seconds, the
        // question card included ("…permission to use AskUserQuestion"). While a question
        // is open, it is about that question, not a new permission prompt. Taking it as one
        // would put "needs permission" above the question and hide the question's form.
        const aboutQuestion = (session.question !== undefined && !session.question.answered) || /\bAskUserQuestion\b/.test(payload.message ?? '');
        if (aboutQuestion) {
          session.question ??= {
            items: [{ question: 'Claude has a question for you', options: [], multiSelect: false }],
            askedAt: now,
          };
        } else {
          session.permission ??= {
            toolName: '',
            summary: clip(payload.message ?? 'Claude needs your permission', 240),
            requestedAt: now,
            agentId: agent,
          };
        }
        settle(session, now);
      } else if (kind === 'elicitation_dialog' || kind === 'elicitation_url_dialog' || kind === 'agent_needs_input') {
        session.question ??= {
          items: [{ question: clip(payload.message ?? 'Claude is waiting for your input', 240), options: [], multiSelect: false }],
          askedAt: now,
        };
        settle(session, now);
      } else if (kind === 'idle_prompt' && session.status !== 'idle' && session.status !== 'ended') {
        // Claude Code sends this about a minute after it stopped and is waiting at its
        // prompt. It covers turns that ended without a Stop event, such as an interrupt
        // or a denied permission.
        session.unread = session.status === 'working';
        finishRunningSteps(session, now);
        session.permission = undefined;
        session.question = undefined;
        setStatus(session, 'idle', now);
      }
      break;
    }

    case 'Stop': {
      finishRunningSteps(session, now);
      if (session.terminal) session.terminal.running = false;
      session.permission = undefined;
      session.question = undefined;
      session.lastMessage = payload.last_assistant_message
        ? clip(payload.last_assistant_message, 280)
        : session.lastMessage;
      // The turn is over and the result is waiting to be read.
      session.unread = true;
      setStatus(session, 'idle', now);
      break;
    }

    case 'SubagentStart':
      session.subagents += 1;
      break;

    case 'SubagentStop':
      session.subagents = Math.max(0, session.subagents - 1);
      break;

    case 'SessionEnd': {
      finishRunningSteps(session, now);
      session.permission = undefined;
      session.question = undefined;
      session.subagents = 0;
      if (session.host === 'widget') {
        // A chat the hub runs ends its process after a quiet spell and resumes on the next
        // message. For the user it is still open, until they dismiss it.
        if (session.status !== 'idle') setStatus(session, 'idle', now);
        break;
      }
      session.unread = false;
      setStatus(session, 'ended', now);
      break;
    }

    default:
      // Unknown or newer events only refresh `updatedAt`.
      break;
  }

  session.activity = deriveActivity(session);
  return session;
}

/** The agent is active again: show the session, and it is no longer waiting to be read. */
function revive(session: AgentSession): void {
  session.dismissed = false;
  session.unread = false;
}

/**
 * Sets the status from what the session is waiting on, if anything: an unanswered permission
 * prompt first, then an unanswered question, otherwise working.
 */
export function settle(session: AgentSession, now: number): void {
  // A prompt the user already answered from a screen no longer blocks the agent.
  if (session.permission && !session.permission.answeredWith) setStatus(session, 'needs_permission', now);
  else if (session.question && !session.question.answered) setStatus(session, 'asking', now);
  else setStatus(session, 'working', now);
}

function capCommand(command: string): string {
  return command.length > MAX_COMMAND_CHARS ? `${command.slice(0, MAX_COMMAND_CHARS)}…` : command;
}

/**
 * Short fingerprint of one tool call (name plus input). A permission prompt carries no
 * call id, so this is how the prompt is matched to the call that finishes later.
 */
export function toolKey(toolName: string, input: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(input ?? null) ?? '';
  } catch {
    text = '';
  }
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${toolName}:${(hash >>> 0).toString(16)}:${text.length}`;
}

/**
 * Reads the questions out of an AskUserQuestion tool input, clipped for display. The
 * fingerprint of the whole input is kept, so a held request can be matched to it.
 */
export function parseQuestion(input: unknown, now: number): PendingQuestion {
  const questions = (input as { questions?: unknown } | undefined)?.questions;
  const list = (Array.isArray(questions) ? questions : []).slice(0, MAX_QUESTIONS);
  const items = list.map((entry) => {
    const q = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const options = Array.isArray(q.options) ? q.options : [];
    return {
      header: typeof q.header === 'string' && q.header ? clip(q.header, 24) : undefined,
      question: clip(typeof q.question === 'string' && q.question ? q.question : 'Claude has a question', 240),
      options: options.slice(0, MAX_OPTIONS).map((o) => {
        const label = typeof o === 'string' ? o : (str(o, 'label') ?? '');
        const description = typeof o === 'string' ? undefined : str(o, 'description');
        return { label: clip(label || '(no label)', 80), description: description ? clip(description, 160) : undefined };
      }),
      multiSelect: q.multiSelect === true,
    };
  });
  return {
    items: items.length > 0 ? items : [{ question: 'Claude has a question', options: [], multiSelect: false }],
    askedAt: now,
    key: toolKey('AskUserQuestion', input),
  };
}

/** Pulls printable output out of a tool response, whatever shape it has. */
function extractOutput(response: unknown): string {
  if (typeof response === 'string') return response;
  if (response && typeof response === 'object') {
    const parts = [str(response, 'stdout'), str(response, 'stderr'), str(response, 'output')];
    return parts.filter((p): p is string => typeof p === 'string' && p.length > 0).join('\n');
  }
  return '';
}

/**
 * Applies a task-list tool call to the task list. Claude Code has two generations of these
 * tools, and both are handled:
 * - `TodoWrite` replaces the whole list
 * - `TaskCreate` adds one task, and `TaskUpdate` changes or deletes one by id
 */
export function applyTaskTool(tasks: TaskItem[], toolName: string, input: unknown, response: unknown): TaskItem[] {
  if (toolName === 'TodoWrite') {
    const todos = (input as { todos?: unknown } | undefined)?.todos;
    if (!Array.isArray(todos)) return tasks;
    return todos.slice(0, MAX_TASKS).map((todo, index) => ({
      id: String(index + 1),
      subject: clip(str(todo, 'content') ?? str(todo, 'subject') ?? 'Task', 120),
      activeForm: clipOptional(str(todo, 'activeForm')),
      status: normaliseStatus(str(todo, 'status')),
    }));
  }

  if (toolName === 'TaskCreate') {
    const subject = str(input, 'subject');
    if (!subject || tasks.length >= MAX_TASKS) return tasks;
    const id = createdTaskId(response) ?? String(nextNumericId(tasks));
    if (tasks.some((t) => t.id === id)) return tasks;
    return [...tasks, { id, subject: clip(subject, 120), activeForm: clipOptional(str(input, 'activeForm')), status: 'pending' }];
  }

  if (toolName === 'TaskUpdate') {
    const id = str(input, 'taskId');
    if (!id) return tasks;
    const status = str(input, 'status');
    if (status === 'deleted') return tasks.filter((t) => t.id !== id);
    return tasks.map((t) =>
      t.id === id
        ? {
            ...t,
            subject: str(input, 'subject') ? clip(str(input, 'subject') as string, 120) : t.subject,
            activeForm: clipOptional(str(input, 'activeForm')) ?? t.activeForm,
            status: status ? normaliseStatus(status) : t.status,
          }
        : t,
    );
  }

  return tasks;
}

function clipOptional(text: string | undefined): string | undefined {
  return text === undefined ? undefined : clip(text, 120);
}

function normaliseStatus(status: string | undefined): TaskItem['status'] {
  return status === 'completed' || status === 'in_progress' ? status : 'pending';
}

/** Finds the id Claude Code assigned to a newly created task, in either response shape. */
function createdTaskId(response: unknown): string | undefined {
  if (response && typeof response === 'object') {
    const task = (response as { task?: unknown }).task;
    const id = str(task, 'id') ?? str(response, 'id') ?? str(response, 'taskId');
    if (id) return id;
  }
  const text = typeof response === 'string' ? response : JSON.stringify(response ?? '');
  return /#(\d+)/.exec(text)?.[1];
}

function nextNumericId(tasks: TaskItem[]): number {
  const numbers = tasks.map((t) => Number(t.id)).filter((n) => Number.isInteger(n));
  return numbers.length > 0 ? Math.max(...numbers) + 1 : 1;
}
