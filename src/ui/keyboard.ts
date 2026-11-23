import { type FocusEvent, useEffect } from 'react';

/**
 * Borrowing the keyboard for a text box in the desktop widget.
 *
 * The widget window never takes focus by itself, so typing would go to the program below it.
 * A text box asks the shell for focus when it is pressed (during the click itself, because an
 * unfocused page may not get the box's focus event) and gives it back when it loses focus, on
 * Escape, after sending, or when it goes away. In a browser (the phone) all of this does nothing.
 *
 * There is one loan for the whole page. Text boxes marked with `data-keyboard` share it:
 * moving from one to another keeps it.
 */
let lent = false;

/** Asks the shell for the keyboard. Call on pointer-down in a text box. */
export function lendKeyboard(): void {
  lent = true;
  window.agentWidget?.keyboard(true);
}

/** Gives the keyboard back, if it was lent. Safe to call any number of times. */
export function giveKeyboardBack(): void {
  if (!lent) return;
  lent = false;
  window.agentWidget?.keyboard(false);
}

/** For a text box's blur: gives the keyboard back unless focus moves to another text box that shares it. */
export function keyboardBlur(event: FocusEvent<HTMLElement>): void {
  const next = event.relatedTarget;
  if (next instanceof HTMLElement && next.dataset.keyboard !== undefined) return;
  giveKeyboardBack();
}

/**
 * Gives the keyboard back when the component goes away, unless another text box that shares
 * the loan has focus by then.
 */
export function useKeyboardRelease(): void {
  useEffect(
    () => () => {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.isConnected && active.dataset.keyboard !== undefined) return;
      giveKeyboardBack();
    },
    [],
  );
}

/** True on a phone or tablet, where Enter in a text box makes a new line and a button sends. */
export function isTouchScreen(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
}
