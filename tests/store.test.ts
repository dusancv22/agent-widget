import { describe, expect, it } from 'vitest';
import { newSession, setStatus } from '../src/hub/session';
import { SessionStore } from '../src/hub/store';
import { taskProgress } from '../src/shared/types';

const HOUR = 60 * 60 * 1000;

function storeWith(status: 'working' | 'idle' | 'ended', updatedAt: number): SessionStore {
  const store = new SessionStore();
  store.mutate('a', () => {
    const session = newSession('a', 'claude-code', 'C:\\repo', updatedAt);
    setStatus(session, status, updatedAt);
    return session;
  });
  return store;
}

describe('SessionStore', () => {
  it('announces changes and removals', () => {
    const store = new SessionStore();
    const seen: string[] = [];
    store.on('session', (s) => seen.push(`session:${s.id}`));
    store.on('removed', (id) => seen.push(`removed:${id}`));

    store.mutate('a', () => newSession('a', 'codex', '', 1));
    expect(store.mutate('a', () => undefined)).toBeUndefined();
    store.dismiss('a');
    expect(seen).toEqual(['session:a', 'removed:a']);
    expect(store.visible()).toEqual([]);
    expect(store.get('a')?.dismissed).toBe(true);
    expect(store.dismiss('missing')).toBe(false);
  });

  it('deletes an ended session when it is dismissed', () => {
    const store = storeWith('ended', 1);
    store.dismiss('a');
    expect(store.get('a')).toBeUndefined();
  });

  it('removes closed sessions after two minutes and forgotten idle ones after twelve hours', () => {
    const ended = storeWith('ended', 0);
    ended.sweep(60 * 1000);
    expect(ended.get('a')).toBeDefined();
    ended.sweep(3 * 60 * 1000);
    expect(ended.get('a')).toBeUndefined();

    const idle = storeWith('idle', 0);
    idle.sweep(11 * HOUR);
    expect(idle.get('a')).toBeDefined();
    idle.sweep(13 * HOUR);
    expect(idle.get('a')).toBeUndefined();
  });

  it('stops showing a session as working after hours of silence', () => {
    const store = storeWith('working', 0);
    store.sweep(2 * HOUR);
    expect(store.get('a')?.status).toBe('working');
    store.sweep(4 * HOUR);
    expect(store.get('a')?.status).toBe('idle');
  });
});

describe('taskProgress', () => {
  it('counts finished tasks and finds the one in progress', () => {
    const tasks = [
      { id: '1', subject: 'A', status: 'completed' as const },
      { id: '2', subject: 'B', status: 'in_progress' as const },
      { id: '3', subject: 'C', status: 'pending' as const },
    ];
    expect(taskProgress(tasks)).toEqual({ done: 1, total: 3, current: tasks[1] });
    expect(taskProgress([])).toEqual({ done: 0, total: 0, current: undefined });
  });
});
