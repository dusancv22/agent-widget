import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, ipcMain, Menu, nativeImage, powerMonitor, screen, session, shell, Tray } from 'electron';
import { TOKEN_COOKIE, TOKEN_HEADER, hubHome, hubUrl, isOurHub, loadConfig } from '../hub/config';
import { cleanPrefill, isSessionId, openClaudeSessionInVsCode } from './vscode';

/**
 * The desktop shell: a small frameless window that always stays on top and shows the hub's
 * web UI. It holds no state of its own. It starts the hub when it is not running, and does
 * the few things only a desktop program can do (window placement, tray icon, opening VS Code).
 */

const config = loadConfig();
const baseUrl = hubUrl(config);
/** Page to load. AGENT_WIDGET_QUERY (for example `open=<session id>`) picks the starting view. */
const startUrl = `${baseUrl}/${process.env.AGENT_WIDGET_QUERY ? `?${process.env.AGENT_WIDGET_QUERY}` : ''}`;
const windowStateFile = path.join(hubHome(), 'window.json');
const shellLogFile = path.join(hubHome(), 'widget.log');

// Chromium stops drawing a window it believes is covered by other windows. Its guess goes
// wrong for this small always-on-top transparent window, for example while VS Code windows
// are switched or maximized, and a transparent window that is not drawn looks as if it had
// vanished. The widget must always be drawn, so that guess is turned off. Must be set
// before the app is ready.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

/** Gap between the widget and the screen edge on first run. */
const EDGE_GAP = 4;
const MAX_WIDTH = 480;
const HUB_CHECK_MS = 15_000;

/** The window is placed by its top-right corner, so it grows downwards and to the left. */
interface Anchor {
  right: number;
  top: number;
}

let win: BrowserWindow | undefined;
let tray: Tray | undefined;
let anchor: Anchor | undefined;
/** Where the window's corner and the cursor were when the user started dragging the widget. */
let dragBase: { anchor: Anchor; cursor: Electron.Point } | undefined;
let placing = false;
let quitting = false;
let saveTimer: NodeJS.Timeout | undefined;

/**
 * Notes a window event in ~/.agent-widget/widget.log, so a widget that vanished or froze can
 * be explained afterwards. The file is cut back to its last half when it passes 256 KB.
 */
function shellLog(message: string): void {
  try {
    const stat = fs.statSync(shellLogFile, { throwIfNoEntry: false });
    if (stat && stat.size > 256 * 1024) {
      const text = fs.readFileSync(shellLogFile, 'utf8');
      fs.writeFileSync(shellLogFile, text.slice(Math.floor(text.length / 2)));
    }
    fs.appendFileSync(shellLogFile, `${new Date().toISOString()} ${message}
`);
  } catch {
    // Logging must never disturb the widget.
  }
}

/** True when the hub is running. It has to prove it holds the token, so another program on the port does not count. */
function hubIsUp(): Promise<boolean> {
  return isOurHub(baseUrl, config.token, 1200);
}

/** Starts the hub as its own background process, so it keeps running when the widget closes. */
function startHub(): void {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'hub', 'main.js')], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', () => undefined);
  child.unref();
}

async function ensureHub(): Promise<boolean> {
  if (await hubIsUp()) return true;
  startHub();
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (await hubIsUp()) return true;
  }
  return false;
}

function loadAnchor(): Anchor {
  try {
    const saved = JSON.parse(fs.readFileSync(windowStateFile, 'utf8')) as Partial<Anchor>;
    if (typeof saved.right === 'number' && typeof saved.top === 'number') {
      // Ignore a saved position that is no longer on any screen.
      const area = screen.getDisplayNearestPoint({ x: saved.right, y: saved.top }).workArea;
      const onScreen = saved.right > area.x + 40 && saved.right <= area.x + area.width + 20 && saved.top >= area.y - 20 && saved.top < area.y + area.height - 40;
      if (onScreen) return { right: saved.right, top: saved.top };
    }
  } catch {
    // First run, or an unreadable file: use the default corner.
  }
  return defaultAnchor();
}

