import { access, constants, open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Diagram } from '../shared/diagram'
import { checksIn } from '../shared/checks'
import { remoteOf, serviceName, type RemoteSqlite } from '../shared/remoteSqlite'
import { judge, literal, quoteIdent } from '../shared/sql'
import type { ColumnKind, DbObject, ForeignKey, ObjectKind, ResultColumn, ResultSet, ServerInfo, TableCheck, TableDetail, TableIndex } from '../shared/types'
import { clip, diagramOf, emptyResult, incomingKeys, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { DbError } from './errors'
import type { HostColumn, HostReply, HostRequest, HostResult } from './sqliteHost'
import { RemoteProcess } from './sqliteRemote'

/** The process that SQLite runs in. The app and the tests start it in different ways. */
export interface SqliteProcess {
  send(message: HostRequest): void
  onMessage(listener: (reply: HostReply) => void): void
  onExit(listener: () => void): void
  kill(): void
  /** Known at any time only for a database that is asked over the web, where a statement that fails can end the transaction. */
  readonly inTransaction?: boolean
}
let start: (() => SqliteProcess) | null = null
export const setSqliteProcess = (spawn: () => SqliteProcess): void => { start = spawn }

type Request = HostRequest extends infer R ? (R extends { id: number } ? Omit<R, 'id'> : never) : never

const IDLE_MS = 30_000

/** SQLite lets any name be a type and goes by what is in it. */
export function sqliteKind(type: string): ColumnKind {
  const t = type.toUpperCase()
  if (!t) return 'other'
  if (t.includes('JSON')) return 'json'
  if (t.includes('INT')) return 'number'
  if (/CHAR|CLOB|TEXT|UUID/.test(t)) return 'text'
  if (/BLOB|BINARY/.test(t)) return 'binary'
  if (/REAL|FLOA|DOUB|NUM|DEC|BOOL|MONEY/.test(t)) return 'number'
  if (/DATE|TIME/.test(t)) return 'temporal'
  return 'text'
}

function resultColumn({ name, type, numeric, origin }: HostColumn, rows: number): ResultColumn {
  const from = origin ? { origin } : {}
  return type ? { name, type: type.toLowerCase(), kind: sqliteKind(type), ...from } : { ...from, name, type: '', kind: numeric && rows > 0 ? 'number' : 'text' }
}

function friendly(error: { message: string; code?: number }): Error {
  // What a server on the web says is in the words for the person already.
  if (error instanceof Error) return error
  if (error.code === -26) return new DbError(error.message, { code: 'AUTHENTICATION_FAILED' })
  // The low byte is the kind of error. The rest says more about it.
  const kind = (error.code ?? 0) & 0xff
  if (kind === 5 || kind === 6) return new DbError('Another program or tab is writing to this file. Try again when it has finished.', { code: 'SQLITE_BUSY' })
  if (kind === 26) return new DbError('This file is not a SQLite database, or it is encrypted.', { code: 'SQLITE_NOTADB' })
  if (kind === 8) return new DbError('This file can only be read.', { code: 'SQLITE_READONLY' })
  if (kind === 14) return new DbError('The file could not be opened. Check that it still exists and that you may read it.', { code: 'SQLITE_CANTOPEN' })
  return new DbError(error.message)
}

export const sqlitePath = (file: string): string => (/^~[\\/]/.test(file) ? join(homedir(), file.slice(2)) : file)

/** Whether a file is a plain SQLite database, looks like an encrypted one, or is anything else. An encrypted one has no sign, only bytes without order. */
async function lookOf(path: string): Promise<'plain' | 'encrypted' | 'other'> {
  const file = await open(path, 'r')
  try {
    const start = Buffer.alloc(512)
    const { bytesRead } = await file.read(start, 0, 512, 0)
    const { size } = await file.stat()
    if (!bytesRead || start.toString('latin1', 0, 16) === 'SQLite format 3\0') return 'plain'
    return size % 512 === 0 && start.some((b) => b > 127) && start.some((b) => b < 9) ? 'encrypted' : 'other'
  } finally {
    await file.close()
  }
}

/** The most rows that are counted to say how large a table is, and the milliseconds for all of them. */
const COUNT_TO = 10_000
const COUNT_FOR = 150

export class SqliteSession implements DbSession {
  private process: SqliteProcess | null = null
  private waiting: { resolve: (r: HostResult) => void; reject: (e: Error) => void } | null = null
  private nextId = 0
  private dead = false
  private running = false
  private cancelled = false
  private transaction = false
  /** Holds something that a new process would not have, such as a temporary table or a PRAGMA. */
  private sticky = false
  private idle: NodeJS.Timeout | null = null

  /** False when the server keeps no transaction open from one statement to the next. */
  readonly atomic: boolean
  /** The most characters that one statement may have. */
  readonly longest?: number

  private constructor(private readonly options: OpenOptions, private readonly remote: RemoteSqlite | null, private readonly key?: string) {
    this.atomic = remote?.kind !== 'd1'
    // D1 takes 100 KB, and quotes and letters beyond English take more room than they are counted for.
    if (!this.atomic) this.longest = 45_000
  }

  static async open(options: OpenOptions): Promise<SqliteSession> {
    const { file = '', readOnly } = options.profile
    const remote = remoteOf(file)
    if (remote) return SqliteSession.tried(new SqliteSession(options, remote))
    const path = sqlitePath(file)
    // SQLite would otherwise create an empty database wherever a path is mistyped.
    try {
      await access(path)
    } catch {
      throw new DbError(`There is no file at ${file}.`, { code: 'SQLITE_CANTOPEN' })
    }
    const writable = !readOnly && (await access(path, constants.W_OK).then(() => true, () => false))
    const look = await lookOf(path).catch(() => 'plain')
    const key = options.secrets.password
    if (look === 'encrypted' && !key) throw new DbError('This file is encrypted. Enter its password.', { code: 'AUTHENTICATION_FAILED' })
    return SqliteSession.tried(new SqliteSession({ ...options, profile: { ...options.profile, file: path, readOnly: !writable } }, null, look === 'encrypted' ? key : undefined))
  }
  private static async tried(session: SqliteSession): Promise<SqliteSession> {
    try {
      await session.read('SELECT COUNT(*) FROM sqlite_schema')
      return session
    } catch (error) {
      await session.close()
      throw error
    }
  }

  get alive(): boolean { return !this.dead }
  get inTransaction(): boolean { return this.transaction }
  readonly transactionFailed = false

  private async launch(): Promise<void> {
    if (!this.remote && !start) throw new Error('SQLite was not set up.')
    const child: SqliteProcess = this.remote ? new RemoteProcess(this.options, this.remote) : start!()
    this.process = child
    child.onMessage((reply) => {
      const waiting = this.waiting
      if (this.process !== child || !waiting) return
      this.waiting = null
      if (reply.result) {
        this.transaction = reply.result.inTransaction
        waiting.resolve(reply.result)
      } else {
        this.transaction = child.inTransaction ?? this.transaction
        waiting.reject(friendly(reply.error!))
      }
    })
    child.onExit(() => {
      if (this.process === child) this.lost()
    })
    const { file = '', readOnly } = this.options.profile
    await this.ask({ op: 'open', path: file, readOnly, ...(this.key === undefined ? {} : { key: this.key }) })
  }

  /** The process has gone. That only matters to a session that kept something in it. */
  private lost(): void {
    this.process = null
    if (this.transaction || this.sticky) this.dead = true
    const waiting = this.waiting
    this.waiting = null
    waiting?.reject(this.cancelled ? new DbError('Cancelled.', { code: 'CANCELLED' }) : new DbError('SQLite stopped unexpectedly.', { code: 'CONNECTION_LOST' }))
  }

  private ask(request: Request): Promise<HostResult> {
    return new Promise((resolve, reject) => {
      this.waiting = { resolve, reject }
      this.process!.send({ ...request, id: ++this.nextId } as HostRequest)
    })
  }

  private stop(): void {
    const child = this.process
    if (!child) return
    this.lost()
    child.kill()
  }

  /** Runs one piece of work at a time, and lets the process go when nothing needs it for a while. */
  private async work<T>(job: () => Promise<T>): Promise<T> {
    if (this.dead) throw new DbError('The database file was closed.', { code: 'CONNECTION_LOST' })
    if (this.running) throw new DbError('This tab is already running a statement.', { code: 'BUSY' })
    this.running = true
    this.cancelled = false
    if (this.idle) clearTimeout(this.idle)
    const limit = this.options.profile.statementTimeoutMs
    let late = false
    let timer: NodeJS.Timeout | null = null
    try {
      if (!this.process) await this.launch()
      if (limit > 0) timer = setTimeout(() => { late = true; this.stop() }, limit)
      return await job()
    } catch (error) {
      if (late) throw new DbError(`Stopped after ${limit / 1000} seconds, the limit set for this connection.`, { code: 'TIMEOUT' })
      throw error
    } finally {
      if (timer) clearTimeout(timer)
      this.running = false
      this.idle = setTimeout(() => { if (!this.running && !this.transaction && !this.sticky) this.stop() }, IDLE_MS)
      this.idle.unref()
    }
  }

  execute(sql: string, { maxRows, readOnly }: ExecuteOptions): Promise<ResultSet[]> {
    const { effect, verb } = judge(sql, 'sqlite')
    if (!this.atomic && effect === 'transaction') {
      // What only reads can do without.
      if (readOnly) return Promise.resolve([emptyResult(sql)])
      return Promise.reject(new DbError('Cloudflare D1 keeps no transaction open between two statements, so each one is saved at once.', { code: 'NOT_SUPPORTED' }))
    }
    const started = performance.now()
    return this.work(async () => {
      const result = await this.ask({ op: 'run', sql, maxRows: effect === 'read' ? maxRows : Math.max(maxRows, 1000), maxChars: MAX_RESULT_CHARS })
      if (!this.remote && !['read', 'write', 'transaction'].includes(effect)) this.sticky = true
      return [{
        ...emptyResult(sql),
        columns: result.columns.map((c) => resultColumn(c, result.rows.length)),
        rows: result.rows.map((row) => row.map(clip)),
        truncated: result.truncated,
        affected: effect === 'write' ? Number(result.changes) : null,
        insertId: ['INSERT', 'REPLACE'].includes(verb) && !result.columns.length && result.lastId !== '0' ? result.lastId : null,
        durationMs: performance.now() - started,
      }]
    })
  }

  /** Saves all of these or none of them, where no transaction can be open. With `one`, each has to reach exactly one row. */
  batch(statements: string[], one = false): Promise<void> {
    return this.work(() => (this.process as RemoteProcess).batch(statements, one))
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const abort = (): void => void this.cancel()
    signal.addEventListener('abort', abort, { once: true })
    try {
      await this.work(async () => {
        const { columns } = await this.ask({ op: 'start', sql })
        let described = false
        for (;;) {
          const { rows, truncated } = await this.ask({ op: 'next', count: 500 })
          if (!described) {
            // A column with no declared type is a number when its first values are.
            await sink.columns(columns.map((c, i) => resultColumn({ ...c, numeric: rows.every((r) => r[i] === null || /^-?\d+(?:\.\d+)?$/.test(r[i]!)) }, rows.length)))
            described = true
          }
          if (rows.length) await sink.rows(rows)
          signal.throwIfAborted()
          if (!truncated) return
        }
      })
    } catch (error) {
      this.stop()
      signal.throwIfAborted()
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  cancel(): Promise<void> {
    if (this.running) {
      this.cancelled = true
      this.stop()
    }
    return Promise.resolve()
  }

  /** A file holds one database. */
  useDatabase(): Promise<void> { return Promise.resolve() }

  close(): Promise<void> {
    if (this.idle) clearTimeout(this.idle)
    this.dead = true
    this.stop()
    return Promise.resolve()
  }

  /** Tables that the service keeps for itself. Asking D1 about them is refused, so they are left out before that. */
  private own(name: string): string { return this.remote ? ` AND ${name} NOT LIKE '!_cf!_%' ESCAPE '!' AND ${name} NOT LIKE 'libsql!_%' ESCAPE '!'` : '' }

  private async read(sql: string): Promise<(string | null)[][]> {
    const [set] = await this.execute(sql, { maxRows: 200_000 })
    return set!.rows as (string | null)[][]
  }

  async serverInfo(): Promise<ServerInfo> {
    if (this.remote) {
      // D1 does not say which version it has.
      const version = this.atomic ? (await this.read('SELECT sqlite_version()'))[0]![0]! : ''
      return { version, flavor: 'SQLite', service: serviceName(this.remote), encrypted: this.remote.encrypted, database: 'main', databases: ['main'], schemas: ['main'] }
    }
    const [version] = await this.read('SELECT sqlite_version()')
    // Attached databases belong to one tab, so only the file itself is listed.
    return { version: version![0]!, flavor: 'SQLite', encrypted: false, database: 'main', databases: ['main'], schemas: ['main'] }
  }

  async listObjects(): Promise<DbObject[]> {
    // Virtual tables keep their data in "shadow" tables that nobody should edit.
    const rows = await this.read(`SELECT name, type FROM pragma_table_list WHERE schema = 'main' AND type <> 'shadow' AND name NOT LIKE 'sqlite!_%' ESCAPE '!'${this.own('name')} ORDER BY name COLLATE NOCASE`)
    const triggers = await this.read("SELECT name, tbl_name FROM sqlite_schema WHERE type = 'trigger' ORDER BY name COLLATE NOCASE")
    const sizes = new Map<string, number>()
    // SQLite keeps no counts. Small tables are counted here, for as long as nobody would notice. Over the web, someone would pay for it.
    const until = performance.now() + COUNT_FOR
    for (const [name] of this.remote ? [] : rows.filter((r) => r[1] === 'table')) {
      if (performance.now() > until) break
      const count = await this.read(`SELECT count(*) FROM (SELECT 1 FROM ${quoteIdent(name!, 'sqlite')} LIMIT ${COUNT_TO + 1})`).then((r) => Number(r[0]![0]), () => null)
      if (count !== null && count <= COUNT_TO) sizes.set(name!, count)
    }
    return [
      ...rows.map(([name, type]): DbObject => ({ name: name!, kind: type === 'view' ? 'view' : 'table', rowEstimate: sizes.get(name!) ?? null, sizeBytes: null })),
      ...triggers.map(([name, table]): DbObject => ({ name: name!, kind: 'trigger', table: table!, rowEstimate: null, sizeBytes: null })),
    ]
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const t = literal(table, 'text', 'sqlite')
    const [found] = await this.read(`SELECT type, wr FROM pragma_table_list WHERE schema = 'main' AND name = ${t}`)
    if (!found) throw new DbError(`${table} no longer exists.`, { code: 'NOT_FOUND' })
    const columnRows = await this.read(`SELECT name, type, "notnull", dflt_value, pk, hidden FROM pragma_table_xinfo(${t}) WHERE hidden <> 1 ORDER BY cid`)
    const indexRows = await this.read(
      `SELECT l.name, l."unique", l.origin, l.partial, x.name, x.cid FROM pragma_index_list(${t}) l JOIN pragma_index_xinfo(l.name) x WHERE x.key = 1 ORDER BY l.seq, x.seqno`,
    )
    const keyRows = await this.read(`SELECT id, "from", "table", "to", on_update, on_delete, seq FROM pragma_foreign_key_list(${t}) ORDER BY id, seq`)
    const incoming = await this.read(
      `SELECT f.id, 'main', m.name, f."from", COALESCE(f."to", (SELECT p.name FROM pragma_table_info(${t}) p WHERE p.pk = f.seq + 1))
       FROM sqlite_schema m JOIN pragma_foreign_key_list(m.name) f WHERE m.type = 'table'${this.own('m.name')} AND f."table" = ${t} COLLATE NOCASE ORDER BY m.name, f.id, f.seq`,
    )

    const [made] = found[0] === 'table' ? await this.read(`SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ${t}`) : []
    const checks = checksIn(made?.[0] ?? '', 'sqlite').map((c): TableCheck => ({ name: c.name ?? '', sql: c.sql, ...(c.name ? {} : { fixed: 'It has no name, so SQLite cannot remove it by itself.' }), ...(this.remote ? { fixed: 'The SQLite of this server cannot remove a check once the table exists.' } : {}) }))

    const primary = columnRows.filter((c) => c[4] !== '0').sort((a, b) => Number(a[4]) - Number(b[4])).map((c) => c[0]!)
    const rowid = primary.length === 1 && found[1] === '0' && columnRows.find((c) => c[0] === primary[0])?.[1]?.toUpperCase() === 'INTEGER'
    const indexes = new Map<string, TableIndex & { usable: boolean }>()
    for (const [name, unique, origin, partial, column, cid] of indexRows) {
      const index = indexes.get(name!) ?? {
        name: name!, columns: [], unique: unique === '1', primary: origin === 'pk', method: 'btree', usable: unique === '1' && partial === '0',
        ...(origin === 'c' ? {} : { constraint: true }),
      }
      index.columns.push(column ?? '(expression)')
      if (cid === '-2') index.usable = false
      indexes.set(name!, index)
    }
    const all = [...indexes.values()]
    if (primary.length && !all.some((i) => i.primary)) all.unshift({ name: 'PRIMARY KEY', columns: primary, unique: true, primary: true, method: rowid ? 'rowid' : 'btree', constraint: true, usable: true })

    const foreignKeys = new Map<string, ForeignKey>()
    for (const [id, from, refTable, to, onUpdate, onDelete, seq] of keyRows) {
      const fk = foreignKeys.get(id!) ?? { name: `foreign key ${Number(id) + 1}`, columns: [], refSchema: 'main', refTable: refTable!, refColumns: [], onUpdate: onUpdate!, onDelete: onDelete! }
      fk.columns.push(from!)
      // Without a column, it points at the primary key.
      fk.refColumns.push(to ?? (await this.read(`SELECT name FROM pragma_table_info(${literal(refTable!, 'text', 'sqlite')}) WHERE pk = ${Number(seq) + 1}`))[0]?.[0] ?? '')
      foreignKeys.set(id!, fk)
    }
    const columns = columnRows.map(([name, type, notNull, def, , hidden]) => ({
      name: name!, type: type!.toLowerCase(), kind: sqliteKind(type!), default: def ?? null, comment: '',
      nullable: notNull !== '1' && !(rowid && name === primary[0]),
      primaryKey: primary.includes(name!), generated: hidden === '2' || hidden === '3', autoIncrement: rowid && name === primary[0],
    }))
    const required = new Set(columns.filter((c) => !c.nullable).map((c) => c.name))
    const view = found[0] === 'view'
    const key = primary.length ? primary : all.find((i) => i.usable && i.columns.every((c) => required.has(c)))?.columns
    return {
      schema, name: table, kind: view ? 'view' : 'table', columns, indexes: all.map(({ usable: _usable, ...index }) => index),
      foreignKeys: [...foreignKeys.values()], ...(made ? { checks } : {}), referencedBy: incomingKeys(incoming), rowKey: view ? [] : (key ?? []),
    }
  }

  async diagram(): Promise<Diagram> {
    const tables = `FROM pragma_table_list l WHERE l.schema = 'main' AND l.type = 'table' AND l.name NOT LIKE 'sqlite!_%' ESCAPE '!'${this.own('l.name')}`
    return diagramOf(
      await this.read(`SELECT t.name, c.name, lower(c.type), c.pk > 0 FROM (SELECT l.name ${tables}) t JOIN pragma_table_xinfo(t.name) c WHERE c.hidden <> 1 ORDER BY t.name, c.cid`),
      // A key may spell the other table in another case, so its real name is looked up.
      await this.read(
        `SELECT f.id, t.name, f."from", COALESCE((SELECT m.name FROM sqlite_schema m WHERE m.type = 'table' AND m.name = f."table" COLLATE NOCASE), f."table"),
                COALESCE(f."to", (SELECT p.name FROM pragma_table_info(f."table") p WHERE p.pk = f.seq + 1))
         FROM (SELECT l.name ${tables}) t JOIN pragma_foreign_key_list(t.name) f ORDER BY t.name, f.id, f.seq`,
      ),
    )
  }

  async columnNames(): Promise<Record<string, string[]>> {
    const rows = await this.read(
      `SELECT l.name, c.name FROM pragma_table_list l JOIN pragma_table_xinfo(l.name) c WHERE l.schema = 'main' AND l.type <> 'shadow' AND l.name NOT LIKE 'sqlite!_%' ESCAPE '!'${this.own('l.name')} AND c.hidden <> 1 ORDER BY l.name, c.cid`,
    )
    const out = new Map<string, string[]>()
    for (const [table, column] of rows) out.set(table!, [...(out.get(table!) ?? []), column!])
    return Object.fromEntries(out)
  }

  async definition(_schema: string, object: { name: string; kind: ObjectKind }): Promise<string> {
    const name = literal(object.name, 'text', 'sqlite')
    // The table first, then the indexes and triggers that belong to it.
    const rows = await this.read(`SELECT sql FROM sqlite_schema WHERE ${object.kind === 'trigger' ? `type = 'trigger' AND name = ${name}` : `tbl_name = ${name}`} AND sql IS NOT NULL ORDER BY name <> ${name}, type, name`)
    if (!rows.length) throw new DbError(`${quoteIdent(object.name, 'sqlite')} no longer exists.`, { code: 'NOT_FOUND' })
    return rows.map((r) => `${r[0]};`).join('\n\n')
  }
}
