# Proof test

Before building the interface, the three mechanisms the whole design rests on were tested on the real machine. This page records what was tested, how, and what the result was, so the tests can be repeated after a Claude Code update.

Date: 2026-11-20. Machine: Windows 10. Claude Code in the VS Code extension: 2.1.329. Claude Code on the PATH (`claude`): 2.1.260.

## Summary

| Question | Result |
|---|---|
| Do hook events arrive from real VS Code chats? | Yes |
| Do open chats pick up the hooks without a restart? | Yes |
| Does a stopped hub slow the agents down? | No, a failed call takes about 5 ms inside Claude Code |
| Is an "allow" sent from outside honoured? | Yes, on the build VS Code runs |
| Does the jump link focus the right chat tab? | Yes |
| Does a click on the widget work without taking keyboard focus? | Yes |
| Can the widget be moved by dragging its header? | Not with a CSS drag region. Yes with the hand-made drag that replaced it. |
| Can its height be set by dragging the bottom edge? | Yes |
| Does the widget restart a stopped hub? | Yes |

Still open, listed at the end: the live race between the VS Code prompt and a held hook, Codex and the Claude desktop app seen live, and jumping with several VS Code windows.

## 1. Hook events from VS Code chats

**How.** The hub was started and `npm run hooks:install` was run against the real settings file. No VS Code window or chat was restarted.

**Result.** Within seconds the hub received `PreToolUse` and `PostToolUse` events from two different chats that were already open, in two different VS Code windows. Sixty-one events arrived in the first minutes. Each session showed the right title, project and host (`vscode`), read from its transcript.

One of the user's other chats happened to be asking a question at the time. The widget showed it as "Has a question for you" with the question text, which confirmed the `asking` state on real data.

**Repeat.** `npm run hub:status` and watch `hooksReceived` grow while using a chat.

## 2. The installer on the real settings file

**How.** Before the real install, the installer was run on a copy of the settings file (`AGENT_WIDGET_CLAUDE_SETTINGS`) and the result was compared with the original, key by key. Then the uninstaller was run on the copy.

**Result.** All other top-level settings were identical. The three existing hooks (on `PreToolUse`, `PostToolUse` and `Stop`) were still the first entry of their lists. After uninstalling, the content was identical to the original.

## 3. Cost of a stopped hub

**How.** A request was sent to the hub's port while nothing was listening.

**Result.** From Node, the connection was refused after 19 ms on the first attempt and 1 ms on the second (11 ms using the name `localhost`).

That number alone was not enough, because the same attempt from .NET took 2,040 to 2,060 ms: Windows retries a refused loopback connection unless the program opts out. What matters is what Claude Code itself does, so the real cost was read from a transcript. While the hub was stopped, Claude Code recorded a `hook_non_blocking_error` entry (`connect ECONNREFUSED 127.0.0.1:47615`) for each failed call. For the two failed `PreToolUse` calls, that entry was written 4 and 5 ms after the message that requested the tool.

So a stopped hub costs each hook call about 5 ms inside Claude Code 2.1.329, and a failed HTTP hook does not block the action. See [HOOKS.md](HOOKS.md) for what the error entries mean in practice.

**Repeat.** Stop the hub, use a chat, then compare the timestamps of the `hook_non_blocking_error` entries in its transcript with the tool requests before them.

## 4. Answering a permission prompt from outside

**How.** `scripts/proof/permission-proof.mjs` runs a throwaway headless session twice. The session is asked to run one command that needs permission. A headless session cannot show a prompt, so the command is refused unless a `PermissionRequest` hook allows it.

- Control run: the hook only observes.
- Allow run: the hook answers `allow`.

**Result with the binary bundled in the VS Code extension (2.1.329).**

| Run | Hook called | Command ran |
|---|---|---|
| Control | Yes | No, refused with "This command requires approval" |
| Allow | Yes | Yes, the marker file was created |

So an outside "allow" is honoured by the build the VS Code chats run.

**Result with the older `claude` on the PATH (2.1.260).** The hook was never called in headless mode, and the command was refused in both runs. This build is too old for the test. It does not affect VS Code chats, which use the extension's own binary, but it means a terminal session on this machine would need an updated CLI before the widget could answer its prompts.

**Repeat.**

```powershell
$env:CLAUDE_BIN = "$env:USERPROFILE\.vscode\extensions\anthropic.claude-code-<version>-win32-x64\resources\native-binary\claude.exe"
node scripts\proof\permission-proof.mjs
```

Each run is one short request on the smallest model.

## 5. The jump link

**How.** Another application (WhatsApp) was in the foreground. A file from the project was opened in VS Code in the background with the `code` command, then the link `vscode://anthropic.claude-code/open?session=<this session's id>` was opened. The title of the foreground window was read before and after.

**Result.** The foreground window changed from WhatsApp to the VS Code window, and its title was the title of the chat, which means the chat tab was the active tab. No confirmation dialog appeared.

## 6. The widget window

**How.** With the widget running, its window flags were read through the Windows API. Then a real mouse click was sent to the first row, and afterwards to the back button.

**Result.**

