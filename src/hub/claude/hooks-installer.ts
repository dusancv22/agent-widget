import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOKEN_HEADER, type HubConfig, hubUrl } from '../config';

/** Path of the hub endpoint that receives Claude Code hook events. */
export const CLAUDE_HOOK_PATH = '/hooks/claude';

/**
 * Hook events the widget listens to. All of them have existed in Claude Code for a long
 * time. Newer event names are deliberately left out: an older Claude Code build could treat
 * an unknown event name as an invalid settings file.
 */
export const HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'PostToolUseFailure',
  'Notification',
  'Stop',
  'SubagentStart',
  'SubagentStop',
  'SessionEnd',
] as const;

/**
 * Seconds Claude Code waits for the hub before giving up on a hook call. The hub answers in
 * a few milliseconds. The limit only matters if the hub hangs, and a timed-out hook never
 * blocks the agent.
 */
const HOOK_TIMEOUT_SECONDS = 5;

/**
 * The PermissionRequest call may be held open while the user decides in the widget, so it
 * gets a long timeout. The hub always lets go before this (MAX_HOLD_MS in permissions.ts),
 * and Claude Code shows its own prompt meanwhile, so the agent is never stuck on it.
 */
const PERMISSION_TIMEOUT_SECONDS = 30 * 60;

/** Timeout written into the hook entry for an event. */
export function hookTimeout(event: string): number {
  return event === 'PermissionRequest' ? PERMISSION_TIMEOUT_SECONDS : HOOK_TIMEOUT_SECONDS;
}

/** Number of our own backups of settings.json to keep. */
const BACKUPS_TO_KEEP = 3;
const BACKUP_MARKER = '.agent-widget-backup-';

interface HookHandler {
  type?: string;
  url?: string;
  [key: string]: unknown;
}
interface MatcherGroup {
  matcher?: string;
  hooks?: HookHandler[];
  [key: string]: unknown;
}
export interface ClaudeSettings {
  hooks?: Record<string, MatcherGroup[]>;
  [key: string]: unknown;
}

/** User-level Claude Code settings file. It applies to every Claude Code session on the machine. */
export function claudeSettingsPath(): string {
  return path.join(os.homedir(), '.claude', 'settings.json');
}

/** True for a hook handler that this tool installed (an HTTP hook pointing at a local hub). */
export function isWidgetHandler(handler: HookHandler): boolean {
  const headers = handler.headers;
  return (
    handler.type === 'http' &&
    typeof handler.url === 'string' &&
    /^http:\/\/127\.0\.0\.1:\d+\/hooks\/claude$/.test(handler.url) &&
    // The URL alone could match another tool. Our own header name settles it.
    typeof headers === 'object' &&
    headers !== null &&
    TOKEN_HEADER in headers
  );
}

/**
 * Refuses settings whose `hooks` section has a shape this tool does not understand, instead
 * of guessing. Claude Code expects an object of arrays, and anything else is left alone.
 */
function assertHooksShape(settings: ClaudeSettings): void {
  const hooks: unknown = settings.hooks;
  if (hooks === undefined) return;
  if (hooks === null || typeof hooks !== 'object' || Array.isArray(hooks)) {
    throw new Error('The "hooks" setting is not an object. Fix it by hand before installing.');
  }
  for (const [event, groups] of Object.entries(hooks as Record<string, unknown>)) {
    if (!Array.isArray(groups)) throw new Error(`The hooks for "${event}" are not a list. Fix it by hand before installing.`);
  }
}

/**
 * Returns a copy of the settings without any of the widget's hooks. Hooks that belong to
 * the user or to other tools are left exactly as they were.
 */
export function withoutWidgetHooks(settings: ClaudeSettings): ClaudeSettings {
  assertHooksShape(settings);
  const result: ClaudeSettings = structuredClone(settings);
  if (!result.hooks) return result;

  for (const [event, groups] of Object.entries(result.hooks)) {
    const kept: MatcherGroup[] = [];
    for (const group of groups) {
      if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) {
        kept.push(group);
        continue;
      }
      const handlers = group.hooks.filter((h) => !isWidgetHandler(h));
      // A group that only held our handler disappears. A group with other handlers stays.
      if (handlers.length > 0) kept.push({ ...group, hooks: handlers });
      else if (group.hooks.length === 0) kept.push(group);
    }
    if (kept.length > 0) result.hooks[event] = kept;
    else delete result.hooks[event];
  }
  if (Object.keys(result.hooks).length === 0) delete result.hooks;
  return result;
}

/**
 * Returns a copy of the settings with the widget's hooks added for every event in
 * `HOOK_EVENTS`. Calling it again replaces the previous entries, so it never duplicates.
 */
