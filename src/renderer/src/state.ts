import { canKeepHistory, historyState, lookSql, renewSql } from '../../shared/tableHistory'
import type { Plugin } from '../../shared/plugins'
import { useSyncExternalStore } from 'react'
import { hasSchemas, isFile, type ColumnFilter, type DbObject, type ProfileSummary, type RowChange, type ServerInfo, type Settings } from '../../shared/types'
import type { TeamConnection, TeamForm, TeamStatus } from '../../shared/team'
import { api, errorInfo } from './request'

export interface QueryTab {
  type: 'query'
  id: string
  title: string
  connectionId: string | null
  database: string
  sql: string
  filePath: string | null
  /** The saved query that this tab came from. */
  savedId?: string
  /** What the saved query was when this tab read or wrote it. */
  savedText?: string
  /** The statements only make sense together, so they always run together. */
  whole?: true
  /** A question for Ask AI that is sent when the tab opens. It is not kept. */
  question?: { text: string; sql: string; extra: string }
  /** Runs when the tab opens. It is not kept. */
  runs?: true
}
export interface TableTab {
  type: 'table'
  id: string
  title: string
  connectionId: string
  database: string
  schema: string
  table: string
  /** What the tab shows at first, when it was opened by following a key. */
  filters?: ColumnFilter[]
  /** Which part opens first. */
  view?: 'structure'
}
export interface DiagramTab {
  type: 'diagram'
  id: string
  title: string
  connectionId: string
  database: string
  schema: string
}
export interface LiveTab {
  type: 'live'
  id: string
  title: string
  connectionId: string
  database: string
  channels?: string
}
export interface DebugTab {
  type: 'debug'
  id: string
  title: string
  connectionId: string
  database: string
  schema: string
  object: DbObject
}
export interface ActivityTab {
  type: 'activity'
  id: string
  title: string
  connectionId: string
  database: ''
  look?: 'now' | 'slowest' | 'why' | 'cost' | 'health'
}
export interface CompareTab {
  type: 'compare'
  id: string
  title: string
  connectionId: string
  database: string
  schema: string
  /** Compares the rows of this table, rather than what the whole schema looks like. */
  table?: string
  /** Shows what changed since the newest kept structure. */
  since?: true
  /** The other side, when it is known: a branch is compared with where it came from. */
  against?: { database: string; schema: string }
}
export interface UsersTab {
  type: 'users'
  id: string
  title: string
  connectionId: string
  database: ''
}
export interface FindTab {
  type: 'find'
  id: string
  title: string
  connectionId: string
  database: string
  schema: string
}
export interface DashboardTab {
  type: 'dashboard'
  id: string
  title: string
  /** Its cards have connections of their own. */
  connectionId: null
  database: ''
  dashboardId: string
  /** Opened by the person just now, so it may connect and ask for passwords. */
  fresh?: true
}
export interface NotebookTab extends Omit<DashboardTab, 'type' | 'dashboardId'> {
  type: 'notebook'
  notebookId: string
}
export interface CheckupTab {
  type: 'checkup'
  id: string
  title: string
  connectionId: string
  database: string
  schema: string
}
/** There is one of these at most. */
export interface McpTab {
  type: 'mcp'
  id: string
  title: string
  connectionId: null
  database: ''
}
export interface DescribeTab extends Omit<CheckupTab, 'type'> { type: 'describe' }
export interface MigrationsTab extends Omit<CheckupTab, 'type'> { type: 'migrations' }
export interface PeopleTab extends Omit<CheckupTab, 'type'> { type: 'people' }
/** Only on the page of a team server, and at most one. */
export interface TeamTab extends Omit<McpTab, 'type'> { type: 'team'; form?: string; look: 'forms' | 'requests' | 'record' | 'connections' | 'people' | 'keys' | 'actions' | 'you'; /** The one whose access is shown. */ person?: string }
export type Tab = TeamTab | MigrationsTab | PeopleTab | NotebookTab | DescribeTab | McpTab | CheckupTab | DashboardTab | FindTab | UsersTab | QueryTab | TableTab | DiagramTab | ActivityTab | LiveTab | DebugTab | CompareTab

