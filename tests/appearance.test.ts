import { describe, expect, it } from 'vitest';
import { PROJECT_COLOURS, SHAPES, assignProjectColours, assignShapes, projectKey, trimRemembered } from '../src/ui/appearance';

describe('projectKey', () => {
  it('treats the same folder as the same project, whatever the case or trailing slash', () => {
    expect(projectKey({ cwd: 'C:\\Repos\\Rhino Frame', project: 'Rhino Frame' })).toBe(projectKey({ cwd: 'c:\\repos\\rhino frame\\', project: 'x' }));
  });

  it('falls back to the project name when the folder is unknown', () => {
    expect(projectKey({ cwd: '', project: 'Demo' })).toBe('demo');
  });
});

describe('assignProjectColours', () => {
  it('gives each project on screen its own colour while there are enough colours', () => {
    const keys = ['a', 'b', 'c', 'd'];
    const colours = assignProjectColours({}, keys, PROJECT_COLOURS.length);
    expect(new Set(keys.map((k) => colours[k])).size).toBe(4);
  });

  it('keeps colours that were already given, and returns the same object when nothing is new', () => {
    const first = assignProjectColours({}, ['a', 'b'], 8);
    const second = assignProjectColours(first, ['b', 'a'], 8);
    expect(second).toBe(first);
    const third = assignProjectColours(first, ['a', 'b', 'c'], 8);
    expect(third.a).toBe(first.a);
    expect(third.b).toBe(first.b);
    expect([first.a, first.b]).not.toContain(third.c);
  });

  it('lets a returning project keep its colour even if it was off screen', () => {
    const remembered = { old: 5 };
    expect(assignProjectColours(remembered, ['old', 'new'], 8)).toMatchObject({ old: 5 });
  });

  it('shares colours as evenly as possible when there are more projects than colours', () => {
    const keys = ['p1', 'p2', 'p3', 'p4', 'p5'];
    const colours = assignProjectColours({}, keys, 3);
    const counts = [0, 0, 0];
    for (const key of keys) counts[colours[key] as number] += 1;
    expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
  });
});

describe('assignShapes', () => {
  it('gives chats in the same project different shapes', () => {
    const chats = ['1', '2', '3', '4', '5'].map((id) => ({ id: `chat-${id}`, key: 'same' }));
    const shapes = assignShapes(new Map(), chats, SHAPES.length);
    expect(new Set(chats.map((c) => shapes.get(c.id))).size).toBe(5);
  });

  it('keeps a chat on its shape when others come and go', () => {
    const first = assignShapes(new Map(), [{ id: 'x', key: 'p' }, { id: 'y', key: 'p' }], 5);
    const second = assignShapes(first, [{ id: 'z', key: 'p' }, { id: 'y', key: 'p' }], 5);
    expect(second.get('y')).toBe(first.get('y'));
    expect(second.has('x')).toBe(false);
    expect(second.get('z')).not.toBe(second.get('y'));
  });

  it('does not repeat a shape on screen while some shape is still unused, across projects too', () => {
    const chats = Array.from({ length: SHAPES.length }, (_, i) => ({ id: `chat-${i}`, key: `project-${i % 3}` }));
    const shapes = assignShapes(new Map(), chats, SHAPES.length);
    expect(new Set(chats.map((c) => shapes.get(c.id))).size).toBe(SHAPES.length);
  });

  it('shares shapes evenly once there are more chats than shapes', () => {
    const chats = Array.from({ length: 2 * SHAPES.length + 3 }, (_, i) => ({ id: `chat-${i}`, key: `project-${i}` }));
    const shapes = assignShapes(new Map(), chats, SHAPES.length);
    const counts = new Array<number>(SHAPES.length).fill(0);
    for (const chat of chats) counts[shapes.get(chat.id) as number] += 1;
    expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
  });

  it('keeps the chats of one project apart before evening out the screen', () => {
    // Two shapes. "a" (project p1) and "b" (project p2) take one each. "c" is in p2, so it
    // must take a's shape rather than b's, although both are used once on screen.
    const shapes = assignShapes(new Map(), [{ id: 'a', key: 'p1' }, { id: 'b', key: 'p2' }, { id: 'c', key: 'p2' }], 2);
    expect(shapes.get('a')).not.toBe(shapes.get('b'));
    expect(shapes.get('c')).not.toBe(shapes.get('b'));
  });

  it('starts from the shape derived from the id, so a lone chat always gets the same one', () => {
    const shapes = assignShapes(new Map(), [{ id: 'same-id-a', key: 'p1' }], SHAPES.length);
    const other = assignShapes(new Map(), [{ id: 'same-id-a', key: 'p2' }], SHAPES.length);
    expect(shapes.get('same-id-a')).toBe(other.get('same-id-a'));
  });

  it('ignores a kept shape number that no longer exists when counting', () => {
    const shapes = assignShapes(new Map([['old', 99]]), [{ id: 'old', key: 'p' }, { id: 'new', key: 'p' }], 3);
    expect(shapes.get('old')).toBe(99);
    expect(shapes.get('new')).toBeLessThan(3);
  });
});

describe('trimRemembered', () => {
  it('only trims once the list is too long, and then keeps the projects on screen', () => {
    const colours = { a: 1, b: 2, c: 3 };
    expect(trimRemembered(colours, ['a'], 5)).toBe(colours);
    expect(trimRemembered(colours, ['a'], 2)).toEqual({ a: 1 });
  });
});

describe('project colours', () => {
  it('never reuse the three status colours', () => {
    for (const status of ['#FFB627', '#86E3B5', '#7CC4FF']) expect(PROJECT_COLOURS).not.toContain(status);
  });
});
