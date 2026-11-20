# Reference: the video that inspired the project

The project started from a 39-second TikTok by Alex (alextsoi_ai) showing a tool he built with Claude Code, called "Agent Huddle". The video file is kept out of the repository because it is someone else's content. These notes record what it shows, so the feature list has a source.

Agent Widget is a separate implementation. It does not reuse the original's name, characters, colours or code, none of which were available beyond what the video shows.

## What the video says

In short: when VS Code is minimised, there is no way to tell what the agents are doing. The tool sits in the top-right corner of the screen and gives every agent its own "little buddy". Clicking one shows what it is doing step by step. If an agent needs permission, it can be allowed right there, and a question can be answered without opening VS Code. An arrow jumps back to the chat's tab, and a finished session can be crossed off.

The demo is a motion-graphics mock-up of a Mac desktop, not a screen recording, so details may be stylised.

## What the frames show

| Element | In the video |
|---|---|
| Panel | Small dark panel, top-right corner, with a header showing the agent count, a sound toggle, collapse and close |
| Row | A coloured pixel character, the session title, the current activity, a progress label such as "5/7" with a bar, a jump arrow and a cross |
| Detail view | A checklist of steps (done, in progress, pending) with an icon per step type, and a "Terminal" box with the last command and its latest output |
| Needs permission | The row is outlined, shows the command, and has Allow, Deny and "In VS Code" buttons |
| Asks a question | The question with radio options and Send and "Type in VS Code" buttons |
| After allowing | The row reads "Allowed" with a tick |

## How each feature maps to this project

| Feature in the video | Here | Status |
|---|---|---|
| A row per agent with title, activity and progress | Hook events and the transcript title | Done |
| Step-by-step detail view with terminal output | `steps`, `tasks` and `terminal` on the session | Done |
| Jump to the tab | VS Code link, after bringing the right window forward | Done for VS Code |
| Cross off a session | Dismiss | Done |
| Sound toggle, collapse | Header buttons | Done |
| Allow and Deny in the widget | `PermissionRequest` hook decision | Proven possible, planned |
| Answer a question in the widget | Hook decision with the chosen answers | Planned |

## What this project adds beyond the video

- The widget is always visible, not only when VS Code is minimised.
- It tracks every Claude Code host on the machine (VS Code, the Claude desktop app, the terminal) and Codex.
- State lives in a separate hub, so a phone web app can be added as a second screen.
