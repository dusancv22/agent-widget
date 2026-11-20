# Claude Code hooks

Agent Widget learns what Claude Code is doing through hooks: Claude Code calls a URL on this computer whenever something happens in a session. This document describes exactly what is installed and what each event is used for.

## What is installed

`npm run hooks:install` adds one entry for each of eleven events to the user-level settings file, `%USERPROFILE%\.claude\settings.json`. Every entry looks like this:

```json
{
  "hooks": [
    {
      "type": "http",
      "url": "http://127.0.0.1:47615/hooks/claude",
      "timeout": 5,
      "headers": { "x-agent-widget-token": "<secret token>" }
    }
  ]
}
```

Because this is the user-level file, the hooks apply to every Claude Code session on the machine, whatever starts it: the VS Code extension, the Claude desktop app's Code tab, the terminal, or a script.

### What the installer guarantees

- It copies the current file to `settings.json.agent-widget-backup-<time>` before changing it, and keeps the three most recent of those copies.
- It only adds its own entries. Other settings and other tools' hooks are left exactly as they were. Existing hooks stay first in their lists.
- It refuses to touch a file that is not valid JSON, or whose `hooks` section has a shape it does not understand.
- It writes the new file under a temporary name and then renames it, so the file is never half-written. If the rename fails, the temporary file is removed.
- If the settings file changes between being read and being written (Claude Code and other tools write it too), nothing is written and the command says so.
- If the settings file is a link, the file it points to is updated and the link stays.
- Running it twice changes nothing the second time.
- `npm run hooks:uninstall` removes exactly the entries it added. On a file that was otherwise unchanged, the result is identical to the original.

The installer recognises its own entries by three things together: their type (`http`), their URL (`http://127.0.0.1:<port>/hooks/claude`) and the presence of the `x-agent-widget-token` header. An HTTP hook from another tool that happens to use the same address is left alone.

Claude Code watches its settings files, so open chats start sending events without a restart. This was confirmed on 2026-11-20 with the VS Code extension at version 2.1.329.

## Events and what they mean

| Event | When Claude Code sends it | What the widget does |
|---|---|---|
| `SessionStart` | A session starts, resumes, is cleared or is compacted | Creates the row. After `/clear` it resets the plan and steps. |
| `UserPromptSubmit` | The user sends a message | Status becomes working. The first line of the message is the title until Claude Code writes one. |
| `PreToolUse` | Before every tool call | Adds a running step. For a shell command it fills the "last command" box. For `AskUserQuestion` the status becomes asking. |
| `PermissionRequest` | Claude Code is about to ask for permission | Status becomes needs permission, with the command or file shown. |
| `PostToolUse` | A tool call succeeded | Marks the step done, stores the end of a command's output, updates the plan from task-list tools. Clears a permission prompt if it belonged to this call. |
| `PostToolUseFailure` | A tool call failed | Marks the step failed. |
| `Notification` | Various notices | `permission_prompt` sets needs permission, input requests set asking. `idle_prompt` ends a turn that had no `Stop`, such as an interrupted one. |
| `Stop` | The agent finished its turn | Status becomes idle and the session is flagged as "finished, your turn". Keeps a short excerpt of the last reply. |
| `SubagentStart`, `SubagentStop` | A subagent starts or finishes | Counts running subagents. |
| `SessionEnd` | The session is closed | Status becomes ended. The row disappears after two minutes. |

Only long-established event names are installed. Newer names are left out on purpose, because an older Claude Code build could reject a settings file containing an event it does not know.

Two things hooks do not carry are read from the session's transcript file instead: the chat title Claude Code generates (the `ai-title` line) and which host runs the session (the `entrypoint` field).

### The plan and its progress

The "3 of 5" ruler comes from the agent's own task list. Both generations of Claude Code's task tools are understood:

- `TodoWrite` replaces the whole list
- `TaskCreate` adds one task, and `TaskUpdate` changes or deletes one

An agent that does not keep a task list has no ruler. Its row shows the current step instead.

## The hooks never slow an agent down

- The hub answers every hook call with an empty `200` in a few milliseconds. An empty answer means "no opinion", so Claude Code carries on exactly as it would without the hook.
- If the hub is not running, the call fails immediately, and a failed HTTP hook never blocks the action. Inside Claude Code the failure was recorded 4 to 5 ms after the tool was requested (read from the timestamps of five real failed calls in a transcript). This is a property of Claude Code's own network code: a bare connection attempt from .NET to the same closed port took 2 seconds on this machine, so the figure must be measured again if Claude Code changes how it makes these calls.
- If the hub hangs, Claude Code gives up after the 5-second timeout and carries on.

One side effect to know about: while the hub is stopped and the hooks are installed, Claude Code records a small non-blocking hook error (`connect ECONNREFUSED 127.0.0.1:47615`) in the session transcript for each event. It was not checked whether the VS Code chat shows these to the user. The widget restarts a stopped hub within about 15 seconds, so this only matters if tracking is turned off for a long time. In that case, uninstall the hooks.

## The token

The token in the `headers` field stops other programs and web pages from posting fake events. It is a random 48-character value created the first time the hub runs and stored in `%USERPROFILE%\.agent-widget\config.json`.

It is written in plain text in `settings.json`. Treat that file, and its backups, as private. To replace the token: delete `config.json`, start the hub and run `npm run hooks:install`, which rewrites the entries with the new value.

## Answering permission prompts (planned)

The `PermissionRequest` hook can also answer a prompt. If the response body contains a decision, Claude Code applies it:

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PermissionRequest",
    "decision": { "behavior": "allow" }
  }
}
```

This is how the widget's future Allow and Deny buttons will work: the hub will keep the hook call open until the user clicks. It was proven to work on this machine (see [PROOF-TEST.md](PROOF-TEST.md)). It is not enabled in this version. The hub always answers with an empty body.

Answering a question works the same way: an `allow` decision for the `AskUserQuestion` tool that carries the chosen answers in `updatedInput`.

## Commands

| Command | What it does |
|---|---|
| `npm run hooks:install` | Adds or refreshes the hooks |
| `npm run hooks:uninstall` | Removes them |
| `npm run hooks:status` | Lists which events are installed, and whether any point at an old port or token |

Set `AGENT_WIDGET_CLAUDE_SETTINGS` to another path to run these against a copy of the settings file, for example to preview the change.
