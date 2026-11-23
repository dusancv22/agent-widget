import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PORT, hubHome } from '../config';

/**
 * Settings of the phone door, kept in `~/.agent-widget/remote.json`. Without that file, or with
 * `enabled` not true, the hub opens no phone door at all.
 *
 *   { "enabled": true, "port": 47616, "hostname": "agents.example.com",
 *     "teamDomain": "yourteam.cloudflareaccess.com", "audience": "<Access application AUD tag>",
 *     "allowedEmails": ["you@example.com"] }
 *
 * `allowedEmails` is the hub's own list of who may use the door, on top of Cloudflare Access's
 * policy. A too-wide Access policy (any Google account, a one-time code to any address) then
 * still lets nobody else in. Without at least one address the door stays closed.
 *
 * `npm run remote:setup -- --hostname … --team … --aud …` writes it (see src/hub/cli.ts).
 */

export const DEFAULT_REMOTE_PORT = 47616;

export interface RemoteSettings {
  /** Local port the tunnel connects to. The door listens on 127.0.0.1 only. */
  port: number;
  /** The public address the phone opens, such as `agents.example.com`. */
  hostname: string;
  /** The Cloudflare Access team domain, such as `yourteam.cloudflareaccess.com`. */
  teamDomain: string;
  /** The Access application's audience tag (AUD). */
  audience: string;
  /** The only accounts that may use the door, in lower case. Never empty. */
  allowedEmails: string[];
  /**
   * cloudflared's config file for the tunnel. When set, the hub runs the tunnel itself while
   * the door is open (see tunnel.ts). Without it, the tunnel must be run some other way.
   */
  tunnelConfig?: string;
  /** cloudflared itself, when it is not on the PATH or in its usual folder. */
  cloudflared?: string;
}

/** Where the hub keeps the id of the cloudflared it started. */
export function tunnelPidPath(): string {
  return path.join(hubHome(), 'cloudflared.pid');
}

export function remoteSettingsPath(): string {
  return path.join(hubHome(), 'remote.json');
}

export function devicesPath(): string {
  return path.join(hubHome(), 'devices.json');
}

/** The signing key for phone notifications and the phones that turned them on. */
export function pushPath(): string {
  return path.join(hubHome(), 'push.json');
}

/** Every action taken through the phone door is recorded here. */
export function remoteLogPath(): string {
  return path.join(hubHome(), 'remote.log');
}

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * Reads and checks the settings. Pure.
 * @returns the settings when the door is enabled and every value is valid, otherwise the
 *   reason it stays closed
 */
export function parseRemoteSettings(text: string): { settings?: RemoteSettings; problem?: string } {
  let data: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { problem: 'remote.json is not an object' };
    data = value as Record<string, unknown>;
  } catch {
    return { problem: 'remote.json is not valid JSON' };
  }
  if (data.enabled !== true) return { problem: 'the phone door is turned off' };
  const hostname = typeof data.hostname === 'string' ? data.hostname.trim().toLowerCase() : '';
  if (!HOSTNAME.test(hostname)) return { problem: 'hostname is not a valid public address' };
  const teamDomain = typeof data.teamDomain === 'string' ? data.teamDomain.trim().toLowerCase() : '';
  if (!HOSTNAME.test(teamDomain) || !teamDomain.endsWith('.cloudflareaccess.com')) return { problem: 'teamDomain must look like yourteam.cloudflareaccess.com' };
  const audience = typeof data.audience === 'string' ? data.audience.trim() : '';
  if (!/^[A-Za-z0-9]{16,128}$/.test(audience)) return { problem: 'audience must be the Access application AUD tag' };
  // Every entry must be a valid address: a typo must not quietly shrink or widen the list.
  const emails: unknown[] = Array.isArray(data.allowedEmails) ? data.allowedEmails : [];
  const cleaned = emails.map((e) => (typeof e === 'string' ? e.trim().toLowerCase() : ''));
  if (cleaned.length === 0 || cleaned.some((e) => e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))) {
    return { problem: 'allowedEmails must list the email address(es) that may use the door' };
  }
  const allowedEmails = [...new Set(cleaned)];
  const port = data.port === undefined ? DEFAULT_REMOTE_PORT : data.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535 || port === DEFAULT_PORT) {
    return { problem: `port must be a whole number from 1024 to 65535, other than ${DEFAULT_PORT}` };
  }
  const settings: RemoteSettings = { port, hostname, teamDomain, audience, allowedEmails };
  for (const key of ['tunnelConfig', 'cloudflared'] as const) {
    const value = data[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.length > 500 || !path.isAbsolute(value)) return { problem: `${key} must be the full path of a file` };
    if (key === 'tunnelConfig' && !/\.ya?ml$/i.test(value)) return { problem: 'tunnelConfig must be a .yml or .yaml file' };
    settings[key] = value;
  }
  return { settings };
}

/** Reads the settings from disk. A missing file means the door stays closed. */
export function loadRemoteSettings(file = remoteSettingsPath()): { settings?: RemoteSettings; problem?: string } {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { problem: 'no remote.json' };
  }
  return parseRemoteSettings(text);
}

/** Writes the settings, keeping fields that are not given. Atomic. */
export function writeRemoteSettings(patch: Record<string, unknown>, file = remoteSettingsPath()): void {
  let current: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) current = value as Record<string, unknown>;
  } catch {
    current = {};
  }
  const next = { ...current, ...patch };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}
