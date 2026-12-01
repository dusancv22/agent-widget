import { type MouseEvent, type PointerEvent, type RefObject, useRef } from 'react';

/** Room around the panel for its shadow, in pixels. Must match `.stage` padding in the CSS. */
export const STAGE_PADDING = 12;

/** Pointer travel, in pixels, before a press counts as a drag instead of a click. */
const DRAG_THRESHOLD = 4;
const MIN_PANEL_HEIGHT = 150;
/** The panel's width until the user changes it, which is also its smallest. Must match `.panel` in the CSS. */
const DEFAULT_PANEL_WIDTH = 344;
/** The widest panel. WINDOW_WIDTH in src/desktop/main.ts must be this plus STAGE_PADDING on both sides. */
const MAX_PANEL_WIDTH = 960;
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
    if (!current.dragging) {
      // The shell was told about the press, so it must hear that it is over. Until it does, it
      // thinks a drag is going on and does not bring the widget back to the top.
      window.agentWidget?.dragEnd();
      return;
    }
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

export interface PanelWidthHandlers extends PanelResizeHandlers {
  onLostPointerCapture: (event: PointerEvent<HTMLElement>) => void;
}

/**
 * Keeps a hand-set panel width between its normal width and the widest allowed.
 * @param room the most that fits on the screen, when known
 */
export function clampPanelWidth(width: number, room = Infinity): number {
  return Math.round(Math.max(DEFAULT_PANEL_WIDTH, Math.min(width, MAX_PANEL_WIDTH, room)));
}

/**
 * Lets the user set the panel's width by dragging the handle on its left edge. The right edge
 * stays where it is. Double-clicking the handle returns to the normal width.
 *
 * The window itself stays still: it is always as wide as the widest panel, and the shell only
 * changes which part of it counts (`shapeWindow` in src/desktop/main.ts). That is why the page's
 * own coordinates are reliable here, which they are not while the window moves.
 *
 * @param panel the element whose width is being set
 * @param onWidth receives the new width, or null for the normal one. `done` is true when the
 *   drag has ended and the value should be remembered.
 */
export function usePanelWidth(panel: RefObject<HTMLElement | null>, onWidth: (width: number | null, done: boolean) => void): PanelWidthHandlers {
  /** `room`: the widest panel that fits. `last`: the width shown last, undefined until the pointer moved. */
  const start = useRef<{ id: number; x: number; width: number; room: number; last: number | undefined } | null>(null);

  const finish = (event: PointerEvent<HTMLElement>): void => {
    const current = start.current;
    if (!current || current.id !== event.pointerId) return;
    start.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    // A cancelled pointer has no useful position, so the width shown last counts. A click or a
    // double-click has not moved and changes nothing.
    if (current.last !== undefined) onWidth(current.last, true);
  };

  const follow = (event: PointerEvent<HTMLElement>): void => {
    const current = start.current;
    if (!current || current.id !== event.pointerId) return;
    if (current.last === undefined) {
      if (Math.abs(event.screenX - current.x) < DRAG_THRESHOLD) return;
      // Only the shell knows where the widget is on its screen. Its answer comes long before
      // the pointer can get there.
      void window.agentWidget?.widthStart().then(
        (room) => {
          if (typeof room === 'number') current.room = room - STAGE_PADDING * 2;
        },
        () => undefined,
      );
    }
    current.last = clampPanelWidth(current.width + current.x - event.screenX, current.room);
    onWidth(current.last, false);
  };

  return {
    onPointerDown: (event) => {
      if (!window.agentWidget || event.button !== 0 || !panel.current) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      start.current = { id: event.pointerId, x: event.screenX, width: panel.current.getBoundingClientRect().width, room: Infinity, last: undefined };
    },
    onPointerMove: (event) => {
      // No button pressed: the release never arrived.
      if (event.buttons === 0) finish(event);
      else follow(event);
    },
    onPointerUp: (event) => {
      follow(event);
      finish(event);
    },
    onPointerCancel: finish,
    onLostPointerCapture: finish,
    onDoubleClick: () => onWidth(null, true),
  };
}
