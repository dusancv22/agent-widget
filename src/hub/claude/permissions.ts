import crypto from 'node:crypto';
import type http from 'node:http';
import { type AgentSession, type Host, type PendingPermission, type PendingQuestion, type PromptDecision, canAnswerFromScreen } from '../../shared/types';
import { deriveActivity } from '../session';
import type { SettingsStore } from '../settings';
import type { SessionStore } from '../store';
import { str } from '../text';
import { describeDetail, describePermission } from './describe';
import { parseQuestion, sanitizeClaudePayload, settle, toolKey } from './reducer';

/**
 * Longest time the hub keeps a prompt open. It must stay below the `timeout` of the
 * PermissionRequest hook (see hooks-installer.ts), so the hub always lets go first.
 */
export const MAX_HOLD_MS = 25 * 60 * 1000;
/**
 * Longest time a chat the hub runs itself waits for an answer. Nothing else can answer it, so
 * it waits much longer than a hook call; after that the request is denied and the agent goes on.
 */
export const MAX_CALLBACK_HOLD_MS = 12 * 60 * 60 * 1000;

/** A plan approval needs the plan shown and has mode choices. It is answered in the chat for now. */
const NOT_ANSWERABLE_HERE = new Set(['ExitPlanMode']);

/**
 * Tools a phone may allow, when their whole input fits in the summary it was shown. Anything
 * else (file edits, MCP calls, starting agents, …) is decided at the computer, where the chat
 * shows the full request. A phone can always deny.
 */
const PHONE_MAY_ALLOW = new Set(['Bash', 'PowerShell', 'Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch']);
/** File edits a phone may allow when the prompt carries the whole edit as its detail. */
const PHONE_MAY_ALLOW_WITH_DETAIL = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
/**
 * Requests that touch Claude Code's own settings, permissions or login, its MCP servers, git
 * hooks or git config (code that runs later by itself), or that ask to leave the sandbox, are
 * never allowed from a phone.
 */
const NEVER_FROM_PHONE = /(\.claude[\\/]+settings|\.credentials\.json|\.mcp\.json|\.git[\\/]+(hooks|config)|bypassPermissions|dangerously-?skip-?permissions|dangerouslyDisableSandbox|defaultMode)/i;
/** A path that climbs with ".." near Claude Code's or git's own folders could reach them by another name. */
const CLIMBS = /(^|[\\/"])\.\.([\\/"]|$)/;
const OWN_FOLDERS = /\.(claude|git)\b/i;
/**
 * Characters that change how text is drawn without being seen: bidirectional controls and
 * zero-width characters. A request with any of them may not look like what it does, so a phone
 * may not allow it. Built from character codes, so no invisible character sits in this file.
 */
const INVISIBLE_RANGES: Array<[number, number]> = [
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x2069],
  [0xfeff, 0xfeff],
];
const INVISIBLE = new RegExp('[' + INVISIBLE_RANGES.map(([from, to]) => String.fromCharCode(from) + '-' + String.fromCharCode(to)).join('') + ']');

/**
 * Whether a phone may allow this prompt: an allowed tool whose whole request the phone was
 * shown (a summary not cut short with "…", or the full detail of an edit or a long command),
 * and nothing about Claude Code's settings. Pure.
 *
 * @param detail the prompt's detail (see describeDetail), present only when it is complete
 */
export function phoneMayAllow(toolName: string, input: unknown, summary: string, detail?: string): boolean {
  const shownInFull = PHONE_MAY_ALLOW.has(toolName) ? !summary.endsWith('…') || detail !== undefined : PHONE_MAY_ALLOW_WITH_DETAIL.has(toolName) && detail !== undefined;
  if (!shownInFull) return false;
  let text: string;
  try {
    text = JSON.stringify(input ?? null);
  } catch {
    return false;
  }
  if (INVISIBLE.test(text)) return false;
  if (CLIMBS.test(text) && OWN_FOLDERS.test(text)) return false;
  // "a\.\b" names the same file as "a\b".
  return !NEVER_FROM_PHONE.test(text.replace(/[\\/]+\.(?=[\\/])/g, ''));
}

/** Limits on an answer from a screen. */
const MAX_CHOICES = 16;
const MAX_TYPED_CHARS = 2000;

type HeldKind = 'permission' | 'question';

/** The answer to a prompt of a chat the hub runs itself, in the shape the Agent SDK expects. */
export type HeldAnswer = { behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string };

