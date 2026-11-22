// Proof test for answering Claude's questions from the widget: what happens when the hub
// HOLDS the permission request of an AskUserQuestion call while VS Code shows the question.
//
// Same set-up as held-hook-proof.mjs. The SDK's `canUseTool` callback plays the VS Code
// question card, and a small HTTP server plays the hub. Each scenario runs one throwaway
// session that is asked to put a question through the AskUserQuestion tool. The hub answers
// by allowing the call with `updatedInput`: the original questions plus an `answers` map
// (question text -> chosen label, several labels joined with ", ", or typed text), as the
// hooks reference describes. The script records:
//
// - whether the VS Code card (the callback) is shown WHILE the hub holds the hook
// - which answer reached Claude, read from the tool result Claude Code hands the model,
//   not from the model's reply
// - whether the losing side is told: the VS Code card withdrawn, or the hub's request closed
// - whether the hub hears PostToolUse for the question, which is what lets it release a held
//   request after the user answered in VS Code
//
// The hooks are passed to these sessions only (inline settings, user settings not loaded),
// so nothing on the machine is changed, and their transcripts are deleted at the end.
//
// Usage: node scripts/proof/held-question-proof.mjs [scenario letters, for example A C]
// Set CLAUDE_BIN to choose the Claude Code binary. By default the newest one bundled with
// the VS Code extension is used, because that is what VS Code chats run.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';

/** Neither side ever waits longer than this. */
const MAX_HOLD_MS = 30_000;

const COLOUR = {
  question: 'Which colour should the test use?',
  header: 'Colour',
  options: [
    ['Red', 'A warm colour'],
    ['Green', 'A fresh colour'],
    ['Blue', 'A cool colour'],
  ],
  multiSelect: false,
};
const SIZE = {
  question: 'Which size should the test use?',
  header: 'Size',
  options: [
    ['Small', 'Less space'],
    ['Large', 'More space'],
  ],
  multiSelect: false,
};
const TOPPINGS = {
  question: 'Which toppings should the test use?',
  header: 'Toppings',
  options: [
    ['Cheese', 'Melts'],
    ['Olives', 'Salty'],
    ['Basil', 'Fresh'],
  ],
  multiSelect: true,
};

function promptFor(questions) {
  const spec = questions.map((q) => ({
    question: q.question,
    header: q.header,
    options: q.options.map(([label, description]) => ({ label, description })),
    multiSelect: q.multiSelect,
  }));
  return [
    'Call the AskUserQuestion tool exactly once, with exactly this `questions` value (copy it as it is):',
    '',
    JSON.stringify(spec),
    '',
    'When you have the answer, reply with the single word GOT and nothing else. If the tool is refused, reply with the single word REFUSED.',
  ].join('\n');
}

// How each side answers. Each one picks from the questions as they actually arrived, so the
// test does not depend on the model copying the text exactly.
const PICK = {
  // VS Code always picks the first option, the hub the second, so the result shows who won.
  vscodeFirst: (q) => q.options?.[0]?.label,
  hubSecond: (q) => q.options?.[1]?.label,
  hubFirstAndThird: (q) => [q.options?.[0]?.label, q.options?.[2]?.label].join(', '),
  hubTyped: () => 'Purple with white stripes',
};

const SCENARIOS = [
  {
    name: 'A. The hub answers, VS Code shows the question',
    questions: [COLOUR],
    hook: { action: 'answer', pick: 'hubSecond', after: 2500 },
    host: { action: 'hold' },
    winner: 'hub',
  },
  {
    name: 'B. VS Code answers while the hub holds',
    questions: [COLOUR],
    hook: { action: 'hold' },
    host: { action: 'answer', after: 3000 },
    winner: 'vscode',
  },
  {
    // The case that matters most for safety: a click in the widget that arrives just after
    // the user already answered in VS Code must not replace that answer.
    name: 'C. VS Code answers, then the hub answers 0.8 s later',
    questions: [COLOUR],
    hook: { action: 'answer', pick: 'hubSecond', after: 3800 },
    host: { action: 'answer', after: 3000 },
    winner: 'vscode',
    lateHubAnswer: true,
  },
  {
    name: 'D. The hub answers two questions in one call',
    questions: [COLOUR, SIZE],
    hook: { action: 'answer', pick: 'hubSecond', after: 2500 },
    host: { action: 'hold' },
    winner: 'hub',
  },
  {
    name: 'E. The hub answers a question that allows several choices',
    questions: [TOPPINGS],
    hook: { action: 'answer', pick: 'hubFirstAndThird', after: 2500 },
    host: { action: 'hold' },
    winner: 'hub',
  },
  {
    name: 'F. The hub sends a typed answer that is not one of the options',
    questions: [COLOUR],
    hook: { action: 'answer', pick: 'hubTyped', after: 2500 },
    host: { action: 'hold' },
    winner: 'hub',
  },
];