function defaultAnchor(): Anchor {
  const area = screen.getPrimaryDisplay().workArea;
  return { right: area.x + area.width - EDGE_GAP, top: area.y + EDGE_GAP };
}

function saveAnchorSoon(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(hubHome(), { recursive: true });
      fs.writeFileSync(windowStateFile, JSON.stringify(anchor));
    } catch {
      // Not being able to remember the position is harmless.
    }
  }, 400);
}

/** Sizes the window to the panel, keeping its top-right corner where the user put it. */
function place(width: number, height: number): void {
  if (!win || !anchor) return;
  const area = screen.getDisplayNearestPoint({ x: anchor.right, y: anchor.top }).workArea;
  const w = Math.round(Math.min(Math.max(width, 48), MAX_WIDTH));
  const h = Math.round(Math.min(Math.max(height, 32), area.height));
  const x = Math.round(Math.min(Math.max(anchor.right - w, area.x), area.x + area.width - w));
  const y = Math.round(Math.min(Math.max(anchor.top, area.y), area.y + area.height - h));
  placing = true;
  win.setBounds({ x, y, width: w, height: h });
  setTimeout(() => {
    placing = false;
  }, 150);
}

function showWidget(): void {
  if (!win) return;
  // showInactive never takes keyboard focus away from the program the user is typing in.
  win.showInactive();
  win.setAlwaysOnTop(true, 'screen-saver');
  win.moveTop();
  // Draw it again even if Chromium had stopped, so "show" always shows something.
  win.webContents.invalidate();
  refreshTrayMenu();
}

function hideWidget(): void {
  win?.hide();
  refreshTrayMenu();
}

async function createWindow(): Promise<void> {
  anchor = loadAnchor();
  win = new BrowserWindow({
    width: 368,
    height: 96,
    x: anchor.right - 368,
    y: anchor.top,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    // The widget never takes keyboard focus, so clicking it does not interrupt typing elsewhere.
    // The one exception is typing an answer, see lendKeyboard().
    focusable: false,
    show: false,
    title: 'Agent Widget',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      autoplayPolicy: 'no-user-gesture-required',
      // The widget never has focus but must always show the latest state. Without this,
      // Chromium may treat the window as hidden and skip repaints or slow its timers.
      backgroundThrottling: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setMenu(null);

  // The page may only ever show the hub's own UI.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const stayOnHub = (event: Electron.Event, url: string): void => {
    if (!url.startsWith(`${baseUrl}/`)) event.preventDefault();
  };
  win.webContents.on('will-navigate', stayOnHub);
  win.webContents.on('will-redirect', stayOnHub);

  win.on('moved', () => {
    if (!win || placing) return;
    const bounds = win.getBounds();
    anchor = { right: bounds.x + bounds.width, top: bounds.y };
    saveAnchorSoon();
  });
  // Keyboard focus is only lent while the user types an answer. Clicking anywhere else
  // ends it, and the window goes back to never taking focus.
  win.on('blur', () => releaseKeyboard(false));
  win.on('show', () => shellLog('window shown'));
  win.on('hide', () => shellLog('window hidden'));
  win.on('unresponsive', () => shellLog('page not responding'));
  win.on('responsive', () => shellLog('page responding again'));
  // If the page's process dies, the transparent window would show nothing at all. Load it again.
  win.webContents.on('render-process-gone', (_event, details) => {
    shellLog(`page process gone: ${details.reason} (exit code ${details.exitCode}); reloading`);
    setTimeout(() => void win?.loadURL(startUrl).catch(() => undefined), 1000);
  });
  win.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      hideWidget();
    }
  });

  win.webContents.on('did-fail-load', () => {
    // The hub was not reachable yet: try again shortly.
    setTimeout(() => void win?.loadURL(startUrl).catch(() => undefined), 1500);
  });
  win.once('ready-to-show', showWidget);

  await win.loadURL(startUrl).catch(() => undefined);
  void takeScreenshotIfAsked();
}

