# Architecture

This document explains how Agent Widget is put together and why. Read [README.md](../README.md) first for what the tool does.

## The main idea: one hub, many screens

```
                         ┌──────────────────────────────┐
 Claude Code             │             HUB              │
 (VS Code, Claude app,   │  background Node process     │
  terminal)  ──hooks───▶ │                              │ ◀── SSE + HTTP ──▶ desktop widget
                         │  ClaudeSource ─┐             │                    (Electron window)
 Codex                   │                ├▶ SessionStore ─▶ HubServer
 session files ──read──▶ │  CodexWatcher ─┘             │ ◀── SSE + HTTP ──▶ phone web app
                         │                              │                    (planned)
                         └──────────────────────────────┘
```

The **hub** is a background program that owns all state. A **screen** is anything that shows that state and sends small commands back. Today there is one screen, the desktop widget. The phone web app will be a second one.

Reasons for the split:

- The hub keeps tracking while the widget is closed, hidden or restarting.
- The same web UI can be served to a phone later without rewriting anything.
- The hub can eventually start at boot, before anyone signs in, which a window cannot.

The rule that follows: **a screen never reads agent data from anywhere but the hub's API**. The desktop shell adds only things a browser cannot do (window placement, the tray icon, opening VS Code).

## Parts

### Hub (`src/hub/`)

| File | Role |
|---|---|
| `main.ts` | Entry point. Loads the config, wires the parts together, starts the server. |
| `config.ts` | Config folder, port and secret token. |
| `server.ts` | HTTP server: hook endpoint, API, event stream, static UI files. |
| `store.ts` | `SessionStore`, the in-memory list of sessions. Announces every change. |
| `persist.ts` | Saves the list to disk and reads it back after a restart. |
| `settings.ts` | The user's settings (`~/.agent-widget/settings.json`), currently whether prompts can be answered from a screen. |
| `claude/permissions.ts` | `PermissionDesk`: holds permission prompts and questions open so a screen can answer them, and lets go when the chat moves on. `buildAnswers` turns a screen's replies into Claude Code's answer format. |
| `session.ts` | Helpers for building and updating a session object. |
| `text.ts` | Small text helpers. |
| `cli.ts` | Commands for installing hooks and checking or stopping the hub. |
| `claude/source.ts` | Claude Code adapter: applies hook events, reads titles from transcripts. |
| `claude/reducer.ts` | What each hook event means for a session. Pure function. |
| `claude/describe.ts` | Turns a tool call into a short readable step. |
| `claude/transcript.ts` | Reads a session's title, folder and host from its transcript file. |
| `claude/hooks-installer.ts` | Adds and removes the hooks in Claude Code's settings. |
| `codex/watcher.ts` | Codex adapter: follows Codex session files. |
| `codex/reducer.ts` | What each line of a Codex session file means. Pure function. |
| `usage/monitor.ts` | `UsageMonitor`: keeps the plan usage of Claude and Codex and announces changes. |
| `usage/claude.ts` | Claude plan usage: the usage endpoint behind `/usage`, with the Claude app's own record as the fallback. |
| `usage/codex.ts` | Codex plan usage, from the `rate_limits` in its session files. |

### Screens

| Path | Role |
|---|---|
| `src/ui/` | The web UI: a React app built by Vite into `dist/ui` and served by the hub. |
| `src/desktop/main.ts` | The Electron shell: window, tray, starting the hub. |
| `src/desktop/preload.ts` | The few functions the page may call in the shell. |
| `src/desktop/vscode.ts` | Bringing a VS Code chat tab to the front. |
| `src/ui/drag.ts` | Moving the widget and setting its height by dragging. |
| `src/ui/appearance.ts` | Each chat's character: a colour per project and a shape per chat, distinct within a project and repeated on screen only once all shapes are in use. |

Project colours are assigned in the screen, not in the hub, and remembered in that screen's local storage. With one screen that is enough. Before the phone web app exists, the assignment should move into the hub so the phone and the desktop show the same colours. The assignment functions in `appearance.ts` are pure, so they can move as they are.

### Shared (`src/shared/types.ts`)

The `AgentSession` type and the event-stream messages. Both the hub and the UI import it, so it must not depend on Node or on the browser.

## Providers and hosts

