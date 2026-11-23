import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SessionStore } from '../store';
import { clip } from '../text';
import { type CodexLine, newCodexSession, parseCodexMeta, reduceCodexLine } from './reducer';

/** How often tracked files and the newest folders are checked. */
const POLL_MS = 2000;
/** Every this many polls, all session folders are scanned for threads resumed in an old file. */
const FULL_SCAN_EVERY = 30;
/** Files older than this at first sight are history, not a live session. */
const LIVE_WINDOW_MS = 20 * 60 * 1000;
/** The first line of a session file holds the metadata. It can be large, so read generously. */
const HEAD_BYTES = 512 * 1024;
/** On first sight only the end of the file is replayed, enough to learn the current status. */
const TAIL_BYTES = 256 * 1024;
/** A tracked file untouched for this long is forgotten, so the list does not grow for ever. */
const FORGET_AFTER_MS = 24 * 60 * 60 * 1000;
const NEWLINE = 0x0a;

interface TrackedFile {
  /** Bytes already processed. */
  offset: number;
  /** Bytes after the last newline, kept until the rest of the line arrives. */
  remainder: Buffer;
  /** Session id, or undefined when the file is ignored (a thread Codex runs for itself). */
  sessionId?: string;
  lastChange: number;
}

/** Root folder of Codex's local data. */
export function codexHome(): string {
  return process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
}

/**
 * Codex adapter. Codex (CLI, desktop app and IDE extension) appends every event of a
 * conversation to a session file, so the widget follows those files. This is read-only:
 * nothing in Codex's configuration is changed.
 *
 * Limits: Codex writes an item only when it has finished, and approval prompts are not
 * written at all, so the widget cannot show "needs permission" for Codex.
 */
export class CodexWatcher {
  private readonly files = new Map<string, TrackedFile>();
  private timer?: NodeJS.Timeout;
  private titles = new Map<string, string>();
  private titlesMtime = 0;
  private busy = false;
  private polls = 0;

  constructor(
    private readonly store: SessionStore,
    private readonly home: string = codexHome(),
    private readonly now: () => number = Date.now,
    private readonly log: (message: string) => void = () => undefined,
  ) {}

  /**
   * Resolves once the first pass after `start` is done: each file's recent lines have been read
   * again by then, which sets their sessions' times to now. Resolved at once without Codex.
   */
  firstPass: Promise<void> = Promise.resolve();

  /** Starts polling. Does nothing when Codex is not installed. */
  start(): boolean {
    if (!fs.existsSync(path.join(this.home, 'sessions'))) return false;
    const tick = (): Promise<void> => this.poll().catch((error: unknown) => this.log(`codex poll failed: ${describeError(error)}`));
    this.firstPass = tick();
    this.timer = setInterval(() => void tick(), POLL_MS);
    this.timer.unref();
    return true;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * One pass: every file already being followed, plus new files. Codex keeps appending to a
   * thread's file in the folder of the day it was created, so a thread resumed days later
   * is only found by the slower scan of all folders. Public so tests can drive it.
   */
  async poll(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.loadTitles();
      const fullScan = this.polls % FULL_SCAN_EVERY === 0;
      this.polls += 1;
      const candidates = new Set<string>(this.files.keys());
      for (const dir of fullScan ? await this.allDayFolders() : this.recentDayFolders()) {
        for (const name of await readdirSafe(dir)) {
          if (name.startsWith('rollout-') && name.endsWith('.jsonl')) candidates.add(path.join(dir, name));
        }
      }
      for (const file of candidates) {
        try {
          await this.readFile(file);
        } catch (error) {
          // A file can be moved, archived or locked between two calls. Try again next time.
          this.log(`codex file skipped (${path.basename(file)}): ${describeError(error)}`);
        }
      }
      if (fullScan) this.forgetOldFiles();
    } finally {
      this.busy = false;
    }
  }

  private recentDayFolders(): string[] {
    const folders: string[] = [];
    for (const daysAgo of [0, 1]) {
      const d = new Date(this.now() - daysAgo * 24 * 60 * 60 * 1000);
      const parts = [String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')];
      folders.push(path.join(this.home, 'sessions', ...parts));
    }
    return folders;
  }

  /** Every `sessions/YYYY/MM/DD` folder that exists. */
  private async allDayFolders(): Promise<string[]> {
    const root = path.join(this.home, 'sessions');
    const folders: string[] = [];
    for (const year of await readdirSafe(root)) {
      for (const month of await readdirSafe(path.join(root, year))) {
        for (const day of await readdirSafe(path.join(root, year, month))) {
          folders.push(path.join(root, year, month, day));
        }
      }
    }
    return folders;
  }

  private forgetOldFiles(): void {
    for (const [file, tracked] of this.files) {
      if (this.now() - tracked.lastChange > FORGET_AFTER_MS) this.files.delete(file);
    }
  }

  private async readFile(file: string): Promise<void> {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(file);
    } catch {
      this.files.delete(file);
      return;
    }

    let tracked = this.files.get(file);
    if (tracked && stat.size < tracked.offset) {
      // The file was replaced by a shorter one: start over with it.
      this.files.delete(file);
      tracked = undefined;
    }
    if (!tracked) {
      if (this.now() - stat.mtimeMs > LIVE_WINDOW_MS) return;
      tracked = await this.startTracking(file, stat.size);
      // Undefined means the first line is not complete yet: look again on the next poll.
      if (!tracked) return;
      this.files.set(file, tracked);
    }
    if (!tracked.sessionId || stat.size <= tracked.offset) return;

    const chunk = await readRange(file, tracked.offset, stat.size - tracked.offset);
    tracked.offset += chunk.length;
    tracked.lastChange = this.now();
    const { lines, remainder } = splitLines(Buffer.concat([tracked.remainder, chunk]));
    tracked.remainder = remainder;
    this.applyLines(tracked.sessionId, lines);
  }

