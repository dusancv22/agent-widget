import crypto from 'node:crypto';
import type http from 'node:http';
import { type AgentSession, type Host, type PromptDecision, canAnswerFromScreen } from '../../shared/types';
import { deriveActivity, setStatus } from '../session';
import type { SettingsStore } from '../settings';
import type { SessionStore } from '../store';
import { sanitizeClaudePayload, toolKey } from './reducer';

/**
 * Longest time the hub keeps a prompt open. It must stay below the `timeout` of the
 * PermissionRequest hook (see hooks-installer.ts), so the hub always lets go first.
 */
export const MAX_HOLD_MS = 25 * 60 * 1000;

/**
 * Tools whose prompt needs more than allow or deny: a question needs the chosen answers, and
 * a plan approval needs the plan. They are answered in the chat for now.
 */
const NOT_ANSWERABLE_HERE = new Set(['AskUserQuestion', 'ExitPlanMode']);

interface Held {
  requestId: string;
  sessionId: string;
  res: http.ServerResponse;
  timer: NodeJS.Timeout;
}

/**
 * Keeps permission prompts open so they can be answered from a screen.
 *
 * How it works: Claude Code sends a `PermissionRequest` hook call and, at the same moment,
 * shows its own prompt in the chat. Instead of answering the call straight away, the hub
 * keeps it open. If the user clicks Allow or Deny in the widget, the answer goes back on that
 * call. If the user answers in the chat instead, Claude Code goes ahead and ignores the call,
 * so the hub lets it go as soon as the session's events show the prompt is settled.
 * Both behaviours were tested (docs/PROOF-TEST.md, section 10).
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
    const pending = this.store.get(sessionId)?.permission;
    if (!pending || pending.key !== toolKey(payload.tool_name ?? '', payload.tool_input) || pending.answeredWith) return false;

    this.release(sessionId);
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => this.release(sessionId, requestId), this.maxHoldMs);
    timer.unref();
    const entry: Held = { requestId, sessionId, res, timer };
    this.held.set(sessionId, entry);
    // Claude Code closes the call when the session ends or the hook times out.
    res.on('close', () => {
      if (this.held.get(sessionId) === entry) this.forget(entry);
    });
    this.store.mutate(sessionId, (prev) => (prev?.permission ? { ...prev, permission: { ...prev.permission, requestId } } : undefined));
    return true;
  }

  /**
   * Sends the user's answer back to Claude Code.
   * @returns 'ok', or 'gone' when the prompt was already answered, replaced or closed
   */
  answer(sessionId: string, requestId: string, decision: PromptDecision): 'ok' | 'gone' {
    const entry = this.held.get(sessionId);
    if (!entry || entry.requestId !== requestId || entry.res.destroyed || entry.res.writableEnded) return 'gone';
    this.held.delete(sessionId);
    clearTimeout(entry.timer);

    const body = JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: decision === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: 'The user denied this in Agent Widget.' },
      },
    });
    entry.res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    entry.res.end(body);
    this.log(`answered a permission prompt from a screen: ${decision}`);

    this.store.mutate(sessionId, (prev) => {
      if (!prev?.permission || prev.permission.requestId !== requestId) return undefined;
      const next: AgentSession = structuredClone(prev);
      next.permission = { ...next.permission!, requestId: undefined, answeredWith: decision };
      setStatus(next, 'working', this.now());
      next.activity = deriveActivity(next);
      next.updatedAt = this.now();
      return next;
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

  /** Releases the held prompt once the session no longer shows it. */
  private sync(session: AgentSession): void {
    const entry = this.held.get(session.id);
    if (entry && session.permission?.requestId !== entry.requestId) this.release(session.id, entry.requestId);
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
    this.store.mutate(entry.sessionId, (prev) =>
      prev?.permission?.requestId === entry.requestId ? { ...prev, permission: { ...prev.permission, requestId: undefined } } : undefined,
    );
  }
}
