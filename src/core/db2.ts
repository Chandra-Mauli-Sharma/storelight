import { connect as tcp, type Server, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { connect as tlsConnect } from 'node:tls'
import type { Config, Db2Connection, QueryStreamRow } from '@justybase/db2'
import { createTableSql, draftFrom } from '../shared/ddl'
import { db2Kind, db2Type } from '../shared/db2'
import type { Diagram } from '../shared/diagram'
import { judge, literal, qualified, tokenize } from '../shared/sql'
import type { Cell, DbObject, ForeignKey, ObjectKind, ResultColumn, ResultSet, ServerInfo, ServerProcess, TableColumn, TableDetail, TableIndex } from '../shared/types'
import { openDoor } from './door'
import { cellSize, clip, diagramOf, emptyResult, incomingKeys, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { DbError } from './errors'
import { speaksTls } from './hana'
import { tlsOptions } from './tls'

type ColumnDescription = QueryStreamRow['columns'][number]
type Row = (string | null)[]
const PAGE = 500

/** The numbers that the protocol gives to types. One more than each says that the column can be empty. */
const TYPES: Record<number, string> = {
  384: 'DATE', 388: 'TIME', 392: 'TIMESTAMP', 404: 'BLOB', 408: 'CLOB', 412: 'DBCLOB', 448: 'VARCHAR', 452: 'CHAR', 456: 'LONG VARCHAR', 464: 'VARGRAPHIC', 468: 'GRAPHIC', 472: 'LONG VARGRAPHIC', 480: 'DOUBLE', 484: 'DECIMAL',
  488: 'DECIMAL', 492: 'BIGINT', 496: 'INTEGER', 500: 'SMALLINT', 504: 'DECIMAL', 904: 'ROWID', 908: 'VARBINARY', 912: 'BINARY', 960: 'BLOB', 964: 'CLOB', 968: 'DBCLOB', 988: 'XML', 996: 'DECFLOAT', 2436: 'BOOLEAN',
}

export function db2Column(c: ColumnDescription): ResultColumn {
  const base = c.sqlType & ~1
  const name = base === 480 && c.length === 4n ? 'REAL' : TYPES[base] ?? `TYPE_${base}`
  const type = name === 'DECIMAL' ? `DECIMAL(${c.precision},${c.scale})` : name === 'DECFLOAT' ? `DECFLOAT(${c.length === 8n ? 16 : 34})` : name === 'TIMESTAMP' && c.scale !== 6 ? `TIMESTAMP(${c.scale})` : /^(?:VAR)?(?:CHAR|GRAPHIC|BINARY)$/.test(name) ? `${name}(${c.length})` : name
  return { name: c.name, type, kind: db2Kind(type) }
}

export function db2Cell(value: unknown, { sqlType: type, length }: Pick<ColumnDescription, 'sqlType' | 'length'>): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Uint8Array) return `0x${Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex')}`
  const base = type & ~1
  if (base === 480 && length === 4n) return String(Number((value as number).toPrecision(7)))
  const text = String(value)
  if (base === 392) {
    const [, day, time, part = ''] = /^(\d+-\d\d-\d\d)-(\d\d\.\d\d\.\d\d)(?:\.(\d+))?$/.exec(text) ?? []
    return day ? `${day} ${time!.replaceAll('.', ':')}${part.replace(/0+$/, '').replace(/^(?=\d)/, '.')}` : text
  }
  return base === 388 ? text.replaceAll('.', ':') : text
}

const PLAIN: Record<string, [string, string]> = {
  '-952': ['Cancelled.', 'CANCELLED'],
  '-911': ['The server gave up on this change, because it waited too long for others or they waited for each other. Everything since the last commit was taken back.', 'DEADLOCK'],
  '-913': ['This statement was given up, because it waited too long for others.', 'LOCK_TIMEOUT'],
}

/** What the server says about an error comes as a number and a few words that belong into its text. */
export function readDb2Error(error: unknown, limit = 0): Error {
  if (error instanceof DbError || !(error instanceof Error)) return error instanceof Error ? error : new DbError(String(error))
  const { category, sqlCode, name, message } = error as Error & { category?: string; sqlCode?: number }
  if (name === 'TimeoutError') return new DbError(`Stopped, because it took longer than the limit of ${limit / 1000} seconds for this connection.`, { code: 'TIMEOUT' })
  if (sqlCode !== undefined) return PLAIN[sqlCode] ? new DbError(PLAIN[sqlCode][0], { code: PLAIN[sqlCode][1] }) : new DbError(message, { code: String(sqlCode) })
  if (category === 'authentication') return new DbError(/=(?:23|24)\)/.test(message) ? 'This user or its password is locked or has expired.' : 'The user name or password is wrong.', { code: 'AUTHENTICATION_FAILED' })
  if (category === 'database-not-found') return new DbError('The server has no database with this name.', { code: 'NO_DATABASE', hint: 'A name has at most eight letters. On the server, db2 list db directory shows them.' })
  if (category === 'connection-closed' || /ECONNRESET|EPIPE|socket (?:closed|ended)|connection (?:closed|ended)/i.test(message)) return new DbError('The connection to the server was lost.', { code: 'CONNECTION_LOST' })
  return error
}