export interface Toast {
  id: number
  text: string
  tone: 'info' | 'good' | 'bad'
  action?: ToastAction
}
export interface ToastAction { label: string; run: () => void }

/** Work a tab would lose if it closed. */
export interface TabStatus {
  edits: number
  transaction: boolean
  running: boolean
}

export interface AppState {
  profiles: ProfileSummary[]
  connected: Record<string, ServerInfo>
  connecting: Record<string, boolean>
  /** Objects by "connection/database/schema". */
  objects: Record<string, DbObject[]>
  tabs: Tab[]
  activeTab: string | null
  /** The tab that stays at the right, next to the others. */
  beside: string | null
  status: Record<string, TabStatus>
  settings: Settings
  plugins: Plugin[]
  toasts: Toast[]
  /** The connection whose form is asked for by a message. */
  editing: string | null
  sharedFolder: string | null
  /** Changes that put rows back, newest last, by the table they belong to. */
  saves: Record<string, RowChange[][]>
  /** A change that is being rehearsed. */
  rehearsing: { connection: string; database: string; sql: string } | null
  /** How often the rows of a table tab were changed from elsewhere. */
  reread: Record<string, number>
  /** On the page of a team server: who this is, and what they may do. */
  team: TeamStatus | null
  /** What an administrator of a team is filling in. */
  sharing: { type: 'edit'; connection: TeamConnection | null } | { type: 'access'; connection: TeamConnection } | { type: 'invite' } | { type: 'tool' } | { type: 'form'; form: TeamForm | null; from?: { sql: string; name: string; connectionId: string | null; database: string } } | null
}

let state: AppState = {
  profiles: [], connected: {}, connecting: {}, objects: {}, tabs: [], activeTab: null, beside: null, status: {}, plugins: [],
  settings: { language: 'en', theme: 'system', color: 'teal', maxRows: 1000, pageSize: 200, fontSize: 13, wrapLines: true, compactRows: false, checkUpdates: true, keepRunning: false, keepUndo: true, checkNames: true, vim: false, veil: false, personal: { hide: [], show: [] }, personalKey: '', keys: {} }, sharedFolder: null, toasts: [], editing: null, saves: {}, rehearsing: null, reread: {}, team: null, sharing: null,
}
const listeners = new Set<() => void>()

export const getState = (): AppState => state
export function setState(change: Partial<AppState> | ((s: AppState) => Partial<AppState>)): void {
  state = { ...state, ...(typeof change === 'function' ? change(state) : change) }
  for (const listener of listeners) listener()
}
/** `select` must return a value that is already in the state, not a new object. */
export function useApp<T>(select: (s: AppState) => T): T {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => select(state),
  )
}

let toastId = 0
export function toast(text: string, tone: Toast['tone'] = 'info', action?: ToastAction): void {
  const id = ++toastId
  // The same words again take the place of the first, and only the newest few stay, so that they never pile up over the work.
  setState((s) => ({ toasts: [...s.toasts.filter((t) => t.text !== text).slice(-2), { id, text, tone, ...(action ? { action } : {}) }] }))
  setTimeout(() => dismissToast(id), tone === 'bad' || action ? 9000 : 3200)
}
export const dismissToast = (id: number): void => setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))

/** Runs an action and shows any failure as a message. */
export async function attempt<T>(work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work()
  } catch (error) {
    const info = errorInfo(error)
    if (info.code !== 'CANCELLED') toast(info.message, 'bad')
    return undefined
  }
}

export const profileOf = (id: string | null): ProfileSummary | undefined => state.profiles.find((p) => p.id === id)
export const objectsKey = (id: string, database: string, schema: string): string => JSON.stringify([id, database, schema])

/** MySQL calls a schema a database, and a SQLite file has one of each, so only PostgreSQL and SQL Server have both levels. */
export const catalogDatabase = (id: string, database: string): string => (hasSchemas(profileOf(id)?.engine) ? database : '')

