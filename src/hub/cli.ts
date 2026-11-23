import { claudeSettingsPath, HOOK_EVENTS, hooksStatus, installHooks, readSettings, uninstallHooks } from './claude/hooks-installer';
import { TOKEN_HEADER, hubUrl, loadConfig } from './config';
import fs from 'node:fs';
import { DEFAULT_REMOTE_PORT, devicesPath, loadRemoteSettings, remoteSettingsPath, writeRemoteSettings } from './remote/config';

/**
 * Small command-line tool for managing the hub and its Claude Code hooks.
 *
 *   node dist/hub/cli.js install-hooks     add the widget's hooks to ~/.claude/settings.json
 *   node dist/hub/cli.js uninstall-hooks   remove them again
 *   node dist/hub/cli.js hooks-status      show which hooks are installed
 *   node dist/hub/cli.js status            show whether the hub is running and receiving events
 *   node dist/hub/cli.js stop              stop the hub
 *   node dist/hub/cli.js remote-setup --hostname agents.example.com --team yourteam --aud <AUD tag> --email you@example.com [--tunnel-config <cloudflared .yml>] [--port 47616]
 *                                          turn on the phone door (takes effect when the hub restarts)
 *   node dist/hub/cli.js remote-off        turn the phone door off again
 *   node dist/hub/cli.js remote-status     show the phone door's settings
 *   node dist/hub/cli.js devices           list paired phones
 *   node dist/hub/cli.js devices-forget    unpair every phone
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

    case 'remote-setup': {
      const arg = (name: string): string | undefined => {
        const at = process.argv.indexOf(`--${name}`);
        return at > 0 ? process.argv[at + 1] : undefined;
      };
      const team = arg('team');
      // Several accounts can be given, separated by commas.
      const emails = arg('email')?.split(',').map((e) => e.trim()).filter(Boolean);
      const patch: Record<string, unknown> = {
        enabled: true,
        hostname: arg('hostname'),
        // "yourteam" or "yourteam.cloudflareaccess.com" both work.
        teamDomain: team && !team.includes('.') ? `${team}.cloudflareaccess.com` : team,
        audience: arg('aud'),
        allowedEmails: emails,
        port: arg('port') ? Number(arg('port')) : DEFAULT_REMOTE_PORT,
        // cloudflared's config file for the tunnel: the hub then runs the tunnel itself.
        tunnelConfig: arg('tunnel-config'),
      };
      for (const key of Object.keys(patch)) if (patch[key] === undefined) delete patch[key];
      writeRemoteSettings(patch);
      const check = loadRemoteSettings();
      if (!check.settings) {
        console.log(`Saved to ${remoteSettingsPath()}, but the phone door will stay closed: ${check.problem}.`);
        return 1;
      }
      console.log(`Phone door set up for https://${check.settings.hostname} on 127.0.0.1:${check.settings.port}. Restart the hub (npm run hub:stop) to open it.`);
      return 0;
    }

    case 'remote-off': {
      writeRemoteSettings({ enabled: false });
      console.log('Phone door turned off. Restart the hub (npm run hub:stop) to close it.');
      return 0;
    }

    case 'remote-status': {
      const check = loadRemoteSettings();
      if (!check.settings) {
        console.log(`Phone door closed: ${check.problem}.`);
        return 0;
      }
      const s = check.settings;
      console.log(`Phone door: https://${s.hostname} -> 127.0.0.1:${s.port}\nAccess team: ${s.teamDomain}\nAccess application AUD: ${s.audience.slice(0, 8)}…\nAllowed accounts: ${s.allowedEmails.join(', ')}`);
      return 0;
    }

    case 'devices':
    case 'devices-forget': {
      try {
        const forget = command === 'devices-forget';
        const response = await fetch(`${hubUrl(config)}/api/devices${forget ? '/forget-all' : ''}`, {
          method: forget ? 'POST' : 'GET',
          headers: { [TOKEN_HEADER]: config.token },
          signal: AbortSignal.timeout(2000),
        });
        if (!response.ok) {
          console.log(`The hub refused (HTTP ${response.status}).`);
          return 1;
        }
        const body = (await response.json()) as { devices?: Array<{ name: string; email: string; pairedAt: number; lastSeenAt: number; notifications?: boolean }>; count?: number };
        if (forget) {
          console.log(`Unpaired ${body.count ?? 0} phone(s). They must pair again to use the phone door.`);
          return 0;
        }
        const list = body.devices ?? [];
        if (list.length === 0) console.log('No paired phones.');
        for (const d of list) console.log(`${d.name}  ${d.email}  paired ${new Date(d.pairedAt).toLocaleString()}  last used ${new Date(d.lastSeenAt).toLocaleString()}${d.notifications ? '  notifications on' : ''}`);
        return 0;
      } catch {
        if (command === 'devices-forget') {
          // Unpairing must work while the hub is stopped too: then the file is simply removed.
          fs.rmSync(devicesPath(), { force: true });
          console.log(`The hub is not running. Removed ${devicesPath()}: every phone must pair again.`);
          return 0;
        }
        console.log(`Hub is not running on ${hubUrl(config)}`);
        return 1;
      }
    }

    default:
      console.log('Usage: node dist/hub/cli.js <install-hooks | uninstall-hooks | hooks-status | status | stop | remote-setup | remote-off | remote-status | devices | devices-forget>');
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
