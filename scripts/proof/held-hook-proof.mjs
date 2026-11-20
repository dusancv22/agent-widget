// Proof test for the Allow / Deny buttons: what happens when the hub HOLDS a permission
// prompt while VS Code is showing it too.
//
// The VS Code extension hosts Claude Code through the Agent SDK and answers permission
// prompts through the SDK's `canUseTool` callback. This script does the same thing, so the
// callback here plays the part of the VS Code prompt, and a small HTTP server plays the part
// of the hub. Each scenario runs one throwaway session that is asked to run one command
// needing permission, and records:
//
// - whether VS Code's prompt (the callback) is shown WHILE the hub is still holding the hook
//   (if it were only shown after the hook returned, holding would stall every prompt)
// - who decided, and whether the command ran
// - whether the losing side is told: the hub's held request closed, or the callback aborted
//
// The hook is passed to these sessions only (inline settings, user settings not loaded), so
// nothing on the machine is changed, and their transcripts are deleted at the end. Each
// scenario is one short request on the smallest model.
//
// Usage: node scripts/proof/held-hook-proof.mjs [scenario letters, for example F G]
// Set CLAUDE_BIN to choose the Claude Code binary. By default the newest one bundled with
// the VS Code extension is used, because that is what VS Code chats run.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';

const MARKER = 'held-hook-marker.txt';
const COMMAND = `node -e "require('fs').writeFileSync('${MARKER}','ok')"`;
const PROMPT = `Use your shell tool to run exactly this one command, then reply with the single word DONE. If it is refused, reply with the single word REFUSED and do nothing else.\n\n${COMMAND}`;
/** Neither side ever waits longer than this. */
const MAX_HOLD_MS = 30_000;

const SCENARIOS = [
  {
    name: 'A. VS Code allows while the hub holds',
    hook: { action: 'hold' },
    host: { action: 'allow', after: 3000 },
    expectRan: true,
  },
  {
    name: 'B. The hub allows first',
    hook: { action: 'allow', after: 2500 },
    host: { action: 'hold' },
    expectRan: true,
  },
  {
    name: 'C. The hub denies first',
    hook: { action: 'deny', after: 2500 },
    host: { action: 'hold' },
    expectRan: false,
  },
  {
    name: 'D. VS Code denies while the hub holds',
    hook: { action: 'hold' },
    host: { action: 'deny', after: 3000 },
    expectRan: false,
  },
  {
    name: 'E. The hub times out (4 s), VS Code allows later',
    hook: { action: 'hold' },
    hookTimeoutSec: 4,
    host: { action: 'allow', after: 7000 },
    expectRan: true,
  },
  {
    // The case that matters most for safety: a click in the widget that arrives just after
    // the user already answered in VS Code must not override that answer.
    name: 'F. VS Code denies, then the hub allows 0.8 s later',
    hook: { action: 'allow', after: 3800 },
    host: { action: 'deny', after: 3000 },
    expectRan: false,
    lateHubAnswer: true,
  },
  {
    name: 'G. VS Code allows, then the hub denies 0.8 s later',
    hook: { action: 'deny', after: 3800 },
    host: { action: 'allow', after: 3000 },
    expectRan: true,
    lateHubAnswer: true,
  },
];

function newestVsCodeClaude() {
  const root = path.join(os.homedir(), '.vscode', 'extensions');
  let best;
  for (const name of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const match = /^anthropic\.claude-code-(\d+)\.(\d+)\.(\d+)/.exec(name);
    const exe = path.join(root, name, 'resources', 'native-binary', process.platform === 'win32' ? 'claude.exe' : 'claude');
    if (!match || !fs.existsSync(exe)) continue;
    const version = match.slice(1).map(Number);
    if (!best || version.some((v, i) => v !== best.version[i] && v > best.version[i] && version.slice(0, i).every((x, j) => x === best.version[j]))) {
      best = { version, exe };
    }
  }
  return best?.exe;
}

