/**
 * Runs SQLite in a process of its own. SQLite works inside the calling thread and cannot be
 * interrupted from JavaScript, so stopping a long query means stopping this process.
 *
 * Tests start this file directly with Node, so it imports nothing from the project at run time.
 */
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import type Encrypted from 'better-sqlite3-multiple-ciphers'

export type HostRequest = { id: number } & (
  | { op: 'open'; path: string; readOnly: boolean; /** Of a file that is encrypted. */ key?: string }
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

interface Statement {
  columns(): { name: string; type: string | null; table: string | null; column: string | null; database: string | null }[]
  run(): { changes: number | bigint; lastInsertRowid: number | bigint }
  /** Each row is a list, with every whole number as a bigint. */
  iterate(): Iterator<unknown>
}
interface Database { prepare(sql: string): Statement; readonly isTransaction: boolean }
let db: Database | null = null

function openPlain(path: string, readOnly: boolean): Database {
  const plain = new DatabaseSync(path, { readOnly, timeout: 5000 })
  return {
    prepare: (sql) => {
      const statement = plain.prepare(sql)
      statement.setReadBigInts(true)
      statement.setReturnArrays(true)
      return statement as unknown as Statement
    },
    get isTransaction() { return plain.isTransaction },
  }
}

/** How a file may be encrypted: as SQLCipher does, from its newest version to its oldest, and then in the ways that other programs use. */
const CIPHERS = [['sqlcipher', 4], ['sqlcipher', 3], ['sqlcipher', 2], ['sqlcipher', 1], ['chacha20', 0], ['chacha20', 1], ['aes256cbc', 0], ['aes128cbc', 0]] as const

/** The SQLite of Node cannot read encrypted files, so they get one that can. Nothing in a file says how it was encrypted, so each way is tried. */
function openEncrypted(path: string, readOnly: boolean, key: string): Database {
  const Sqlite = createRequire(import.meta.url)('better-sqlite3-multiple-ciphers') as typeof Encrypted
  for (const [cipher, legacy] of CIPHERS) {
    const file = new Sqlite(path, { readonly: readOnly, fileMustExist: true, timeout: 5000 })
    try {
      file.pragma(`cipher = '${cipher}'`)
      file.pragma(`legacy = ${legacy}`)
      file.pragma(`key = '${key.replaceAll("'", "''")}'`)
      file.prepare('SELECT COUNT(*) FROM sqlite_schema').get()
    } catch (error) {
      file.close()
      if ((error as { code?: string }).code !== 'SQLITE_NOTADB') throw error
      continue
    }
    return {
      prepare: (sql) => {
        const statement = file.prepare(sql).safeIntegers()
        return {
          columns: () => (statement.reader ? statement.columns() : []),
          run: () => statement.run(),
          iterate: () => statement.raw().iterate(),
        }
      },
      get isTransaction() { return file.inTransaction },
    }
  }
  throw Object.assign(new Error('The password does not fit this file.'), { wrongKey: true })
}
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

const columnsOf = (statement: Statement, numeric: boolean[]): HostColumn[] =>
  statement.columns().map((c, i) => ({
    name: c.name, type: c.type, numeric: numeric[i] ?? true,
    ...(c.table && c.column ? { origin: { schema: c.database ?? 'main', table: c.table, column: c.column } } : {}),
  }))

function handle(request: HostRequest): HostResult {
  const empty = { columns: [], rows: [], truncated: false, changes: '0', lastId: '0' }
  switch (request.op) {
    case 'open':
      db = request.key === undefined ? openPlain(request.path, request.readOnly) : openEncrypted(request.path, request.readOnly, request.key)
      break
    case 'run': {
      const statement = db!.prepare(request.sql)
      if (!statement.columns().length) {
        const done = statement.run()
        return { ...empty, changes: String(done.changes), lastId: String(done.lastInsertRowid), inTransaction: db!.isTransaction }
      }
      const numeric = statement.columns().map(() => true)
      const iterator = statement.iterate()
      const read = take(iterator, numeric, request.maxRows, request.maxChars)
      if (read.more) iterator.return?.()
      return { ...empty, columns: columnsOf(statement, numeric), rows: read.rows, truncated: read.more, changes: String(read.rows.length), inTransaction: db!.isTransaction }
    }
    case 'start': {
      const statement = db!.prepare(request.sql)
      const numeric = statement.columns().map(() => true)
      if (!numeric.length) throw new Error('Only statements that return rows can be exported.')
      reading = { rows: statement.iterate(), numeric }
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

/** SQLite has no number for this one. src/core/sqlite.ts knows it too. */
const WRONG_KEY = -26
const NUMBERS: Record<string, number> = { SQLITE_BUSY: 5, SQLITE_LOCKED: 6, SQLITE_READONLY: 8, SQLITE_CANTOPEN: 14, SQLITE_NOTADB: 26 }

const answer = (request: HostRequest): void => {
  const reply = (message: HostReply): void => { if (parent) parent.postMessage(message); else process.send!(message) }
  try {
    reply({ id: request.id, result: handle(request) })
  } catch (error) {
    const e = error as Error & { errcode?: number; code?: string; wrongKey?: boolean }
    // One SQLite gives the number of an error, the other its name.
    const code = e.errcode ?? (e.wrongKey ? WRONG_KEY : NUMBERS[/^SQLITE_[A-Z]+/.exec(e.code ?? '')?.[0] ?? ''])
    reply({ id: request.id, error: { message: e.message, ...(code === undefined ? {} : { code }) } })
  }
}
if (parent) parent.on('message', (e) => answer(e.data))
else {
  process.on('message', (m) => answer(m as HostRequest))
  process.on('disconnect', () => process.exit())
}
