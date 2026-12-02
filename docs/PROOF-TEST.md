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
| Can its width be set by dragging the left edge, without the panel shaking? | Yes, with a window that is always wide and shaped to the panel (section 19: recorded at 60 frames per second with a simulated pointer, then by hand by the owner on both monitors) |
| Does the widget restart a stopped hub? | Yes |
| Can a held permission prompt be answered from the widget, with VS Code's prompt still working? | Yes (sections 10 and 11, and the owner in real chats) |
| Can a held question be answered from the widget, including several questions, several choices and typed text? | Yes (sections 12 and 13) |
| Do notifications reach the phone, also with the computer locked, and open the chat when tapped? | Yes (section 18, the owner) |

Still open, listed at the end: clicking and typing an answer in the widget by hand, Codex and the Claude desktop app seen live, and jumping with several VS Code windows.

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

**How.** Another application was in the foreground. A file from the project was opened in VS Code in the background with the `code` command, then the link `vscode://anthropic.claude-code/open?session=<this session's id>` was opened. The title of the foreground window was read before and after.

**Result.** The foreground window changed from that application to the VS Code window, and its title was the title of the chat, which means the chat tab was the active tab. No confirmation dialog appeared.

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

## 10. Holding a permission prompt in the hub

**Why.** The Allow and Deny buttons work by keeping Claude Code's `PermissionRequest` hook call open until the user clicks. That is only safe if the prompt in VS Code still appears straight away and still works while the hub holds the call. If Claude Code waited for the hook before showing its own prompt, every permission prompt would stall.

**How.** `scripts/proof/held-hook-proof.mjs` runs throwaway sessions through the Agent SDK 0.3.329, the way the VS Code extension hosts Claude Code, on the binary bundled with the extension (2.1.329). The SDK's permission callback plays the VS Code prompt, and a small local server plays the hub. Each session is asked to run one command that needs permission. The hook was passed to these sessions only.

**Result: all seven scenarios pass.**

| Scenario | Prompt shown in VS Code | Who decided | Command | The other side |
|---|---|---|---|---|
| A. VS Code allows while the hub holds | Same moment as the hook | VS Code, after 3 s | Ran | The held call stayed open until the session ended |
| B. The hub allows first | Same moment | The hub, after 2.5 s | Ran | VS Code prompt withdrawn at once |
| C. The hub denies first | Same moment | The hub | Did not run | VS Code prompt withdrawn at once |
| D. VS Code denies while the hub holds | Same moment | VS Code | Did not run | The held call stayed open until the session ended |
| E. The hub's hook times out after 4 s, VS Code allows at 7 s | Same moment | VS Code | Ran | The time-out did not deny anything |
| F. VS Code denies, the hub allows 0.8 s later | Same moment | VS Code | Did not run | The late "allow" reached Claude Code and was ignored |
| G. VS Code allows, the hub denies 0.8 s later | Same moment | VS Code | Ran | The late "deny" was ignored |

What this means for the design:

- Holding is safe: the VS Code prompt is never hidden or delayed, and the first answer wins.
- A late click in the widget can never override an answer already given in VS Code (F and G).
- **Claude Code does not release a held call when VS Code answers first** (A and D). The hub therefore releases it itself, as soon as the session's next events show the prompt was settled, using the same rules the status reducer already uses.
- Only hosts that run the prompt in parallel were tested: the VS Code extension, and by the same mechanism the Claude desktop app. A terminal session shows its prompt in a different way that was not tested, so the hub does not hold prompts from terminal sessions.

**Repeat.** `node scripts\proof\held-hook-proof.mjs`, or name scenarios: `node scripts\proof\held-hook-proof.mjs F G`. Each scenario is one short request on the smallest model.

## 11. Allow and Deny end to end, against the real hub

**How.** `scripts/proof/answer-from-widget-proof.mjs` runs throwaway sessions through the Agent SDK, set up like a VS Code chat: the hub's real hook entries (built by the installer), the VS Code extension's binary, and the VS Code entry point. Their own permission prompt is never answered, so only the hub can decide. The script answers through the same API as the widget's buttons, then puts the setting back and removes the test sessions.

**Result (run four times on 2026-11-20, all passing):**

| Scenario | Held by the hub | Answer | Command | VS Code prompt |
|---|---|---|---|---|
| Answering on, Allow | Yes, at the same moment the prompt appeared | HTTP 200 | Ran about half a second later | Withdrawn at the moment of the click |
| Answering on, Deny | Yes | HTTP 200 | Did not run, the agent replied that it was refused | Withdrawn |
| Answering off, VS Code allows | No | | Ran | Answered as before |

A recording of the hub's event stream during one run shows each session going from "working" to "needs permission" with a request id, to "You allowed it" or "You denied it", to closed, in that order.

The widget was captured on screen while a prompt was held. It showed the row at the top with "Needs your permission", the command, and **Allow**, **Deny** and **Open in VS Code**. In two earlier captures the screen still showed an older picture of the widget although the hub had already sent the update. The cause was not pinned down. Background throttling was turned off for the widget window as a precaution, which keeps Chromium painting a window it might otherwise consider hidden.