/** Finds the place that an error is about, from the words that the server repeats. */
export function db2Position(sql: string, code: number, words: string[]): number | undefined {
  const plain = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')
  const spaced = (s: string): string => s.trim().split(/\s+/).map(plain).join('\\s+')
  if (code === -104 || code === -199 || code === -10) {
    const [found = '', before = ''] = words
    if (/END-OF-STATEMENT/.test(found)) return sql.length
    if (/BEGIN-OF-STATEMENT/.test(before)) return sql.search(/\S/)
    const at = new RegExp(`${spaced(before)}\\s*(?=${spaced(found)})`).exec(sql)
    return at ? at.index + at[0].length : undefined
  }
  const name = code === -204 || code === -206 || code === -440 || code === -205 ? words[0]?.split('.').at(-1)?.trim() : undefined
  if (!name) return undefined
  return tokenize(sql, 'db2').find((t) => (t.kind === 'word' && t.text.toUpperCase() === name) || (t.kind === 'ident' && t.text.slice(1, -1) === name))?.start
}

interface Opened { db: Db2Connection; door: Server | null; encrypted: boolean }

async function dialServer({ profile, secrets, dial }: OpenOptions): Promise<Opened> {
  const host = profile.host.replace(/^\[|\]$/g, '')
  const tls = await tlsOptions(profile)
  const plain = (): Promise<Duplex> => dial ? dial() : new Promise((resolve, reject) => {
    const s = tcp({ host, port: profile.port }, () => { s.removeListener('error', reject); s.setTimeout(0); resolve(s) })
    s.setNoDelay(true).setKeepAlive(true, 60_000)
    s.setTimeout(profile.connectTimeoutMs, () => s.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })))
    s.once('error', reject)
  })
  const safe = tls && (profile.tls.mode !== 'prefer' || (await speaksTls(plain, Math.min(4000, profile.connectTimeoutMs)))) ? tls : null
  const secure = async (): Promise<Duplex> => {
    const socket = await plain()
    if (!safe) return socket
    return new Promise((resolve, reject) => {
      const wrapped = tlsConnect({ ...safe, socket: socket as never, ...(/^[\d.:]+$/.test(host) ? {} : { servername: safe.servername ?? host }) }, () => { wrapped.removeListener('error', reject); clearTimeout(late); resolve(wrapped) })
      const late = setTimeout(() => { wrapped.destroy(); reject(new DbError('The server did not answer to encryption in time. Its port for that is often 50001.', { code: 'ETIMEDOUT' })) }, profile.connectTimeoutMs)
      wrapped.once('error', (e) => { clearTimeout(late); reject(e) })
    })
  }
  // The driver only connects to an address. So it gets one here that leads through the tunnel or the encryption.
  let door: Server | null = null
  if (safe || dial) {
    // The first one is opened before, because an error behind the door would only be a closed one to the driver.
    let first: Duplex | null = await secure()
    door = await openDoor(() => { const one = first; first = null; return one ? Promise.resolve(one) : secure() })
  }
  const { Db2Connection: Driver, newConfig } = await import('@justybase/db2')
  const address = door?.address()
  const config: Config = {
    ...newConfig(), host: door ? '127.0.0.1' : host, port: address && typeof address === 'object' ? address.port : profile.port, database: profile.database.trim(), user: profile.user, password: secrets.password ?? '', timeoutMs: profile.connectTimeoutMs, useSsl: false,
    clientApplName: 'Storelight',
    // The user and the password are encrypted where the rest is not. A server that does not know this way is asked in the usual one.
    securityMechanism: safe ? 0 : 9,
  }
  try {
    const db = await Driver.connect(config).catch((error: Error & { category?: string }) => {
      if (config.securityMechanism === 9 && error.category === 'unsupported-feature') return Driver.connect({ ...config, securityMechanism: 0 })
      throw error
    })
    return { db, door, encrypted: safe !== null }
  } catch (error) {
    door?.close()
    throw error
  }
}

/** Schemas of the server itself. */
const SYSTEM = /^(?:SYS\w*|NULLID|SQLJ|ERRORSCHEMA|DB2GSE|IBMPDQ)$/
/** The rules of a foreign key, by their letter. */
const RULES: Record<string, string> = { A: 'NO ACTION', C: 'CASCADE', N: 'SET NULL', R: 'RESTRICT' }
/** The tables that EXPLAIN writes to have to be made once. */
const EXPLAIN_TABLES = `CALL SYSPROC.SYSINSTALLOBJECTS('EXPLAIN', 'C', CAST(NULL AS VARCHAR(128)), 'SYSTOOLS')`

export class Db2Session implements DbSession {
  private closed = false
  private open = false
  private running = false
  private cancelRequested = false
  readonly transactionFailed = false

  private constructor(private readonly db: Db2Connection, private readonly door: Server | null, private readonly options: OpenOptions, private readonly encrypted: boolean) {}

