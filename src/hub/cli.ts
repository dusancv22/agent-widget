import { claudeSettingsPath, HOOK_EVENTS, hooksStatus, installHooks, readSettings, uninstallHooks } from './claude/hooks-installer';
import { TOKEN_HEADER, hubUrl, loadConfig } from './config';

/**
 * Small command-line tool for managing the hub and its Claude Code hooks.
 *
 *   node dist/hub/cli.js install-hooks     add the widget's hooks to ~/.claude/settings.json
 *   node dist/hub/cli.js uninstall-hooks   remove them again
 *   node dist/hub/cli.js hooks-status      show which hooks are installed
 *   node dist/hub/cli.js status            show whether the hub is running and receiving events
 *   node dist/hub/cli.js stop              stop the hub
 *
 * The same commands are available as npm scripts (see package.json).
 */
async function main(): Promise<number> {
  const command = process.argv[2];
  const config = loadConfig();
  const settingsPath = process.env.AGENT_WIDGET_CLAUDE_SETTINGS ?? claudeSettingsPath();

  switch (command) {
    case 'install-hooks': {
      const result = installHooks(settingsPath, config);
      if (!result.changed) {
        console.log(`Hooks are already installed in ${settingsPath}. Nothing changed.`);
      } else {
        console.log(`Installed ${HOOK_EVENTS.length} hooks in ${settingsPath}`);
        if (result.backupPath) console.log(`Previous settings saved to ${result.backupPath}`);
        console.log('Claude Code picks the change up by itself. Chats that are already open may need a new message first.');
      }
      return 0;
    }

    case 'uninstall-hooks': {
      const result = uninstallHooks(settingsPath);
      if (!result.changed) {
        console.log(`No widget hooks found in ${settingsPath}. Nothing changed.`);
      } else {
        console.log(`Removed the widget's hooks from ${settingsPath}`);
        if (result.backupPath) console.log(`Previous settings saved to ${result.backupPath}`);
      }
      return 0;
    }

    case 'hooks-status': {
      const status = hooksStatus(readSettings(settingsPath).settings, config);
      console.log(`Settings file: ${settingsPath}`);
      console.log(`Installed (${status.installed.length}/${HOOK_EVENTS.length}): ${status.installed.join(', ') || 'none'}`);
      if (status.missing.length > 0) console.log(`Missing: ${status.missing.join(', ')}`);
      if (status.stale) console.log('Some hooks are from an older version (port, token or timeout). Run install-hooks to refresh them.');
      return status.missing.length === 0 ? 0 : 1;
    }

    case 'status': {
      try {
        const health = (await (await fetch(`${hubUrl(config)}/api/health`, { signal: AbortSignal.timeout(2000) })).json()) as Record<string, unknown>;
        const statsResponse = await fetch(`${hubUrl(config)}/api/stats`, { headers: { [TOKEN_HEADER]: config.token }, signal: AbortSignal.timeout(2000) });
        console.log(`Hub ${String(health.version)} is running on ${hubUrl(config)} (pid ${String(health.pid)})`);
        if (!statsResponse.ok) {
          console.log(`It refused this token (HTTP ${statsResponse.status}). The process on that port may be a hub started with a different config.`);
          return 1;
        }
        console.log(JSON.stringify(await statsResponse.json(), null, 2));
        return 0;
      } catch {
        console.log(`Hub is not running on ${hubUrl(config)}`);
        return 1;
      }
    }

    case 'stop': {
      try {
        const response = await fetch(`${hubUrl(config)}/api/shutdown`, {
          method: 'POST',
          headers: { [TOKEN_HEADER]: config.token },
          signal: AbortSignal.timeout(2000),
        });
        if (!response.ok) {
          console.log(`The hub refused to stop (HTTP ${response.status}).`);
          return 1;
        }
        console.log('Hub stopped.');
      } catch {
        console.log('Hub was not running.');
      }
      return 0;
    }

    default:
      console.log('Usage: node dist/hub/cli.js <install-hooks | uninstall-hooks | hooks-status | status | stop>');
      return command ? 1 : 0;
  }
}

// Set the exit code and let Node finish by itself. Calling process.exit() right after a
// network request trips an assertion inside Node on Windows.
main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
