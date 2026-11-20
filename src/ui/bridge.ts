import type { Host, Provider } from '../shared/types';

/** What the desktop shell needs to bring a session's own window or tab to the front. */
export interface OpenTarget {
  provider: Provider;
  host: Host;
  id: string;
  cwd: string;
}

/**
 * Functions the desktop shell (Electron) exposes to the page. They cover things only a
 * desktop program can do. In a normal browser, such as the future phone web app,
 * `window.agentWidget` is undefined and the UI hides the matching controls.
 */
export interface DesktopBridge {
  /** Resizes the widget window to fit the panel. The window stays anchored to its top-right corner. */
  resize(width: number, height: number): void;
  /** Brings the session's chat to the front (for example its VS Code tab). */
  openSession(target: OpenTarget): void;
  /** Hides the widget. It stays available from the tray icon. */
  hide(): void;
  /** The pointer was pressed on a drag handle. The shell notes where the cursor and the window are. */
  dragStart(): void;
  /** The pointer moved during a drag. The shell reads the real cursor position itself. */
  dragMove(): void;
  /** The drag ended. The new position is remembered. */
  dragEnd(): void;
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