/**
 * Development aid: when AGENT_WIDGET_SCREENSHOT is set to a file path, the widget saves a
 * picture of itself there a few seconds after loading. Set AGENT_WIDGET_SCREENSHOT_EXIT=1
 * to quit afterwards.
 */
async function takeScreenshotIfAsked(): Promise<void> {
  const target = process.env.AGENT_WIDGET_SCREENSHOT;
  if (!target || !win) return;
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.AGENT_WIDGET_SCREENSHOT_DELAY ?? 3500)));
  try {
    const image = await win.webContents.capturePage();
    fs.writeFileSync(target, image.toPNG());
  } catch {
    // A failed screenshot must not break the widget.
  }
  if (process.env.AGENT_WIDGET_SCREENSHOT_EXIT === '1') quit(false);
}

/** Last known value of the hub's "answer prompts" setting, shown as a tray checkbox. */
let answerPrompts: boolean | undefined;

/** Reads the hub's settings for the tray menu. Leaves the old value when the hub is not reachable. */
async function refreshSettings(): Promise<void> {
  try {
    const response = await fetch(`${baseUrl}/api/settings`, { headers: { [TOKEN_HEADER]: config.token }, signal: AbortSignal.timeout(1500) });
    if (!response.ok) return;
    const next = ((await response.json()) as { answerPrompts?: unknown }).answerPrompts;
    if (typeof next === 'boolean' && next !== answerPrompts) {
      answerPrompts = next;
      refreshTrayMenu();
    }
  } catch {
    // The hub is restarting. The next check picks the setting up again.
  }
}

/** Set by Windows' lock and unlock events; the idle state reports a locked screen too. */
let screenLocked = false;

/**
 * Tells the hub how long the computer has had no keyboard or mouse input and whether it is
 * locked. The hub keeps phones quiet while the user is here, since the widget already shows and
 * sounds everything. Only these two values are sent. powerMonitor may only be used once the app is ready.
 */
async function reportPresence(lockedNow?: boolean): Promise<void> {
  try {
    const locked = lockedNow ?? (screenLocked || powerMonitor.getSystemIdleState(60) === 'locked');
    await fetch(`${baseUrl}/api/presence`, {
      method: 'POST',
      headers: { [TOKEN_HEADER]: config.token, 'content-type': 'application/json' },
      body: JSON.stringify({ idleSeconds: powerMonitor.getSystemIdleTime(), locked }),
      signal: AbortSignal.timeout(1500),
    });
  } catch {
    // The hub is restarting. Without reports it treats the user as away after a minute.
  }
}

async function setAnswerPrompts(on: boolean): Promise<void> {
  try {
    await fetch(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { [TOKEN_HEADER]: config.token, 'content-type': 'application/json' },
      body: JSON.stringify({ answerPrompts: on }),
      signal: AbortSignal.timeout(1500),
    });
  } catch {
    // Shown as it really is after the next refresh.
  }
  await refreshSettings();
}

function refreshTrayMenu(): void {
  if (!tray) return;
  const visible = win?.isVisible() ?? false;
  const startsWithWindows = app.getLoginItemSettings({ path: process.execPath, args: [app.getAppPath()] }).openAtLogin;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: visible ? 'Hide widget' : 'Show widget', click: () => (visible ? hideWidget() : showWidget()) },
      {
        label: 'Answer prompts and questions from the widget',
        type: 'checkbox',
        checked: answerPrompts === true,
        enabled: answerPrompts !== undefined,
        click: (item) => void setAnswerPrompts(item.checked),
      },
      {
        label: 'Move back to the top-right corner',
        click: () => {
          anchor = defaultAnchor();
          saveAnchorSoon();
          const bounds = win?.getBounds();
          if (bounds) place(bounds.width, bounds.height);
          showWidget();
        },
      },
      { type: 'separator' },
      {
        label: 'Start with Windows',
        type: 'checkbox',
        checked: startsWithWindows,
        click: (item) => {
          app.setLoginItemSettings({ openAtLogin: item.checked, path: process.execPath, args: [app.getAppPath()] });
        },
      },
      { type: 'separator' },
      { label: 'Quit widget (keep tracking in the background)', click: () => quit(false) },
      { label: 'Quit widget and stop tracking', click: () => quit(true) },
    ]),
  );
}

