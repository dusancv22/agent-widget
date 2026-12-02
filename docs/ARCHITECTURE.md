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
| `claude/permissions.ts` | `PermissionDesk`: holds permission prompts and questions open so a screen can answer them, and lets go when the chat moves on. Holds the prompts of the hub's own chats too (`holdCallback`). `buildAnswers` turns a screen's replies into Claude Code's answer format. |
| `agents/runner.ts` | `AgentRunner`: runs the chats Agent Widget starts itself, through the Claude Agent SDK. |
| `agents/projects.ts` | `ProjectList`: the folders a new chat can be started in. |
| `agents/input.ts` | Checks an instruction from a screen: its text and its pictures. |
| `claude/conversation.ts` | Reads a chat's latest messages from its transcript, for the thread on screens. |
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
| `remote/door.ts` | `RemoteDoor`: the phone door, a second listener that only the Cloudflare Tunnel connects to. |
| `remote/access.ts` | Checks Cloudflare Access's signed login token against the team's public keys. |
| `remote/devices.ts` | `DeviceRegistry`: paired phones and phones asking to pair. |
| `remote/config.ts` | The phone door's settings (`~/.agent-widget/remote.json`). |
| `remote/tunnel.ts` | `TunnelRunner`: runs the Cloudflare Tunnel as a child of the hub while the door is open. |
| `remote/push.ts` | `PushDesk`: phone notifications. Which states are announced and when, the phones' subscriptions, and whether the user is at the computer. |
| `remote/webpush.ts` | Web Push without a library: the message encryption of RFC 8291 and the VAPID signature of RFC 8292, with Node's crypto, and the check of a phone's subscription. |

### Screens

| Path | Role |
|---|---|
| `src/ui/` | The web UI: a React app built by Vite into `dist/ui` and served by the hub. |
| `src/desktop/main.ts` | The Electron shell: window, tray, starting the hub. |
| `src/desktop/preload.ts` | The few functions the page may call in the shell. |
| `src/desktop/vscode.ts` | Bringing a VS Code chat tab to the front, optionally with text put into its message box. |
| `src/ui/NewChat.tsx` | The New chat view: project, model, first instruction. |
| `src/ui/Composer.tsx` | The box for writing to an agent, with pictures, Send and Stop. |
| `src/ui/Thread.tsx` | A chat's latest messages in the detail view. |
| `src/ui/parse-markdown.ts` | Reads the Markdown in an agent's message into a small tree. Pure, and without a library. |
| `src/ui/Markdown.tsx` | Draws that tree as React elements, and opens web links. |
| `src/ui/chat.ts` | The calls for new chats, messages and threads, and shrinking photos before they are sent. |
| `src/ui/keyboard.ts` | Borrowing keyboard focus for a text box in the unfocusable desktop window. |
| `src/ui/drag.ts` | Moving the widget and setting its width and height by dragging. |
| `src/ui/push.ts`, `src/ui/Notifications.tsx` | The phone's notification settings: subscribing the browser, options, a test, and adding the page to the home screen. |
| `src/ui/public/sw.js` | The phone page's service worker. It only shows notifications and opens the right chat when one is tapped; it caches nothing and handles no requests. |
| `src/ui/public/manifest.webmanifest` | Makes the phone page installable as an app (name, icons, full screen). |
| `src/ui/appearance.ts` | Each chat's character: a colour per project and a shape per chat, distinct within a project and repeated on screen only once all shapes are in use. |

Project colours are assigned in the screen, not in the hub, and remembered in that screen's local storage. With one screen that is enough. Before the phone web app exists, the assignment should move into the hub so the phone and the desktop show the same colours. The assignment functions in `appearance.ts` are pure, so they can move as they are.

### Shared (`src/shared/`)