A **provider** is an agent product. Each provider has an adapter in the hub that turns the provider's own signals into the common `AgentSession` shape.

| Provider | Signal | Adapter |
|---|---|---|
| `claude-code` | Hook events over HTTP, plus the transcript file for the title, host and model | `claude/source.ts` |
| `codex` | Lines appended to `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`, plus `session_index.jsonl` for titles | `codex/watcher.ts` |

A **host** is the program a session runs in. It decides how the widget labels the session and whether it can jump to it.

| Host | Detected from | Jump |
|---|---|---|
| `vscode` | Transcript `entrypoint` is `claude-vscode` | Yes |
| `desktop` | Transcript `entrypoint` is `claude-desktop` | Not yet |
| `terminal` | Transcript `entrypoint` is `cli` | No |
| `sdk` | Transcript `entrypoint` starts with `sdk` | No |
| `codex-desktop`, `codex-vscode`, `codex-cli` | Codex `originator` field | Not yet |

Adding a provider means writing an adapter that calls `store.mutate(...)`. Nothing in the server or the UI needs to change.

### Model and effort

`AgentSession.model` and `effort` hold the model id and reasoning effort as the provider writes them (`claude-opus-5-5`, `xhigh`). The screen turns them into "Opus 5.5 · Extra high" (`modelName` and `effortName` in `src/ui/format.ts`).

- **Claude Code.** No hook carries the model. Every assistant line of the transcript does (`message.model`), and Claude Code adds the effort it asked for (`effort`, with `perTurnEffort` beside it). The hub takes both from the latest reply of the main conversation each time it re-reads the transcript after a hook. Subagent replies (`isSidechain`) are skipped because they often run on another model, and so are Claude Code's own `<synthetic>` messages. A model switched with `/model` shows after the next reply. The `api-request` lines also name a model, but requests Claude Code makes for itself may be among them, so they are not used.
- **Codex.** Each turn starts with a `turn_context` line carrying `model` and `effort` (also inside `collaboration_mode.settings.reasoning_effort`, which is read when the plain field is missing).
- Both values are checked against a short id pattern before they are kept, because transcripts and session files are outside input. When the end of a transcript holds no reply (a new chat, or one very large tool result filling the 512 KB the hub reads), the last known model is kept.

### Why Claude Code uses hooks and Codex uses files

Claude Code has a documented hook system that pushes every event the moment it happens, and it is the only way to answer a permission prompt from outside (see [HOOKS.md](HOOKS.md)). One hook configuration in the user's settings covers the VS Code extension, the Claude desktop app's Code tab and the terminal, because all three run Claude Code with the same settings.

Codex was found to write a complete event log per conversation, so the adapter only reads files and changes nothing in Codex's configuration. This has limits:

- Codex writes an item when it has finished, not when it starts. The widget shows the latest finished step instead of the running one.
- Approval prompts were not found in the files, so the widget cannot show "needs permission" for Codex.
- The file format is not a published contract and may change between Codex versions.
- Threads Codex starts on its own, such as its automatic approval reviewer, are skipped.

How the files are followed:

- Files already being followed, and the folders of today and yesterday, are checked every two seconds.
- Codex keeps appending to a thread's file in the folder of the day the thread was created. So once a minute every day-folder is scanned for files that changed recently, which is how a thread resumed weeks later is found.
- A file whose first line is still being written is looked at again on the next pass instead of being given up on.
- Lines are split on bytes, so a character that arrives in two reads is not corrupted.
- A file that disappears or is locked is skipped for that pass and logged. It never stops the hub.

## The session model

Every provider is reduced to the same object (`AgentSession` in `src/shared/types.ts`):

| Field | Meaning |
|---|---|
| `status` | `working`, `needs_permission`, `asking`, `idle` or `ended` |
| `activity` | One line describing what the agent is doing now |
| `title`, `titleSource` | The chat's name and where it came from (`ai`, `prompt` or `folder`) |
| `tasks` | The agent's own plan, which drives the progress ruler |
| `steps` | The latest tool calls, at most 40 |
| `terminal` | The last shell command and the end of its output |
| `permission`, `question` | What the agent is blocked on, if anything |
| `unread` | True from the moment the agent finishes a turn until the user looks at it or it works again |
| `host`, `cwd`, `project` | Where it runs |
| `dismissed` | Hidden by the user until it becomes active again |