  static async open(options: OpenOptions): Promise<Db2Session> {
    const { profile } = options
    if (!profile.database.trim()) throw new DbError('Enter the name of the database. Db2 has no list of them to choose from.', { code: 'NO_DATABASE' })
    try {
      const { db, door, encrypted } = await dialServer(options)
      return new Db2Session(db, door, options, encrypted)
    } catch (error) {
      const failed = error as Error & { code?: string; category?: string }
      if (failed.category === 'protocol' || failed.category === 'transport' && !failed.code || /handshake timed out|unexpected|closed|invalid DSS/i.test(failed.message) && !failed.code) throw new DbError(`${profile.host}:${profile.port} did not answer as a Db2 server.`, { code: 'NOT_DB2', hint: profile.tls.mode === 'disable' ? 'The port may only take encrypted connections.' : 'Db2 often has one port for encrypted connections, such as 50001, and another for the others, such as 50000.' })
      throw readDb2Error(error)
    }
  }

  get alive(): boolean { return !this.closed && !this.db.isClosed }
  get inTransaction(): boolean { return this.open }

  /** The text of an error, as the server knows it. */
  private async explainError(error: unknown, sql: string): Promise<Error> {
    const limit = this.options.profile.statementTimeoutMs
    const { sqlCode: code, message } = error as { sqlCode?: number; message: string }
    if (code === undefined || PLAIN[code] || !this.alive) return readDb2Error(error, limit)
    const words = /SQLSTATE=\w*\s(.*)$/s.exec(message)?.[1]?.split(/[\u00ff\ufffd]/) ?? []
    const position = db2Position(sql, code, words)
    let text = message
    try {
      const { rows } = await this.db.query(`VALUES SYSPROC.SQLERRM('SQL${String(Math.abs(code)).padStart(4, '0')}N', ${literal(words.join('\u0001'), 'text', 'db2')}, ${literal('\u0001', 'text', 'db2')}, 'en_US', 1)`)
      const said = rows[0]?.[0]
      if (typeof said === 'string' && said.trim()) text = said.trim().replace(/^SQL\d+[NCW]\s+/, '').replace(/\s+/g, ' ')
    } catch { /* The number says it too. */ }
    return new DbError(text, { code: String(code), ...(position !== undefined && position >= 0 ? { position } : {}), ...(code === -219 ? { hint: `Db2 writes plans into tables that have to be made once for the whole database. Run this, or ask someone who manages it: ${EXPLAIN_TABLES}` } : {}) })
  }

  /** Sends one statement, and hands its rows to `take` until that says it has enough. The answer is how many rows were changed. */
  private async send(sql: string, take: (part: { columns?: ColumnDescription[]; rows?: Row[] }) => boolean | Promise<boolean>): Promise<number | null> {
    if (!this.alive) throw new DbError('The connection to the server was lost.', { code: 'CONNECTION_LOST' })
    if (this.running) throw new DbError('This tab is already running a statement.', { code: 'BUSY' })
    this.running = true
    this.cancelRequested = false
    const { profile } = this.options
    // The server itself keeps nothing of a read-only connection, because everything is taken back.
    const undo = profile.readOnly && !this.open
    const options = { timeoutMs: profile.statementTimeoutMs, cancelCleanupTimeoutMs: 5000 }
    if (undo) this.db.setAutoCommit(false)
    try {
      const pass = async (columns: readonly ColumnDescription[], from: AsyncIterable<unknown[]>): Promise<void> => {
        if (!(await take({ columns: [...columns] }))) return
        let page: Row[] = []
        for await (const values of from) {
          const row: Row = []
          for (const [i, value] of values.entries()) row.push(db2Cell(await whole(value), columns[i]!))
          page.push(row)
          if (page.length < PAGE) continue
          if (!(await take({ rows: page }))) return
          page = []
        }
        if (page.length) await take({ rows: page })
      }
      const words = tokenize(sql, 'db2').filter((t) => t.kind !== 'comment')
      const first = words.find((t) => t.text !== '(')?.text.toUpperCase()
      if (first === 'CALL') {
        const marks = words.filter((t) => t.text === '?').length
        const asked = marks ? (await this.db.prepare(sql, options)).parameterColumns : []
        const reader = await this.db.executeProcedureStream(sql, Array.from({ length: marks }, () => ({ value: null, direction: 'output' as const })), options)
        if (reader.resultSetCount) do await pass(reader.columns, reader.rows()); while (await reader.nextResultSet())
        const { outputParameters } = await reader.finish()
        if (marks) await pass(asked, (async function* () { yield outputParameters })())
        return null
      }
      if (first === 'SELECT' || first === 'WITH' || first === 'VALUES' || first === 'XQUERY') {
        const statement = await this.db.prepare(sql, options)
        const rows = statement.queryStream([], options)
        await pass(statement.outputColumns, (async function* () { for await (const row of rows) yield row.values })())
        return null
      }
      return await this.db.execute(sql, undefined, options)
    } catch (error) {
      if (this.cancelRequested) throw new DbError('Cancelled.', { code: 'CANCELLED' })
      const told = await this.explainError(error, sql)
      // It has taken everything back by itself then.
      if (told instanceof DbError && told.info.code === 'DEADLOCK' && this.open) this.leave()
      throw told
    } finally {
      if (undo) { if (this.alive) await this.db.rollback().catch(() => {}); this.db.setAutoCommit(true) }
      // A query leaves its locks behind until something is saved, which would keep others from changing the table.
      else if (this.db.isAutoCommit && this.alive) await this.db.commit().catch(() => {})
      this.running = false
    }
  }