`types.ts` has the `AgentSession` type and the event-stream messages. Both the hub and the UI import it, so it must not depend on Node or on the browser. The same goes for `links.ts`, which decides which addresses may be opened: the page uses it to decide what is a link, and the shell checks again before opening one.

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
| `widget` | Set by the hub for the chats it starts itself (their transcripts say `sdk-ts`, but the hub's label stays) | Not needed: written to from the widget or the phone |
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

### Chats the widget starts

The user can start a new Claude Code chat in one of their projects from the widget or the phone, and keep writing to it there. The chat runs on the computer, in the project's folder, exactly like a chat in VS Code would: same Claude login, same settings, same CLAUDE.md files, same hooks.

```
screen ──POST /api/agents──▶ hub: ProjectList.find ─▶ AgentRunner.start ─▶ Agent SDK query()
                                                                              │ Claude Code (claude.exe)
   ◀── session (host "widget") ── store ◀── hook events (steps, Stop, …) ──────┤
   ◀── prompt with requestId ──── PermissionDesk.holdCallback ◀── canUseTool ──┘
```

1. **Where.** `ProjectList` builds the list from the projects in `~/.claude.json`, the transcript folders in `~/.claude/projects` (for when each was last used), the folders of the chats the hub shows, and other project folders next to those (children with `.git`, `package.json`, `CLAUDE.md` and the like, in a folder that holds at least two known projects). The home folder, `AppData` (temporary folders and scratch workspaces), `.claude` folders (worktrees), `node_modules` and Windows are left out. A chat can only be started in a folder on this list, compared without regard to case, after the path is written one way and `..` is refused. Each folder is marked trusted when Claude Code was told to trust it or a folder above it (`hasTrustDialogAccepted` in `~/.claude.json`). A phone can only start chats in trusted folders; in an untrusted one Claude Code runs without that folder's own settings and hooks, and its CLAUDE.md could steer an agent whose prompts are being approved on a small screen. All file checks are asynchronous and give up after 2 seconds, so a slow drive never holds up hook events.
2. **How it runs.** `AgentRunner` calls the SDK's `query()` with a fresh session id (a UUID chosen by the hub), `cwd` set to the project, `permissionMode: 'default'` (always: it overrides a `defaultMode` in the user's settings), the user, project and local settings, and Claude Code's own system prompt. The environment is the hub's without the variables that would make Claude Code think it runs inside another session or VS Code (`CLAUDE_*` and `CLAUDECODE`, except settings a user sets on purpose such as `CLAUDE_CODE_GIT_BASH_PATH`) and without `ANTHROPIC_AUTH_TOKEN`, which would send its requests through another service. `ANTHROPIC_API_KEY` is passed on when it is set and not empty. Claude Code then uses that key ahead of its stored login, which is what Anthropic asks of tools built on the Agent SDK. Without a key the chat uses the Claude Code login, like the user's other chats ([PROOF-TEST.md](PROOF-TEST.md), section 20). The SDK's own `claude.exe` (from `@anthropic-ai/claude-agent-sdk-win32-x64`) is used. The SDK is an ES module and is loaded with `import()` on first use.
3. **The session.** The runner puts the session in the store before Claude Code starts, with host `widget` and the first line of the instruction as its title. From then on the hooks report it like any other chat. The transcript says `sdk-ts`, but a known host is never replaced.
4. **Input.** The chat's input is a queue that stays open between turns. Each instruction is one SDK user message: the pictures as base64 image blocks, then the text. A message sent while a turn runs waits in the queue.
5. **Prompts.** Claude Code asks the SDK's `canUseTool` before anything that needs permission. The runner hands each request to `PermissionDesk.holdCallback`, one at a time per chat. The desk puts the prompt (or question) on the session with a `requestId`, its summary and, for an edit or a long command, its full detail, and resolves the callback when a screen answers: allow with the original input (or with the `answers` for a question), or deny. The same phone rules apply as for other chats. Since nothing else can answer these prompts, they are held whatever the "answer prompts" setting says, they wait up to 12 hours, and if the `PermissionRequest` hook replaces the prompt on the session the desk shows it again. Stopping the turn, dismissing the chat, the 12 hours and stopping the hub deny it, and take the prompt off the session. A prompt without a request id on the same session (a subagent's prompt reported by its hook, which the runner holds next) is taken off while a held one is shown, so it cannot hide it.
6. **End of a turn.** The Stop hook normally reports it. The runner reports it too, from the SDK's `result` message, for turns that end without a Stop hook: a turn stopped from a screen, an error, a computer without the hooks.
7. **Quiet chats.** A chat's process is closed after 30 minutes with no turn running and nothing waiting for an answer. Claude Code then sends `SessionEnd`, which for a `widget` chat means idle, not closed. The next message resumes the conversation from its transcript (`resume`), also after the hub restarted. At most six chats run a process at once; at the limit, the chat that has been quiet longest is closed to make room. Dismissing a chat ("Close chat") stops its process. A chat that was busy when the hub stopped is shown as stopped after the restart, with a note to send a message to carry on.
8. **Stop.** `POST /api/sessions/:id/interrupt` calls the SDK's `interrupt()`, like Escape in a chat. A prompt it was waiting on is denied.