**Repeat.** With the hub running: `node scripts\proof\answer-from-widget-proof.mjs`. Set `ANSWER_DELAY_MS` to pause before each click, for example to look at the widget.

**Owner check in real VS Code chats (2026-11-22).** The owner turned answering on and clicked **Allow** in the widget for prompts from real VS Code chats. The hub log records five answers from a screen within one minute. The owner confirmed that it works: the chat's own prompt went away and the commands ran.

## 12. Holding a question in the hub

**Question.** Can the hub hold the permission request of an `AskUserQuestion` call while VS Code shows its question card, and answer it with the user's choices? What happens when both sides answer?

**How.** `scripts/proof/held-question-proof.mjs`, set up like section 10: the SDK's `canUseTool` callback plays the VS Code card, a local server plays the hub, and each scenario is one throwaway session on the smallest model, with the VS Code extension's binary (Claude Code 2.1.330). The hub answers with `allow` and `updatedInput`: the original questions plus an `answers` map. Which answer won is read from the tool result Claude Code hands the model, not from the model's reply.

**Result (2026-11-22, 6 of 6 passing):**

| Scenario | Card shown while held | Who answered | What reached Claude | Losing side |
|---|---|---|---|---|
| A. The hub answers one question | Yes, same moment | The hub, after 2.5 s | "Green", the hub's pick | Card withdrawn at once |
| B. VS Code answers while the hub holds | Yes | VS Code, after 3 s | "Red", VS Code's pick | PostToolUse reached the hub at the same moment, so it can let go |
| C. VS Code answers, the hub answers 0.8 s later | Yes | Both | "Red", VS Code's pick. The late answer was ignored. | |
| D. The hub answers two questions in one call | Yes | The hub | "Green" and "Large" | Card withdrawn |
| E. The hub answers a question with several choices | Yes | The hub | "Cheese, Basil" | Card withdrawn |
| F. The hub sends typed text that is not an option | Yes | The hub | "Purple with white stripes". Claude Code told the model it was typed by the user. | Card withdrawn |

**Conclusion.** Holding a question is as safe as holding a permission prompt. The card still appears at once, the first answer decides, and every answer form the widget offers reaches Claude exactly as sent.

**Repeat.** `node scripts\proof\held-question-proof.mjs`, or name scenarios, for example `... A C`. The transcripts of the test sessions are deleted at the end.

## 13. Questions end to end, against the real hub

**How.** Scenarios 4 and 5 of `scripts/proof/answer-from-widget-proof.mjs` (section 11): a throwaway session set up like a VS Code chat asks through `AskUserQuestion`, its card is never answered, and the script answers through the hub's `POST /api/sessions/:id/question`, as the widget does.

**Result (2026-11-22, both passing):**

| Scenario | Held | Answer sent | What reached Claude | VS Code card |
|---|---|---|---|---|
| 4. One question, one option | Yes, 0.1 s after the card appeared | `[{ choices: [1] }]`, HTTP 200 | "Green" | Withdrawn at the moment of the answer |
| 5. Two questions: typed text, and several options | Yes | `[{ choices: [], text: "Purple with white stripes" }, { choices: [0, 2] }]`, HTTP 200 | "Purple with white stripes" and "Cheese, Basil" | Withdrawn |

The widget was captured on screen during both holds. The waiting chat moved to the top in marigold, with each question, its options and their explanations. For the single question there was no send button, because one click on an option sends it. For the two questions, the single-choice options had round marks and the several-choice ones square marks with "Choose any that apply", and **Send answers** stayed dimmed until both were answered.

**Owner check in a real VS Code chat (2026-11-22).** The owner answered two real questions in the widget. The first was answered by clicking an option, the second by typing "probably both" into **Type your own answer**. Both reached Claude, and the hub log records both as answered from a screen. The first attempt found the six-second notice problem listed in the review table below; after the fix, the form stayed up until answered.

## 14. Plan usage

**Question.** Where can the widget get the plan limits of Claude and Codex, with reset times, and do the numbers it shows match?

**Claude, how.** The VS Code extension's Claude Code binary (2.1.330) was searched for the request behind `/usage`. It asks `/api/oauth/usage` on Anthropic's API with the login token and the header `anthropic-beta: oauth-2025-04-20`. Its own descriptions say to classify each row on its `kind` (`session`, `weekly_all`, `weekly_scoped`), never on a label. One request was then made the same way, on 2026-11-22, with the owner's agreement. Only the field names of the credentials file and the usage numbers were printed, never the token.

**Claude, result.** HTTP 200. The `limits` list held `weekly_all` at 27% (resets 2026-11-26 07:00 UTC, severity normal) and `weekly_scoped` for Fable at 21%, marked not in force. The older field `seven_day` agreed at 27%, and `five_hour` was empty. The widget showed "Claude Max 20x, Week 27%, Thu 08:00" (local time, one hour ahead of UTC).

**The Claude app's record.** `%APPDATA%\Claude\plan-usage-history.json` holds samples of the form `{ t, org, u: { fh, sd } }`: the five-hour and seven-day percentages, without reset times. Its newest sample said 22% for the week, written about three hours before the endpoint said 27%. That makes it a usable fallback, not a replacement.

