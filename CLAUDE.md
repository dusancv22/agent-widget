# Agent Widget: notes for AI agents working in this repository

An always-on-top Windows widget that shows what AI coding agents (Claude Code, Codex) are doing. Read [README.md](README.md) for what it does and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before changing structure.

## Layout

- `src/hub/`: background Node process that owns all state (HTTP server, session store, provider adapters, hook installer, plan usage, phone door and phone notifications in `remote/`, the chats it runs itself in `agents/`, CLI)
- `src/ui/`: React web UI, served by the hub from `dist/ui`
- `src/desktop/`: Electron shell (window, tray, opening VS Code)
- `src/shared/types.ts`: types used by both the hub and the UI. No Node or browser imports here.
- `tests/`: Vitest tests for the hub

## Commands

```powershell
npm run build       # tsc for hub and desktop, vite for the UI
npm test            # all tests
npm run typecheck   # both TypeScript projects, no output
npm run widget      # start the widget (it starts the hub)
npm run hub:status  # is the hub running, how many events has it received
npm run hub:stop    # stop the hub (a running widget restarts it within 15 s)
npm run demo        # add five made-up agents; `npm run demo -- clear` removes them
npm run shortcut    # desktop shortcut with the app icon (`-- --start-menu` adds a Start menu one)
npm run icons       # render assets/icon.ico and the tray images from the two SVGs in assets/
npm run phone       # a live, clickable phone-sized window of the page (needs a running hub)
npm run remote:status   # the phone door's settings; remote:setup and remote:off change them
npm run devices     # paired phones; devices:forget unpairs all of them
```

After changing hub code: `npm run build:node`, then `npm run hub:stop`. The running widget starts the new build. After changing UI code: `npm run build:ui`. The widget page needs a reload, which means restarting the widget from its tray menu.

To look at the UI without a person at the screen: quit the widget, then `node scripts/screenshot.mjs out.png [query]`, where the query is `open=<session id>`, `view=strip` or `view=new`. Only one widget runs at a time.

To see the page as a phone shows it: `node scripts/phone-preview.mjs out.png [query] [--size 390x844]`. It needs a running hub but not a closed widget: it uses its own hidden window with a phone's size, touch input and no desktop bridge.

## Rules that must not be broken

1. **The hub must never slow down or block an agent session.** The hook endpoint answers every call with an empty `200` straight away. The only exception is a permission prompt or question held by `src/hub/claude/permissions.ts`, which is safe because the chat shows its own prompt or question card at the same time (proven in `docs/PROOF-TEST.md`, sections 10 to 13). Do not hold anything else (plan approvals included), and do not hold prompts from hosts that were not tested (terminal sessions).
2. **The hook installer edits the user's global Claude Code settings.** It must only add and remove its own entries, always back up first, refuse invalid JSON, and write atomically. Any change to `src/hub/claude/hooks-installer.ts` needs its tests updated and passing. Preview against a copy with `AGENT_WIDGET_CLAUDE_SETTINGS`.
3. **Screens get data only from the hub's API.** Do not read transcripts or session files from the Electron shell or the UI.
4. **Everything from outside is untrusted input**: hook payloads, Codex session lines, IPC messages from the page. Keep the defensive parsing.
5. **Never expose the hub beyond the loopback address** as a shortcut for phone access. The phone reaches the hub only through the phone door (`src/hub/remote/`), and only after its login check and pairing. Any route the phone door lets through must be on its short list in `door.ts`, and the hub refuses computer-only routes for the door a second time (`Scope` in `server.ts`). A phone may only allow what it could see in full (`phoneMayAllow`), can switch answering off but not on, and pairs only by typing the code shown on the computer. Notifications go only to the push services listed in `src/hub/remote/webpush.ts`, never to an address a phone sends, and a subscription's address is never logged. See `docs/ARCHITECTURE.md`, "The phone door" and "Notifications on the phone".
6. **Each status colour has one meaning in the UI**: marigold is "blocked on you", mint is "finished, your turn", blue is "working". Only agents in the first two states change position. Character colour means the project (`src/ui/appearance.ts`), and no project colour may resemble a status colour. See `docs/DESIGN.md`.
7. **A permission prompt belongs to one tool call.** Do not clear `permission` or `question` on unrelated events. The rules and their reasons are in `docs/ARCHITECTURE.md` under "The session model", and `tests/status-rules.test.ts` holds them in place.
8. **The Claude login token is only read, and only when plan usage is turned on.** Plan usage stays off unless the user sets `AGENT_WIDGET_PLAN_USAGE` (`planUsageEnabled` in `src/hub/usage/monitor.ts`); never make it a setting a screen can switch on. The `showUsage` setting (tray: "Show plan usage") only shows or hides the strip, and must stay that way. `src/hub/usage/claude.ts` reads the token from Claude Code's credentials file and sends it to the usage endpoint, nowhere else. Never refresh it (a refresh replaces the refresh token and could sign Claude Code out), and keep it out of every log line, error message, file and API response.
9. **Chats the hub starts always ask before acting.** `src/hub/agents/runner.ts` runs them with `permissionMode: 'default'`, only in folders on the project list (`src/hub/agents/projects.ts`), and their prompts go through the `PermissionDesk` with the same phone rules. They get `ANTHROPIC_API_KEY` when it is set (`chatEnvironment`), and otherwise use the Claude Code login. Never pass a mode or setting that skips prompts, and never let a screen choose an arbitrary folder.