export async function loadObjects(id: string, database: string, schema: string, force = false): Promise<DbObject[]> {
  const key = objectsKey(id, database, schema)
  if (!force && state.objects[key]) return state.objects[key]
  const objects = await api.objects(id, catalogDatabase(id, database), schema)
  setState((s) => ({ objects: { ...s.objects, [key]: objects } }))
  return objects
}

export function setStatus(tab: string, change: Partial<TabStatus>): void {
  const before = state.status[tab] ?? { edits: 0, transaction: false, running: false }
  const after = { ...before, ...change }
  if (before.edits === after.edits && before.transaction === after.transaction && before.running === after.running && state.status[tab]) return
  setState((s) => ({ status: { ...s.status, [tab]: after } }))
  void api.setUnsavedEdits(Object.values(state.status).reduce((sum, t) => sum + t.edits, 0))
}

/** What MySQL keeps for itself. */
export const MYSQL_SYSTEM = new Set(['information_schema', 'mysql', 'performance_schema', 'sys'])
/** The database that a new query works in. MySQL may open none, and when it has only one, that is the one a person means. */
function usualDatabase(id: string): string {
  const info = state.connected[id]
  if (!info || info.database || profileOf(id)?.engine !== 'mysql') return info?.database ?? ''
  const own = info.databases.filter((d) => !MYSQL_SYSTEM.has(d))
  return own.length === 1 ? own[0]! : ''
}

export function newQuery(options: Partial<Omit<QueryTab, 'type' | 'id'>> = {}): void {
  const current = state.tabs.find((t) => t.id === state.activeTab)
  const connectionId = options.connectionId ?? current?.connectionId ?? Object.keys(state.connected)[0] ?? state.profiles[0]?.id ?? null
  const inherited = current && current.connectionId === connectionId ? current.database : ''
  const used = new Set(state.tabs.map((t) => t.title))
  let n = 1
  while (used.has(`Query ${n}`)) n++
  const tab: QueryTab = {
    type: 'query', id: crypto.randomUUID(), title: options.title ?? `Query ${n}`, connectionId,
    database: options.database ?? (inherited || (connectionId ? usualDatabase(connectionId) : '')),
    sql: options.sql ?? '', filePath: options.filePath ?? null,
    ...(options.savedId ? { savedId: options.savedId } : {}),
    ...(options.savedText !== undefined ? { savedText: options.savedText } : {}),
    ...(options.whole ? { whole: true } : {}),
    ...(options.question ? { question: options.question } : {}),
    ...(options.runs ? { runs: true as const } : {}),
  }
  setState((s) => ({ tabs: [...s.tabs, tab], activeTab: tab.id }))
}

export function openTable(connectionId: string, database: string, schema: string, table: string, filters: ColumnFilter[] = []): void {
  const wanted = JSON.stringify(filters)
  const existing = state.tabs.find(
    (t) => t.type === 'table' && t.connectionId === connectionId && t.database === database && t.schema === schema && t.table === table && JSON.stringify(t.filters ?? []) === wanted,
  )
  if (existing) return setState({ activeTab: existing.id })
  const name = table === '*' && state.profiles.find((p) => p.id === connectionId)?.engine === 'redis' ? 'All keys' : table
  const tab: TableTab = { type: 'table', id: crypto.randomUUID(), title: filters.length ? `${name} (${filters.map((f) => f.value).join(', ')})` : name, connectionId, database, schema, table, filters }
  setState((s) => ({ tabs: [...s.tabs, tab], activeTab: tab.id }))
}

export function openDiagram(connectionId: string, database: string, schema: string): void {
  const existing = state.tabs.find((t) => t.type === 'diagram' && t.connectionId === connectionId && t.database === database && t.schema === schema)
  if (existing) return setState({ activeTab: existing.id })
  const profile = profileOf(connectionId)
  const tab: DiagramTab = { type: 'diagram', id: crypto.randomUUID(), title: `${profile?.engine === 'sqlite' ? profile.name : schema} diagram`, connectionId, database, schema }
  setState((s) => ({ tabs: [...s.tabs, tab], activeTab: tab.id }))
}