**The thread.** `GET /api/sessions/:id/conversation` reads the last 2 MB of a Claude Code chat's transcript and returns up to 60 messages: what the user wrote (with the number of pictures) and what Claude answered in words. Tool calls and their results, subagents, meta lines and Claude Code's tagged lines are left out; one reply written as several lines is joined. Screens fetch it when the detail view opens and again when the session changes, at most every 1.5 seconds. It works for every Claude Code chat, so a phone can read what a VS Code chat answered.

**Formatting.** Claude's messages are Markdown, and the thread draws them with headings, lists, tables, code and links. What the user wrote is shown exactly as typed. The reader (`src/ui/parse-markdown.ts`) is written here instead of using a library, because the same page can approve commands on this computer, also from a phone, and the usual libraries bring dozens of packages. It follows CommonMark and GitHub's additions, except where they would hide or change what the agent wrote. For example, backslashes in Windows paths, names such as `__init__`, patterns such as `src/**/*.ts`, every table cell and the numbers of a list stay as written. The comment at the top of the file lists all the differences. The text is untrusted:

- It becomes React elements, never HTML. HTML in a message is shown as text.
- Only `http` and `https` addresses without a user name become links (`webAddress` in `src/shared/links.ts`). Pictures become links too, so nothing is loaded from elsewhere.
- A link whose label names another site shows where it really leads, and a file link whose label does not have the file's name shows its path. A phone has no tooltips.
- Backticks and brackets are paired once for the whole text, so a strange message cannot keep the page busy. Nesting is limited to eight levels of lists and quotes and eight of emphasis. A message with more than 6000 parts is shown as plain text.
- Permission prompts are not formatted. They show their exact text.

**Writing to other chats.** Only the hub's own chats take messages from screens. For a VS Code chat, the desktop widget offers a box that opens the chat with the text already in its message box, through the extension's link `vscode://anthropic.claude-code/open?session=<id>&prompt=<text>` (at most 1500 characters, checked by the shell); the user sends it there. On a phone, the detail view of a VS Code chat explains how to continue it in the Claude app with Claude Code's Remote Control (`/remote-control`).

### Plan usage

The widget shows how much of each subscription's limits is used, and when each window starts over. Screens get the numbers in the snapshot (`usage`) and in `usage` events, like everything else.

**Off by default.** The hub only reads plan usage when `AGENT_WIDGET_PLAN_USAGE` is `1`, `true`, `on` or `yes` when it starts (`planUsageEnabled` in `usage/monitor.ts`). Otherwise it creates no monitor, reads no login and asks no endpoint, and screens get an empty list and show no strip. It is an environment variable, not a hub setting, so no screen or phone can turn it on. The Claude part reads Claude Code's stored login token and asks an endpoint Anthropic has not published, so the user should choose it knowingly.

