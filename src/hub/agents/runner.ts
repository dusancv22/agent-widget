import crypto from 'node:crypto';
import path from 'node:path';
import type { AgentSession, ChatModel, ImageAttachment, ProjectInfo } from '../../shared/types';
import type { HeldAnswer, PermissionDesk } from '../claude/permissions';
import { claudeProjectsDir } from '../claude/transcript';
import { deriveActivity, finishRunningSteps, newSession, setStatus } from '../session';
import type { SessionStore } from '../store';
import { clip, firstLine } from '../text';
import { transcriptFolderName } from './projects';

/**
 * Runs Claude Code chats that Agent Widget starts itself, from the widget or from a phone.
 *
 * Each chat is Claude Code run through the Agent SDK, in the project's own folder, with the
 * user's own settings (so the widget's hooks report it like any other chat, and the user's
 * permission rules and CLAUDE.md files apply). It always asks before acting: the permission
 * mode is `default`, never one that skips prompts. Its prompts and questions go to the
 * PermissionDesk, which shows them on every screen with the same rules as other chats.
 *
 * A chat's Claude Code process stays open between messages and is closed after a quiet spell;
 * the next message resumes the same conversation from its transcript. That also works after
 * the hub restarts.
 */

/** A chat's process is closed after this long without a turn running. */
const IDLE_CLOSE_MS = 30 * 60 * 1000;
/** At most this many chats run a process at the same time. */
export const MAX_RUNNING_CHATS = 6;
/** Lines of Claude Code's error output kept, to explain a failed start. */
const STDERR_LINES = 8;
/**
 * Inherited variables that would make the chat's Claude Code believe it runs inside another
 * Claude Code session or the VS Code extension (a hub started from such a session carries its
 * `CLAUDE_*` markers), or send its requests through another service (`ANTHROPIC_AUTH_TOKEN`).
 * Removed from its environment, except the settings a user sets on purpose (KEPT_ENV).
 *
 * `ANTHROPIC_API_KEY` is passed on when it is set: the chat then uses that key, billed to its
 * account, which is what Anthropic asks of tools built on the Agent SDK. Without it, the chat
 * uses the Claude Code login on this computer. An empty one counts as not set.
 */
const DROPPED_ENV = /^(CLAUDE_.*|CLAUDECODE|ELECTRON_RUN_AS_NODE|ANTHROPIC_AUTH_TOKEN)$/i;
const KEPT_ENV = /^CLAUDE_CODE_(GIT_BASH_PATH|USE_BEDROCK|USE_VERTEX|USE_FOUNDRY|SKIP_BEDROCK_AUTH|SKIP_VERTEX_AUTH|MAX_OUTPUT_TOKENS|DISABLE_NONESSENTIAL_TRAFFIC|SHELL|SHELL_PREFIX)$/i;
const API_KEY = /^ANTHROPIC_API_KEY$/i;

/** The parts of the Agent SDK the runner uses. The SDK is an ES module, loaded on first use. */
export interface SdkModule {
  query(args: { prompt: AsyncIterable<SdkUserMessage>; options: Record<string, unknown> }): SdkQuery;
}

export interface SdkQuery extends AsyncIterable<Record<string, unknown>> {
  interrupt(): Promise<unknown>;
  close(): void;
}

export interface SdkUserMessage {
  type: 'user';
  message: { role: 'user'; content: Array<Record<string, unknown>> };
  parent_tool_use_id: null;
}

/** Loads the Agent SDK. `import()` keeps it an ES module import in the hub's CommonJS output. */
export function loadAgentSdk(): Promise<SdkModule> {
  return import('@anthropic-ai/claude-agent-sdk') as unknown as Promise<SdkModule>;
}

/** The environment for a chat's Claude Code: the hub's own, without the variables in DROPPED_ENV and without an empty API key. Pure. */
export function chatEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || (DROPPED_ENV.test(key) && !KEPT_ENV.test(key))) continue;
    if (API_KEY.test(key) && value.trim() === '') continue;
    clean[key] = value;
  }
  return clean;
}

/** The SDK message for one instruction: the pictures first, then the text. Pure. */
export function userMessage(text: string, images: ImageAttachment[]): SdkUserMessage {
  const content: Array<Record<string, unknown>> = images.map((image) => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } }));
  if (text) content.push({ type: 'text', text });
  return { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null };
}

/** An async queue of messages: the chat's input, which stays open between turns. */
class MessageQueue implements AsyncIterable<SdkUserMessage> {
  private readonly items: SdkUserMessage[] = [];
  private waiting: ((result: IteratorResult<SdkUserMessage>) => void) | undefined;
  private closed = false;

