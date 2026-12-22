import type {
  BrowsePage, BrowseRequest, ConnectionProfile, DbObject, ExportProgress, ExportRequest, HistoryEntry, Outcome, ProfileSummary,
  RowChange, RunReport, SavedTab, SecretName, Secrets, ServerInfo, Settings, TableDetail,
} from './types'

export interface RunRequest {
  tab: string
  database: string
  script: string
  maxRows: number
  manualCommit: boolean
}
export interface ExportResult {
  path: string
  rows: number
}
export type FileKind = 'key' | 'certificate'

/** Every request the interface can make. Each one is a method in src/main/handlers.ts. */
export interface Requests {
  listProfiles(): ProfileSummary[]
  saveProfile(profile: ConnectionProfile, secrets: Secrets, forget: SecretName[]): ProfileSummary
  removeProfile(id: string): void
  trustHost(id: string, fingerprint: string): void
  testProfile(profile: ConnectionProfile, secrets: Secrets): ServerInfo
  connect(id: string, secrets: Secrets, remember: boolean): ServerInfo
  disconnect(id: string): void

  info(id: string, database: string): ServerInfo
  objects(id: string, database: string, schema: string): DbObject[]
  table(id: string, database: string, schema: string, table: string): TableDetail
  columns(id: string, database: string, schema: string): Record<string, string[]>
  definition(id: string, database: string, schema: string, object: Pick<DbObject, 'name' | 'kind' | 'signature'>): string

  run(id: string, request: RunRequest): RunReport
  cancel(id: string, tab: string): void
  endTransaction(id: string, tab: string, action: 'commit' | 'rollback'): void
  closeTab(id: string, tab: string): void
  browse(id: string, tab: string, database: string, request: BrowseRequest): BrowsePage
  count(id: string, tab: string, database: string, request: BrowseRequest): string
  applyChanges(id: string, tab: string, database: string, schema: string, table: string, changes: RowChange[]): number

  export(id: string, database: string, request: ExportRequest): ExportResult | null
  cancelExport(jobId: string): void
  saveText(suggestedName: string, content: string): string | null
  openSql(): { path: string; content: string } | null
  saveSql(path: string | null, suggestedName: string, content: string): string | null
  pickFile(kind: FileKind): string | null
  copy(text: string): void

  history(search: string): HistoryEntry[]
  clearHistory(): void
  getSettings(): Settings
  saveSettings(settings: Settings): void
  getTabs(): SavedTab[]
  saveTabs(tabs: SavedTab[]): void
  setUnsavedEdits(count: number): void
}
export type RequestName = keyof Requests

export type MenuCommand =
  | 'new-query' | 'close-tab' | 'open-file' | 'save-file' | 'new-connection' | 'settings' | 'history' | 'go-to' | 'refresh'
  | 'run' | 'run-all' | 'cancel' | 'format'

export interface Bridge {
  request(name: RequestName, args: unknown[]): Promise<Outcome<unknown>>
  onExportProgress(listener: (progress: ExportProgress) => void): () => void
  onMenu(listener: (command: MenuCommand) => void): () => void
  readonly platform: string
}

declare global {
  interface Window {
    bridge: Bridge
  }
}
