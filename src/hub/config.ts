import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Default port. It is written into the Claude Code hook URLs, so it has to stay stable. */
export const DEFAULT_PORT = 47615;

/** Header carrying the shared secret on hook calls and API calls. */
export const TOKEN_HEADER = 'x-agent-widget-token';

/** Cookie carrying the same secret for screens (EventSource cannot set headers). */
export const TOKEN_COOKIE = 'aw_token';

export interface HubConfig {
  port: number;
  /** Shared secret. Anyone who can present it can read state and send commands. */
  token: string;
}

/**
 * Directory holding the hub's config and log. It lives in the user's home folder, outside
 * the repository, because it contains the secret token. `AGENT_WIDGET_HOME` overrides it
 * (used by tests).
 */
export function hubHome(): string {
  return process.env.AGENT_WIDGET_HOME ?? path.join(os.homedir(), '.agent-widget');
}

export function configPath(): string {
  return path.join(hubHome(), 'config.json');
}

export function logPath(): string {
  return path.join(hubHome(), 'hub.log');
}

/** File holding the saved session list, so a restart does not forget quiet chats. */
export function sessionsPath(): string {
  return path.join(hubHome(), 'sessions.json');
}

/**
 * Loads the config, creating it with a fresh random token on first run.
 * `AGENT_WIDGET_PORT` overrides the port without rewriting the file.
 */
export function loadConfig(): HubConfig {
  const file = configPath();
  let stored: Partial<HubConfig> = {};
  let text: string | undefined;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    // Only a missing file means "first run". Any other read problem (a locked file, for
    // example) must not silently replace the token that the hooks and screens rely on.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (text !== undefined) {
    try {
      stored = JSON.parse(text) as Partial<HubConfig>;
    } catch {
      // A corrupt config is replaced below with a new token. Run `npm run hooks:install`
      // afterwards so the hooks carry the new token.
      stored = {};
    }
  }

  const validPort = Number.isInteger(stored.port) && (stored.port as number) > 0 && (stored.port as number) < 65536;
  const config: HubConfig = {
    port: validPort ? (stored.port as number) : DEFAULT_PORT,
    token: typeof stored.token === 'string' && stored.token.length >= 32 ? stored.token : newToken(),
  };

  if (stored.port !== config.port || stored.token !== config.token) {
    fs.mkdirSync(hubHome(), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  }

  const envPort = Number(process.env.AGENT_WIDGET_PORT);
  if (Number.isInteger(envPort) && envPort > 0 && envPort < 65536) config.port = envPort;
  return config;
}

function newToken(): string {
  return crypto.randomBytes(24).toString('hex');
}

/**
 * Answer to an identity challenge: an HMAC of the caller's random nonce, keyed with the
 * token. Only a process that knows the token can produce it, so a caller can tell the real
 * hub from another program that happens to be listening on the same port.
 */
export function hubProof(token: string, nonce: string): string {
  return crypto.createHmac('sha256', token).update(nonce).digest('hex');
}

/**
 * Asks whatever is listening at `baseUrl` to prove it is this user's hub.
 * Returns false when nothing answers, or when the answer is not from a hub holding the token.
 */
export async function isOurHub(baseUrl: string, token: string, timeoutMs = 1500): Promise<boolean> {
  const nonce = crypto.randomBytes(16).toString('hex');
  try {
    const response = await fetch(`${baseUrl}/api/health?nonce=${nonce}`, { signal: AbortSignal.timeout(timeoutMs) });
    const body = (await response.json()) as { name?: unknown; proof?: unknown };
    if (body.name !== 'agent-widget-hub' || typeof body.proof !== 'string') return false;
    const expected = Buffer.from(hubProof(token, nonce));
    const actual = Buffer.from(body.proof);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

/** Base URL of the hub on this machine. Always the numeric loopback address, never `localhost`. */
export function hubUrl(config: HubConfig): string {
  return `http://127.0.0.1:${config.port}`;
}
