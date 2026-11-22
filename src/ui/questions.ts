import type { PendingQuestion, QuestionReply } from '../shared/types';

/** What the user has picked or typed so far, one entry per question. */
export interface DraftAnswer {
  /** Positions of the chosen options. */
  choices: number[];
  /** Text the user typed instead of, or for a multi-choice question as well as, an option. */
  text: string;
}

/** An empty draft for a question: nothing chosen, nothing typed. */
export function emptyDraft(question: PendingQuestion): DraftAnswer[] {
  return question.items.map(() => ({ choices: [], text: '' }));
}

/**
 * Picks or unpicks one option. A single-choice question keeps only the latest pick and drops
 * any typed text, because only one answer can be sent for it.
 */
export function toggleChoice(draft: DraftAnswer[], item: number, option: number, multiSelect: boolean): DraftAnswer[] {
  return draft.map((answer, index) => {
    if (index !== item) return answer;
    if (!multiSelect) return { choices: [option], text: '' };
    const choices = answer.choices.includes(option) ? answer.choices.filter((c) => c !== option) : [...answer.choices, option].sort((a, b) => a - b);
    return { ...answer, choices };
  });
}

/** Sets the typed text. For a single-choice question, typing replaces the picked option. */
export function setTyped(draft: DraftAnswer[], item: number, text: string, multiSelect: boolean): DraftAnswer[] {
  return draft.map((answer, index) => {
    if (index !== item) return answer;
    return multiSelect || text.trim() === '' ? { ...answer, text } : { choices: [], text };
  });
}

/** True when every question has an answer. */
export function isComplete(draft: DraftAnswer[]): boolean {
  return draft.length > 0 && draft.every((answer) => answer.choices.length > 0 || answer.text.trim() !== '');
}

/** The replies the hub expects, one per question, with typed text trimmed and left out when empty. */
export function toReplies(draft: DraftAnswer[]): QuestionReply[] {
  return draft.map((answer) => {
    const text = answer.text.trim();
    return text ? { choices: answer.choices, text } : { choices: answer.choices };
  });
}

/**
 * True when one click on an option is a whole answer: a single question that takes a single
 * choice. Anything else is picked first and then sent with a button.
 */
export function sendsOnClick(question: PendingQuestion): boolean {
  return question.items.length === 1 && !question.items[0]!.multiSelect;
}

/** True when the question can be answered from a screen at all: it came with real questions. */
export function isAnswerable(question: PendingQuestion): boolean {
  return Boolean(question.key) && question.items.length > 0;
}
