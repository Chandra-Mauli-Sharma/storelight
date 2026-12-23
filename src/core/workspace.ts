import { createServer, type AddressInfo, type Server } from 'node:net'
import type { Duplex, Readable, Writable } from 'node:stream'
import { browseSql, changeSql, chunkRows, countSql, findSql, insertSql, rowValues } from '../shared/rows'
import type { SchemaShape } from '../shared/compare'
import { singleTable } from '../shared/routines'
import { restoreObjection, ScriptReader } from '../shared/script'
import { judge, literal, readOnlyObjection, splitStatements } from '../shared/sql'
import type {
  BrowsePage, BrowseRequest, ConnectionProfile, Engine, FindRequest, Found, ResultColumn, ResultSet, ResultSource, RowChange, RunReport, Secrets, ServerInfo, ServerProcess, StatementOutcome, TableDetail,
} from '../shared/types'
import { FIND_LIMIT, hasSchemas, isClipped } from '../shared/types'
import { backupMysql, type BackupSink } from './backup'
import { backupMssql } from './backupMssql'
import type { DbSession, OpenOptions, StreamSink } from './driver'
import { listProcesses, stopProcess } from './activity'
import { DbError, toErrorInfo } from './errors'
import { MssqlSession } from './mssql'
import { MysqlSession } from './mysql'
import { pgBackup, pgRestore, type PgJob } from './pgTools'
import { PostgresSession } from './postgres'
import { readShape } from './shape'
import { SqliteSession } from './sqlite'
import { SshTunnel } from './tunnel'

interface Slot {
  session: DbSession | null
  database: string
  /** Serialises work on the slot. */
  tail: Promise<unknown>
  /** The connection dropped while a transaction was open. */
  lostTransaction: boolean
}

export interface RunOptions {
  database: string
  maxRows: number
  manualCommit: boolean
  /** Called before each statement. */
  onStatement?: (index: number, total: number) => void
}

/** The part of a long value that surrounds what was searched for. */
function around(value: string, text: string): string {
  const at = value.toLowerCase().indexOf(text.toLowerCase())
  if (value.length <= 120) return value
  const from = Math.max(0, at - 40)
  return `${from ? '…' : ''}${value.slice(from, from + 120)}${from + 120 < value.length ? '…' : ''}`
}

/**
 * Everything one saved connection has open: the SSH tunnel, a session for reading
 * the catalog, and a separate session for each tab, so that a transaction or a slow
 * query in one tab never affects another.
 */
/** Whether a statement is one that a transaction should be opened for. */
function needsTransaction(sql: string, engine: Engine): boolean {
  if (engine !== 'mssql') return !/^\s*(?:begin|start|commit|rollback|end|abort|set|use|pragma|vacuum|attach|detach)\b/i.test(sql)
  // A block starts with BEGIN too, and more statements can follow a SET without a semicolon.
  return !/^\s*(?:begin\s+(?:distributed\s+)?tran|commit|rollback|use)/i.test(sql) && !(/^\s*set\b/i.test(sql) && judge(sql, engine).effect === 'session')
}

export class Workspace {
  private readonly slots = new Map<string, Slot>()
  private tunnel: Promise<SshTunnel> | null = null
  private closed = false

  constructor(
    readonly profile: ConnectionProfile,
    private readonly secrets: Secrets,
  ) {}

  private async dial(): Promise<Duplex> {
    const current = await this.tunnel?.catch(() => null)
    if (!current?.alive) this.tunnel = SshTunnel.open(this.profile, this.secrets)
    return (await this.tunnel!).dial()
  }

  private open(database: string): Promise<DbSession> {
    const options: OpenOptions = { profile: this.profile, secrets: this.secrets, database }
    if (this.profile.ssh.enabled) options.dial = () => this.dial()
    const session = { mysql: MysqlSession, postgres: PostgresSession, sqlite: SqliteSession, mssql: MssqlSession }[this.profile.engine]
    return session.open(options)
  }

  private slot(key: string): Slot {
    let slot = this.slots.get(key)
    if (!slot) {
      slot = { session: null, database: '', tail: Promise.resolve(), lostTransaction: false }
      this.slots.set(key, slot)
    }
    return slot
  }

