import type { ChatModel, ImageAttachment } from '../../shared/types';

/**
 * Checks an instruction sent from a screen: the text and the pictures attached to it. Screens
 * are untrusted (a phone reaches the hub over the internet), so every field is checked here,
 * and the pictures are checked to really be the image type they claim. Pure.
 */

/** Longest instruction text. */
export const MAX_INSTRUCTION_CHARS = 20_000;
/** Most pictures on one instruction. */
export const MAX_IMAGES = 4;
/** Largest picture, as base64 text (about 3.7 MB of image). Screens shrink photos well below this. */
export const MAX_IMAGE_BASE64_CHARS = 5_000_000;
/** Largest request body for an instruction: every picture at its largest, plus the text. */
export const MAX_INSTRUCTION_BODY = MAX_IMAGES * MAX_IMAGE_BASE64_CHARS + 256 * 1024;

const MEDIA_TYPES = new Set<ImageAttachment['mediaType']>(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const MODELS = new Set<ChatModel>(['default', 'opus', 'sonnet', 'haiku']);
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export interface Instruction {
  text: string;
  images: ImageAttachment[];
}

/**
 * Reads `{ text, images }` from a request body.
 * @returns the instruction, or `{ error }` with a message a screen can show
 */
export function parseInstruction(body: Record<string, unknown> | undefined): Instruction | { error: string } {
  if (!body) return { error: 'Expected { text, images }.' };
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (body.text !== undefined && typeof body.text !== 'string') return { error: 'The text must be a string.' };
  if (text.length > MAX_INSTRUCTION_CHARS) return { error: `The text is longer than ${MAX_INSTRUCTION_CHARS} characters.` };
  // Slash commands and "!" shell lines are Claude Code's own controls, not instructions for the agent.
  if (/^[/!]/.test(text)) return { error: 'Commands starting with / or ! are not sent from here. Write the instruction in words.' };

  const raw = body.images ?? [];
  if (!Array.isArray(raw)) return { error: 'The pictures must be a list.' };
  if (raw.length > MAX_IMAGES) return { error: `At most ${MAX_IMAGES} pictures can be attached.` };
  const images: ImageAttachment[] = [];
  for (const item of raw) {
    const image = parseImage(item);
    if (!image) return { error: 'One of the pictures is not a JPEG, PNG, GIF or WebP image, or is too large.' };
    images.push(image);
  }
  if (!text && images.length === 0) return { error: 'Write an instruction or attach a picture.' };
  return { text, images };
}

/** Reads the model choice. Anything unknown means the default model. */
export function parseModel(value: unknown): ChatModel {
  return typeof value === 'string' && MODELS.has(value as ChatModel) ? (value as ChatModel) : 'default';
}

/** One picture: a known type, valid base64 within the size limit, and file bytes that match the type. */
export function parseImage(value: unknown): ImageAttachment | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { mediaType, data } = value as { mediaType?: unknown; data?: unknown };
  if (typeof mediaType !== 'string' || !MEDIA_TYPES.has(mediaType as ImageAttachment['mediaType'])) return undefined;
  if (typeof data !== 'string' || data.length < 16 || data.length > MAX_IMAGE_BASE64_CHARS || data.length % 4 !== 0 || !BASE64.test(data)) return undefined;
  const head = Buffer.from(data.slice(0, 24), 'base64');
  if (!matchesType(head, mediaType as ImageAttachment['mediaType'])) return undefined;
  return { mediaType: mediaType as ImageAttachment['mediaType'], data };
}

/** Whether the first bytes of a file are those of the image type. */
function matchesType(head: Buffer, mediaType: ImageAttachment['mediaType']): boolean {
  const starts = (...bytes: number[]): boolean => bytes.every((b, i) => head[i] === b);
  switch (mediaType) {
    case 'image/jpeg':
      return starts(0xff, 0xd8, 0xff);
    case 'image/png':
      return starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    case 'image/gif':
      return starts(0x47, 0x49, 0x46, 0x38);
    case 'image/webp':
      return starts(0x52, 0x49, 0x46, 0x46) && head.subarray(8, 12).toString('latin1') === 'WEBP';
    default:
      return false;
  }
}
