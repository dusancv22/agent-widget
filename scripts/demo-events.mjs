// Fills the widget with made-up agents, for trying the UI and for screenshots.
//
// It sends ordinary hook events to the running hub, exactly as Claude Code would, so the
// whole pipeline is exercised. The sessions use ids starting with `demo0000`. They show as
// running in VS Code but are not real chats, so their open button leads nowhere.
//
//   npm run demo           add the demo agents
//   npm run demo -- clear  remove them again
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = process.env.AGENT_WIDGET_HOME ?? path.join(os.homedir(), '.agent-widget');
const config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
const base = `http://127.0.0.1:${process.env.AGENT_WIDGET_PORT ?? config.port}`;
const headers = { 'content-type': 'application/json', 'x-agent-widget-token': config.token };

const id = (n) => `demo0000-0000-4000-8000-00000000000${n}`;
// A stand-in transcript gives each demo session a host and a generated title, like a real one.
// The hub only reads transcripts inside Claude Code's own folder, so the stand-ins go in a
// clearly named sub-folder there. `npm run demo -- clear` deletes it again.
const transcriptDir = path.join(os.homedir(), '.claude', 'projects', 'agent-widget-demo');
// One earlier reply per stand-in, so each demo agent shows a model, as real ones do.
const models = [
  ['claude-opus-5-5', 'xhigh'],
  ['claude-sonnet-5-5', 'high'],
  ['claude-fable-5-2', 'xhigh'],
  ['claude-opus-5-5', 'medium'],
  ['claude-haiku-5-5', undefined],
];
function transcript(n, title) {
  fs.mkdirSync(transcriptDir, { recursive: true });
  const file = path.join(transcriptDir, `${id(n)}.jsonl`);
  const [model, effort] = models[(n - 1) % models.length];
  const lines = [
    { type: 'user', entrypoint: 'claude-vscode', cwd: 'C:\\demo' },
    { type: 'assistant', effort, message: { model, stop_reason: 'tool_use' } },
    { type: 'ai-title', aiTitle: title },
  ];
  fs.writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  return file;
}

async function send(n, cwd, title, event) {
  const body = { session_id: id(n), cwd, transcript_path: transcript(n, title), ...event };
  const response = await fetch(`${base}/hooks/claude`, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`hub answered ${response.status}`);
}

async function clear() {
  for (let n = 1; n <= 5; n += 1) {
    await fetch(`${base}/api/sessions/${id(n)}/dismiss`, { method: 'POST', headers }).catch(() => undefined);
  }
  fs.rmSync(transcriptDir, { recursive: true, force: true });
  console.log('Demo agents removed.');
}

async function add() {
const todos = (done, current, pending) => ({
  todos: [
    ...done.map((content) => ({ content, status: 'completed' })),
    ...(current ? [{ content: current[0], activeForm: current[1], status: 'in_progress' }] : []),
    ...pending.map((content) => ({ content, status: 'pending' })),
  ],
});

// 1. Working through a plan, with a shell command that has finished.
{
  const s = (event) => send(1, 'C:\\repos\\pavilion-site', 'Rebuild the pavilion landing page', event);
  await s({ hook_event_name: 'UserPromptSubmit', prompt: 'Rebuild the landing page for the pavilion project' });
  await s({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'a1', tool_input: { file_path: 'C:\\repos\\pavilion-site\\src\\pages\\index.astro' } });
  await s({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_use_id: 'a1', tool_input: { file_path: 'C:\\repos\\pavilion-site\\src\\pages\\index.astro' } });
  await s({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_use_id: 'a2', tool_input: { file_path: 'C:\\repos\\pavilion-site\\src\\components\\Hero.astro' } });
  await s({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_use_id: 'a2', tool_input: { file_path: 'C:\\repos\\pavilion-site\\src\\components\\Hero.astro' } });
  await s({
    hook_event_name: 'PostToolUse',
    tool_name: 'TodoWrite',
    tool_use_id: 'a3',
    tool_input: todos(['Read the current page', 'Rewrite the hero section'], ['Check the build', 'Checking the build'], ['Optimise the images', 'Write the meta description']),
  });
  await s({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'a4', tool_input: { command: 'npm run build', description: 'Build the site' } });
  await s({
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_use_id: 'a4',
    tool_input: { command: 'npm run build' },
    tool_response: { stdout: 'building client (vite)\n 14 pages built in 3.21s\n Complete!' },
  });
  await s({ hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_use_id: 'a5', tool_input: { pattern: 'og:image' } });
}

// 2. Blocked on a permission prompt.
{
  const s = (event) => send(2, 'C:\\repos\\grasshopper-tools', 'Publish the panelling plugin', event);
  await s({ hook_event_name: 'UserPromptSubmit', prompt: 'Publish the panelling plugin' });
  await s({ hook_event_name: 'PostToolUse', tool_name: 'TodoWrite', tool_use_id: 'b1', tool_input: todos(['Bump the version'], ['Publish the package', 'Publishing the package'], ['Tag the release']) });
  await s({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'b2', tool_input: { command: 'yak push panelling-tools-2.4.0.yak' } });
  await s({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'yak push panelling-tools-2.4.0.yak' } });
}

// 3. Asking a question.
{
  const s = (event) => send(3, 'C:\\repos\\course-notes', 'Outline the facade lesson', event);
  const input = {
    questions: [
      {
        header: 'Order',
        question: 'Which topic should the lesson open with?',
        multiSelect: false,
        options: [{ label: 'Attractor points' }, { label: 'Panel subdivision' }, { label: 'Sun analysis' }],
      },
    ],
  };
  await s({ hook_event_name: 'UserPromptSubmit', prompt: 'Outline the facade lesson' });
  await s({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_use_id: 'c1', tool_input: input });
  await s({ hook_event_name: 'PermissionRequest', tool_name: 'AskUserQuestion', tool_input: input });
}

// 4. Finished and waiting.
{
  const s = (event) => send(4, 'C:\\repos\\render-farm', 'Fix the queue timeout', event);
  await s({ hook_event_name: 'UserPromptSubmit', prompt: 'Fix the queue timeout' });
  await s({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_use_id: 'd1', tool_input: { file_path: 'C:\\repos\\render-farm\\queue.ts' } });
  await s({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_use_id: 'd1', tool_input: { file_path: 'C:\\repos\\render-farm\\queue.ts' } });
  await s({ hook_event_name: 'Stop', last_assistant_message: 'The timeout was caused by a missing heartbeat. I added one every 20 seconds and the queue test now passes.' });
}

// 5. A second chat in the same project as the first, so they share a colour.
{
  const s = (event) => send(5, 'C:\\repos\\pavilion-site', 'Compress the gallery images', event);
  await s({ hook_event_name: 'UserPromptSubmit', prompt: 'Compress the gallery images' });
  await s({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_use_id: 'e1',
    tool_input: { command: 'npx sharp-cli -i gallery/*.jpg -o dist/gallery -q 78', description: 'Compress the gallery images' },
  });
}

console.log('Added 5 demo agents. Remove them with: npm run demo -- clear');
}

await (process.argv[2] === 'clear' ? clear() : add());
