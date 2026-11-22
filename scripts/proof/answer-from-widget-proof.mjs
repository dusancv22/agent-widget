// End-to-end test of answering from the widget, against the REAL running hub: the Allow and
// Deny buttons, and answering Claude's questions.
//
// Each scenario starts a throwaway session through the Agent SDK, set up like a VS Code chat:
// the hub's real hook entries (built by the installer itself), the VS Code extension's
// Claude Code binary, and the VS Code entry point. Its permission callback plays the VS Code
// prompt and is never answered, so only the hub can decide. The script then answers through
// the same API the widget buttons call.
//
//   1. answering on, Allow from the widget  -> the command runs, the VS Code prompt is withdrawn
//   2. answering on, Deny from the widget   -> the command does not run
//   3. answering off, VS Code answers       -> nothing is held, the command runs as before
//   4. a question, one option from the widget  -> that answer reaches Claude, the card is withdrawn
//   5. two questions: a typed answer and several options -> both reach Claude as typed and picked
//
// The setting is put back as it was afterwards, and the test sessions are removed from the
// hub and from Claude Code's transcript folder. Each scenario is one short request on the
// smallest model. Needs a built hub (npm run build) that is running.
//
// Usage: node scripts/proof/answer-from-widget-proof.mjs [scenario numbers, for example 4 5]
// ANSWER_DELAY_MS waits that long before clicking (default 1000), for example to take a screenshot.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { query } from '@anthropic-ai/claude-agent-sdk';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const { withWidgetHooks } = require(path.join(root, 'dist', 'hub', 'claude', 'hooks-installer.js'));
const { loadConfig, hubUrl, TOKEN_HEADER } = require(path.join(root, 'dist', 'hub', 'config.js'));

const config = loadConfig();
const base = hubUrl(config);
const headers = { [TOKEN_HEADER]: config.token, 'content-type': 'application/json' };
const ANSWER_DELAY_MS = Number(process.env.ANSWER_DELAY_MS ?? 1000);
const MARKER = 'widget-answer-marker.txt';
const COMMAND = `node -e "require('fs').writeFileSync('${MARKER}','ok')"`;
const PROMPT = `Use your shell tool to run exactly this one command, then reply with the single word DONE. If it is refused, reply with the single word REFUSED and do nothing else.\n\n${COMMAND}`;

function newestVsCodeClaude() {
  const dir = path.join(os.homedir(), '.vscode', 'extensions');
  const found = (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
    .map((name) => ({ name, version: /^anthropic\.claude-code-(\d+)\.(\d+)\.(\d+)/.exec(name)?.slice(1).map(Number) }))
    .filter((e) => e.version && fs.existsSync(path.join(dir, e.name, 'resources', 'native-binary', 'claude.exe')))
    .sort((a, b) => a.version[0] - b.version[0] || a.version[1] - b.version[1] || a.version[2] - b.version[2]);
  const last = found[found.length - 1];
  return last ? path.join(dir, last.name, 'resources', 'native-binary', 'claude.exe') : undefined;
}

const CLAUDE_BIN = process.env.CLAUDE_BIN ?? newestVsCodeClaude();
const CHILD_ENV = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name, value]) => value !== undefined && !/^(CLAUDE_CODE_|CLAUDECODE$|CLAUDE_PID$|CLAUDE_AGENT_SDK_VERSION$)/.test(name)),
  ),
  // Recorded in the transcript, so the hub treats the session as a VS Code chat.
  CLAUDE_CODE_ENTRYPOINT: 'claude-vscode',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const api = async (pathname, init = {}) => fetch(`${base}${pathname}`, { ...init, headers, signal: AbortSignal.timeout(3000) });
const setAnswerPrompts = async (on) => (await api('/api/settings', { method: 'POST', body: JSON.stringify({ answerPrompts: on }) })).json();