- The window has the always-on-top flag and the no-activate flag.
- The click opened the detail view: the window height changed from 535 to 256 pixels, and back to 535 after clicking back.
- The right edge and the top of the window stayed in place while it resized.
- The foreground application was the same before and after the click, so the widget did not take keyboard focus.

## 7. Moving and resizing the widget

**How.** Real mouse input was sent to the running widget: press on the header, move in fourteen steps, release. The window position was read before, during and after. The same was done on the grip at the bottom edge.

**First result: the standard approach does not work.** With the header marked as a CSS drag region, the window did not move at all, during or after the drag. A window that never takes keyboard focus does not start the operating system's move loop.

**Result after replacing it** with pointer tracking in the page and window moves in the shell (`src/ui/drag.ts`, `aw:drag-*` in `src/desktop/main.ts`):

| Action | Asked for | Result |
|---|---|---|
| Drag the header left and down | -260, +140 px | -260, +140 px, following the cursor during the drag |
| Drag it back | +260, -140 px | Exactly the starting position |
| Drag the grip down | +180 px | Height +179 px, top edge and width unchanged |
| Drag the grip far up | -330 px | Stops at the minimum height |
| Double-click the grip | | Back to automatic height |
| Click a header button afterwards | | Still works (collapse, then expand) |

The foreground application did not change at any point. An earlier version measured the drag from the moment the four-pixel click threshold was passed and trailed the cursor by that distance. It now measures from the press.

## 8. Hub restart

**How.** The hub was stopped with `npm run hub:stop` while the widget was running.

**Result.** The widget started a new hub within its 15-second check. The page reconnected by itself and events kept arriving.

## 9. The list survives a restart

**Why.** After the hub was restarted for an update, only 2 of 12 chats used that day were listed. The list was held in memory, and start-up only re-listed chats active in the previous 20 minutes.

**How.** With saving and restoring added, the hub was stopped twice in a row while the widget was running. The widget restarted it each time.

**Result.**

| Start | Log line | Agents listed |
|---|---|---|
| First (no saved list yet, looks back 12 hours) | restored 0, found 11 | 11 |
| Second | restored 11, found 0 | The same 11, with the same statuses |

## Not yet proven

| Item | Why it matters | How to check |
|---|---|---|
| A held hook racing the VS Code prompt | The Allow button will keep the hook call open. The documentation says the hook and the VS Code prompt run side by side and the first answer wins. If the held call hid the VS Code prompt instead, every permission prompt would stall. | Before enabling Allow and Deny: hold the call for one test chat only, and confirm the VS Code prompt still appears and still works. |
| Codex seen live | The Codex adapter was written from session files recorded by the Codex desktop app (0.169) and is tested against synthetic files. No Codex session ran during the build. | Start a Codex task and check that a row appears and follows it. |
| The Claude desktop app seen live | Its Code tab writes the same transcripts (22 were found, marked `claude-desktop`) and reads the same settings, so the hooks should fire. Not observed. | Start a Code session in the Claude app and check that a row appears. |
| Jump with several VS Code windows where another window was used last | The link is handled by the window used last. The widget brings the right window forward first, which worked in the one case tested. | Use a chat in window A, then click the arrow of a chat that belongs to window B. |
| Whether VS Code shows failed-hook notices | Only the transcript entry was confirmed. | Stop the hub, uninstall nothing, use a chat and look for a notice. |
| The status rules against real parallel tool calls and subagents | The rules for which event clears a permission prompt are tested with constructed events. The exact order in which Claude Code sends events for parallel calls was not observed. | Watch a chat that runs several tools at once while one of them waits for permission. |

## Independent code review

On 2026-11-20 a separate review agent read the whole code base without being shown the author's reasoning. It found no critical problems and nine important ones. What was done with them:

| Finding | Outcome |
|---|---|
| A pending permission or question was cleared by unrelated tool events | Fixed. A prompt is now tied to its own tool call. |
| The housekeeping sweep demoted sessions blocked on a prompt | Fixed. |
| Interrupted turns never cleared (Codex `turn_aborted`, Claude Code without `Stop`) | Fixed for both. |
| An approved long-running command keeps showing "needs permission" | Not fixable from hooks. Documented as a known limit. |
| A file error in the Codex watcher could end the hub without a log line | Fixed, and unexpected errors are now logged instead of ending the process. |
| The Codex watcher only looked at the last two day-folders | Fixed with a once-a-minute scan of all folders. |
| A Codex file first seen half-written was ignored for good | Fixed. |
| Nothing proved that the process on the port was the hub | Fixed with a challenge answered using the token. |
| The installer could remove another tool's hook at the same address | Fixed. Our header must be present too. |
| A stopped hub might cost 1 to 2 seconds per hook call on Windows | Measured: about 5 ms inside Claude Code. See section 3. |

Smaller findings that were fixed: input checks at the hub's boundary, size caps, a content security policy, no-store on API responses, a stalled screen no longer growing memory, transcript paths restricted to Claude Code's folder, stricter checks in the desktop shell, a UI stream that reconnects after an error response, and several installer edge cases.

Left for later, listed in [TASKS.md](../TASKS.md): showing in the UI when the hooks carry an old token, rotating the log while the hub runs, and keeping settings backups outside Claude Code's folder.
