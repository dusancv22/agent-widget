import { EventEmitter } from 'node:events';
import type { ProviderUsage } from '../../shared/types';
import { UsageRequestError, claudeAppUsagePath, claudeCredentialsPath, fetchClaudeUsage, readClaudeAppUsage, readClaudeLogin } from './claude';
import { CodexUsageReader } from './codex';

/** How often Claude's usage endpoint is asked. `/usage` in Claude Code asks about as often. */
export const CLAUDE_EVERY_MS = 3 * 60 * 1000;
/** How often Codex's session files are looked at. Unchanged files are not read again. */
export const CODEX_EVERY_MS = 60 * 1000;
/** Polls skipped after the endpoint answered "too many requests". */
const SKIP_AFTER_429 = 4;
/** The environment variable that turns plan usage on. */
export const PLAN_USAGE_ENV = 'AGENT_WIDGET_PLAN_USAGE';

/**
 * Whether the user turned plan usage on: `AGENT_WIDGET_PLAN_USAGE` set to 1, true, on or yes.
 * Off otherwise, because it reads Claude Code's stored login token and sends it to an
 * unpublished Anthropic address, which the user should choose knowingly. Pure.
 */
export function planUsageEnabled(env: NodeJS.ProcessEnv): boolean {
  return /^(1|true|on|yes)$/i.test((env[PLAN_USAGE_ENV] ?? '').trim());
}

export interface UsageMonitorOptions {
  codexHome: string;
  credentialsFile?: string;
  appUsageFile?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (message: string) => void;
  claudeEveryMs?: number;
  codexEveryMs?: number;
}

/**
 * Keeps the latest plan usage of Claude and Codex and announces changes.
 *
 * Claude: the usage endpoint first, with Claude Code's login token. When that is not
 * possible (no token, expired token, an error), the Claude app's own record is used if it
 * is newer than the last endpoint answer. When neither is available, the last numbers stay,
 * with their time, so screens can show how old they are.
 *
 * Codex: the newest `token_count` line in its session files.
 */
export class UsageMonitor extends EventEmitter<{ change: [ProviderUsage[]] }> {
  private claude: ProviderUsage | undefined;
  private codex: ProviderUsage | undefined;
  private readonly codexReader: CodexUsageReader;
  private readonly timers: NodeJS.Timeout[] = [];
  private claudeBusy = false;
  private claudeSkip = 0;
  private lastClaudeNote = '';
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(private readonly options: UsageMonitorOptions) {
    super();
    this.codexReader = new CodexUsageReader(options.codexHome);
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => undefined);
  }

  /** Reads both providers now, then keeps reading them on their schedules. */
  start(): void {
    void this.refreshClaude();
    this.refreshCodex();
    const claude = setInterval(() => void this.refreshClaude(), this.options.claudeEveryMs ?? CLAUDE_EVERY_MS);
    const codex = setInterval(() => this.refreshCodex(), this.options.codexEveryMs ?? CODEX_EVERY_MS);
    claude.unref();
    codex.unref();
    this.timers.push(claude, codex);
  }

  /** The providers whose numbers are known, Claude first. */
  get(): ProviderUsage[] {
    return [this.claude, this.codex].filter((usage): usage is ProviderUsage => usage !== undefined);
  }

  dispose(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers.length = 0;
  }

  /** Reads Claude's usage once. Never throws. */
  async refreshClaude(): Promise<void> {
    if (this.claudeBusy) return;
    if (this.claudeSkip > 0) {
      this.claudeSkip -= 1;
      return;
    }
    this.claudeBusy = true;
    try {
      const login = readClaudeLogin(this.now(), this.options.credentialsFile ?? claudeCredentialsPath());
      let next: ProviderUsage | undefined;
      let note: string;
      if (login) {
        try {
          const limits = await fetchClaudeUsage(login.token, this.options.fetchImpl);
          next = { provider: 'claude', plan: login.plan, limits, source: 'claude-usage-api', observedAt: this.now() };
          note = 'read from the usage endpoint';
        } catch (error) {
          if (error instanceof UsageRequestError && error.status === 429) this.claudeSkip = SKIP_AFTER_429;
          // The message never holds the token (see UsageRequestError).
          note = `the usage endpoint failed (${error instanceof Error ? error.message : 'error'})`;
        }
      } else {
        note = 'no current Claude login to ask the usage endpoint with';
      }

      if (!next) {
        const app = readClaudeAppUsage(this.options.appUsageFile ?? claudeAppUsagePath());
        if (app && (!this.claude || app.observedAt > this.claude.observedAt)) {
          next = { provider: 'claude', plan: login?.plan ?? this.claude?.plan, limits: app.limits, source: 'claude-app', observedAt: app.observedAt };
          note += "; using the Claude app's record";
        }
      }
      if (note !== this.lastClaudeNote) {
        this.lastClaudeNote = note;
        this.log(`Claude usage: ${note}`);
      }
      if (next) this.set('claude', next);
    } finally {
      this.claudeBusy = false;
    }
  }

  /** Reads Codex's usage once. Never throws. */
  refreshCodex(): void {
    let found;
    try {
      found = this.codexReader.read();
    } catch {
      found = undefined;
    }
    if (found) this.set('codex', { provider: 'codex', plan: found.plan, limits: found.limits, source: 'codex-sessions', observedAt: found.observedAt });
  }

  private set(provider: 'claude' | 'codex', usage: ProviderUsage): void {
    const previous = provider === 'claude' ? this.claude : this.codex;
    if (previous && JSON.stringify(previous) === JSON.stringify(usage)) return;
    if (provider === 'claude') this.claude = usage;
    else this.codex = usage;
    this.emit('change', this.get());
  }
}
