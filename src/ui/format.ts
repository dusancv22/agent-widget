import type { AgentSession, Host } from '../shared/types';

/** Name of the program that hosts a session, as the user knows it. */
export function hostLabel(host: Host): string {
  switch (host) {
    case 'vscode':
      return 'VS Code';
    case 'desktop':
      return 'Claude app';
    case 'terminal':
      return 'terminal';
    case 'sdk':
      return 'script';
    case 'widget':
      return 'Agent Widget';
    case 'codex-desktop':
      return 'Codex app';
    case 'codex-vscode':
      return 'Codex in VS Code';
    case 'codex-cli':
      return 'Codex CLI';
    default:
      return 'unknown app';
  }
}

/** "Rhino Frame in VS Code" */
export function whereLabel(session: AgentSession): string {
  return `${session.project} in ${hostLabel(session.host)}`;
}

/**
 * Short name of a model id, the way people say it: `claude-opus-5-5` gives "Opus 5.5",
 * `claude-3-5-sonnet-20241022` gives "Sonnet 3.5" and `gpt-5.1-codex-max` gives
 * "GPT-5.1 Codex Max". An id that matches none of these patterns is returned unchanged.
 */
export function modelName(id: string): string {
  const bare = id
    .replace(/^(?:[a-z]{2,4}\.)?anthropic[./]/i, '') // Bedrock region prefix, or a router's vendor prefix
    .replace(/-v\d+(?::\d+)?$/i, '') // Bedrock version suffix
    .replace(/\[[^\]]*\]$/, '') // context-window variant such as [1m]
    .replace(/[-@]\d{8}$/, ''); // release date
  const claude = /^claude-(.+)$/i.exec(bare);
  if (claude?.[1]) {
    // Newer ids put the family first (opus-5-5), older ones the version first (3-5-sonnet).
    const parts = claude[1].split('-');
    const words = parts.filter((p) => /^[a-z]+$/i.test(p));
    const numbers = parts.filter((p) => /^\d+$/.test(p));
    if (words.length > 0 && words.length + numbers.length === parts.length) {
      return [words.map(capitalise).join(' '), numbers.join('.')].filter(Boolean).join(' ');
    }
    return id;
  }
  const gpt = /^gpt-([\w.]+)((?:-[a-z0-9]+)*)$/i.exec(bare);
  if (gpt?.[1]) {
    const rest = (gpt[2] ?? '').split('-').filter(Boolean).map(capitalise);
    return [`GPT-${gpt[1]}`, ...rest].join(' ');
  }
  return id;
}

const EFFORT_NAMES: Record<string, string> = {
  none: 'No reasoning',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

/** Name of a reasoning effort level: `xhigh` gives "Extra high". */
export function effortName(effort: string): string {
  return EFFORT_NAMES[effort.toLowerCase()] ?? capitalise(effort);
}

/** "Opus 5.5 · Extra high", or undefined while no reply has been seen. */
export function modelLabel(session: Pick<AgentSession, 'model' | 'effort'>): string | undefined {
  if (!session.model) return undefined;
  const name = modelName(session.model);
  return session.effort ? `${name} · ${effortName(session.effort)}` : name;
}

/** The exact id and effort, for a tooltip: "claude-opus-5-5, effort xhigh". */
export function modelTooltip(session: Pick<AgentSession, 'model' | 'effort'>): string | undefined {
  if (!session.model) return undefined;
  return session.effort ? `${session.model}, effort ${session.effort}` : session.model;
}

function capitalise(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** Rough duration such as "just now", "4 min" or "2 h". */
export function since(from: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - from) / 1000));
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return `${hours} h`;
}

/** "Finished 3 min ago, your turn": shown for a finished agent the user has not looked at yet. */
export function yourTurnLabel(session: AgentSession, now: number): string {
  const ago = since(session.statusSince, now);
  return `Finished ${ago === 'just now' ? ago : `${ago} ago`}, your turn`;
}

/** The short status phrase shown in place of the activity when the agent is blocked. */
export function attentionLabel(session: AgentSession): string | undefined {
  if (session.status === 'needs_permission') return 'Needs your permission';
  if (session.status === 'asking') return 'Has a question for you';
  return undefined;
}

/** Stable small number from a string, used to pick a shape and colour per session. */
export function hash(text: string): number {
  let value = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    value ^= text.charCodeAt(i);
    value = Math.imul(value, 16777619);
  }
  return value >>> 0;
}
