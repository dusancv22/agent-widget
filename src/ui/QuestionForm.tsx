import { type ReactElement, useEffect, useRef, useState } from 'react';
import { giveKeyboardBack, keyboardBlur, lendKeyboard, useKeyboardRelease } from './keyboard';
import type { PendingQuestion, QuestionReply } from '../shared/types';
import type { AnswerResult } from './hub';
import { type DraftAnswer, emptyDraft, isComplete, sendsOnClick, setTyped, toReplies, toggleChoice } from './questions';

/** Longest typed answer. The hub refuses longer ones. */
const MAX_TYPED = 2000;

export interface QuestionFormProps {
  /** A question the hub is holding, so it can be answered here. */
  question: PendingQuestion;
  /** Name of the program that shows the question too, such as "VS Code". */
  host: string;
  /** Opens the chat itself, when the shell can. */
  onOpen?: () => void;
  /** Sends one reply per question. */
  send: (replies: QuestionReply[]) => Promise<AnswerResult>;
}

/**
 * Answers a held question from the widget: every question Claude asked, its options with
 * their explanations, and a typed answer as the alternative, the way the chat offers it.
 *
 * A single question with a single choice is sent with one click on an option. Otherwise the
 * user picks first and then sends. Typing borrows keyboard focus from the desktop shell for
 * as long as the text box is in use, because the widget window normally never takes focus.
 */
export function QuestionForm({ question, host, onOpen, send }: QuestionFormProps): ReactElement {
  const [draft, setDraft] = useState<DraftAnswer[]>(() => emptyDraft(question));
  const [typing, setTyping] = useState<number[]>([]);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const oneClick = sendsOnClick(question);
  const form = useRef<HTMLDivElement>(null);
  // The page has one keyboard loan, shared by every text box (src/ui/keyboard.ts).
  const lend = lendKeyboard;
  /** Gives the keyboard back if one of this form's boxes has it, so another box keeps its loan. */
  const giveBack = (): void => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.dataset.keyboard !== undefined && form.current && !form.current.contains(active)) return;
    giveKeyboardBack();
  };
  useKeyboardRelease();

  // A new question starts with a clean form, and a text box that goes away gives the keyboard back.
  useEffect(() => {
    setDraft(emptyDraft(question));
    setTyping([]);
    setSending(false);
    setProblem(null);
    giveBack();
    // Only a different held request counts as a new question.
  }, [question.requestId]);

  const submit = async (replies: QuestionReply[]): Promise<void> => {
    setSending(true);
    setProblem(null);
    const result = await send(replies);
    giveBack();
    if (result === 'ok') return;
    setSending(false);
    if (result === 'gone') setProblem(onOpen ? `Already answered in ${host}.` : 'Already answered.');
    else if (result === 'invalid') setProblem(`This answer could not be sent. Answer it in ${host}.`);
    else if (result === 'refused') setProblem('Answering from screens is off. Turn it on in the widget on your computer.');
    else setProblem('Could not reach the hub. Try again.');
  };

  const pick = (item: number, option: number, multiSelect: boolean): void => {
    if (oneClick) {
      setDraft(toggleChoice(draft, item, option, false));
      void submit([{ choices: [option] }]);
      return;
    }
    setDraft(toggleChoice(draft, item, option, multiSelect));
    // For a single choice, picking an option replaces a typed answer.
    if (!multiSelect) setTyping((open) => open.filter((i) => i !== item));
  };

  const openTyping = (item: number): void => {
    // Asked for here, during the click: a page in an unfocused window may not get the
    // focus event of its text box until the window itself has focus.
    lend();
    setTyping((open) => (open.includes(item) ? open : [...open, item]));
  };

  const complete = isComplete(draft);
  const anyTyped = draft.some((answer) => answer.text.trim() !== '');
  const showSend = !oneClick || anyTyped;

  return (
    <div className="quiz" ref={form}>
      {question.items.map((item, i) => {
        const answer = draft[i] ?? { choices: [], text: '' };
        return (
          <div className="quiz__item" key={i} role="group" aria-label={item.question}>
            <p className="ask__question">
              {item.header && <span className="ask__topic">{item.header}</span>}
              {item.question}
            </p>
            {item.multiSelect && <p className="ask__more">Choose any that apply.</p>}
            <div className="quiz__options">
              {item.options.map((option, o) => {
                const on = answer.choices.includes(o);
                return (
                  <button
                    type="button"
                    key={o}
                    className={`choice${on ? ' choice--on' : ''}${item.multiSelect ? ' choice--multi' : ''}`}
                    aria-pressed={on}
                    disabled={sending}
                    onClick={() => pick(i, o, item.multiSelect)}
                  >
                    <span className="choice__mark" aria-hidden="true" />
                    <span className="choice__text">
                      <span className="choice__label">{option.label}</span>
                      {option.description && <span className="choice__note">{option.description}</span>}
                    </span>
                  </button>
                );
              })}
            </div>
            {typing.includes(i) ? (
              <input
                className="typed"
                type="text"
                data-keyboard=""
                // Focus arrives once the shell has made the window focusable.
                autoFocus
                value={answer.text}
                maxLength={MAX_TYPED}
                placeholder={item.multiSelect ? 'Add your own answer' : 'Type your answer'}
                aria-label={`Your own answer to: ${item.question}`}
                disabled={sending}
                onPointerDown={lend}
                // Moving straight to another text box keeps the keyboard.
                onBlur={keyboardBlur}
                onChange={(event) => setDraft(setTyped(draft, i, event.target.value, item.multiSelect))}
                onKeyDown={(event) => {
                  // Enter that confirms a candidate while composing Chinese or Japanese is not a send.
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === 'Enter' && complete && !sending) void submit(toReplies(draft));
                  if (event.key === 'Escape') event.currentTarget.blur();
                }}
              />
            ) : (
              <button type="button" className="linkbtn quiz__type" disabled={sending} onClick={() => openTyping(i)}>
                Type your own answer
              </button>
            )}
          </div>
        );
      })}
      {(showSend || onOpen) && (
        <div className="ask__actions">
          {showSend && (
            <button type="button" className="btn btn--signal" disabled={!complete || sending} onClick={() => void submit(toReplies(draft))}>
              {sending ? 'Sending…' : question.items.length > 1 ? 'Send answers' : 'Send answer'}
            </button>
          )}
          {onOpen && (
            <button type="button" className="btn btn--quiet" onClick={onOpen}>
              Open in {host}
            </button>
          )}
        </div>
      )}
      {sending && !showSend && <p className="ask__more">Sending…</p>}
      {problem && (
        <p className="ask__problem" role="status">
          {problem}
        </p>
      )}
    </div>
  );
}