export function openDashboard(board: { id: string; name: string }): void {
  const existing = state.tabs.find((t) => t.type === 'dashboard' && t.dashboardId === board.id)
  if (existing) return setState({ activeTab: existing.id })
  const tab: DashboardTab = { type: 'dashboard', id: crypto.randomUUID(), title: board.name, connectionId: null, database: '', dashboardId: board.id, fresh: true }
  setState((s) => ({ tabs: [...s.tabs, tab], activeTab: tab.id }))
}
export const renameDashboardTabs = (id: string, title: string): void => setState((s) => ({ tabs: s.tabs.map((t) => (t.type === 'dashboard' && t.dashboardId === id ? { ...t, title } : t)) }))

export function openNotebook(notebook: { id: string; name: string }): void {
  const existing = state.tabs.find((t) => t.type === 'notebook' && t.notebookId === notebook.id)
  if (existing) return setState({ activeTab: existing.id })
  const tab: NotebookTab = { type: 'notebook', id: crypto.randomUUID(), title: notebook.name, connectionId: null, database: '', notebookId: notebook.id, fresh: true }
  setState((s) => ({ tabs: [...s.tabs, tab], activeTab: tab.id }))
}
export const renameNotebookTabs = (id: string, title: string): void => setState((s) => ({ tabs: s.tabs.map((t) => (t.type === 'notebook' && t.notebookId === id ? { ...t, title } : t)) }))

export function openMcp(): void {
  const existing = state.tabs.find((t) => t.type === 'mcp')
  if (existing) return setState({ activeTab: existing.id })
  const tab: McpTab = { type: 'mcp', id: crypto.randomUUID(), title: 'MCP', connectionId: null, database: '' }
  setState((s) => ({ tabs: [...s.tabs, tab], activeTab: tab.id }))
}

export function openActivity(connectionId: string, look?: ActivityTab['look']): void {
  const existing = state.tabs.find((t) => t.type === 'activity' && t.connectionId === connectionId)
  if (existing) return setState((s) => ({ activeTab: existing.id, ...(look ? { tabs: s.tabs.map((t) => (t.id === existing.id && t.type === 'activity' ? { ...t, look } : t)) } : {}) }))
  const tab: ActivityTab = { type: 'activity', id: crypto.randomUUID(), title: `${profileOf(connectionId)?.name ?? ''} activity`, connectionId, database: '', ...(look ? { look } : {}) }
  setState((s) => ({ tabs: [...s.tabs, tab], activeTab: tab.id }))
}

export function openLive(connectionId: string, database = state.connected[connectionId]?.database ?? '', channels?: string): void {
  const tab: LiveTab = { type: 'live', id: crypto.randomUUID(), title: `${profileOf(connectionId)?.name ?? ''} live`, connectionId, database, ...(channels ? { channels } : {}) }
  setState((s) => ({ tabs: [...s.tabs, tab], activeTab: tab.id }))
}

export function openDebug(connectionId: string, database: string, schema: string, object: DbObject): void {
  const tab: DebugTab = { type: 'debug', id: crypto.randomUUID(), title: `${object.name}, line by line`, connectionId, database, schema, object }
  setState((s) => ({ tabs: [...s.tabs, tab], activeTab: tab.id }))
}

export function openUsers(connectionId: string): void {
  const existing = state.tabs.find((t) => t.type === 'users' && t.connectionId === connectionId)
  if (existing) return setState({ activeTab: existing.id })
  const tab: UsersTab = { type: 'users', id: crypto.randomUUID(), title: `${profileOf(connectionId)?.name ?? ''} users`, connectionId, database: '' }
  setState((s) => ({ tabs: [...s.tabs, tab], activeTab: tab.id }))
}

export function openFind(connectionId: string, database: string, schema: string): void {
  const tab: FindTab = { type: 'find', id: crypto.randomUUID(), title: `Find in ${placeName(connectionId, schema)}`, connectionId, database, schema }
  setState((s) => ({ tabs: [...s.tabs, tab], activeTab: tab.id }))
}

