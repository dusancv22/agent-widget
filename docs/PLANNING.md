# Planning

Goals, decisions and roadmap for Agent Widget. The task list is in [TASKS.md](TASKS.md). The technical description is in [docs/ARCHITECTURE.md](ARCHITECTURE.md).

Last updated: 2026-11-20.

## Goal

One place that shows what every AI coding agent on the computer is doing, always visible, and from which the agents can be answered and instructed. First on the desktop, later from a phone.

Requirements, in the owner's words and order:

1. Track all chats, whether VS Code is minimised, maximised or not in front.
2. Cover every tool in use: Claude Code in VS Code, the Claude desktop app, and Codex.
3. Be controllable from an Android phone over mobile internet, through a web app with a login.
4. See it working on the computer before building the phone part.

## Decisions

| Decision | Reason |
|---|---|
| A separate **hub** process owns all state. The widget is one screen on it. | The hub keeps tracking while the widget is closed, the phone becomes a second screen instead of a rewrite, and the hub can later start before anyone signs in to Windows. |
| **Electron and TypeScript** for the desktop shell. | Node was already installed and Rust was not. The interface is HTML and CSS, and always-on-top frameless windows are routine in Electron. The cost is memory: measured at about 390 MB of working set across its five processes on 2026-11-20 (window, renderer, graphics, a helper, and the hub at about 60 MB), which is more than the 150 MB first estimated. Since the shell is thin, it could be replaced by a lighter one later without touching the hub or the UI. |
| **Hooks** for Claude Code. | They push every event the moment it happens, cover every Claude Code host with one configuration, and are the only way to answer a permission prompt from outside. |
| **Reading session files** for Codex. | Codex writes a complete event log per conversation. Reading it needs no change to Codex's configuration, where a `notify` program is already set up for something else. |
| **Own name and look.** | The reference video's branding belongs to its author. See [docs/DESIGN.md](DESIGN.md). |
| Version 0.1 **only observes**. | Monitoring cannot disturb the agents. Answering prompts touches the permission flow of every chat and gets its own phase with its own test. |
| **Server-Sent Events** for live updates. | One-way, reconnects by itself, no extra library, and passes through ordinary proxies and tunnels. |
| The hub listens on the **loopback address only**, with a secret token. | Session data includes commands and their output. See the security model in the architecture document. |
| Three states with their own colour, mark and movement: **working** (blue, animated), **blocked on you** (marigold), **finished, your turn** (mint). Agents in the last two are pinned to the top. | Owner feedback on the first version: it was not obvious at a glance which agents were still working and which were waiting. |
| A finished agent stays marked **until it is looked at** (its row or its chat is opened from the widget), then drops back into the list. | With many chats open, most are finished at any moment. If all of them stayed highlighted, a newly finished one would not stand out. |
| Moving and resizing are **done by hand** in the page and the shell. | The window never takes keyboard focus, and in such a window the standard drag region does nothing. Tested. |
| The window is **always as wide as the widest panel**, and its shape says which part counts. | Moving the window's left edge made the panel shake, or flash at the start and end of a drag (the owner saw it; 3 of 420 recorded frames). With the shape, 0 of 540. |
| **Plan usage is off by default**, turned on with `AGENT_WIDGET_PLAN_USAGE`. | It reads Claude Code's stored login token and asks an unpublished Anthropic endpoint, which Anthropic's rules may not allow for other tools and which may stop working. Users should choose it knowingly. |
| Chats the hub starts use **`ANTHROPIC_API_KEY` when it is set**, and otherwise the Claude Code login. | Anthropic asks tools built on the Agent SDK to use API keys. |
| Agents' messages are formatted by **our own Markdown reader**, not a library. | The same page can approve commands, also from a phone. The usual libraries bring dozens of packages into it. |

## Commands from the phone

"Controlling the agents from the phone" is three different things, and they are not equally possible.

| Command | How it will work | Limit |
|---|---|---|
| Answer a waiting agent (allow, deny, pick an option) | The hub keeps the `PermissionRequest` hook call open until an answer arrives from any screen. | None known. Proven to work on this machine. |
| Start a new agent | The hub runs the session itself through the Claude Agent SDK. It appears in the widget like any other and can be opened as a VS Code tab afterwards. | It is not a VS Code tab while the hub runs it. |
| Instruct an existing VS Code chat | "Continue from phone": the hub makes a copy of the chat with its full history and continues the copy. Back at the desk, the continuation opens as a tab. | The hub cannot type into the live tab itself. Hooks cannot push a prompt into an idle chat, and the one mechanism that could (channels) is ignored in sessions hosted the way VS Code hosts them. For that exact case, Claude's own Remote Control stays the tool. |

### Reaching the hub from the phone

Recommended: a **Cloudflare Tunnel** with Cloudflare's login page in front of it.

