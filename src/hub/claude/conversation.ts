import fs from 'node:fs';
import type { Conversation, ConversationEntry } from '../../shared/types';

/**
 * Reads the latest messages of a Claude Code chat from its transcript, for the chat's thread
 * on a screen: what the user wrote, and what Claude answered in words. Tool calls, their
 * results, subagents and Claude Code's own bookkeeping lines are left out.
 */

/** How much of the end of a transcript is read. Long chats keep only their latest part. */
const TAIL_BYTES = 2 * 1024 * 1024;
/** Most messages returned. */
export const MAX_ENTRIES = 60;
/** Longest text of one message; the rest is cut with "…". */
export const MAX_ENTRY_CHARS = 8000;

/**
 * Turns transcript lines into conversation entries. Pure.
 *
 * - A user line counts when it is the user's own message: plain text, or text blocks with
 *   pictures. Tool results, meta lines and Claude Code's tagged lines (`<command-name>` and
 *   the like) are skipped.
 * - An assistant reply is written as one line per content block with the same message id;
 *   their text blocks are joined into one entry.
 *
 * @param text the transcript, or its end (a first partial line is skipped)
 * @param cut true when `text` is only the end of the transcript, so older messages exist
 */
export function parseConversation(text: string, cut = false, maxEntries = MAX_ENTRIES): Conversation {
  const entries: ConversationEntry[] = [];
  /** Index in `entries` of each assistant message id, to join its blocks. */
  const assistantAt = new Map<string, number>();

  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object') continue;
      row = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    if (row.isSidechain === true || row.isMeta === true || row.isCompactSummary === true) continue;
    const message = row.message as { role?: unknown; content?: unknown; id?: unknown } | undefined;
    if (!message || typeof message !== 'object') continue;
    const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;

    if (row.type === 'user' && message.role === 'user') {
      if (row.toolUseResult !== undefined) continue;
      const { text: said, images } = userText(message.content);
      if (!said && images === 0) continue;
      entries.push({ role: 'user', text: capText(said), at: Number.isFinite(at) ? at : undefined, images: images || undefined });
    } else if (row.type === 'assistant' && message.role === 'assistant') {
      const said = assistantText(message.content);
      if (!said) continue;
      const id = typeof message.id === 'string' ? message.id : undefined;
      const index = id !== undefined ? assistantAt.get(id) : undefined;
      if (index !== undefined && entries[index]) {
        entries[index]!.text = capText(`${entries[index]!.text}\n\n${said}`);
      } else {
        if (id !== undefined) assistantAt.set(id, entries.length);
        entries.push({ role: 'assistant', text: capText(said), at: Number.isFinite(at) ? at : undefined });
      }
    }
  }
  const truncated = cut || entries.length > maxEntries;
  return { entries: entries.slice(-maxEntries), truncated };
}

/** The text of a user message and the number of pictures in it. Tagged lines from Claude Code count as no text. */
function userText(content: unknown): { text: string; images: number } {
  if (typeof content === 'string') return { text: isTagged(content) ? '' : content.trim(), images: 0 };
  if (!Array.isArray(content)) return { text: '', images: 0 };
  const parts: string[] = [];
  let images = 0;
  for (const block of content) {
    const b = block as { type?: unknown; text?: unknown } | null;
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'tool_result') return { text: '', images: 0 };
    if (b.type === 'image') images += 1;
    if (b.type === 'text' && typeof b.text === 'string' && !isTagged(b.text)) parts.push(b.text.trim());
  }
  return { text: parts.filter(Boolean).join('\n\n'), images };
}

function assistantText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    const b = block as { type?: unknown; text?: unknown } | null;
    if (b && b.type === 'text' && typeof b.text === 'string' && b.text.trim()) parts.push(b.text.trim());
  }
  return parts.join('\n\n');
}

/** Lines Claude Code writes on the user's behalf: command output, reminders, interruptions. */
function isTagged(text: string): boolean {
  const t = text.trimStart();
  return t.startsWith('<') || t.startsWith('[Request interrupted');
}

function capText(text: string): string {
  return text.length > MAX_ENTRY_CHARS ? `${text.slice(0, MAX_ENTRY_CHARS - 1).trimEnd()}…` : text;
}

/** Reads a chat's latest messages from its transcript. A missing or unreadable file gives an empty thread. */
export async function readConversation(file: string): Promise<Conversation> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(file, 'r');
    const { size } = await handle.stat();
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return parseConversation(buffer.subarray(0, bytesRead).toString('utf8'), start > 0);
  } catch {
    return { entries: [], truncated: false };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