/** Every file calls its first schema main, so the name of the connection says more. */
export function placeName(connectionId: string, schema: string): string {
  const profile = profileOf(connectionId)
  return profile && isFile(profile.engine) && schema === 'main' ? profile.name : schema
}

export function openCheckup(connectionId: string, database: string, schema: string): void {
  const existing = state.tabs.find((t) => t.type === 'checkup' && t.connectionId === connectionId && t.database === database && t.schema === schema)
  if (existing) return setState({ activeTab: existing.id })
  const tab: CheckupTab = { type: 'checkup', id: crypto.randomUUID(), title: `Check-up of ${placeName(connectionId, schema)}`, connectionId, database, schema }
  setState((s) => ({ tabs: [...s.tabs, tab], activeTab: tab.id }))
}

export function openPeople(connectionId: string, database: string, schema: string): void {
  const existing = state.tabs.find((t) => t.type === 'people' && t.connectionId === connectionId && t.database === database && t.schema === schema)
  if (existing) return setState({ activeTab: existing.id })
  const tab: PeopleTab = { type: 'people', id: crypto.randomUUID(), title: `Privacy of ${placeName(connectionId, schema)}`, connectionId, database, schema }
  setState((s) => ({ tabs: [...s.tabs, tab], activeTab: tab.id }))
}

export function openMigrations(connectionId: string, database: string, schema: string): void {
  const existing = state.tabs.find((t) => t.type === 'migrations' && t.connectionId === connectionId && t.database === database && t.schema === schema)
  if (existing) return setState({ activeTab: existing.id })
  const tab: MigrationsTab = { type: 'migrations', id: crypto.randomUUID(), title: `Migrations of ${placeName(connectionId, schema)}`, connectionId, database, schema }
  setState((s) => ({ tabs: [...s.tabs, tab], activeTab: tab.id }))
}

export function openDescribe(connectionId: string, database: string, schema: string): void {
  const existing = state.tabs.find((t) => t.type === 'describe' && t.connectionId === connectionId && t.database === database && t.schema === schema)
  if (existing) return setState({ activeTab: existing.id })
  const tab: DescribeTab = { type: 'describe', id: crypto.randomUUID(), title: `Descriptions of ${placeName(connectionId, schema)}`, connectionId, database, schema }
  setState((s) => ({ tabs: [...s.tabs, tab], activeTab: tab.id }))
}

export function openCompare(connectionId: string, database: string, schema: string, table?: string, against?: CompareTab['against']): void {
  const tab: CompareTab = { type: 'compare', id: crypto.randomUUID(), title: `Compare ${table ?? placeName(connectionId, schema)}`, connectionId, database, schema, ...(table === undefined ? {} : { table }), ...(against ? { against } : {}) }
  setState((s) => ({ tabs: [...s.tabs, tab], activeTab: tab.id }))
}

export function openSince(connectionId: string, database: string, schema: string): void {
  const tab: CompareTab = { type: 'compare', id: crypto.randomUUID(), title: `Changes in ${placeName(connectionId, schema)}`, connectionId, database, schema, since: true }
  setState((s) => ({ tabs: [...s.tabs, tab], activeTab: tab.id }))
}

/** Open tabs of this table read their rows again. Those with unsaved edits keep what they have. */
export function rowsChanged(connectionId: string, database: string, schema: string, table: string): void {
  const same = (t: Tab): boolean => t.type === 'table' && t.connectionId === connectionId && catalogDatabase(connectionId, t.database) === catalogDatabase(connectionId, database) && t.schema === schema && t.table === table
  setState((s) => ({ reread: { ...s.reread, ...Object.fromEntries(s.tabs.filter(same).map((t) => [t.id, (s.reread[t.id] ?? 0) + 1])) } }))
}

