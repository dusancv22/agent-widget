# Agent Widget

A small always-on-top panel for Windows that shows what every AI coding agent on this computer is doing, so you do not have to keep switching between chats to find out.

It sits in the top-right corner of the screen, on top of whatever you are working in. Each agent gets one row with a little character, its chat title, what it is doing right now and how far it is through its plan. When an agent needs you, its row moves to the top and plays a sound: marigold if it is blocked on a permission or a question, mint if it has finished and it is your turn.

![The widget's list, an agent's details, and the collapsed strip, shown with demo data](docs/images/widget.png)

The idea comes from a short demo video of a tool called "Agent Huddle" (see [docs/REFERENCE.md](docs/REFERENCE.md)). This is our own implementation with its own name, look and architecture.

## What it tracks

| Source | Tracked | How | Jump to the chat |
|---|---|---|---|
| Claude Code in VS Code | Yes, confirmed live | Hooks | Yes |
| Claude Code in the Claude desktop app (Code tab) | Expected, not yet seen live | Same hooks | Not yet |
| Claude Code in a terminal | Yes | Same hooks | No |
| Codex (desktop app, CLI, IDE extension) | Built from real session files, not yet seen live | Reads Codex session files | Not yet |

"Not yet seen live" means the code exists and is tested against recorded data, but no session of that kind was running while this version was built. Ordinary chats in the Claude app and Cowork sessions are not coding-agent sessions on this machine and are not tracked.

## Current status

Version 0.1.0 covers **monitoring**:

- one row per agent: title, current activity, plan progress, project and host, and the model with its reasoning effort (such as "Opus 5.5 · Extra high")
- a detail view: the agent's plan, its latest steps, its last shell command and output
- agents waiting for permission or asking a question are pinned to the top, with the command or question shown
- agents that have finished are pinned below those until you look at them
- Allow and Deny for permission prompts, right on the row (opt-in)
- a working agent is visibly animated, so a glance tells working from waiting
- chats of the same project share a colour
- a button that brings the right VS Code chat tab to the front
- move the widget, set its width and height, shrink it to a strip, remove an agent from the list, turn sounds off, hide to the tray

Since then: answering questions from the widget, plan usage bars, the phone web app with notifications and a home-screen icon (see "From your phone"), and starting new chats in your projects from the widget or the phone, with a thread and a message box that takes pictures (see "Starting a chat from here"). See [PLANNING.md](PLANNING.md) for the roadmap and [TASKS.md](TASKS.md) for the task list.

## Requirements

- Windows 10 or 11
- Node.js 20.19 or newer (developed on 23.8)
- A recent Claude Code. The VS Code extension bundles its own copy, and this version was developed against 2.1.329.

## Set-up

```powershell
npm install          # once
npm run build        # compiles the hub, the desktop shell and the UI into dist/
npm run hooks:install
npm run widget
```

`npm run hooks:install` adds eleven entries to `%USERPROFILE%\.claude\settings.json` so Claude Code reports its events to the widget. It copies the previous file next to it first, leaves every other setting and hook alone, and can be undone with `npm run hooks:uninstall`. Open chats pick the change up without a restart. Details are in [docs/HOOKS.md](docs/HOOKS.md).

`npm run widget` starts the widget in the background and returns. The widget starts the hub if it is not running. `npm start` builds first and then does the same.

To start it with a double-click, run `npm run shortcut`. It puts an **Agent Widget** shortcut with the app icon on the desktop. Add `-- --start-menu` to also put one in the Start menu, so typing "Agent Widget" after the Windows key finds it. Double-clicking the shortcut while the widget is running shows it again. If the project folder moves, run the command again.

To have it start when you sign in to Windows, right-click the tray icon and tick **Start with Windows**.

## Using it

- **Answer prompts and questions here:** right-click the tray icon and tick **Answer prompts and questions from the widget** (or use the link under a waiting prompt). From then on, a chat in VS Code or in the Claude app's Code tab that waits for you can be answered on its row. The prompt in the chat still works too: whichever you answer first counts, and the other one is ignored.
  - A permission prompt shows **Allow** and **Deny**.
  - A question shows every question Claude asked, with its options. With one question and a single choice, clicking an option sends it. Otherwise pick an answer for each question, then click **Send answers**. **Type your own answer** opens a text box: the widget takes keyboard focus only while you type there, and gives it back when you send, press Escape or click elsewhere.
  - Plan approvals and terminal sessions are still answered in the chat.
