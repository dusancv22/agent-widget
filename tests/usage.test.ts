import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeSource } from '../src/hub/claude/source';
import { HubServer } from '../src/hub/server';
import { SessionStore } from '../src/hub/store';
import { CLAUDE_USAGE_URL, UsageRequestError, fetchClaudeUsage, parseClaudeAppUsage, parseClaudeLogin, parseClaudeUsage } from '../src/hub/usage/claude';
import { CodexUsageReader, latestInText, parseCodexRateLimits } from '../src/hub/usage/codex';
import { UsageMonitor, planUsageEnabled } from '../src/hub/usage/monitor';
import type { HubState, ProviderUsage } from '../src/shared/types';
import { freshness, limitView, resetText } from '../src/ui/usage';

const NOW = Date.parse('2026-11-22T18:00:00Z');
const TOKEN = 'sk-ant-oat01-' + 'x'.repeat(60);

/** The shape the usage endpoint answered with on 2026-11-22, cut down. */
const ENDPOINT_ANSWER = {
  five_hour: null,
  seven_day: { utilization: 27, resets_at: '2026-11-26T07:00:00.209713+00:00' },
  limits: [
    { kind: 'weekly_all', group: 'weekly', percent: 27, severity: 'normal', resets_at: '2026-11-26T07:00:00.305616+00:00', scope: null, is_active: true },
    { kind: 'weekly_scoped', group: 'weekly', percent: 21, severity: 'normal', resets_at: '2026-11-26T07:00:00.305818+00:00', scope: { model: { id: null, display_name: 'Fable' }, surface: null }, is_active: false },
  ],
};

const credentials = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, refreshToken: 'r', expiresAt: NOW + 3_600_000, subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x', ...extra } });

describe('Claude login', () => {
  it('reads an unexpired token and a readable plan name', () => {
    expect(parseClaudeLogin(credentials(), NOW)).toEqual({ token: TOKEN, plan: 'Max 20x' });
    expect(parseClaudeLogin(credentials({ subscriptionType: 'pro', rateLimitTier: 'default_claude_pro' }), NOW)?.plan).toBe('Pro');
  });

  it('treats an expired or nearly expired token as no login, and never refreshes it', () => {
    expect(parseClaudeLogin(credentials({ expiresAt: NOW - 1 }), NOW)).toBeUndefined();
    expect(parseClaudeLogin(credentials({ expiresAt: NOW + 30_000 }), NOW)).toBeUndefined();
  });

  it('refuses anything that does not look like a login', () => {
    for (const text of ['', '{', '[]', '{"claudeAiOauth":null}', '{"claudeAiOauth":{"accessToken":5}}', '{"claudeAiOauth":{"accessToken":"short"}}']) {
      expect(parseClaudeLogin(text, NOW)).toBeUndefined();
    }
  });
});

describe('the usage endpoint answer', () => {
  it('reads the limits list, leaving out a model limit that is not in force', () => {
    expect(parseClaudeUsage(ENDPOINT_ANSWER)).toEqual([
      { kind: 'weekly_all', label: 'Week', percent: 27, resetsAt: Date.parse('2026-11-26T07:00:00.305Z'), severity: 'normal' },
    ]);
    const active = structuredClone(ENDPOINT_ANSWER);
    active.limits[1]!.is_active = true;
    expect(parseClaudeUsage(active)?.[1]).toMatchObject({ kind: 'weekly_scoped', label: 'Week, Fable', percent: 21 });
  });

  it('names a five-hour limit and keeps unknown kinds', () => {
    const answer = { limits: [{ kind: 'session', percent: 64.4, resets_at: '2026-11-22T20:00:00Z' }, { kind: 'monthly_thing', percent: 3 }] };
    expect(parseClaudeUsage(answer)).toEqual([
      { kind: 'session', label: '5 hours', percent: 64.4, resetsAt: Date.parse('2026-11-22T20:00:00Z'), severity: undefined },
      { kind: 'monthly_thing', label: 'monthly thing', percent: 3, resetsAt: undefined, severity: undefined },
    ]);
  });

  it('falls back to the older named windows when there is no list', () => {
    const older = { five_hour: { utilization: 12, resets_at: '2026-11-22T20:00:00Z' }, seven_day: { utilization: 40, resets_at: null }, seven_day_opus: null };
    expect(parseClaudeUsage(older)).toEqual([
      { kind: 'session', label: '5 hours', percent: 12, resetsAt: Date.parse('2026-11-22T20:00:00Z') },
      { kind: 'weekly_all', label: 'Week', percent: 40, resetsAt: undefined },
    ]);
  });

  it('refuses answers with neither form, and odd values', () => {
    expect(parseClaudeUsage(null)).toBeUndefined();
    expect(parseClaudeUsage({ something: 1 })).toBeUndefined();
    expect(parseClaudeUsage({ limits: [{ kind: 'x', percent: 'lots' }, null, { percent: 4 }] })).toEqual([]);
  });

  it('sends the token only in the request header, and keeps it out of errors', async () => {
    let seen: { url: string; headers: Record<string, string> } | undefined;
    const ok = (async (url: string, init: { headers: Record<string, string> }) => {
      seen = { url, headers: init.headers };
      return new Response(JSON.stringify(ENDPOINT_ANSWER), { status: 200 });
    }) as unknown as typeof fetch;
    expect(await fetchClaudeUsage(TOKEN, ok)).toHaveLength(1);
    expect(seen?.url).toBe(CLAUDE_USAGE_URL);
    expect(seen?.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen?.headers['anthropic-beta']).toBe('oauth-2025-04-20');

    const denied = (async () => new Response('{"error":"bad token"}', { status: 401 })) as unknown as typeof fetch;
    const error = await fetchClaudeUsage(TOKEN, denied).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UsageRequestError);
    expect((error as UsageRequestError).status).toBe(401);
    expect(String((error as Error).message)).not.toContain(TOKEN);

    const broken = (async () => {
      throw new Error(`connect failed for ${TOKEN}`);
    }) as unknown as typeof fetch;
    expect(String(((await fetchClaudeUsage(TOKEN, broken).catch((e: unknown) => e)) as Error).message)).not.toContain(TOKEN);
  });
});

