# Design

The look of Agent Widget and the rules that keep it consistent. The implementation is in `src/ui/styles.css` and `src/ui/Solid.tsx`.

## Who it is for and what it must do

The widget sits on top of a code editor all day. It has to answer two questions at a glance:

1. **Does any agent need me?**
2. **Are the others still working?**

Everything else is secondary and available one click deeper. That leads to three constraints:

- **Three states that cannot be confused.** Working, blocked on you, and finished each have their own colour, their own mark on the character and their own kind of movement.
- **Position is a signal.** An agent that needs you moves to the top of the list. Nothing else moves.
- **Small.** It covers part of the editor, so every row has to earn its height.

## Theme: a drafting table

The project comes from an architecture and 3D-modelling background, so the widget borrows from technical drawings instead of the usual dark-with-neon developer look.

- A **blueprint-blue** panel with chalk-white linework.
- Rows are separated by fine rules, like a drawing's schedule table. They are not separate cards.
- Progress is drawn as a **scale bar**: one segment per task in the agent's plan.
- The characters are the **basic solids** of a modelling program, and a working one sits on a **turntable**.

## The three states

| | Working | Blocked on you | Finished, your turn |
|---|---|---|---|
| Colour | Blue `#7CC4FF` | Marigold `#FFB627` | Mint `#86E3B5` |
| Left edge of the row | Dashes flowing downwards | Solid | Solid |
| Character | A dot circles its base | "!" badge, hops every few seconds | Tick badge, eyes open |
| Status line | Spinner and the current step | "Needs your permission, waiting 2 min" | "Finished 3 min ago, your turn" |
| Position | Where it was started | Top of the list, longest wait first | Under the blocked ones, latest first |
| Movement | Continuous and calm | Short and repeated | One pop when it finishes, then still |

An agent that finished and that you have already looked at has no edge, no badge and closed eyes. Looking at it means clicking its row or opening its chat from the widget. Until then it stays marked, because it is still waiting for you.

**Each colour has one meaning.** Marigold is only ever "blocked on you". Mint is only ever "finished, your turn" (and the small done ticks in the detail view). Blue is only ever "in progress". None of the three is used for decoration or for a character's body.

## Colour

| Name | Value | Use |
|---|---|---|
| Panel | `#132640` | Background of the widget |
| Panel raised | `#1A3251` | Hover, and the row of a blocked agent |
| Panel sunk | `#0D1C31` | Command and terminal boxes |
| Chalk | `#E9EFF6` | Main text |
| Chalk soft | `#A9BCD0` | Secondary text |
| Chalk faint | `#8198B2` | Labels and the project line |
| Marigold | `#FFB627` | Blocked on you |
| Mint | `#86E3B5` | Finished, your turn. Done ticks. The connection dot. |
| Blue | `#7CC4FF` | Working. The task in progress. |
| Coral | `#FF8F7E` | Failed steps |

### Project colours

Character bodies are coloured by **project**: every chat working in the same folder has the same colour. The same colour is repeated in a small square before the project name, in the row and in the detail view.

| Colour | Value |
|---|---|
| Coral | `#FF8F7E` |
| Lilac | `#C3A6FF` |
| Sand | `#E9D8A6` |
| Pink | `#FF9EC7` |
| Plaster | `#D5DEE8` |
| Periwinkle | `#8F9BFF` |
| Clay | `#C99A6B` |
| Olive | `#B7C96A` |

None of them is close to marigold, mint or the working blue, so a project can never be mistaken for a status. A new project gets the colour that the fewest projects on screen are using, so projects shown at the same time only share a colour when there are more than eight of them. Each project's colour is remembered, so it stays the same from day to day.

## Type

The typeface is **Bahnschrift**, the DIN-style face used on technical drawings and signage. It ships with Windows 10 and 11, so no font file is bundled. It is slightly condensed for titles, which fits long chat names into a narrow panel.

Fallbacks for other systems: DIN Alternate, Roboto Condensed, Segoe UI, then the system font. One character is the exception: at small sizes Bahnschrift draws the section sign (§) almost like a dollar sign, so that sign alone comes from Cambria, slightly enlarged (Georgia if Cambria is missing). Shell commands and their output use a monospaced face, because they are real terminal text.

| Role | Size | Weight |
|---|---|---|
| Detail title | 15 px | 600 |
| Row title, header | 13.5 px | 600 |
| Body, activity line | 12.5 px | 400 |
| Project line, labels | 11.5 px | 400 |

Text is written in sentence case. There are no all-caps labels.

## The characters