## Things that will trip you up

- Shells started from VS Code or from a Claude Code session carry `ELECTRON_RUN_AS_NODE=1`. Running `electron .` there shows no window. Use `npm run widget`, which removes the variable.
- The same shells carry `CLAUDE_CODE_*` variables. A `claude` process started from them reports itself as a VS Code session. `scripts/proof/permission-proof.mjs` strips them.
- The `claude` on the PATH may be older than the binary inside the VS Code extension. Check versions before concluding that a hook feature does not work.
- VS Code's command-line script lives in a version-named folder that changes on every update. `src/desktop/vscode.ts` searches for it, so do not hard-code the path.
- The widget window is not focusable. The one exception is typing an answer to a question: the page asks the shell for focus (`window.agentWidget.keyboard(true)`, `lendKeyboard` in `src/desktop/main.ts`) and gives it back after sending, on Escape, or when the window loses focus. Any new text input must do the same, and ask during the click itself, because an unfocused page may not get the focus event of its text box.
- Because it is not focusable, `-webkit-app-region: drag` does nothing in it. Moving and resizing are done in `src/ui/drag.ts` with help from the shell. Do not put the CSS drag region back.
- The widget window is transparent. Chromium stops drawing windows it believes are covered, and that guess goes wrong for it, so `CalculateNativeWinOcclusion` is turned off at the top of `src/desktop/main.ts`. Do not remove that line. Window events are logged to `~/.agent-widget/widget.log`.
- The widget window is always 984 px wide, and `setShape` limits it to the panel (`place` and `shapeWindow` in `src/desktop/main.ts`). Never change its width to fit the panel: moving its left edge makes the panel shake or flash. Its bounds are not the panel's size; use `visible`. To check for flashes, record the screen at 60 frames per second (ffmpeg's `ddagrab`). Plain screen captures (about 30 per second) missed one the owner saw.
- `src/ui/parse-markdown.ts` differs from CommonMark on purpose wherever that would hide or change what an agent wrote. Read the list at its top before "fixing" it. Its component is `Markdown.tsx`; a file called `markdown.ts` next to it would be taken for the same module on Windows.
- npm 11.1.0 can crash with "Cannot read properties of null (reading 'edgesOut')" when it works out new package versions, as it did for Vitest 4: Vite's optional developer tools and Vitest need each other. Let a newer npm 11 do that one step (for example `npx npm@11.21.3 install --save-dev <package>`), not `--legacy-peer-deps`. Installing from the finished lock file works with 11.1.0. While the widget runs, do not use `npm ci`, which deletes the Electron files in use.
- Electron's `screen` module may only be used after `app.whenReady()`. Using it earlier throws and leaves a process with no window (this happened once; start failures are now logged to `widget.log`).
- When moving the window from pointer events, use the cursor position from the shell (`screen.getCursorScreenPoint()`), not coordinates from the page. The page's coordinates lag while its own window moves.
- Do not type the byte-order-mark character, or its escape sequence, into source or commands. It gets converted into the invisible character. Use `String.fromCharCode(0xfeff)` or compare char codes, as the hook installer does. The same happens to other Unicode escapes (backslash, u, four hex digits) written through the editing tools: the line and paragraph separators in a regular expression once broke the build. Use Unicode classes such as `\p{Cf}`, `\p{Zl}` and `\p{Zp}`, or `String.fromCharCode`.
- To test the widget without a person: `scripts/screenshot.mjs` for looks, and real mouse input through the Windows API for behaviour (find the window titled "Agent Widget", then `SetCursorPos` and `mouse_event`). Both were used for the checks in `docs/PROOF-TEST.md`.
- Codex's session-file format is not a published contract. Keep the reducer tolerant of missing fields.
- `cloudflared` without `--config` reads the default `~/.cloudflared/config.yml`, which may belong to a second tunnel on the same machine. A `tunnel route dns` without `--config` once attached the widget's hostname to that other tunnel. For the widget's tunnel, always pass `--config` with its own file (for example `~/.cloudflared/agent-widget.yml`), as `src/hub/remote/tunnel.ts` does. Never change the default file or another tunnel.
- Windows PowerShell 5.1 swallows the `--` in `npm run <script> -- --flag`, so the flags never reach the script. Call `node dist/hub/cli.js …` directly, or use Bash.

## Conventions

- TypeScript strict mode. The Node side compiles to CommonJS, the UI is an ES module bundle.
- Pure functions for anything that decides meaning (the reducers, the describer, the installer's merge functions), with the clock passed in.
- Docstrings on exported functions and types, and comments where the reason is not obvious.
- Keep [docs/TASKS.md](docs/TASKS.md) and [docs/PLANNING.md](docs/PLANNING.md) current when a phase moves.
- Videos (`*.mp4` and similar) and other people's media are never committed. The reference video stays local. Our own screenshots and demo GIFs may go in `docs/images/`, and may only show invented data.
