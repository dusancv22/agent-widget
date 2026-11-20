// Starts the desktop widget and returns straight away, so the terminal is free and the
// widget keeps running after the terminal is closed.
//
//   node scripts/start-widget.mjs            start in the background (what `npm run widget` does)
//   node scripts/start-widget.mjs --attach   stay attached and print the widget's output
//
// Terminals inside VS Code (and any shell started from a VS Code extension) carry
// ELECTRON_RUN_AS_NODE=1, which would make Electron run as plain Node and show no window.
// The variable is removed here so the widget starts the same way from every terminal.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const attach = process.argv.includes('--attach');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(String(electron), [root], {
  cwd: root,
  env,
  detached: !attach,
  stdio: attach ? 'inherit' : 'ignore',
  windowsHide: false,
});

if (attach) {
  child.on('exit', (code) => process.exit(code ?? 0));
} else {
  child.unref();
  console.log('Agent Widget started. Look for it in the top-right corner of your screen and in the tray.');
}