/** Points open tabs at a table that was changed or renamed, and closes them when it was dropped. */
export async function tableChanged(connectionId: string, database: string, schema: string, table: string, name: string | null, view?: 'structure'): Promise<void> {
  const affected = (t: Tab): t is TableTab => t.type === 'table' && t.connectionId === connectionId && t.database === database && t.schema === schema && t.table === table
  const old = state.tabs.filter(affected)
  for (const t of old) void api.closeTab(connectionId, t.id).catch(() => {})
  if (name === null) dropTabs(old.map((t) => t.id))
  else {
    // A new id makes the tab read everything again, so it cannot use a column that is gone.
    const ids = new Map(old.map((t) => [t.id, crypto.randomUUID()]))
    setState((s) => ({
      tabs: s.tabs.map((t) => (affected(t) ? { type: 'table', id: ids.get(t.id)!, title: name, connectionId, database, schema, table: name, ...(view ? { view } : {}) } : t)),
      activeTab: s.activeTab && (ids.get(s.activeTab) ?? s.activeTab),
      beside: s.beside && (ids.get(s.beside) ?? s.beside),
      status: Object.fromEntries(Object.entries(s.status).filter(([id]) => !ids.has(id))),
    }))
  }
  if (name !== null) await renewHistory(connectionId, database, schema, name, table)
  await attempt(() => loadObjects(connectionId, database, schema, true))
}

/** The triggers that keep the history of a table know its columns, so they are made again after a change. */
async function renewHistory(connectionId: string, database: string, schema: string, table: string, former: string): Promise<void> {
  const profile = profileOf(connectionId)
  const engine = profile?.engine
  if (!canKeepHistory(engine) || profile!.readOnly) return
  const slot = `history-${crypto.randomUUID()}`
  await attempt(async () => {
    try {
      const { outcomes } = await api.run(connectionId, { tab: slot, database, script: lookSql(schema, table, engine), maxRows: 20, manualCommit: false, repeated: true })
      const found = (outcomes[0]?.results[0]?.rows ?? []).map((r) => r.map((c) => (typeof c === 'string' ? c : c && c.preview)))
      if (!found.length) return
      const detail = await api.table(connectionId, catalogDatabase(connectionId, database), schema, table)
      if (historyState(found, detail, engine) === 'old') await api.applySchema(connectionId, database, renewSql(detail, engine, found.map((f) => f[0]!), former))
    } finally {
      void api.closeTab(connectionId, slot).catch(() => {})
    }
  })
}

/** Row edits that a change to this table would throw away. */
export const hasTableEdits = (connectionId: string, schema: string, table: string): boolean =>
  state.tabs.some((t) => t.type === 'table' && t.connectionId === connectionId && t.schema === schema && t.table === table && (state.status[t.id]?.edits ?? 0) > 0)

/** Reads the loaded object lists of a connection again, after a statement that may have changed them. */
export async function refreshObjects(connectionId: string): Promise<void> {
  for (const key of Object.keys(state.objects)) {
    const [id, database, schema] = JSON.parse(key) as [string, string, string]
    if (id === connectionId) await loadObjects(id, database, schema, true).catch(() => {}) // A dropped schema has nothing to list.
  }
}

export function updateQuery(id: string, change: Partial<QueryTab>): void {
  setState((s) => ({ tabs: s.tabs.map((t) => (t.id === id && t.type === 'query' ? { ...t, ...change } : t)) }))
}

export function dropTabs(ids: string[]): void {
  setState((s) => {
    const gone = new Set(ids)
    const tabs = s.tabs.filter((t) => !gone.has(t.id))
    let activeTab = s.activeTab
    if (activeTab && gone.has(activeTab)) {
      const index = s.tabs.findIndex((t) => t.id === activeTab)
      const before = s.tabs.slice(0, index).findLast((t) => !gone.has(t.id))
      activeTab = (s.tabs.slice(index).find((t) => !gone.has(t.id)) ?? before)?.id ?? null
    }
    // With nothing left to be next to, it is a tab like any other.
    const beside = s.beside && !gone.has(s.beside) && tabs.length > 1 ? s.beside : null
    return { tabs, activeTab, beside, status: Object.fromEntries(Object.entries(s.status).filter(([id]) => !gone.has(id))) }
  })
  void api.setUnsavedEdits(Object.values(state.status).reduce((sum, t) => sum + t.edits, 0))
}
