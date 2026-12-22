import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { Bridge, MenuCommand } from '../shared/api'
import type { ExportProgress } from '../shared/types'

function listen<T>(channel: string, listener: (value: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, value: T): void => listener(value)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const bridge: Bridge = {
  request: (name, args) => ipcRenderer.invoke('request', name, args),
  onExportProgress: (listener) => listen<ExportProgress>('export-progress', listener),
  onMenu: (listener) => listen<MenuCommand>('menu', listener),
  platform: process.platform,
}
contextBridge.exposeInMainWorld('bridge', bridge)