function createTray(): void {
  const icon = nativeImage.createFromPath(path.join(app.getAppPath(), 'assets', 'tray.png'));
  tray = new Tray(icon);
  tray.setToolTip('Agent Widget');
  // A click always brings the widget back. It used to toggle, but when the widget had
  // vanished from view while Windows still counted it as shown, the first click hid it and
  // seemed to do nothing. Hiding is done with the widget's own cross or the tray menu.
  tray.on('click', () => {
    shellLog(`tray click (shown before: ${win?.isVisible() ?? false})`);
    showWidget();
  });
  refreshTrayMenu();
}

function quit(stopHub: boolean): void {
  quitting = true;
  const finish = (): void => {
    tray?.destroy();
    app.quit();
  };
  if (!stopHub) return finish();
  fetch(`${baseUrl}/api/shutdown`, { method: 'POST', headers: { [TOKEN_HEADER]: config.token }, signal: AbortSignal.timeout(1500) })
    .catch(() => undefined)
    .finally(finish);
}

/**
 * Lets the window take keyboard focus while the user types an answer. On Windows, making a
 * window focusable also shows it in the taskbar, so that is undone straight away.
 */
function lendKeyboard(): void {
  if (!win) return;
  if (!win.isFocusable()) {
    win.setFocusable(true);
    win.setSkipTaskbar(true);
  }
  win.focus();
  // Windows may refuse to hand over focus. Then no blur event ever comes to end the loan,
  // and the next ordinary click on the widget would take focus from the user's editor.
  // So a loan that did not lead to focus is ended shortly after.
  setTimeout(() => {
    if (win && win.isFocusable() && !win.isFocused()) releaseKeyboard(false);
  }, 600);
}

/**
 * Makes the window unfocusable again.
 * @param handBack also move focus to the window below, as after sending an answer. Not
 *   wanted when the user already clicked somewhere else.
 */
function releaseKeyboard(handBack: boolean): void {
  if (!win || !win.isFocusable()) return;
  const hadFocus = win.isFocused();
  win.setFocusable(false);
  win.setSkipTaskbar(true);
  if (handBack && hadFocus && win.isFocused()) win.blur();
}

