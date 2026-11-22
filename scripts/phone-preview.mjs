// Development aid: saves a picture of the hub's page the way a phone shows it, so the phone
// layout can be checked without a phone. It opens the page in its own hidden Electron window
// with a phone's screen size, touch input and a mobile browser identity, and with no desktop
// bridge, exactly as the page runs in a phone's browser. The running widget is not touched.
//
//   node scripts/phone-preview.mjs <output.png> [query] [--size 390x844]
//
// `query` picks the view, for example `open=<session id>`. Needs a running hub.
// Started with Node, this script starts Electron on itself (shells from VS Code carry
// ELECTRON_RUN_AS_NODE, which is removed first).
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';

const self = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(self), '..');

if (!process.versions.electron) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(String(electron), [self, ...process.argv.slice(2)], { cwd: root, env, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}

// Electron passes its own arguments first; ours follow this script's path.
const args = process.argv.slice(process.argv.indexOf(self) + 1);
const sizeAt = args.indexOf('--size');
const [width, height] = (sizeAt >= 0 ? args.splice(sizeAt, 2)[1] : '390x844').split('x').map(Number);
const [output, query] = args;
if (!output) {
  console.error('Usage: node scripts/phone-preview.mjs <output.png> [query] [--size 390x844]');
  process.exit(1);
}

const require = createRequire(import.meta.url);
const { loadConfig, hubUrl, TOKEN_COOKIE } = require(path.join(root, 'dist', 'hub', 'config.js'));
const config = loadConfig();
const base = hubUrl(config);
const { app, BrowserWindow, session } = electron;
const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';

async function capture() {
  // The phone will sign in differently (through the tunnel's login). For a local preview the
  // hub's own cookie stands in for that.
  console.log('setting cookie');
  await session.defaultSession.cookies.set({ url: base, name: TOKEN_COOKIE, value: config.token, httpOnly: true, sameSite: 'strict' });
  // Shown, but placed far off-screen: a hidden window may never draw a frame to capture.
  const win = new BrowserWindow({ show: false, x: -20000, y: -20000, width, height, useContentSize: true, frame: false, skipTaskbar: true, focusable: false, webPreferences: { sandbox: true, backgroundThrottling: false } });
  win.showInactive();
  // The emulation commands only take effect on a page, so start from an empty one.
  await win.loadURL('about:blank');
  const cdp = win.webContents.debugger;
  cdp.attach('1.3');
  await cdp.sendCommand('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: true });
  await cdp.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await cdp.sendCommand('Emulation.setUserAgentOverride', { userAgent: MOBILE_UA, platform: 'Android' });
  console.log('loading');
  await win.loadURL(`${base}/${query ? `?${query}` : ''}`);
  console.log('loaded');
  // Give the event stream time to deliver the snapshot and the page time to draw it.
  await new Promise((resolve) => setTimeout(resolve, 2500));
  console.log('capturing');
  const { data } = await cdp.sendCommand('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.resolve(output), Buffer.from(data, 'base64'));
  console.log(`saved ${path.resolve(output)} (${width}x${height})`);
}

// Not a top-level await: Electron fires `ready` only after an ES module entry has loaded.
app.whenReady().then(capture).then(
  () => app.exit(0),
  (error) => {
    console.error(error);
    app.exit(1);
  },
);
