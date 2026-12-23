/**
 * Runs SQLite in a process of its own. SQLite works inside the calling thread and cannot be
 * interrupted from JavaScript, so stopping a long query means stopping this process.
 *
 * Tests start this file directly with Node, so it imports nothing from the project at run time.
 */
import { DatabaseSync, type StatementSync } from 'node:sqlite'

export type HostRequest = { id: number } & (
  | { op: 'open'; path: string; readOnly: boolean }
  | { op: 'run'; sql: string; maxRows: number; maxChars: number }
  | { op: 'start'; sql: string }
  | { op: 'next'; count: number }
)
export interface HostColumn {
  name: string
  type: string | null
  origin?: { schema: string; table: string; column: string }
  /** Every value read so far is a number. */
  numeric: boolean
}
export interface HostResult {
  columns: HostColumn[]
  rows: (string | null)[][]
  /** More rows were waiting. */
  truncated: boolean
  changes: string
  lastId: string
  inTransaction: boolean
}
export interface HostReply {
  id: number
  result?: HostResult
  error?: { message: string; code?: number }
}

type Raw = null | number | bigint | string | Uint8Array

let db: DatabaseSync | null = null
let reading: { rows: Iterator<unknown>; numeric: boolean[] } | null = null

/** Whole REAL values keep their ".0", so they cannot be mistaken for INTEGER ones. */
function textOf(value: Raw): string | null {
  if (value === null || typeof value === 'string') return value
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number') return Number.isInteger(value) && Math.abs(value) < 1e21 ? `${value}.0` : String(value)
  return `0x${Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex').toUpperCase()}`
}

function take(rows: Iterator<unknown>, numeric: boolean[], count: number, maxChars: number): { rows: (string | null)[][]; more: boolean } {
  const out: (string | null)[][] = []
  let size = 0
  for (;;) {
    const next = rows.next()
    if (next.done) return { rows: out, more: false }
    // The row that shows there are more is dropped, so a caller that goes on must ask with no limit reached.
    if (out.length >= count || size > maxChars) return { rows: out, more: true }
    out.push((next.value as Raw[]).map((value, i) => {
      if (value !== null && typeof value !== 'number' && typeof value !== 'bigint') numeric[i] = false
      const text = textOf(value)
      size += text?.length ?? 4
      return text
    }))
  }
}

const prepare = (sql: string): StatementSync => {
  const statement = db!.prepare(sql)
  statement.setReadBigInts(true)
  statement.setReturnArrays(true)
  return statement
}
const columnsOf = (statement: StatementSync, numeric: boolean[]): HostColumn[] =>
  statement.columns().map((c, i) => ({
    name: c.name, type: c.type, numeric: numeric[i] ?? true,
    ...(c.table && c.column ? { origin: { schema: c.database ?? 'main', table: c.table, column: c.column } } : {}),
  }))

function handle(request: HostRequest): HostResult {
  const empty = { columns: [], rows: [], truncated: false, changes: '0', lastId: '0' }
  switch (request.op) {
    case 'open':
      db = new DatabaseSync(request.path, { readOnly: request.readOnly, timeout: 5000 })
      break
    case 'run': {
      const statement = prepare(request.sql)
      if (!statement.columns().length) {
        const done = statement.run()
        return { ...empty, changes: String(done.changes), lastId: String(done.lastInsertRowid), inTransaction: db!.isTransaction }
      }
      const numeric = statement.columns().map(() => true)
      const iterator = statement.iterate() as Iterator<unknown>
      const read = take(iterator, numeric, request.maxRows, request.maxChars)
      if (read.more) iterator.return?.()
      return { ...empty, columns: columnsOf(statement, numeric), rows: read.rows, truncated: read.more, changes: String(read.rows.length), inTransaction: db!.isTransaction }
    }
    case 'start': {
      const statement = prepare(request.sql)
      const numeric = statement.columns().map(() => true)
      if (!numeric.length) throw new Error('Only statements that return rows can be exported.')
      reading = { rows: statement.iterate() as Iterator<unknown>, numeric }
      return { ...empty, columns: columnsOf(statement, numeric), inTransaction: db!.isTransaction }
    }
    case 'next': {
      const rows: (string | null)[][] = []
      while (rows.length < request.count) {
        const next = reading!.rows.next()
        if (next.done) return { ...empty, rows, inTransaction: db!.isTransaction }
        rows.push((next.value as Raw[]).map(textOf))
      }
      return { ...empty, rows, truncated: true, inTransaction: db!.isTransaction }
    }
  }
  return { ...empty, inTransaction: false }
}

interface ParentPort { on(event: 'message', listener: (e: { data: HostRequest }) => void): void; postMessage(message: HostReply): void }
const parent = (process as unknown as { parentPort?: ParentPort }).parentPort

const answer = (request: HostRequest): void => {
  const reply = (message: HostReply): void => { if (parent) parent.postMessage(message); else process.send!(message) }
  try {
    reply({ id: request.id, result: handle(request) })
  } catch (error) {
    const e = error as Error & { errcode?: number }
    reply({ id: request.id, error: { message: e.message, ...(e.errcode === undefined ? {} : { code: e.errcode }) } })
  }
}
if (parent) parent.on('message', (e) => answer(e.data))
else {
  process.on('message', (m) => answer(m as HostRequest))
  process.on('disconnect', () => process.exit())
}
