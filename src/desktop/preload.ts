import { contextBridge, ipcRenderer } from 'electron';

/**
 * Runs inside the widget page, in an isolated context. It hands the page a tiny, fixed set
 * of functions (see `DesktopBridge` in src/ui/bridge.ts) and nothing else: the page has no
 * access to Node or to Electron itself.
 */
contextBridge.exposeInMainWorld('agentWidget', {
  resize: (width: number, height: number): void => ipcRenderer.send('aw:resize', width, height),
  openSession: (target: unknown): void => ipcRenderer.send('aw:open-session', target),
  hide: (): void => ipcRenderer.send('aw:hide'),
  dragStart: (): void => ipcRenderer.send('aw:drag-start'),
  dragMove: (): void => ipcRenderer.send('aw:drag-move'),
  dragEnd: (): void => ipcRenderer.send('aw:drag-end'),
  widthStart: (): Promise<number | undefined> => ipcRenderer.invoke('aw:width-start') as Promise<number | undefined>,
  openLink: (address: string): void => ipcRenderer.send('aw:open-link', address),
  keyboard: (on: boolean): void => ipcRenderer.send('aw:keyboard', on === true),
});