  private async read(sql: string): Promise<Row[]> {
    const rows: Row[] = []
    let sets = 0
    await this.send(sql, (part) => { if (part.columns) return ++sets === 1; rows.push(...part.rows!); return true })
    return rows
  }

  private leave(): void {
    this.open = false
    this.db.setAutoCommit(true)
  }

  async execute(sql: string, { maxRows, readOnly }: ExecuteOptions): Promise<ResultSet[]> {
    const done = emptyResult(sql)
    // It has no word for this. A transaction starts with the first change once changes are not saved by themselves.
    if (/^\s*(?:BEGIN|START\s+TRANSACTION)(?:\s+(?:WORK|TRANSACTION))?\s*$/i.test(sql)) { this.open = true; this.db.setAutoCommit(false); return [done] }
    if (/^\s*(?:COMMIT|ROLLBACK)(?:\s+WORK)?\s*$/i.test(sql)) {
      try { await (/^\s*c/i.test(sql) ? this.db.commit() : this.db.rollback()) } catch (error) { throw await this.explainError(error, sql) } finally { this.leave() }
      return [done]
    }
    if (readOnly && !this.open && !this.options.profile.readOnly) {
      this.db.setAutoCommit(false)
      try { return await this.execute(sql, { maxRows }) } finally { if (this.alive) await this.db.rollback().catch(() => {}); this.db.setAutoCommit(true) }
    }
    const plan = /^\s*EXPLAIN\s+(?!PLAN\b|ALL\b)/i.exec(sql)
    if (plan) return this.explain(sql.slice(plan[0].length), plan[0].length, maxRows)
    const { effect } = judge(sql, 'db2')
    const started = performance.now()
    const sets: ResultSet[] = []
    let size = 0
    const changed = await this.send(sql, ({ columns, rows }) => {
      if (columns) { sets.push({ ...emptyResult(sql), columns: columns.map(db2Column) }); return true }
      const set = sets.at(-1)!
      for (const row of rows!) {
        if (set.rows.length >= maxRows || size > MAX_RESULT_CHARS) { set.truncated = true; return false }
        const cells = row.map(clip)
        for (const cell of cells) size += cellSize(cell)
        set.rows.push(cells)
      }
      return true
    })
    if (!sets.length) sets.push({ ...done, affected: effect === 'write' ? (changed ?? 0) : null })
    for (const set of sets) set.durationMs = performance.now() - started
    return sets
  }

