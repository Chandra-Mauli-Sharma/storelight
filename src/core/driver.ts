import type { Duplex } from 'node:stream'
import type { Diagram } from '../shared/diagram'
import type {
  Cell, ConnectionProfile, DbObject, IncomingKey, ResultColumn, ResultSet, Secrets, ServerInfo, ServerProcess, TableDetail,
} from '../shared/types'

export interface ExecuteOptions {
  maxRows: number
  /** Asks the server to refuse every change. Only for ClickHouse, BigQuery, Snowflake and Trino, where a transaction cannot do that. With BEGIN, it says that nothing will be changed. */
  readOnly?: boolean
}

export interface StreamSink {
  columns(columns: ResultColumn[]): Promise<void> | void
  rows(rows: Cell[][]): Promise<void>
}

/** One server connection. Runs one statement at a time. */
export interface DbSession {
  readonly alive: boolean
  readonly inTransaction: boolean
  /** PostgreSQL refuses everything but a rollback once a statement in a transaction fails. */
  readonly transactionFailed: boolean
  /** False when several changes cannot be made as one, as on a MongoDB server on its own. */
  readonly atomic?: boolean
  /** The most characters that one statement should have, where that is little. */
  readonly longest?: number
  execute(sql: string, options: ExecuteOptions): Promise<ResultSet[]>
  /** Reads a whole result with backpressure, for exports. Values are never clipped. */
  stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void>
  cancel(): Promise<void>
  useDatabase(name: string): Promise<void>
  close(): Promise<void>

  serverInfo(): Promise<ServerInfo>
  listObjects(schema: string): Promise<DbObject[]>
  describeTable(schema: string, table: string): Promise<TableDetail>
  diagram(schema: string): Promise<Diagram>
  columnNames(schema: string): Promise<Record<string, string[]>>
  /** Oracle only: values of the row at an address, such as the one a new row got. */
  keyAt?(rowid: string, detail: TableDetail, columns: string[]): Promise<(string | null)[] | null>
  definition(schema: string, object: Pick<DbObject, 'name' | 'kind' | 'signature' | 'table'>): Promise<string>
  /** For servers that are not asked with SQL. The others are in activity.ts. */
  processes?(): Promise<ServerProcess[]>
  /** Tells what comes in on these channels or collections until the connection is closed. `ready` is called once it listens. */
  listen?(channels: string[], ready: () => void, heard: (channel: string, text: string) => void): Promise<never>
  stopProcess?(now: ServerProcess, what: 'query' | 'connection'): Promise<void>
}

/** Groups catalog rows of (constraint, schema, table, column, referenced column) into keys. */
export function incomingKeys(rows: (string | null)[][]): IncomingKey[] {
  const keys = new Map<string, IncomingKey>()
  for (const [name, schema, table, column, refColumn] of rows) {
    const id = JSON.stringify([schema, table, name])
    const key = keys.get(id) ?? { schema: schema!, table: table!, columns: [], refColumns: [] }
    key.columns.push(column!)
    key.refColumns.push(refColumn!)
    keys.set(id, key)
  }
  return [...keys.values()]
}

/** Groups rows of (table, column, type, in primary key) and of (constraint, table, column, referenced table and column). */
export function diagramOf(columns: (string | null)[][], keys: (string | null)[][]): Diagram {
  const tables = new Map<string, Diagram['tables'][number]>()
  for (const [table, name, type, primary] of columns) {
    const t = tables.get(table!) ?? { name: table!, columns: [] }
    t.columns.push({ name: name!, type: type!, primaryKey: primary === '1' || primary === 'true' })
    tables.set(table!, t)
  }
  const links = new Map<string, Diagram['keys'][number]>()
  for (const [id, table, column, refTable, refColumn] of keys) {
    const key = JSON.stringify([table, id])
    const link = links.get(key) ?? { table: table!, columns: [], refTable: refTable!, refColumns: [] }
    link.columns.push(column!)
    link.refColumns.push(refColumn!)
    links.set(key, link)
  }
  return { tables: [...tables.values()], keys: [...links.values()] }
}

export interface OpenOptions {
  profile: ConnectionProfile
  secrets: Secrets
  database: string
  /** Opens a stream through the SSH tunnel or the proxy, when there is one. It leads to the server, or to another one that is needed to sign in. */
  dial?: (to?: { host: string; port: number }) => Promise<Duplex>
  /** MySQL only: closes an idle connection when the server allows no more. False means that there is none. `since` is when the first try was, or null to not wait. */
  makeRoom?: (since: number | null) => Promise<boolean>
}

const MAX_CELL_CHARS = 256 * 1024
/** Stops one result from exhausting memory, whatever the row limit says. */
export const MAX_RESULT_CHARS = 64 * 1024 * 1024

export function clip(value: string | null): Cell {
  if (value === null || value.length <= MAX_CELL_CHARS) return value
  return { preview: value.slice(0, 2000), bytes: Buffer.byteLength(value) }
}

export function cellSize(cell: Cell): number {
  return cell === null ? 4 : typeof cell === 'string' ? cell.length : cell.preview.length
}

export function emptyResult(statement: string): ResultSet {
  return {
    statement, columns: [], rows: [], affected: null, insertId: null,
    truncated: false, cancelled: false, durationMs: 0, notices: [],
  }
}