Status changes for Claude Code:

```
SessionStart ─▶ idle ──UserPromptSubmit──▶ working ──Stop──▶ idle
                                            │   ▲
                       PermissionRequest ───┤   ├── PostToolUse / next event
                                            ▼   │
                                  needs_permission
                                            │   ▲
              PreToolUse(AskUserQuestion) ──┤   ├── PostToolUse
                                            ▼   │
                                          asking
any state ──SessionEnd──▶ ended (removed after two minutes)
```

The reducers (`claude/reducer.ts`, `codex/reducer.ts`) are pure functions: session in, event in, new session out. They hold all the meaning and are covered by tests.

Rules in the Claude Code reducer that are easy to get wrong:

- **A prompt belongs to one tool call.** Several tool calls can run at once, and subagents share the session's id. A permission prompt is therefore only cleared by the completion of the call it belongs to (matched by tool name and input, because the prompt event carries no call id), by the same agent moving on to a new call more than 1.5 seconds later (which means the prompt was answered or denied), or by the end of the turn. Other calls finishing leave it alone.
- **Background subagents do not revive a finished session.** A subagent can keep using tools after the main agent has ended its turn. Those events add steps but the session stays "finished".
- **`SessionStart` means "at the prompt"**, except when its source is `compact`, which happens in the middle of a turn.
- **`idle_prompt` is the safety net.** Claude Code sends no `Stop` when a turn is interrupted or a permission is denied. The idle notice, about a minute later, ends the turn in the widget.
- **Nothing is sent when a prompt is answered.** After the user allows a command in VS Code, the row keeps saying "needs permission" until that command finishes. For a long command this is visibly late. It goes away once the widget answers prompts itself.

