import { useSyncExternalStore } from 'react'
import type { ColumnFilter, DbObject, ProfileSummary, ServerInfo, Settings } from '../../shared/types'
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
}
export type Tab = QueryTab | TableTab

export interface Toast {
  id: number
  text: string
  tone: 'info' | 'good' | 'bad'
}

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
  status: Record<string, TabStatus>
  settings: Settings
  toasts: Toast[]
}

let state: AppState = {
  profiles: [], connected: {}, connecting: {}, objects: {}, tabs: [], activeTab: null, status: {},
  settings: { theme: 'system', maxRows: 1000, pageSize: 200, fontSize: 13 }, toasts: [],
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
export function toast(text: string, tone: Toast['tone'] = 'info'): void {
  const id = ++toastId
  setState((s) => ({ toasts: [...s.toasts.slice(-3), { id, text, tone }] }))
  setTimeout(() => dismissToast(id), tone === 'bad' ? 9000 : 4000)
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

/** MySQL calls a schema a database, so only PostgreSQL has both levels. */
export const catalogDatabase = (id: string, database: string): string => (profileOf(id)?.engine === 'postgres' ? database : '')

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

export function newQuery(options: Partial<Omit<QueryTab, 'type' | 'id'>> = {}): void {
  const current = state.tabs.find((t) => t.id === state.activeTab)
  const connectionId = options.connectionId ?? current?.connectionId ?? Object.keys(state.connected)[0] ?? state.profiles[0]?.id ?? null
  const inherited = current && current.connectionId === connectionId ? current.database : ''
  const used = new Set(state.tabs.map((t) => t.title))
  let n = 1
  while (used.has(`Query ${n}`)) n++
  const tab: QueryTab = {
    type: 'query', id: crypto.randomUUID(), title: options.title ?? `Query ${n}`, connectionId,
    database: options.database ?? (inherited || (connectionId ? (state.connected[connectionId]?.database ?? '') : '')),
    sql: options.sql ?? '', filePath: options.filePath ?? null,
    ...(options.savedId ? { savedId: options.savedId } : {}),
  }
  setState((s) => ({ tabs: [...s.tabs, tab], activeTab: tab.id }))
}

export function openTable(connectionId: string, database: string, schema: string, table: string, filters: ColumnFilter[] = []): void {
  const wanted = JSON.stringify(filters)
  const existing = state.tabs.find(
    (t) => t.type === 'table' && t.connectionId === connectionId && t.database === database && t.schema === schema && t.table === table && JSON.stringify(t.filters ?? []) === wanted,
  )
  if (existing) return setState({ activeTab: existing.id })
  const tab: TableTab = { type: 'table', id: crypto.randomUUID(), title: filters.length ? `${table} (${filters.map((f) => f.value).join(', ')})` : table, connectionId, database, schema, table, filters }
  setState((s) => ({ tabs: [...s.tabs, tab], activeTab: tab.id }))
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
    return { tabs, activeTab, status: Object.fromEntries(Object.entries(s.status).filter(([id]) => !gone.has(id))) }
  })
  void api.setUnsavedEdits(Object.values(state.status).reduce((sum, t) => sum + t.edits, 0))
}
