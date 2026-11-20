/** Small text helpers shared by the provider adapters. All of them are pure. */

/** Collapses whitespace and cuts the text to `max` characters, adding an ellipsis when cut. */
export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, Math.max(0, max - 1)).trimEnd()}…` : flat;
}

/** First non-empty line of a text, clipped to `max` characters. */
export function firstLine(text: string, max: number): string {
  const line = text.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '';
  return clip(line, max);
}

/** Last path segment of a Windows or POSIX path. */
export function fileName(filePath: string): string {
  const parts = filePath.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? filePath;
}

/**
 * Keeps the end of a command's output: at most `maxLines` lines and `maxChars` characters.
 * The widget only has room for the latest lines, and this keeps event payloads small.
 */
export function tail(text: string, maxLines: number, maxChars: number): string {
  const lines = text.replace(/\r/g, '').split('\n').filter((l) => l.trim().length > 0);
  const kept = lines.slice(-maxLines).join('\n');
  return kept.length > maxChars ? `…${kept.slice(-maxChars)}` : kept;
}

/** Reads a string property from an unknown value without throwing. */
export function str(value: unknown, key: string): string | undefined {
  if (value && typeof value === 'object') {
    const v = (value as Record<string, unknown>)[key];
    if (typeof v === 'string') return v;
  }
  return undefined;
}

/** Host name of a URL, or the clipped input when it is not a valid URL. */
export function hostName(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return clip(url, 40);
  }
}
