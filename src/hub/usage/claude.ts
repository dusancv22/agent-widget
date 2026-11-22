import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { UsageLimit } from '../../shared/types';

/**
 * Claude plan usage, from two places:
 *
 * 1. The usage endpoint that Claude Code's own `/usage` reads
 *    (`GET https://api.anthropic.com/api/oauth/usage`). It needs the Claude login token, which
 *    Claude Code keeps in `~/.claude/.credentials.json`. The hub only reads that file. It never
 *    refreshes the token, because a refresh replaces the refresh token and could sign Claude
 *    Code out. When the token has expired, the hub waits until Claude Code renews it. The token
 *    is sent to that one address and is never logged or stored. The endpoint is not a
 *    published API, so everything it returns is read defensively.
 * 2. The Claude app's own record, `%APPDATA%\Claude\plan-usage-history.json`. It needs no token
 *    but has no reset times and is only written when the app checks.
 */

export const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
/** Header Claude Code sends with OAuth requests to Anthropic's API. */
const OAUTH_BETA = 'oauth-2025-04-20';
/** A token this close to expiring is treated as expired. */
const EXPIRY_MARGIN_MS = 60_000;
const MAX_LIMITS = 12;

/** Where Claude Code keeps the login. AGENT_WIDGET_CLAUDE_CREDENTIALS overrides it, for tests. */
export function claudeCredentialsPath(): string {
  return process.env.AGENT_WIDGET_CLAUDE_CREDENTIALS ?? path.join(os.homedir(), '.claude', '.credentials.json');
}

/** Where the Claude app records plan usage. AGENT_WIDGET_CLAUDE_APP_USAGE overrides it, for tests. */
export function claudeAppUsagePath(): string {
  return process.env.AGENT_WIDGET_CLAUDE_APP_USAGE ?? path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Claude', 'plan-usage-history.json');
}

/** The usable part of Claude Code's login. */
export interface ClaudeLogin {
  token: string;
  /** Plan name for display, such as "Max 20x". */
  plan?: string;
}

/**
 * Reads the login from the credentials file text. Pure.
 * @returns the token and plan, or undefined when there is no usable, unexpired token
 */
export function parseClaudeLogin(text: string, now: number): ClaudeLogin | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  const oauth = (data as { claudeAiOauth?: unknown } | null)?.claudeAiOauth as Record<string, unknown> | undefined;
  const token = oauth?.accessToken;
  if (typeof token !== 'string' || token.length < 20 || token.length > 8192) return undefined;
  const expiresAt = oauth?.expiresAt;
  if (typeof expiresAt === 'number' && expiresAt - EXPIRY_MARGIN_MS <= now) return undefined;
  return { token, plan: planName(oauth?.subscriptionType, oauth?.rateLimitTier) };
}

/** "max" and "default_claude_max_20x" become "Max 20x". */
function planName(subscription: unknown, tier: unknown): string | undefined {
  if (typeof subscription !== 'string' || !/^[a-z_]{1,24}$/i.test(subscription)) return undefined;
  const name = subscription.charAt(0).toUpperCase() + subscription.slice(1).replace(/_/g, ' ');
  const multiple = typeof tier === 'string' ? /(\d{1,3})x$/i.exec(tier)?.[1] : undefined;
  return multiple ? `${name} ${multiple}x` : name;
}

/** Reads the login from disk, or undefined when it is missing, unreadable or expired. */
export function readClaudeLogin(now: number, file = claudeCredentialsPath()): ClaudeLogin | undefined {
  try {
    return parseClaudeLogin(fs.readFileSync(file, 'utf8'), now);
  } catch {
    return undefined;
  }
}

function percentOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(1000, value)) : undefined;
}

function timeOf(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.length > 64) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function shortText(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, max) : undefined;
}

/** Screen label for a limit. Logic uses `kind`, never this label. */
function labelFor(kind: string, model: string | undefined): string {
  if (kind === 'session') return '5 hours';
  if (kind === 'weekly_all') return 'Week';
  if (kind === 'weekly_scoped') return model ? `Week, ${model}` : 'Week, one model';
  return kind.replace(/_/g, ' ').slice(0, 24);
}

/**
 * Turns the usage endpoint's answer into limits. Pure.
 *
 * Newer answers carry a `limits` list (`kind`, `percent`, `resets_at`, `severity`,
 * `is_active`, `scope.model.display_name`). Older ones only have named windows
 * (`five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`, each with `utilization`
 * and `resets_at`), which are read when the list is missing.
 *
 * @returns the limits, or undefined when the answer has neither form
 */
