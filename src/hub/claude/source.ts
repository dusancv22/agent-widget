import fs from 'node:fs';
import path from 'node:path';
import type { SessionStore } from '../store';
import { newSession } from '../session';
import { reduceClaudeHook, sanitizeClaudePayload } from './reducer';
import { claudeProjectsDir, findRecentTranscripts, hostFromEntrypoint, readTranscriptMeta } from './transcript';

/** Minimum time between two reads of the same transcript. */
const META_REFRESH_MS = 4000;
/** At start-up, sessions whose transcript changed within this window are shown straight away. */
const DISCOVERY_WINDOW_MS = 20 * 60 * 1000;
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
  async discover(): Promise<number> {
    const now = this.now();
    const recent = await findRecentTranscripts(this.transcriptRoot, DISCOVERY_WINDOW_MS, now);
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
      if (host === prev.host && title === prev.title && cwd === prev.cwd) return undefined;
      const next = structuredClone(prev);
      next.host = host;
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

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(target)).isDirectory();
  } catch {
    return false;
  }
}
