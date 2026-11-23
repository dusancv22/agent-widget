import { useEffect, useRef, useState } from 'react';
import type { ChatModel, Conversation, ImageAttachment, ProjectInfo } from '../shared/types';

/**
 * Talking to the hub about chats Agent Widget runs itself: the project list, starting a chat,
 * follow-up instructions, stopping a turn, and a chat's thread. Also shrinks photos before
 * they are sent, so a phone does not upload twelve megapixels to say "this button".
 */

/** Longest side of a picture after shrinking, in pixels. Enough to read text on a screenshot. */
const MAX_IMAGE_SIDE = 1600;
const JPEG_QUALITY = 0.85;
/** A chat's thread is fetched again at most this often while it changes. */
const THREAD_REFRESH_MS = 1500;

/** What came back from the hub: done, or a message that can be shown as it is. */
export type ChatResult<T = undefined> = { ok: true; value: T } | { ok: false; error: string };

async function post<T>(url: string, body: unknown): Promise<ChatResult<T>> {
  try {
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = (await response.json().catch(() => ({}))) as { error?: unknown } & T;
    if (response.ok) return { ok: true, value: data };
    if (typeof data.error === 'string' && data.error) return { ok: false, error: data.error };
    if (response.status === 409) return { ok: false, error: 'This chat is no longer open.' };
    if (response.status === 413) return { ok: false, error: 'The pictures are too large.' };
    return { ok: false, error: `The hub refused (HTTP ${response.status}).` };
  } catch {
    return { ok: false, error: 'Could not reach the hub. Try again.' };
  }
}

/** Folders a chat can be started in, most recently used first. */
export async function fetchProjects(): Promise<ProjectInfo[] | undefined> {
  try {
    const response = await fetch('/api/projects');
    if (!response.ok) return undefined;
    const data = (await response.json()) as { projects?: unknown };
    return Array.isArray(data.projects) ? (data.projects as ProjectInfo[]) : undefined;
  } catch {
    return undefined;
  }
}

/** Starts a chat in a project. The value is the new chat's session id. */
export async function startChat(project: string, text: string, images: ImageAttachment[], model: ChatModel): Promise<ChatResult<string>> {
  const result = await post<{ id?: unknown }>('/api/agents', { project, text, images, model });
  if (!result.ok) return result;
  return typeof result.value.id === 'string' ? { ok: true, value: result.value.id } : { ok: false, error: 'The hub did not say which chat it started.' };
}

/** Sends a follow-up instruction to one of the hub's chats. */
export async function sendMessage(sessionId: string, text: string, images: ImageAttachment[]): Promise<ChatResult> {
  const result = await post(`/api/sessions/${encodeURIComponent(sessionId)}/message`, { text, images });
  return result.ok ? { ok: true, value: undefined } : result;
}

/** Stops the turn a hub chat is running. */
export async function interruptChat(sessionId: string): Promise<boolean> {
  return (await post(`/api/sessions/${encodeURIComponent(sessionId)}/interrupt`, {})).ok;
}

/**
 * A chat's latest messages, fetched when the chat is shown and again when it changes.
 * @param changedAt the session's `updatedAt`; a new value fetches the thread again
 * @returns the thread; undefined while loading; null when this chat has no thread
 */
export function useConversation(sessionId: string, changedAt: number): Conversation | undefined | null {
  const [conversation, setConversation] = useState<Conversation | undefined | null>(undefined);
  const lastFetch = useRef(0);
  /** Number of the latest request sent, and of the latest answer shown, for this chat. */
  const sent = useRef(0);
  const shown = useRef(0);
  const current = useRef(sessionId);

  useEffect(() => {
    current.current = sessionId;
    setConversation(undefined);
    lastFetch.current = 0;
    shown.current = sent.current;
  }, [sessionId]);

  useEffect(() => {
    // A fetch already under way is not cancelled when the chat changes again: on a slow
    // connection that would keep the thread from ever updating. An answer older than the one
    // shown is ignored instead.
    const wait = Math.max(0, lastFetch.current + THREAD_REFRESH_MS - Date.now());
    const timer = setTimeout(() => {
      lastFetch.current = Date.now();
      sent.current += 1;
      const number = sent.current;
      const forChat = sessionId;
      const show = (value: Conversation | null): void => {
        if (forChat !== current.current || number <= shown.current) return;
        shown.current = number;
        setConversation(value);
      };
      void fetch(`/api/sessions/${encodeURIComponent(forChat)}/conversation`)
        .then(async (response) => {
          if (response.status === 404) return show(null);
          if (!response.ok) return;
          const data = (await response.json()) as Conversation;
          if (Array.isArray(data.entries)) show(data);
        })
        .catch(() => undefined);
    }, wait);
    return () => clearTimeout(timer);
  }, [sessionId, changedAt]);

  return conversation;
}

/**
 * Projects whose name or path contain every word of the search, in the list's order. Pure.
 */
export function filterProjects(projects: ProjectInfo[], search: string): ProjectInfo[] {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return projects;
  return projects.filter((project) => {
    const text = `${project.name} ${project.path}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** Image types sent as they are when they are already small. Anything else is redrawn as JPEG. */
const KEEP_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
/** A picture this small (in bytes) and within the size limit is sent unchanged. */
const KEEP_BYTES = 400 * 1024;

/**
 * Turns a picture the user chose into what the hub accepts: at most MAX_IMAGE_SIDE pixels on
 * its longest side, as JPEG, base64-encoded. A small PNG screenshot is kept as PNG, so its text
 * stays sharp.
 */
export async function shrinkImage(file: Blob): Promise<ImageAttachment> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && file.size <= KEEP_BYTES && KEEP_TYPES.has(file.type)) {
      return { mediaType: file.type as ImageAttachment['mediaType'], data: await toBase64(file) };
    }
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('This browser cannot shrink pictures.');
    // A transparent PNG would turn black as JPEG.
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
    if (!blob) throw new Error('The picture could not be converted.');
    return { mediaType: 'image/jpeg', data: await toBase64(blob) };
  } finally {
    bitmap.close();
  }
}

/** The bytes of a blob as base64 text, without the `data:` prefix. */
async function toBase64(blob: Blob): Promise<string> {
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('The picture could not be read.'));
    reader.readAsDataURL(blob);
  });
  return url.slice(url.indexOf(',') + 1);
}
