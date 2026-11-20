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
