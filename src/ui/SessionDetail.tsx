import type { ReactElement } from 'react';
import { type AgentSession, type TaskItem, isYourTurn } from '../shared/types';
import { canOpen } from './bridge';
import { effortName, hostLabel, modelName, modelTooltip, whereLabel } from './format';
import { Icon, StepIcon, StepState } from './icons';
import type { Look } from './appearance';
import { AttentionBlock, ProjectSwatch, type PromptActions, StatusLine, TaskRuler, stateClasses } from './SessionRow';
import { Solid } from './Solid';

/** How many of the latest steps the detail view lists. */
const STEPS_SHOWN = 7;

function taskState(status: TaskItem['status']): 'running' | 'done' | undefined {
  if (status === 'completed') return 'done';
  if (status === 'in_progress') return 'running';
  return undefined;
}

export interface SessionDetailProps {
  session: AgentSession;
  /** Shape and colour of the character. The colour stands for the project. */
  look: Look;
  /** Answering a held permission prompt. */
  prompt: PromptActions;
  now: number;
  onBack: () => void;
  onOpen: () => void;
  onDismiss: () => void;
}

/** Everything known about one agent: its plan, its latest steps and its last shell command. */
export function SessionDetail({ session, look, prompt, now, onBack, onOpen, onDismiss }: SessionDetailProps): ReactElement {
  const steps = session.steps.slice(-STEPS_SHOWN);
  const { terminal } = session;

  return (
    <div className={stateClasses('detail', session)}>
      <div className="detail__head">
        <button type="button" className="tool" onClick={onBack} title="Back to all agents" aria-label="Back to all agents">
          <Icon name="back" />
        </button>
        <Solid look={look} status={session.status} yourTurn={isYourTurn(session)} size={40} />
        <div className="detail__titles">
          <h2 className="detail__title">{session.title}</h2>
          <p className="detail__where">
            <ProjectSwatch colour={look.colour} />
            {whereLabel(session)}
          </p>
          {session.model && (
            <p className="detail__model" title={modelTooltip(session)}>
              {modelName(session.model)}
              {session.effort && `, ${effortName(session.effort).toLowerCase()} effort`}
            </p>
          )}
        </div>
      </div>

      <p className="detail__status">
        <StatusLine session={session} now={now} className="detail__state" />
        {session.subagents > 0 && (
          <span className="detail__sub">
            {' '}
            with {session.subagents} subagent{session.subagents > 1 ? 's' : ''}
          </span>
        )}
      </p>

      <AttentionBlock session={session} onOpen={onOpen} prompt={prompt} />

      <div className="detail__body">
        {session.tasks.length > 0 && (
          <section>
            <h3 className="detail__label">
              Plan <TaskRuler tasks={session.tasks} />
            </h3>
            <ul className="list">
              {session.tasks.map((task) => {
                const state = taskState(task.status);
                return (
                  <li key={task.id} className={`list__item list__item--${task.status}`}>
                    {state ? <StepState status={state} /> : <span className="state state--pending" />}
                    <span className="list__text">{task.status === 'in_progress' ? (task.activeForm ?? task.subject) : task.subject}</span>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {steps.length > 0 && (
          <section>
            <h3 className="detail__label">Latest steps</h3>
            <ul className="list">
              {steps.map((step) => (
                <li key={step.id} className={`list__item list__item--${step.status}`}>
                  <StepState status={step.status} />
                  <StepIcon kind={step.kind} />
                  <span className="list__text">{step.label}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {terminal && terminal.command && (
          <section>
            <h3 className="detail__label">Last command{terminal.failed ? ', failed' : terminal.running ? ', running' : ''}</h3>
            <div className={`term${terminal.failed ? ' term--failed' : ''}`}>
              <div className="term__command">{terminal.command}</div>
              {terminal.output && <div className="term__output">{terminal.output}</div>}
            </div>
          </section>
        )}

        {session.status === 'idle' && session.lastMessage && (
          <section>
            <h3 className="detail__label">Last reply</h3>
            <p className="detail__reply">{session.lastMessage}</p>
          </section>
        )}

        {session.tasks.length === 0 && steps.length === 0 && !terminal && !session.lastMessage && (
          <p className="detail__empty">Nothing recorded yet. Steps appear here as soon as this agent does something.</p>
        )}
      </div>

      <div className="detail__foot">
        {canOpen(session.host) ? (
          <button type="button" className="btn" onClick={onOpen}>
            Open in {hostLabel(session.host)}
          </button>
        ) : window.agentWidget ? (
          // Only the desktop widget can open chats at all. In a phone's browser the note would only confuse.
          <span className="detail__hint">Opening a chat from here works for VS Code only, for now.</span>
        ) : (
          <span />
        )}
        <button type="button" className="btn btn--quiet" onClick={onDismiss}>
          Remove from the list
        </button>
      </div>
    </div>
  );
}