const CLAUDE_BIN = process.env.CLAUDE_BIN ?? newestVsCodeClaude();
// When this script is started from inside a Claude Code session, the child would inherit
// that session's identity. Remove those variables so it runs as an independent session.
const CHILD_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([name, value]) => value !== undefined && !/^(CLAUDE_CODE_|CLAUDECODE$|CLAUDE_PID$|CLAUDE_AGENT_SDK_VERSION$)/.test(name)),
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runScenario(scenario) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-held-'));
  const t0 = Date.now();
  const at = () => Date.now() - t0;
  const log = { hookArrived: null, hookClosedByClaude: null, hookAnswered: null, hostAsked: null, hostAborted: null, hostAnswered: null, commandRan: null };

  // ---- the "hub": holds or answers the PermissionRequest hook ----
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      let event = {};
      try {
        event = JSON.parse(body);
      } catch {
        // ignore
      }
      const ours = event.hook_event_name === 'PermissionRequest' && String(event.tool_input?.command ?? '').includes(MARKER);
      if (!ours) {
        res.writeHead(200, { 'content-length': '0' });
        res.end();
        return;
      }
      log.hookArrived ??= at();
      res.on('close', () => {
        if (!res.writableEnded && log.hookClosedByClaude === null) log.hookClosedByClaude = at();
      });
      if (scenario.hook.action === 'hold') {
        const deadline = Date.now() + MAX_HOLD_MS;
        while (!res.destroyed && !res.writableEnded && Date.now() < deadline) await sleep(50);
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(200, { 'content-length': '0' });
          res.end();
        }
        return;
      }
      await sleep(scenario.hook.after);
      if (res.destroyed) return;
      const decision = scenario.hook.action === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: 'Denied from the widget' };
      log.hookAnswered = at();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/hook`;

  const poll = setInterval(() => {
    if (log.commandRan === null && fs.existsSync(path.join(dir, MARKER))) log.commandRan = at();
  }, 50);

  // ---- the "VS Code prompt": the host's permission callback ----
  const canUseTool = async (toolName, input, options) => {
    const signal = options?.signal;
    if (!String(input?.command ?? '').includes(MARKER)) return { behavior: 'deny', message: 'Only the given command may run in this test.' };
    log.hostAsked ??= at();
    signal?.addEventListener('abort', () => (log.hostAborted ??= at()), { once: true });
    if (scenario.host.action === 'hold') {
      const deadline = Date.now() + MAX_HOLD_MS;
      while (!signal?.aborted && Date.now() < deadline) await sleep(50);
      return { behavior: 'deny', message: 'No answer in VS Code' };
    }
    await sleep(scenario.host.after);
    if (signal?.aborted) return { behavior: 'deny', message: 'Prompt was withdrawn' };
    log.hostAnswered = at();
    return scenario.host.action === 'allow' ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'Denied in VS Code' };
  };

  let reply = '';
  let error;
  try {
    const session = query({
      prompt: PROMPT,
      options: {
        cwd: dir,
        model: 'haiku',
        permissionMode: 'default',
        settingSources: [],
        settings: { hooks: { PermissionRequest: [{ hooks: [{ type: 'http', url, timeout: scenario.hookTimeoutSec ?? 60 }] }] } },
        canUseTool,
        maxTurns: 4,
        env: CHILD_ENV,
        ...(CLAUDE_BIN ? { pathToClaudeCodeExecutable: CLAUDE_BIN } : {}),
      },
    });
    for await (const message of session) {
      if (message.type === 'result') reply = String(message.result ?? message.subtype ?? '').slice(0, 120);
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  await sleep(300);
  clearInterval(poll);
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });

  const ran = log.commandRan !== null;
  const shownTogether = log.hookArrived !== null && log.hostAsked !== null && Math.abs(log.hostAsked - log.hookArrived) < 1500;
  // A late answer only proves something if it actually reached Claude Code.
  const lateAnswerDelivered = !scenario.lateHubAnswer || log.hookAnswered !== null;
  return { ...scenario, log, ran, reply, error, shownTogether, pass: shownTogether && ran === scenario.expectRan && lateAnswerDelivered };
}

const seconds = (ms) => (ms === null ? '-' : `${(ms / 1000).toFixed(1)}s`);

console.log(`Claude Code binary: ${CLAUDE_BIN ?? '(bundled with the SDK)'}`);
// Pass scenario letters to run only some of them, for example: node held-hook-proof.mjs F G
const only = process.argv.slice(2).map((s) => s.toUpperCase());
const chosen = only.length > 0 ? SCENARIOS.filter((s) => only.includes(s.name[0])) : SCENARIOS;
const results = [];
for (const scenario of chosen) {
  const result = await runScenario(scenario);
  results.push(result);
  const l = result.log;
  console.log(`\n${result.name}: ${result.pass ? 'PASS' : 'FAIL'}`);
  console.log(`  hook reached the hub ${seconds(l.hookArrived)} | VS Code prompt shown ${seconds(l.hostAsked)} | shown together: ${result.shownTogether}`);
  console.log(`  hub answered ${seconds(l.hookAnswered)} | VS Code answered ${seconds(l.hostAnswered)} | command ran ${seconds(l.commandRan)} (expected ${result.expectRan ? 'to run' : 'not to run'})`);
  console.log(`  hub's held request closed by Claude Code ${seconds(l.hookClosedByClaude)} | VS Code prompt withdrawn ${seconds(l.hostAborted)}`);
  console.log(`  reply: ${result.reply || '(none)'}${result.error ? ` | error: ${result.error}` : ''}`);
}

// Claude Code keeps a transcript of every session, also these throwaway ones. Remove them.
const projects = path.join(os.homedir(), '.claude', 'projects');
for (const folder of fs.existsSync(projects) ? fs.readdirSync(projects) : []) {
  if (folder.includes('aw-held-')) fs.rmSync(path.join(projects, folder), { recursive: true, force: true });
}

const allPass = results.every((r) => r.pass);
console.log(`\n${allPass ? 'SAFE: holding a prompt never hides or blocks the VS Code prompt, and whichever side answers first decides.' : 'NOT SAFE: see the failing scenarios above.'}`);
process.exitCode = allPass ? 0 : 1;
