import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** Session ids are UUIDs. Anything else is refused before it gets near a URL or a process. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Time given to VS Code to bring the right window forward before the chat link is opened. */
const FOCUS_DELAY_MS = 700;

export function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID.test(value);
}

/** Longest text the widget puts into a VS Code chat's input box. Links have a length limit. */
export const MAX_PREFILL_CHARS = 1500;
/**
 * Longest text once written into the link. Windows passes at most 2081 characters to the
 * program that opens a link, and the rest of the link takes about 90.
 */
export const MAX_PREFILL_ENCODED = 1900;

/**
 * Checks text from the page that is to be put into a chat's input box: a string of at most
 * MAX_PREFILL_CHARS (MAX_PREFILL_ENCODED in the link), without control characters other than
 * line breaks and tabs. Pure.
 * @returns the text, or undefined when there is none or it does not pass
 */
export function cleanPrefill(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (!text || text.length > MAX_PREFILL_CHARS || encodeURIComponent(text).length > MAX_PREFILL_ENCODED) return undefined;
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)) return undefined;
  return text;
}

/**
 * The link the Claude Code extension handles. It focuses the chat tab if it is already open,
 * and with `prompt` it puts that text into the chat's input box, for the user to send.
 */
export function claudeSessionUrl(sessionId: string, prompt?: string): string {
  const base = `vscode://anthropic.claude-code/open?session=${encodeURIComponent(sessionId)}`;
  return prompt ? `${base}&prompt=${encodeURIComponent(prompt)}` : base;
}

interface VsCodeCli {
  exe: string;
  cliJs: string;
}

/**
 * Finds VS Code's own command-line entry point, the same one the `code` command uses.
 * Calling it directly avoids going through a shell with a folder path as an argument.
 * Returns undefined when VS Code is not on the PATH.
 */
export function findVsCodeCli(envPath: string | undefined = process.env.PATH): VsCodeCli | undefined {
  for (const dir of (envPath ?? '').split(path.delimiter)) {
    if (!dir || !fs.existsSync(path.join(dir, 'code.cmd'))) continue;
    const install = path.dirname(dir);
    const exe = path.join(install, 'Code.exe');
    if (!fs.existsSync(exe)) continue;
    // The script sits in a version-named folder that changes with every VS Code update.
    const candidates = [install, ...safeReaddir(install).map((name) => path.join(install, name))];
    for (const base of candidates) {
      const cliJs = path.join(base, 'resources', 'app', 'out', 'cli.js');
      if (fs.existsSync(cliJs)) return { exe, cliJs };
    }
  }
  return undefined;
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Brings a Claude Code chat in VS Code to the front.
 *
 * The chat link opens in whichever VS Code window was used last, and only finds chats that
 * belong to the folder open in that window. So the window with the session's folder is
 * brought forward first, then the link is opened.
 *
 * @param openExternal function that opens a URL with the operating system (Electron's shell.openExternal)
 * @param prompt text to put into the chat's input box (checked with cleanPrefill first)
 */
export function openClaudeSessionInVsCode(sessionId: string, cwd: string, openExternal: (url: string) => void, prompt?: string): void {
  // Looked up once: the PATH does not change while the widget runs.
  cachedCli ??= { value: findVsCodeCli() };
  const cli = cachedCli.value;
  // Only a folder on a local drive is checked and passed on. A network path could make the
  // check hang and would contact another machine.
  const folderOk = /^[A-Za-z]:[\\/]/.test(cwd) && isDirectory(cwd);
  if (cli && folderOk) {
    try {
      const child = spawn(cli.exe, [cli.cliJs, cwd], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.on('error', () => undefined);
      child.unref();
    } catch {
      // Fall through: the link alone still works when only one VS Code window is open.
    }
    setTimeout(() => openExternal(claudeSessionUrl(sessionId, prompt)), FOCUS_DELAY_MS);
  } else {
    openExternal(claudeSessionUrl(sessionId, prompt));
  }
}

let cachedCli: { value: VsCodeCli | undefined } | undefined;

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}
