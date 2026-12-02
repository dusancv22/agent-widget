# Using Agent Widget

Everyday use, commands, files and troubleshooting. To install it, see the [README](../README.md#getting-started). To reach it from a phone, see [PHONE-SETUP.md](PHONE-SETUP.md).

## Everyday use

- **Answer prompts and questions here:** right-click the tray icon and tick **Answer prompts and questions from the widget** (or use the link under a waiting prompt). From then on, a chat in VS Code or in the Claude app's Code tab that waits for you can be answered on its row. The prompt in the chat still works too: whichever you answer first counts, and the other one is ignored.
  - A permission prompt shows **Allow** and **Deny**.
  - A question shows every question Claude asked, with its options. With one question and a single choice, clicking an option sends it. Otherwise pick an answer for each question, then click **Send answers**. **Type your own answer** opens a text box: the widget takes keyboard focus only while you type there, and gives it back when you send, press Escape or click elsewhere.
  - Plan approvals and terminal sessions are still answered in the chat.
- **Plan usage:** off until you turn it on (see [Optional settings](../README.md#optional-settings) in the README). The strip at the bottom then shows how much of your Claude and Codex plan limits is used, and when each one starts over. A bar turns coral close to the limit. Claude's numbers are the ones `/usage` shows, read every 3 minutes with the login token Claude Code stored on this computer, from an unpublished Anthropic address that may stop working. The token is only sent to that address, and is never logged or stored. When that is not possible, the Claude app's own record is used. Codex's numbers come from its session files and are as of your last Codex task. The small arrow in its corner folds it into one line with each provider's fullest limit. Click that line to open it again. To hide the strip, right-click the tray icon and untick **Show plan usage**. That only hides it: the numbers are still read while plan usage is on. Without `AGENT_WIDGET_PLAN_USAGE` the item is greyed out.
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

- The chat runs on your computer, in that project's folder, with your `ANTHROPIC_API_KEY` if it is set when Agent Widget starts, and otherwise with the Claude Code login on this computer (see [Optional settings](../README.md#optional-settings)), your settings and the project's CLAUDE.md, like a chat in VS Code. It shows up in the list as "<project> in Agent Widget".
- It runs in Claude Code's normal permission mode, and never in a mode that skips prompts. Claude Code can still run what it treats as safe (such as `echo`), or what your own settings allow, without asking. Its permission prompts and questions appear on its row, on the computer and on the phone, with the same rules as other chats. A prompt for an edit shows the whole change, so it can be allowed from the phone when it fits on the screen.
- Its details show the chat's messages and a box to reply, with pictures and a **Stop** button while it works. On a computer, Enter sends and Shift+Enter starts a new line. Pictures can also be pasted or dropped onto the box, and are shrunk before sending.
- **Close chat** stops it and removes it from the list. A chat left alone for 30 minutes pauses its process and picks up where it was with the next message, also after a restart.
- Messages starting with `/` or `!` (Claude Code's own commands) are not sent from here.

For a **VS Code chat**, the details on the computer have a box too: **Put in VS Code** opens the chat with your text in its message box, and you send it there. To write to a VS Code chat from the phone, type `/remote-control` in it in VS Code and continue it in the Claude app. Every Claude Code chat's details show its latest messages, so you can read what an agent answered from the phone.

## Starting it with a double-click or with Windows

To start it with a double-click, run `npm run shortcut`. It puts an **Agent Widget** shortcut with the app icon on the desktop. Add `-- --start-menu` to also put one in the Start menu, so typing "Agent Widget" after the Windows key finds it. Double-clicking the shortcut while the widget is running shows it again. If the project folder moves, run the command again.

To have it start when you sign in to Windows, right-click the tray icon and tick **Start with Windows**.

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
| `npm run demo` | Add five made-up agents to try the UI (`npm run demo -- clear` removes them) |
| `npm test` | Run the tests |
| `npm run typecheck` | Type-check everything without building |
| `npm run build` | Build everything into `dist/` |

In Windows PowerShell 5.1, `npm run <script> -- --option` loses the `--`, so options never reach the script. Run the script with `node` instead, for example `node scripts/make-shortcut.mjs --start-menu`, or use another terminal.

## Optional environment variables

The app needs no configuration file and does not read a `.env` file. These variables are optional. The first two change what the app does. Most of the others are for testing. The hub reads them when it starts.

| Variable | What it does |
|---|---|
| `ANTHROPIC_API_KEY` | Chats started from Agent Widget use this API key instead of the Claude Code login. See [Optional settings](../README.md#optional-settings) |
| `AGENT_WIDGET_PLAN_USAGE` | Set to `1` to turn plan usage on. See [Optional settings](../README.md#optional-settings) |
| `AGENT_WIDGET_HOME` | Keeps the hub's files in another folder |
| `AGENT_WIDGET_PORT` | Uses another port. Hooks already installed keep the old one until they are installed again |
| `AGENT_WIDGET_CLAUDE_SETTINGS` | Makes the hook commands work on another settings file, for example a copy |
| `AGENT_WIDGET_CLAUDE_CREDENTIALS`, `AGENT_WIDGET_CLAUDE_APP_USAGE` | Reads the Claude login or the Claude app's usage record from another file |
| `CODEX_HOME` | Where Codex keeps its session files |
| `AGENT_WIDGET_QUERY`, `AGENT_WIDGET_SCREENSHOT`, `AGENT_WIDGET_SCREENSHOT_DELAY`, `AGENT_WIDGET_SCREENSHOT_EXIT` | Used by `scripts/screenshot.mjs` |
| `CLAUDE_BIN`, `ANSWER_DELAY_MS` | Used by the tests in `scripts/proof/` |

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

The hub listens on the local loopback address only. What leaves the computer is the plan usage request (when you turn it on), the requests of chats started from Agent Widget, the phone door's tunnel, and the notifications for phones that turned them on. Each is described under "Security model" in [ARCHITECTURE.md](ARCHITECTURE.md).

## Troubleshooting

**A row says "Needs your permission" after you already allowed it.** Claude Code sends no signal at the moment a prompt is answered. The row updates when the command finishes, which can take a while for a long command.

**A chat I closed is still listed, or an old chat came back after a restart.** The widget only learns that a chat was closed while the hub is running. A chat closed while the hub was stopped stays listed as finished until you remove it with its cross, or for 12 hours. The very first start also lists every chat used in the last 12 hours, because it has no saved list yet.

**The widget shows no agents.** Run `npm run hub:status`. If `hooksReceived` stays at 0 while you use a chat, run `npm run hooks:status` and reinstall the hooks if any are missing.

**The widget is not on screen.** Click the tray icon: a click always brings the widget back, puts it on top and draws it again. If it is off the screen's edge, right-click the tray icon and choose "Move back to the top-right corner". If it keeps vanishing, the file `%USERPROFILE%\.agent-widget\widget.log` records when the window was shown or hidden, page or GPU crashes, and display changes. Send it along when reporting the problem.

**Nothing happens when starting it from a terminal inside VS Code.** Use `npm run widget`, not `electron .` directly. VS Code terminals set a variable that makes Electron run without a window, and the launcher removes it.

**"Lost contact with the hub" in the widget.** The widget restarts the hub by itself within about 15 seconds. If it does not come back, look at `hub.log`.

**You stopped the hub for a long time.** While the hub is stopped and the hooks are installed, Claude Code notes a harmless "connection refused" hook error for each event. Each failed call was measured at about 5 milliseconds and never blocks the agent, but if you plan to keep the widget off, run `npm run hooks:uninstall`.

## Removing it

1. Right-click the tray icon and choose "Quit widget and stop tracking".
2. Run `npm run hooks:uninstall`.
3. Delete `%USERPROFILE%\.agent-widget`.
4. Delete the **Agent Widget** shortcut from the desktop (and from the Start menu, if you added one there).