  /** Runs `work` with the slot's session, connecting or reconnecting when needed. */
  private use<T>(key: string, database: string, work: (session: DbSession, slot: Slot) => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new DbError('This connection is closed.', { code: 'CLOSED' }))
    const slot = this.slot(key)
    const job = slot.tail.then(async () => {
      if (this.closed || this.slots.get(key) !== slot) throw new DbError('This connection is closed.', { code: 'CLOSED' })
      let session = slot.session
      if (session && !session.alive) {
        const lost = slot.lostTransaction || session.inTransaction
        slot.session = session = null
        slot.lostTransaction = false
        if (lost) {
          throw new DbError('The connection dropped and the open transaction was rolled back by the server. Run your changes again.', {
            code: 'TRANSACTION_LOST',
          })
        }
      }
      const wanted = database || this.profile.database
      if (session && wanted && slot.database !== wanted) {
        if (!hasSchemas(this.profile.engine)) await session.useDatabase(wanted)
        else {
          if (session.inTransaction) throw new DbError('Commit or roll back before you change database.')
          await session.close()
          slot.session = session = null
        }
        slot.database = wanted
      }
      if (!session) {
        session = await this.open(wanted)
        if (this.closed || this.slots.get(key) !== slot) {
          await session.close()
          throw new DbError('This connection is closed.', { code: 'CLOSED' })
        }
        slot.session = session
        slot.database = wanted
      }
      return work(session, slot)
    })
    slot.tail = job.catch(() => {})
    return job
  }

  connect(): Promise<ServerInfo> {
    return this.info('')
  }

  info(database: string): Promise<ServerInfo> {
    return this.catalog(database, (s) => s.serverInfo())
  }

  catalog<T>(database: string, work: (session: DbSession) => Promise<T>): Promise<T> {
    const apart = hasSchemas(this.profile.engine)
    return this.use(apart ? `catalog:${database}` : 'catalog', apart ? database : '', work)
  }

  run(key: string, script: string, options: RunOptions): Promise<RunReport> {
    const { engine, readOnly } = this.profile
    const statements = splitStatements(script, engine)
    if (readOnly) {
      // Checked up front, so a script never stops half way for this reason.
      for (const s of statements) {
        const objection = readOnlyObjection(s.sql, engine)
        if (objection) return Promise.reject(new DbError(objection, { code: 'READ_ONLY' }))
      }
    }
    return this.use(key, options.database, async (session, slot) => {
      const outcomes: StatementOutcome[] = []
      for (const [index, s] of statements.entries()) {
        options.onStatement?.(index, statements.length)
        const outcome: StatementOutcome = { sql: s.sql, start: s.start, results: [] }
        outcomes.push(outcome)
        const wasOpen = session.inTransaction
        try {
          if (options.manualCommit && !wasOpen && needsTransaction(s.sql, engine)) {
            await session.execute('BEGIN', { maxRows: 0 })
          }
          outcome.results = await session.execute(s.sql, { maxRows: options.maxRows })
          // Dropping the current database leaves the session in none, so it is chosen again next time.
          if (engine === 'mysql' && /^\s*drop\s+(?:database|schema)\b/i.test(s.sql)) slot.database = ''
          if (outcome.results.some((r) => r.cancelled)) break
        } catch (error) {
          outcome.error = toErrorInfo(error)
          if (!session.alive) {
            slot.session = null
            slot.lostTransaction = false
            if (wasOpen) outcome.error.hint = 'The open transaction was rolled back by the server.'
          }
          break
        }
      }
      return {
        outcomes,
        skipped: statements.length - outcomes.length,
        inTransaction: session.alive && session.inTransaction,
      }
    })
  }

  /**
   * Runs one read inside a read-only transaction that is always rolled back, so that
   * not even a function called by a SELECT can change data or session settings.
   */
  readOnce(key: string, database: string, sql: string, maxRows: number, signal: AbortSignal): Promise<ResultSet> {
    return this.use(key, database, async (session) => {
      signal.throwIfAborted()
      const abort = (): void => void session.cancel()
      signal.addEventListener('abort', abort, { once: true })
      try {
        if (this.profile.engine === 'sqlite') await session.execute('PRAGMA query_only = 1', { maxRows: 0 })
        await session.execute(this.profile.engine === 'sqlite' || this.profile.engine === 'mssql' ? 'BEGIN' : 'START TRANSACTION READ ONLY', { maxRows: 0 })
        signal.throwIfAborted()
        const results = await session.execute(sql, { maxRows })
        signal.throwIfAborted()
        return results[0]!
      } finally {
        signal.removeEventListener('abort', abort)
        if (session.alive) await session.execute('ROLLBACK', { maxRows: 0 }).catch(() => session.close())
      }
    })
  }

  endTransaction(key: string, action: 'commit' | 'rollback'): Promise<void> {
    const slot = this.slots.get(key)
    if (!slot?.session) return Promise.resolve()
    return this.use(key, slot.database, async (session) => {
      if (action === 'commit' && session.transactionFailed) {
        await session.execute('ROLLBACK', { maxRows: 0 })
        throw new DbError('A statement in this transaction failed, so PostgreSQL rolled everything back. Nothing was committed.', {
          code: 'TRANSACTION_FAILED',
        })
      }
      await session.execute(action === 'commit' ? 'COMMIT' : 'ROLLBACK', { maxRows: 0 })
    })
  }

  hasOpenTransaction(key?: string): boolean {
    const slots = key === undefined ? [...this.slots.values()] : [this.slots.get(key)]
    return slots.some((s) => s?.session?.alive && s.session.inTransaction)
  }

  async cancel(key: string): Promise<void> {
    await this.slots.get(key)?.session?.cancel()
  }

  browse(key: string, database: string, request: BrowseRequest, detail: TableDetail): Promise<BrowsePage> {
    // One extra row shows whether there is another page.
    const { engine } = this.profile
    const sql = browseSql({ ...request, limit: request.limit + 1 }, detail, engine)
    return this.use(key, database, async (session) => {
      const [result] = await session.execute(sql, { maxRows: request.limit + 1 })
      const hasMore = result!.rows.length > request.limit || result!.truncated
      result!.rows.length = Math.min(result!.rows.length, request.limit)
      return { result: result!, hasMore, sql: browseSql(request, detail, engine) }
    })
  }

  count(key: string, database: string, request: BrowseRequest, detail: TableDetail): Promise<string> {
    return this.use(key, database, async (session) => {
      const [result] = await session.execute(countSql(request, detail, this.profile.engine), { maxRows: 1 })
      return String(result!.rows[0]![0])
    })
  }

  /** Finds the columns of a table that hold a value. */
  find(key: string, database: string, detail: TableDetail, request: FindRequest): Promise<Found[]> {
    const search = request.text === '' ? null : findSql(detail, request, this.profile.engine)
    if (!search) return Promise.resolve([])
    return this.use(key, database, async (session) => {
      const [result] = await session.execute(search.sql, { maxRows: FIND_LIMIT + 1 })
      if (result!.cancelled) throw new DbError('Stopped.', { code: 'CANCELLED' })
      const more = result!.rows.length > FIND_LIMIT || result!.truncated
      const rows = result!.rows.slice(0, FIND_LIMIT)
      return search.columns.flatMap((column, i): Found[] => {
        const hits = rows.filter((r) => ['1', 'true'].includes(r[i * 2] as string)).map((r) => r[i * 2 + 1])
        if (!hits.length) return []
        const samples = [...new Set(hits.map((h) => (isClipped(h) ? h.preview : (h ?? ''))))].slice(0, 3).map((value) => around(value, request.text))
        return [{ column, rows: hits.length, more, samples }]
      })
    })
  }

  /** Finds out whether the rows of a query result can be edited, and through which table. */
  async resultSource(database: string, sql: string, columns: ResultColumn[]): Promise<ResultSource> {
    const { engine } = this.profile
    const table = singleTable(sql, engine)
    if (table === null) return { why: 'Only the rows of a plain query on one table can be edited' }
    const origins = columns.map((c) => c.origin ?? null)
    const found = origins.filter((o) => o !== null)
    const [first] = found
    if (!first || found.some((o) => o.table !== first.table || o.schema !== first.schema)) return { why: 'These columns do not come straight from a table' }
    return this.catalog(database, async (session) => {
      let place = { schema: first.schema, table: first.table }
      let names = origins.map((o) => o?.column ?? null)
      if (engine === 'mssql') {
        // The driver does not say where columns come from, so the server is asked about the query.
        const [set] = await session.execute(
          `SELECT DB_NAME(), source_database, source_schema, source_table, source_column, name FROM sys.dm_exec_describe_first_result_set(${literal(sql, 'text', engine)}, NULL, 1) WHERE is_hidden = 0 AND error_number IS NULL ORDER BY column_ordinal`, { maxRows: 5000 },
        ).catch(() => [])
        const rows = (set?.rows ?? []) as (string | null)[][]
        const from = rows.find((r) => r[4])
        // USE can have moved the tab to another database than the one it shows.
        if (!from || rows.length !== columns.length || rows.some((r, i) => (r[5] ?? '') !== columns[i]!.name || (r[4] && (r[2] !== from[2] || r[3] !== from[3]))) || first.schema !== from[0] || (from[1] ?? from[0]) !== from[0]) return { why: 'These columns do not come straight from a table' }
        place = { schema: from[2] ?? 'dbo', table: from[3]! }
        names = rows.map((r) => r[4] ?? null)
      }
      if (engine === 'postgres') {
        const [set] = await session.execute(
          `SELECT n.nspname, c.relname, a.attnum::text, a.attname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
           WHERE c.oid = ${Math.trunc(Number(first.table))} AND a.attnum > 0`, { maxRows: 5000 },
        )
        const rows = set!.rows as string[][]
        if (!rows.length) return { why: 'That table no longer exists' }
        place = { schema: rows[0]![0]!, table: rows[0]![1]! }
        const byNumber = new Map(rows.map((r) => [r[2]!, r[3]!]))
        names = names.map((n) => (n === null ? null : (byNumber.get(n) ?? null)))
      }
      // A view shows columns of another table, whose rows are not the ones that were asked for.
      if (place.table.toLowerCase() !== table.toLowerCase() || (engine === 'sqlite' && place.schema !== 'main')) return { why: 'Views cannot be edited here' }
      const detail = await session.describeTable(place.schema, place.table)
      if (detail.kind !== 'table') return { why: 'Views cannot be edited here' }
      if (!detail.rowKey.length) return { why: `${detail.name} has no primary key, so its rows cannot be edited safely` }
      const missing = detail.rowKey.filter((k) => !names.includes(k))
      if (missing.length) return { why: `Add ${missing.join(', ')} to the query to edit its rows` }
      return { detail, columns: names }
    })
  }

  /** Applies every change or none of them. */
  applyChanges(key: string, database: string, changes: RowChange[], detail: TableDetail): Promise<number> {
    if (this.profile.readOnly) return Promise.reject(new DbError('This connection is read-only.', { code: 'READ_ONLY' }))
    const { engine } = this.profile
    const statements = changes.map((change) => ({ change, sql: changeSql(change, detail, engine) }))
    return this.use(key, database, async (session) => {
      await session.execute('BEGIN', { maxRows: 0 })
      try {
        for (const { change, sql } of statements) {
          const [result] = await session.execute(sql, { maxRows: 0 })
          if (result!.affected !== 1) {
            throw new DbError(
              change.type === 'insert'
                ? 'A new row was not saved. Nothing was changed.'
                : `A row was changed or deleted by someone else since you loaded it (${result!.affected ?? 0} rows matched). Nothing was saved. Refresh and try again.`,
              { code: 'ROW_CONFLICT', detail: sql },
            )
          }
        }
      } catch (error) {
        if (session.alive) await session.execute('ROLLBACK', { maxRows: 0 }).catch(() => session.close())
        throw error
      }
      try {
        await session.execute('COMMIT', { maxRows: 0 })
      } catch (error) {
        if (session.alive) throw error
        throw new DbError('The connection dropped while saving, so it is not known whether the changes were saved. Refresh to check.', {
          code: 'COMMIT_UNKNOWN',
        })
      }
      return statements.length
    })
  }

  /** Runs statements that change the structure. All are undone when one fails, except by MySQL, which cannot. */
  applySchema(database: string, statements: string[]): Promise<void> {
    if (this.profile.readOnly) return Promise.reject(new DbError('This connection is read-only.', { code: 'READ_ONLY' }))
    const together = this.profile.engine !== 'mysql'
    const key = `schema:${crypto.randomUUID()}`
    return this.use(key, database, async (session) => {
      if (together) await session.execute('BEGIN', { maxRows: 0 })
      let done = 0
      try {
        for (const sql of statements) {
          await session.execute(sql, { maxRows: 0 })
          done++
        }
        if (together) await session.execute('COMMIT', { maxRows: 0 })
      } catch (error) {
        if (together && session.alive) await session.execute('ROLLBACK', { maxRows: 0 }).catch(() => session.close())
        const info = toErrorInfo(error)
        const { position: _position, ...rest } = info
        throw new DbError(info.message, { ...rest, detail: [info.detail, together || !done ? 'Nothing was changed.' : `The first ${done} of ${statements.length} statements were already applied.`].filter(Boolean).join(' ') })
      }
    }).finally(() => this.closeSlot(key))
  }

  /** Adds rows from `batches`, all of them or none. Returns how many were added. */
  importRows(
    database: string, detail: TableDetail, columns: string[], batches: AsyncIterable<(string | null)[][]>, signal: AbortSignal, progress: (rows: number) => void,
  ): Promise<number> {
    if (this.profile.readOnly) return Promise.reject(new DbError('This connection is read-only.', { code: 'READ_ONLY' }))
    const { engine } = this.profile
    const key = `import:${crypto.randomUUID()}`
    return this.use(key, database, async (session) => {
      let done = 0
      const stop = (): void => void session.cancel()
      signal.addEventListener('abort', stop, { once: true })
      const fail = (error: unknown, from: number, to: number): never => {
        if (signal.aborted) throw new DbError('Import stopped. Nothing was added.', { code: 'CANCELLED' })
        const info = toErrorInfo(error)
        throw new DbError(`Nothing was imported. ${info.message}`, {
          ...(info.code ? { code: info.code } : {}), detail: from === to ? `The problem is in data row ${from}.` : `The problem is between data rows ${from} and ${to}.`,
        })
      }
      try {
        await session.execute('BEGIN', { maxRows: 0 })
        for await (const rows of batches) {
          for (const part of chunkRows(rows)) {
            if (signal.aborted) fail(null, 0, 0)
            const values: string[] = []
            for (const [i, row] of part.entries()) {
              try {
                values.push(rowValues(row, columns, detail, engine))
              } catch (error) {
                fail(error, done + i + 1, done + i + 1)
              }
            }
            try {
              const [result] = await session.execute(insertSql(columns, values, detail, engine), { maxRows: 0 })
              if (result!.cancelled) fail(null, 0, 0)
              if (result!.affected !== part.length) throw new DbError('The server did not accept every row.')
            } catch (error) {
              fail(error, done + 1, done + part.length)
            }
            done += part.length
            progress(done)
          }
        }
        if (signal.aborted) fail(null, 0, 0)
        await session.execute('COMMIT', { maxRows: 0 })
        return done
      } catch (error) {
        if (session.alive) await session.execute('ROLLBACK', { maxRows: 0 }).catch(() => session.close())
        if (signal.aborted) throw new DbError('Import stopped. Nothing was added.', { code: 'CANCELLED' })
        throw error
      } finally {
        signal.removeEventListener('abort', stop)
      }
    }).finally(() => this.closeSlot(key))
  }

  shape(database: string, schema: string): Promise<SchemaShape> {
    const key = `shape:${crypto.randomUUID()}`
    return this.use(key, database, (session) => readShape(session, this.profile.engine, schema, true)).finally(() => this.closeSlot(key))
  }

  processes(key: string): Promise<ServerProcess[]> {
    return this.use(key, '', (session) => listProcesses(session, this.profile.engine))
  }

  stopProcess(key: string, seen: ServerProcess, what: 'query' | 'connection'): Promise<void> {
    if (this.profile.readOnly) return Promise.reject(new DbError('This connection is read-only, so it cannot stop anything.', { code: 'READ_ONLY' }))
    return this.use(key, '', (session) => stopProcess(session, this.profile.engine, seen, what))
  }

  /** Runs a long job on connections of its own, with no time limit, and stops it when `signal` says so. */
  async apart<T>(database: string, signal: AbortSignal, work: (session: DbSession) => Promise<T>): Promise<T> {
    const own = new Workspace({ ...this.profile, statementTimeoutMs: 0 }, this.secrets)
    const stop = (): void => void own.close()
    signal.addEventListener('abort', stop, { once: true })
    try {
      return await own.use('job', database, work)
    } finally {
      signal.removeEventListener('abort', stop)
      await own.close()
    }
  }

  /** Writes a script that builds a MySQL or SQL Server database again. Returns how many rows it holds. */
  backupScript(database: string, sink: BackupSink, signal: AbortSignal): Promise<number> {
    return this.apart(database, signal, (session) => (this.profile.engine === 'mssql' ? backupMssql : backupMysql)(session, database, sink, signal))
  }

  /** Copies a SQLite file as it is at this moment, also while something is writing to it. */
  async backupSqlite(path: string, signal: AbortSignal): Promise<void> {
    await this.apart('', signal, (session) => session.execute(`VACUUM INTO ${literal(path, 'text', 'sqlite')}`, { maxRows: 0 }))
  }

  backupPostgres(database: string, output: Writable, signal: AbortSignal): Promise<void> {
    return this.withPgJob(database, signal, (job) => pgBackup(job, output))
  }

  restorePostgres(database: string, input: Readable, signal: AbortSignal): Promise<void> {
    if (this.profile.readOnly) return Promise.reject(new DbError('This connection is read-only.', { code: 'READ_ONLY' }))
    return this.withPgJob(database, signal, (job) => pgRestore(job, input))
  }

  /** Gives PostgreSQL's own programs a way in, through the SSH tunnel when the connection has one. */
  private async withPgJob(database: string, signal: AbortSignal, work: (job: PgJob) => Promise<void>): Promise<void> {
    const server = Number.parseInt((await this.info(database)).version.replace(/^\D+/, ''), 10)
    let door: Server | null = null
    try {
      if (this.profile.ssh.enabled) {
        door = createServer((socket) => {
          socket.on('error', () => {})
          this.dial().then((channel) => {
            channel.on('error', () => socket.destroy())
            channel.on('close', () => socket.destroy())
            socket.on('close', () => channel.destroy())
            socket.pipe(channel).pipe(socket)
          }, () => socket.destroy())
        })
        await new Promise<void>((resolve, reject) => { door!.once('error', reject); door!.listen(0, '127.0.0.1', resolve) })
      }
      await work({ profile: this.profile, secrets: this.secrets, database, port: door ? (door.address() as AddressInfo).port : null, server, signal })
    } finally {
      door?.close()
    }
  }

  /** Runs a SQL file of any size into a MySQL, SQL Server or SQLite database. Returns how many statements it had. */
  restoreScript(database: string, text: AsyncIterable<string>, signal: AbortSignal, progress: (statements: number) => void): Promise<number> {
    const { engine, readOnly } = this.profile
    if (readOnly) return Promise.reject(new DbError('This connection is read-only.', { code: 'READ_ONLY' }))
    const sqlite = engine === 'sqlite'
    const together = engine !== 'mysql'
    return this.apart(database, signal, async (session) => {
      const reader = new ScriptReader(engine)
      let done = 0
      let begun = false
      const run = async (sql: string): Promise<void> => {
        signal.throwIfAborted()
        try {
          const objection = restoreObjection(sql, database, engine)
          if (objection) throw new DbError(objection)
          if (together) {
            // The whole file is one transaction, so its own are left out. A PRAGMA may only work before it.
            if ((sqlite ? /^(?:begin|commit|end|rollback)\b/i : /^(?:begin\s+tran|commit|rollback)/i).test(sql)) return
            if (!begun && !(sqlite && /^pragma\b/i.test(sql))) { await session.execute('BEGIN', { maxRows: 0 }); begun = true }
          }
          await session.execute(sql, { maxRows: 1 })
          progress(++done)
        } catch (error) {
          signal.throwIfAborted()
          const { position: _position, message, ...info } = toErrorInfo(error)
          const after = together || !done ? 'Nothing was changed.' : `The ${done === 1 ? 'statement' : `${done} statements`} before it already ran, so the database is partly restored.`
          throw new DbError(message, { ...info, detail: `This is statement ${done + 1} in the file. ${after}\n${sql.slice(0, 300)}` })
        }
      }
      for await (const piece of text) for (const sql of reader.push(piece)) await run(sql)
      for (const sql of reader.end()) await run(sql)
      signal.throwIfAborted()
      if (begun || (!together && done)) await session.execute('COMMIT', { maxRows: 0 })
      return done
    })
  }

  export(database: string, sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    if (this.profile.readOnly) {
      const objection = readOnlyObjection(sql, this.profile.engine)
      if (objection) return Promise.reject(new DbError(objection, { code: 'READ_ONLY' }))
    }
    const key = `export:${crypto.randomUUID()}`
    return this.use(key, database, (session) => session.stream(sql, sink, signal)).finally(() => this.closeSlot(key))
  }

  async closeSlot(key: string): Promise<void> {
    const slot = this.slots.get(key)
    this.slots.delete(key)
    if (!slot?.session) return
    await slot.session.cancel().catch(() => {})
    await slot.session.close()
  }

  async close(): Promise<void> {
    this.closed = true
    await Promise.all([...this.slots.keys()].map((key) => this.closeSlot(key)))
    const tunnel = await this.tunnel?.catch(() => null)
    tunnel?.close()
  }
}