  /**
   * Reads the metadata line, registers the session and replays the end of the file.
   * Returns undefined when the metadata line has not been fully written yet.
   */
  private async startTracking(file: string, size: number): Promise<TrackedFile | undefined> {
    const head = await readRange(file, 0, Math.min(size, HEAD_BYTES));
    const lineEnd = head.indexOf(NEWLINE);
    if (lineEnd < 0) return undefined;

    let meta;
    try {
      const parsed = JSON.parse(head.subarray(0, lineEnd).toString('utf8')) as CodexLine;
      meta = parsed.type === 'session_meta' ? parseCodexMeta(parsed.payload) : undefined;
    } catch {
      meta = undefined;
    }
    const ignored: TrackedFile = { offset: size, remainder: Buffer.alloc(0), lastChange: this.now() };
    if (!meta || !meta.userThread) return ignored;

    const sessionId = meta.id;
    const created = newCodexSession(meta, this.now());
    this.store.mutate(sessionId, (prev) => prev ?? created);

    const afterMeta = lineEnd + 1;
    const tailStart = Math.max(afterMeta, size - TAIL_BYTES);
    const chunk = await readRange(file, tailStart, size - tailStart);
    const { lines, remainder } = splitLines(chunk);
    // When the tail starts mid-file its first line is cut in half: drop it.
    if (tailStart > afterMeta) lines.shift();
    this.applyLines(sessionId, lines);
    return { offset: tailStart + chunk.length, remainder, sessionId, lastChange: this.now() };
  }

  private applyLines(sessionId: string, lines: string[]): void {
    for (const raw of lines) {
      if (!raw.includes('"event_msg"') && !raw.includes('"turn_context"')) continue;
      let line: CodexLine;
      try {
        line = JSON.parse(raw) as CodexLine;
      } catch {
        continue;
      }
      this.store.mutate(sessionId, (prev) => {
        if (!prev) return undefined;
        const next = reduceCodexLine(prev, line, this.now());
        return next === prev ? undefined : next;
      });
    }
    this.applyTitle(sessionId);
  }

  private applyTitle(sessionId: string): void {
    const title = this.titles.get(sessionId);
    if (!title) return;
    this.store.mutate(sessionId, (prev) =>
      prev && prev.title !== title ? { ...prev, title, titleSource: 'ai' } : undefined,
    );
  }

  /** Reloads the thread-name index when Codex has rewritten it. */
  private loadTitles(): void {
    const file = path.join(this.home, 'session_index.jsonl');
    try {
      const mtime = fs.statSync(file).mtimeMs;
      if (mtime === this.titlesMtime) return;
      this.titlesMtime = mtime;
      const titles = new Map<string, string>();
      for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!raw) continue;
        try {
          const entry = JSON.parse(raw) as { id?: unknown; thread_name?: unknown };
          if (typeof entry.id === 'string' && typeof entry.thread_name === 'string') {
            titles.set(entry.id, clip(entry.thread_name, 80));
          }
        } catch {
          // Skip a line that is being written while we read.
        }
      }
      this.titles = titles;
      for (const tracked of this.files.values()) if (tracked.sessionId) this.applyTitle(tracked.sessionId);
    } catch {
      // No index file: sessions keep the title taken from the first prompt.
    }
  }
}

/**
 * Splits a buffer into complete lines and the unfinished rest. Splitting happens on bytes,
 * so a character that arrives in two reads is never decoded in halves.
 */
function splitLines(buffer: Buffer): { lines: string[]; remainder: Buffer } {
  const lines: string[] = [];
  let start = 0;
  for (let end = buffer.indexOf(NEWLINE, start); end >= 0; end = buffer.indexOf(NEWLINE, start)) {
    lines.push(buffer.subarray(start, end).toString('utf8'));
    start = end + 1;
  }
  return { lines, remainder: Buffer.from(buffer.subarray(start)) };
}

async function readRange(file: string, position: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const handle = await fs.promises.open(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function readdirSafe(dir: string): Promise<string[]> {
  try {
    return await fs.promises.readdir(dir);
  } catch {
    return [];
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
