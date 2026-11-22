import crypto from 'node:crypto';
import type http from 'node:http';
import { type AgentSession, type Host, type PromptDecision, canAnswerFromScreen } from '../../shared/types';
import { deriveActivity } from '../session';
import type { SettingsStore } from '../settings';
import type { SessionStore } from '../store';
import { str } from '../text';
import { sanitizeClaudePayload, settle, toolKey } from './reducer';

/**
 * Longest time the hub keeps a prompt open. It must stay below the `timeout` of the
 * PermissionRequest hook (see hooks-installer.ts), so the hub always lets go first.
 */
export const MAX_HOLD_MS = 25 * 60 * 1000;

/** A plan approval needs the plan shown and has mode choices. It is answered in the chat for now. */
const NOT_ANSWERABLE_HERE = new Set(['ExitPlanMode']);

/**
 * Tools a phone may allow, when their whole input fits in the summary it was shown. Anything
 * else (file edits, MCP calls, starting agents, …) is decided at the computer, where the chat
 * shows the full request. A phone can always deny.
 */
const PHONE_MAY_ALLOW = new Set(['Bash', 'PowerShell', 'Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch']);
/** Requests that touch Claude Code's own settings or permissions are never allowed from a phone. */
const NEVER_FROM_PHONE = /(\.claude[\\/]+settings|bypassPermissions|dangerously-skip-permissions|defaultMode)/i;

/**
 * Whether a phone may allow this prompt: an allowed tool, a summary that shows the whole request
 * (not cut short with "…"), and nothing about Claude Code's settings. Pure.
 */
export function phoneMayAllow(toolName: string, input: unknown, summary: string): boolean {
  if (!PHONE_MAY_ALLOW.has(toolName) || summary.endsWith('…')) return false;
  let text: string;
  try {
    text = JSON.stringify(input ?? null);
  } catch {
    return false;
  }
  return !NEVER_FROM_PHONE.test(text);
}

/** Limits on an answer from a screen. */
const MAX_CHOICES = 16;
const MAX_TYPED_CHARS = 2000;

type HeldKind = 'permission' | 'question';

interface Held {
  kind: HeldKind;
  requestId: string;
  sessionId: string;
  res: http.ServerResponse;
  timer: NodeJS.Timeout;
  /** For a question: the tool input exactly as Claude Code sent it, echoed back with the answers. */
  input?: unknown;
  /** For a permission prompt: whether a phone may allow it (see phoneMayAllow). */
  phoneMayAllow: boolean;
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
  ) {
    store.on('session', (session) => this.sync(session));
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
    const mayAllow = kind === 'permission' && phoneMayAllow(toolName, payload.tool_input, session?.permission?.summary ?? '');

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
   * Sends the user's Allow or Deny back to Claude Code.
   * @param from 'remote' for an answer from a phone, which may only allow what phoneMayAllow permits
   * @returns 'ok'; 'gone' when the prompt was already answered, replaced or closed; or 'refused'
   *   when a phone tried to allow something it may not, in which case the prompt stays held
   */
  answer(sessionId: string, requestId: string, decision: PromptDecision, from: 'local' | 'remote' = 'local'): 'ok' | 'gone' | 'refused' {
    const current = this.held.get(sessionId);
    if (from === 'remote' && decision === 'allow' && current?.kind === 'permission' && current.requestId === requestId && !current.phoneMayAllow) return 'refused';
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
  answerQuestion(sessionId: string, requestId: string, replies: unknown): 'ok' | 'gone' | 'invalid' {
    const current = this.held.get(sessionId);
    if (!current || current.kind !== 'question' || current.requestId !== requestId || current.res.destroyed || current.res.writableEnded) return 'gone';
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
    if (!entry || entry.kind !== kind || entry.requestId !== requestId || entry.res.destroyed || entry.res.writableEnded) return undefined;
    this.held.delete(sessionId);
    clearTimeout(entry.timer);
    return entry;
  }

  /** Answers the held hook call with a decision. */
  private reply(entry: Held, decision: Record<string, unknown>): void {
    const body = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } });
    entry.res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    entry.res.end(body);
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

  /** Releases the held prompt once the session no longer shows it. */
  private sync(session: AgentSession): void {
    const entry = this.held.get(session.id);
    if (!entry) return;
    const shown = entry.kind === 'question' ? session.question?.requestId : session.permission?.requestId;
    if (shown !== entry.requestId) this.release(session.id, entry.requestId);
  }

  /** Answers a held call with "no opinion", which leaves the decision to the chat. */
  private release(sessionId: string, onlyRequestId?: string): void {
    const entry = this.held.get(sessionId);
    if (!entry || (onlyRequestId && entry.requestId !== onlyRequestId)) return;
    if (!entry.res.destroyed && !entry.res.writableEnded) {
      entry.res.writeHead(200, { 'content-length': '0' });
      entry.res.end();
    }
    this.forget(entry);
  }

  private forget(entry: Held): void {
    clearTimeout(entry.timer);
    if (this.held.get(entry.sessionId) === entry) this.held.delete(entry.sessionId);
    // The buttons disappear from the screens: the prompt can only be answered in the chat now.
    this.store.mutate(entry.sessionId, (prev) => {
      if (entry.kind === 'question') {
        return prev?.question?.requestId === entry.requestId ? { ...prev, question: { ...prev.question, requestId: undefined } } : undefined;
      }
      return prev?.permission?.requestId === entry.requestId ? { ...prev, permission: { ...prev.permission, requestId: undefined } } : undefined;
    });
  }
}