**Codex.** The session files hold `token_count` lines with `rate_limits`: `primary` (300-minute window) and `secondary` (10,080 minutes, a week), each with `used_percent` and `resets_at` in seconds, plus `plan_type` and a credits balance. The newest one on this machine was six days old (Plus, 5 hours at 100%, week at 62%). Both windows had reset since, so the widget shows 0% with "started over" and "as of the last task, 6 days ago".

**Tests.** `tests/usage.test.ts` covers reading the login (expired tokens are not used), both forms of the endpoint's answer, the token staying out of errors and log lines, the fallback order, waiting after "too many requests", the Codex lines and files, and how a limit is drawn.

## 15. The phone door, before any tunnel

**Question.** Does the phone door let in only a signed-in, paired phone, and only for its short list of actions? Does pairing work in a real browser, with its cookies, its polling and the reload at the end?

**Tests.** `tests/remote.test.ts` signs real RS256 tokens with a test key and sends requests with exact `Host` headers. It checks that:

- tokens that are forged, expired, not yet valid, for another application or team, unsigned ("none"), changed after signing, or without an email are refused;
- the wrong address, no login, and the widget's own token are refused (403);
- a signed-in phone gets the page, but no data until it is paired (401);
- pairing works only with the code shown on the computer, the secret and the account that asked, three wrong codes end the request, the key is handed over once, and only its fingerprint reaches the disk;
- a paired phone cannot reach hooks, statistics, stopping the hub, the paired-phone list or approving phones (404), and another account cannot use its key;
- changes without the page's origin are refused, and the 61st change in a minute gets 429;
- pairing requests appear only in the computer's state, without secrets.

**Rehearsal in a browser (2026-11-22), first version of pairing, since replaced.** This describes the first design, where the code was compared by eye and approved with a button. The security review below replaced it with typing the code. A self-contained hub with two made-up agents and a phone door (login stubbed), driven in two hidden browser windows: a phone (390x844, Android browser identity, no hub token) and a computer screen. The phone showed "Pair this phone", then after "Ask the computer" the code 917 471. The computer screen showed the marigold banner "A phone wants to connect: Android phone, Chrome, signed in as you@example.com, code 917 471" with Approve and Refuse. After Approve, the phone reloaded by itself into the list of the two agents, and the registry held one paired phone.

**Security review (2026-11-22).** A separate review agent attacked the door, with its own probe against the built code. It found no way in without a valid login and nothing that lets a phone switch an agent into a mode that skips permissions. It found these weaknesses, all fixed, each with a test:

| Finding | Fix |
|---|---|
| Unpairing (or an expired login) did not close a phone's open live stream, which kept receiving updates | Unpairing closes the phone's streams at once. A stream lasts at most 15 minutes or until the login expires, then reconnects through every check. |
| The hub accepted anyone the Access policy let in, so a too-wide policy would let strangers ask to pair | `allowedEmails` in `remote.json`. Without it the door stays closed. |
| Pairing depended on comparing a code by eye, next to an Approve button that looked like Allow | The phone must type the code shown only on the computer. There is no Approve button, and the banner is neutral. |
| One account could fill the pairing queue and lock everyone out | One waiting request per account, ten an hour. |
| A phone could switch answering on | A phone can only switch it off. |
| A phone could allow a prompt it saw only in part (a long command, a file edit, a tool call) | The phone may allow only short, fully shown commands and reads, nothing touching Claude Code's settings. Otherwise only Deny. |
| Cookies without the `__Host-` prefix, a device cookie that was never renewed, a host check that accepted any port, no settings check in the door itself, the key fetch following redirects, gaps in the record, unlimited streams per phone, unpairing only while the hub runs | All fixed. |

**Rehearsal again, with typing the code.** The computer showed "A phone asks to connect … To pair it, type 661 238 on the phone" with only Refuse. The phone typed 661 238 and was paired, and the list of agents appeared.

Not covered yet: the real Cloudflare Tunnel and Access login (step 3), and a real phone.

## 16. The phone over the internet

**Set-up (2026-11-22).** The hostname, team name and addresses in this section are placeholders. Cloudflare Access application "Agent Widget" for `agents.example.com`, with a policy that includes only the owner's email, one-time-PIN login, one-week sessions, and HTTP-only plus binding cookies. Tunnel `agent-widget`, run by the hub, with its only service the phone door on 127.0.0.1:47616. The hub's own `allowedEmails` lists the same single address.

**Checks.**

- Without a login, both `https://agents.example.com/` and `/api/state` answered 302 to `<your-team>.cloudflareaccess.com/cdn-cgi/access/login/…`, with the application's AUD tag. Nothing reaches the computer without the Access login.
- The tunnel registered four connections. One timed out after about 12 minutes ("no recent network activity") and cloudflared carried on with the others, which is its normal behaviour.
- The owner opened the address on an Android phone over the internet, signed in with the emailed code, tapped "Ask the computer for a code", and typed the code the widget showed. The remote log recorded "asked to pair" and, 15 seconds later, "paired" for "Android phone, Chrome". `npm run devices` listed that phone.