Each agent is one of twelve solids: box, cylinder, cone, sphere, prism, pyramid, torus, capsule, dome, gem, wedge or frustum.

- **The colour says which project** the chat belongs to (see above).
- **The shape tells the chats apart.** Two chats in the same project always get different solids (while the project has no more than twelve chats on screen). Beyond that, a new chat takes the solid that the fewest chats on screen have, so a solid only appears twice once all twelve are in use.
- Every solid must read at 24 px, the size in the collapsed strip. Its eyes sit on the plain body colour: no edge of the lighter face may run through them.

A chat keeps its shape and colour for as long as it is listed.

The character carries the status by itself, which matters in the collapsed strip where there is no text:

| Status | Eyes | Mark | Movement |
|---|---|---|---|
| Working | Open, blinking now and then | A blue dot circling the base | The dot orbits, the body bobs slightly |
| Blocked on you | Wide open | Marigold "!" badge | A short hop every few seconds |
| Finished, your turn | Open | Mint tick badge | The badge pops once |
| Finished, seen | Closed | None | None |
| Ended | Closed, colour drained | None | None |

All animation stops when the system asks for reduced motion. The orbiting dot is then drawn still, in front of the character.

## Layout

```
┌──────────────────────────────────────────┐
│ ● 5 agents [1 needs you] [1 finished] ♪⌃✕│  header, drag to move
├──────────────────────────────────────────┤
│▌[solid!] Chat title                   ↗  │  blocked: marigold edge
│▌        Needs your permission, 2 min  ✕  │
│▌        ┌ Bash: npm publish ───────────┐ │
│▌        [Answer in VS Code]              │
├──────────────────────────────────────────┤
│▌[solid✓] Chat title                   ↗  │  finished: mint edge
│▌        Finished 3 min ago, your turn ✕  │
├──────────────────────────────────────────┤
│┊[solid◦] Chat title                   ↗  │  working: flowing blue dashes
│┊        ◌ Running the tests           ✕  │
│┊        ▮▮▮▯▯ 3 of 5  project in VS Code │
├──────────────────────────────────────────┤
│                  ═══                     │  grip, drag to change the height
└──────────────────────────────────────────┘
```

- The panel is 344 px wide until its left edge is dragged, up to 960 px. The handle is a small tab beside the panel, in the panel's own colour with a chalk line. It sits outside, so it takes no room from the content and never covers the status edges of the rows. Double-clicking it returns to 344 px, which is also the smallest width. Only the desktop widget has it.
- The collapsed strip keeps its own width.
- By default its height follows its content, up to a limit, after which the list scrolls.
- Dragging the grip at the bottom gives it a fixed height. Double-clicking the grip returns to automatic.
- Clicking a row replaces the list with that agent's details: plan, latest steps, last command, last reply.
- The collapsed strip shows only the characters and wraps onto more lines when there are many. Its border turns marigold or mint when an agent in it needs you.

## Wording

Labels say what things are in the user's words: "Needs your permission", "Has a question for you", "Finished 3 min ago, your turn", "Remove from the list", "Open in VS Code". Buttons name the action they perform. Empty and error states say what to do next.

## Sounds

Two short synthesised sounds, both optional (the speaker button in the header):

- two rising notes when an agent becomes blocked
- one low note when an agent finishes its turn

## App icon

The desktop shortcut and the tray use the box character standing on a blueprint tile with a faint grid. A flat orbit circles its base, like the working dot in the widget. A marigold dot with a short trail and a smaller mint dot travel on it. The figure itself is working blue, so the icon shows all three status colours without giving them a new meaning.

- `assets/icon.svg` is the full artwork, used from 40 px up.
- `assets/icon-small.svg` is used for 16 to 32 px, which covers the tray and small Explorer views. It drops the grid, the orbit and the glow, draws the figure larger with heavier lines, and sets the eyes wider so they stay two dots at 16 px.
- `npm run icons` renders both into `assets/icon.ico` (10 sizes), `assets/icon.png` and the tray images at 100, 150 and 200 % scaling. Edit the SVGs, never the rendered files.
- It also renders the phone app's icons into `src/ui/public/icons`: 192 and 512 px, a maskable 512 px version (launchers cut icons to a circle or squircle, so the tile is drawn smaller on a full-bleed copy of its own gradient), and `badge-96.png` from `assets/badge.svg`, the box character in white that Android shows in the status bar. A badge is drawn in one colour, so its faces are told apart by opacity and its eyes are cut out.

## On a phone

