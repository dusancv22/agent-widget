import { type MouseEvent, type PointerEvent, type RefObject, useRef } from 'react';

/** Pointer travel, in pixels, before a press counts as a drag instead of a click. */
const DRAG_THRESHOLD = 4;
const MIN_PANEL_HEIGHT = 150;
/** Room kept free between a hand-sized panel and the edges of the screen. */
const SCREEN_MARGIN = 40;

export interface WindowDragHandlers {
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  onPointerMove: (event: PointerEvent<HTMLElement>) => void;
  onPointerUp: (event: PointerEvent<HTMLElement>) => void;
  onPointerCancel: (event: PointerEvent<HTMLElement>) => void;
  onClickCapture: (event: MouseEvent<HTMLElement>) => void;
}

/**
 * Lets the user move the widget by dragging the element these handlers are attached to.
 *
 * The usual way to make a frameless window draggable (a CSS drag region) does not work for
 * a window that never takes keyboard focus, so the movement is done by hand: the page
 * reports the drag and the desktop shell moves the window by following the real cursor.
 * A press that does not travel stays an ordinary click, so buttons inside still work.
 */
export function useWindowDrag(): WindowDragHandlers {
  const press = useRef<{ x: number; y: number; id: number; dragging: boolean } | null>(null);
  const swallowClick = useRef(false);

  const finish = (event: PointerEvent<HTMLElement>): void => {
    const current = press.current;
    if (!current || current.id !== event.pointerId) return;
    press.current = null;
    if (!current.dragging) return;
    swallowClick.current = true;
    // The click that follows a drag is cancelled. Clear the flag in case none comes.
    setTimeout(() => {
      swallowClick.current = false;
    }, 0);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    window.agentWidget?.dragEnd();
  };

  return {
    onPointerDown: (event) => {
      if (!window.agentWidget || event.button !== 0) return;
      press.current = { x: event.clientX, y: event.clientY, id: event.pointerId, dragging: false };
      // The shell notes where the cursor is now, at the press. Movement is measured from
      // here, so the widget does not trail the cursor by the distance of the click threshold.
      window.agentWidget.dragStart();
    },
    onPointerMove: (event) => {
      const current = press.current;
      if (!current || current.id !== event.pointerId) return;
      if (!current.dragging) {
        if (Math.abs(event.clientX - current.x) < DRAG_THRESHOLD && Math.abs(event.clientY - current.y) < DRAG_THRESHOLD) return;
        current.dragging = true;
        event.currentTarget.setPointerCapture(event.pointerId);
      }
      window.agentWidget?.dragMove();
    },
    onPointerUp: finish,
    onPointerCancel: finish,
    onClickCapture: (event) => {
      if (!swallowClick.current) return;
      swallowClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}

export interface PanelResizeHandlers {
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  onPointerMove: (event: PointerEvent<HTMLElement>) => void;
  onPointerUp: (event: PointerEvent<HTMLElement>) => void;
  onPointerCancel: (event: PointerEvent<HTMLElement>) => void;
  onDoubleClick: () => void;
}

/** Keeps a hand-set panel height between a usable minimum and what fits on the screen. */
export function clampPanelHeight(height: number, screenHeight: number): number {
  return Math.round(Math.max(MIN_PANEL_HEIGHT, Math.min(height, screenHeight - SCREEN_MARGIN)));
}

/**
 * Lets the user set the panel's height by dragging a grip at its bottom edge.
 * Double-clicking the grip returns to automatic height.
 *
 * @param panel the element whose height is being set
 * @param onHeight receives the new height, or null for automatic. `done` is true when the
 *   drag has ended and the value should be remembered.
 */
export function usePanelResize(panel: RefObject<HTMLElement | null>, onHeight: (height: number | null, done: boolean) => void): PanelResizeHandlers {
  const start = useRef<{ y: number; height: number; id: number } | null>(null);

  const heightAt = (event: PointerEvent<HTMLElement>, from: { y: number; height: number }): number =>
    clampPanelHeight(from.height + event.screenY - from.y, window.screen.availHeight);

  const finish = (event: PointerEvent<HTMLElement>): void => {
    const current = start.current;
    if (!current || current.id !== event.pointerId) return;
    start.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    onHeight(heightAt(event, current), true);
  };

  return {
    onPointerDown: (event) => {
      if (event.button !== 0 || !panel.current) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      start.current = { y: event.screenY, height: panel.current.getBoundingClientRect().height, id: event.pointerId };
    },
    onPointerMove: (event) => {
      const current = start.current;
      if (current && current.id === event.pointerId) onHeight(heightAt(event, current), false);
    },
    onPointerUp: finish,
    onPointerCancel: finish,
    onDoubleClick: () => onHeight(null, true),
  };
}