export function withWidgetHooks(settings: ClaudeSettings, config: HubConfig): ClaudeSettings {
  const result = withoutWidgetHooks(settings);
  const hooks: Record<string, MatcherGroup[]> = result.hooks ?? {};
  for (const event of HOOK_EVENTS) {
    const group: MatcherGroup = {
      hooks: [
        {
          type: 'http',
          url: `${hubUrl(config)}${CLAUDE_HOOK_PATH}`,
          timeout: hookTimeout(event),
          headers: { [TOKEN_HEADER]: config.token },
        },
      ],
    };
    hooks[event] = [...(hooks[event] ?? []), group];
  }
  result.hooks = hooks;
  return result;
}

export interface HooksStatus {
  /** Events that have a widget hook pointing at the current hub URL and token. */
  installed: string[];
  missing: string[];
  /** Widget hooks exist but point at another port, carry an old token or have an old timeout. */
  stale: boolean;
}

/** Reports which of the widget's hooks are present in the settings. Pure. */
export function hooksStatus(settings: ClaudeSettings, config: HubConfig): HooksStatus {
  const expectedUrl = `${hubUrl(config)}${CLAUDE_HOOK_PATH}`;
  const installed: string[] = [];
  let stale = false;
  for (const event of HOOK_EVENTS) {
    const handlers = (settings.hooks?.[event] ?? []).flatMap((g) => (Array.isArray(g.hooks) ? g.hooks : []));
    const ours = handlers.filter(isWidgetHandler);
    const current = ours.some((h) => {
      const headers = h.headers as Record<string, unknown> | undefined;
      return h.url === expectedUrl && headers?.[TOKEN_HEADER] === config.token && h.timeout === hookTimeout(event);
    });
    if (current) installed.push(event);
    else if (ours.length > 0) stale = true;
  }
  return { installed, missing: HOOK_EVENTS.filter((e) => !installed.includes(e)), stale };
}

export interface WriteResult {
  changed: boolean;
  /** Copy of the previous file, made only when the file was changed. */
  backupPath?: string;
}

/** Reads and parses a settings file. A missing file counts as empty settings. */
export function readSettings(settingsPath: string): { text: string; settings: ClaudeSettings } {
  if (!fs.existsSync(settingsPath)) return { text: '', settings: {} };
  const text = fs.readFileSync(settingsPath, 'utf8');
  if (text.trim().length === 0) return { text, settings: {} };
  const parsed: unknown = JSON.parse(stripBom(text));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${settingsPath} does not contain a JSON object`);
  }
  return { text, settings: parsed as ClaudeSettings };
}

/**
 * Adds the widget's hooks to a Claude Code settings file.
 * The previous file is copied next to it first, and the new file is written atomically.
 * Throws without touching anything if the existing file is not valid JSON.
 */
export function installHooks(settingsPath: string, config: HubConfig): WriteResult {
  const { text, settings } = readSettings(settingsPath);
  return writeIfChanged(settingsPath, text, withWidgetHooks(settings, config));
}

/** Removes the widget's hooks from a Claude Code settings file, with the same safeguards. */
export function uninstallHooks(settingsPath: string): WriteResult {
  const { text, settings } = readSettings(settingsPath);
  return writeIfChanged(settingsPath, text, withoutWidgetHooks(settings));
}

function writeIfChanged(requestedPath: string, previousText: string, next: ClaudeSettings): WriteResult {
  const nextText = `${JSON.stringify(next, null, 2)}\n`;
  if (normalise(previousText) === normalise(nextText)) return { changed: false };

  // If the settings file is a link, write to the file it points at instead of replacing the link.
  const settingsPath = fs.existsSync(requestedPath) ? fs.realpathSync(requestedPath) : requestedPath;
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });

  let backupPath: string | undefined;
  if (previousText.length > 0) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = `${settingsPath}${BACKUP_MARKER}${stamp}`;
    // A byte-for-byte copy, so the backup is exact whatever the file's encoding.
    fs.copyFileSync(settingsPath, backupPath);
  }

  const temp = `${settingsPath}.agent-widget-tmp-${process.pid}`;
  try {
    const handle = fs.openSync(temp, 'w');
    try {
      fs.writeSync(handle, nextText);
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    // Claude Code and other tools also write this file. If it changed since it was read,
    // stop instead of overwriting their change.
    const current = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, 'utf8') : '';
    if (current !== previousText) {
      throw new Error('The settings file changed while it was being updated. Nothing was written. Run the command again.');
    }
    fs.renameSync(temp, settingsPath);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    if (backupPath) fs.rmSync(backupPath, { force: true });
    throw error;
  }
  pruneBackups(settingsPath);
  return { changed: true, backupPath };
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Compares settings text by content, ignoring formatting. */
function normalise(text: string): string {
  try {
    return JSON.stringify(JSON.parse(stripBom(text)));
  } catch {
    return text;
  }
}
function pruneBackups(settingsPath: string): void {
  const dir = path.dirname(settingsPath);
  const prefix = `${path.basename(settingsPath)}${BACKUP_MARKER}`;
  const backups = fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(prefix))
    .sort();
  for (const name of backups.slice(0, Math.max(0, backups.length - BACKUPS_TO_KEEP))) {
    fs.rmSync(path.join(dir, name), { force: true });
  }
}
