import type { ProviderUsage, UsageLimit } from '../shared/types';

/** How full a limit is, for its colour: plenty left, close to the limit, or at it. */
export type UsageTone = 'normal' | 'high' | 'full';

/** Everything the strip draws for one limit. */
export interface LimitView {
  label: string;
  /** Share used as shown: 0 when the window started over after the numbers were taken. */
  percent: number;
  /** Width of the bar's fill, 0 to 100. */
  fill: number;
  tone: UsageTone;
  /** "in 2 h 14 min", "Thu 08:00", "started over", or empty when the reset time is not known. */
  reset: string;
  /** Longer text for the tooltip. */
  title: string;
}

/** Numbers older than this get an "as of" note. */
const FRESH_MS = 10 * 60 * 1000;

/** "in 45 min", "in 2 h 14 min", or the local weekday and time when it is a day or more away. */
export function resetText(at: number, now: number): string {
  const minutes = Math.max(1, Math.round((at - now) / 60_000));
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return rest > 0 ? `in ${hours} h ${rest} min` : `in ${hours} h`;
  const date = new Date(at);
  const day = date.toLocaleDateString('en-GB', { weekday: 'short' });
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return `${day} ${time}`;
}

/** Works out how one limit is drawn at time `now`. Pure. */
export function limitView(limit: UsageLimit, now: number): LimitView {
  // A window whose reset time has passed since the numbers were taken has started over.
  const startedOver = limit.resetsAt !== undefined && limit.resetsAt <= now;
  const percent = startedOver ? 0 : Math.round(limit.percent);
  const severity = limit.severity?.toLowerCase();
  let tone: UsageTone = 'normal';
  if (!startedOver && (percent >= 100 || severity === 'critical')) tone = 'full';
  else if (!startedOver && (percent >= 80 || severity === 'warning')) tone = 'high';
  const reset = startedOver ? 'started over' : limit.resetsAt !== undefined ? resetText(limit.resetsAt, now) : '';
  const title = startedOver
    ? `${limit.label}: this window has started over since the numbers were taken`
    : `${limit.label}: ${percent}% used${limit.resetsAt !== undefined ? `, resets ${reset.startsWith('in ') ? reset : `on ${reset}`}` : ''}`;
  return { label: limit.label, percent, fill: Math.max(0, Math.min(100, percent)), tone, reset, title };
}

/** "Claude" or "Codex". */
export function providerName(usage: ProviderUsage): string {
  return usage.provider === 'claude' ? 'Claude' : 'Codex';
}

/**
 * A short note on how current the numbers are, or empty when they are fresh. Numbers from
 * the Claude app's record always get a note, because they have no reset times and are only
 * written when the app checks. Pure.
 */
export function freshness(usage: ProviderUsage, now: number): string {
  const age = Math.max(0, now - usage.observedAt);
  const ago = ageText(age);
  if (usage.source === 'claude-app') return `from the Claude app, ${ago}`;
  if (age < FRESH_MS) return '';
  return usage.source === 'codex-sessions' ? `as of the last task, ${ago}` : `as of ${ago}`;
}

function ageText(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}
