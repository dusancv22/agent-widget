import fs from 'node:fs';
import path from 'node:path';
import type { UsageLimit } from '../../shared/types';

/**
 * Codex plan usage, read from Codex's own session files. Codex writes a `token_count` line
 * after each model reply, and it carries the plan limits:
 *
 *   {"timestamp":"…","type":"event_msg","payload":{"type":"token_count","rate_limits":{
 *     "primary":{"used_percent":12,"window_minutes":300,"resets_at":1794766367},
 *     "secondary":{"used_percent":62,"window_minutes":10080,"resets_at":1795023027},
 *     "plan_type":"plus", …}}}
 *
 * Older versions give `resets_in_seconds` instead of `resets_at`. The format is not a published
 * contract, so every field is optional. The numbers are as of the last Codex reply; between
 * tasks they do not change.
 */

/** How much of the end of a session file is searched for the latest limits line. */
const TAIL_BYTES = 512 * 1024;
/** How many of the most recently changed session files are searched. */
const FILES_TO_SEARCH = 5;
/** How many day folders, newest first, are looked through for those files. */
const DAY_FOLDERS = 14;

export interface CodexUsage {
  limits: UsageLimit[];
  plan?: string;
  observedAt: number;
}

function windowLabel(minutes: number | undefined): { kind: string; label: string } {
  if (minutes === 300) return { kind: 'session', label: '5 hours' };
  if (minutes === 10080) return { kind: 'weekly_all', label: 'Week' };
  if (minutes === undefined) return { kind: 'window', label: 'Limit' };
  if (minutes < 24 * 60) return { kind: `window_${minutes}`, label: `${Math.round(minutes / 60)} hours` };
  return { kind: `window_${minutes}`, label: `${Math.round(minutes / 1440)} days` };
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Reads the plan limits from one session-file line. Pure.
 * @returns the limits, or undefined when the line is not a `token_count` with `rate_limits`
 */
export function parseCodexRateLimits(line: string): CodexUsage | undefined {
  if (!line.includes('"rate_limits"')) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(line);
  } catch {
    return undefined;
  }
  const record = data as { timestamp?: unknown; payload?: { type?: unknown; rate_limits?: unknown } } | null;
  const limitsData = record?.payload?.rate_limits as Record<string, unknown> | null | undefined;
  if (!limitsData || typeof limitsData !== 'object') return undefined;
  const observedAt = typeof record?.timestamp === 'string' ? Date.parse(record.timestamp) : NaN;
  if (!Number.isFinite(observedAt)) return undefined;

  const limits: UsageLimit[] = [];
  for (const key of ['primary', 'secondary']) {
    const window = limitsData[key] as Record<string, unknown> | null | undefined;
    const percent = finite(window?.used_percent);
    if (!window || percent === undefined) continue;
    const minutes = finite(window.window_minutes);
    const resetsAtSeconds = finite(window.resets_at);
    const resetsIn = finite(window.resets_in_seconds);
    const resetsAt = resetsAtSeconds !== undefined ? resetsAtSeconds * 1000 : resetsIn !== undefined ? observedAt + resetsIn * 1000 : undefined;
    limits.push({ ...windowLabel(minutes), percent: Math.max(0, Math.min(1000, percent)), resetsAt });
  }
  if (limits.length === 0) return undefined;
  const planType = limitsData.plan_type;
  const plan = typeof planType === 'string' && /^[a-z_ ]{1,24}$/i.test(planType) ? planType.charAt(0).toUpperCase() + planType.slice(1).replace(/_/g, ' ') : undefined;
  return { limits, plan, observedAt };
}

/** The latest limits line in a block of text, searching from the end. Pure. */
export function latestInText(text: string): CodexUsage | undefined {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const found = parseCodexRateLimits(lines[i]!.trim());
    if (found) return found;
  }
  return undefined;
}

/** Folder names that are all digits, newest first. */
function numberedFolders(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => Number(b) - Number(a));
  } catch {
    return [];
  }
}

/** The most recently changed session files, newest first. */
function recentSessionFiles(home: string): Array<{ file: string; mtimeMs: number; size: number }> {
  const root = path.join(home, 'sessions');
  const days: string[] = [];
  for (const year of numberedFolders(root)) {
    for (const month of numberedFolders(path.join(root, year))) {
      for (const day of numberedFolders(path.join(root, year, month))) {
        days.push(path.join(root, year, month, day));
        if (days.length >= DAY_FOLDERS) break;
      }
      if (days.length >= DAY_FOLDERS) break;
    }
    if (days.length >= DAY_FOLDERS) break;
  }
  const files: Array<{ file: string; mtimeMs: number; size: number }> = [];
  for (const dir of days) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
      try {
        const stat = fs.statSync(path.join(dir, name));
        files.push({ file: path.join(dir, name), mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
        // The file went away: skip it.
      }
    }
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, FILES_TO_SEARCH);
}

/** Reads the last `bytes` of a file as text, dropping a first line that was cut in half. */
function readTail(file: string, size: number, bytes: number): string {
  const start = Math.max(0, size - bytes);
  const length = size - start;
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buffer, 0, length, start);
  } finally {
    fs.closeSync(fd);
  }
  const text = buffer.toString('utf8');
  return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
}

/**
 * Finds the newest plan limits Codex recorded, looking at the end of its most recently
 * changed session files. Files that have not changed since the last call are not read again.
 */
export class CodexUsageReader {
  private readonly seen = new Map<string, { mtimeMs: number; size: number; found: CodexUsage | undefined }>();

  constructor(private readonly home: string) {}

  read(): CodexUsage | undefined {
    let newest: CodexUsage | undefined;
    const current = new Set<string>();
    for (const { file, mtimeMs, size } of recentSessionFiles(this.home)) {
      current.add(file);
      let entry = this.seen.get(file);
      if (!entry || entry.mtimeMs !== mtimeMs || entry.size !== size) {
        let found: CodexUsage | undefined;
        try {
          found = latestInText(readTail(file, size, TAIL_BYTES));
        } catch {
          found = undefined;
        }
        entry = { mtimeMs, size, found };
        this.seen.set(file, entry);
      }
      if (entry.found && (!newest || entry.found.observedAt > newest.observedAt)) newest = entry.found;
    }
    for (const file of [...this.seen.keys()]) if (!current.has(file)) this.seen.delete(file);
    return newest;
  }
}
