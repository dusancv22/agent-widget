import { useEffect, useMemo, useRef } from 'react';
import type { AgentSession } from '../shared/types';
import { hash } from './format';

/**
 * How an agent's character looks.
 *
 * - **Colour is the project.** Every chat working in the same folder has the same colour,
 *   so chats that belong together are recognisable at a glance.
 * - **Shape is the chat.** Chats in the same project get different shapes where possible,
 *   and a shape is only repeated on screen once every shape is in use.
 *
 * New shapes go at the end, so the numbers of the existing ones keep their meaning.
 */
export const SHAPES = ['box', 'cylinder', 'cone', 'sphere', 'prism', 'pyramid', 'torus', 'capsule', 'dome', 'gem', 'wedge', 'frustum'] as const;
export type Shape = (typeof SHAPES)[number];

/**
 * Project colours. None of them is close to marigold, mint or the working blue, because
 * those three mean a status and must never be mistaken for a project.
 */
export const PROJECT_COLOURS = [
  '#FF8F7E', // coral
  '#C3A6FF', // lilac
  '#E9D8A6', // sand
  '#FF9EC7', // pink
  '#D5DEE8', // plaster
  '#8F9BFF', // periwinkle
  '#C99A6B', // clay
  '#B7C96A', // olive
] as const;

export interface Look {
  shape: Shape;
  colour: string;
}

const STORAGE_KEY = 'aw.projectColours';
/** The remembered project list is trimmed once it grows past this many entries. */
const MAX_REMEMBERED = 80;

/** Identifies a project: the folder the chat works in, whatever the capitalisation. */
export function projectKey(session: Pick<AgentSession, 'cwd' | 'project'>): string {
  return (session.cwd || session.project).replace(/[\\/]+$/, '').toLowerCase();
}

/**
 * Gives every project in `visibleKeys` a colour number, keeping the ones it already has.
 * A new project takes the colour that the fewest visible projects are using, so projects
 * on screen at the same time only share a colour when there are more projects than colours.
 * Pure: returns the same object when nothing had to be added.
 *
 * @param previous colour numbers assigned so far, by project key
 * @param visibleKeys projects currently on screen, in a stable order
 */
export function assignProjectColours(previous: Record<string, number>, visibleKeys: string[], paletteSize: number): Record<string, number> {
  let next = previous;
  for (const key of visibleKeys) {
    if (next[key] !== undefined) continue;
    const inUse = new Array<number>(paletteSize).fill(0);
    for (const other of visibleKeys) {
      const colour = next[other];
      if (colour !== undefined && colour < paletteSize) inUse[colour] = (inUse[colour] ?? 0) + 1;
    }
    let best = 0;
    for (let i = 1; i < paletteSize; i += 1) {
      if ((inUse[i] ?? 0) < (inUse[best] ?? 0)) best = i;
    }
    next = { ...next, [key]: best };
  }
  return next;
}

/**
 * Gives every chat a shape number, keeping the ones it already has. A new chat takes, in
 * this order of importance:
 * 1. a shape that no other chat of its project has, so a project's chats look different;
 * 2. of those, the shape the fewest chats on screen have, so shapes only repeat once all
 *    of them are in use;
 * 3. of those, the first one counting on from the shape derived from its id, so the
 *    choice varies from chat to chat instead of always filling the list from the start.
 * Chats that are gone are dropped from the result.
 *
 * @param chats chats currently on screen, in a stable order, with their project key
 */
export function assignShapes(previous: ReadonlyMap<string, number>, chats: Array<{ id: string; key: string }>, shapeCount: number): Map<string, number> {
  const next = new Map<string, number>();
  for (const chat of chats) {
    const kept = previous.get(chat.id);
    if (kept !== undefined) next.set(chat.id, kept);
  }
  for (const chat of chats) {
    if (next.has(chat.id)) continue;
    const inProject = new Array<number>(shapeCount).fill(0);
    const onScreen = new Array<number>(shapeCount).fill(0);
    for (const other of chats) {
      const shape = next.get(other.id);
      if (shape === undefined || shape >= shapeCount) continue;
      onScreen[shape] = (onScreen[shape] ?? 0) + 1;
      if (other.key === chat.key) inProject[shape] = (inProject[shape] ?? 0) + 1;
    }
    const preferred = hash(chat.id) % shapeCount;
    let best = preferred;
    for (let step = 1; step < shapeCount; step += 1) {
      const candidate = (preferred + step) % shapeCount;
      const projectUse = inProject[candidate] ?? 0;
      const bestProjectUse = inProject[best] ?? 0;
      if (projectUse < bestProjectUse || (projectUse === bestProjectUse && (onScreen[candidate] ?? 0) < (onScreen[best] ?? 0))) {
        best = candidate;
      }
    }
    next.set(chat.id, best);
  }
  return next;
}

/** Drops remembered projects that are not on screen once the list has grown too long. */
export function trimRemembered(colours: Record<string, number>, visibleKeys: string[], limit: number): Record<string, number> {
  if (Object.keys(colours).length <= limit) return colours;
  const visible = new Set(visibleKeys);
  return Object.fromEntries(Object.entries(colours).filter(([key]) => visible.has(key)));
}

function readRemembered(): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const entries = Object.entries(parsed as Record<string, unknown>).filter(
      (entry): entry is [string, number] => Number.isInteger(entry[1]) && (entry[1] as number) >= 0,
    );
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
}

/**
 * Works out how each agent's character looks, and remembers each project's colour in this
 * browser so it is the same tomorrow.
 *
 * @returns a function giving the look of a session
 */
export function useAppearance(sessions: AgentSession[]): (session: AgentSession) => Look {
  const colours = useRef<Record<string, number>>(readRemembered());
  const shapes = useRef<ReadonlyMap<string, number>>(new Map());

  // Assign in start order, so the result does not depend on how the list is sorted on screen.
  const ordered = [...sessions].sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
  const signature = ordered.map((s) => `${s.id}|${projectKey(s)}`).join('\n');

  const assigned = useMemo(() => {
    const chats = ordered.map((s) => ({ id: s.id, key: projectKey(s) }));
    const keys = [...new Set(chats.map((c) => c.key))];
    colours.current = trimRemembered(assignProjectColours(colours.current, keys, PROJECT_COLOURS.length), keys, MAX_REMEMBERED);
    shapes.current = assignShapes(shapes.current, chats, SHAPES.length);
    return { colours: colours.current, shapes: shapes.current };
    // `signature` changes exactly when the set of chats or their projects changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(assigned.colours));
    } catch {
      // Storage can be unavailable. Colours are then assigned afresh on the next start.
    }
  }, [assigned.colours]);

  return (session) => ({
    shape: SHAPES[assigned.shapes.get(session.id) ?? hash(session.id) % SHAPES.length] ?? 'box',
    colour: PROJECT_COLOURS[(assigned.colours[projectKey(session)] ?? 0) % PROJECT_COLOURS.length] ?? PROJECT_COLOURS[0],
  });
}
