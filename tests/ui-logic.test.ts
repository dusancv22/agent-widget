import { describe, expect, it } from 'vitest';
import { newSession, setStatus } from '../src/hub/session';
import type { AgentSession, SessionStatus } from '../src/shared/types';
import { attentionLabel, hash, hostLabel, since, whereLabel } from '../src/ui/format';
import { orderSessions } from '../src/ui/hub';

function session(id: string, status: SessionStatus, startedAt: number, statusSince = startedAt): AgentSession {
  const s = newSession(id, 'claude-code', 'C:\\repos\\Demo', startedAt);
  setStatus(s, status, statusSince);
  s.statusSince = statusSince;
  return s;
}

describe('orderSessions', () => {
  it('puts blocked agents first, longest wait at the top, and keeps the rest in start order', () => {
    const list = [
      session('working-late', 'working', 30),
      session('asking-recent', 'asking', 10, 500),
      session('idle-early', 'idle', 5),
      session('permission-old', 'needs_permission', 20, 100),
    ];
    expect(orderSessions(list).map((s) => s.id)).toEqual(['permission-old', 'asking-recent', 'idle-early', 'working-late']);
  });

  it('does not change the list it is given', () => {
    const list = [session('b', 'idle', 2), session('a', 'idle', 1)];
    orderSessions(list);
    expect(list.map((s) => s.id)).toEqual(['b', 'a']);
  });
});

describe('format helpers', () => {
  it('names hosts the way the user knows them', () => {
    expect(hostLabel('vscode')).toBe('VS Code');
    expect(hostLabel('desktop')).toBe('Claude app');
    expect(hostLabel('codex-desktop')).toBe('Codex app');
    expect(whereLabel({ ...session('a', 'idle', 1), host: 'vscode' })).toBe('Demo in VS Code');
  });

  it('describes waiting time roughly', () => {
    expect(since(0, 10_000)).toBe('just now');
    expect(since(0, 4 * 60_000)).toBe('4 min');
    expect(since(0, 3 * 3_600_000)).toBe('3 h');
    expect(since(5_000, 0)).toBe('just now');
  });

  it('labels only blocked sessions', () => {
    expect(attentionLabel(session('a', 'needs_permission', 1))).toBe('Needs your permission');
    expect(attentionLabel(session('a', 'asking', 1))).toBe('Has a question for you');
    expect(attentionLabel(session('a', 'working', 1))).toBeUndefined();
  });

  it('gives the same number for the same id, so a character never changes', () => {
    expect(hash('3ea709dc')).toBe(hash('3ea709dc'));
    expect(hash('3ea709dc')).not.toBe(hash('3ea709dd'));
    expect(Number.isInteger(hash(''))).toBe(true);
  });
});
