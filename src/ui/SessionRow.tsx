import { type ReactElement, useEffect, useState } from 'react';
import { type AgentSession, type PromptDecision, type QuestionReply, type TaskItem, canAnswerFromScreen, canInstruct, isYourTurn, needsAttention, taskProgress } from '../shared/types';
import type { Look } from './appearance';
import { canOpen } from './bridge';
import type { AnswerResult } from './hub';
import { attentionLabel, hostLabel, modelLabel, modelTooltip, since, whereLabel, yourTurnLabel } from './format';
import { Icon, StepState } from './icons';
import { QuestionForm } from './QuestionForm';
import { isAnswerable } from './questions';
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

/** What a row needs to answer a permission prompt or a question from the widget. */
export interface PromptActions {
  /** Whether answering prompts from screens is turned on. */
  enabled: boolean;
  /** This page is a phone through the phone door: it cannot turn answering on, and may not allow every prompt. */
  onPhone: boolean;
  /** Turns it on, for the prompts that come next. */
  enable: () => void;
  /** Sends Allow or Deny for the prompt the hub is holding. */
  answer: (decision: PromptDecision) => Promise<AnswerResult>;
  /** Sends the answers to the question the hub is holding, one per question. */
  answerQuestion: (replies: QuestionReply[]) => Promise<AnswerResult>;
}

/**
 * What the agent is waiting for, with the way to answer it. Shared by the row and the
 * detail view. When the hub is holding the prompt, it can be answered right here.
 */
export function AttentionBlock({ session, onOpen, prompt }: { session: AgentSession; onOpen: () => void; prompt: PromptActions }): ReactElement | null {
  const [sending, setSending] = useState<PromptDecision | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const requestId = session.permission?.requestId;
  // A new prompt starts with clean buttons.
  useEffect(() => {
    setSending(null);
    setProblem(null);
  }, [requestId]);

  if (!needsAttention(session)) return null;
  const { permission, question } = session;
  const canJump = canOpen(session.host);
  const host = hostLabel(session.host);
  const heldHere = session.status === 'needs_permission' && Boolean(requestId);
  const heldQuestion = session.status === 'asking' && question?.requestId ? question : undefined;
  const couldBeHeld =
    canAnswerFromScreen(session.host) && (session.status === 'needs_permission' || (session.status === 'asking' && question !== undefined && isAnswerable(question)));
  const what = session.status === 'asking' ? 'questions' : 'prompts';
  // A phone may only allow what it can see in full (the hub decides, see phoneMayAllow).
  const phoneMayNotAllow = prompt.onPhone && permission?.phoneMayAllow === false;
  // While answering is off, a phone answers nothing (the hub refuses it too).
  const ourChat = canInstruct(session.host);
  const phoneLocked = prompt.onPhone && !prompt.enabled;

  const send = async (decision: PromptDecision): Promise<void> => {
    setSending(decision);
    setProblem(null);
    const result = await prompt.answer(decision);
    if (result === 'ok') return;
    setSending(null);
    if (result === 'gone') setProblem(ourChat ? 'Already answered.' : `Already answered in ${host}.`);
    else if (result === 'refused') setProblem(phoneLocked ? 'Answering from screens is off. Turn it on in the widget on your computer.' : 'Decide this one at the computer.');
    else setProblem('Could not reach the hub. Try again.');
  };

  if (heldQuestion && !phoneLocked) {
    return (
      <div className="ask">
        <QuestionForm question={heldQuestion} host={host} onOpen={canJump ? onOpen : undefined} send={prompt.answerQuestion} />
      </div>
    );
  }

  return (
    <div className="ask">
      {session.status === 'needs_permission' && permission && <code className="ask__command">{permission.summary}</code>}
      {session.status === 'needs_permission' && permission?.detail && <pre className="ask__detail">{permission.detail}</pre>}
      {session.status === 'asking' &&
        question?.items.map((item, i) => (
          <div className="ask__item" key={i}>
            <p className="ask__question">
              {item.header && <span className="ask__topic">{item.header}</span>}
              {item.question}
            </p>
            {item.options.length > 0 && (
              <ul className="ask__options">
                {item.options.map((option, index) => (
                  <li key={`${index}:${option.label}`}>{option.label}</li>
                ))}
              </ul>
            )}
          </div>
        ))}
      {heldHere ? (
        <div className="ask__actions">
          <button type="button" className="btn btn--signal" disabled={sending !== null || phoneMayNotAllow || phoneLocked} onClick={() => void send('allow')}>
            {sending === 'allow' ? 'Allowing…' : 'Allow'}
          </button>
          <button type="button" className="btn" disabled={sending !== null || phoneLocked} onClick={() => void send('deny')}>
            {sending === 'deny' ? 'Denying…' : 'Deny'}
          </button>
          {canJump && (
            <button type="button" className="btn btn--quiet" onClick={onOpen}>
              Open in {host}
            </button>
          )}
        </div>
      ) : canJump ? (
        <button type="button" className="btn btn--signal" onClick={onOpen}>
          Answer in {host}
        </button>
      ) : (
        <p className="ask__more">Answer it in the {host}.</p>
      )}
      {(heldHere || heldQuestion) && phoneLocked && !problem && <p className="ask__hint">Answering from screens is off. Turn it on in the widget on your computer.</p>}
      {heldHere && phoneMayNotAllow && !phoneLocked && !problem && (
        <p className="ask__hint">This one can only be allowed at the computer: the phone cannot show all of it, or it changes Claude Code's own settings. You can deny it here.</p>
      )}
      {problem && (
        <p className="ask__problem" role="status">
          {problem}
        </p>
      )}
      {couldBeHeld && !heldHere && !prompt.enabled && prompt.onPhone && (
        <p className="ask__hint">Answering from screens is off. Turn it on in the widget on your computer.</p>
      )}
      {couldBeHeld && !heldHere && !prompt.enabled && !prompt.onPhone && (
        <p className="ask__hint">
          To answer {what} here,{' '}
          <button type="button" className="linkbtn" onClick={prompt.enable}>
            turn on answering from the widget
          </button>
          .
        </p>
      )}
      {couldBeHeld && !heldHere && prompt.enabled && !problem && (
        <p className="ask__hint">This one can only be answered in {host}. The next ones can be answered here.</p>
      )}
    </div>
  );
}

export interface SessionRowProps {
  session: AgentSession;
  /** Shape and colour of the character. The colour stands for the project. */
  look: Look;
  /** Answering a held permission prompt. */
  prompt: PromptActions;
  now: number;
  onSelect: () => void;
  onOpen: () => void;
  onDismiss: () => void;
}

/** One agent in the list. */
export function SessionRow({ session, look, prompt, now, onSelect, onOpen, onDismiss }: SessionRowProps): ReactElement {
  const model = modelLabel(session);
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
            {model && (
              <span className="row__model" title={modelTooltip(session)}>
                {model}
              </span>
            )}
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
      <AttentionBlock session={session} onOpen={onOpen} prompt={prompt} />
    </li>
  );
}