**A mistake on the way, and its fix.** `cloudflared tunnel route dns` without `--config` read the default `~/.cloudflared/config.yml`, which belongs to a second tunnel on the same machine, and pointed `agents.example.com` at that tunnel. Nothing was exposed: the Access login stood in front, and the second tunnel was not running and serves only its own address. The record's target was changed in the dashboard to the `agent-widget` tunnel, with the owner's approval. No other record was touched. The hub always passes `--config`.

## 17. A chat started by the hub

**Set-up (2026-11-22).** The hub on the new build, the widget's hooks installed, answering on. A script on the computer called the hub's API with the hub's token, as the widget does.

**First run: a read-only command.** `POST /api/agents` with the Agent-widget project, model `haiku`, and "Run the shell command `echo widget-test`, then reply with only its output". The chat ran and finished with "widget-test", but no permission prompt appeared. The transcript showed `entrypoint: sdk-ts` and `permissionMode: default`, and the project allows nothing extra: Claude Code itself treats `echo` as a read-only command and runs it without asking. So the prompt path needed a request that always asks.

**Second run: a file write outside the project.** The instruction asked Claude to create a file in this session's scratch folder with the Write tool, then reply "written". Timings from the start request:

| Time | What happened |
|---|---|
| 0.1 s | The hub answered with the new chat's id. The session was on the list with host `widget`. |
| 3.1 s | The session showed "needs permission": `Write: C:\Users\…\scratchpad\widget-live.txt`, with a request id, `phoneMayAllow: true` (the prompt carried the whole new file as its detail), model `claude-haiku-5-5`, and its transcript path. |
| 3.1 s | Allow was sent through `POST /api/sessions/:id/permission`. |
| 5.7 s | The session was idle and unread ("finished, your turn") with the last reply "written" and one step, "Write widget-live.txt (done)". The file existed with the line "hello from the widget". |
| 5.7 s | `GET /api/sessions/:id/conversation` returned the instruction and "written". |
| 5.7 s | A follow-up through `POST /api/sessions/:id/message`: "Reply with exactly: second turn ok". |
| 7.7 s | Idle again with "second turn ok". The thread had four messages. |

**Screens.** The New chat view and the chat's details (thread, message box, Close chat) were captured on a phone-sized page (`scripts/phone-preview.mjs`, `view=new` and `open=<id>`) and in the desktop widget (`scripts/screenshot.mjs`). The project list started with the most recently used projects.

**Not covered by this run:** a question from such a chat (covered by the automated tests against a stand-in for the SDK), Stop during a turn, and resuming after the process closed (tests only; resuming after a hub restart was checked live later, see the review below).

**From the owner's phone (2026-11-23).** The owner reloaded the page on the Android phone, tapped **+**, and started a chat in Agent-widget through the tunnel. The phone door's record shows, from the paired phone: `POST /api/agents (new chat in Agent-widget)` at 09:13:20 UTC, a follow-up `message` at 09:14:28 asking Claude to run `npm run hub:status`, and `permission (allow)` at 09:14:36. The command ran and Claude's reply (hooks received, two screens connected, eleven sessions) appeared in the chat's thread on the phone and in the widget. The page needed a reload first: an open page keeps the version it loaded until it is reloaded.