  push(message: SdkUserMessage): boolean {
    if (this.closed) return false;
    const waiting = this.waiting;
    this.waiting = undefined;
    if (waiting) waiting({ value: message, done: false });
    else this.items.push(message);
    return true;
  }

  close(): void {
    this.closed = true;
    const waiting = this.waiting;
    this.waiting = undefined;
    waiting?.({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<SdkUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          this.waiting = resolve;
        });
      },
      return: () => {
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

interface Chat {
  id: string;
  queue: MessageQueue;
  query: SdkQuery;
  /** Instructions sent and not yet finished, so the session shows "working" until the last one ends. */
  turnsWaiting: number;
  idleTimer?: NodeJS.Timeout;
  /** Prompts are shown one at a time: each waits for the one before it. */
  prompts: Promise<unknown>;
  /** The last lines Claude Code wrote to its error output. */
  stderr: string[];
  closing: boolean;
  /** When an instruction was last sent or a turn last ended, to pick which quiet chat to close. */
  lastActive: number;
}

export interface AgentRunnerOptions {
  store: SessionStore;
  desk: PermissionDesk;
  log: (message: string) => void;
  now?: () => number;
  loadSdk?: () => Promise<SdkModule>;
  env?: NodeJS.ProcessEnv;
  idleCloseMs?: number;
}

/** 'failed': the chat could not be resumed or took no input; the session's last reply says why. */
export type SendResult = 'ok' | 'gone' | 'busy' | 'failed';

export class AgentRunner {
  private readonly chats = new Map<string, Chat>();
  /** Chats being opened right now, so two messages at once do not open two processes. */
  private readonly opening = new Map<string, Promise<Chat | undefined>>();
  private readonly now: () => number;
  private disposed = false;

  constructor(private readonly options: AgentRunnerOptions) {
    this.now = options.now ?? Date.now;
    // Dismissing one of these chats closes it: its process stops (a prompt it was waiting on is denied).
    options.store.on('removed', (id) => {
      const chat = this.chats.get(id);
      if (chat) this.close(chat);
    });
  }

  /** Number of chats with a running Claude Code process. */
  running(): number {
    return this.chats.size;
  }

  /**
   * Starts a new chat in a project with a first instruction.
   * @returns the new chat's session id, or 'busy' when too many chats are running
   */
  async start(project: ProjectInfo, text: string, images: ImageAttachment[], model: ChatModel): Promise<string | 'busy'> {
    if (!this.makeRoom()) return 'busy';
    const id = crypto.randomUUID();
    const now = this.now();
    this.options.store.mutate(id, () => {
      const session = newSession(id, 'claude-code', project.path, now);
      session.host = 'widget';
      session.title = firstLine(text, 60) || session.title;
      session.titleSource = text ? 'prompt' : 'folder';
      session.transcriptPath = path.join(claudeProjectsDir(), transcriptFolderName(project.path), `${id}.jsonl`);
      setStatus(session, 'working', now);
      session.activity = 'Starting Claude Code…';
      return session;
    });
    this.options.log(`starting a new chat in ${project.name}${model === 'default' ? '' : ` (${model})`}`);
    const chat = await this.openOnce(id, project.path, model === 'default' ? undefined : model, false);
    if (!chat) return id;
    // Closed from a screen while Claude Code was starting.
    const session = this.options.store.get(id);
    if (!session || session.dismissed) {
      this.close(chat);
      return id;
    }
    this.push(chat, text, images);
    return id;
  }

  /**
   * Sends a follow-up instruction to one of the hub's chats. A chat whose process was closed
   * (after a quiet spell, or because the hub restarted) is resumed first.
   */
  async send(sessionId: string, text: string, images: ImageAttachment[]): Promise<SendResult> {
    const session = this.options.store.get(sessionId);
    if (!session || session.host !== 'widget' || session.status === 'ended') return 'gone';
    let chat: Chat | undefined = this.chats.get(sessionId);
    if (!chat) {
      if (!this.opening.has(sessionId) && !this.makeRoom()) return 'busy';
      chat = await this.openOnce(sessionId, session.cwd, session.model, true);
      if (!chat) return 'failed';
    }
    return this.push(chat, text, images) ? 'ok' : 'failed';
  }

  /**
   * Stops the turn that is running, like pressing Escape in a chat. A chat that shows as busy
   * but has no process (it stopped while the hub was not looking) is simply shown as stopped.
   */
  async interrupt(sessionId: string): Promise<boolean> {
    const chat = this.chats.get(sessionId);
    if (!chat) {
      const session = this.options.store.get(sessionId);
      if (!session || session.host !== 'widget' || this.opening.has(sessionId)) return false;
      if (session.status !== 'working' && session.status !== 'needs_permission' && session.status !== 'asking') return false;
      this.fail(sessionId, 'Stopped.');
      return true;
    }
    try {
      await chat.query.interrupt();
    } catch (error) {
      this.options.log(`could not stop a chat: ${errorText(error)}`);
      return false;
    }
    return true;
  }

  /** Closes every chat's process. Called when the hub stops. */
  dispose(): void {
    this.disposed = true;
    for (const chat of [...this.chats.values()]) this.close(chat);
  }

  private openOnce(id: string, cwd: string, model: string | undefined, resume: boolean): Promise<Chat | undefined> {
    let pending = this.opening.get(id);
    if (!pending) {
      pending = this.open(id, cwd, model, resume);
      this.opening.set(id, pending);
      void pending.finally(() => this.opening.delete(id));
    }
    return pending;
  }

  /** Starts Claude Code for a chat: a new conversation with this id, or the existing one resumed. */
  private async open(id: string, cwd: string, model: string | undefined, resume: boolean): Promise<Chat | undefined> {
    let sdk: SdkModule;
    try {
      sdk = await (this.options.loadSdk ?? loadAgentSdk)();
    } catch (error) {
      this.fail(id, `The Agent SDK could not be loaded: ${errorText(error)}`);
      return undefined;
    }
    if (this.disposed) return undefined;
    const queue = new MessageQueue();
    const stderr: string[] = [];
    // The chat object is filled in below; canUseTool only runs after the query has started.
    const chat = { id, queue, turnsWaiting: 0, prompts: Promise.resolve(), stderr, closing: false, lastActive: this.now() } as Chat;
    const options: Record<string, unknown> = {
      cwd,
      // Always ask before acting, whatever the user's settings choose as the default mode.
      permissionMode: 'default',
      settingSources: ['user', 'project', 'local'],
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      env: chatEnvironment(this.options.env ?? process.env),
      canUseTool: (toolName: string, input: Record<string, unknown>, extra: { signal?: AbortSignal }) => this.ask(chat, toolName, input, extra?.signal),
      stderr: (data: string) => {
        for (const line of data.split(/\r?\n/)) if (line.trim()) stderr.push(line.trim().slice(0, 300));
        if (stderr.length > STDERR_LINES) stderr.splice(0, stderr.length - STDERR_LINES);
      },
    };
    if (model) options.model = model;
    if (resume) options.resume = id;
    else options.sessionId = id;
    try {
      chat.query = sdk.query({ prompt: queue, options });
    } catch (error) {
      this.fail(id, `Claude Code could not be started: ${errorText(error)}`);
      return undefined;
    }
    this.chats.set(id, chat);
    void this.consume(chat);
    return chat;
  }

  /** Sends one instruction into the chat and shows the chat as working. False when the chat takes no more input. */
  private push(chat: Chat, text: string, images: ImageAttachment[]): boolean {
    if (chat.idleTimer) clearTimeout(chat.idleTimer);
    chat.idleTimer = undefined;
    if (!chat.queue.push(userMessage(text, images))) return false;
    chat.turnsWaiting += 1;
    const now = this.now();
    chat.lastActive = now;
    // The UserPromptSubmit hook does the same; this covers a computer without the hooks.
    this.options.store.mutate(chat.id, (prev) => {
      if (!prev) return undefined;
      const next = structuredClone(prev);
      next.dismissed = false;
      next.unread = false;
      next.lastMessage = undefined;
      if (next.status !== 'needs_permission' && next.status !== 'asking') setStatus(next, 'working', now);
      next.updatedAt = now;
      next.activity = deriveActivity(next);
      return next;
    });
    return true;
  }

  /**
   * Makes sure another chat can run a process: below the limit, or by closing the chat that has
   * been quiet longest (no turn running, nothing waiting for an answer). Its next message
   * resumes it.
   * @returns false when every running chat is busy
   */
  private makeRoom(): boolean {
    if (this.chats.size + this.opening.size < MAX_RUNNING_CHATS) return true;
    const quiet = [...this.chats.values()].filter((chat) => this.isQuiet(chat)).sort((a, b) => a.lastActive - b.lastActive)[0];
    if (!quiet) return false;
    this.close(quiet);
    return true;
  }

  /** No turn running or waiting, and no prompt waiting for an answer. */
  private isQuiet(chat: Chat): boolean {
    return chat.turnsWaiting === 0 && !this.options.desk.holds(chat.id);
  }

  /** Reads the chat's messages until its process ends. */
  private async consume(chat: Chat): Promise<void> {
    try {
      for await (const message of chat.query) this.onMessage(chat, message);
    } catch (error) {
      if (!chat.closing) {
        const detail = chat.stderr.length > 0 ? ` (${chat.stderr[chat.stderr.length - 1]})` : '';
        this.options.log(`a chat stopped with an error: ${errorText(error)}${detail}`);
        this.fail(chat.id, `Claude Code stopped: ${clip(errorText(error), 200)}`);
      }
    } finally {
      if (chat.idleTimer) clearTimeout(chat.idleTimer);
      if (this.chats.get(chat.id) === chat) this.chats.delete(chat.id);
      chat.queue.close();
    }
  }

  private onMessage(chat: Chat, message: Record<string, unknown>): void {
    const type = message.type;
    if (type === 'system' && message.subtype === 'init' && typeof message.model === 'string') {
      const model = message.model;
      this.options.store.mutate(chat.id, (prev) => (prev && !prev.model ? { ...prev, model } : undefined));
      return;
    }
    if (type === 'assistant' && message.parent_tool_use_id === null) {
      const model = (message.message as { model?: unknown } | undefined)?.model;
      if (typeof model === 'string' && model) this.options.store.mutate(chat.id, (prev) => (prev && prev.model !== model ? { ...prev, model } : undefined));
      return;
    }
    if (type === 'result') this.onTurnEnd(chat, message);
  }

  /**
   * A turn ended. The Stop hook normally reports this; the runner reports it too, for turns
   * that end without one (a Stop pressed on a screen, an error, a computer without the hooks).
   */
  private onTurnEnd(chat: Chat, result: Record<string, unknown>): void {
    const queued = typeof result.queued_turn_count === 'number' ? result.queued_turn_count : undefined;
    chat.turnsWaiting = queued ?? Math.max(0, chat.turnsWaiting - 1);
    if (chat.turnsWaiting > 0) return;

    const failed = result.subtype !== 'success' || result.is_error === true;
    const errors = Array.isArray(result.errors) ? result.errors.filter((e): e is string => typeof e === 'string') : [];
    const text = typeof result.result === 'string' ? result.result : '';
    const now = this.now();
    this.options.store.mutate(chat.id, (prev) => {
      if (!prev || prev.status === 'ended') return undefined;
      const next: AgentSession = structuredClone(prev);
      if (next.status !== 'idle') {
        finishRunningSteps(next, now);
        if (next.terminal) next.terminal.running = false;
        next.permission = undefined;
        next.question = undefined;
        next.unread = true;
        setStatus(next, 'idle', now);
      }
      if (failed && errors.length > 0) next.lastMessage = clip(`Stopped: ${errors.join('; ')}`, 280);
      else if (!next.lastMessage && text) next.lastMessage = clip(text, 280);
      next.updatedAt = now;
      next.activity = deriveActivity(next);
      return next;
    });

    chat.lastActive = now;
    // One timer per chat: a turn the chat runs by itself (a background task finishing) ends
    // with a result too, and must not leave an older timer behind.
    if (chat.idleTimer) clearTimeout(chat.idleTimer);
    chat.idleTimer = setTimeout(() => {
      chat.idleTimer = undefined;
      if (this.isQuiet(chat)) this.close(chat);
    }, this.options.idleCloseMs ?? IDLE_CLOSE_MS);
    chat.idleTimer.unref();
  }

  /** Hands a permission prompt or question to the desk, one at a time per chat. */
  private ask(chat: Chat, toolName: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<HeldAnswer> {
    const turn = chat.prompts.then(() => this.options.desk.holdCallback(chat.id, toolName, input, signal));
    chat.prompts = turn.catch(() => undefined);
    return turn.catch((error: unknown) => {
      this.options.log(`a prompt could not be shown: ${errorText(error)}`);
      return { behavior: 'deny', message: 'Agent Widget could not show this request.' } as HeldAnswer;
    });
  }

  private close(chat: Chat): void {
    chat.closing = true;
    if (chat.idleTimer) clearTimeout(chat.idleTimer);
    chat.queue.close();
    try {
      chat.query.close();
    } catch {
      // Already closed.
    }
    if (this.chats.get(chat.id) === chat) this.chats.delete(chat.id);
  }

  /** Shows on the session that the chat could not run. */
  private fail(id: string, reason: string): void {
    this.options.log(reason);
    const now = this.now();
    this.options.store.mutate(id, (prev) => {
      if (!prev) return undefined;
      const next = structuredClone(prev);
      finishRunningSteps(next, now);
      next.permission = undefined;
      next.question = undefined;
      next.lastMessage = clip(reason, 280);
      next.unread = true;
      setStatus(next, 'idle', now);
      next.updatedAt = now;
      next.activity = deriveActivity(next);
      return next;
    });
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