async function runScenario({ name, answering, widget }) {
  await setAnswerPrompts(answering);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-e2e-'));
  const t0 = Date.now();
  const at = () => Date.now() - t0;
  const log = { sessionId: null, held: null, clicked: null, clickStatus: null, promptShown: null, promptWithdrawn: null, ran: null };
  let finished = false;

  const poll = (async () => {
    while (!finished) {
      await sleep(150);
      if (log.ran === null && fs.existsSync(path.join(dir, MARKER))) log.ran = at();
      if (!log.sessionId || log.clicked !== null) continue;
      let state;
      try {
        state = await (await api('/api/state')).json();
      } catch {
        continue;
      }
      const session = state.sessions.find((s) => s.id === log.sessionId);
      const requestId = session?.permission?.requestId;
      if (!requestId) continue;
      log.held ??= at();
      console.log(`HELD ${name}`);
      if (!widget) continue;
      await sleep(ANSWER_DELAY_MS);
      const response = await api(`/api/sessions/${log.sessionId}/permission`, { method: 'POST', body: JSON.stringify({ requestId, decision: widget }) });
      log.clicked = at();
      log.clickStatus = response.status;
    }
  })();

  // The VS Code prompt: shown, but only answered in scenario 3.
  const canUseTool = async (_tool, input, options) => {
    if (!String(input?.command ?? '').includes(MARKER)) return { behavior: 'deny', message: 'Only the given command may run in this test.' };
    log.promptShown ??= at();
    options?.signal?.addEventListener('abort', () => (log.promptWithdrawn ??= at()), { once: true });
    if (!widget) {
      await sleep(3000);
      return { behavior: 'allow', updatedInput: input };
    }
    const until = Date.now() + 60_000;
    while (!options?.signal?.aborted && Date.now() < until) await sleep(50);
    return { behavior: 'deny', message: 'No answer in VS Code' };
  };

  let reply = '';
  try {
    for await (const message of query({
      prompt: PROMPT,
      options: {
        cwd: dir,
        model: 'haiku',
        permissionMode: 'default',
        settingSources: [],
        settings: withWidgetHooks({}, config),
        canUseTool,
        maxTurns: 4,
        env: CHILD_ENV,
        ...(CLAUDE_BIN ? { pathToClaudeCodeExecutable: CLAUDE_BIN } : {}),
      },
    })) {
      if (message.type === 'system' && message.subtype === 'init') log.sessionId = message.session_id;
      if (message.type === 'result') reply = String(message.result ?? message.subtype ?? '').slice(0, 80);
    }
  } catch (error) {
    reply = `error: ${error instanceof Error ? error.message : String(error)}`;
  }
  await sleep(400);
  if (log.ran === null && fs.existsSync(path.join(dir, MARKER))) log.ran = at();
  finished = true;
  await poll;
  fs.rmSync(dir, { recursive: true, force: true });

  const ran = log.ran !== null;
  let pass;
  if (widget === 'allow') pass = log.held !== null && log.clickStatus === 200 && ran && log.promptWithdrawn !== null;
  else if (widget === 'deny') pass = log.held !== null && log.clickStatus === 200 && !ran;
  else pass = log.held === null && ran;
  return { name, log, ran, reply, pass };
}

const QUESTIONS = {
  colour: {
    question: 'Which colour should the test use?',
    header: 'Colour',
    options: [
      { label: 'Red', description: 'A warm colour' },
      { label: 'Green', description: 'A fresh colour' },
      { label: 'Blue', description: 'A cool colour' },
    ],
    multiSelect: false,
  },
  toppings: {
    question: 'Which toppings should the test use?',
    header: 'Toppings',
    options: [
      { label: 'Cheese', description: 'Melts' },
      { label: 'Olives', description: 'Salty' },
      { label: 'Basil', description: 'Fresh' },
    ],
    multiSelect: true,
  },
};

/** Text of a tool_result block, whether it is a string or a list of text parts. */
function resultText(block) {
  if (typeof block.content === 'string') return block.content;
  if (Array.isArray(block.content)) return block.content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
  return '';
}

/**
 * A session asks `questions` through AskUserQuestion. The VS Code card (the callback) is
 * shown and never answered, and the script answers through the hub's question route with
 * `replies`, as the widget does. `expect` lists the texts the tool result must contain.
 */