- **Claude.** Every 3 minutes the hub asks the endpoint that Claude Code's own `/usage` reads, `GET https://api.anthropic.com/api/oauth/usage`, with the login token Claude Code keeps in `~/.claude/.credentials.json` and the header `anthropic-beta: oauth-2025-04-20`. The answer has a `limits` list with `kind` (`session` is the five-hour window, then `weekly_all`, and `weekly_scoped` for one model), `percent`, `resets_at`, `severity` and `is_active`. Older answers have named windows (`five_hour`, `seven_day`, …), which are read when the list is missing. A model's own limit that is not in force is left out. The endpoint is not a published API, so the answer is read defensively. The path and header were taken from Claude Code itself (see [PROOF-TEST.md](PROOF-TEST.md), section 14).
- **The token.** The hub only reads it. It never refreshes it, because a refresh replaces the refresh token and could sign Claude Code out. A token that has expired, or expires within a minute, is not used: the hub waits for Claude Code to renew it. The token goes to that one address over HTTPS and is never logged, stored or sent to a screen.
- **Fallback.** Without a usable token, or when the endpoint fails, the hub reads the Claude app's record, `%APPDATA%\Claude\plan-usage-history.json`, if it is newer than the last endpoint answer. It holds samples with the five-hour and seven-day percentages and no reset times. Otherwise the last numbers stay, with their time. After "too many requests" the hub skips four rounds.
- **Codex.** Every minute the hub looks at the end of the five most recently changed session files for the newest `token_count` line. Its `rate_limits` carry the five-hour (`primary`) and weekly (`secondary`) windows, their reset times and the plan. Files that have not changed are not read again. The numbers are as of the last Codex reply.
- **On screen.** A strip at the bottom of the panel shows one line per limit: a bar, the share used and the reset ("in 2 h 14 min", or the weekday and time when it is a day or more away). A window whose reset time has passed since the numbers were taken shows 0% and "started over". Old numbers get a note ("as of the last task, 6 days ago"). The chevron in its corner folds it into one line that shows each provider's fullest limit; clicking that line opens it again. The header has no button for it, because with both status chips there is no room.
- **Showing and hiding.** The hub setting `showUsage` (on by default) shows or hides the strip on every screen. The tray menu's **Show plan usage** checkbox changes it. It only affects the display: the monitor keeps reading while the strip is hidden, and the setting can never start the monitor. `GET /api/stats` reports `planUsage` (whether the environment variable turned the monitor on), and the tray greys the item out without it.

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
| `GET /api/stats` | Token, computer only | Counters: hooks received, by event, connected screens. |
| `POST /api/sessions/:id/dismiss` | Token | Hides a session. |
| `POST /api/sessions/:id/seen` | Token | Records that the user has looked at a finished session. |
| `POST /api/sessions/:id/permission` | Token | Answers a held prompt: `{ "requestId": "...", "decision": "allow" \| "deny" }`. 200 when the answer was sent, 409 when the prompt was already settled. |
| `POST /api/sessions/:id/question` | Token | Answers a held question: `{ "requestId": "...", "answers": [{ "choices": [1] }, { "choices": [0, 2], "text": "..." }] }`, one entry per question, options by position. 200 when sent, 400 when the answers do not fit the question (it stays open), 409 when it was already settled. |
| `GET /api/settings`, `POST /api/settings` | Token | Reads or changes the settings, such as `{ "answerPrompts": true }`. Screens are told about a change on the event stream. |
| `GET /api/projects` | Token | Folders a new chat can be started in, most recently used first: `{ projects: [{ path, name, lastUsedAt? }] }`. |
| `POST /api/agents` | Token | Starts a chat: `{ project, text, images?: [{ mediaType, data }], model?: "default" \| "opus" \| "sonnet" \| "haiku" }`. 200 with `{ id }`; 400 for a folder not on the list or an instruction that does not pass the checks; 429 when six chats are running; 403 from a phone while answering is off. |
| `POST /api/sessions/:id/message` | Token | Sends a follow-up `{ text, images? }` to one of the hub's own chats. 409 for other chats; 403 from a phone while answering is off. |
| `POST /api/sessions/:id/interrupt` | Token | Stops the turn one of the hub's chats is running. |
| `GET /api/sessions/:id/conversation` | Token | The chat's latest messages from its transcript: `{ entries: [{ role, text, at?, images? }], truncated }`. 404 for chats without a Claude Code transcript. |
| `POST /api/shutdown` | Token, computer only | Stops the hub. |
| `GET /api/pair/status` | Token, or the phone door | `{ "paired": true }` on the computer. Through the phone door, whether this phone is paired or its request is waiting. |
| `POST /api/pairing/:id/refuse` | Token, computer only | Refuses a phone that asked to pair. There is no approve route: a phone pairs by typing the code the computer shows. |
| `GET /api/devices`, `POST /api/devices/forget-all` | Token, computer only | Lists paired phones (with whether each has notifications on), or unpairs all of them. |
| `GET /api/push` | Phone door only | This phone's notifications: `{ publicKey, on, finished, atComputer, endpointHash? }`. Screens on the computer get 404. |
| `POST /api/push` | Phone door only | `{ subscription, finished?, atComputer? }` turns notifications on for this phone (400 for a push service not on the list); without `subscription` it changes the options (409 when they are off). |
| `DELETE /api/push`, `POST /api/push/test` | Phone door only | Turns this phone's notifications off, or sends it a test notification (409 when they are off, 502 when the push service refused). |
| `POST /api/presence` | Token, computer only | The desktop shell's report `{ idleSeconds, locked }`, every 15 seconds. |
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
- **New chats ask before acting.** A chat the hub starts always runs with `permissionMode: 'default'`, only in a folder on the project list, and never with a setting that skips prompts. An instruction may not start with `/` or `!` (Claude Code's own commands). Pictures must be JPEG, PNG, GIF or WebP, checked by their first bytes, at most four and about 3.7 MB each. Instruction texts and pictures are not logged.
- **Answering is opt-in and narrow.** The hook endpoint returns an empty `200` ("no opinion") for every call, except a permission prompt or a question from a chat in VS Code or the Claude app's Code tab while the user has turned on answering from the widget. Such a call is kept open until the user answers in the widget, or the chat moves on. The answer is only sent for the exact prompt it was for (the request id), so a late or repeated click changes nothing. Answers to questions are checked against the original question and are not logged. Plan approvals and terminal sessions are never answered from the hub.
- **Static files.** Paths are resolved inside `dist/ui` and anything outside is refused. The page is sent with a content security policy that only allows its own files and connections to the hub, and forbids framing.
- **No caching.** API responses are marked `no-store`.
- **Electron.** The page runs sandboxed with context isolation and no Node access. It can call a fixed handful of functions (resize, open a session, open a web link, hide, lend the keyboard, how far the left edge can be dragged, and the three drag calls). A link is opened in the browser only if it is an `http` or `https` address without a user name, which the shell checks itself. The shell accepts them only from the hub's page in the widget's main frame and checks every argument. Navigation and redirects away from the hub, new windows and all permission requests are refused. A folder path from the page is only used if it is on a local drive.
- **A fault does not stop the hub.** Unexpected errors are written to the log and the hub keeps running.
- **Few outgoing requests.** The hub connects to the internet for the plan usage request to `api.anthropic.com` every 3 minutes, carrying the Claude login token, only when the user turned plan usage on (see "Plan usage"), and, only for phones that turned notifications on, one request per notification to that phone's push service (see "Notifications on the phone"). The login token is read from Claude Code's credentials file each time, and never refreshed, logged, stored or passed to a screen. The tunnel, run by the hub while the phone door is open, is described below.

The token is stored in plain text in two files in the user's profile: `~/.agent-widget/config.json` and, inside the hook entries, `~/.claude/settings.json`. Anything running as the same Windows user can read both. That is accepted: such a program could already read the transcripts directly. To replace the token, delete `config.json`, start the hub and run `npm run hooks:install`.

The phone does not use this port. It comes through the phone door, described next, which has its own checks. The hub's own port must never be exposed.

### The phone door

A second listener, `RemoteDoor` in `src/hub/remote/door.ts`, on 127.0.0.1:47616. It opens only when `~/.agent-widget/remote.json` is enabled and every value in it is valid (`npm run remote:setup`). Otherwise the hub opens no second port at all. A Cloudflare Tunnel on this computer forwards the public address to it, so no port is opened to the internet. Cloudflare Access puts a login (for example a Google account) in front, and adds a signed token to every request that passes.

Every request through the door must pass, in this order:

1. **The address.** The `Host` must be exactly the configured public hostname.
2. **The login, checked rather than trusted.** The `Cf-Access-Jwt-Assertion` token must be RS256-signed by one of the team's keys from `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, for this application's audience tag, from this team, unexpired, and carry an email. Keys are fetched again every hour, or when a token names a key not seen yet (at most once a minute).
3. **An account on the hub's own list** (`allowedEmails` in `remote.json`). A too-wide Access policy, such as any Google account or a one-time code sent to any address, still lets nobody else in. Without a list the door stays closed.
4. **For changes,** the page's own origin (`https://<hostname>`), and at most 60 a minute per account.
5. **A paired phone**, for everything but the page's files and pairing itself. Its device key comes in a `__Host-` cookie (`HttpOnly`, `Secure`, `SameSite=Strict`, this host only). The hub keeps only the key's SHA-256, ties it to the account the phone signed in with, renews the cookie whenever the page loads, and forgets a phone unused for 180 days.

A paired phone can then reach only a short list: the state and its live updates, switching answering off (never on), answering a prompt or a question, dismissing or marking a chat as seen, reading a chat's thread, the project list, starting, writing to and stopping the hub's own chats, and turning its own notifications on and off. A phone may only allow a prompt it could see in full: a short command (up to 100 characters, plain spacing) or a read whose summary was not cut short, or an edit, new file or longer command whose whole text the prompt carries as its detail (at most 6000 characters). Nothing with invisible characters (bidirectional controls, zero-width characters), and nothing that touches Claude Code's settings or login, `.mcp.json`, git hooks or git config, or asks to leave the sandbox (`phoneMayAllow` in `claude/permissions.ts`). On a phone the summary and the detail are always readable to their end. Anything else (a longer edit, an MCP tool call, a subagent) shows "decide this one at the computer" on the phone, and the hub refuses an Allow for it. A phone can always deny. While answering is off, a phone answers nothing and cannot start or write to chats; it can still stop the hub's own chats, the safe direction. Switching answering off also lets go of every prompt already held from a VS Code or Claude app chat. A phone can read the thread of any Claude Code chat: reading what a VS Code agent answered is one of the reasons for the phone page.

A phone's live stream lasts at most 15 minutes, or until its login token expires, and then reconnects through every check again. A phone keeps at most four streams. Unpairing closes its streams at once. Hook events, statistics, stopping the hub, the paired-phone list and approving phones are not reachable, and the hub refuses them for the door a second time (`Scope` in `server.ts`). Phones asking to pair are only shown to screens on the computer. Nothing anywhere can switch an agent into a mode that skips permissions.

**Pairing.** On the phone, "Ask the computer for a code" makes a request with a six-digit code and a secret. The secret goes to the phone in a short-lived cookie. The code is shown only in the widget on the computer, and the user types it on the phone. The right code (three tries) with the secret pairs the phone, which gets its device key once. Only someone who can see the computer's screen can finish, so a stolen login is not enough. There is no Approve button to click by mistake: the widget's banner is neutral, not marigold, and offers only Refuse. Requests expire after five minutes, each account has at most one waiting (a new one replaces it) and ten an hour.

**The tunnel.** When `remote.json` names a `tunnelConfig`, the hub starts `cloudflared --no-autoupdate --config <file> tunnel run` itself once the door is open. It restarts the tunnel when it stops, waiting 5 s, 15 s, 1 min, then 5 min after repeated failures. It stops the tunnel with the hub, and on start it stops a `cloudflared` left behind by a crashed hub (`cloudflared.pid`, checked by process name). The tunnel is useful only while the hub runs, so it is not a Windows service and needs no administrator rights. Its config file names only the phone door (`http://127.0.0.1:47616`) as the service, and a catch-all `http_status:404`. Connection news and errors go to the hub log, at most 20 lines an hour. The `--config` argument is always given, because `cloudflared` otherwise reads `~/.cloudflared/config.yml`, which on this computer belongs to another project's tunnel.

**Record.** Every change through the door, every pairing step and every refused request from a signed-in account (at most once a minute per reason) is written to `~/.agent-widget/remote.log`. Each line has the time, the account, the phone with the start of its id, the action with its decision (allow or deny, answering off, notifications on or off), and the result. The content of an answer and the address of a phone's push subscription are never written. `npm run devices` lists paired phones, and `npm run devices:forget` unpairs all of them, also while the hub is stopped.

### Notifications on the phone

`PushDesk` in `src/hub/remote/push.ts` sends Web Push notifications to paired phones that turned them on, so the phone hears about an agent with the page closed.

- **Subscribing.** The phone page registers a service worker (`src/ui/public/sw.js`) and, when the user taps "Turn on notifications", asks the browser for permission and subscribes it with the hub's public key. The subscription goes to the hub through the phone door (`POST /api/push`), so only a paired phone can subscribe, and it belongs to that phone: unpairing ends it, also when `devices.json` was removed while the hub was stopped, and so does taking the phone's account off the door's list (`allowedEmails`). One subscription per phone and per browser.
- **Notifications that stop.** A browser can renew its subscription by itself, and the push service can end one (on the owner's phone it answered 410 about a minute after notifications were turned on, around when the page was added to the home screen). The hub then keeps a note of the ended subscription: when, its address's short hash and its options, never the address. `GET /api/push` reports it as `ended` until the phone turns notifications on again or off, and the ended subscription itself is refused. The phone page checks when it opens and whenever it comes back to the front (at most once a minute): if the hub does not hold this browser's current subscription and the browser still allows notifications, the page subscribes again without asking and keeps the old options; otherwise a coral notice says that notifications stopped reaching the phone, with a link to turn them on again. `remote.log` notes such a renewal as "notifications on again". The same check runs when a test notification comes back `gone` (the test route's `reason`): Chrome may still hold a subscription the push service ended and hand it over when notifications are turned on, as it did on the owner's phone at 12:37. The page then replaces it and sends the test once more, or shows the stopped state instead of offering a test that cannot arrive.
- **What is announced.** `noticeFor` decides from a session alone: a permission prompt ("<project> needs you", with the chat's title and the tool's name), a question ("<project> has a question"), or a finished turn not looked at yet ("<project> finished", unless the phone turned that off). A prompt already answered from a screen, a seen chat and a dismissed one call for nothing. A new prompt in the same chat is a new notice. The same prompt stays one notice while the hub holds it, lets go of it, or VS Code answers it before the tool has finished: the notice is named by when the prompt began and by the tool call's own fingerprint, never by the hub's request id. Commands, paths, file contents and question texts are never in a notification, which can show on a lock screen.
- **When.** A state is announced once it has lasted 5 seconds, so an agent that moves on at once does not buzz the phone. While the user is at the computer it is held back, because the widget already shows and sounds it. The desktop shell reports every 15 seconds how long the computer has had no input and whether it is locked (`POST /api/presence`). The user counts as away after 2 minutes without input, at once when the computer is locked or put to sleep, and when no report came for a minute (the widget is closed). A held-back prompt is announced when the user leaves, for up to 12 hours; a finished chat only within 30 minutes. A phone can ask for notifications at the computer too. Each state is announced once per phone, at most 12 notifications a minute per phone, and only states that began after the phone subscribed (finished chats only after it turned them on). A failed delivery (no network, a busy push service) is tried again after 30 and 60 seconds. After a restart, what was already waiting is not announced again, but a prompt that appeared while the hub was starting is. The notifier starts only after Codex's files were read once (that first read sets their chats' times to now), and sends nothing until the shell has reported or 45 seconds have passed, so a restart does not buzz the phone while the user sits at the computer.
- **Taking them back.** The hub cannot withdraw a notification. The phone page closes notifications whose prompt was answered or whose chat was looked at whenever it is open, and while the page is open and in front, which plays its own sound, the service worker shows the notification without sound. It never shows nothing: Safari ends a subscription after a few messages that show nothing. Tapping a notification opens the page on that chat.
- **Encryption and signing.** Every message is encrypted for the one browser that subscribed (RFC 8291, `aes128gcm`, a new key and salt each time), so the push service carries it without being able to read it, and signed with the hub's own P-256 key (VAPID, RFC 8292). The push service accepts only messages signed with the key the browser subscribed with. The signature names the phone door's address as the contact, not an email address. `webpush.ts` does this with Node's crypto instead of a package, and reproduces the example of RFC 8291 byte for byte in the tests.
- **Only known push services.** A subscription's address comes from a phone, so it is checked: HTTPS on the standard port, no user name, and a host of Google's (Chrome, also on Android), Mozilla's, Apple's or Microsoft's push service. Anything else is refused, so a phone cannot make the hub send requests to another address, such as its own ports. The hub does not follow redirects from a push service. The browser's key must be a valid P-256 point and the authentication secret 16 bytes.
- **Secrets.** The signing key and the subscriptions are kept in `~/.agent-widget/push.json`, written atomically and readable by the user only. A subscription's address works like a password for sending to that phone, so only its host is ever logged, and the phone page gets only a short hash of it (to notice when the browser renewed it). A subscription the push service no longer knows (404, 410) is removed, and only the note described above is kept. A broken key file means a new key and no subscriptions.
- **Home-screen app.** `manifest.webmanifest` and the service worker make the page installable on Android. The manifest is fetched with the login cookie (`crossorigin="use-credentials"`), because it sits behind Cloudflare Access like everything else. The service worker caches nothing, so every page and every piece of data still comes from the hub through the phone door.