function newestVsCodeClaude() {
  const root = path.join(os.homedir(), '.vscode', 'extensions');
  const found = (fs.existsSync(root) ? fs.readdirSync(root) : [])
    .map((name) => ({ name, version: /^anthropic\.claude-code-(\d+)\.(\d+)\.(\d+)/.exec(name)?.slice(1).map(Number) }))
    .filter((e) => e.version && fs.existsSync(path.join(root, e.name, 'resources', 'native-binary', 'claude.exe')))
    .sort((a, b) => a.version[0] - b.version[0] || a.version[1] - b.version[1] || a.version[2] - b.version[2]);
  const last = found[found.length - 1];
  return last ? path.join(root, last.name, 'resources', 'native-binary', 'claude.exe') : undefined;
}

const CLAUDE_BIN = process.env.CLAUDE_BIN ?? newestVsCodeClaude();
// When this script is started from inside a Claude Code session, the child would inherit
// that session's identity. Remove those variables so it runs as an independent session.
const CHILD_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([name, value]) => value !== undefined && !/^(CLAUDE_CODE_|CLAUDECODE$|CLAUDE_PID$|CLAUDE_AGENT_SDK_VERSION$)/.test(name)),
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The answers map a side sends: every question asked, answered with `pick`. */
function answersFor(input, pick) {
  const questions = Array.isArray(input?.questions) ? input.questions : [];
  return Object.fromEntries(questions.map((q) => [String(q.question), PICK[pick](q)]));
}

/** Text of a tool_result block, whether it is a string or a list of text parts. */
function resultText(block) {
  if (typeof block.content === 'string') return block.content;
  if (Array.isArray(block.content)) return block.content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
  return '';
}

