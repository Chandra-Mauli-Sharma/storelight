import type { Duplex } from 'node:stream'
import type {
  Cell, ConnectionProfile, DbObject, IncomingKey, ResultColumn, ResultSet, Secrets, ServerInfo, TableDetail,
} from '../shared/types'

export interface ExecuteOptions {
  maxRows: number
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
  execute(sql: string, options: ExecuteOptions): Promise<ResultSet[]>
  /** Reads a whole result with backpressure, for exports. Values are never clipped. */
  stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void>
  cancel(): Promise<void>
  useDatabase(name: string): Promise<void>
  close(): Promise<void>

  serverInfo(): Promise<ServerInfo>
  listObjects(schema: string): Promise<DbObject[]>
  describeTable(schema: string, table: string): Promise<TableDetail>
  columnNames(schema: string): Promise<Record<string, string[]>>
  definition(schema: string, object: Pick<DbObject, 'name' | 'kind' | 'signature'>): Promise<string>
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

export interface OpenOptions {
  profile: ConnectionProfile
  secrets: Secrets
  database: string
  /** Opens a stream through the SSH tunnel, when there is one. */
  dial?: () => Promise<Duplex>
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