## The desktop shell

- **Window.** Frameless, transparent, always on top, not shown in the taskbar, and not focusable, so a click on the widget never takes keyboard focus from the program being typed in. Background throttling is off, so the page keeps repainting although it never has focus.
- **Staying visible.** Chromium's guess of whether a window is covered by others (`CalculateNativeWinOcclusion`) is turned off. For this small transparent window the guess went wrong while VS Code windows were switched, Chromium stopped drawing it, and a transparent window that is not drawn looks as if it had vanished. Every 15 seconds the shell also claims the top of the always-on-top layer again, without taking focus, because Windows can push even such a window back ("Show desktop", another program claiming the top). If the page's process dies, the page is loaded again.
- **Tray icon.** A click always shows the widget, puts it on top and redraws it. It used to toggle, and when the widget had vanished from view while Windows still counted it as shown, the first click hid it and seemed to do nothing.
- **Event log.** `~/.agent-widget/widget.log` records the widget starting, the window being shown or hidden, page or GPU process crashes, an unresponsive page, display changes and tray clicks. It is cut back to its last half above 256 KB.
- **Tray menu.** Show or hide, move back to the corner, **Answer prompts and questions from the widget** (the hub setting, re-read every 15 seconds), start with Windows, and the two quit options.
- **Sizing.** The page measures its panel and tells the shell, which sets the window's height and shape to fit. The visible part is anchored by its top-right corner, so it grows downwards and to the left. Near a screen edge it is shown away from its anchor to stay on screen. A click never makes that its new place; only moving it, or dragging its left edge, does.
- **Moving.** A window that never takes focus cannot be moved through a CSS drag region: this was tested and the window did not move. So the page reports a press and pointer movement on the header, and the shell moves the window by following the real cursor position from the operating system. Coordinates from the page are not used, because they lag while the page's own window is moving. A press that travels less than four pixels stays a normal click.
- **Height.** Dragging the grip at the bottom gives the panel a fixed height, which the window then follows. The page keeps receiving pointer events while the cursor is outside the window because it captures the pointer. The chosen height is remembered in the page's local storage.
- **Width.** The window is always 984 px wide: the widest panel (960 px) and the room for its shadow. The panel sits at its right, and `setShape` tells Windows which part counts. The rest is neither drawn nor clickable, so clicks there reach the programs behind it. The shape grows at once and shrinks 150 ms after the last change, so it never cuts off a picture still on screen. It has no "drag in progress" state that could get stuck. Dragging the handle on the left edge therefore only changes the panel in the page, from 344 to 960 px. The window stays still sideways, so the page's own coordinates can be used. The shell only says how far the panel can go before it reaches the screen's left edge (`aw:width-start`), and keeps the right edge where the user sees it. The width is remembered in the page's local storage. Two earlier ways moved the window's left edge, and Windows then shows the old picture at the new place until the page has redrawn: resizing at every step made the panel shake, and holding the window wide only during a drag made it flash at the start and the end ([PROOF-TEST.md](PROOF-TEST.md), section 19).
- **Position.** Saved to `~/.agent-widget/window.json` when the widget is moved. A saved position that is no longer on any screen is ignored.
- **Hub lifecycle.** The shell starts the hub as a separate detached process if it is not running, and checks every 15 seconds that it still is.
- **Presence.** Every 15 seconds, and when Windows is locked, unlocked, put to sleep or woken, the shell tells the hub how many seconds the computer has had no keyboard or mouse input and whether it is locked (Electron's `powerMonitor`). Nothing else is sent. The hub keeps phone notifications back while the user is at the computer.
- **Jump to a chat.** For a VS Code session the shell first asks VS Code to bring the window with the session's folder forward, then opens `vscode://anthropic.claude-code/open?session=<id>` (with `&prompt=<text>` when the user wrote something to put into the chat's message box). The extension focuses the chat tab if it is already open. The first step matters with several VS Code windows open: the link is handled by whichever window was used last, and it only finds chats that belong to the folder open in that window.

