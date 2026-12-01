import type { Host, Provider } from '../shared/types';

/** What the desktop shell needs to bring a session's own window or tab to the front. */
export interface OpenTarget {
  provider: Provider;
  host: Host;
  id: string;
  cwd: string;
  /** Text to put into the chat's input box, for the user to send there. VS Code only. */
  prompt?: string;
}

/**
 * Functions the desktop shell (Electron) exposes to the page. They cover things only a
 * desktop program can do. In a normal browser, such as the future phone web app,
 * `window.agentWidget` is undefined and the UI hides the matching controls.
 */
export interface DesktopBridge {
  /**
   * The panel's size, with the room around it. The shell shows that part of the window, which
   * stays anchored to its top-right corner.
   */
  resize(width: number, height: number): void;
  /** Brings the session's chat to the front (for example its VS Code tab). */
  openSession(target: OpenTarget): void;
  /** Hides the widget. It stays available from the tray icon. */
  hide(): void;
  /** The pointer was pressed on a drag handle. The shell notes where the cursor and the window are. */
  dragStart(): void;
  /** The pointer moved during a drag. The shell reads the real cursor position itself. */
  dragMove(): void;
  /** The pointer was let go. The new position is remembered if the widget moved. */
  dragEnd(): void;
  /**
   * The user starts to drag the panel's left edge. The shell keeps the right edge where it is
   * and answers how wide the panel and the room around it can get before they reach the
   * screen's left edge.
   */
  widthStart(): Promise<number | undefined>;
  /** Opens a web address in the browser. The shell only accepts http and https. */
  openLink(address: string): void;
  /**
   * Lets the window take keyboard focus (true) while the user types an answer, or makes it
   * unfocusable again (false) and hands focus back to the window below. The widget never
   * takes focus by itself otherwise, so it does not interrupt typing in other programs.
   */
  keyboard(on: boolean): void;
}

declare global {
  interface Window {
    agentWidget?: DesktopBridge;
  }
}

/** Hosts the desktop shell knows how to jump to. */
export function canOpen(host: Host): boolean {
  return Boolean(window.agentWidget) && host === 'vscode';
}