The same page runs in a phone's browser (Phase 4). Below 600 px wide, and only outside the desktop widget, the panel becomes the whole screen: the header on top, the list or one agent's details filling the rest and scrolling, plan usage at the bottom. The rest of the design is unchanged.

- Buttons are at least 40 px, and options in a question are tall rows.
- Text is 14 px, and the answer box is 16 px, because phone browsers zoom in on smaller text boxes when they are tapped.
- The header and the usage strip keep clear of the notch and the home bar (`env(safe-area-inset-*)`).
- Things only the desktop can do are not shown: the strip view, opening a chat, and notes about opening chats.
- The message box is 16 px for the same reason, Enter makes a new line (a phone keyboard has no Shift+Enter habit), and the attach button offers the camera.
- The header has a bell, on the phone only, for the notification settings. Turning them on is a chalk-white button like Send; the options are tall check boxes with a chalk tick. None of it uses marigold, mint or working blue: those stay with the agents. When notifications stopped reaching the phone, a coral notice at the top of the page says so, like "Lost contact with the hub", with "Turn them on again" as a link in the same colour; the settings then show when they stopped, **Turn on notifications** and **Leave them off**.
- A notification reads like the widget: "Agent-widget needs you" with "Fix the login bug: wants to use Bash" under it, "… has a question", or "… finished" with "…: your turn". It never shows a command.

## Writing to agents

The New chat view and the message box under a chat's details use the panel's own vocabulary: the sunken background for text boxes, chalk lines, the drafting typeface. Sending is a neutral act, so **Send** and **Start chat** are chalk white on the panel, and the chosen model is drawn the same way. None of them use marigold, mint or working blue. In the thread, the user's messages carry a chalk rule on their left and stay exactly as typed. Claude's start with a small neutral dot, as in Claude Code, so several in a row stay apart, and a name is shown only when the speaker changes. The whole text of an edit waiting for permission is shown in a scrollable monospace box under its one-line summary.

## What agents write

Claude's messages are formatted the way Claude Code's panel in VS Code does it, in the widget's own look:

- **Text** is chalk, slightly softened, so headings and bold in full chalk stand out. In the desktop window it uses weight 350 instead of 400, because text in a see-through window is drawn heavier and bold was hard to see. A phone keeps 400.
- **Line breaks** inside a paragraph are kept.
- **Code** inside text has a light tint. Code blocks sit on the sunken background, and long lines scroll sideways so the code keeps its shape.
- **Tables** have chalk lines and a raised header row. They are as wide as they need to be, and scroll sideways when that is more than the panel.
- **Links** are underlined chalk, never blue, because blue means "working". A file or another address that cannot be opened from here has a dotted underline, with its path in the tooltip.
- **Where a link leads** is shown after it in faint chalk when its label does not say so: another site than the label names, or the path of a file.
- **Numbered lists** use numbers at every level and keep the ones the agent wrote, because "use option 2" must mean the same as in the chat. A file name on a code block's first line is shown above the code.
- **Finished tasks** in a list have a chalk tick. Mint ticks belong to the agents' own steps.
- Sizes are in `em`, so they grow with the phone's larger text.

A permission prompt is never formatted. What is allowed must be readable exactly as it is, and formatting can hide things, such as where a link goes.

## Plan usage

Shown only when the user turned plan usage on, and hidden when they untick "Show plan usage" in the tray menu. A quiet strip at the bottom of the panel, on the sunken background, so it never competes with the agents. One line per limit: name, a thin bar, the share used in tabular figures, and when it starts over. Bars are neutral (`--ink-soft`). They turn coral (`--fail`) from 80%, or when the service calls it a warning, and at 100% the figure turns coral too. They never use marigold, mint or working blue. Old numbers get a short note on the provider's line instead of a different colour.

## Things to keep in mind when changing the UI

- Do not give marigold, mint or blue a second meaning. Project colours must stay clearly different from all three.
- Colour is the project, shape is the chat. Do not pick colours per chat again.
- Only rows that need the user may change position. Working and seen agents stay where they are.
- Keep the row to three lines. Extra information belongs in the detail view.
- The widget window never takes keyboard focus, except while the user types (an answer, a project search, a message). Text boxes borrow it through `src/ui/keyboard.ts`. That is why moving and resizing are done by hand in `src/ui/drag.ts`: the usual CSS drag region does nothing in such a window.
- In a question, a chosen option is drawn in marigold. That is not a second meaning: the whole question sits in the "blocked on you" state.
- The same UI will run in a phone browser. Anything that only works in the desktop shell must go through `window.agentWidget` (see `src/ui/bridge.ts`) and be hidden when it is absent.
