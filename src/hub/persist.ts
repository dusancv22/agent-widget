import fs from 'node:fs';
import path from 'node:path';
import type { AgentSession } from '../shared/types';
import type { SessionStore } from './store';
import { effortLevel, modelId } from './text';

/** Sessions untouched for longer than this are not restored. Matches the store's own limit for idle sessions. */
const MAX_AGE_MS = 12 * 60 * 60 * 1000;
/** Changes are written to disk at most this often. */
const SAVE_DELAY_MS = 1500;
const FORMAT_VERSION = 1;

const PROVIDERS = new Set(['claude-code', 'codex']);
const STATUSES = new Set(['working', 'needs_permission', 'asking', 'idle', 'ended']);

/** Turns the session list into the text that is saved to disk. */
export function serialiseSessions(sessions: AgentSession[], now: number): string {
  return JSON.stringify({ version: FORMAT_VERSION, savedAt: now, sessions });
}

/**
 * Reads a saved session list back. The file is treated like any other outside input:
 * entries that do not look like a session are skipped, and so are closed sessions and
 * sessions older than twelve hours. Never throws.
 */
export function parseSessions(text: string, now: number): AgentSession[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  const list = (data as { version?: unknown; sessions?: unknown } | null)?.sessions;
  if ((data as { version?: unknown } | null)?.version !== FORMAT_VERSION || !Array.isArray(list)) return [];

  const sessions: AgentSession[] = [];
  for (const entry of list) {
    if (!looksLikeSession(entry)) continue;
    if (entry.status === 'ended' || now - entry.updatedAt > MAX_AGE_MS) continue;
    sessions.push({
      ...entry,
      unread: entry.unread === true,
      dismissed: entry.dismissed === true,
      // A held prompt does not survive a restart: its connection to Claude Code is gone.
      permission: entry.permission ? { ...entry.permission, requestId: undefined } : undefined,
      // Lists saved before questions kept all their items have no `items`, so drop those.
      question: Array.isArray(entry.question?.items) && entry.question.items.length > 0 ? { ...entry.question, requestId: undefined } : undefined,
      model: modelId(entry.model),
      effort: modelId(entry.model) ? effortLevel(entry.effort) : undefined,
    });
  }
  return sessions;
}

function looksLikeSession(value: unknown): value is AgentSession {
  if (!value || typeof value !== 'object') return false;
  const s = value as Record<string, unknown>;
  const text = (key: string): boolean => typeof s[key] === 'string';
  const number = (key: string): boolean => typeof s[key] === 'number' && Number.isFinite(s[key]);
  return (
    text('id') &&
    (s.id as string).length > 0 &&
    PROVIDERS.has(s.provider as string) &&
    STATUSES.has(s.status as string) &&
    text('host') &&
    text('title') &&
    text('titleSource') &&
    text('cwd') &&
    text('project') &&
    text('activity') &&
    Array.isArray(s.tasks) &&
    Array.isArray(s.steps) &&
    number('subagents') &&
    number('startedAt') &&
    number('updatedAt') &&
    number('statusSince')
  );
}

/** Loads the saved list from a file. A missing or unreadable file gives an empty list. */
export function loadSessions(file: string, now: number): AgentSession[] {
  try {
    return parseSessions(fs.readFileSync(file, 'utf8'), now);
  } catch {
    return [];
  }
}

/**
 * Keeps a copy of the store on disk, so a restart of the hub (an update, a reboot) does not
 * forget the chats that are open but quiet. The file holds the same data the widget shows,
 * including command lines and short excerpts of output, and lives in the user's profile.
 */
export class SessionPersister {
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly store: SessionStore,
    private readonly file: string,
    private readonly log: (message: string) => void = () => undefined,
  ) {}

  /** Starts saving after every change. */
  start(): void {
    const schedule = (): void => {
      if (this.timer) return;
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.flush();
      }, SAVE_DELAY_MS);
      this.timer.unref();
    };
    this.store.on('session', schedule);
    this.store.on('removed', schedule);
  }

  /** Writes the current list now. Called on a timer and when the hub shuts down. */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const temp = `${this.file}.tmp-${process.pid}`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(temp, serialiseSessions(this.store.all(), Date.now()), { mode: 0o600 });
      fs.renameSync(temp, this.file);
    } catch (error) {
      fs.rmSync(temp, { force: true });
      this.log(`could not save the session list: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