`unread` is set when a turn ends (`Stop`, or Codex's `task_complete`) and cleared when the agent works again or when a screen calls the `seen` route. Screens pin unread sessions under the blocked ones.

### Housekeeping

`SessionStore.sweep` runs every 30 seconds:

- a closed session is removed two minutes after it ended
- a finished session nobody touched for twelve hours is removed
- a session that still says "working" after three hours without any event is set to idle, because it most likely stopped without reporting it
- a session blocked on a prompt is never touched, however long the user is away

### Answering a permission prompt or a question

```
Claude Code ──PermissionRequest──▶ hub holds the call ──requestId──▶ screen shows Allow / Deny,
     │                                   ▲                           or the question form
     └─ shows its own prompt or          │                                   │
        question card in the chat        └──── POST .../permission ◀─────────┘
                                               or .../question
```

1. A `PermissionRequest` arrives. If answering is on and the tool is not a plan approval, the server applies the event to the store as usual (the session becomes "needs permission", or "asking" for a question) and asks the `PermissionDesk` to hold the call.
2. The desk checks that the session runs in VS Code or the Claude app (reading the transcript if the host is not known yet) and that the prompt is the one the session is showing. It then keeps the response open and adds a `requestId` to the session's `permission` or `question`. For a question it also keeps Claude's original tool input. Screens see the id and show the buttons or the question form.
3. A click sends `{ requestId, decision }`, or for a question `{ requestId, answers }` with one `{ choices, text? }` per question. The desk writes the decision on the held response. For a question that is `allow` with the original input plus the `answers` map, built by `buildAnswers`. It marks the prompt as answered (`answeredWith`, or `answered` for a question), and the session goes back to "working".
4. Whenever the session changes, the desk compares: if the session no longer shows that prompt (the reducer cleared or replaced it), the held call is answered with an empty body. This covers an answer given in the chat, which Claude Code does not report directly.
5. Closing the connection (session ended, hook timed out), the 25-minute limit and hub shutdown all release the call too.

The proof that this is safe is in [PROOF-TEST.md](PROOF-TEST.md), sections 10 to 12.

**Typing an answer.** The widget window never takes keyboard focus, so clicking it does not interrupt typing elsewhere. A typed answer is the one exception. Clicking **Type your own answer**, or the text box, asks the shell to make the window focusable and focus it (`lendKeyboard` in `src/desktop/main.ts`). Sending, Escape, or clicking anywhere else makes it unfocusable again, and after sending, focus goes back to the window below. On Windows, making a window focusable also puts it in the taskbar, so the shell takes it out again straight away.

### Plan usage

The widget shows how much of each subscription's limits is used, and when each window starts over. Screens get the numbers in the snapshot (`usage`) and in `usage` events, like everything else.

- **Claude.** Every 3 minutes the hub asks the endpoint that Claude Code's own `/usage` reads, `GET https://api.anthropic.com/api/oauth/usage`, with the login token Claude Code keeps in `~/.claude/.credentials.json` and the header `anthropic-beta: oauth-2025-04-20`. The answer has a `limits` list with `kind` (`session` is the five-hour window, then `weekly_all`, and `weekly_scoped` for one model), `percent`, `resets_at`, `severity` and `is_active`. Older answers have named windows (`five_hour`, `seven_day`, …), which are read when the list is missing. A model's own limit that is not in force is left out. The endpoint is not a published API, so the answer is read defensively. The path and header were taken from Claude Code itself (see [PROOF-TEST.md](PROOF-TEST.md), section 14).
- **The token.** The hub only reads it. It never refreshes it, because a refresh replaces the refresh token and could sign Claude Code out. A token that has expired, or expires within a minute, is not used: the hub waits for Claude Code to renew it. The token goes to that one address over HTTPS and is never logged, stored or sent to a screen.
- **Fallback.** Without a usable token, or when the endpoint fails, the hub reads the Claude app's record, `%APPDATA%\Claude\plan-usage-history.json`, if it is newer than the last endpoint answer. It holds samples with the five-hour and seven-day percentages and no reset times. Otherwise the last numbers stay, with their time. After "too many requests" the hub skips four rounds.
- **Codex.** Every minute the hub looks at the end of the five most recently changed session files for the newest `token_count` line. Its `rate_limits` carry the five-hour (`primary`) and weekly (`secondary`) windows, their reset times and the plan. Files that have not changed are not read again. The numbers are as of the last Codex reply.
- **On screen.** A strip at the bottom of the panel shows one line per limit: a bar, the share used and the reset ("in 2 h 14 min", or the weekday and time when it is a day or more away). A window whose reset time has passed since the numbers were taken shows 0% and "started over". Old numbers get a note ("as of the last task, 6 days ago"). The gauge button in the header hides the strip.

### Surviving a restart

The list lives in memory, so without help a restart of the hub (an update, a reboot, a crash) would forget every chat that is open but quiet. To prevent that, the store is written to `~/.agent-widget/sessions.json` at most every 1.5 seconds after a change, and once more on shutdown. The file is written under a temporary name and renamed.

On start the hub reads the file back, skipping closed sessions, sessions older than twelve hours and anything that does not look like a session. A session that was busy when it was saved may have finished while the hub was away, so each Claude Code session is checked against the end of its transcript (`reconcileRestored` in `claude/source.ts`):

- one that was not busy comes back unchanged
- one that was busy and is still in the middle of a turn stays as it was (a working one only if its transcript changed in the last five minutes)
- one whose turn has ended comes back as finished, and is flagged "your turn" if it ended with a normal reply, because the widget never showed that result

A saved session never replaces one that is already in the store. Dismissed sessions are saved too, so they stay dismissed.

What a restart cannot recover: a chat that was closed while the hub was not running. No close event was received, so it comes back as finished and stays until it is removed by hand or ages out.

When the hub starts, it also lists Claude Code transcripts changed in the last 20 minutes so chats that are already open appear straight away. The first time, when there is no saved list yet, it looks back twelve hours instead. For each one it reads the end of the transcript to tell whether the conversation stops on a finished reply or in the middle of a turn, and skips sessions started by scripts and sessions whose folder no longer exists. This is a guess that the next hook event replaces. Such sessions are not flagged as unread, because the hub cannot know whether the user has already seen them.

## The hub's HTTP API

The server listens on `127.0.0.1:47615` only.

| Method and path | Auth | Purpose |
|---|---|---|
| `GET /api/health` | None | Tells a caller that a hub is running. Returns name, version and process id. With `?nonce=<hex>` it also returns a proof that the process holds the token. |
| `POST /hooks/claude` | Token | Receives one Claude Code hook event. Always answers `200` with an empty body. |
| `GET /api/state` | Token | The current list of sessions, the settings and the plan usage. |
| `GET /api/events` | Token | Live stream (Server-Sent Events): a `snapshot`, then `session` and `removed` messages. |
| `GET /api/stats` | Token | Counters: hooks received, by event, connected screens. |
| `POST /api/sessions/:id/dismiss` | Token | Hides a session. |
| `POST /api/sessions/:id/seen` | Token | Records that the user has looked at a finished session. |
| `POST /api/sessions/:id/permission` | Token | Answers a held prompt: `{ "requestId": "...", "decision": "allow" \| "deny" }`. 200 when the answer was sent, 409 when the prompt was already settled. |
| `POST /api/sessions/:id/question` | Token | Answers a held question: `{ "requestId": "...", "answers": [{ "choices": [1] }, { "choices": [0, 2], "text": "..." }] }`, one entry per question, options by position. 200 when sent, 400 when the answers do not fit the question (it stays open), 409 when it was already settled. |
| `GET /api/settings`, `POST /api/settings` | Token | Reads or changes the settings, such as `{ "answerPrompts": true }`. Screens are told about a change on the event stream. |
| `POST /api/shutdown` | Token | Stops the hub. |
| `GET /` and other paths | None | The built UI files from `dist/ui`. |

Updates to one session are sent to screens at most once every 100 ms, so a burst of tool calls becomes one message.

Server-Sent Events were chosen over WebSockets because the stream only flows one way, the browser reconnects by itself, it needs no extra library, and it passes through ordinary HTTP proxies and tunnels, which matters for the phone later.

## Security model

The hub handles sensitive data (shell commands and their output) and, in a later phase, will be able to approve commands. The rules in this version:

- **Loopback only.** The server binds to `127.0.0.1`. Nothing outside the computer can connect.
- **Shared token.** Every route that reads or changes anything requires the token from `~/.agent-widget/config.json`. Hooks and the CLI send it in the `x-agent-widget-token` header. The desktop shell sets it as an `HttpOnly`, `SameSite=Strict` cookie, because an event stream cannot carry custom headers. The hook route accepts the header only, never the cookie.
- **Proof of identity.** Before the shell hands over the cookie, and before a second hub decides one is already running, the caller sends a random value and checks that the answer is an HMAC of it made with the token. Another program listening on the port cannot produce that.
- **Input from outside is checked at the boundary.** A hook body must be an object with a session id. Fields of the wrong type are dropped, long values are capped, and an event that still causes an error is logged and discarded without affecting the next one.
- **Transcript paths are restricted.** A hook names the transcript file of its session. The hub only opens `.jsonl` files inside `~/.claude/projects`.
- **Host check.** Requests whose `Host` header is not `127.0.0.1` or `localhost` are refused. This blocks DNS rebinding, where a web page tricks the browser into calling the hub under another name.
- **Origin check.** State-changing requests that carry an `Origin` other than the hub's own are refused, so a web page cannot send commands with the user's cookie.
- **No cross-origin access.** The server sends no CORS headers.
- **Answering is opt-in and narrow.** The hook endpoint returns an empty `200` ("no opinion") for every call, except a permission prompt or a question from a chat in VS Code or the Claude app's Code tab while the user has turned on answering from the widget. Such a call is kept open until the user answers in the widget, or the chat moves on. The answer is only sent for the exact prompt it was for (the request id), so a late or repeated click changes nothing. Answers to questions are checked against the original question and are not logged. Plan approvals and terminal sessions are never answered from the hub.
- **Static files.** Paths are resolved inside `dist/ui` and anything outside is refused. The page is sent with a content security policy that only allows its own files and connections to the hub, and forbids framing.
- **No caching.** API responses are marked `no-store`.
- **Electron.** The page runs sandboxed with context isolation and no Node access. It can call a fixed handful of functions (resize, open a session, hide, and the three drag calls). The shell accepts them only from the hub's page in the widget's main frame and checks every argument. Navigation and redirects away from the hub, new windows and all permission requests are refused. A folder path from the page is only used if it is on a local drive.
- **A fault does not stop the hub.** Unexpected errors are written to the log and the hub keeps running.
- **One outgoing request.** The hub's only connection to the internet is the plan usage request to `api.anthropic.com` every 3 minutes, carrying the Claude login token (see "Plan usage"). The token is read from Claude Code's credentials file each time, and never refreshed, logged, stored or passed to a screen. Without that file the hub makes no outgoing request at all.

The token is stored in plain text in two files in the user's profile: `~/.agent-widget/config.json` and, inside the hook entries, `~/.claude/settings.json`. Anything running as the same Windows user can read both. That is accepted: such a program could already read the transcripts directly. To replace the token, delete `config.json`, start the hub and run `npm run hooks:install`.

Opening the hub to a phone changes this picture and needs its own design (a real login in front of the hub, a paired device, an audit log, and no way to switch an agent to bypass-permissions remotely). That work is planned in [PLANNING.md](../PLANNING.md) and must not be done by simply exposing the current port.

## The desktop shell

- **Window.** Frameless, transparent, always on top, not shown in the taskbar, and not focusable, so a click on the widget never takes keyboard focus from the program being typed in. Background throttling is off, so the page keeps repainting although it never has focus.
- **Staying visible.** Chromium's guess of whether a window is covered by others (`CalculateNativeWinOcclusion`) is turned off. For this small transparent window the guess went wrong while VS Code windows were switched, Chromium stopped drawing it, and a transparent window that is not drawn looks as if it had vanished. Every 15 seconds the shell also claims the top of the always-on-top layer again, without taking focus, because Windows can push even such a window back ("Show desktop", another program claiming the top). If the page's process dies, the page is loaded again.
- **Tray icon.** A click always shows the widget, puts it on top and redraws it. It used to toggle, and when the widget had vanished from view while Windows still counted it as shown, the first click hid it and seemed to do nothing.
- **Event log.** `~/.agent-widget/widget.log` records the widget starting, the window being shown or hidden, page or GPU process crashes, an unresponsive page, display changes and tray clicks. It is cut back to its last half above 256 KB.
- **Tray menu.** Show or hide, move back to the corner, **Answer prompts and questions from the widget** (the hub setting, re-read every 15 seconds), start with Windows, and the two quit options.
- **Sizing.** The page measures its panel and asks the shell to resize the window to fit. The window is anchored by its top-right corner, so it grows downwards and to the left.
- **Moving.** A window that never takes focus cannot be moved through a CSS drag region: this was tested and the window did not move. So the page reports a press and pointer movement on the header, and the shell moves the window by following the real cursor position from the operating system. Coordinates from the page are not used, because they lag while the page's own window is moving. A press that travels less than four pixels stays a normal click.
- **Height.** Dragging the grip at the bottom gives the panel a fixed height, which the window then follows. The page keeps receiving pointer events while the cursor is outside the window because it captures the pointer. The chosen height is remembered in the page's local storage.
- **Position.** Saved to `~/.agent-widget/window.json` when the widget is moved. A saved position that is no longer on any screen is ignored.
- **Hub lifecycle.** The shell starts the hub as a separate detached process if it is not running, and checks every 15 seconds that it still is.
- **Jump to a chat.** For a VS Code session the shell first asks VS Code to bring the window with the session's folder forward, then opens `vscode://anthropic.claude-code/open?session=<id>`. The extension focuses the chat tab if it is already open. The first step matters with several VS Code windows open: the link is handled by whichever window was used last, and it only finds chats that belong to the folder open in that window.

## Building

| Output | Built by | From |
|---|---|---|
| `dist/hub`, `dist/desktop`, `dist/shared` | `tsc -p tsconfig.node.json` (CommonJS) | `src/hub`, `src/desktop`, `src/shared` |
| `dist/ui` | `vite build` | `src/ui`, `src/shared` |

The Node side is CommonJS because that is the simplest fit for Electron's main and preload scripts. The UI is an ES module bundle.

## Testing

`npm test` runs the Vitest suite in `tests/`. It covers the reducers and their status rules, the tool describer, the hook installer (including on-disk behaviour), the transcript reader, start-up discovery, the Codex watcher (against temporary files), the session store, the HTTP server (authentication, origin and host checks, identity proof, the event stream, static files) and the UI's pure logic (ordering, labels, size limits).

Not covered by automated tests: the React components and the Electron shell. They were checked with screenshots (`scripts/screenshot.mjs`) and with real mouse input sent to the running widget. See [PROOF-TEST.md](PROOF-TEST.md).
