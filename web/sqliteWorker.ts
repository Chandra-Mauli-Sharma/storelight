/**
 * Does in a browser what src/core/sqliteHost.ts does in a process of its own. Every "process" is a
 * connection to the same file, which is only in the memory of this page.
 */
import sqlite3InitModule from '@sqlite.org/sqlite-wasm'
import type { HostColumn, HostReply, HostRequest, HostResult } from '../src/core/sqliteHost'

/** A query that never ends would otherwise need the whole page to be loaded again. */
const MOST_MS = 15_000
type Lite = Awaited<ReturnType<typeof sqlite3InitModule>>
type Database = InstanceType<Lite['oo1']['DB']>
type Statement = ReturnType<Database['prepare']>
interface Host { db: Database; reading?: { statement: Statement; columns: HostColumn[] } }

const ready = sqlite3InitModule()
const hosts = new Map<string, Host>()
let started = 0

function valueOf(lite: Lite, statement: Statement, i: number, column: HostColumn): string | null {
  const { capi } = lite
  switch (capi.sqlite3_column_type(statement, i)) {
    case capi.SQLITE_NULL: return null
    case capi.SQLITE_INTEGER: return capi.sqlite3_column_text(statement, i)
    case capi.SQLITE_FLOAT: { const n = capi.sqlite3_column_double(statement, i); return Number.isInteger(n) && Math.abs(n) < 1e21 ? `${n}.0` : String(n) }
    case capi.SQLITE_BLOB: column.numeric = false; return `0x${Array.from(statement.get(i) as Uint8Array, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()}`
    default: column.numeric = false; return capi.sqlite3_column_text(statement, i)
  }
}

function columnsOf({ capi }: Lite, statement: Statement): HostColumn[] {
  return Array.from({ length: statement.columnCount }, (_, i) => {
    const [table, column] = [capi.sqlite3_column_table_name(statement, i), capi.sqlite3_column_origin_name(statement, i)]
    return {
      name: capi.sqlite3_column_name(statement, i), type: capi.sqlite3_column_decltype(statement, i) || null, numeric: true,
      ...(table && column ? { origin: { schema: capi.sqlite3_column_database_name(statement, i) || 'main', table, column } } : {}),
    }
  })
}

function take(lite: Lite, { statement, columns }: NonNullable<Host['reading']>, count: number, maxChars: number): { rows: (string | null)[][]; more: boolean } {
  const rows: (string | null)[][] = []
  let size = 0
  while (statement.step()) {
    rows.push(columns.map((c, i) => { const value = valueOf(lite, statement, i, c); size += value?.length ?? 4; return value }))
    if (rows.length >= count || size > maxChars) return { rows, more: true }
  }
  return { rows, more: false }
}

function handle(lite: Lite, name: string, request: HostRequest): HostResult {
  const { capi } = lite
  const empty = { columns: [], rows: [], truncated: false, changes: '0', lastId: '0' }
  started = performance.now()
  if (request.op === 'open') {
    const db = new lite.oo1.DB(request.path, 'c')
    db.exec('PRAGMA foreign_keys = ON')
    capi.sqlite3_progress_handler(db, 10_000, () => (performance.now() - started > MOST_MS ? 1 : 0), 0)
    hosts.set(name, { db })
    return { ...empty, inTransaction: false }
  }
  const host = hosts.get(name)!
  const inTransaction = (): boolean => capi.sqlite3_get_autocommit(host.db) === 0
  if (request.op === 'next') {
    const { rows, more } = take(lite, host.reading!, request.count, Infinity)
    if (!more) { host.reading!.statement.finalize(); delete host.reading }
    return { ...empty, rows, truncated: more, inTransaction: inTransaction() }
  }
  const statement = host.db.prepare(request.sql)
  const columns = columnsOf(lite, statement)
  if (request.op === 'start') {
    host.reading = { statement, columns }
    return { ...empty, columns, inTransaction: inTransaction() }
  }
  try {
    if (!columns.length) {
      const before = capi.sqlite3_total_changes(host.db)
      statement.step()
      return { ...empty, changes: String(capi.sqlite3_total_changes(host.db) - before && capi.sqlite3_changes(host.db)), lastId: String(capi.sqlite3_last_insert_rowid(host.db)), inTransaction: inTransaction() }
    }
    // One more than was asked for, to know whether there is more.
    const { rows, more } = take(lite, { statement, columns }, request.maxRows + 1, request.maxChars)
    const cut = rows.length > request.maxRows
    return { ...empty, columns, rows: cut ? rows.slice(0, request.maxRows) : rows, truncated: cut || (more && rows.length <= request.maxRows), changes: String(Math.min(rows.length, request.maxRows)), inTransaction: inTransaction() }
  } finally {
    statement.finalize()
  }
}

onmessage = async ({ data }: MessageEvent<{ host: string; request?: HostRequest }>) => {
  const lite = await ready
  if (!data.request) {
    const host = hosts.get(data.host)
    host?.reading?.statement.finalize()
    host?.db.close()
    hosts.delete(data.host)
    return
  }
  let reply: HostReply
  try {
    reply = { id: data.request.id, result: handle(lite, data.host, data.request) }
  } catch (error) {
    const { resultCode, message } = error as Error & { resultCode?: number }
    const late = resultCode === 9
    reply = { id: data.request.id, error: { message: late ? `Stopped after ${MOST_MS / 1000} seconds, which is the most in a browser.` : message.replace(/^SQLITE_[A-Z_]+: (?:sqlite3 result code \d+: )?/, ''), ...(resultCode && !late ? { code: resultCode } : {}) } }
  }
  postMessage({ host: data.host, reply })
}
