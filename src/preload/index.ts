import type { AssistantPiece } from '../shared/assistant'
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { Bridge, Elsewhere, MenuCommand } from '../shared/api'
import type { AiStatus, ApprovalRequest, ExportProgress, LiveBatch } from '../shared/types'

function listen<T>(channel: string, listener: (value: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, value: T): void => listener(value)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const bridge: Bridge = {
  ready: () => ipcRenderer.send('ready'),
  request: (name, args) => ipcRenderer.invoke('request', name, args),
  onExportProgress: (listener) => listen<ExportProgress>('export-progress', listener),
  onApproval: (listener) => listen<ApprovalRequest>('approval', listener),
  onApprovalEnded: (listener) => listen<string>('approval-ended', listener),
  onOpenQuery: (listener) => listen<Parameters<typeof listener>[0]>('open-query', listener),
  onOpenDashboard: (listener) => listen<string>('open-dashboard', listener),
  onOpenNotebook: (listener) => listen<string>('open-notebook', listener),
  onToolQuestion: (listener) => listen<Parameters<typeof listener>[0]>('tool-question', listener),
  onToolQuestionEnded: (listener) => listen<string>('tool-question-ended', listener),
  onPhoneChanged: (listener) => listen<string | null>('phone-changed', listener),
  onOpenSchedules: (listener) => listen<null>('open-schedules', listener),
  onSchedulesChanged: (listener) => listen<null>('schedules-changed', listener),
  onAiChanged: (listener) => listen<AiStatus>('ai-changed', listener),
  onAssistantText: (listener) => listen<AssistantPiece>('assistant-text', listener),
  onLive: (listener) => listen<LiveBatch>('live', listener),
  onMenu: (listener) => listen<MenuCommand>('menu', listener),
  onElsewhere: (listener) => listen<Elsewhere>('elsewhere', listener),
  onTabsBack: (listener) => listen<unknown[]>('tabs-back', listener),
  platform: process.platform,
}
contextBridge.exposeInMainWorld('bridge', bridge)