  /** The plan is written to tables, read from there, and taken back. The statement itself does not run. */
  private async explain(sql: string, skipped: number, maxRows: number): Promise<ResultSet[]> {
    const tag = `storelight${Math.random().toString(36).slice(2, 10)}`
    const start = `EXPLAIN PLAN SET QUERYTAG = '${tag}' FOR `
    const within = this.open
    if (within) await this.send('SAVEPOINT STORELIGHT_PLAN ON ROLLBACK RETAIN CURSORS', () => false)
    else { this.open = true; this.db.setAutoCommit(false) }
    try {
      await this.send(start + sql, () => false).catch((error: unknown) => {
        if (error instanceof DbError && error.info.position !== undefined) error.info.position = Math.max(0, error.info.position - start.length + skipped)
        throw error
      })
      const [own] = await this.read(`SELECT RTRIM(TABSCHEMA) FROM SYSCAT.TABLES WHERE TABNAME = 'EXPLAIN_OPERATOR' AND TABSCHEMA IN (SESSION_USER, 'SYSTOOLS') ORDER BY CASE WHEN TABSCHEMA = 'SYSTOOLS' THEN 1 ELSE 0 END FETCH FIRST 1 ROW ONLY`)
      const at = (name: string): string => qualified(own?.[0] ?? 'SYSTOOLS', name, 'db2')
      const same = (a: string, b: string): string => ['EXPLAIN_REQUESTER', 'EXPLAIN_TIME', 'SOURCE_NAME', 'SOURCE_SCHEMA', 'SOURCE_VERSION', 'EXPLAIN_LEVEL', 'STMTNO', 'SECTNO'].map((c) => `${a}.${c} = ${b}.${c}`).join(' AND ')
      return await this.execute(
        `SELECT O.OPERATOR_ID AS STEP, UP.TARGET_ID AS PARENT, RTRIM(O.OPERATOR_TYPE) AS OPERATION, D.OBJECT_NAME AS OBJECT, UP.STREAM_COUNT AS ROWS, O.TOTAL_COST AS COST, T.CARD AS TABLE_ROWS,
          (SELECT LISTAGG(CAST(SUBSTR(P.PREDICATE_TEXT, 1, 300) AS VARCHAR(1200)), ' AND ') WITHIN GROUP (ORDER BY P.PREDICATE_ID) FROM ${at('EXPLAIN_PREDICATE')} P WHERE ${same('P', 'O')} AND P.OPERATOR_ID = O.OPERATOR_ID) AS CONDITION
         FROM ${at('EXPLAIN_STATEMENT')} S JOIN ${at('EXPLAIN_OPERATOR')} O ON ${same('O', 'S')}
         LEFT JOIN ${at('EXPLAIN_STREAM')} UP ON ${same('UP', 'O')} AND UP.SOURCE_TYPE = 'O' AND UP.SOURCE_ID = O.OPERATOR_ID
         LEFT JOIN ${at('EXPLAIN_STREAM')} D ON ${same('D', 'O')} AND D.SOURCE_TYPE = 'D' AND D.TARGET_TYPE = 'O' AND D.TARGET_ID = O.OPERATOR_ID
         LEFT JOIN SYSCAT.TABLES T ON T.TABSCHEMA = D.OBJECT_SCHEMA AND T.TABNAME = D.OBJECT_NAME
         WHERE S.QUERYTAG = '${tag}' AND S.EXPLAIN_LEVEL = 'P' ORDER BY O.OPERATOR_ID`, { maxRows })
    } finally {
      if (within) { if (this.alive) await this.send('ROLLBACK TO SAVEPOINT STORELIGHT_PLAN', () => false).catch(() => {}) }
      else { if (this.alive) await this.db.rollback().catch(() => {}); this.leave() }
    }
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const abort = (): void => void this.cancel()
    signal.addEventListener('abort', abort, { once: true })
    let seen = false
    try {
      await this.send(sql, async ({ columns, rows }) => {
        if (columns) {
          if (seen) return false
          seen = true
          await sink.columns(columns.map(db2Column))
          return true
        }
        await sink.rows(rows as Cell[][])
        signal.throwIfAborted()
        return true
      })
      if (!seen) throw new DbError('Only statements that return rows can be exported.')
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  async cancel(): Promise<void> {
    if (!this.running) return
    this.cancelRequested = true
    await this.db.interrupt().catch(() => false)
    // When the server does not listen, giving up the connection is what is left.
    setTimeout(() => { if (this.running && this.cancelRequested) this.destroy() }, 3000).unref()
  }

  private destroy(): void {
    this.closed = true
    ;(this.db as unknown as { socket: Socket }).socket.destroy()
    this.door?.close()
  }

  useDatabase(): Promise<void> { return Promise.resolve() }

  async close(): Promise<void> {
    if (this.closed) return
    // What was not saved is taken back.
    if (this.running) return this.destroy()
    if (this.open && this.alive) await this.db.rollback().catch(() => {})
    this.closed = true
    await this.db.close().catch(() => {})
    this.door?.close()
  }

  async serverInfo(): Promise<ServerInfo> {
    const [about] = await this.read('SELECT RTRIM(CURRENT SERVER), RTRIM(CURRENT SCHEMA) FROM SYSIBM.SYSDUMMY1')
    const [level] = await this.read('SELECT SERVICE_LEVEL FROM TABLE(SYSPROC.ENV_GET_INST_INFO())').catch(() => [])
    const all = (await this.read('SELECT RTRIM(SCHEMANAME) FROM SYSCAT.SCHEMATA ORDER BY SCHEMANAME')).map((r) => r[0]!)
    const [name, own] = about!
    const rest = all.filter((s) => s !== own)
    return {
      version: level?.[0]?.replace(/^DB2 v/i, '') ?? '', flavor: 'Db2', encrypted: this.encrypted, database: name!, databases: [name!],
      schemas: [own!, ...rest.filter((s) => !SYSTEM.test(s)), ...rest.filter((s) => /^(?:SYSCAT|SYSIBM|SYSIBMADM|SYSPROC|SYSFUN|SYSSTAT|SYSTOOLS)$/.test(s))],
    }
  }

  async listObjects(schema: string): Promise<DbObject[]> {
    const s = literal(schema, 'text', 'db2')
    const out: DbObject[] = []
    // T is a table, S one that holds the result of a query, U one of another server, H and G parts of others, and V and W views. L is one that is not told apart here.
    for (const [name, type, rows, pages, size] of await this.read(`SELECT T.TABNAME, T.TYPE, T.CARD, T.FPAGES, P.PAGESIZE FROM SYSCAT.TABLES T LEFT JOIN SYSCAT.TABLESPACES P ON P.TBSPACEID = T.TBSPACEID WHERE T.TABSCHEMA = ${s} AND T.TYPE IN ('T', 'S', 'U', 'V', 'W', 'L', 'N') ORDER BY T.TABNAME`)) {
      const known = Number(rows) >= 0
      out.push({ name: name!, kind: type === 'S' ? 'materialized view' : type === 'V' || type === 'W' ? 'view' : 'table', rowEstimate: known && !/[VW]/.test(type!) ? Number(rows) : null, sizeBytes: known && Number(pages) >= 0 && size ? Number(pages) * Number(size) : null })
    }
    for (const r of await this.routines(schema)) out.push({ name: r.name, kind: r.kind, rowEstimate: null, sizeBytes: null, signature: r.signature, ...(r.rows ? { rows: true } : {}) })
    for (const [name, table] of await this.read(`SELECT TRIGNAME, TABNAME FROM SYSCAT.TRIGGERS WHERE TRIGSCHEMA = ${s} ORDER BY TRIGNAME`)) out.push({ name: name!, kind: 'trigger', rowEstimate: null, sizeBytes: null, table: table ?? '' })
    return out
  }

  private async routines(schema: string, name?: string): Promise<{ id: string; name: string; kind: 'procedure' | 'function'; signature: string; rows: boolean }[]> {
    const where = `ROUTINESCHEMA = ${literal(schema, 'text', 'db2')}${name === undefined ? '' : ` AND ROUTINENAME = ${literal(name, 'text', 'db2')}`}`
    const given = new Map<string, string[]>()
    for (const [id, word, way, typeSchema, type, length, scale] of await this.read(`SELECT SPECIFICNAME, PARMNAME, ROWTYPE, TYPESCHEMA, TYPENAME, LENGTH, SCALE FROM SYSCAT.ROUTINEPARMS WHERE ${where} AND ROWTYPE IN ('P', 'O', 'B') ORDER BY SPECIFICNAME, ORDINAL`)) {
      const list = given.get(id!) ?? []
      list.push(`${way === 'O' ? 'OUT ' : way === 'B' ? 'INOUT ' : ''}${word ? `${word} ` : ''}${db2Type({ schema: typeSchema!, name: type!, length: length!, scale: scale! })}`)
      given.set(id!, list)
    }
    // Functions that only stand for one of the server, and those that come with a type, cannot be changed.
    return (await this.read(`SELECT SPECIFICNAME, ROUTINENAME, ROUTINETYPE, FUNCTIONTYPE FROM SYSCAT.ROUTINES WHERE ${where} AND ROUTINETYPE IN ('P', 'F') AND ORIGIN <> 'S' ORDER BY ROUTINETYPE DESC, ROUTINENAME, SPECIFICNAME`))
      .map(([id, word, type, table]) => ({ id: id!, name: word!, kind: type === 'P' ? 'procedure' as const : 'function' as const, signature: (given.get(id!) ?? []).join(', '), rows: table === 'T' || table === 'R' }))
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const [s, t] = [literal(schema, 'text', 'db2'), literal(table, 'text', 'db2')]
    const [found] = await this.read(`SELECT TYPE FROM SYSCAT.TABLES WHERE TABSCHEMA = ${s} AND TABNAME = ${t}`)
    if (!found) throw new DbError(`${schema}.${table} no longer exists.`, { code: 'NOT_FOUND' })
    const kind: ObjectKind = found[0] === 'V' || found[0] === 'W' ? 'view' : found[0] === 'S' ? 'materialized view' : 'table'
    const columns = (await this.read(`SELECT COLNAME, TYPESCHEMA, TYPENAME, LENGTH, SCALE, CODEPAGE, TYPESTRINGUNITS, STRINGUNITSLENGTH, NULLS, "DEFAULT", IDENTITY, GENERATED, TEXT, REMARKS FROM SYSCAT.COLUMNS WHERE TABSCHEMA = ${s} AND TABNAME = ${t} ORDER BY COLNO`))
      .map(([name, typeSchema, type, length, scale, page, units, size, nullable, value, identity, generated, computed, comment]): TableColumn => {
        const its = db2Type({ schema: typeSchema!, name: type!, length: length!, scale: scale!, page: page!, units: units!, size: size! })
        return {
          name: name!, type: its, kind: db2Kind(its), nullable: nullable === 'Y', primaryKey: false, comment: comment ?? '',
          default: computed ? computed.replace(/^AS\s*/i, '') : value ?? null, autoIncrement: identity === 'Y', generated: generated === 'A',
        }
      })
    const indexes = new Map<string, TableIndex>()
    for (const [name, rule, column] of await this.read(
      `SELECT I.INDNAME, I.UNIQUERULE, C.COLNAME FROM SYSCAT.INDEXES I JOIN SYSCAT.INDEXCOLUSE C ON C.INDSCHEMA = I.INDSCHEMA AND C.INDNAME = I.INDNAME
       WHERE I.TABSCHEMA = ${s} AND I.TABNAME = ${t} AND C.COLORDER <> 'I' AND I.INDEXTYPE NOT LIKE 'X%' ORDER BY CASE I.UNIQUERULE WHEN 'P' THEN 0 ELSE 1 END, I.INDNAME, C.COLSEQ`,
    )) {
      const index = indexes.get(name!) ?? { name: name!, columns: [], unique: rule !== 'D', primary: rule === 'P', method: 'btree' }
      index.columns.push(column!)
      indexes.set(name!, index)
    }
    // A unique rule of the table has an index of the same name, which only goes with the rule.
    const rules = new Set((await this.read(`SELECT CONSTNAME FROM SYSCAT.TABCONST WHERE TABSCHEMA = ${s} AND TABNAME = ${t} AND TYPE = 'U'`)).map((r) => r[0]!))
    for (const index of indexes.values()) if (rules.has(index.name)) index.constraint = true
    const keys = new Map<string, ForeignKey>()
    for (const [name, column, refSchema, refTable, refColumn, onUpdate, onDelete] of await this.read(`${KEYS} WHERE R.TABSCHEMA = ${s} AND R.TABNAME = ${t} ORDER BY R.CONSTNAME, A.COLSEQ`)) {
      const key = keys.get(name!) ?? { name: name!, columns: [], refSchema: refSchema!, refTable: refTable!, refColumns: [], onUpdate: RULES[onUpdate!] ?? '', onDelete: RULES[onDelete!] ?? '' }
      key.columns.push(column!)
      key.refColumns.push(refColumn!)
      keys.set(name!, key)
    }
    const checks = await this.read(`SELECT CONSTNAME, TEXT FROM SYSCAT.CHECKS WHERE TABSCHEMA = ${s} AND TABNAME = ${t} AND TYPE = 'C' ORDER BY CONSTNAME`)
    const incoming = await this.read(`${KEYS} WHERE R.REFTABSCHEMA = ${s} AND R.REFTABNAME = ${t} ORDER BY R.TABSCHEMA, R.TABNAME, R.CONSTNAME, A.COLSEQ`)
    const all = [...indexes.values()]
    const primary = all.find((i) => i.primary)
    for (const c of columns) c.primaryKey = primary?.columns.includes(c.name) ?? false
    const sure = primary ?? all.find((i) => i.unique && i.columns.every((name) => columns.find((c) => c.name === name)?.nullable === false))
    return {
      schema, name: table, kind, columns, indexes: all, foreignKeys: [...keys.values()], checks: checks.map(([name, body]) => ({ name: name!, sql: body! })),
      referencedBy: incomingKeys(incoming.map((r) => [r[0]!, r[7]!, r[8]!, r[1]!, r[4]!])), rowKey: kind === 'table' ? (sure?.columns ?? []) : [],
    }
  }

  async diagram(schema: string): Promise<Diagram> {
    const s = literal(schema, 'text', 'db2')
    const columns = await this.read(`SELECT C.TABNAME, C.COLNAME, C.TYPESCHEMA, C.TYPENAME, C.LENGTH, C.SCALE, C.CODEPAGE, C.TYPESTRINGUNITS, C.STRINGUNITSLENGTH, C.KEYSEQ FROM SYSCAT.COLUMNS C JOIN SYSCAT.TABLES T ON T.TABSCHEMA = C.TABSCHEMA AND T.TABNAME = C.TABNAME AND T.TYPE = 'T' WHERE C.TABSCHEMA = ${s} ORDER BY C.TABNAME, C.COLNO`)
    return diagramOf(
      columns.map(([table, name, typeSchema, type, length, scale, page, units, size, key]) => [table!, name!, db2Type({ schema: typeSchema!, name: type!, length: length!, scale: scale!, page: page!, units: units!, size: size! }), key === null ? '0' : '1']),
      (await this.read(`${KEYS} WHERE R.TABSCHEMA = ${s} AND R.REFTABSCHEMA = ${s} ORDER BY R.TABNAME, R.CONSTNAME, A.COLSEQ`)).map((r) => [r[0]!, r[8]!, r[1]!, r[3]!, r[4]!]),
    )
  }

  async columnNames(schema: string): Promise<Record<string, string[]>> {
    const out: Record<string, string[]> = Object.create(null)
    for (const [table, name] of await this.read(`SELECT TABNAME, COLNAME FROM SYSCAT.COLUMNS WHERE TABSCHEMA = ${literal(schema, 'text', 'db2')} ORDER BY TABNAME, COLNO`)) (out[table!] ??= []).push(name!)
    return { ...out }
  }

  async definition(schema: string, { name, kind, signature }: Pick<DbObject, 'name' | 'kind' | 'signature' | 'table'>): Promise<string> {
    const [s, n] = [literal(schema, 'text', 'db2'), literal(name, 'text', 'db2')]
    const gone = (): DbError => new DbError(`${name} no longer exists, or you may not see how it is made.`, { code: 'NOT_FOUND' })
    if (kind === 'table') {
      const detail = await this.describeTable(schema, name)
      const [about] = await this.read(`SELECT REMARKS FROM SYSCAT.TABLES WHERE TABSCHEMA = ${s} AND TABNAME = ${n}`)
      const lines = createTableSql(schema, draftFrom(detail, 'db2', about?.[0] ?? ''), 'db2')
      if (about?.[0]) lines.push(`COMMENT ON TABLE ${qualified(schema, name, 'db2')} IS ${literal(about[0], 'text', 'db2')}`)
      return lines.join(';\n\n')
    }
    let row: Row | undefined
    if (kind === 'view' || kind === 'materialized view') [row] = await this.read(`SELECT TEXT FROM SYSCAT.VIEWS WHERE VIEWSCHEMA = ${s} AND VIEWNAME = ${n}`)
    else if (kind === 'trigger') [row] = await this.read(`SELECT TEXT FROM SYSCAT.TRIGGERS WHERE TRIGSCHEMA = ${s} AND TRIGNAME = ${n}`)
    else {
      const all = (await this.routines(schema, name)).filter((r) => r.kind === kind)
      const one = all.find((r) => r.signature === signature) ?? all[0]
      if (!one) throw gone()
      ;[row] = await this.read(`SELECT TEXT FROM SYSCAT.ROUTINES WHERE ROUTINESCHEMA = ${s} AND SPECIFICNAME = ${literal(one.id, 'text', 'db2')}`)
      if (row && !row[0]) throw new DbError(`${name} is written in another language than SQL, so Db2 does not have its text.`, { code: 'NOT_FOUND' })
    }
    const text = row?.[0]?.trim()
    if (!text) throw gone()
    // The text is kept as it was typed, so its name may stand there without the schema.
    return text.replace(/^(CREATE\s+(?:OR\s+REPLACE\s+)?(?:PROCEDURE|FUNCTION|TRIGGER|VIEW|TABLE|SUMMARY\s+TABLE)\s+)(?:"(?:[^"]|"")+"|[^\s.("]+)(?:\s*\.\s*(?:"(?:[^"]|"")+"|[^\s("]+))?/i, (_all, start: string) => `${start}${qualified(schema, name, 'db2')}`)
  }

  async processes(): Promise<ServerProcess[]> {
    const rows = await this.read(
      `SELECT C.APPLICATION_HANDLE, C.SESSION_AUTH_ID, COALESCE(C.CLIENT_HOSTNAME, C.CLIENT_IPADDR), COALESCE(NULLIF(C.CLIENT_APPLNAME, ''), C.APPLICATION_NAME), U.WORKLOAD_OCCURRENCE_STATE, U.UOW_START_TIME, U.UOW_STOP_TIME,
        TIMESTAMPDIFF(2, CHAR(CURRENT TIMESTAMP - COALESCE(A.LOCAL_START_TIME, U.UOW_STOP_TIME, U.UOW_START_TIME, C.CONNECTION_START_TIME))), CAST(SUBSTR(A.STMT_TEXT, 1, 8000) AS VARCHAR(32000))
       FROM TABLE(SYSPROC.MON_GET_CONNECTION(CAST(NULL AS BIGINT), -1)) C
       LEFT JOIN TABLE(SYSPROC.MON_GET_UNIT_OF_WORK(CAST(NULL AS BIGINT), -1)) U ON U.APPLICATION_HANDLE = C.APPLICATION_HANDLE
       LEFT JOIN TABLE(SYSPROC.MON_GET_ACTIVITY(CAST(NULL AS BIGINT), -1)) A ON A.APPLICATION_HANDLE = C.APPLICATION_HANDLE AND A.NESTING_LEVEL = 0
       WHERE C.APPLICATION_HANDLE <> SYSPROC.MON_GET_APPLICATION_HANDLE() ORDER BY C.APPLICATION_HANDLE`,
    )
    const waits = await this.read(`SELECT DISTINCT REQ_APPLICATION_HANDLE, HLD_APPLICATION_HANDLE FROM SYSIBMADM.MON_LOCKWAITS`).catch(() => [])
    const all = new Map<string, ServerProcess>()
    for (const [id, user, host, app, state, began, ended, seconds, sql] of rows) {
      if (all.has(id!)) continue
      const blockedBy = waits.filter((w) => w[0] === id && w[1]).map((w) => w[1]!)
      const busy = Boolean(sql) || state === 'UOWEXEC'
      all.set(id!, { id: id!, user: user?.trim() ?? '', from: host ?? '', app: app ?? '', database: this.options.profile.database.trim().toUpperCase(), state: busy ? 'running' : began && !ended ? 'transaction' : 'idle', detail: blockedBy.length ? 'Waiting for a lock' : '', seconds: Math.max(0, Number(seconds ?? 0)), sql: sql ?? '', blockedBy })
    }
    return [...all.values()]
  }

  async stopProcess(now: ServerProcess, what: 'query' | 'connection'): Promise<void> {
    const id = String(now.id)
    if (!/^\d+$/.test(id)) throw new DbError('This connection cannot be stopped.')
    if (what === 'connection') { await this.read(`CALL SYSPROC.ADMIN_CMD('FORCE APPLICATION (${id})')`); return }
    const [work] = await this.read(`SELECT UOW_ID, ACTIVITY_ID FROM TABLE(SYSPROC.MON_GET_ACTIVITY(${id}, -1)) WHERE NESTING_LEVEL = 0 FETCH FIRST 1 ROW ONLY`)
    if (!work) throw new DbError('This connection is not running anything any more.')
    await this.read(`CALL SYSPROC.WLM_CANCEL_ACTIVITY(${id}, ${work[0]}, ${work[1]})`)
  }
}

