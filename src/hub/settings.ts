import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { HubSettings } from '../shared/types';
import { hubHome } from './config';

/** Everything is off until the user turns it on. */
export const DEFAULT_SETTINGS: HubSettings = { answerPrompts: false };

export function settingsPath(): string {
  return path.join(hubHome(), 'settings.json');
}

/** Reads settings text. Unknown keys and values of the wrong type are ignored. Never throws. */
export function parseSettings(text: string): HubSettings {
  try {
    const data: unknown = JSON.parse(text);
    const answerPrompts = (data as { answerPrompts?: unknown } | null)?.answerPrompts;
    return { answerPrompts: typeof answerPrompts === 'boolean' ? answerPrompts : DEFAULT_SETTINGS.answerPrompts };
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
    const answerPrompts = (patch as { answerPrompts?: unknown } | null)?.answerPrompts;
    const next: HubSettings = { answerPrompts: typeof answerPrompts === 'boolean' ? answerPrompts : this.current.answerPrompts };
    if (next.answerPrompts === this.current.answerPrompts) return this.get();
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
