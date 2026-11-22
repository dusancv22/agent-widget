// Opens the hub's page in a phone-sized window on the desktop, live and clickable, so the phone
// version can be tried before the phone can reach the hub. The page runs as it does in a phone's
// browser: a phone's screen size, touch input, a mobile browser identity, and no desktop bridge.
// Close the window to end it. The widget keeps running.
//
//   npm run phone                  (node scripts/phone-window.mjs)
//   node scripts/phone-window.mjs --size 412x915
//
// Needs a running hub. Started with Node, this script starts Electron on itself (shells from
// VS Code carry ELECTRON_RUN_AS_NODE, which is removed first).
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';

const self = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(self), '..');

if (!process.versions.electron) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  // Detached, so the terminal is free and the window stays until it is closed.
  const child = spawn(String(electron), [self, ...process.argv.slice(2)], { cwd: root, env, detached: true, stdio: 'ignore' });
  child.unref();
  console.log('Phone preview opened. Close its window when done.');
  process.exit(0);
}

const args = process.argv.slice(process.argv.indexOf(self) + 1);
const sizeAt = args.indexOf('--size');
const [width, height] = (sizeAt >= 0 ? args[sizeAt + 1] : '390x844').split('x').map(Number);

const require = createRequire(import.meta.url);
const { loadConfig, hubUrl, TOKEN_COOKIE } = require(path.join(root, 'dist', 'hub', 'config.js'));
const config = loadConfig();
const base = hubUrl(config);
const { app, BrowserWindow, session, nativeImage } = electron;
const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';

async function open() {
  // The phone will sign in through the tunnel's login. Locally the hub's own cookie stands in for it.
  await session.defaultSession.cookies.set({ url: base, name: TOKEN_COOKIE, value: config.token, httpOnly: true, sameSite: 'strict' });
  const win = new BrowserWindow({
    width,
    height,
    useContentSize: true,
    resizable: false,
    maximizable: false,
    title: 'Phone preview',
    icon: nativeImage.createFromPath(path.join(root, 'assets', 'icon.png')),
    autoHideMenuBar: true,
    webPreferences: { sandbox: true },
  });
  win.setMenu(null);
  // Keep our own title: the page's title is "Agent Widget", which is the widget window's name.
  win.on('page-title-updated', (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`${base}/`)) event.preventDefault();
  });

  // The emulation commands only take effect on a page, so start from an empty one.
  await win.loadURL('about:blank');
  const cdp = win.webContents.debugger;
  cdp.attach('1.3');
  await cdp.sendCommand('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: true });
  await cdp.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await cdp.sendCommand('Emulation.setUserAgentOverride', { userAgent: MOBILE_UA, platform: 'Android' });
  await win.loadURL(`${base}/`);
}

app.on('window-all-closed', () => app.quit());
// Not a top-level await: Electron fires `ready` only after an ES module entry has loaded.
app.whenReady().then(open).catch((error) => {
  console.error(error);
  app.exit(1);
});