/** Columns: key, column, schema and table and column it points to, rule for changes and for deletes, and the schema and table that it belongs to. */
const KEYS = `SELECT R.CONSTNAME, A.COLNAME, RTRIM(R.REFTABSCHEMA), R.REFTABNAME, B.COLNAME, R.UPDATERULE, R.DELETERULE, RTRIM(R.TABSCHEMA), R.TABNAME FROM SYSCAT.REFERENCES R
  JOIN SYSCAT.KEYCOLUSE A ON A.CONSTNAME = R.CONSTNAME AND A.TABSCHEMA = R.TABSCHEMA AND A.TABNAME = R.TABNAME
  JOIN SYSCAT.KEYCOLUSE B ON B.CONSTNAME = R.REFKEYNAME AND B.TABSCHEMA = R.REFTABSCHEMA AND B.TABNAME = R.REFTABNAME AND B.COLSEQ = A.COLSEQ`

/** A large value comes in parts. */
async function whole(value: unknown): Promise<unknown> {
  if (!value || typeof value !== 'object' || !('stream' in value)) return value
  const parts: (string | Uint8Array)[] = []
  let size = 0
  for await (const part of (value as { stream(): AsyncIterable<string | Uint8Array> }).stream()) {
    // The rest is read past, because the next row comes after it.
    if (size < MAX_RESULT_CHARS) parts.push(part)
    size += part.length
  }
  return (value as unknown as { kind: string }).kind === 'text-lob' ? parts.join('') : Buffer.concat(parts as Uint8Array[])
}