- **Plan usage:** the strip at the bottom shows how much of your Claude and Codex plan limits is used, and when each one starts over. A bar turns coral close to the limit. Claude's numbers are the ones `/usage` shows, read every 3 minutes with your Claude login. The token is only sent to Anthropic, never logged or stored. When that is not possible, the Claude app's own record is used. Codex's numbers come from its session files and are as of your last Codex task. The small arrow in its corner folds it into one line with each provider's fullest limit. Click that line to open it again.
- **Open a chat:** the arrow on a row brings that VS Code chat tab to the front.
- **See details:** click a row. The back arrow returns to the list. Claude's messages are formatted as in Claude Code: headings, lists, tables, code and links. A web link opens in your browser. Your own messages are shown exactly as you typed them.
- **Acknowledge a finished agent:** clicking its row or its arrow counts as having seen the result. It then drops back to its normal place in the list.
- **Remove an agent:** the cross on a row. It comes back by itself if the agent starts working again.
- **Shrink:** the chevron in the header turns the panel into a strip of characters. Click a character to open it.
- **Move:** drag the header (or the strip). The position is remembered.
- **Change the width:** drag the handle on the left edge, up to 960 px. The right edge stays where it is, and the text and everything else fills the new width. Double-click the handle to go back to the normal width.
- **Change the height:** drag the grip at the bottom edge. The list scrolls inside. Double-click the grip to go back to automatic height.
- **Hide:** the cross in the header hides the widget. Click the tray icon to show it again.
- **Quit:** right-click the tray icon. "Quit widget (keep tracking in the background)" leaves the hub running. "Quit widget and stop tracking" stops both.

The widget never takes keyboard focus, so clicking it does not interrupt what you are typing.

### Reading a row at a glance

| Left edge of the row | Character | Status line | Meaning |
|---|---|---|---|
| Blue dashes flowing downwards | A dot circling its base | A spinner and the current step | Working |
| Solid marigold | Hopping, with a marigold "!" badge | "Needs your permission" or "Has a question for you" | Blocked in the middle of its work until you answer |
| Solid mint | Eyes open, with a mint tick badge | "Finished 3 min ago, your turn" | Finished, and you have not looked at it yet |
| None | Eyes closed | "Finished, waiting for you" | Finished, and you have seen it |
| None, row faded | Eyes closed, colour drained | "Closed" | The chat was closed (the row disappears after two minutes) |

Order in the list: blocked agents first (longest wait at the top), then newly finished agents (latest at the top), then everything else in the order it was started. Rows only move when an agent starts or stops needing you.

**Colour is the project.** Every chat working in the same folder has the same colour, on its character and on the small square before the project name, so chats that belong together are easy to spot, also in the collapsed strip. Chats get different shapes, out of twelve solids: always within a project, and across the whole list until all twelve are in use. A project keeps its colour from day to day.

## Starting a chat from here

The **+** in the header opens **New chat**. Pick one of your projects (the ones Claude Code has worked in, most recent first, plus the other repositories next to them; the ones Claude Code has never opened are marked, and can only be started from the computer), optionally a model, write what Claude should do, attach pictures if they help, and press **Start chat**. It works the same on the phone.