/** Messages are only accepted from the hub's own page in the widget window's main frame. */
function fromOurPage(event: Electron.IpcMainEvent): boolean {
  const frame = event.senderFrame;
  return Boolean(win && frame && event.sender === win.webContents && frame === win.webContents.mainFrame && frame.url.startsWith(`${baseUrl}/`));
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function registerIpc(): void {
  ipcMain.on('aw:resize', (event, width: unknown, height: unknown) => {
    if (fromOurPage(event) && isNumber(width) && isNumber(height)) place(width, height);
  });

  ipcMain.on('aw:hide', (event) => {
    if (fromOurPage(event)) hideWidget();
  });

  // Moving the window is done here, driven by pointer movement in the page. The usual way
  // (a draggable title region) does not work for a window that never takes focus.
  // The cursor is read here, from the operating system. Coordinates reported by the page
  // lag behind while its own window is moving, which makes the window jitter.
  ipcMain.on('aw:drag-start', (event) => {
    if (fromOurPage(event) && anchor) dragBase = { anchor: { ...anchor }, cursor: screen.getCursorScreenPoint() };
  });
  ipcMain.on('aw:drag-move', (event) => {
    if (!fromOurPage(event) || !win || !dragBase) return;
    const cursor = screen.getCursorScreenPoint();
    anchor = {
      right: dragBase.anchor.right + cursor.x - dragBase.cursor.x,
      top: dragBase.anchor.top + cursor.y - dragBase.cursor.y,
    };
    const bounds = win.getBounds();
    place(bounds.width, bounds.height);
  });
  ipcMain.on('aw:drag-end', (event) => {
    if (!fromOurPage(event) || !win || !dragBase) return;
    dragBase = undefined;
    // Remember where the window really ended up, after it was kept on screen.
    const bounds = win.getBounds();
    anchor = { right: bounds.x + bounds.width, top: bounds.y };
    saveAnchorSoon();
  });

  ipcMain.on('aw:keyboard', (event, on: unknown) => {
    if (!fromOurPage(event) || typeof on !== 'boolean') return;
    if (on) lendKeyboard();
    else releaseKeyboard(true);
  });

  ipcMain.on('aw:open-session', (event, target: unknown) => {
    if (!fromOurPage(event)) return;
    // Everything arriving from the page is checked before it is used.
    const t = (target ?? {}) as { provider?: unknown; host?: unknown; id?: unknown; cwd?: unknown; prompt?: unknown };
    if (t.provider === 'claude-code' && t.host === 'vscode' && isSessionId(t.id)) {
      // Text for the chat's input box is optional; text that does not pass the check is dropped.
      openClaudeSessionInVsCode(t.id, typeof t.cwd === 'string' ? t.cwd : '', (url) => void shell.openExternal(url), cleanPrefill(t.prompt));
    }
  });
}

async function main(): Promise<void> {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  shellLog(`widget starting (pid ${process.pid})`);
  app.on('child-process-gone', (_event, details) => shellLog(`${details.type} process gone: ${details.reason} (exit code ${details.exitCode})`));
  app.on('second-instance', showWidget);
  app.on('window-all-closed', () => {
    // Keep running in the tray.
  });

  await app.whenReady();
  app.setAppUserModelId('com.agent-widget.desktop');
  // The screen module may only be used once the app is ready.
  screen.on('display-added', () => shellLog('display added'));
  screen.on('display-removed', () => shellLog('display removed'));
  screen.on('display-metrics-changed', (_event, _display, changed) => shellLog(`display changed: ${changed.join(', ')}`));

  await ensureHub();
  await session.defaultSession.cookies.set({
    url: baseUrl,
    name: TOKEN_COOKIE,
    value: config.token,
    httpOnly: true,
    sameSite: 'strict',
    expirationDate: Math.floor(Date.now() / 1000) + 10 * 365 * 24 * 60 * 60,
  });

  // The widget page needs no camera, microphone, location or any other permission.
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));

  registerIpc();
  // The tray comes first, so there is always a way to quit even if the page never loads.
  createTray();
  void refreshSettings();
  // Locking the computer or putting it to sleep counts as leaving it, at once.
  powerMonitor.on('lock-screen', () => {
    screenLocked = true;
    void reportPresence(true);
  });
  powerMonitor.on('unlock-screen', () => {
    screenLocked = false;
    void reportPresence(false);
  });
  powerMonitor.on('suspend', () => void reportPresence(true));
  powerMonitor.on('resume', () => void reportPresence());
  void reportPresence();
  await createWindow();

  // If the hub stops for any reason, start it again. The page reconnects by itself.
  // The settings are read again too, in case a screen changed them.
  setInterval(() => {
    // Windows can push even an always-on-top window back, for example with "Show desktop"
    // or when another program claims the top. Claim it again, without taking focus.
    if (win?.isVisible() && !dragBase) {
      win.setAlwaysOnTop(true, 'screen-saver');
      win.moveTop();
    }
    void hubIsUp().then((up) => {
      if (!up && !quitting) startHub();
      else {
        void refreshSettings();
        void reportPresence();
      }
    });
  }, HUB_CHECK_MS);
}

main().catch((error: unknown) => {
  // A failed start must leave a trace, not a silent process without a window.
  shellLog(`start failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  app.quit();
});