A few minutes later, with Wi-Fi off on the phone (the owner's report; the record does not show the network), the owner sent another message, allowed two more prompts (09:16:43 and 09:16:49 UTC), and sent a photo taken with the phone (`message, 1 picture(s)` at 09:17:18 UTC). Claude described the photo correctly and could read its small print, so shrinking it on the phone kept enough detail.

## 18. Phone notifications (2026-11-23)

Built without a Web Push package (`src/hub/remote/webpush.ts`, `push.ts`). Checked by `tests/push.test.ts` (36 tests):

- **Encryption.** The hub reproduces the encrypted message of RFC 8291, appendix A, byte for byte from the RFC's keys and salt. Messages with fresh keys decrypt with the subscribing browser's key and with no other.
- **Signature.** The VAPID token verifies with the hub's public key (ES256), names the push service's origin as audience, lasts 12 hours, and names the phone door's address, not an email address, as the contact. A key pair whose halves do not match is refused.
- **Subscriptions.** Accepted for Google's, Mozilla's, Apple's and Microsoft's push services over HTTPS on the standard port. Plain HTTP, another port, a user name, look-alike hosts, `127.0.0.1` and `localhost` are refused, and so are keys of the wrong size or off the curve.
- **When.** A prompt is announced after 5 seconds, once; one that is over within seconds is not. Nothing is sent while the user is at the computer; locking it announces at once, as do two idle minutes or a minute without a report from the shell. The same prompt held and let go is still one notification. Failed deliveries are tried three times in all. Nothing from before the hub started, before the phone subscribed, or before it turned finished chats on is announced; a prompt that came while the hub was starting is. Only phones of accounts on the door's list are notified; an unpaired phone, a 404 or 410 from the push service, or `dispose` ends them. Redirects are refused, and only the push service's host is ever logged.
- **Routes.** Through the door a paired phone turns its notifications on, changes them, tests them and turns them off, and each step is in `remote.log` without the subscription's address. An unknown push service gets 400, an unpaired phone 401, another origin 403. The shell's presence report is refused through the door (404) and accepted locally, and the computer gets 404 for `/api/push`. The manifest is served before pairing, as `application/manifest+json`.

Notifications that stop (2026-11-23, after the 410 below): 5 more tests. An ended subscription is remembered with its options and without its address, also across a restart; the same subscription is refused; a new one keeps the old options and announces only what begins afterwards; turning notifications off or unpairing forgets the note; a 410 that arrives after the phone already subscribed again changes nothing; and through the door the page sees `ended`, the old subscription gets 400, and the new one is in `remote.log` as "notifications on again". The page's side was photographed at phone size with the browser's push parts stubbed: with notifications no longer allowed, the coral notice on the list and the stopped state in the settings; with them still allowed, the page subscribed again once by itself and showed no notice. On the owner's phone at 12:37, turning notifications on handed the hub the subscription that had ended at 12:05 (Chrome still held it), the test came back 410, and the hub kept the note; a minute later the page threw the old subscription away, made a new one ("notifications on again" in `remote.log`), and the next test was taken by Google's push service (the owner reports it arrived). A test that comes back `gone` now does that at once: staged at phone size, one failed test led to one unsubscribe, one new subscription and a second test that went through, with "Sent." on screen. The subscription made from the home-screen app at 12:38 lasted: at 15:21, after a restart of the app, the owner's test was taken by Google's push service on the same subscription (still the only one, with no 410 in between), and it arrived. So the subscription Chrome made before the page was installed is the likely one that ended.

Live so far: the hub was restarted on the new build and opened the door with "1 paired phone(s), 0 with notifications". The Notifications view was photographed at phone size from the running hub's own page, with the browser's push parts stubbed, in both states. The existing icons rendered byte for byte the same, and the new phone icons were checked by eye. On the phone (owner, 2026-11-23): notifications were turned on at 12:04:34 (`remote.log`) and the test notification arrived through Google's push service. With the computer locked while a chat waited for permission, the phone buzzed, and tapping the notification opened that chat. The page was added to the home screen and opened from its icon. At 12:05:54 Google's push service answered 410 for that subscription and the hub removed it, as designed, so from then on the phone had no notifications, and the page did not show it (see "Not yet proven").

## 19. Setting the width, and formatted messages (2026-12-01)

**First two ways.** A small see-through test window, like the widget's, grew from 344 to 900 px and back with its right edge fixed, while a strip of the real screen around that edge was captured about 30 times a second.

| Way | Captures | Edge out of place |
|---|---|---|
| Resize the window at every step | 212 | 79, in 24 separate jumps of up to 12 px |
| Make the window wide for the drag, then shrink it | 210 | 1 |

The second way was built, and looked perfect in the real widget (0 of 151 captures, twice). **The owner then saw it flash when resizing.** 30 captures a second were too few, and the single bad one above had been the flash.

**Recorded at 60 frames per second** (ffmpeg's `ddagrab`, four changes of width, 420 frames each):

| Way | Wrong frames |
|---|---|
| Make the window wide for the drag, then shrink it | 3: the whole panel drawn far to the left of its place |
| Window always wide, shape changed at every step | 0 |
| Window always wide, shape changed at the start and end | 0 |

With the last two, Windows reported that a click beside the panel goes to the window behind it, and one on the panel to the widget. The middle way was built.

**The real widget.** The new build ran next to the owner's widget, with its own hub, port, home folder and browser profile, so nothing of the owner's was read or changed. The pointer and the cursor position were simulated. Tries in which the owner's real mouse crossed the test window were repeated in the screen-edge tests, because a real move without a button ends a drag.

| Action | Result |
|---|---|
| Five drags (250 px wider, 90 px narrower, 330 px wider, far past 960, far past 344), recorded | Exact each time, stopping at 960 and 344 px. Right edge and top unchanged, no window resize. 0 of 540 frames wrong, with the panel seen at more than 90 widths (repeated on the final build) |
| Drag 180 px in three steps | Exactly 180 px wider |
| Click on the handle; double-click; double-click with a 5 px shake | Nothing changes; normal width; normal width |
| Shrink to the strip, or reload the page, in the middle of a drag | A click beside the strip or panel still goes to the window behind |
| Strip at the far left, opened, handle and header clicked, strip again | Not moved. With no room to the left, the handle does not widen the panel |
| A 600 px panel opened from a strip at the far left, narrowed by 200 px | Right edge unchanged |
| Short list near the bottom, a tall chat opened, handle and header clicked, back to the list | Not moved |
| The second monitor (same scaling), also up to the line between the two and after a reload | Right edge unchanged, and the panel stops at the screen's left edge |
| Drag the header | Moves exactly as asked |

The owner's widget was then restarted on the final build. Windows reported its window as 984 px wide, with only the part around the strip counting. At two points beside the strip a click would go to another window, and on the strip to the widget. The owner then dragged the handle by hand and confirmed that the flash is gone (2026-12-01). It works on the second monitor too (the owner, 2026-12-01).

**Messages.** A message like the one in the owner's screenshot (headings, addresses, a Windows path, a table) and one with nested lists, code, a quote and tasks were photographed in the widget at 344 and 640 px and on a phone-sized page, and the list with a waiting prompt and a question at 800 px. Nothing was wider than its panel. A click on a link asked the shell to open exactly that address, with a stand-in for the browser. Of eight unsafe or malformed values sent straight to the shell, none was opened. The cases from the code review were photographed too, after the fixes. `tests/markdown.test.ts` (32 tests) covers the reader and what it draws. A larger search outside the repository, with four random seeds, found no lost word in 1.2 million random messages (apart from a code block's language name, which is hidden on purpose; a link's address counted as kept, since it is shown beside the link or in its tooltip). The slowest of 100,000 strange messages of 8000 characters took 43 ms to read. Every word and path in the project's own documents was shown as written. This was run on the final code.

## 20. API key for chats, and plan usage off by default (2026-12-02)

**API key.** A chat was started through the Agent SDK exactly as the runner prepares it, with a made-up `ANTHROPIC_API_KEY` and without the user's settings, so the widget's hooks did not report it. `chatEnvironment` passed the key on and left no `CLAUDE_` variables. Claude Code reported `apiKeySource=ANTHROPIC_API_KEY` and warned that the key takes precedence over the claude.ai login. It asked for no approval, and the turn ended with "Invalid API key". So a set key is used, and Claude Code does not fall back to the login. Without a key, chats use the Claude Code login as before (section 17). `tests/agents.test.ts` covers which variables are passed on, including an empty key, which counts as not set.

**Plan usage.** A test hub with made-up usage files and no login: without `AGENT_WIDGET_PLAN_USAGE`, and with it set to `0`, the state had no usage and the log said "plan usage is off". With `1` it had the made-up Claude numbers and the log said "plan usage is on". `tests/usage.test.ts` covers which values turn it on.

## Not yet proven

| Item | Why it matters | How to check |
|---|---|---|
| Monitors with different scaling | Windows takes a window's scaling from the screen most of it is on. The window is wider than the panel, so near the line between two screens with different scaling, that could be the wrong one. Both of the owner's screens are at 100%. | Try it when a screen with another scaling is connected. |
| Where keyboard focus goes after a typed answer is sent | Clicking and typing were confirmed by the owner. On release, Windows may give focus to the next window in the stacking order, which for an always-on-top window can be the taskbar instead of VS Code. | Send a typed answer from the widget and see whether the cursor is back in VS Code. If not, the shell must remember and restore the window that had focus. |
| Whether the widget always repaints at once, and never vanishes while VS Code windows are switched | Two of four captures showed an older picture (section 11), and the owner saw the widget vanish while switching VS Code windows (2026-11-22). Background throttling and Chromium's occlusion guess are now off, the shell claims the top again every 15 seconds (tested: back on top 8 s after being pushed out of the layer), and a tray click always brings it back. The vanishing was not reproduced on demand, so the cause is likely but not proven. | Keep using it. If it vanishes again, note the time and look at `~/.agent-widget/widget.log`. |
| A held prompt in a terminal session | Not tested, so the hub does not hold prompts from terminal sessions. | A manual test in an interactive terminal. |
| Plan usage over time | The numbers were checked once against the endpoint's own answer. Whether they keep matching `/usage` in Claude Code and the Codex app over days, and how often the endpoint may be asked, was not observed. | Compare the strip with `/usage` now and then. The hub logs when it switches between the endpoint and the Claude app's record. |
| A prompt answered from the phone over mobile data | Section 16 covers the login, the tunnel and pairing on the owner's phone. Answering a held prompt or question from the phone, live updates over a long session, and Cloudflare rotating its keys were not observed yet. | Answer a real prompt from the phone, away from home Wi-Fi. |
| A file edit allowed from the phone | Section 17 covers a chat started from the phone, follow-ups, commands allowed from it and a photo, also over mobile data. Allowing an edit, which the phone may only do when the prompt carries the whole change, was not observed. | Ask a chat to change a small file, check that the prompt shows the whole change, and allow it from the phone. |
| A phone's subscription that ends | 80 seconds after the owner turned notifications on, Google's push service answered 410 and the hub removed the subscription (section 18). The timing fits the page being added to the home screen: Android gives the installed app its own notification permission, and Chrome may end the browser's subscription then. Not confirmed. The page now subscribes again by itself or shows a coral notice (section 18), but that was tested with the browser's push parts stubbed, not on the phone. | Turn notifications on from the home-screen app, wait a few minutes, and check that `npm run devices` still shows "notifications on" and that a notice arrives. |
| Text put into a VS Code chat's message box | The extension's link accepts `prompt` (read from its code), and the shell builds the link (tested). Whether the text lands in the right chat, also when that chat is not open, was not observed. | Use **Put in VS Code** on a VS Code chat's details. |
| Codex seen live | The Codex adapter was written from session files recorded by the Codex desktop app (0.169) and is tested against synthetic files. No Codex session ran during the build. | Start a Codex task and check that a row appears and follows it. |
| The Claude desktop app seen live | Its Code tab writes the same transcripts (22 were found, marked `claude-desktop`) and reads the same settings, so the hooks should fire. Not observed. | Start a Code session in the Claude app and check that a row appears. With answering on, check that its own prompt and question card still appear while the widget can answer them: the hub holds prompts from the Claude app on the same assumption as VS Code, which the proofs did not cover. |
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

Left for later, listed in [TASKS.md](TASKS.md): showing in the UI when the hooks carry an old token, rotating the log while the hub runs, and keeping settings backups outside Claude Code's folder.

### Review of answering questions (2026-11-22)

A separate review agent read the change that answers questions from the widget. It found nothing that could leave a held call open or break Allow and Deny, and seven smaller problems:

| Finding | Outcome |
|---|---|
| A permission prompt left behind by the main agent (denied in the chat, so no PostToolUse) kept the row on "needs permission" when the agent then asked a question. The hub held the question, but no screen showed it. | Fixed. A question from the same agent now counts as moving on from its old prompt, like any other tool call. The hub also refuses to hold a question while another agent's prompt is open. |
| Clicking from one answer box straight into another lost the keyboard | Fixed. Moving between answer boxes keeps it. |
| The keyboard could stay lent if the form went away before its text box got focus, or if Windows refused focus | Fixed. The form tracks every loan and ends it when it goes away. The shell ends a loan that did not lead to focus after 0.6 s. |
| Long typed answers in Chinese or Japanese could exceed the 16 KB body limit | Fixed. The question route accepts 64 KB. |
| Allow on a subagent's prompt turned the row blue although a question was still open | Fixed. After an answer the status follows the same rule as everywhere else. |
| Enter used to confirm a candidate while composing Chinese or Japanese sent the answer | Fixed. |
| Found in the owner's hand check, not by the review: Claude Code sends a generic "needs your permission to use AskUserQuestion" notice when a question stays unanswered for about six seconds. The hub took it for a new permission prompt, which replaced the question form with "Answer in VS Code". The proofs answered within a few seconds, so the notice never came. | Fixed. While a question is open, that notice belongs to the question. |
| After sending a typed answer, Windows may give focus to the next window in the stacking order, which for an always-on-top window can be the taskbar rather than VS Code | Open. Part of the owner's hand check below. |

### Review of chats started by the hub (2026-11-22)

A separate review agent read the Phase 3 change: the project list, the runner, prompts held through the SDK, the new routes and their phone rules, and the screens. It confirmed that a chat only starts in a listed folder, always asks before acting, never gets an "always allow" rule, that every held prompt is answered exactly once (a deny on every path but an answer from a screen), and that a hub chat's hook call is never held a second time. It found two serious problems and several smaller ones:

| Finding | Outcome |
|---|---|
| A phone could allow a command whose end it never saw. The row's command box cut long text off at about four lines without an ellipsis, while the hub only checked that the summary itself was not shortened. This was older than Phase 3, but Phase 3 relies on it more. | Fixed. The box scrolls on the computer and is shown whole on a phone. A command over 100 characters, or with spacing the one-line summary would hide (a lone carriage return separates PowerShell statements), carries its full text as the prompt's detail. Requests with invisible characters (bidirectional controls, zero-width characters) are never allowed from a phone. |
| A second "turn ended" (a background task finishing) left an old idle timer behind, which could close a chat 30 minutes later in the middle of a turn | Fixed. One timer per chat, and it closes the chat only if nothing runs and nothing waits for an answer. |
| Switching answering off did not cover prompts already held from VS Code chats | Fixed. Switching off lets go of them at once, and while it is off a phone answers nothing. |
| A hub chat could stay marigold or blue after its prompt was denied without an answer, or after a hub restart | Fixed. Such a prompt is taken off the session; a busy hub chat is shown as stopped after a restart ("Send a message to carry on"); Stop on a chat without a process shows it as stopped. |
| The question form kept its own keyboard loan, so moving between it and the message box could give the keyboard away | Fixed. The page has one loan, shared by every text box (`src/ui/keyboard.ts`). |
| Building the project list used synchronous file checks on the hub's thread | Fixed. All checks are asynchronous, in parallel, and give up after 2 seconds. |
| Six finished chats blocked a seventh for 30 minutes | Fixed. At the limit the chat that has been quiet longest is closed; its next message resumes it. |
| The list offered folders Claude Code was never told to trust | Each folder is now marked trusted or not, from `hasTrustDialogAccepted` in `~/.claude.json` (a trusted folder above counts). A phone cannot start a chat in an untrusted folder; the computer can, and the chat then runs without that folder's own settings and hooks. On this computer every project used recently is trusted. |
| "Put in VS Code" could exceed Windows' 2081-character link limit with longer or accented text, and lost the draft | Fixed. The text must fit in 1900 characters once written into the link, checked on the page (which keeps the draft) and in the shell. |
| A held question could be hidden behind a subagent's prompt without buttons | Fixed. Showing a held prompt takes such leftovers off, and a hidden question is shown again. |
| Smaller: a chat closed while starting kept running; a failed resume reported success; the environment filter also removed settings such as `CLAUDE_CODE_GIT_BASH_PATH`; `.credentials.json`, `.git\config`, `dangerouslyDisableSandbox` and `a\.\b` paths slipped past the phone's never-list; the thread stopped following a chat after 60 messages, and a slow connection could keep it from updating; the door's comment was out of date | All fixed. |
| A phone can read the thread of any Claude Code chat, not only hub chats | Kept on purpose: reading what a VS Code agent answered is one of the reasons for the phone page. Documented in the phone door section. |
| Stop works from a phone while answering is off | Kept on purpose: stopping is the safe direction. Documented. |

The tests for these are in `tests/agents.test.ts` ("fixes from the code review") and `tests/permissions.test.ts`. After the fixes the live test of section 17 was run again on the new build, and a chat whose process ended with the previous hub was resumed from its transcript: asked what it had written, it answered "hello from the widget".

### Review of phone notifications (2026-11-23)

A separate review agent read the change: the push encryption and signing, the notifier, the routes and the door's list, the service worker and manifest, and the shell's presence report. It confirmed the encryption against RFC 8291 and the signature, the check of subscription addresses, that the signing key and the subscription addresses appear nowhere but `push.json` (only a host in the log, only a short hash to the phone), that no route is reachable through the door that should not be, and that the presence report cannot block or crash the widget. Its findings:

| Finding | Outcome |
|---|---|
| One prompt could notify twice: the notice was keyed on the hub's request id, which comes and goes while the same prompt waits (let go after 25 minutes or when answering is switched off, or answered in VS Code before the tool has finished) | Fixed. The key is when the prompt began and the tool call's own fingerprint. |
| A failed delivery was never tried again, so a network drop could lose a prompt for good | Fixed. Tried again after 30 and 60 seconds, three times in all. |
| A hub restart could buzz the phone: Codex's first read sets its chats' times to now, and before the shell's first report the user counted as away. A prompt that came while the hub was starting was never announced. | Fixed. The notifier starts after Codex's first read, sends nothing before the shell has reported or 45 seconds have passed, and announces a prompt newer than the hub's start. |
| Phones of an account taken off the door's list kept getting notifications | Fixed. Only phones of listed accounts are notified, and the others' subscriptions are dropped when the door opens. |
| The push request followed redirects, which could lead around the list of push services | Fixed. Redirects are refused. |
| The service worker's path check could be fooled by a tab character, which `URL` removes | Fixed. The link is resolved and must stay on the page's own origin. |
| Safari ends a subscription after a few messages that show nothing, and the worker showed nothing while the page was in front; turning notifications on could also send a burst of older states | Fixed. Every message is shown, silently while the page is in front, and only states newer than the subscription are sent. |
| `dispose` left timers and a listener behind | Fixed. |
| `?open=` marked a chat as seen on the computer too, so a screenshot changed the state | Fixed. Only the phone page does that. |
| The test route reported its own rate limit as a push service failure | Fixed: 429. |
| A chat's title can be the start of the first instruction, and shows on the lock screen | Kept: the title is what tells chats of one project apart. Android can hide notification content on the lock screen. |

### Review of the width and formatted messages (2026-12-01)

An independent reviewer read the first build and tried it in its own test setup. It found no way for a message to run code, load anything or leave the page. The first column is what it found.

| Finding | Result |
|---|---|
| A crafted message of 8000 characters froze the page for 1.2 s, and twelve of them for 15 s. The stress test did not have such a message. | Fixed. Backticks and brackets are paired once for the whole text. Reading that message takes about 1 ms, and it is now in the tests. The larger search then found a similar case with brackets (207 ms), also fixed. |
| Table cells disappeared when a row had too many, for example because of a "|" inside code | Fixed. A "|" inside code does not split a row that has too many cells, and any left over stay in the last cell. |
| Windows paths outside code lost backslashes (`Alex\.claude`). The hub's own error notes were formatted too. | Fixed. Backslashes in paths are kept, and that note is shown exactly as it is. |
| If the handle disappeared in the middle of a drag, the window stayed wide and took clicks | Gone. The window is never held wide; only its shape changes, and it always catches up. |
| A click on the handle could change where the widget sits | Fixed. Only moving it, or really dragging the handle, does. The same was true of a click on the header. |
| Third-level bullets in numbered steps moved up a level; numbers inside lists became letters, and numbered tasks lost theirs | Fixed. Our own check of the pictures also found that two numbered lists with a blank line between them were numbered as one. The written numbers are now kept. |
| Code such as `handlers[i](event)` became a link; a link's real target could be hidden, above all on a phone | Fixed. Only addresses and files become links, and the target is shown when the label hides it. |
| Text on a code block's first line was hidden; `*` and `_` disappeared from names and patterns; `<br>` in a sentence disappeared | Fixed. |
| Curly quotes and cut-off ends became part of web addresses | Fixed. |
| A shaky double-click on the handle did not reset the width | Fixed. |
| A message made only of signs could create thousands of elements | Fixed. Above 6000 parts it is shown as plain text. |
| Older than this change: after any click on the header or the strip, the shell believed a drag was going on, and did not bring the widget back to the top every 15 seconds until it was next moved | Fixed. The page now reports the end of every press. This may be one reason the widget seemed to vanish; not proven. |