- The computer opens no ports. It makes an outgoing connection to Cloudflare.
- The login (for example a Google account) happens at Cloudflare, before any request reaches the computer.
- Push notifications work in a web app on Android once the page is served over HTTPS.
- It needs a domain or subdomain managed in Cloudflare. The free plan is enough.

On top of that login the hub should require a paired device, log every remote action, and never allow switching an agent to bypass-permissions remotely.

Alternatives that were considered:

| Option | Why not first |
|---|---|
| Tailscale (private network) | Works and is very safe, but needs an app on the phone. The owner asked for a plain web login. |
| A hosted backend with accounts | The computer would accept no inbound traffic at all, and state would be visible while it is off. It is much more to build and run, and chat and command text would sit in a third-party cloud. |
| Exposing the port directly | Not acceptable. The endpoint will be able to approve shell commands. |

### The Windows sign-in screen

The owner reported that Claude's Remote Control sometimes does not work when the computer is on but at the Windows sign-in screen. The likely cause, not verified: before sign-in after a restart, VS Code is not running, so there are no chats to reach. If the session was only locked, everything keeps running unless the computer went to sleep.

The widget has the same limit for VS Code chats. Agents the hub runs itself are different: if the hub can start at boot under the owner's Windows account, they would be reachable at the sign-in screen. This is plausible and untested.

## Roadmap

| Phase | Content | Status |
|---|---|---|
| 0 | Proof test of the mechanisms | Done, see [docs/PROOF-TEST.md](PROOF-TEST.md) |
| 1 | Desktop widget, monitoring: hub, Claude Code and Codex adapters, list, details, jump to chat, sounds, tray | Done in 0.1.0 |
| 2 | Desktop widget, interactive: Allow and Deny, answering questions | Built and proven end to end; the owner's hand check of answering a question is open |
| – | Usage limits: bars for the Claude and Codex plan limits | Built; the owner's comparison with `/usage` is open |
| 3 | Hub-run agents: start a new chat in an existing project from the widget or the phone, its thread and message box | Built 2026-11-22 (live test passed); continuing a chat from a copy is open |
| 4 | Phone web app: tunnel, login, mobile layout, push notifications | Live on the owner's own hostname since 2026-11-22 (owner's phone paired); notifications and the home-screen app built and checked on the owner's phone 2026-11-23 |
| 5 | Hub starts at boot, before sign-in | Planned, needs a feasibility test |

Each phase is tested on the desktop before the next one starts. The phone comes last on purpose: by then every command already works locally.

## Open questions and risks

| Item | Notes |
|---|---|
| A held hook call and the VS Code prompt | Resolved on 2026-11-20: they run side by side, the first answer wins, and a late answer is ignored (`PROOF-TEST.md`, section 10). Claude Code does not release a held call when VS Code answers, so the hub releases it itself. Terminal sessions were not tested and are not held. |
| Codex live behaviour | The adapter was written from recorded files. It needs a look at a live Codex task, and a decision on whether Codex's own hook or notify system would give better data. |
| The Claude desktop app | Expected to be covered by the same hooks. Not seen live. There is no jump to its chats yet. Cowork sessions run in a virtual machine and are probably not reachable. |
| Jumping with several VS Code windows | Works in the case tested. Needs trying with a different window used last. |
| Widget height | With many open chats the list is tall. Options: a compact one-line row for idle agents, or hiding idle agents after a while. |
| Memory use | About 390 MB in total. Options to try: turn off hardware acceleration to drop the graphics process, run the hub with plain Node instead of Electron's copy, or move the shell to a lighter runtime. |
| Stopped hub with hooks installed | Each event leaves a harmless error entry in the transcript and costs about 5 ms. Decide whether "stop tracking" should also remove the hooks. |
| "Needs permission" after the prompt was answered | Claude Code sends nothing when a prompt is answered, so the row is late for long commands. Solved for prompts answered in the widget once Phase 2 exists. |
| "Seen" depends on the widget | A finished agent read directly in VS Code, without clicking it in the widget, stays marked as "your turn" until the next message. There is no signal for a chat tab being looked at. |
| Packaging | The widget runs from the repository with `npm run widget`. An installer and a proper "start with Windows" entry come when the tool has settled. |
| Old `claude` on the PATH | Version 2.1.260 does not call permission hooks in headless mode. Update it before relying on prompts being answered for terminal sessions. |

## Environment notes

Facts about the development machine that the design relied on:

- Windows 10, Node 23.8, npm 11.1, Electron 45, TypeScript 7, React 19, Vite 8.
- VS Code extension for Claude Code 2.1.329, with its own bundled binary.
- Codex CLI 0.128 on the PATH, and the Codex desktop app with a newer bundled build (0.169).
- The Claude desktop app is installed. Its Code sessions use the same transcript folder as VS Code.
- The user settings file already had three hooks from other tools. They are preserved.