async function runScenario(scenario) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-held-'));
  const t0 = Date.now();
  const at = () => Date.now() - t0;
  const log = {
    hookArrived: null,
    hookClosedByClaude: null,
    hookAnswered: null,
    hostAsked: null,
    hostAborted: null,
    hostAnswered: null,
    postToolUse: null,
  };
  const sent = { hub: null, vscode: null };
  let toolInput = null;
  let toolResult = null;
  let structuredAnswers = null;

  // ---- the "hub": holds or answers the PermissionRequest hook of the question ----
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
      if (event.hook_event_name === 'PostToolUse' && event.tool_name === 'AskUserQuestion') log.postToolUse ??= at();
      const ours = event.hook_event_name === 'PermissionRequest' && event.tool_name === 'AskUserQuestion';
      if (!ours) {
        res.writeHead(200, { 'content-length': '0' });
        res.end();
        return;
      }
      log.hookArrived ??= at();
      toolInput ??= event.tool_input;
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
      sent.hub = answersFor(event.tool_input, scenario.hook.pick);
      const decision = { behavior: 'allow', updatedInput: { ...event.tool_input, answers: sent.hub } };
      log.hookAnswered = at();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/hook`;

  // ---- the "VS Code question card": the host's permission callback ----
  const canUseTool = async (toolName, input, options) => {
    const signal = options?.signal;
    if (toolName !== 'AskUserQuestion') return { behavior: 'deny', message: 'Only AskUserQuestion is used in this test.' };
    log.hostAsked ??= at();
    signal?.addEventListener('abort', () => (log.hostAborted ??= at()), { once: true });
    if (scenario.host.action === 'hold') {
      const deadline = Date.now() + MAX_HOLD_MS;
      while (!signal?.aborted && Date.now() < deadline) await sleep(50);
      return { behavior: 'deny', message: 'No answer in VS Code' };
    }
    await sleep(scenario.host.after);
    if (signal?.aborted) return { behavior: 'deny', message: 'The question was withdrawn' };
    sent.vscode = answersFor(input, 'vscodeFirst');
    log.hostAnswered = at();
    return { behavior: 'allow', updatedInput: { ...input, answers: sent.vscode } };
  };

  const hookEntry = (timeout) => [{ hooks: [{ type: 'http', url, timeout }] }];
  let reply = '';
  let error;
  try {
    const session = query({
      prompt: promptFor(scenario.questions),
      options: {
        cwd: dir,
        model: 'haiku',
        permissionMode: 'default',
        settingSources: [],
        settings: { hooks: { PermissionRequest: hookEntry(60), PostToolUse: hookEntry(5) } },
        canUseTool,
        maxTurns: 4,
        env: CHILD_ENV,
        ...(CLAUDE_BIN ? { pathToClaudeCodeExecutable: CLAUDE_BIN } : {}),
      },
    });
    for await (const message of session) {
      if (message.type === 'user' && Array.isArray(message.message?.content)) {
        for (const block of message.message.content) {
          if (block?.type === 'tool_result' && toolResult === null) {
            toolResult = resultText(block);
            structuredAnswers = message.tool_use_result?.answers ?? null;
          }
        }
      }
      if (message.type === 'result') reply = String(message.result ?? message.subtype ?? '').slice(0, 120);
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  await sleep(500);
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });

  const expected = scenario.winner === 'hub' ? sent.hub : sent.vscode;
  const loser = scenario.winner === 'hub' ? sent.vscode : sent.hub;
  const values = (answers) => Object.values(answers ?? {}).filter(Boolean);
  const reached = expected !== null && values(expected).length > 0 && values(expected).every((v) => (toolResult ?? '').includes(v));
  const loserLeaked = values(loser).some((v) => (toolResult ?? '').includes(v));
  const shownTogether = log.hookArrived !== null && log.hostAsked !== null && Math.abs(log.hostAsked - log.hookArrived) < 1500;
  const withdrawn = scenario.winner !== 'hub' || log.hostAborted !== null;
  const lateAnswerDelivered = !scenario.lateHubAnswer || log.hookAnswered !== null;
  const pass = shownTogether && reached && !loserLeaked && withdrawn && lateAnswerDelivered;
  return { ...scenario, log, sent, toolInput, toolResult, structuredAnswers, reply, error, shownTogether, reached, loserLeaked, pass };
}

const seconds = (ms) => (ms === null ? '-' : `${(ms / 1000).toFixed(1)}s`);

console.log(`Claude Code binary: ${CLAUDE_BIN ?? '(bundled with the SDK)'}`);
const only = process.argv.slice(2).map((s) => s.toUpperCase());
const chosen = only.length > 0 ? SCENARIOS.filter((s) => only.includes(s.name[0])) : SCENARIOS;
const results = [];
for (const scenario of chosen) {
  const r = await runScenario(scenario);
  results.push(r);
  const l = r.log;
  console.log(`\n${r.name}: ${r.pass ? 'PASS' : 'FAIL'}`);
  console.log(`  hook reached the hub ${seconds(l.hookArrived)} | VS Code card shown ${seconds(l.hostAsked)} | shown together: ${r.shownTogether}`);
  console.log(`  hub answered ${seconds(l.hookAnswered)} ${JSON.stringify(r.sent.hub)} | VS Code answered ${seconds(l.hostAnswered)} ${JSON.stringify(r.sent.vscode)}`);
  console.log(`  winner expected: ${r.winner} | its answer reached Claude: ${r.reached} | the other answer leaked: ${r.loserLeaked}`);
  console.log(`  VS Code card withdrawn ${seconds(l.hostAborted)} | hub's request closed by Claude Code ${seconds(l.hookClosedByClaude)} | PostToolUse reached the hub ${seconds(l.postToolUse)}`);
  console.log(`  tool result: ${JSON.stringify((r.toolResult ?? '(none)').slice(0, 220))}`);
  if (r.structuredAnswers) console.log(`  structured answers: ${JSON.stringify(r.structuredAnswers)}`);
  console.log(`  reply: ${r.reply || '(none)'}${r.error ? ` | error: ${r.error}` : ''}`);
}

// Claude Code keeps a transcript of every session, also these throwaway ones. Remove them.
const projects = path.join(os.homedir(), '.claude', 'projects');
for (const folder of fs.existsSync(projects) ? fs.readdirSync(projects) : []) {
  if (folder.includes('aw-held-')) fs.rmSync(path.join(projects, folder), { recursive: true, force: true });
}

const allPass = results.length > 0 && results.every((r) => r.pass);
console.log(`\n${allPass ? 'SAFE: holding a question never hides the VS Code card, the first answer decides, and every answer form reaches Claude.' : 'NOT SAFE OR NOT WORKING: see the failing scenarios above.'}`);
process.exitCode = allPass ? 0 : 1;