export function parseClaudeUsage(data: unknown): UsageLimit[] | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const answer = data as Record<string, unknown>;

  if (Array.isArray(answer.limits)) {
    const limits: UsageLimit[] = [];
    for (const entry of answer.limits.slice(0, MAX_LIMITS)) {
      const row = entry as Record<string, unknown> | null;
      const kind = shortText(row?.kind, 40);
      const percent = percentOf(row?.percent);
      if (!row || !kind || percent === undefined) continue;
      const model = shortText(((row.scope as { model?: { display_name?: unknown } } | null)?.model)?.display_name, 32);
      // A model's own weekly limit that is not in force is left out: only the shared one counts then.
      if (kind === 'weekly_scoped' && row.is_active === false) continue;
      limits.push({
        kind,
        label: labelFor(kind, model),
        percent,
        resetsAt: timeOf(row.resets_at),
        severity: shortText(row.severity, 16),
      });
    }
    return limits;
  }

  const named: Array<[string, string, string | undefined]> = [
    ['five_hour', 'session', undefined],
    ['seven_day', 'weekly_all', undefined],
    ['seven_day_opus', 'weekly_scoped', 'Opus'],
    ['seven_day_sonnet', 'weekly_scoped', 'Sonnet'],
  ];
  let seen = false;
  const limits: UsageLimit[] = [];
  for (const [field, kind, model] of named) {
    if (!(field in answer)) continue;
    seen = true;
    const window = answer[field] as Record<string, unknown> | null;
    const percent = percentOf(window?.utilization);
    if (!window || percent === undefined) continue;
    limits.push({ kind, label: labelFor(kind, model), percent, resetsAt: timeOf(window.resets_at) });
  }
  return seen ? limits : undefined;
}

/** An error from the usage endpoint. Its message never contains the token. */
export class UsageRequestError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/**
 * Asks the usage endpoint for the current limits.
 * @throws UsageRequestError on a network error, a non-200 answer, or an answer it cannot read
 */
export async function fetchClaudeUsage(token: string, fetchImpl: typeof fetch = fetch, timeoutMs = 8000): Promise<UsageLimit[]> {
  let response: Response;
  try {
    response = await fetchImpl(CLAUDE_USAGE_URL, {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': OAUTH_BETA, 'User-Agent': 'agent-widget' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new UsageRequestError(`request failed (${error instanceof Error ? error.name : 'error'})`);
  }
  if (!response.ok) throw new UsageRequestError(`HTTP ${response.status}`, response.status);
  const text = await response.text();
  if (text.length > 256 * 1024) throw new UsageRequestError('answer too large');
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new UsageRequestError('answer is not JSON');
  }
  const limits = parseClaudeUsage(data);
  if (!limits) throw new UsageRequestError('answer has no limits');
  return limits;
}

/**
 * Reads the newest sample from the Claude app's usage record. Pure.
 * Samples look like `{ t: <ms>, u: { fh: <5-hour %>, sd: <7-day %> } }`.
 */
export function parseClaudeAppUsage(text: string): { limits: UsageLimit[]; observedAt: number } | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  const samples = (data as { samples?: unknown } | null)?.samples;
  if (!Array.isArray(samples)) return undefined;
  let newest: { t: number; u: Record<string, unknown> } | undefined;
  for (const sample of samples) {
    const t = (sample as { t?: unknown } | null)?.t;
    const u = (sample as { u?: unknown } | null)?.u;
    if (typeof t !== 'number' || !Number.isFinite(t) || !u || typeof u !== 'object') continue;
    if (!newest || t > newest.t) newest = { t, u: u as Record<string, unknown> };
  }
  if (!newest) return undefined;
  const limits: UsageLimit[] = [];
  const fh = percentOf(newest.u.fh);
  const sd = percentOf(newest.u.sd);
  if (fh !== undefined) limits.push({ kind: 'session', label: labelFor('session', undefined), percent: fh });
  if (sd !== undefined) limits.push({ kind: 'weekly_all', label: labelFor('weekly_all', undefined), percent: sd });
  return limits.length > 0 ? { limits, observedAt: newest.t } : undefined;
}

/** Reads the Claude app's usage record from disk, or undefined when it is missing or unreadable. */
export function readClaudeAppUsage(file = claudeAppUsagePath()): { limits: UsageLimit[]; observedAt: number } | undefined {
  try {
    const stat = fs.statSync(file);
    if (stat.size > 4 * 1024 * 1024) return undefined;
    return parseClaudeAppUsage(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}
