# Tasks

What is done and what is next. The reasoning behind the phases is in [PLANNING.md](PLANNING.md).

Last updated: 2026-11-23.

## Phase 0: proof test (done)

- [x] Confirm hook events arrive from real VS Code chats, without restarting them
- [x] Confirm the hook installer leaves the rest of the settings file untouched
- [x] Measure the cost of a stopped hub
- [x] Confirm an outside "allow" is honoured (on the build VS Code runs)
- [x] Confirm the jump link focuses the right chat tab
- [x] Write up the results in `PROOF-TEST.md`

## Phase 1: desktop widget, monitoring (done in 0.1.0)

- [x] Project set-up: TypeScript, Vite, Vitest, Electron, GitHub repository
- [x] Hub: config and token, HTTP server, session store, event stream
- [x] Claude Code adapter: hook reducer, tool describer, transcript reader, start-up discovery
- [x] Hook installer and uninstaller with backup
- [x] Codex adapter: session-file watcher and reducer
- [x] Web UI: list, detail view, blocked-agent block, collapsed strip, sounds
- [x] Characters and visual design
- [x] Electron shell: always-on-top window, auto-sizing, remembered position, tray menu
- [x] Jump to a VS Code chat tab
- [x] Hub is restarted by the widget when it stops
- [x] Tests for the hub
- [x] Documentation

## After the first look and the code review (done)

Owner feedback:

- [x] Move the widget by dragging its header (the first version could not be moved at all)
- [x] Set the widget's height by dragging its bottom edge, with double-click to return to automatic
- [x] A working agent is visibly animated: flowing edge, spinner, a dot circling the character
- [x] A finished agent gets its own mark (mint edge, tick badge, "your turn") and moves to the top until it is looked at
- [x] Test sessions left over from the proof test no longer appear: start-up discovery skips sessions whose folder is gone, and reads whether each chat is mid-turn or finished

- [x] The list of agents survives a restart of the hub: it is saved to disk, restored on start and checked against each chat's transcript. Before this, a restart kept only chats active in the previous 20 minutes.
- [x] Chats of the same project share a colour (character and a swatch before the project name), and get different shapes within the project
- [x] Twelve solids instead of five, and a shape repeats on screen only once all twelve are in use

Independent code review (details in `PROOF-TEST.md`):

- [x] A permission prompt is tied to its own tool call, so parallel calls and subagents do not clear it
- [x] Sessions blocked on a prompt are never demoted or removed by housekeeping
- [x] Interrupted turns end in the widget (Codex `turn_aborted`, Claude Code `idle_prompt`)
- [x] Codex watcher: resumed threads in old folders, half-written files, split characters, vanished files
- [x] Unexpected errors are logged and no longer end the hub
- [x] The hub proves its identity before the shell trusts it
- [x] The installer only touches hooks that carry its own header, refuses unknown shapes, and detects a concurrent change
- [x] Input checks, size caps, content security policy, no-store, restricted transcript paths, stricter shell
- [x] Measured the cost of a failed hook call inside Claude Code (about 5 ms)

## To check by hand (owner)

These need a person at the screen or a tool that was not running during the build.

- [ ] Start a Codex task and confirm a row appears and follows it
- [ ] Start a Code session in the Claude desktop app and confirm a row appears
- [ ] With two VS Code windows, use a chat in one, then click the arrow of a chat in the other
- [ ] Drag the widget, restart it, and confirm it comes back in the same place
- [ ] Remove the chats from the restored list that you have since closed (the first start after this change listed every chat from the last 12 hours)
- [ ] Watch a chat that runs several tools at once while one waits for permission, and confirm the row stays on "needs permission"
- [ ] Let an agent finish, then read it in VS Code without touching the widget, and decide whether the "your turn" mark staying on is acceptable
- [ ] Tick "Start with Windows" in the tray menu, sign out and in, and confirm it starts
- [ ] Stop the hub for a minute and note whether VS Code shows any hook notice

## Phase 2: desktop widget, interactive (next)

- [x] Test a held `PermissionRequest` call against the VS Code prompt (`scripts/proof/held-hook-proof.mjs`: seven scenarios, all pass)
- [x] Hub: keep permission requests open, with a timeout and a clean release when VS Code answers first (`PermissionDesk`)
- [x] API: answer a permission request (allow, deny), with stale clicks refused
- [x] UI: Allow and Deny buttons, and the "You allowed it" / "You denied it" state
- [x] End-to-end test against the real hub (`scripts/proof/answer-from-widget-proof.mjs`)
- [x] Test a held question against the VS Code question card (`scripts/proof/held-question-proof.mjs`: six scenarios, all pass)
- [x] Answer a question: options, free text, more than one question (hub, API, question form, end-to-end scenarios 4 and 5)
- [x] Let the widget take keyboard focus only while a text answer is being typed (`lendKeyboard` in the shell)
- [x] Owner: answer a real question in the widget by clicking an option, and once by typing (2026-11-22, both reached Claude from the widget)
- [ ] Owner: check where keyboard focus goes after sending a typed answer (VS Code, or the taskbar)
- [x] A setting to turn answering on and off (tray menu and a link under a waiting prompt; off by default)
- [x] Answer one real prompt from the widget and check that the VS Code chat hides its own prompt (owner, 2026-11-22: five real prompts allowed from the widget)
- [x] Tests for the pending-request logic (`tests/permissions.test.ts`)