interface Held {
  kind: HeldKind;
  requestId: string;
  sessionId: string;
  /** The open hook call, for a chat in VS Code or the Claude app. */
  res?: http.ServerResponse;
  /** Where the answer goes, for a chat the hub runs itself (see holdCallback). */
  resolve?: (answer: HeldAnswer) => void;
  timer: NodeJS.Timeout;
  /** The tool input exactly as Claude Code sent it: echoed back with a question's answers, or with an Allow. */
  input?: unknown;
  /** For a permission prompt: whether a phone may allow it (see phoneMayAllow). */
  phoneMayAllow: boolean;
  /** For a chat the hub runs: what to show again if an event replaces the prompt on the session. */
  shown?: { permission?: PendingPermission; question?: PendingQuestion };
}

/** True while the held prompt can still be answered. */
function isOpen(entry: Held): boolean {
  if (entry.resolve) return true;
  return entry.res !== undefined && !entry.res.destroyed && !entry.res.writableEnded;
}

/**
 * Turns a screen's replies into the `answers` map Claude Code expects for AskUserQuestion:
 * question text -> chosen label, several labels joined with ", ", or the typed text.
 *
 * Labels and question texts come from Claude's original tool input, never from the screen,
 * so they match exactly. Pure.
 *
 * @param input the AskUserQuestion tool input as Claude Code sent it
 * @param replies one reply per question, in the same order: `{ choices: number[], text?: string }`
 * @returns the answers, or undefined when the replies do not fit the questions (wrong count,
 *   unknown option, more than one answer to a single-choice question, nothing chosen)
 */
export function buildAnswers(input: unknown, replies: unknown): Record<string, string> | undefined {
  const questions = (input as { questions?: unknown } | null | undefined)?.questions;
  if (!Array.isArray(questions) || questions.length === 0 || !Array.isArray(replies) || replies.length !== questions.length) return undefined;

  const answers = new Map<string, string>();
  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i] as Record<string, unknown> | null;
    const reply = replies[i] as { choices?: unknown; text?: unknown } | null;
    if (!q || typeof q.question !== 'string' || answers.has(q.question)) return undefined;
    if (!reply || typeof reply !== 'object' || !Array.isArray(reply.choices) || reply.choices.length > MAX_CHOICES) return undefined;

    const options = Array.isArray(q.options) ? q.options : [];
    const labels: string[] = [];
    for (const choice of reply.choices) {
      if (!Number.isInteger(choice) || choice < 0 || choice >= options.length) return undefined;
      const option = options[choice] as unknown;
      const label = typeof option === 'string' ? option : str(option, 'label');
      if (!label) return undefined;
      if (!labels.includes(label)) labels.push(label);
    }
    if (reply.text !== undefined && typeof reply.text !== 'string') return undefined;
    const typed = typeof reply.text === 'string' ? reply.text.trim() : '';
    if (typed.length > MAX_TYPED_CHARS) return undefined;

    const parts = typed ? [...labels, typed] : labels;
    if (parts.length === 0 || (q.multiSelect !== true && parts.length > 1)) return undefined;
    answers.set(q.question, parts.join(', '));
  }
  // fromEntries makes every key an own property, even one named like a prototype field.
  return Object.fromEntries(answers);
}

/** True when the input has the shape of an AskUserQuestion call the hub can answer. */
function isQuestionInput(input: unknown): boolean {
  const questions = (input as { questions?: unknown } | null | undefined)?.questions;
  return Array.isArray(questions) && questions.length > 0 && questions.every((q) => typeof (q as { question?: unknown } | null)?.question === 'string');
}

/**
 * Keeps permission prompts and questions open so they can be answered from a screen.
 *
 * How it works: Claude Code sends a `PermissionRequest` hook call and, at the same moment,
 * shows its own prompt or question card in the chat. Instead of answering the call straight
 * away, the hub keeps it open. If the user answers in the widget, the answer goes back on that
 * call: allow or deny for a prompt, allow with the chosen answers for a question. If the user
 * answers in the chat instead, Claude Code goes ahead and ignores the call, so the hub lets it
 * go as soon as the session's events show the prompt is settled. Both behaviours were tested
 * (docs/PROOF-TEST.md, sections 10 and 12).
 *
 * Only one prompt per session is held: a newer prompt replaces an older one, which stays
 * answerable in the chat.
 */
export class PermissionDesk {
  private readonly held = new Map<string, Held>();

