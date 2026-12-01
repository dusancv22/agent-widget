import type { ReactElement } from 'react';
import { type AgentSession, type TaskItem, canInstruct, isYourTurn } from '../shared/types';
import { canOpen } from './bridge';
import { interruptChat, sendMessage } from './chat';
import { Composer } from './Composer';
import { MarkdownLine } from './Markdown';
import { Thread } from './Thread';
import { effortName, hostLabel, modelName, modelTooltip, whereLabel } from './format';
import { Icon, StepIcon, StepState } from './icons';
import type { Look } from './appearance';
import { AttentionBlock, ProjectSwatch, type PromptActions, StatusLine, TaskRuler, stateClasses } from './SessionRow';
import { Solid } from './Solid';

/** How many of the latest steps the detail view lists. */
const STEPS_SHOWN = 7;
/** Longest follow-up instruction to a chat run from here. The hub refuses longer ones. */
const MAX_MESSAGE_CHARS = 20_000;
/** Longest text put into a VS Code chat's message box. Must match MAX_PREFILL_CHARS in the shell. */
const MAX_PREFILL_CHARS = 1500;
/** Longest text once written into the link. Must match MAX_PREFILL_ENCODED in the shell. */
const MAX_PREFILL_ENCODED = 1900;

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

/**
 * Everything known about one agent: its plan, its latest steps, its last shell command, the
 * chat's latest messages, and a box to write to it where that is possible.
 */
export function SessionDetail({ session, look, prompt, now, onBack, onOpen, onDismiss }: SessionDetailProps): ReactElement {
  const steps = session.steps.slice(-STEPS_SHOWN);
  const { terminal } = session;
  const ours = canInstruct(session.host);
  const hasThread = session.provider === 'claude-code';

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

        {hasThread ? (
          <Thread session={session} primary={ours} />
        ) : (
          session.status === 'idle' &&
          session.lastMessage && (
            <section>
              <h3 className="detail__label">Last reply</h3>
              <p className="detail__reply">
                <MarkdownLine text={session.lastMessage} />
              </p>
            </section>
          )
        )}

        {!hasThread && session.tasks.length === 0 && steps.length === 0 && !terminal && !session.lastMessage && (
          <p className="detail__empty">Nothing recorded yet. Steps appear here as soon as this agent does something.</p>
        )}
      </div>

      <WriteToChat session={session} prompt={prompt} />

      <div className="detail__foot">
        {canOpen(session.host) ? (
          <button type="button" className="btn" onClick={onOpen}>
            Open in {hostLabel(session.host)}
          </button>
        ) : ours ? (
          <span className="detail__hint">Runs on your computer in {session.project}.</span>
        ) : window.agentWidget ? (
          // Only the desktop widget can open chats at all. In a phone's browser the note would only confuse.
          <span className="detail__hint">Opening a chat from here works for VS Code only, for now.</span>
        ) : (
          <span />
        )}
        <button type="button" className="btn btn--quiet" onClick={onDismiss} title={ours ? 'Stops this chat and removes it from the list' : undefined}>
          {ours ? 'Close chat' : 'Remove from the list'}
        </button>
      </div>
    </div>
  );
}

/**
 * Where the user can write to the agent from here:
 * - a chat Agent Widget runs: a box that sends straight to it, with pictures and a Stop button
 * - a VS Code chat, on the computer: a box that puts the text into the chat's message box in VS Code
 * - a VS Code chat on a phone, or a Claude app chat: how to continue it in the Claude app
 */
function WriteToChat({ session, prompt }: { session: AgentSession; prompt: PromptActions }): ReactElement | null {
  if (canInstruct(session.host)) {
    const blocked = prompt.onPhone && !prompt.enabled ? 'Answering from screens is off. Turn it on in the widget on your computer.' : undefined;
    const busy = session.status === 'working' || session.status === 'needs_permission' || session.status === 'asking';
    return (
      <div className="detail__compose">
        <Composer
          key={session.id}
          draftKey={session.id}
          placeholder={busy ? 'Add an instruction for when Claude is done' : 'Reply to Claude'}
          sendLabel="Send"
          allowImages
          maxChars={MAX_MESSAGE_CHARS}
          blockedBecause={blocked}
          note={busy ? 'Claude reads it after the current step.' : undefined}
          onSend={async (text, images) => {
            const result = await sendMessage(session.id, text, images);
            return result.ok ? null : result.error;
          }}
          onStop={busy && !blocked ? () => interruptChat(session.id) : undefined}
        />
      </div>
    );
  }
  if (session.provider !== 'claude-code') return null;
  if (session.host === 'vscode' && canOpen(session.host)) {
    return (
      <div className="detail__compose">
        <Composer
          key={session.id}
          draftKey={`vscode:${session.id}`}
          placeholder="Write to this chat in VS Code"
          sendLabel="Put in VS Code"
          allowImages={false}
          maxChars={MAX_PREFILL_CHARS}
          note="Opens the chat with this text in its message box. Send it there."
          onSend={async (text) => {
            // Letters outside plain English take up to six characters each in a link.
            if (encodeURIComponent(text).length > MAX_PREFILL_ENCODED) return 'Too long to hand to VS Code in one go. Shorten it, or copy it into the chat yourself.';
            window.agentWidget?.openSession({ provider: session.provider, host: session.host, id: session.id, cwd: session.cwd, prompt: text });
            return null;
          }}
        />
      </div>
    );
  }
  if (session.host === 'vscode' && prompt.onPhone) {
    return (
      <p className="detail__compose detail__compose--hint">
        To write to this chat from your phone, type <code>/remote-control</code> in it in VS Code, then continue it in the Claude app.
      </p>
    );
  }
  if (session.host === 'desktop') {
    return <p className="detail__compose detail__compose--hint">To write to this chat, continue it in the Claude app.</p>;
  }
  return null;
}