## Fixes from use

- [x] The widget vanished while VS Code windows were switched, and the tray click seemed stuck (owner, 2026-11-22). Chromium's occlusion guess turned off, top of the always-on-top layer claimed again every 15 s, tray click always shows, page reloaded after a crash, window events logged to `~/.agent-widget/widget.log`.
- [ ] Owner: confirm over the next days that the widget no longer vanishes

## Usage limits (requested 2026-11-22)

Bars in the widget for the subscription limits of Claude and Codex, with their reset times.

- [x] Codex: `rate_limits` from the newest `token_count` line in the session files (5-hour and weekly window, reset times, plan)
- [x] Claude: the usage endpoint behind `/usage` with Claude Code's login token, and the Claude app's `plan-usage-history.json` as the fallback (owner's choice, "both")
- [x] A strip of bars at the bottom of the panel with "resets in …", folding into one summary line. Neutral bars, coral near the limit.
- [ ] Owner: compare the numbers with `/usage` in Claude Code and with the Codex app for a few days
- [ ] Later, if wanted: the Codex credits balance, and a notice when a limit is close

## Model of each agent (requested 2026-11-22)

Which model an agent runs on and with what reasoning effort, such as "Opus 5.5 · Extra high".

- [x] Claude: `message.model` and `effort` of the latest main-conversation reply in the transcript (subagent replies and `<synthetic>` skipped)
- [x] Codex: `model` and `effort` of the newest `turn_context` line
- [x] Shown on its own line under the project on each row (owner's choice over sharing the project line), and in the detail view
- [ ] Owner: switch a chat's model or effort and check that the widget follows after the next reply
- [ ] Later, if wanted: show fast mode (`message.usage.speed`; only `standard` has been seen so far)

## Width and readable messages (requested 2026-12-01)

- [x] Set the widget's width by dragging a handle on its left edge, without shaking, with double-click to return to normal; everything inside fills the new width
- [x] Claude's messages formatted as in Claude Code (headings, lists, tables, code, links), on the desktop and the phone; the user's messages and permission prompts stay exact
- [x] Web links in messages open in the browser, checked by the shell
- [x] Independent code review, every finding fixed (PROOF-TEST.md, "Review of the width and formatted messages")
- [x] Owner's first try (2026-12-01): the width works, but the panel flashed when resized. Fixed with a window that is always wide and shaped to the panel
- [x] Found by the review, older than this change: after a click on the header, the widget was not brought back to the top every 15 seconds until it was moved
- [x] Owner: the flash is gone (2026-12-01)
- [x] Owner: the handle works on the second monitor too (2026-12-01)
- [x] Owner: real chats read fine at the new width (2026-12-01)

## Public release (2026-12-02)

- [x] README for visitors, screenshots, a demo GIF, guides for everyday use and the phone, MIT license (branch `public-release`)
- [x] `cross-spawn` 7.1.2 and Vitest 4.1.12, so `npm audit` finds no known problems
- [x] Chats started from the widget use `ANTHROPIC_API_KEY` when it is set, and otherwise the Claude Code login
- [x] Plan usage is off by default, turned on with `AGENT_WIDGET_PLAN_USAGE=1`
- [x] Owner: set `AGENT_WIDGET_PLAN_USAGE=1` to keep plan usage in your own widget after the next restart (set as a Windows user variable, 2026-12-02)
- [x] "Show plan usage" in the tray menu shows or hides the strip (hub setting `showUsage`, display only)
- [ ] Owner: try the "Show plan usage" tray checkbox

## Phase 3: hub-run agents

Agreed split (2026-11-22): existing VS Code chats are continued from the phone with Claude Code's Remote Control in the Claude app; Agent Widget starts new chats in existing projects itself.

- [x] Add the Claude Agent SDK and run sessions from the hub (`src/hub/agents/runner.ts`, always `permissionMode: 'default'`)
- [x] Project list: recent projects first, plus the repositories next to them; chats only start in listed folders
- [x] Start a new chat from the widget or the phone: project, model, instruction, pictures
- [x] Prompts and questions of these chats on every screen, with the phone rules; the kill switch covers them
- [x] Show the conversation in the detail view, for every Claude Code chat (from its transcript)
- [x] Follow-up messages with pictures, Stop, Close chat; resume after the process closed or the hub restarted
- [x] Full text of an edit on its permission prompt, so a phone can allow an edit it has seen
- [x] VS Code chats: put text into the chat's message box from the desktop widget
- [x] VS Code chats on the phone: a pointer to Remote Control in the Claude app
- [x] Live test with Haiku: a held Write prompt allowed, the file written, a second turn (PROOF-TEST.md, section 17)
- [x] Independent code review, every finding fixed or kept on purpose (PROOF-TEST.md, "Review of chats started by the hub"); resume after a hub restart checked live
- [x] Owner: start a chat from the phone, send a follow-up, and allow a command from it (2026-11-23, recorded in the phone door's log)
- [x] Owner: attach a photo from the phone and use it over mobile data (2026-11-23)
- [ ] Owner: allow a file edit from the phone
- [ ] Owner: check that "Put in VS Code" lands the text in the right chat's message box
- [ ] Later: "Continue from a copy" of an existing chat (fork), and opening a hub chat as a VS Code tab

## Phase 4: phone web app

- [x] Security review of the phone door before anything is exposed (2026-11-22; every finding fixed, see PROOF-TEST.md, section 15)
- [ ] Move project colour assignment into the hub, so the phone and the desktop show the same colours
- [x] Device pairing and a login check in the hub, separate from the local token (`src/hub/remote/`: Access token check, pairing with a code approved in the widget, phone door on its own port)
- [x] Audit log of remote actions (`~/.agent-widget/remote.log`)
- [x] Mobile layout of the UI: full screen, finger-sized buttons, no strip view, desktop-only notes hidden (checked with `scripts/phone-preview.mjs` at 390x844)
- [x] Cloudflare Tunnel and login in front of the hub (2026-11-22: Access application "Agent Widget" for the owner's hostname, own policy for the owner's email, email code, one-week sessions, binding cookie; tunnel `agent-widget` run by the hub)
- [x] Pair the owner's phone over the tunnel (2026-11-22, Android phone, Chrome)
- [ ] Owner: answer a real prompt from the phone over mobile data
- [x] Push notifications for "needs you" and "finished" (2026-11-23): Web Push encrypted for the phone and signed with the hub's own key, no library; quiet while the owner is at the computer (the shell reports idle time and the lock); only known push services (ARCHITECTURE.md, "Notifications on the phone")
- [x] Install as a home-screen app on Android: manifest, service worker, icons (2026-11-23)
- [x] Independent code review of notifications, every finding fixed or kept on purpose (PROOF-TEST.md, section 18 and "Review of phone notifications")
- [x] Owner: turn notifications on from the phone, get the test notification, then lock the computer and get a real "needs you" (2026-11-23)
- [x] Owner: add the page to the home screen, open it from there, and tap a notification to open its chat (2026-11-23)
- [x] The phone's subscription ended 80 seconds after it was turned on (410 from Google's push service, 2026-11-23), and the page did not notice. The hub now keeps a note of an ended subscription, and the page subscribes again by itself when it opens or comes back to the front, or shows a coral notice when that needs a tap (ARCHITECTURE.md, "Notifications that stop")
- [x] Owner: turn notifications on again from the home-screen app, and check after a while that `npm run devices` still shows "notifications on" (2026-11-23: the subscription made from the home-screen app at 12:38 still took a test at 15:21, with no 410 in between, which points to the home-screen install as the cause of the 410)

## Phase 5: hub at boot

- [ ] Test whether the hub can run before sign-in under the owner's account and still use the Claude login
- [ ] If it can: set it up as a start-up task, with the widget connecting to it after sign-in

## Smaller improvements

- [ ] Compact one-line rows for idle agents, or hide idle agents after a while
- [ ] Reduce memory use (about 390 MB measured): try disabling hardware acceleration, and running the hub with plain Node
- [ ] Decide whether "stop tracking" should also remove the hooks
- [ ] Show in the widget when the installed hooks carry an old token or port
- [ ] Rotate the hub log while it runs (it is only trimmed at start-up)
- [ ] Keep settings backups in `~/.agent-widget` instead of next to Claude Code's settings
- [ ] Look the session's folder up in the hub when jumping to a chat, instead of taking it from the page
- [ ] Jump to a chat in the Claude desktop app and in Codex, if they offer a link for it
- [ ] Use Codex's own event hooks if they give earlier or richer data than the files
- [ ] Rename a chat or pin it from the widget
- [ ] Tests for the UI components
- [ ] An installer, so the widget does not have to run from the repository
