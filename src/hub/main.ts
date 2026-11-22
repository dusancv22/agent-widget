import fs from 'node:fs';
import path from 'node:path';
import { PermissionDesk } from './claude/permissions';
import { ClaudeSource, DISCOVERY_WINDOW_MS, FIRST_RUN_DISCOVERY_WINDOW_MS } from './claude/source';
import { CodexWatcher, codexHome } from './codex/watcher';
import { hubHome, hubUrl, isOurHub, loadConfig, logPath, sessionsPath } from './config';
import { SessionPersister, loadSessions } from './persist';
import { deriveActivity, setStatus } from './session';
import { HubServer } from './server';
import { SettingsStore, settingsPath } from './settings';
import { SessionStore } from './store';
import { UsageMonitor } from './usage/monitor';

/** The log file is cleared at start-up once it grows past this size. */
const MAX_LOG_BYTES = 1024 * 1024;
const SWEEP_MS = 30_000;

/**
 * Entry point of the hub: the background process that owns all state.
 * It is separate from the widget window on purpose, so it keeps tracking sessions while the
 * widget is closed and can later serve other screens such as the phone web app.
 *
 * Run with `npm run hub`, or let the desktop widget start it.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const log = createLogger();
  const version = readVersion();

  // The hub is meant to run for weeks. A fault in one event or one file is logged and the
  // hub carries on, instead of exiting and leaving the widget empty.
  process.on('unhandledRejection', (reason) => log(`unhandled rejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`));
  process.on('uncaughtException', (error) => log(`uncaught exception: ${error.stack ?? error.message}`));

  const store = new SessionStore();
  const claude = new ClaudeSource(store);
  const codex = new CodexWatcher(store, undefined, undefined, log);
  const persister = new SessionPersister(store, sessionsPath(), log);
  const settings = new SettingsStore(settingsPath());
  const permissions = new PermissionDesk(store, settings, (id) => claude.hostOf(id), log);
  settings.on('change', (next) => log(`answering prompts from screens is now ${next.answerPrompts ? 'on' : 'off'}`));
  const usage = new UsageMonitor({ codexHome: codexHome(), log });
  /** No saved list yet means this is the first start (or the first after this feature arrived). */
  const firstRun = !fs.existsSync(sessionsPath());

  let stopping = false;
  const shutdown = (reason: string): void => {
    if (stopping) return;
    stopping = true;
    log(`stopping (${reason})`);
    // Let go of held prompts first, so Claude Code is not left waiting on a closed hub.
    permissions.dispose();
    usage.dispose();
    persister.flush();
    claude.dispose();
    codex.stop();
    void server.close().finally(() => process.exit(0));
    // Never hang on a stuck connection.
    setTimeout(() => process.exit(0), 1500).unref();
  };

  const server = new HubServer({
    config,
    store,
    claude,
    version,
    uiDir: path.join(__dirname, '..', 'ui'),
    log,
    onShutdown: () => shutdown('requested over the API'),
    permissions,
    settings,
    usage,
  });

  try {
    await server.listen();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EADDRINUSE' && (await isOurHub(hubUrl(config), config.token))) {
      log('another hub is already running on this port, exiting');
      process.exit(0);
    }
    log(`could not listen on port ${config.port}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  log(`hub ${version} listening on ${hubUrl(config)} (pid ${process.pid})`);

  // Bring back the list from before the restart, then look for chats that started since.
  const saved = loadSessions(sessionsPath(), Date.now());
  let restored = await claude.restore(saved);
  for (const session of saved) {
    if (session.provider !== 'codex') continue;
    // A Codex session cannot be re-checked cheaply. If it was busy and has been silent
    // since, show it as quiet. The watcher corrects it if its file is still being written.
    if (session.status === 'working' && Date.now() - session.updatedAt > 5 * 60 * 1000) {
      setStatus(session, 'idle', session.updatedAt);
      session.activity = deriveActivity(session);
    }
    if (store.restore(session)) restored += 1;
  }
  const discovered = await claude.discover(firstRun ? FIRST_RUN_DISCOVERY_WINDOW_MS : DISCOVERY_WINDOW_MS);
  const codexFound = codex.start();
  persister.start();
  persister.flush();
  usage.start();
  log(`answering prompts from screens is ${settings.get().answerPrompts ? 'on' : 'off'}`);
  log(`restored ${restored} saved session(s), found ${discovered} more recent Claude Code session(s); Codex ${codexFound ? 'is being watched' : 'was not found'}`);

  setInterval(() => {
    store.sweep(Date.now());
    claude.prune();
  }, SWEEP_MS).unref();
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

function createLogger(): (message: string) => void {
  fs.mkdirSync(hubHome(), { recursive: true });
  const file = logPath();
  try {
    if (fs.statSync(file).size > MAX_LOG_BYTES) fs.writeFileSync(file, '');
  } catch {
    // No log file yet.
  }
  return (message: string) => {
    const line = `${new Date().toISOString()} ${message}`;
    console.log(line);
    try {
      fs.appendFileSync(file, `${line}\n`);
    } catch {
      // Logging must never take the hub down.
    }
  };
}

function readVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}


void main();
