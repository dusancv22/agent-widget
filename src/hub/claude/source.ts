import fs from 'node:fs';
import path from 'node:path';
import type { AgentSession, Conversation, Host } from '../../shared/types';
import { readConversation } from './conversation';
import type { SessionStore } from '../store';
import { finishRunningSteps, newSession, setStatus } from '../session';
import { reduceClaudeHook, sanitizeClaudePayload } from './reducer';
import { type TranscriptMeta, claudeProjectsDir, findRecentTranscripts, hostFromEntrypoint, readTranscriptMeta } from './transcript';

/** Minimum time between two reads of the same transcript. */
const META_REFRESH_MS = 4000;
/** At start-up, sessions whose transcript changed within this window are shown straight away. */
export const DISCOVERY_WINDOW_MS = 20 * 60 * 1000;
/** The wider window used the first time, when there is no saved list to restore yet. */
export const FIRST_RUN_DISCOVERY_WINDOW_MS = 12 * 60 * 60 * 1000;
/** A transcript that stops mid-turn only counts as "working" if it changed this recently. */
const DISCOVERY_WORKING_MS = 5 * 60 * 1000;

/**
 * Claude Code adapter. Covers every host that runs Claude Code on this machine: the VS Code
 * extension, the Claude desktop app's Code tab, the terminal CLI and the Agent SDK. They all
 * read the same user settings, so they all fire the same hooks.
 *
 * Hook events give the live status. The transcript file gives what hooks do not carry: the
 * session title and which host is running it.
 */
export class ClaudeSource {
  private readonly lastMetaRead = new Map<string, number>();
  private readonly metaTimers = new Map<string, NodeJS.Timeout>();

  /**
   * @param transcriptRoot only transcripts inside this folder are ever opened. Hook payloads
   *   name a transcript path, and that path comes from outside the hub.
   */
  constructor(
    private readonly store: SessionStore,
    private readonly now: () => number = Date.now,
    private readonly transcriptRoot: string = claudeProjectsDir(),
  ) {}

  /** Applies one raw hook body. Returns false when it could not be used. */
  handleHook(raw: unknown): boolean {
    const payload = sanitizeClaudePayload(raw);
    if (!payload?.session_id) return false;
    if (payload.transcript_path && !this.isTrustedTranscript(payload.transcript_path)) {
      payload.transcript_path = undefined;
    }
    const id = payload.session_id;
    const session = this.store.mutate(id, (prev) => reduceClaudeHook(prev, payload, this.now()));
    if (!session) return false;
    if (session.transcriptPath) this.scheduleMetaRefresh(id, session.transcriptPath);
    return true;
  }

  /**
   * Finds sessions that were already running before the hub started, so the widget is not
   * empty until their next event. Whether each one is mid-turn or finished is read from the
   * end of its transcript. The next hook event replaces that guess with the real status.
   */
  async discover(windowMs: number = DISCOVERY_WINDOW_MS): Promise<number> {
    const now = this.now();
    const recent = await findRecentTranscripts(this.transcriptRoot, windowMs, now);
    let added = 0;
    for (const transcript of recent) {
      if (this.store.get(transcript.sessionId)) continue;
      const meta = await readTranscriptMeta(transcript.file);
      // Sessions started by scripts (Agent SDK, `claude -p`) come and go: only show them live.
      if (hostFromEntrypoint(meta.entrypoint) === 'sdk') continue;
      // A session whose folder is gone is not one the user still has open.
      if (meta.cwd && !(await isDirectory(meta.cwd))) continue;

      const midTurn = meta.lastTurn === 'working' && now - transcript.mtimeMs < DISCOVERY_WORKING_MS;
      this.store.mutate(transcript.sessionId, (prev) => {
        if (prev) return undefined;
        const session = newSession(transcript.sessionId, 'claude-code', meta.cwd ?? '', transcript.mtimeMs);
        session.transcriptPath = transcript.file;
        session.host = hostFromEntrypoint(meta.entrypoint);
        session.model = meta.model;
        session.effort = meta.effort;
        if (meta.title) {
          session.title = meta.title;
          session.titleSource = 'ai';
        }
        if (midTurn) {
          session.status = 'working';
          session.activity = 'Working';
        } else if (meta.lastTurn === 'finished') {
          session.activity = 'Finished, waiting for you';
        } else {
          session.activity = 'Open, no activity seen yet';
        }
        return session;
      });
      added += 1;
    }
    return added;
  }

  /**
   * Puts back sessions saved before a restart. A session that was busy when it was saved may
   * have finished while the hub was not running, so each one is checked against the end of
   * its transcript first.
   */
  async restore(saved: AgentSession[]): Promise<number> {
    let restored = 0;
    for (const session of saved) {
      if (session.provider !== 'claude-code') continue;
      const file = session.transcriptPath && this.isTrustedTranscript(session.transcriptPath) ? session.transcriptPath : undefined;
      let meta: TranscriptMeta = {};
      let quietForMs: number | undefined;
      if (file) {
        meta = await readTranscriptMeta(file);
        try {
          quietForMs = this.now() - (await fs.promises.stat(file)).mtimeMs;
        } catch {
          quietForMs = undefined;
        }
      }
      const checked = reconcileRestored({ ...session, transcriptPath: file }, meta.lastTurn, quietForMs, this.now());
      // The model may have been switched while the hub was away.
      if (meta.model) {
        checked.model = meta.model;
        checked.effort = meta.effort;
      }
      if (this.store.restore(checked)) restored += 1;
    }
    return restored;
  }

