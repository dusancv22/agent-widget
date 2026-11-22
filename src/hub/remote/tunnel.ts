import { type ChildProcess, execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Runs the Cloudflare Tunnel that carries the phone door, as a child of the hub.
 *
 * The tunnel is only useful while the hub runs, because the phone door lives in the hub. So the
 * hub starts `cloudflared … tunnel run` itself when the door opens, restarts it if it stops
 * (waiting longer after each failure), and stops it when the hub stops. Nothing is installed as
 * a Windows service and no administrator rights are needed.
 *
 * The tunnel's own config file names only the phone door (127.0.0.1:47616) as the service, so
 * the hub's own port is never reachable through it.
 */

/** Where cloudflared is usually installed on Windows, tried after the PATH. */
const KNOWN_LOCATIONS = ['C:\\Program Files (x86)\\cloudflared\\cloudflared.exe', 'C:\\Program Files\\cloudflared\\cloudflared.exe'];
/** Waits before restarting after an exit: longer after each failure, back to the start once it ran a while. */
const RESTART_DELAYS_MS = [5_000, 15_000, 60_000, 300_000];
const STABLE_RUN_MS = 10 * 60 * 1000;
/**
 * cloudflared lines written to the hub log per hour, so a broken tunnel can be diagnosed without
 * flooding it. Counted per hour rather than per run: cloudflared recycles its connections now and
 * then, and a few such lines must not hide later news.
 */
const MAX_LOGGED_LINES_PER_HOUR = 20;

/** Finds cloudflared: the configured path, then the PATH, then the usual install folders. */
export function findCloudflared(configured?: string): string | undefined {
  if (configured) return fs.existsSync(configured) ? configured : undefined;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
    if (fs.existsSync(candidate)) return candidate;
  }
  return KNOWN_LOCATIONS.find((file) => fs.existsSync(file));
}

export interface TunnelOptions {
  /** cloudflared's config file for this tunnel. */
  configFile: string;
  /** cloudflared itself. */
  binary: string;
  /** Where the running cloudflared's process id is kept, to stop one left over from a crash. */
  pidFile: string;
  log: (message: string) => void;
}

export class TunnelRunner {
  private child: ChildProcess | undefined;
  private timer: NodeJS.Timeout | undefined;
  private failures = 0;
  private stopped = false;
  /** When the lines written to the hub log in the last hour were written. */
  private logged: number[] = [];

  constructor(private readonly options: TunnelOptions) {}

  /** Starts the tunnel, after stopping one that a crashed hub may have left behind. */
  async start(): Promise<void> {
    await this.stopLeftover();
    this.run();
  }

  /** Stops the tunnel for good. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.child && this.child.exitCode === null) this.child.kill();
    fs.rmSync(this.options.pidFile, { force: true });
  }

  private run(): void {
    if (this.stopped) return;
    const startedAt = Date.now();
    const child = spawn(this.options.binary, ['--no-autoupdate', '--config', this.options.configFile, 'tunnel', 'run'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    if (child.pid) fs.writeFileSync(this.options.pidFile, String(child.pid));

    const onOutput = (chunk: Buffer): void => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        const text = line.trim();
        // Connection news and problems are worth a line; the rest is cloudflared's chatter.
        if (!text || !/(Registered tunnel connection|ERR|error|failed|Unauthorized)/i.test(text)) continue;
        const now = Date.now();
        this.logged = this.logged.filter((at) => now - at < 60 * 60 * 1000);
        if (this.logged.length >= MAX_LOGGED_LINES_PER_HOUR) continue;
        this.logged.push(now);
        this.options.log(`tunnel: ${text.replace(/^\S+\s+/, '').slice(0, 300)}`);
      }
    };
    child.stdout?.on('data', onOutput);
    child.stderr?.on('data', onOutput);
    child.on('error', (error) => this.options.log(`tunnel could not start: ${error.message}`));
    child.on('exit', (code) => {
      if (this.child === child) this.child = undefined;
      if (this.stopped) return;
      this.failures = Date.now() - startedAt > STABLE_RUN_MS ? 0 : this.failures + 1;
      const delay = RESTART_DELAYS_MS[Math.min(this.failures, RESTART_DELAYS_MS.length) - 1] ?? RESTART_DELAYS_MS[0]!;
      this.options.log(`tunnel stopped (exit code ${code ?? 'none'}); starting it again in ${Math.round(delay / 1000)} s`);
      this.timer = setTimeout(() => this.run(), delay);
      this.timer.unref();
    });
  }

  /** Stops a cloudflared whose id was kept by an earlier hub, but only if it really is cloudflared. */
  private async stopLeftover(): Promise<void> {
    let pid: number;
    try {
      pid = Number(fs.readFileSync(this.options.pidFile, 'utf8').trim());
    } catch {
      return;
    }
    if (!Number.isInteger(pid) || pid <= 0) return;
    const name = await processName(pid);
    if (name && /cloudflared/i.test(name)) {
      try {
        process.kill(pid);
        this.options.log(`stopped a tunnel left over from an earlier hub (pid ${pid})`);
      } catch {
        // It ended by itself in the meantime.
      }
    }
    fs.rmSync(this.options.pidFile, { force: true });
  }
}

/** The name of a running process, or undefined. Windows only (tasklist); elsewhere undefined. */
function processName(pid: number): Promise<string | undefined> {
  if (process.platform !== 'win32') return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 5000 }, (error, stdout) => {
      if (error) return resolve(undefined);
      const match = /^"([^"]+)"/.exec(stdout.trim());
      resolve(match?.[1]);
    });
  });
}
