import type { AgentSession, Provider, SessionStatus, Step } from '../shared/types';
import { taskProgress } from '../shared/types';
import { fileName } from './text';

/** How many steps a session keeps. Older ones are dropped. */
export const MAX_STEPS = 40;

/** Creates an empty session. Provider adapters fill it in as events arrive. */
export function newSession(id: string, provider: Provider, cwd: string, now: number): AgentSession {
  const project = cwd ? fileName(cwd) : 'Unknown project';
  return {
    id,
    provider,
    host: 'unknown',
    title: project,
    titleSource: 'folder',
    cwd,
    project,
    status: 'idle',
    activity: 'Ready',
    tasks: [],
    steps: [],
    subagents: 0,
    startedAt: now,
    updatedAt: now,
    statusSince: now,
    unread: false,
    dismissed: false,
  };
}

/** Sets the status and records when it changed. */
export function setStatus(session: AgentSession, status: SessionStatus, now: number): void {
  if (session.status !== status) {
    session.status = status;
    session.statusSince = now;
  }
}

/** Appends a step, or replaces the step with the same id, and trims the list. */
export function upsertStep(session: AgentSession, step: Step): void {
  const index = session.steps.findIndex((s) => s.id === step.id);
  if (index >= 0) session.steps[index] = step;
  else session.steps.push(step);
  if (session.steps.length > MAX_STEPS) session.steps.splice(0, session.steps.length - MAX_STEPS);
}

/** Marks every step that is still running as finished. Used when a turn ends. */
export function finishRunningSteps(session: AgentSession, now: number): void {
  for (const step of session.steps) {
    if (step.status === 'running') {
      step.status = 'done';
      step.endedAt = now;
    }
  }
}

/**
 * Works out the one-line "what is it doing" text from the session's state.
 * Order of preference while working: the task in progress, then the running step,
 * then a generic "Thinking…".
 */
export function deriveActivity(session: AgentSession): string {
  switch (session.status) {
    case 'ended':
      return 'Closed';
    case 'idle':
      return session.steps.length > 0 || session.lastMessage ? 'Finished, waiting for you' : 'Ready';
    default: {
      if (session.permission?.answeredWith === 'allow') return 'You allowed it. Continuing…';
      if (session.permission?.answeredWith === 'deny') return 'You denied it';
      if (session.question?.answered) return 'You answered. Continuing…';
      const { current } = taskProgress(session.tasks);
      if (current) return current.activeForm ?? current.subject;
      const running = [...session.steps].reverse().find((s) => s.status === 'running');
      return running ? running.label : 'Thinking…';
    }
  }
}