  /**
   * @param hostOf finds which program runs a session, reading its transcript if needed
   */
  constructor(
    private readonly store: SessionStore,
    private readonly settings: SettingsStore,
    private readonly hostOf: (sessionId: string) => Promise<Host>,
    private readonly log: (message: string) => void = () => undefined,
    private readonly maxHoldMs: number = MAX_HOLD_MS,
    private readonly now: () => number = Date.now,
    private readonly callbackHoldMs: number = MAX_CALLBACK_HOLD_MS,
  ) {
    store.on('session', (session) => this.sync(session));
    // Switching answering off lets go of every prompt held from a VS Code or Claude app chat at
    // once: from then on they are answered in the chat. The hub's own chats stay held, since
    // nothing else can answer them, but a phone can no longer answer them (see answer()).
    settings.on('change', (next) => {
      if (next.answerPrompts) return;
      for (const entry of [...this.held.values()]) if (!entry.resolve) this.release(entry.sessionId, entry.requestId);
    });
    store.on('removed', (id) => this.release(id));
  }

  /** Quick check, before anything is awaited: is this a hook call the hub might hold? */
  isCandidate(raw: unknown): boolean {
    if (!this.settings.get().answerPrompts) return false;
    const payload = sanitizeClaudePayload(raw);
    return payload?.hook_event_name === 'PermissionRequest' && Boolean(payload.tool_name) && !NOT_ANSWERABLE_HERE.has(payload.tool_name ?? '');
  }