- The chat runs on your computer, in that project's folder, with your Claude login, your settings and the project's CLAUDE.md, like a chat in VS Code. It shows up in the list as "<project> in Agent Widget".
- It always asks before acting. Its permission prompts and questions appear on its row, on the computer and on the phone, with the same rules as other chats. A prompt for an edit shows the whole change, so it can be allowed from the phone when it fits on the screen.
- Its details show the chat's messages and a box to reply, with pictures and a **Stop** button while it works. On a computer, Enter sends and Shift+Enter starts a new line. Pictures can also be pasted or dropped onto the box, and are shrunk before sending.
- **Close chat** stops it and removes it from the list. A chat left alone for 30 minutes pauses its process and picks up where it was with the next message, also after a restart.
- Messages starting with `/` or `!` (Claude Code's own commands) are not sent from here.

For a **VS Code chat**, the details on the computer have a box too: **Put in VS Code** opens the chat with your text in its message box, and you send it there. To write to a VS Code chat from the phone, type `/remote-control` in it in VS Code and continue it in the Claude app. Every Claude Code chat's details show its latest messages, so you can read what an agent answered from the phone.

## From your phone

Open **https://agents.howtorhino.com** on your phone. Cloudflare asks for your email and sends you a code. Only `dusan@howtorhino.com` is let in, and you stay signed in for a week. The first time, pair the phone: tap **Ask the computer for a code**, and type the code the widget on your computer shows. After that you see the same list as on the computer, can answer prompts and questions, read what each chat said, and start chats of your own (see "Starting a chat from here"). Commands, reads and edits can be allowed from the phone when the phone shows all of them; anything longer, and tool calls such as MCP servers, are allowed at the computer but can be denied from the phone. Answering can be switched off from the phone, but only switched on at the computer. While it is off, the phone cannot start or write to chats either.

**Notifications and the home screen.** Tap the bell at the top of the phone page and turn notifications on. The phone then buzzes when an agent needs you (a permission prompt or a question) and, unless you untick it, when one has finished, also with the page closed. While you use the computer the phone stays quiet, because the widget already shows and sounds everything: it speaks up after two minutes without keyboard or mouse input, or as soon as you lock the computer. An option turns them on at the computer too. A notification names the project, the chat and the tool, never the command, and tapping it opens that chat. The same screen has **Send a test**, and on Android **Add to home screen** (or Chrome's menu, Add to home screen), which puts an Agent Widget icon on the phone that opens full screen like an app. If notifications stop reaching the phone, the page turns them on again by itself the next time you open it, or, when the phone no longer allows them, says so at the top with a link to turn them on again.

It works while the computer is on and the widget (or the hub) is running: the hub runs the tunnel. `npm run devices` lists paired phones, and `npm run devices:forget` unpairs all of them. `~/.agent-widget/remote.log` records everything done from a phone.

How it is set up, in case it has to be done again:

1. **Cloudflare Access.** A self-hosted application for `agents.howtorhino.com`, with its own policy that includes only the owner's email, the one-time-PIN login, a one-week session, and HTTP-only plus binding cookies. Its audience (AUD) tag and the team domain (`howtorhino.cloudflareaccess.com`) go into the hub's settings.
2. **The tunnel.** `cloudflared tunnel create agent-widget`, a config file `~/.cloudflared/agent-widget.yml` whose only service is `http://127.0.0.1:47616`, and a DNS record for `agents.howtorhino.com` pointing at `<tunnel id>.cfargotunnel.com`. Always pass `--config` with that file, because the default `config.yml` belongs to the website's `wspaytest` tunnel.
3. **The hub.** `node dist/hub/cli.js remote-setup --hostname agents.howtorhino.com --team howtorhino --aud <AUD tag> --email dusan@howtorhino.com --tunnel-config C:\Users\Dusan\.cloudflared\agent-widget.yml`, then restart the hub (`npm run hub:stop`). `node dist/hub/cli.js remote-off` turns the phone door and the tunnel off again.

The design and its security checks are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) ("The phone door").

## Commands

| Command | What it does |
|---|---|
| `npm run widget` | Start the widget in the background |
| `npm run widget:attach` | Start the widget and keep its output in the terminal |
| `npm run shortcut` | Put an Agent Widget shortcut on the desktop (`-- --start-menu` adds one to the Start menu) |
| `npm run icons` | Render the app, tray and phone app icons from the SVGs in `assets/` |
| `npm run hub` | Run only the hub in the terminal |
| `npm run hub:status` | Show whether the hub is running and how many events it has received |
| `npm run hub:stop` | Stop the hub |
| `npm run hooks:install` | Add the widget's hooks to Claude Code |
| `npm run hooks:uninstall` | Remove them |
| `npm run hooks:status` | Show which hooks are installed |
| `npm run demo` | Add four made-up agents to try the UI (`npm run demo -- clear` removes them) |
| `npm test` | Run the tests |
| `npm run typecheck` | Type-check everything without building |
| `npm run build` | Build everything into `dist/` |

## How it works

```
Claude Code chats ──hooks──▶ ┌─────┐ ◀──▶ desktop widget (always on top)
                             │ HUB │
Codex session files ──read──▶ └─────┘ ◀──▶ phone web app (through the phone door)
```

The **hub** is a small background program that holds all the state. The widget window is only a screen that shows it. That split is deliberate: the hub keeps tracking while the widget is closed, and the phone web app is a second screen on the same hub. The full description is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Where things are kept

| Path | Contents |
|---|---|
| `%USERPROFILE%\.agent-widget\config.json` | The hub's port and its secret token |
| `%USERPROFILE%\.agent-widget\hub.log` | The hub's log |
| `%USERPROFILE%\.agent-widget\sessions.json` | The saved list of agents, so a restart does not forget quiet chats. It holds what the widget shows, including command lines and short excerpts of output. |
| `%USERPROFILE%\.agent-widget\window.json` | The widget's remembered position |
| `%USERPROFILE%\.agent-widget\settings.json` | Your settings, such as whether prompts can be answered from the widget |
| `%USERPROFILE%\.agent-widget\remote.json`, `devices.json`, `remote.log` | The phone door's settings, the paired phones (only fingerprints of their keys), and the record of everything done from a phone |
| `%USERPROFILE%\.agent-widget\push.json` | The hub's signing key for phone notifications and the phones that turned them on. The private key never leaves this file. |
| `%USERPROFILE%\.claude\settings.json` | Claude Code's settings, where the hooks are installed |

The hub listens on the local loopback address only. What leaves the computer is the plan usage request, the phone door's tunnel, and the notifications for phones that turned them on. Each is described under "Security model" in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Troubleshooting

**A row says "Needs your permission" after you already allowed it.** Claude Code sends no signal at the moment a prompt is answered. The row updates when the command finishes, which can take a while for a long command.

**A chat I closed is still listed, or an old chat came back after a restart.** The widget only learns that a chat was closed while the hub is running. A chat closed while the hub was stopped stays listed as finished until you remove it with its cross, or for 12 hours. The very first start also lists every chat used in the last 12 hours, because it has no saved list yet.

**The widget shows no agents.** Run `npm run hub:status`. If `hooksReceived` stays at 0 while you use a chat, run `npm run hooks:status` and reinstall the hooks if any are missing.

**The widget is not on screen.** Click the tray icon: a click always brings the widget back, puts it on top and draws it again. If it is off the screen's edge, right-click the tray icon and choose "Move back to the top-right corner". If it keeps vanishing, the file `%USERPROFILE%.agent-widgetwidget.log` records when the window was shown or hidden, page or GPU crashes, and display changes. Send it along when reporting the problem.

**Nothing happens when starting it from a terminal inside VS Code.** Use `npm run widget`, not `electron .` directly. VS Code terminals set a variable that makes Electron run without a window, and the launcher removes it.

**"Lost contact with the hub" in the widget.** The widget restarts the hub by itself within about 15 seconds. If it does not come back, look at `hub.log`.

**You stopped the hub for a long time.** While the hub is stopped and the hooks are installed, Claude Code notes a harmless "connection refused" hook error for each event. Each failed call was measured at about 5 milliseconds and never blocks the agent, but if you plan to keep the widget off, run `npm run hooks:uninstall`.

## Removing it

1. Right-click the tray icon and choose "Quit widget and stop tracking".
2. Run `npm run hooks:uninstall`.
3. Delete `%USERPROFILE%\.agent-widget`.
4. Delete the **Agent Widget** shortcut from the desktop (and from the Start menu, if you added one there).

## Repository layout

| Path | Contents |
|---|---|
| `src/hub/` | The hub: HTTP server, session store, Claude Code and Codex adapters, hook installer, CLI |
| `src/ui/` | The web UI (React) |
| `src/desktop/` | The Electron shell: window, tray, opening VS Code |
| `src/shared/` | Types shared by the hub and the UI |
| `tests/` | Tests for the hub |
| `scripts/` | Launcher, shortcut maker, icon renderer, demo data, screenshot aid, proof tests |
| `assets/` | Icon artwork (`icon.svg`, `icon-small.svg`) and the rendered `.ico` and tray images |
| `docs/` | Architecture, hooks, design, proof-test results, reference notes |

## Documentation

- [PLANNING.md](PLANNING.md): goals, decisions and roadmap
- [TASKS.md](TASKS.md): what is done and what is next
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how the parts fit together, the API and the security model
- [docs/HOOKS.md](docs/HOOKS.md): what is installed into Claude Code and what each event means
- [docs/PROOF-TEST.md](docs/PROOF-TEST.md): what was verified on this machine, and how to repeat it
- [docs/DESIGN.md](docs/DESIGN.md): the visual design and its rules
- [docs/REFERENCE.md](docs/REFERENCE.md): notes on the video that inspired the project
