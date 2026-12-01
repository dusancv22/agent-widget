import { describe, expect, it } from 'vitest';
import { newSession, setStatus } from '../src/hub/session';
import type { AgentSession, SessionStatus } from '../src/shared/types';
import { clampPanelHeight, clampPanelWidth } from '../src/ui/drag';
import { attentionLabel, effortName, hash, hostLabel, modelLabel, modelName, modelTooltip, since, whereLabel } from '../src/ui/format';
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

  it('names models the way people say them', () => {
    expect(modelName('claude-opus-5-5')).toBe('Opus 5.5');
    expect(modelName('claude-fable-5-2')).toBe('Fable 5.2');
    expect(modelName('claude-sonnet-4-5-20250929')).toBe('Sonnet 4.5');
    expect(modelName('claude-3-5-sonnet-20241022')).toBe('Sonnet 3.5');
    expect(modelName('claude-opus-4-1-20250805')).toBe('Opus 4.1');
    expect(modelName('claude-sonnet-4')).toBe('Sonnet 4');
    expect(modelName('us.anthropic.claude-opus-4-1-20250805-v1:0')).toBe('Opus 4.1');
    expect(modelName('claude-opus-4-1@20250805')).toBe('Opus 4.1');
    expect(modelName('claude-opus-4-6[1m]')).toBe('Opus 4.6');
    expect(modelName('gpt-6-astra')).toBe('GPT-6 Astra');
    expect(modelName('gpt-5.1-codex-max')).toBe('GPT-5.1 Codex Max');
    expect(modelName('gpt-4o')).toBe('GPT-4o');
    // Anything else is shown exactly as the provider wrote it.
    expect(modelName('codex-auto-review')).toBe('codex-auto-review');
    expect(modelName('o3')).toBe('o3');
    expect(modelName('claude-v2.1')).toBe('claude-v2.1');
  });

  it('names effort levels and puts the label together', () => {
    expect(effortName('xhigh')).toBe('Extra high');
    expect(effortName('medium')).toBe('Medium');
    expect(effortName('turbo')).toBe('Turbo');
    const base = newSession('m', 'claude-code', 'C:\\repos\\Demo', 1);
    expect(modelLabel(base)).toBeUndefined();
    expect(modelTooltip(base)).toBeUndefined();
    expect(modelLabel({ model: 'claude-opus-5-5', effort: 'xhigh' })).toBe('Opus 5.5 · Extra high');
    expect(modelLabel({ model: 'claude-haiku-5-5' })).toBe('Haiku 5.5');
    expect(modelTooltip({ model: 'claude-opus-5-5', effort: 'xhigh' })).toBe('claude-opus-5-5, effort xhigh');
  });

  it('gives the same number for the same id, so a character never changes', () => {
    expect(hash('3ea709dc')).toBe(hash('3ea709dc'));
    expect(hash('3ea709dc')).not.toBe(hash('3ea709dd'));
    expect(Number.isInteger(hash(''))).toBe(true);
  });
});

describe('panel size set by hand', () => {
  it('keeps the width between the normal width, the widest allowed and the screen', () => {
    expect(clampPanelWidth(600)).toBe(600);
    expect(clampPanelWidth(600.4)).toBe(600);
    expect(clampPanelWidth(100)).toBe(344);
    expect(clampPanelWidth(5000)).toBe(960);
    expect(clampPanelWidth(900, 700)).toBe(700);
    // A screen narrower than the panel does not make it narrower than it can be drawn.
    expect(clampPanelWidth(900, 200)).toBe(344);
  });

  it('keeps the height usable and on the screen', () => {
    expect(clampPanelHeight(20, 1000)).toBe(150);
    expect(clampPanelHeight(5000, 1000)).toBe(960);
  });
});