  /**
   * Which program runs a session. Normally known from the transcript already. If it is not,
   * the transcript is read now, because deciding whether to hold a prompt depends on it.
   */
  async hostOf(sessionId: string): Promise<Host> {
    const session = this.store.get(sessionId);
    if (!session) return 'unknown';
    if (session.host !== 'unknown' || !session.transcriptPath) return session.host;
    const host = hostFromEntrypoint((await readTranscriptMeta(session.transcriptPath)).entrypoint);
    if (host !== 'unknown') this.store.mutate(sessionId, (prev) => (prev && prev.host === 'unknown' ? { ...prev, host } : undefined));
    return host;
  }

  /**
   * The latest messages of a Claude Code chat, read from its transcript. Undefined for chats
   * of other providers, or without a transcript inside Claude Code's transcript folder.
   */
  async conversation(sessionId: string): Promise<Conversation | undefined> {
    const session = this.store.get(sessionId);
    if (!session || session.provider !== 'claude-code' || !session.transcriptPath || !this.isTrustedTranscript(session.transcriptPath)) return undefined;
    return readConversation(session.transcriptPath);
  }

  /** Forgets bookkeeping for sessions the store no longer holds. Called on the hub's sweep timer. */
  prune(): void {
    for (const id of this.lastMetaRead.keys()) {
      if (!this.store.has(id)) this.lastMetaRead.delete(id);
    }
  }

  /** Stops pending timers. Called when the hub shuts down. */
  dispose(): void {
    for (const timer of this.metaTimers.values()) clearTimeout(timer);
    this.metaTimers.clear();
  }

  /** True for a `.jsonl` file inside the transcript folder, after resolving `..` segments. */
  private isTrustedTranscript(file: string): boolean {
    if (!file.toLowerCase().endsWith('.jsonl')) return false;
    const root = path.resolve(this.transcriptRoot).toLowerCase();
    return path.resolve(file).toLowerCase().startsWith(root + path.sep);
  }

  private scheduleMetaRefresh(id: string, transcriptPath: string): void {
    if (this.metaTimers.has(id)) return;
    const last = this.lastMetaRead.get(id) ?? 0;
    const wait = Math.max(250, META_REFRESH_MS - (this.now() - last));
    const timer = setTimeout(() => {
      this.metaTimers.delete(id);
      this.lastMetaRead.set(id, this.now());
      void this.refreshMeta(id, transcriptPath).catch(() => undefined);
    }, wait);
    timer.unref();
    this.metaTimers.set(id, timer);
  }

  private async refreshMeta(id: string, transcriptPath: string): Promise<void> {
    const meta = await readTranscriptMeta(transcriptPath);
    this.store.mutate(id, (prev) => {
      if (!prev) return undefined;
      const host = prev.host === 'unknown' ? hostFromEntrypoint(meta.entrypoint) : prev.host;
      const title = meta.title ?? prev.title;
      const cwd = prev.cwd || meta.cwd || '';
      // A transcript with no reply yet (a new chat) keeps whatever model was known before.
      const model = meta.model ?? prev.model;
      const effort = meta.model ? meta.effort : prev.effort;
      if (host === prev.host && title === prev.title && cwd === prev.cwd && model === prev.model && effort === prev.effort) return undefined;
      const next = structuredClone(prev);
      next.host = host;
      next.model = model;
      next.effort = effort;
      if (meta.title) {
        next.title = meta.title;
        next.titleSource = 'ai';
      }
      if (!prev.cwd && cwd) {
        const labelled = newSession(id, 'claude-code', cwd, prev.startedAt);
        next.cwd = cwd;
        next.project = labelled.project;
      }
      return next;
    });
  }
}

/**
 * Brings a saved session up to date with what its transcript says now. Pure.
 *
 * - A session that was not busy is returned as it was.
 * - A session that was busy and whose transcript still ends in the middle of a turn stays
 *   as it was: a blocked one keeps waiting, a working one stays working if the transcript
 *   changed recently.
 * - Otherwise its turn ended while the hub was away. If it ended with a finished reply,
 *   the session is flagged as "finished, your turn", because the widget never showed it.
 *
 * @param lastTurn what the end of the transcript says, or undefined when unknown
 * @param quietForMs time since the transcript last changed, or undefined when unknown
 */
export function reconcileRestored(saved: AgentSession, lastTurn: TranscriptMeta['lastTurn'], quietForMs: number | undefined, now: number): AgentSession {
  const session = structuredClone(saved);
  const wasBusy = saved.status === 'working' || saved.status === 'needs_permission' || saved.status === 'asking';
  if (!wasBusy) return session;

  // A chat the hub ran itself stopped with the hub: its Claude Code process was the hub's child.
  // The next message resumes it.
  if (saved.host === 'widget') {
    finishRunningSteps(session, now);
    if (session.terminal) session.terminal.running = false;
    session.permission = undefined;
    session.question = undefined;
    session.unread = true;
    session.lastMessage = 'Stopped when the hub restarted. Send a message to carry on.';
    setStatus(session, 'idle', now);
    session.activity = 'Finished, waiting for you';
    return session;
  }

  const recentlyActive = quietForMs !== undefined && quietForMs < DISCOVERY_WORKING_MS;
  if (lastTurn === 'working' && (saved.status !== 'working' || recentlyActive)) return session;

  finishRunningSteps(session, now);
  if (session.terminal) session.terminal.running = false;
  session.permission = undefined;
  session.question = undefined;
  session.unread = lastTurn === 'finished';
  // Date the change to when the transcript went quiet, so "finished 40 min ago" is right.
  setStatus(session, 'idle', quietForMs !== undefined ? now - quietForMs : now);
  session.activity = lastTurn === 'finished' ? 'Finished, waiting for you' : 'Open, no activity seen yet';
  return session;
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(target)).isDirectory();
  } catch {
    return false;
  }
}
