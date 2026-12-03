# Agent Widget

An always-on-top Windows panel that shows what each of your AI coding agents is doing, so you stop switching between chats to check.

<img src="docs/images/hero.png" alt="Two views of Agent Widget: a list of five coding agents, with one waiting for permission at the top, one finished and three working, and a finished agent's chat with a formatted summary" width="100%">

*All pictures use made-up agents, chats and usage numbers.*

## What it does

AI coding agents work on their own, then stop when they need an answer. With several running, it is easy to leave one waiting without noticing.

Agent Widget puts them all in one small panel that stays on top of your other windows. Agents that need you move to the top of the list. Once you turn answering on, you can reply to many of them from the panel or your phone, without opening the chat.

<img src="docs/images/demo.gif" alt="Animation: a working agent asks for permission and moves to the top of the list. Allow is clicked, the agent finishes, and its result is opened" width="100%">

*One task from start to finish. The agents are made up, and the mouse pointer was drawn in for the recording.*

## Features

- **See every agent at a glance.** Each has its own row, with its current step and project, and its plan progress and model when they are known.
- **Notice who needs you.** Blocked agents move to the top, followed by agents that have just finished. Optional sounds tell you when either happens.
- **Answer without switching windows.** Allow or deny a request, or answer a question, right in the panel. This is off until you turn it on, and the prompt in VS Code keeps working too.
- **Go straight to the right chat.** One click brings a Claude Code chat's VS Code tab to the front.
- **See what an agent did.** Open an agent to see its plan, recent steps and last command. For Claude Code, you can also read its latest messages with headings, lists, tables and code.
- **Watch your plan limits, if you choose to.** This is off until you turn it on. It shows how much of your Claude and Codex limits you have used and, when it is known, when they reset. Read [how it works](#optional-settings) before turning it on.
- **Check in from your phone.** An optional phone page has its own login, pairing and notifications. You set up the connection yourself with Cloudflare.
- **Start new Claude Code chats.** Choose one of your projects on the computer or phone. These chats use Claude Code's normal permission mode, never one that skips prompts. Claude Code can still run what it treats as safe, or what your settings allow, without asking. They use your API key if one is set, and otherwise your Claude Code login ([details](#optional-settings)).

### What it tracks

| Source | Tracked | How | Jump to the chat |
|---|---|---|---|
| Claude Code in VS Code | Yes, confirmed live | Hooks | Yes |
| Claude Code in the Claude desktop app (Code tab) | Expected, not yet seen live | Same hooks | Not yet |
| Claude Code in a terminal | Expected, no live test recorded | Same hooks | No |
| Codex (desktop app, CLI, IDE extension) | Built from real session files, not yet seen live | Reads Codex session files | Not yet |

"Not yet seen live" means the code exists and is tested with recorded or made-up data, but has not yet been confirmed with a real session. Ordinary chats in the Claude app and Cowork sessions are not tracked.

## Screenshots

<p align="center"><img src="docs/images/answer-prompts.png" alt="A permission request with Allow and Deny buttons, a question with three answers, a finished agent, and Claude and Codex usage bars" width="420"></p>

*Answer requests and questions in the panel. Below them is plan usage, which you can turn on.*

<img src="docs/images/agent-details.png" alt="One agent's plan, with two of five tasks done, and its latest steps" width="100%">

*An agent's plan and latest steps, with the panel made wider by dragging its left edge.*

<p align="center"><img src="docs/images/strip.png" alt="Five small characters in a narrow strip: two waiting for an answer, one finished and two working" width="420"></p>

*The panel shrinks to a strip. Each character's badge or movement shows what its agent is doing.*

<p align="center">
  <img src="docs/images/phone.png" alt="The agent list at phone size, with a permission request and a question" width="240">
  <img src="docs/images/phone-chat.png" alt="A finished agent's steps, last command and formatted summary at phone size" width="240">
</p>

*The same list and a chat at phone size. On a paired phone, the header also has a notification button.*

## How it works

A small background program, the **hub**, keeps track of every agent. The panel and the phone page are two screens that show what the hub knows. The hub keeps tracking when the panel is closed.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/architecture-dark.png">
  <img src="docs/images/architecture-light.png" alt="On your PC, Claude Code chats report to the hub through hooks, and the hub reads Codex's session files. The hub exchanges data with the desktop panel and starts its own chats through the Claude Agent SDK. A phone reaches the hub in four steps: Cloudflare Access login, Cloudflare Tunnel, then the phone door, which checks the login and pairing and lets through only allowed actions." width="100%">
</picture>

Claude Code reports events to the hub through [hooks](docs/HOOKS.md). The hub normally answers each one right away. It holds only a permission request or question that you can answer from the panel, and only for Claude Code in VS Code or the desktop app. This was tested with Claude Code as VS Code runs it. The VS Code prompt still appears at the same time, and the first answer wins. If the hub is stopped, a failed hook call took about 5 ms and did not block the agent. That was measured inside Claude Code 2.1.329 on one computer, for two failed calls ([how it was measured](docs/PROOF-TEST.md#3-cost-of-a-stopped-hub)).

### Security

Agents can run commands on your computer, so this project limits what can reach them:

- **The hub is local only.** It listens on `127.0.0.1` and uses a random secret token. Hooks and desktop screens must present it.
- **Phone access is off until you set it up.** Every request must use the right address, pass a verified Cloudflare login and come from an email address you listed. Reading or changing agent data also requires a paired phone.
- **Phones can do only a short list of things.** They can allow a supported request only when they show all of it, and never for certain sensitive targets. They can turn answering off, but not on.
- **Plan usage is off until you turn it on.** When it is on, the hub reads your Claude Code login token but never refreshes, logs or stores it, and sends it only to Anthropic's usage address ([details](#optional-settings)).
- **Your Claude Code settings are backed up before every change.** The hook installer changes only its own entries, refuses invalid JSON, and replaces the file in one step.
- **Messages cannot run code in the panel.** HTML is shown as text, and pictures in messages are never loaded. Only `http` and `https` links can be opened.

The full security model is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#security-model).

## Tech stack

| Part | Built with |
|---|---|
| Desktop app | Electron 45 |
| Panel and phone page | React 19, TypeScript 7, Vite 8 |
| Hub | Node.js, TypeScript |
| Chats started from Agent Widget | Claude Agent SDK |
| Phone access | Cloudflare Access and Tunnel, Web Push |
| Tests | Vitest 4 |

Built with AI-assisted development (Claude). Dusan made the product decisions and tested the app on his own computer and phone. Separate AI agents did the recorded code reviews. The [proof log](docs/PROOF-TEST.md) shows what was checked, and how.

## Getting started

You need:

- Windows 10 or 11 (built and tested on Windows 10)
- Node.js 22.12 or newer in version 22, or 24 and newer. It was developed with 23.8, where the app and tests also work, but `npm install` warns that Vitest does not officially support Node 23
- Git
- Claude Code or Codex, to track real agents (tested with the Claude Code extension for VS Code, from version 2.1.329)

Install and build it:

```powershell
git clone https://github.com/dusancv22/agent-widget.git
cd agent-widget
npm install
npm run build
```

Start the panel, then add five made-up agents to try it:

```powershell
npm run widget
npm run demo
```

Their open buttons lead nowhere, because they are not real chats. The demo also puts five small files in `%USERPROFILE%\.claude\projects\agent-widget-demo`. This command removes both the agents and the files:

```powershell
npm run demo -- clear
```

To track your own Claude Code chats, install the hooks:

```powershell
npm run hooks:install
```

This backs up `%USERPROFILE%\.claude\settings.json`, then adds eleven entries to it. To remove them, run `npm run hooks:uninstall`. Codex needs no hooks.

To close the panel, right-click its tray icon. From there you can keep tracking in the background or stop everything. For everyday use and troubleshooting, see [docs/USAGE.md](docs/USAGE.md). To connect a phone, see [docs/PHONE-SETUP.md](docs/PHONE-SETUP.md).

### Optional settings

Agent Widget has no configuration file and no `.env` file. Two environment variables change what it does:

- **`ANTHROPIC_API_KEY`: which account chats use.** Chats started from Agent Widget use this API key if it is set. Claude Code puts the key ahead of its own login, and API use on the key is billed to the key's Claude Console account. Anthropic asks tools built on the Agent SDK to sign in this way. If no key is set, these chats use the Claude Code login on your computer, the same one as your other Claude Code chats. Anthropic's [authentication rules](https://code.claude.com/docs/en/legal-and-compliance) say that third-party products should not offer Claude.ai login, so check that this use fits them.
- **`AGENT_WIDGET_PLAN_USAGE=1`: turns plan usage on.** For Claude, this reads the login token that Claude Code stores on your computer, and calls an unpublished Anthropic address every 3 minutes. Claude Code's own `/usage` uses the same address. This is unofficial and may stop working at any time. It may also not fit Anthropic's [authentication rules](https://code.claude.com/docs/en/legal-and-compliance), so read them before turning it on. If that address cannot be used, it uses the Claude app's own usage record, if it finds one. Codex numbers come from Codex's own session files.

The panel starts the hub, and the hub reads these variables when it starts. If Agent Widget is already running, right-click its tray icon and choose **Quit widget and stop tracking**. Then start it from PowerShell, in the project folder, with the variables you want:

```powershell
$env:ANTHROPIC_API_KEY = '<your API key>'
$env:AGENT_WIDGET_PLAN_USAGE = '1'
npm run widget
```

Agent Widget keeps them until it stops, and needs them again the next time it starts. If you set them as Windows user environment variables instead, every program you start can see them, including Claude Code itself in a terminal or VS Code. Claude Code's documentation says it asks once whether to use a key it finds, and if you agree, it uses the key instead of your login.

## Tests

```powershell
npm test
npm run typecheck
```

On 2 December 2026, `npm test` ran 349 tests in 18 files, and all passed. They cover agent status, the hook installer, the hub, permission requests and questions, phone access, notifications, plan usage, and how messages are shown. Apart from message formatting, the React components and the Electron window have no automated tests. They were checked with screenshots, real and simulated mouse input, and by hand.

## Project structure

```
src/hub/       Background program: tracking, HTTP server, phone access, chats it starts
src/desktop/   Electron window, tray icon and opening VS Code
src/ui/        React panel and phone page
src/shared/    Types and link checks used by both sides
tests/         Automated tests
scripts/       Start, demo, screenshot, icon and shortcut scripts, and live test scripts
assets/        App and tray icons
docs/          Guides, technical notes and pictures
```

More documentation: [architecture](docs/ARCHITECTURE.md), [hooks](docs/HOOKS.md), [design](docs/DESIGN.md), [test and review log](docs/PROOF-TEST.md), [where the idea came from](docs/REFERENCE.md).

## Status and roadmap

This is version 0.1.0. It runs from source, on Windows only.

**Confirmed in real use:** following Claude Code chats in VS Code, opening their tabs, answering requests and questions from the panel, and changing the panel's width. From an Android phone: pairing, starting a chat, allowing commands in that chat, and notifications.

**Built, but not yet confirmed in real use:** tracking Claude Code in the Claude desktop app and a terminal, and tracking Codex agents.

**Known limits:**

- After you allow a command in the chat itself, its row can still say "Needs your permission" until the command finishes.
- Plan approvals, and prompts in terminal sessions, must be answered in the chat.
- Near the edge between two screens with different display scaling, the panel may use the wrong scaling. This has not been tested.

**Planned:**

- Use the same project colours on the computer and phone.
- Check whether the hub can start before you sign in to Windows and, if so, add that.
- Continue a copy of an existing chat from Agent Widget.

## License

[MIT](LICENSE). Installed packages have their own licenses. The Claude Agent SDK is covered by [Anthropic's terms](https://www.anthropic.com/legal/commercial-terms).

Agent Widget is an independent project. It is not affiliated with or endorsed by Anthropic, OpenAI, Microsoft or Cloudflare.

---

Built by Dusan Cvetković. I build websites and small apps for businesses. [Find me on Upwork](https://www.upwork.com/freelancers/~0179899f9004c4dd00).
