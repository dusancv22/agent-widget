import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { HubSettings } from '../shared/types';
import { hubHome } from './config';

/**
 * Answering is off until the user turns it on. The usage strip is shown by default: it only
 * has numbers when the user turned plan usage on with `AGENT_WIDGET_PLAN_USAGE`.
 */
export const DEFAULT_SETTINGS: HubSettings = { answerPrompts: false, showUsage: true };

/** The settings' names. Every setting is a yes or no. */
const KEYS = ['answerPrompts', 'showUsage'] as const satisfies readonly (keyof HubSettings)[];

/** Takes each known setting from `data` when it is a boolean there, and from `base` otherwise. Pure. */
function merge(base: HubSettings, data: unknown): HubSettings {
  const next = { ...base };
  if (typeof data !== 'object' || data === null) return next;
  for (const key of KEYS) {
    const value = (data as Record<string, unknown>)[key];
    if (typeof value === 'boolean') next[key] = value;
  }
  return next;
}

export function settingsPath(): string {
  return path.join(hubHome(), 'settings.json');
}

/** Reads settings text. Unknown keys and values of the wrong type are ignored. Never throws. */
export function parseSettings(text: string): HubSettings {
  try {
    return merge(DEFAULT_SETTINGS, JSON.parse(text));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/**
 * The user's settings, kept in `~/.agent-widget/settings.json` and announced on change.
 * Without a file path it only keeps them in memory (used by tests).
 */
export class SettingsStore extends EventEmitter<{ change: [settings: HubSettings] }> {
  private current: HubSettings;

  constructor(private readonly file?: string) {
    super();
    let text: string | undefined;
    try {
      text = file ? fs.readFileSync(file, 'utf8') : undefined;
    } catch {
      text = undefined;
    }
    this.current = text === undefined ? { ...DEFAULT_SETTINGS } : parseSettings(text);
  }

  get(): HubSettings {
    return { ...this.current };
  }

  /** Changes some settings. Values of the wrong type are ignored. Returns the new settings. */
  update(patch: unknown): HubSettings {
    const next = merge(this.current, patch);
    if (KEYS.every((key) => next[key] === this.current[key])) return this.get();
    this.current = next;
    if (this.file) {
      const temp = `${this.file}.tmp-${process.pid}`;
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`);
      fs.renameSync(temp, this.file);
    }
    this.emit('change', this.get());
    return this.get();
  }
}