describe("the Claude app's usage record", () => {
  it('takes the newest sample', () => {
    const text = JSON.stringify({ version: 2, samples: [{ t: 2, org: 'o', u: { fh: 10, sd: 20 } }, { t: 5, org: 'o', u: { sd: 22 } }, { t: 3, u: { fh: 1, sd: 1 } }] });
    expect(parseClaudeAppUsage(text)).toEqual({ observedAt: 5, limits: [{ kind: 'weekly_all', label: 'Week', percent: 22 }] });
    expect(parseClaudeAppUsage('{"samples":[]}')).toBeUndefined();
    expect(parseClaudeAppUsage('nope')).toBeUndefined();
  });
});

const codexLine = (timestamp: string, limits: Record<string, unknown>): string => JSON.stringify({ timestamp, type: 'event_msg', payload: { type: 'token_count', info: {}, rate_limits: limits } });

describe('Codex usage', () => {
  it('reads both windows, with reset times in either form', () => {
    const line = codexLine('2026-11-15T16:34:37.168Z', {
      primary: { used_percent: 100, window_minutes: 300, resets_at: 1794766367 },
      secondary: { used_percent: 62, window_minutes: 10080, resets_in_seconds: 3600 },
      plan_type: 'plus',
    });
    expect(parseCodexRateLimits(line)).toEqual({
      observedAt: Date.parse('2026-11-15T16:34:37.168Z'),
      plan: 'Plus',
      limits: [
        { kind: 'session', label: '5 hours', percent: 100, resetsAt: 1794766367000 },
        { kind: 'weekly_all', label: 'Week', percent: 62, resetsAt: Date.parse('2026-11-15T16:34:37.168Z') + 3_600_000 },
      ],
    });
  });

  it('ignores other lines and broken ones, and finds the last limits line in a block', () => {
    expect(parseCodexRateLimits('{"type":"event_msg","payload":{"type":"agent_message"}}')).toBeUndefined();
    expect(parseCodexRateLimits('{"rate_limits": broken')).toBeUndefined();
    expect(parseCodexRateLimits(codexLine('not a date', { primary: { used_percent: 1 } }))).toBeUndefined();
    const text = [codexLine('2026-11-15T10:00:00Z', { primary: { used_percent: 5, window_minutes: 300 } }), '{"other":1}', codexLine('2026-11-15T11:00:00Z', { primary: { used_percent: 9, window_minutes: 300 } }), ''].join('\n');
    expect(latestInText(text)?.limits[0]?.percent).toBe(9);
  });

  it('finds the newest numbers across recent session files', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-codex-usage-'));
    const day = (d: string): string => {
      const dir = path.join(home, 'sessions', '2026', '11', d);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    fs.writeFileSync(path.join(day('14'), 'rollout-a.jsonl'), `${codexLine('2026-11-14T09:00:00Z', { primary: { used_percent: 30, window_minutes: 300 } })}\n`);
    fs.writeFileSync(path.join(day('15'), 'rollout-b.jsonl'), `${codexLine('2026-11-15T09:00:00Z', { primary: { used_percent: 45, window_minutes: 300 } })}\n`);
    fs.writeFileSync(path.join(day('15'), 'rollout-c.jsonl'), '{"no":"limits"}\n');
    const reader = new CodexUsageReader(home);
    expect(reader.read()?.limits[0]?.percent).toBe(45);
    fs.appendFileSync(path.join(day('15'), 'rollout-b.jsonl'), `${codexLine('2026-11-15T10:00:00Z', { primary: { used_percent: 50, window_minutes: 300 } })}\n`);
    expect(reader.read()?.limits[0]?.percent).toBe(50);
    expect(new CodexUsageReader(path.join(home, 'missing')).read()).toBeUndefined();
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe('turning plan usage on', () => {
  it('is off unless AGENT_WIDGET_PLAN_USAGE is set to a clear yes', () => {
    expect(planUsageEnabled({})).toBe(false);
    for (const value of ['', '0', 'false', 'off', 'no', 'maybe', '11']) expect(planUsageEnabled({ AGENT_WIDGET_PLAN_USAGE: value }), value).toBe(false);
    for (const value of ['1', 'true', 'TRUE', 'on', 'Yes', ' 1 ']) expect(planUsageEnabled({ AGENT_WIDGET_PLAN_USAGE: value }), value).toBe(true);
    // Other variables do not count, whatever they say.
    expect(planUsageEnabled({ PLAN_USAGE: '1', AGENT_WIDGET_USAGE: '1' })).toBe(false);
  });
});

describe('the usage monitor', () => {
  let dir: string;
  let credentialsFile: string;
  let appUsageFile: string;
  let logs: string[];
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-usage-'));
    credentialsFile = path.join(dir, 'credentials.json');
    appUsageFile = path.join(dir, 'plan-usage-history.json');
    logs = [];
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const monitor = (fetchImpl: typeof fetch, now = NOW): UsageMonitor =>
    new UsageMonitor({ codexHome: path.join(dir, 'codex'), credentialsFile, appUsageFile, fetchImpl, now: () => now, log: (m) => logs.push(m) });
  const answering = (status: number, body: unknown = ENDPOINT_ANSWER): { fetch: typeof fetch; calls: () => number } => {
    let calls = 0;
    const f = (async () => {
      calls += 1;
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
    return { fetch: f, calls: () => calls };
  };

  it('uses the endpoint when there is a login, and announces the numbers', async () => {
    fs.writeFileSync(credentialsFile, credentials());
    const m = monitor(answering(200).fetch);
    const changes: ProviderUsage[][] = [];
    m.on('change', (usage) => changes.push(usage));
    await m.refreshClaude();
    expect(m.get()).toEqual([{ provider: 'claude', plan: 'Max 20x', source: 'claude-usage-api', observedAt: NOW, limits: parseClaudeUsage(ENDPOINT_ANSWER) }]);
    expect(changes).toHaveLength(1);
    await m.refreshClaude();
    expect(changes).toHaveLength(1);
    expect(logs.join('\n')).not.toContain(TOKEN);
  });

  it("uses the Claude app's record when there is no login or the endpoint fails", async () => {
    fs.writeFileSync(appUsageFile, JSON.stringify({ samples: [{ t: NOW - 60_000, u: { fh: 3, sd: 30 } }] }));
    const noLogin = monitor(answering(200).fetch);
    await noLogin.refreshClaude();
    expect(noLogin.get()[0]).toMatchObject({ source: 'claude-app', observedAt: NOW - 60_000 });

    fs.writeFileSync(credentialsFile, credentials());
    const failing = monitor(answering(500).fetch);
    await failing.refreshClaude();
    expect(failing.get()[0]?.source).toBe('claude-app');
    expect(logs.some((l) => l.includes('HTTP 500'))).toBe(true);
    expect(logs.join('\n')).not.toContain(TOKEN);
  });

  it('keeps newer endpoint numbers over an older app record when the endpoint fails later', async () => {
    fs.writeFileSync(credentialsFile, credentials());
    fs.writeFileSync(appUsageFile, JSON.stringify({ samples: [{ t: NOW - 3_600_000, u: { sd: 10 } }] }));
    let status = 200;
    const f = (async () => new Response(JSON.stringify(ENDPOINT_ANSWER), { status })) as unknown as typeof fetch;
    const m = monitor(f);
    await m.refreshClaude();
    status = 503;
    await m.refreshClaude();
    expect(m.get()[0]).toMatchObject({ source: 'claude-usage-api', limits: [{ percent: 27 }] });
  });

  it('waits a few rounds after "too many requests"', async () => {
    fs.writeFileSync(credentialsFile, credentials());
    const busy = answering(429);
    const m = monitor(busy.fetch);
    await m.refreshClaude();
    for (let i = 0; i < 4; i += 1) await m.refreshClaude();
    expect(busy.calls()).toBe(1);
    await m.refreshClaude();
    expect(busy.calls()).toBe(2);
  });

  it('is part of the hub state', async () => {
    fs.writeFileSync(credentialsFile, credentials());
    const m = monitor(answering(200).fetch);
    await m.refreshClaude();
    const store = new SessionStore();
    const uiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-usage-ui-'));
    const server = new HubServer({ config: { port: 0, token: 'u'.repeat(48) }, store, claude: new ClaudeSource(store, Date.now, dir), version: 'test', uiDir, log: () => undefined, onShutdown: () => undefined, usage: m });
    await server.listen();
    const state = (await (await fetch(`http://127.0.0.1:${server.port()}/api/state`, { headers: { 'x-agent-widget-token': 'u'.repeat(48) } })).json()) as HubState;
    expect(state.usage[0]).toMatchObject({ provider: 'claude', limits: [{ kind: 'weekly_all', percent: 27 }] });
    await server.close();
  });

  it('tells the tray whether plan usage is on, so it can grey out "Show plan usage"', async () => {
    const token = 'u'.repeat(48);
    const statsOf = async (usage?: UsageMonitor): Promise<{ planUsage?: unknown }> => {
      const store = new SessionStore();
      const uiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-usage-ui-'));
      const server = new HubServer({ config: { port: 0, token }, store, claude: new ClaudeSource(store, Date.now, dir), version: 'test', uiDir, log: () => undefined, onShutdown: () => undefined, usage });
      await server.listen();
      const stats = (await (await fetch(`http://127.0.0.1:${server.port()}/api/stats`, { headers: { 'x-agent-widget-token': token } })).json()) as { planUsage?: unknown };
      await server.close();
      return stats;
    };
    expect((await statsOf(monitor(answering(200).fetch))).planUsage).toBe(true);
    expect((await statsOf(undefined)).planUsage).toBe(false);
  });
});

describe('drawing a limit', () => {
  it('counts down the reset, and shows the weekday and time when it is a day or more away', () => {
    expect(resetText(NOW + 45 * 60_000, NOW)).toBe('in 45 min');
    expect(resetText(NOW + (2 * 60 + 14) * 60_000, NOW)).toBe('in 2 h 14 min');
    expect(resetText(NOW + 3 * 3_600_000, NOW)).toBe('in 3 h');
    const far = NOW + 3.5 * 86_400_000;
    const date = new Date(far);
    expect(resetText(far, NOW)).toBe(`${date.toLocaleDateString('en-GB', { weekday: 'short' })} ${date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`);
  });

  it('turns coral near and at the limit, and treats a passed reset as started over', () => {
    expect(limitView({ kind: 'weekly_all', label: 'Week', percent: 27.4, resetsAt: NOW + 3_600_000 }, NOW)).toMatchObject({ percent: 27, fill: 27, tone: 'normal', reset: 'in 1 h' });
    expect(limitView({ kind: 'session', label: '5 hours', percent: 85 }, NOW)).toMatchObject({ tone: 'high', reset: '' });
    expect(limitView({ kind: 'session', label: '5 hours', percent: 40, severity: 'warning' }, NOW).tone).toBe('high');
    expect(limitView({ kind: 'session', label: '5 hours', percent: 104 }, NOW)).toMatchObject({ tone: 'full', fill: 100, percent: 104 });
    expect(limitView({ kind: 'session', label: '5 hours', percent: 100, resetsAt: NOW - 1 }, NOW)).toMatchObject({ percent: 0, tone: 'normal', reset: 'started over' });
  });

  it('says how old the numbers are when that matters', () => {
    const base = { provider: 'claude' as const, limits: [], observedAt: NOW - 2 * 60_000 };
    expect(freshness({ ...base, source: 'claude-usage-api' }, NOW)).toBe('');
    expect(freshness({ ...base, source: 'claude-usage-api', observedAt: NOW - 30 * 60_000 }, NOW)).toBe('as of 30 min ago');
    expect(freshness({ ...base, source: 'claude-app' }, NOW)).toBe('from the Claude app, 2 min ago');
    expect(freshness({ ...base, provider: 'codex', source: 'codex-sessions', observedAt: NOW - 6 * 86_400_000 }, NOW)).toBe('as of the last task, 6 days ago');
  });
});
