import type { ReactElement } from 'react';
import { type AgentSession, type TaskItem, isYourTurn, needsAttention, taskProgress } from '../shared/types';
import type { Look } from './appearance';
import { canOpen } from './bridge';
import { attentionLabel, hostLabel, since, whereLabel, yourTurnLabel } from './format';
import { Icon, StepState } from './icons';
import { Solid } from './Solid';

/**
 * Progress drawn like the scale bar of a drawing: one segment per task in the agent's
 * plan. Finished tasks are filled, the current one is highlighted, the rest are outlines.
 */
export function TaskRuler({ tasks }: { tasks: TaskItem[] }): ReactElement | null {
  const { done, total } = taskProgress(tasks);
  if (total === 0) return null;
  return (
    <span className="ruler" role="img" aria-label={`${done} of ${total} tasks done`}>
      <span className="ruler__bar">
        {tasks.map((task) => (
          <span key={task.id} className={`ruler__seg ruler__seg--${task.status}`} />
        ))}
      </span>
      <span className="ruler__count">
        {done} of {total}
      </span>
    </span>
  );
}

/**
 * The one-line status under a title. It leads with what the user most needs to know:
 * blocked, finished and waiting, or (with a spinner) what the agent is doing right now.
 */
export function StatusLine({ session, now, className }: { session: AgentSession; now: number; className: string }): ReactElement {
  const blocked = attentionLabel(session);
  if (blocked) {
    return (
      <span className={`${className} status status--blocked`}>
        {blocked}, waiting {since(session.statusSince, now)}
      </span>
    );
  }
  if (isYourTurn(session)) {
    return <span className={`${className} status status--yourturn`}>{yourTurnLabel(session, now)}</span>;
  }
  if (session.status === 'working') {
    return (
      <span className={`${className} status status--working`}>
        <StepState status="running" />
        <span className="status__text">{session.activity}</span>
      </span>
    );
  }
  return <span className={`${className} status`}>{session.activity}</span>;
}

/** A small square in the project's colour, shown before the project name. */
export function ProjectSwatch({ colour }: { colour: string }): ReactElement {
  return <span className="swatch" style={{ background: colour }} aria-hidden="true" />;
}

/** CSS classes describing a session's state, shared by the row and the detail view. */
export function stateClasses(base: string, session: AgentSession): string {
  return `${base} ${base}--${session.status}${isYourTurn(session) ? ` ${base}--yourturn` : ''}`;
}

/** What the agent is waiting for, with the way to answer it. Shared by the row and the detail view. */
export function AttentionBlock({ session, onOpen }: { session: AgentSession; onOpen: () => void }): ReactElement | null {
  if (!needsAttention(session)) return null;
  const { permission, question } = session;
  const answerable = canOpen(session.host);

  return (
    <div className="ask">
      {session.status === 'needs_permission' && permission && <code className="ask__command">{permission.summary}</code>}
      {session.status === 'asking' && question && (
        <>
          <p className="ask__question">
            {question.header && <span className="ask__topic">{question.header}</span>}
            {question.question}
          </p>
          {question.options.length > 0 && (
            <ul className="ask__options">
              {question.options.map((option, index) => (
                <li key={`${index}:${option}`}>{option}</li>
              ))}
            </ul>
          )}
          {question.total > 1 && <p className="ask__more">and {question.total - 1} more question{question.total > 2 ? 's' : ''}</p>}
        </>
      )}
      {answerable ? (
        <button type="button" className="btn btn--signal" onClick={onOpen}>
          Answer in {hostLabel(session.host)}
        </button>
      ) : (
        <p className="ask__more">Answer it in the {hostLabel(session.host)}.</p>
      )}
    </div>
  );
}

export interface SessionRowProps {
  session: AgentSession;
  /** Shape and colour of the character. The colour stands for the project. */
  look: Look;
  now: number;
  onSelect: () => void;
  onOpen: () => void;
  onDismiss: () => void;
}

/** One agent in the list. */
export function SessionRow({ session, look, now, onSelect, onOpen, onDismiss }: SessionRowProps): ReactElement {
  return (
    <li className={stateClasses('row', session)}>
      <div className="row__line">
        <button type="button" className="row__main" onClick={onSelect} title="Show what this agent is doing">
          <Solid look={look} status={session.status} yourTurn={isYourTurn(session)} size={36} />
          <span className="row__text">
            <span className="row__title">{session.title}</span>
            <StatusLine session={session} now={now} className="row__activity" />
            <span className="row__meta">
              <TaskRuler tasks={session.tasks} />
              <span className="row__where">
                <ProjectSwatch colour={look.colour} />
                {whereLabel(session)}
              </span>
            </span>
          </span>
        </button>
        <span className="row__actions">
          {canOpen(session.host) && (
            <button type="button" className="tool" onClick={onOpen} title="Open this chat" aria-label={`Open ${session.title}`}>
              <Icon name="open" />
            </button>
          )}
          <button type="button" className="tool" onClick={onDismiss} title="Remove from the list" aria-label={`Remove ${session.title} from the list`}>
            <Icon name="close" />
          </button>
        </span>
      </div>
      <AttentionBlock session={session} onOpen={onOpen} />
    </li>
  );
}
