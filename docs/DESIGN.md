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

Character bodies use six other colours (coral, sky, lilac, pink, sand and plaster grey).

## Type

The typeface is **Bahnschrift**, the DIN-style face used on technical drawings and signage. It ships with Windows 10 and 11, so no font file is bundled. It is slightly condensed for titles, which fits long chat names into a narrow panel.

Fallbacks for other systems: DIN Alternate, Roboto Condensed, Segoe UI, then the system font. Shell commands and their output use a monospaced face, because they are real terminal text.

| Role | Size | Weight |
|---|---|---|
| Detail title | 15 px | 600 |
| Row title, header | 13.5 px | 600 |
| Body, activity line | 12.5 px | 400 |
| Project line, labels | 11.5 px | 400 |

Text is written in sentence case. There are no all-caps labels.

## The characters

Each agent is one of five solids: box, cylinder, cone, sphere or prism, in one of six colours. Shape and colour are picked from the session id, so an agent looks the same for as long as its chat exists and across restarts of the widget.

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

- The panel is 344 px wide.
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

## Things to keep in mind when changing the UI

- Do not give marigold, mint or blue a second meaning.
- Only rows that need the user may change position. Working and seen agents stay where they are.
- Keep the row to three lines. Extra information belongs in the detail view.
- The widget window never takes keyboard focus. That is why moving and resizing are done by hand in `src/ui/drag.ts`: the usual CSS drag region does nothing in such a window.
- The same UI will run in a phone browser. Anything that only works in the desktop shell must go through `window.agentWidget` (see `src/ui/bridge.ts`) and be hidden when it is absent.