  /**
   * Keeps the hook call open if the session's host shows its own prompt in parallel.
   * Call it after the event has been applied to the store. Returns true when the call is
   * now held, in which case the caller must not answer it.
   */
  async tryHold(raw: unknown, res: http.ServerResponse): Promise<boolean> {
    const payload = sanitizeClaudePayload(raw);
    const sessionId = payload?.session_id;
    if (!payload || !sessionId) return false;
    const host = await this.hostOf(sessionId);
    if (!canAnswerFromScreen(host) || res.destroyed || res.writableEnded) return false;

    // Only hold the prompt the session is actually showing now.
    const toolName = payload.tool_name ?? '';
    const key = toolKey(toolName, payload.tool_input);
    const kind: HeldKind = toolName === 'AskUserQuestion' ? 'question' : 'permission';
    const session = this.store.get(sessionId);
    if (kind === 'question') {
      const question = session?.question;
      if (!question || question.key !== key || question.answered || !isQuestionInput(payload.tool_input)) return false;
      // While another agent's permission prompt is open, the row shows that prompt, not the
      // question, so a held question could not be answered from a screen. Leave it to the chat.
      if (session?.permission && !session.permission.answeredWith) return false;
    } else {
      const permission = session?.permission;
      if (!permission || permission.key !== key || permission.answeredWith) return false;
    }
    const mayAllow = kind === 'permission' && phoneMayAllow(toolName, payload.tool_input, session?.permission?.summary ?? '', session?.permission?.detail);

    this.release(sessionId);
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => this.release(sessionId, requestId), this.maxHoldMs);
    timer.unref();
    const entry: Held = { kind, requestId, sessionId, res, timer, input: kind === 'question' ? payload.tool_input : undefined, phoneMayAllow: mayAllow };
    this.held.set(sessionId, entry);
    // Claude Code closes the call when the session ends or the hook times out.
    res.on('close', () => {
      if (this.held.get(sessionId) === entry) this.forget(entry);
    });
    this.store.mutate(sessionId, (prev) => {
      if (kind === 'question') return prev?.question ? { ...prev, question: { ...prev.question, requestId } } : undefined;
      return prev?.permission ? { ...prev, permission: { ...prev.permission, requestId, phoneMayAllow: mayAllow } } : undefined;
    });
    return true;
  }

  /**
   * Holds a permission prompt or question of a chat the hub runs itself (src/hub/agents/runner.ts).
   * There is no other place to answer it, so it is held whatever the "answer prompts" setting
   * says, and the hub puts the prompt on the session itself instead of waiting for the hook.
   *
   * @param signal aborted when the agent stops waiting (the user pressed Stop)
   * @returns the user's answer; a deny when the chat ended, the prompt timed out, or the hub stops
   */
  holdCallback(sessionId: string, toolName: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<HeldAnswer> {
    const kind: HeldKind = toolName === 'AskUserQuestion' && isQuestionInput(input) ? 'question' : 'permission';
    if (!this.store.get(sessionId) || signal?.aborted) return Promise.resolve({ behavior: 'deny', message: 'The chat is no longer open in Agent Widget.' });

    return new Promise<HeldAnswer>((resolve) => {
      this.release(sessionId);
      const requestId = crypto.randomUUID();
      const now = this.now();
      const key = toolKey(toolName, input);
      const summary = describePermission(toolName, input);
      const detail = describeDetail(toolName, input);
      const mayAllow = kind === 'permission' && phoneMayAllow(toolName, input, summary, detail);
      const shown: Held['shown'] =
        kind === 'question'
          ? { question: { ...parseQuestion(input, now), requestId } }
          : { permission: { toolName, summary, requestedAt: now, key, requestId, phoneMayAllow: mayAllow, detail } };
      const timer = setTimeout(() => this.release(sessionId, requestId), this.callbackHoldMs);
      timer.unref();
      const entry: Held = { kind, requestId, sessionId, resolve, timer, input, phoneMayAllow: mayAllow, shown };
      this.held.set(sessionId, entry);
      signal?.addEventListener('abort', () => this.release(sessionId, requestId), { once: true });
      try {
        this.show(entry);
      } catch (error) {
        // A prompt that cannot be shown must not stay held with buttons nobody can trust.
        this.log(`could not show a prompt: ${error instanceof Error ? error.message : String(error)}`);
        this.release(sessionId, requestId);
      }
    });
  }

  /**
   * Sends the user's Allow or Deny back to Claude Code.
   * @param from 'remote' for an answer from a phone, which may only allow what phoneMayAllow permits
   * @returns 'ok'; 'gone' when the prompt was already answered, replaced or closed; or 'refused'
   *   when a phone tried to allow something it may not, in which case the prompt stays held
   */
  answer(sessionId: string, requestId: string, decision: PromptDecision, from: 'local' | 'remote' = 'local'): 'ok' | 'gone' | 'refused' {
    const current = this.held.get(sessionId);
    if (from === 'remote' && current?.kind === 'permission' && current.requestId === requestId) {
      // With answering switched off, a phone answers nothing, the hub's own chats included.
      if (!this.settings.get().answerPrompts) return 'refused';
      if (decision === 'allow' && !current.phoneMayAllow) return 'refused';
    }
    const entry = this.take(sessionId, requestId, 'permission');
    if (!entry) return 'gone';
    this.reply(entry, decision === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: 'The user denied this in Agent Widget.' });
    this.log(`answered a permission prompt from ${from === 'remote' ? 'a phone' : 'a screen'}: ${decision}`);

    this.store.mutate(sessionId, (prev) => {
      if (!prev?.permission || prev.permission.requestId !== requestId) return undefined;
      const next: AgentSession = structuredClone(prev);
      next.permission = { ...next.permission!, requestId: undefined, answeredWith: decision };
      return this.moveOn(next);
    });
    return 'ok';
  }

  /**
   * Sends the user's answers to a held question back to Claude Code.
   * @param replies one per question, in order (see `buildAnswers`)
   * @returns 'ok'; 'gone' when the question was already answered, replaced or closed; or
   *   'invalid' when the replies do not fit the question, in which case it stays held
   */
  answerQuestion(sessionId: string, requestId: string, replies: unknown, from: 'local' | 'remote' = 'local'): 'ok' | 'gone' | 'invalid' | 'refused' {
    const current = this.held.get(sessionId);
    if (!current || current.kind !== 'question' || current.requestId !== requestId || !isOpen(current)) return 'gone';
    if (from === 'remote' && !this.settings.get().answerPrompts) return 'refused';
    const answers = buildAnswers(current.input, replies);
    if (!answers) return 'invalid';

    const entry = this.take(sessionId, requestId, 'question')!;
    const updatedInput = { ...(entry.input as Record<string, unknown>), answers };
    this.reply(entry, { behavior: 'allow', updatedInput });
    // The answers themselves are not logged: they can contain anything the user typed.
    this.log(`answered a question from a screen (${Object.keys(answers).length} answer${Object.keys(answers).length === 1 ? '' : 's'})`);

    this.store.mutate(sessionId, (prev) => {
      if (!prev?.question || prev.question.requestId !== requestId) return undefined;
      const next: AgentSession = structuredClone(prev);
      next.question = { ...next.question!, requestId: undefined, answered: true };
      return this.moveOn(next);
    });
    return 'ok';
  }

  /** True while a prompt or question of this session is held. */
  holds(sessionId: string): boolean {
    return this.held.has(sessionId);
  }

  /** Number of prompts currently held. */
  size(): number {
    return this.held.size;
  }

  /** Lets go of every held prompt. Called when the hub shuts down. */
  dispose(): void {
    for (const sessionId of [...this.held.keys()]) this.release(sessionId);
  }

  /** Removes and returns the held entry if it is still open and matches. */
  private take(sessionId: string, requestId: string, kind: HeldKind): Held | undefined {
    const entry = this.held.get(sessionId);
    if (!entry || entry.kind !== kind || entry.requestId !== requestId || !isOpen(entry)) return undefined;
    this.held.delete(sessionId);
    clearTimeout(entry.timer);
    return entry;
  }

  /** Answers the held hook call, or the hub's own chat, with a decision. */
  private reply(entry: Held, decision: { behavior: 'allow'; updatedInput?: Record<string, unknown> } | { behavior: 'deny'; message: string }): void {
    if (entry.resolve) {
      entry.resolve(decision.behavior === 'allow' ? { behavior: 'allow', updatedInput: decision.updatedInput ?? (entry.input as Record<string, unknown>) } : decision);
      return;
    }
    if (!entry.res) return;
    const body = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } });
    entry.res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    entry.res.end(body);
  }

  /**
   * Puts a held prompt of the hub's own chat on its session, so screens show it with buttons.
   * A prompt or question without a request id on the same session (a subagent's prompt reported
   * by its hook, which the runner will hold next) is taken off, so it cannot hide this one.
   */
  private show(entry: Held): void {
    this.store.mutate(entry.sessionId, (prev) => {
      if (!prev || prev.status === 'ended') return undefined;
      const next: AgentSession = structuredClone(prev);
      if (next.permission && !next.permission.requestId) next.permission = undefined;
      if (next.question && !next.question.requestId) next.question = undefined;
      if (entry.shown?.question) next.question = structuredClone(entry.shown.question);
      if (entry.shown?.permission) next.permission = structuredClone(entry.shown.permission);
      next.dismissed = false;
      next.unread = false;
      return this.moveOn(next);
    });
  }

  /**
   * The agent continues after an answer from a screen, unless it is still waiting on
   * something else, such as a question asked while a subagent's prompt was answered.
   */
  private moveOn(next: AgentSession): AgentSession {
    settle(next, this.now());
    next.activity = deriveActivity(next);
    next.updatedAt = this.now();
    return next;
  }

  /**
   * Releases the held prompt once the session no longer shows it. A prompt of the hub's own
   * chat is shown again instead, because a hook event about the same request can replace it
   * on the session, and nothing else can answer it; it is let go only when the chat ends.
   */
  private sync(session: AgentSession): void {
    const entry = this.held.get(session.id);
    if (!entry) return;
    const shown = entry.kind === 'question' ? session.question?.requestId : session.permission?.requestId;
    // A held question is only visible while no other prompt sits above it.
    const hidden = entry.resolve !== undefined && entry.kind === 'question' && session.permission !== undefined && !session.permission.requestId;
    if (shown === entry.requestId && !hidden) return;
    if (entry.resolve && session.status !== 'ended') this.show(entry);
    else this.release(session.id, entry.requestId);
  }

  /**
   * Answers a held hook call with "no opinion", which leaves the decision to the chat. A
   * prompt of the hub's own chat has no chat to fall back on, so it is denied.
   */
  private release(sessionId: string, onlyRequestId?: string): void {
    const entry = this.held.get(sessionId);
    if (!entry || (onlyRequestId && entry.requestId !== onlyRequestId)) return;
    if (entry.resolve) {
      entry.resolve({ behavior: 'deny', message: 'Nobody answered this in Agent Widget.' });
    } else if (entry.res && !entry.res.destroyed && !entry.res.writableEnded) {
      entry.res.writeHead(200, { 'content-length': '0' });
      entry.res.end();
    }
    this.forget(entry);
  }

  private forget(entry: Held): void {
    clearTimeout(entry.timer);
    if (this.held.get(entry.sessionId) === entry) this.held.delete(entry.sessionId);
    if (entry.resolve) {
      // The hub's own chat: nothing else can answer it, so the prompt goes away entirely and
      // the agent carries on (it was told "no").
      this.store.mutate(entry.sessionId, (prev) => {
        if (!prev) return undefined;
        const mine = entry.kind === 'question' ? prev.question?.requestId === entry.requestId : prev.permission?.requestId === entry.requestId;
        if (!mine) return undefined;
        const next: AgentSession = structuredClone(prev);
        if (entry.kind === 'question') next.question = undefined;
        else next.permission = undefined;
        return next.status === 'needs_permission' || next.status === 'asking' ? this.moveOn(next) : next;
      });
      return;
    }
    // The buttons disappear from the screens: the prompt can only be answered in the chat now.
    this.store.mutate(entry.sessionId, (prev) => {
      if (entry.kind === 'question') {
        return prev?.question?.requestId === entry.requestId ? { ...prev, question: { ...prev.question, requestId: undefined } } : undefined;
      }
      return prev?.permission?.requestId === entry.requestId ? { ...prev, permission: { ...prev.permission, requestId: undefined } } : undefined;
    });
  }

}
