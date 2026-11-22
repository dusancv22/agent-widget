import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Host } from '../../shared/types';
import { clip, effortLevel, modelId } from '../text';

/** Facts read from a Claude Code transcript file (`~/.claude/projects/<project>/<session>.jsonl`). */
export interface TranscriptMeta {
  /** Title Claude Code generated for the session, or the name the user gave it. */
  title?: string;
  cwd?: string;
  /** Which host wrote the transcript, such as `claude-vscode`. */
  entrypoint?: string;
  /**
   * Whether the conversation ends on a finished reply or in the middle of a turn. Undefined
   * when the end of the transcript does not say.
   */
  lastTurn?: 'finished' | 'working';
  /** Model id of the latest reply in the main conversation, such as `claude-opus-5-5`. */
  model?: string;
  /** Reasoning effort of that reply, such as `xhigh`. */
  effort?: string;
}

const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 512 * 1024;

/** Folder where Claude Code keeps one sub-folder of transcripts per project. */
export function claudeProjectsDir(): string {
  return path.join(os.homedir(), '.claude', 'projects');
}

/** Maps the transcript's `entrypoint` value to a host the widget knows how to treat. */
export function hostFromEntrypoint(entrypoint: string | undefined): Host {
  if (!entrypoint) return 'unknown';
  if (entrypoint === 'claude-vscode') return 'vscode';
  if (entrypoint === 'claude-desktop') return 'desktop';
  if (entrypoint === 'cli') return 'terminal';
  if (entrypoint.startsWith('sdk')) return 'sdk';
  return 'unknown';
}

/**
 * Reads the title, folder and host of a session from its transcript.
 *
 * Transcripts can be tens of megabytes, so only the first 64 KB and the last 512 KB are
 * read. Claude Code re-writes the `ai-title` line on every turn, so the tail normally has it.
 * Never throws: a missing or unreadable file gives an empty result.
 */
export async function readTranscriptMeta(file: string): Promise<TranscriptMeta> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(file, 'r');
    const { size } = await handle.stat();
    const head = await readChunk(handle, 0, Math.min(size, HEAD_BYTES));
    const tailStart = Math.max(0, size - TAIL_BYTES);
    const tailText = tailStart === 0 && size <= HEAD_BYTES ? head : await readChunk(handle, tailStart, size - tailStart);
    return parseTranscriptMeta(head, tailText);
  } catch {
    return {};
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readChunk(handle: fs.promises.FileHandle, position: number, length: number): Promise<string> {
  if (length <= 0) return '';
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead).toString('utf8');
}

/**
 * Extracts metadata from the first and last parts of a transcript. Pure, so it is testable
 * without files. A name the user set (`custom-title`) wins over the generated `ai-title`.
 */
export function parseTranscriptMeta(head: string, tailText: string): TranscriptMeta {
  let aiTitle: string | undefined;
  let customTitle: string | undefined;

  for (const line of tailText.split('\n')) {
    if (!line.includes('-title"')) continue;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      if (entry.type === 'ai-title' && typeof entry.aiTitle === 'string') aiTitle = entry.aiTitle;
      if (entry.type === 'custom-title') {
        const custom = entry.customTitle ?? entry.title;
        if (typeof custom === 'string') customTitle = custom;
      }
    } catch {
      // The first line of the tail chunk is usually cut in half. Skip anything unparseable.
    }
  }

  const title = customTitle ?? aiTitle;
  const reply = lastReplyModel(tailText);
  return {
    title: title ? clip(title, 80) : undefined,
    cwd: jsonStringField(head, 'cwd') ?? jsonStringField(tailText, 'cwd'),
    entrypoint: jsonStringField(head, 'entrypoint') ?? jsonStringField(tailText, 'entrypoint'),
    lastTurn: lastTurnState(tailText),
    model: reply?.model,
    effort: reply?.effort,
  };
}

/**
 * Finds the model and effort of the latest reply in the main conversation. Each assistant
 * line names its model (`message.model`), and Claude Code adds the effort it asked for
 * (`effort`, with `perTurnEffort` beside it). Subagent replies are skipped because they
 * often use a different model, and so are Claude Code's own `<synthetic>` messages.
 */
function lastReplyModel(tailText: string): { model: string; effort?: string } | undefined {
  const lines = tailText.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? '';
    if (!line.includes('"type":"assistant"')) continue;
    let entry: { type?: unknown; isSidechain?: unknown; effort?: unknown; perTurnEffort?: unknown; message?: { model?: unknown } };
    try {
      entry = JSON.parse(line) as typeof entry;
    } catch {
      continue;
    }
    if (entry.type !== 'assistant' || entry.isSidechain === true) continue;
    const model = modelId(entry.message?.model);
    if (!model) continue;
    return { model, effort: effortLevel(entry.effort) ?? effortLevel(entry.perTurnEffort) };
  }
  return undefined;
}

/**
 * Looks at the last message of the main conversation. A reply that ended normally means the
 * agent is waiting for the user. A tool request or a message from the user's side means the
 * agent was in the middle of a turn when the file was last written.
 */
function lastTurnState(tailText: string): TranscriptMeta['lastTurn'] {
  const lines = tailText.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? '';
    if (!line.includes('"type":"assistant"') && !line.includes('"type":"user"')) continue;
    let entry: { type?: unknown; isSidechain?: unknown; message?: { stop_reason?: unknown } };
    try {
      entry = JSON.parse(line) as typeof entry;
    } catch {
      continue;
    }
    if (entry.isSidechain === true) continue;
    if (entry.type === 'user') return 'working';
    if (entry.type === 'assistant') {
      const reason = entry.message?.stop_reason;
      if (reason === 'tool_use') return 'working';
      if (reason === 'end_turn' || reason === 'stop_sequence') return 'finished';
      // A partial streaming record carries no stop reason: keep looking further back.
    }
  }
  return undefined;
}

/** Finds the first `"key":"value"` in raw JSON text and returns the unescaped value. */
function jsonStringField(text: string, key: string): string | undefined {
  const match = new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)*)"`).exec(text);
  if (!match) return undefined;
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return undefined;
  }
}

export interface RecentTranscript {
  sessionId: string;
  file: string;
  mtimeMs: number;
}

/**
 * Lists transcripts modified within `maxAgeMs`. Used once at hub start-up so sessions that
 * were already open show up before their next hook event. Subagent transcripts live in
 * nested folders and are not included.
 */
export async function findRecentTranscripts(projectsDir: string, maxAgeMs: number, now: number): Promise<RecentTranscript[]> {
  const found: RecentTranscript[] = [];
  let projects: fs.Dirent[];
  try {
    projects = await fs.promises.readdir(projectsDir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const dir = path.join(projectsDir, project.name);
    let files: string[];
    try {
      files = await fs.promises.readdir(dir);
    } catch {
      continue;
    }
    for (const name of files) {
      if (!name.endsWith('.jsonl')) continue;
      const file = path.join(dir, name);
      try {
        const stat = await fs.promises.stat(file);
        if (now - stat.mtimeMs <= maxAgeMs) {
          found.push({ sessionId: name.slice(0, -'.jsonl'.length), file, mtimeMs: stat.mtimeMs });
        }
      } catch {
        // File vanished between readdir and stat.
      }
    }
  }
  return found;
}