## Building

| Output | Built by | From |
|---|---|---|
| `dist/hub`, `dist/desktop`, `dist/shared` | `tsc -p tsconfig.node.json` (CommonJS) | `src/hub`, `src/desktop`, `src/shared` |
| `dist/ui` | `vite build` | `src/ui`, `src/shared` |

The Node side is CommonJS because that is the simplest fit for Electron's main and preload scripts. The UI is an ES module bundle.

## Testing

`npm test` runs the Vitest suite in `tests/`. It covers the reducers and their status rules, the tool describer, the hook installer (including on-disk behaviour), the transcript reader, start-up discovery, the Codex watcher (against temporary files), the session store, the HTTP server (authentication, origin and host checks, identity proof, the event stream, static files), the UI's pure logic (ordering, labels, size limits), formatted messages (`tests/markdown.test.ts`: the reader, what reaches the page, including HTML and unsafe addresses, the time and depth that strange messages take, that no word of 4000 random messages is lost, and which addresses may be opened), and the hub's own chats (`tests/agents.test.ts`: the project list, instruction and picture checks, prompt details, the thread reader, the runner against a stand-in for the SDK, the API with its phone rules, and the VS Code pre-fill).

Not covered by automated tests: the other React components and the Electron shell. They were checked with screenshots (`scripts/screenshot.mjs`) and with real mouse input sent to the running widget. See [PROOF-TEST.md](PROOF-TEST.md).
