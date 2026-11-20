import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HOOK_EVENTS,
  hooksStatus,
  installHooks,
  isWidgetHandler,
  uninstallHooks,
  withWidgetHooks,
  withoutWidgetHooks,
  type ClaudeSettings,
} from '../src/hub/claude/hooks-installer';

const CONFIG = { port: 47615, token: 'a'.repeat(48) };

/** Settings shaped like a real user file: other keys plus hooks owned by other tools. */
const EXISTING: ClaudeSettings = {
  model: 'opus',
  hooks: {
    PreToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command: 'py check.py' }] }],
    Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'py reindex.py', timeout: 10 }] }],
  },
};

describe('withWidgetHooks', () => {
  it('adds one HTTP hook per event and keeps existing hooks', () => {
    const result = withWidgetHooks(EXISTING, CONFIG);
    expect(Object.keys(result.hooks ?? {}).sort()).toEqual([...HOOK_EVENTS].sort());
    expect(result.hooks?.PreToolUse).toHaveLength(2);
    expect(result.hooks?.PreToolUse?.[0]).toEqual(EXISTING.hooks?.PreToolUse?.[0]);
    expect(result.hooks?.SessionStart?.[0]?.hooks?.[0]).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:47615/hooks/claude',
      timeout: 5,
      headers: { 'x-agent-widget-token': CONFIG.token },
    });
    expect(result.model).toBe('opus');
  });

  it('does not duplicate hooks when run twice, and refreshes an old token', () => {
    const once = withWidgetHooks(EXISTING, CONFIG);
    expect(withWidgetHooks(once, CONFIG)).toEqual(once);
    const rotated = withWidgetHooks(once, { ...CONFIG, token: 'b'.repeat(48) });
    expect(rotated.hooks?.Stop).toHaveLength(2);
    expect(JSON.stringify(rotated)).not.toContain(CONFIG.token);
  });

  it('does not modify its input', () => {
    const copy = structuredClone(EXISTING);
    withWidgetHooks(EXISTING, CONFIG);
    expect(EXISTING).toEqual(copy);
  });
});

describe('withoutWidgetHooks', () => {
  it('restores the settings exactly as they were before installing', () => {
    expect(withoutWidgetHooks(withWidgetHooks(EXISTING, CONFIG))).toEqual(EXISTING);
  });

  it('removes the hooks key when nothing else is left', () => {
    expect(withoutWidgetHooks(withWidgetHooks({ model: 'opus' }, CONFIG))).toEqual({ model: 'opus' });
  });

  it('keeps other handlers that share a group with ours', () => {
    const mixed: ClaudeSettings = {
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'x' }, { type: 'http', url: 'http://127.0.0.1:47615/hooks/claude', headers: { 'x-agent-widget-token': 't' } }] }],
      },
    };
    expect(withoutWidgetHooks(mixed).hooks?.Stop).toEqual([{ hooks: [{ type: 'command', command: 'x' }] }]);
  });

  it('does not touch HTTP hooks that belong to something else', () => {
    expect(isWidgetHandler({ type: 'http', url: 'http://127.0.0.1:8080/hooks/pre-tool-use' })).toBe(false);
    expect(isWidgetHandler({ type: 'http', url: 'https://example.com/hooks/claude' })).toBe(false);
    expect(isWidgetHandler({ type: 'command', command: 'curl http://127.0.0.1:47615/hooks/claude' })).toBe(false);
  });
});

describe('hooksStatus', () => {
  it('reports missing, installed and stale hooks', () => {
    expect(hooksStatus(EXISTING, CONFIG)).toEqual({ installed: [], missing: [...HOOK_EVENTS], stale: false });
    const installed = withWidgetHooks(EXISTING, CONFIG);
    expect(hooksStatus(installed, CONFIG)).toEqual({ installed: [...HOOK_EVENTS], missing: [], stale: false });
    expect(hooksStatus(installed, { ...CONFIG, port: 5000 }).stale).toBe(true);
  });
});

describe('installHooks and uninstallHooks on disk', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-hooks-'));
    file = path.join(dir, 'settings.json');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const backups = (): string[] => fs.readdirSync(dir).filter((n) => n.includes('.agent-widget-backup-'));

  it('backs up the previous file, writes valid JSON and is idempotent', () => {
    const original = `${JSON.stringify(EXISTING, null, 2)}\n`;
    fs.writeFileSync(file, original);

    const first = installHooks(file, CONFIG);
    expect(first.changed).toBe(true);
    expect(fs.readFileSync(first.backupPath as string, 'utf8')).toBe(original);
    expect(hooksStatus(JSON.parse(fs.readFileSync(file, 'utf8')) as ClaudeSettings, CONFIG).missing).toEqual([]);

    expect(installHooks(file, CONFIG)).toEqual({ changed: false });
    expect(backups()).toHaveLength(1);
  });

  it('uninstall puts the original content back', () => {
    const original = `${JSON.stringify(EXISTING, null, 2)}\n`;
    fs.writeFileSync(file, original);
    installHooks(file, CONFIG);
    expect(uninstallHooks(file).changed).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    expect(uninstallHooks(file)).toEqual({ changed: false });
  });

  it('creates the file when there is none, without a backup', () => {
    const result = installHooks(file, CONFIG);
    expect(result).toEqual({ changed: true, backupPath: undefined });
    expect(fs.existsSync(file)).toBe(true);
  });

  it('refuses to touch a file that is not valid JSON', () => {
    fs.writeFileSync(file, '{ "model": ');
    expect(() => installHooks(file, CONFIG)).toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe('{ "model": ');
    expect(backups()).toHaveLength(0);
  });
});
