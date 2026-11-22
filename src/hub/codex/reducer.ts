import type { AgentSession, Host, Step } from '../../shared/types';
import { finishRunningSteps, newSession, setStatus, upsertStep } from '../session';
import { clip, effortLevel, fileName, firstLine, modelId, str, tail } from '../text';

/**
 * One line of a Codex session file (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`).
 * The format is not a published contract, so every field is treated as optional.
 */
export interface CodexLine {
  timestamp?: string;
  ordinal?: number;
  type?: string;
  payload?: Record<string, unknown>;
}

/** Facts from the `session_meta` line at the top of a Codex session file. */
export interface CodexMeta {
  id: string;
  cwd: string;
  host: Host;
  /**
   * False for threads Codex starts on its own, such as its automatic approval reviewer.
   * Those are not conversations the user is having, so the widget does not list them.
   */
  userThread: boolean;
}

/** Reads the `session_meta` payload. Returns undefined when it has no thread id. */
export function parseCodexMeta(payload: Record<string, unknown> | undefined): CodexMeta | undefined {
  const id = str(payload, 'id');
  if (!id) return undefined;
  const threadSource = str(payload, 'thread_source');
  const isSubagent = typeof payload?.source === 'object' && payload.source !== null;
  return {
    id,
    cwd: str(payload, 'cwd') ?? '',
    host: codexHost(str(payload, 'originator')),
    userThread: !isSubagent && (threadSource === undefined || threadSource === 'user'),
  };
}

function codexHost(originator: string | undefined): Host {
  const name = (originator ?? '').toLowerCase();
  if (name.includes('desktop')) return 'codex-desktop';
  if (name.includes('vscode')) return 'codex-vscode';
  if (name.includes('cli') || name.includes('tui') || name.includes('exec')) return 'codex-cli';
  return 'unknown';
}

/**
 * Applies one line of a Codex session file to a session and returns the updated session.
 * Pure. Lines the widget does not care about return the session unchanged.
 *
 * Codex only records items once they have finished, so unlike Claude Code there is no
 * "running" step: the activity line shows the latest finished step or commentary instead.
 */
export function reduceCodexLine(prev: AgentSession, line: CodexLine, now: number): AgentSession {
  if (line.type === 'turn_context' && line.payload) return applyTurnContext(prev, line.payload);
  if (line.type !== 'event_msg' || !line.payload) return prev;
  const payload = line.payload;
  const kind = str(payload, 'type');
  const session = structuredClone(prev);

  if (kind === 'task_started') {
    setStatus(session, 'working', now);
    session.dismissed = false;
    session.unread = false;
    session.lastMessage = undefined;
    session.activity = 'Thinking…';
  } else if (kind === 'task_complete') {
    finishRunningSteps(session, now);
    if (session.terminal) session.terminal.running = false;
    const last = str(payload, 'last_agent_message');
    if (last) session.lastMessage = clip(last, 280);
    session.unread = true;
    setStatus(session, 'idle', now);
    session.activity = 'Finished, waiting for you';
  } else if (kind === 'turn_aborted') {
    // The user interrupted the turn. It is over, and there is no new result to read.
    finishRunningSteps(session, now);
    if (session.terminal) session.terminal.running = false;
    session.unread = false;
    setStatus(session, 'idle', now);
    session.activity = 'Stopped, waiting for you';
  } else if (kind === 'item_completed') {
    const item = payload.item as Record<string, unknown> | undefined;
    if (!item) return prev;
    applyItem(session, item, line.ordinal ?? now, now);
  } else {
    return prev;
  }

  session.updatedAt = now;
  return session;
}

/**
 * Codex writes a `turn_context` line at the start of every turn with the model and reasoning
 * effort it will use. The effort is also kept inside the collaboration-mode settings, which
 * is read when the plain field is missing. The line is not activity, so `updatedAt` is left alone.
 */
function applyTurnContext(prev: AgentSession, payload: Record<string, unknown>): AgentSession {
  const model = modelId(payload.model);
  if (!model) return prev;
  const mode = payload.collaboration_mode as { settings?: unknown } | undefined;
  const effort = effortLevel(payload.effort) ?? effortLevel(str(mode?.settings, 'reasoning_effort'));
  if (model === prev.model && effort === prev.effort) return prev;
  return { ...prev, model, effort };
}

function applyItem(session: AgentSession, item: Record<string, unknown>, ordinal: number, now: number): void {
  const type = str(item, 'type');
  const id = str(item, 'id') ?? `item-${ordinal}`;
  const failed = str(item, 'status') === 'failed';
  const step = (kind: Step['kind'], label: string): void => {
    upsertStep(session, { id, kind, label, status: failed ? 'failed' : 'done', startedAt: now, endedAt: now });
    if (session.status === 'working') session.activity = label;
  };

  switch (type) {
    case 'UserMessage': {
      const text = firstText(item.content);
      if (text && session.titleSource === 'folder') {
        session.title = firstLine(text, 60) || session.title;
        session.titleSource = 'prompt';
      }
      break;
    }
    case 'AgentMessage': {
      const text = firstText(item.content);
      if (text) {
        session.lastMessage = clip(text, 280);
        if (session.status === 'working') session.activity = clip(text, 90);
      }
      break;
    }
    case 'CommandExecution': {
      const parts = Array.isArray(item.command) ? item.command.filter((p): p is string => typeof p === 'string') : [];
      // Codex wraps commands in a shell call such as ["powershell", "-Command", "<the command>"].
      const command = parts[parts.length - 1] ?? str(item, 'command') ?? '';
      step('terminal', `Run ${firstLine(command, 70)}`);
      session.terminal = {
        command,
        output: tail(str(item, 'aggregated_output') ?? '', 6, 600) || undefined,
        running: false,
        failed,
      };
      break;
    }
    case 'FileChange': {
      const files = item.changes && typeof item.changes === 'object' ? Object.keys(item.changes) : [];
      const first = files[0] ? fileName(files[0]) : 'files';
      step('edit', files.length > 1 ? `Edit ${first} and ${files.length - 1} more` : `Edit ${first}`);
      break;
    }
    case 'McpToolCall': {
      const title = str(item.arguments, 'title');
      const server = (str(item, 'server') ?? 'mcp').replace(/[_-]+/g, ' ');
      step('mcp', clip(`${server}: ${title ?? str(item, 'tool') ?? 'tool'}`, 80));
      break;
    }
    case 'Extension': {
      const query = str(item, 'query');
      const extension = str(item, 'kind') ?? 'extension';
      step(extension.startsWith('web') ? 'web' : 'other', query ? `Search the web: ${clip(query, 60)}` : clip(extension, 60));
      break;
    }
    case 'ImageView':
      step('read', `View ${fileName(str(item, 'path') ?? 'image')}`);
      break;
    default:
      // Reasoning and unknown item types carry nothing the widget shows.
      break;
  }
}

/** Finds the first piece of text in a Codex content array. */
function firstText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  for (const part of content) {
    const text = typeof part === 'string' ? part : str(part, 'text');
    if (text && text.trim().length > 0) return text;
  }
  return undefined;
}

/** Creates the session object for a Codex thread from its metadata. */
export function newCodexSession(meta: CodexMeta, now: number): AgentSession {
  const session = newSession(meta.id, 'codex', meta.cwd, now);
  session.host = meta.host;
  return session;
}