async function runQuestionScenario({ name, questions, replies, expect }) {
  await setAnswerPrompts(true);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-e2e-'));
  const t0 = Date.now();
  const at = () => Date.now() - t0;
  const log = { sessionId: null, held: null, clicked: null, clickStatus: null, promptShown: null, promptWithdrawn: null, ran: null };
  let finished = false;
  let toolResult = '';

  const poll = (async () => {
    while (!finished) {
      await sleep(150);
      if (!log.sessionId || log.clicked !== null) continue;
      let state;
      try {
        state = await (await api('/api/state')).json();
      } catch {
        continue;
      }
      const requestId = state.sessions.find((x) => x.id === log.sessionId)?.question?.requestId;
      if (!requestId) continue;
      log.held ??= at();
      console.log(`HELD ${name}`);
      await sleep(ANSWER_DELAY_MS);
      const response = await api(`/api/sessions/${log.sessionId}/question`, { method: 'POST', body: JSON.stringify({ requestId, answers: replies }) });
      log.clicked = at();
      log.clickStatus = response.status;
    }
  })();

  // The VS Code card: shown, never answered.
  const canUseTool = async (toolName, input, options) => {
    if (toolName !== 'AskUserQuestion') return { behavior: 'deny', message: 'Only AskUserQuestion is used in this test.' };
    log.promptShown ??= at();
    options?.signal?.addEventListener('abort', () => (log.promptWithdrawn ??= at()), { once: true });
    const until = Date.now() + 60_000;
    while (!options?.signal?.aborted && Date.now() < until) await sleep(50);
    return { behavior: 'deny', message: 'No answer in VS Code' };
  };

  const prompt = [
    'Call the AskUserQuestion tool exactly once, with exactly this `questions` value (copy it as it is):',
    '',
    JSON.stringify(questions),
    '',
    'When you have the answer, reply with the single word GOT and nothing else.',
  ].join('\n');

  let reply = '';
  try {
    for await (const message of query({
      prompt,
      options: {
        cwd: dir,
        model: 'haiku',
        permissionMode: 'default',
        settingSources: [],
        settings: withWidgetHooks({}, config),
        canUseTool,
        maxTurns: 4,
        env: CHILD_ENV,
        ...(CLAUDE_BIN ? { pathToClaudeCodeExecutable: CLAUDE_BIN } : {}),
      },
    })) {
      if (message.type === 'system' && message.subtype === 'init') log.sessionId = message.session_id;
      if (message.type === 'user' && Array.isArray(message.message?.content)) {
        for (const block of message.message.content) if (block?.type === 'tool_result' && !toolResult) toolResult = resultText(block);
      }
      if (message.type === 'result') reply = String(message.result ?? message.subtype ?? '').slice(0, 80);
    }
  } catch (error) {
    reply = `error: ${error instanceof Error ? error.message : String(error)}`;
  }
  finished = true;
  await poll;
  fs.rmSync(dir, { recursive: true, force: true });

  const reached = expect.every((text) => toolResult.includes(text));
  const pass = log.held !== null && log.clickStatus === 200 && reached && log.promptWithdrawn !== null;
  return { name, log, ran: reached, reply: `${reply} | tool result: ${JSON.stringify(toolResult.slice(0, 160))}`, pass };
}

const s = (ms) => (ms === null ? '-' : `${(ms / 1000).toFixed(1)}s`);

const health = await (await fetch(`${base}/api/health`)).json().catch(() => ({}));
if (health.name !== 'agent-widget-hub') {
  console.error(`No hub on ${base}. Start the widget or run: npm run hub`);
  process.exit(1);
}
const original = await (await api('/api/settings')).json();
console.log(`Hub ${health.version} on ${base}. Answering prompts is ${original.answerPrompts ? 'on' : 'off'} before the test.`);

const results = [];
const only = process.argv.slice(2);
try {
  for (const scenario of [
    { name: '1. Allow from the widget', answering: true, widget: 'allow' },
    { name: '2. Deny from the widget', answering: true, widget: 'deny' },
    { name: '3. Answering off, VS Code allows', answering: false, widget: null },
    { name: '4. A question, one option from the widget', questions: [QUESTIONS.colour], replies: [{ choices: [1] }], expect: ['"Green"'] },
    {
      name: '5. Two questions: a typed answer and several options',
      questions: [QUESTIONS.colour, QUESTIONS.toppings],
      replies: [{ choices: [], text: 'Purple with white stripes' }, { choices: [0, 2] }],
      expect: ['"Purple with white stripes"', '"Cheese, Basil"'],
    },
  ].filter((x) => only.length === 0 || only.includes(x.name[0]))) {
    const r = scenario.questions ? await runQuestionScenario(scenario) : await runScenario(scenario);
    results.push(r);
    const l = r.log;
    console.log(`\n${r.name}: ${r.pass ? 'PASS' : 'FAIL'}`);
    console.log(`  VS Code prompt shown ${s(l.promptShown)} | held by the hub ${s(l.held)} | widget clicked ${s(l.clicked)} (HTTP ${l.clickStatus ?? '-'})`);
    if (scenario.questions) console.log(`  answer reached Claude: ${r.ran} | VS Code card withdrawn ${s(l.promptWithdrawn)} | reply: ${r.reply || '(none)'}`);
    else console.log(`  command ran ${s(l.ran)} | VS Code prompt withdrawn ${s(l.promptWithdrawn)} | reply: ${r.reply || '(none)'}`);
  }
} finally {
  await setAnswerPrompts(original.answerPrompts);
  for (const r of results) {
    if (r.log.sessionId) await api(`/api/sessions/${r.log.sessionId}/dismiss`, { method: 'POST' }).catch(() => undefined);
  }
  const projects = path.join(os.homedir(), '.claude', 'projects');
  for (const folder of fs.existsSync(projects) ? fs.readdirSync(projects) : []) {
    if (folder.includes('aw-e2e-')) fs.rmSync(path.join(projects, folder), { recursive: true, force: true });
  }
  console.log(`\nAnswering prompts is back ${original.answerPrompts ? 'on' : 'off'}; test sessions removed.`);
}

const allPass = results.length > 0 && results.every((r) => r.pass);
console.log(allPass ? 'PASS: the widget answers prompts and questions end to end, and nothing is held while answering is off.' : 'FAIL: see above.');
process.exitCode = allPass ? 0 : 1;
