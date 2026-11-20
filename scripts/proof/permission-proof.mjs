// Proof test: can a program outside Claude Code answer a permission prompt?
//
// It runs a throwaway headless Claude Code session (`claude -p`) that is asked to run a
// command needing permission. Headless sessions cannot show a prompt, so the command is
// denied unless a PermissionRequest hook allows it. The script runs the session twice:
//
//   1. control  - the hook only observes. Expected: no marker file (the command is denied).
//   2. allow    - the hook answers "allow". Expected: the marker file exists.
//
// If run 2 creates the file and run 1 does not, an outside "Allow" works. This is the
// mechanism the widget's Allow / Deny buttons will use.
//
// The hook is passed with `--settings` for these two runs only. Nothing is installed.
// Each run is one short request on the cheapest model.
//
// Usage: node scripts/proof/permission-proof.mjs
//
// Set CLAUDE_BIN to test a specific Claude Code binary, for example the one bundled with
// the VS Code extension (the build your VS Code chats actually run):
//   %USERPROFILE%\.vscode\extensions\anthropic.claude-code-<version>\resources\native-binary\claude.exe
// Builds older than about 2.1.3xx do not call PermissionRequest hooks in headless mode,
// so the test reports NOT PROVEN for them.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const MARKER = 'permission-proof-marker.txt';
const COMMAND = `node -e "require('fs').writeFileSync('${MARKER}','ok')"`;
const PROMPT = `Use your shell tool to run exactly this one command, then reply with the single word DONE. Do not try anything else if it is refused.\n\n${COMMAND}`;

const CLAUDE_BIN = process.env.CLAUDE_BIN ?? 'claude';
const USE_SHELL = CLAUDE_BIN === 'claude' && process.platform === 'win32';
// When this script is started from inside a Claude Code session, the child would inherit
// that session's identity. Remove those variables so it runs as an independent session.
const CHILD_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^(CLAUDE_CODE_|CLAUDECODE$|CLAUDE_PID$|CLAUDE_AGENT_SDK_VERSION$)/.test(name)),
);

function claudeVersion() {
  try {
    return execFileSync(CLAUDE_BIN, ['--version'], { shell: USE_SHELL, env: CHILD_ENV, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

/** Runs one headless session with a PermissionRequest hook that allows or only observes. */
async function runOnce(mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `aw-proof-${mode}-`));
  const seen = [];

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      let event = {};
      try {
        event = JSON.parse(body);
      } catch {
        // ignore
      }
      const command = String(event.tool_input?.command ?? '');
      seen.push({ event: event.hook_event_name, tool: event.tool_name, mentionsMarker: command.includes(MARKER) });
      if (mode === 'allow' && event.hook_event_name === 'PermissionRequest' && command.includes(MARKER)) {
        const decision = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(decision));
      } else {
        res.writeHead(200, { 'content-length': '0' });
        res.end();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/proof`;

  const settingsFile = path.join(dir, 'proof-settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({ hooks: { PermissionRequest: [{ hooks: [{ type: 'http', url, timeout: 30 }] }] } }));

  const result = await new Promise((resolve) => {
    // Through a shell the path has to be quoted, in case the temp folder contains a space.
    const settingsArg = USE_SHELL ? `"${settingsFile}"` : settingsFile;
    const child = spawn(CLAUDE_BIN, ['-p', '--settings', settingsArg, '--model', 'haiku', '--permission-mode', 'default', '--output-format', 'json'], {
      cwd: dir,
      shell: USE_SHELL,
      env: CHILD_ENV,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end(PROMPT);
  });
  server.close();

  let reply = '';
  try {
    reply = String(JSON.parse(result.out).result ?? '').slice(0, 200);
  } catch {
    reply = result.out.slice(0, 200) || result.err.slice(0, 200);
  }
  const markerCreated = fs.existsSync(path.join(dir, MARKER));
  fs.rmSync(dir, { recursive: true, force: true });
  return { mode, exitCode: result.code, markerCreated, hookCalls: seen, reply };
}

const version = claudeVersion();
const control = await runOnce('control');
const allow = await runOnce('allow');
console.log(JSON.stringify({ binary: CLAUDE_BIN, version, control, allow }, null, 2));

const proven = allow.markerCreated && !control.markerCreated;
console.log(proven ? '\nPROVEN: the command ran only when the hook answered "allow".' : '\nNOT PROVEN: see the results above.');
process.exit(proven ? 0 : 1);
