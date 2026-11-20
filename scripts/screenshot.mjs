// Development aid: starts the widget, saves a picture of it and quits.
// The widget must not already be running (only one copy runs at a time).
//
//   node scripts/screenshot.mjs <output.png> [query]
//
// `query` picks the view, for example `open=<session id>` or `view=strip`.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [output, query] = process.argv.slice(2);
if (!output) {
  console.error('Usage: node scripts/screenshot.mjs <output.png> [query]');
  process.exit(1);
}

const env = { ...process.env, AGENT_WIDGET_SCREENSHOT: path.resolve(output), AGENT_WIDGET_SCREENSHOT_EXIT: '1' };
if (query) env.AGENT_WIDGET_QUERY = query;
delete env.ELECTRON_RUN_AS_NODE;

const result = spawnSync(String(electron), [root], { cwd: root, env, stdio: 'inherit' });
process.exit(result.status ?? 1);
