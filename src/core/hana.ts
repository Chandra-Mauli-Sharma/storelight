import { randomUUID } from 'node:crypto'
import { connect as tcp } from 'node:net'
import type { Duplex } from 'node:stream'
import { connect as tlsConnect } from 'node:tls'
import type { Client, Column, Cursor, Large, ServerFailure } from 'hdb'
import type { Diagram } from '../shared/diagram'
import { fromCesu, hanaDefault, hanaKind, hanaType, plainDecimal, shapeText } from '../shared/hana'
import { judge, literal, qualified, tokenize } from '../shared/sql'
import type { Cell, DbObject, ForeignKey, ObjectKind, ResultColumn, ResultSet, ServerInfo, ServerProcess, TableColumn, TableDetail, TableIndex } from '../shared/types'
import { cellSize, clip, diagramOf, emptyResult, incomingKeys, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { DbError } from './errors'
import { tlsOptions } from './tls'

type Row = (string | null)[]
const PAGE = 1000

/** The numbers that the protocol gives to types. */
const TYPES: Record<number, string> = {
  1: 'TINYINT', 2: 'SMALLINT', 3: 'INTEGER', 4: 'BIGINT', 5: 'DECIMAL', 6: 'REAL', 7: 'DOUBLE', 8: 'CHAR', 9: 'VARCHAR', 10: 'NCHAR', 11: 'NVARCHAR', 12: 'BINARY', 13: 'VARBINARY', 14: 'DATE', 15: 'TIME', 16: 'TIMESTAMP',
  25: 'CLOB', 26: 'NCLOB', 27: 'BLOB', 28: 'BOOLEAN', 29: 'VARCHAR', 30: 'NVARCHAR', 31: 'BLOB', 32: 'NCLOB', 33: 'VARBINARY', 35: 'VARCHAR', 51: 'TEXT', 52: 'SHORTTEXT', 53: 'BINTEXT', 55: 'ALPHANUM', 61: 'TIMESTAMP', 62: 'SECONDDATE', 63: 'DATE', 64: 'TIME',
  71: 'BLOB', 72: 'CLOB', 73: 'NCLOB', 74: 'ST_GEOMETRY', 75: 'ST_POINT', 76: 'DECIMAL', 81: 'DECIMAL', 82: 'DECIMAL', 96: 'REAL_VECTOR',
}
/** Text that comes in the form that the server keeps it in. */
const CESU = new Set([26, 32, 51, 53, 73])

export function columnOf(c: Column): ResultColumn {
  const name = TYPES[c.dataType] ?? `TYPE_${c.dataType}`
  const type = name === 'DECIMAL' ? (c.fraction > 100 || c.length > 38 ? name : `DECIMAL(${c.length},${c.fraction})`) : name
  return { name: c.columnDisplayName || c.columnName, type, kind: hanaKind(name) }
}

export function hanaCell(value: unknown, type: number): string | null {
  if (value === null || value === undefined) return null
  if (Buffer.isBuffer(value)) {
    if (type === 74 || type === 75) return shapeText(value) ?? `0x${value.toString('hex')}`
    if (CESU.has(type)) return fromCesu(value)
    return type === 25 || type === 72 ? value.toString('utf8') : `0x${value.toString('hex')}`
  }
  // It has seven digits after the second, and the driver makes nine of them.
  if ((type === 61 || type === 16) && typeof value === 'string') return value.replace(/\.?0+$/, (zeros) => (value.includes('.') ? '' : zeros))
  if (type === 6 && typeof value === 'number') return String(Number(value.toPrecision(7)))
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?e[+-]?\d+$/i.test(value) && (type === 5 || type === 76 || type === 81 || type === 82)) return plainDecimal(value)
  return Array.isArray(value) ? JSON.stringify(value) : String(value)
}

const PLAIN: Record<number, [string, string]> = {
  10: ['The user name or password is wrong.', 'AUTHENTICATION_FAILED'],
  414: ['The password of this user has to be changed first, for example with hdbsql or in the cockpit.', 'PASSWORD_EXPIRED'],
  415: ['This user is not active any more.', 'ACCOUNT_LOCKED'],
  416: ['This user is locked, after a wrong password was given too often. Someone who manages the database can unlock it.', 'ACCOUNT_LOCKED'],
  139: ['Cancelled.', 'CANCELLED'],
}

export function readHanaError(error: unknown, sql = '', limit = 0): Error {
  if (error instanceof DbError || !(error instanceof Error)) return error instanceof Error ? error : new DbError(String(error))
  const { code, message } = error as ServerFailure
  if (code === 'EHDBCLOSE' || /^(?:ECONNRESET|EPIPE)$/.test(String(code)) || message === 'Connection closed by server') return new DbError('The connection to the server was lost.', { code: 'CONNECTION_LOST' })
  if (typeof code !== 'number') return error
  if (code === 613 && limit) return new DbError(`Stopped, because it took longer than the limit of ${limit / 1000} seconds for this connection.`, { code: 'TIMEOUT' })
  if (PLAIN[code]) return new DbError(PLAIN[code][0], { code: PLAIN[code][1] })
  const place = /:? line (\d+) col (\d+) \(at pos \d+\)\s*$/.exec(message)
  const near = /\s*\(at pos (\d+)\)\s*$/.exec(message)
  const position = !sql ? undefined : place ? sql.split('\n').slice(0, Number(place[1]) - 1).reduce((n, l) => n + l.length + 1, 0) + Number(place[2]) - 1 : near ? Number(near[1]) : undefined
  return new DbError(message.slice(0, (place ?? near)?.index), { code: String(code), ...(position !== undefined && position >= 0 && position <= sql.length ? { position } : {}) })
}

/** Whether the server speaks TLS on this port. A plain one does not know the greeting and says nothing useful. */
export async function speaksTls(open: () => Promise<Duplex>, wait: number): Promise<boolean> {
  const plain = await open()
  return new Promise((resolve) => {
    const socket = tlsConnect({ socket: plain as never, rejectUnauthorized: false })
    const done = (yes: boolean): void => { clearTimeout(timer); socket.destroy(); plain.destroy(); resolve(yes) }
    const timer = setTimeout(() => done(false), wait)
    socket.once('secureConnect', () => done(true))
    socket.once('error', () => done(false))
    socket.once('close', () => done(false))
  })
}

async function dialServer({ profile, secrets, dial }: OpenOptions): Promise<{ client: Client; encrypted: boolean }> {
  const host = profile.host.replace(/^\[|\]$/g, '')
  const tls = await tlsOptions(profile)
  const socket = (to?: { host: string; port: number }): Promise<Duplex> => dial ? dial(to) : new Promise((resolve, reject) => {
    const s = tcp({ host: to?.host ?? host, port: to?.port ?? profile.port }, () => { s.removeListener('error', reject); resolve(s) })
    s.setNoDelay(true).setKeepAlive(true, 60_000)
    s.once('error', reject)
  })
  const safe = tls && (profile.tls.mode !== 'prefer' || (await speaksTls(socket, Math.min(4000, profile.connectTimeoutMs)))) ? tls : null
  const tenant = profile.database.trim()
  // Read only when needed, because Node warns about old code in it, which would show in the command line tool.
  const { default: hdb } = await import('hdb')
  const client = hdb.createClient({
    host, port: profile.port, user: profile.user, password: secrets.password ?? '', dataFormatSupport: 8, initializationTimeout: profile.connectTimeoutMs, 'SESSIONVARIABLE:APPLICATION': 'Storelight', ...(tenant ? { databaseName: tenant } : {}),
  })
  let last: Duplex | null = null
  client._connection._connectFn = (options, done) => {
    // The server for the tenants sends us on to the one that has this database.
    const { host: there, port } = options as { host: string; port: number }
    void (async () => {
      const plain = await socket(there === host && port === profile.port ? undefined : { host: there, port })
      last = plain
      if (!safe) return plain
      return new Promise<Duplex>((resolve, reject) => {
        const wrapped = tlsConnect({ ...safe, socket: plain as never, ...(/^[\d.:]+$/.test(there) ? {} : { servername: safe.servername ?? there }) }, () => { wrapped.removeListener('error', reject); resolve(wrapped) })
        last = wrapped
        wrapped.once('error', reject)
      })
    })().then((s) => done(null, s), (e: Error) => done(e))
  }
  let late: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      new Promise<void>((resolve, reject) => client.connect((error) => (error ? reject(error) : resolve()))),
      new Promise<never>((_, reject) => { late = setTimeout(() => { last?.destroy(); reject(new DbError('The server did not answer in time. It may be behind a VPN or a firewall.', { code: 'ETIMEDOUT' })) }, profile.connectTimeoutMs) }),
    ])
    return { client, encrypted: safe !== null }
  } catch (error) {
    client.on('error', () => {})
    try { client.destroy() } catch { /* It never opened. */ }
    ;(last as Duplex | null)?.destroy()
    throw error
  } finally {
    clearTimeout(late)
  }
}

const isCursor = (x: unknown): x is Cursor => typeof x === 'object' && x !== null && Array.isArray((x as Cursor).metadata)
const isLarge = (x: unknown): x is Large => typeof x === 'object' && x !== null && typeof (x as Large).read === 'function'
const OWN = /^_SYS_/
/** Schemas of the server itself, which are of little use to most. */
const SYSTEM = (name: string): boolean => OWN.test(name) || /^(?:SYS|SYSTEM|HANA_XS_BASE|UIS|SAP_\w+)$/.test(name)

export class HanaSession implements DbSession {
  private closed = false
  private open = false
  private running = false
  private cancelRequested = false
  private readonlyNow = false
  readonly transactionFailed = false

  private constructor(private readonly client: Client, private readonly options: OpenOptions, private readonly encrypted: boolean, private readonly limit: number) {
    client.on('error', () => { this.closed = true })
    client.on('close', () => { this.closed = true })
  }

  static async open(options: OpenOptions): Promise<HanaSession> {
    const { profile } = options
    try {
      const { client, encrypted } = await dialServer(options)
      const session = new HanaSession(client, options, encrypted, profile.statementTimeoutMs)
      if (session.limit > 0) await session.read(`SET 'STATEMENT_TIMEOUT' = '${Math.max(1, Math.ceil(session.limit / 1000))}'`)
      // The server itself refuses changes then, until it is told otherwise.
      if (profile.readOnly) await session.readOnly(true)
      return session
    } catch (error) {
      // The driver collects what went wrong with each host that it was given, which is one here.
      const failed = error as ServerFailure
      const inner = failed.code === 'EHDBOPENCONN' ? new Error(failed.message.replace(/^Could not connect to any host:\s*\[ .*?:\d+ - /, '').replace(/ \]$/, '')) : failed
      const network = /\b(E[A-Z]{4,}|CERT_\w+)\b/.exec(inner.message)
      if (/initialization reply/i.test(inner.message)) throw new DbError(`${profile.host}:${profile.port} did not answer as a SAP HANA server.`, { code: 'NOT_HANA', hint: tlsWanted(profile.tls.mode) })
      throw readHanaError(network && !(inner as ServerFailure).code ? Object.assign(inner, { code: network[1] }) : inner)
    }
  }

  get alive(): boolean { return !this.closed && this.client.readyState === 'connected' }
  get inTransaction(): boolean { return this.open }

  private async readOnly(on: boolean): Promise<void> {
    if (this.readonlyNow === on) return
    await this.read(`SET TRANSACTION READ ${on ? 'ONLY' : 'WRITE'}`)
    this.readonlyNow = on
  }

  private ask(sql: string): Promise<unknown[]> {
    // What a procedure gives back in place of a question mark is only told to a prepared statement.
    if (/^\s*CALL\b/i.test(sql) && tokenize(sql, 'hana').some((t) => t.text === '?')) {
      return new Promise((resolve, reject) => this.client.prepare(sql, (error, statement) => {
        if (error) return reject(error)
        statement.execute({}, { rowsAsArray: true }, (failed, ...answers) => { statement.drop(() => {}); if (failed) reject(failed); else resolve(answers) })
      }))
    }
    return new Promise((resolve, reject) => this.client.execute(sql, { rowsAsArray: true }, (error, ...answers) => (error ? reject(error) : resolve(answers))))
  }

  /** Sends one statement, and hands its rows to `take` until that says it has enough. The answer is how many rows were changed. */
  private async send(sql: string, take: (part: { columns?: Column[]; rows?: Row[] }) => boolean | Promise<boolean>, first = PAGE): Promise<number | null> {
    if (!this.alive) throw new DbError('The connection to the server was lost.', { code: 'CONNECTION_LOST' })
    if (this.running) throw new DbError('This tab is already running a statement.', { code: 'BUSY' })
    this.running = true
    this.cancelRequested = false
    try {
      const answers = await this.ask(sql)
      const cursors = answers.filter(isCursor)
      try {
        for (const cursor of cursors) {
          const types = cursor.metadata.map((c) => c.dataType)
          if (!(await take({ columns: cursor.metadata }))) continue
          cursor.setFetchSize(Math.min(first, PAGE))
          const stream = cursor.createArrayStream()
          for await (const part of stream) {
            const rows: Row[] = []
            for (const row of part) rows.push(await Promise.all(row.map(async (v: unknown, i: number) => hanaCell(isLarge(v) ? await whole(v) : v, types[i]!))))
            if (!(await take({ rows }))) break
          }
        }
      } finally {
        for (const cursor of cursors) if (!cursor.closed) await new Promise<void>((done) => cursor.close(() => done()))
      }
      // The values that a procedure gives back come before its results.
      const [given] = answers
      if (given && typeof given === 'object' && !isCursor(given) && Object.keys(given).length) {
        const names = Object.keys(given)
        await take({ columns: names.map((name) => ({ columnName: name, columnDisplayName: name, dataType: 30, fraction: 0, length: 0 })) })
        await take({ rows: [Object.values(given).map((v) => (v === null || v === undefined ? null : Buffer.isBuffer(v) ? `0x${v.toString('hex')}` : plainDecimal(String(v))))] })
      }
      return typeof given === 'number' ? given : null
    } catch (error) {
      if (this.cancelRequested) throw new DbError('Cancelled.', { code: 'CANCELLED' })
      // It has this problem with the answer only, after the server did the work.
      if (/^EXPLAIN\s+PLAN\b/i.test(sql) && /FunctionCode/i.test((error as Error).message)) return null
      throw readHanaError(error, sql, this.limit)
    } finally {
      this.running = false
    }
  }

  private async read(sql: string): Promise<Row[]> {
    const rows: Row[] = []
    let sets = 0
    await this.send(sql, (part) => { if (part.columns) return ++sets === 1; rows.push(...part.rows!); return true })
    return rows
  }

  private async end(how: 'COMMIT' | 'ROLLBACK'): Promise<void> {
    try { await this.send(how, () => false) } finally {
      this.open = false
      this.client.setAutoCommit(true)
      if (this.alive && !this.options.profile.readOnly) await this.readOnly(false)
    }
  }

  private begin(): void {
    this.open = true
    this.client.setAutoCommit(false)
  }

  async execute(sql: string, { maxRows, readOnly }: ExecuteOptions): Promise<ResultSet[]> {
    const done = emptyResult(sql)
    // It has no word for this. A transaction starts with the first change once changes are not saved by themselves.
    if (/^(?:BEGIN|START TRANSACTION)\b/i.test(sql) && !/;/.test(sql)) { this.begin(); return [done] }
    if (/^(?:COMMIT|ROLLBACK)(?:\s+WORK)?$/i.test(sql.trim())) { await this.end(/^c/i.test(sql.trim()) ? 'COMMIT' : 'ROLLBACK'); return [done] }
    if (readOnly && !this.open && !this.readonlyNow) {
      await this.readOnly(true)
      try { return await this.execute(sql, { maxRows }) } finally { if (this.alive) await this.readOnly(false) }
    }
    const plan = /^EXPLAIN (?!PLAN\b)/.exec(sql)
    if (plan) return this.explain(sql.slice(plan[0].length), maxRows)
    const { verb, effect } = judge(sql, 'hana')
    const started = performance.now()
    const sets: ResultSet[] = []
    let size = 0
    const changed = await this.send(sql, ({ columns, rows }) => {
      if (columns) { sets.push({ ...emptyResult(sql), columns: columns.map(columnOf) }); return true }
      const set = sets.at(-1)!
      for (const row of rows!) {
        if (set.rows.length >= maxRows || size > MAX_RESULT_CHARS) { set.truncated = true; return false }
        const cells = row.map(clip)
        for (const cell of cells) size += cellSize(cell)
        set.rows.push(cells)
      }
      return true
    }, maxRows + 1)
    // A change of the tables saves everything before it.
    if (effect === 'schema' && this.open) { this.open = false; this.client.setAutoCommit(true) }
    if (!sets.length) sets.push({ ...done, affected: effect === 'write' && verb !== 'DO' ? (changed ?? 0) : null })
    for (const set of sets) set.durationMs = performance.now() - started
    return sets
  }

  /** The plan is written to a table that everyone shares, under a name of its own, and taken out again. */
  private async explain(sql: string, maxRows: number): Promise<ResultSet[]> {
    const name = `storelight-${randomUUID()}`
    const wasReadOnly = this.readonlyNow
    // Only this table is written to, and nothing of the statement itself runs.
    if (wasReadOnly) await this.readOnly(false)
    try {
      await this.send(`EXPLAIN PLAN SET STATEMENT_NAME = '${name}' FOR ${sql}`, () => false).catch((error: unknown) => {
        if (error instanceof DbError && error.info.position !== undefined) error.info.position = Math.max(0, error.info.position - `EXPLAIN PLAN SET STATEMENT_NAME = '${name}' FOR `.length)
        throw error
      })
      return await this.execute(`SELECT OPERATOR_ID, PARENT_OPERATOR_ID, OPERATOR_NAME, OPERATOR_DETAILS, EXECUTION_ENGINE, TABLE_NAME, TABLE_SIZE, OUTPUT_SIZE, SUBTREE_COST FROM EXPLAIN_PLAN_TABLE WHERE STATEMENT_NAME = '${name}' ORDER BY OPERATOR_ID`, { maxRows })
    } finally {
      if (this.alive) await this.read(`DELETE FROM EXPLAIN_PLAN_TABLE WHERE STATEMENT_NAME = '${name}'`).catch(() => {})
      if (wasReadOnly && this.alive) await this.readOnly(true)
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
          await sink.columns(columns.map(columnOf))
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

  /** A statement can only be stopped from another connection. */
  async cancel(): Promise<void> {
    if (!this.running) return
    this.cancelRequested = true
    const id = this.client._connection.connectOptions.connectionId
    try {
      const { client } = await dialServer(this.options)
      client.on('error', () => {})
      await new Promise<void>((resolve) => client.execute(`ALTER SYSTEM CANCEL WORK IN SESSION '${id}'`, { rowsAsArray: true }, () => resolve()))
      client.end()
    } catch { /* The connection is closed below. */ }
    // Without the right to do that, giving up the connection is what is left.
    setTimeout(() => { if (this.running && this.cancelRequested) { this.closed = true; this.client.destroy() } }, 3000).unref()
  }

  useDatabase(): Promise<void> { return Promise.resolve() }

  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true
      // What was not saved is taken back by the server.
      if (this.running) this.client.destroy()
      else this.client.end()
    }
    return Promise.resolve()
  }

  async serverInfo(): Promise<ServerInfo> {
    const [about] = await this.read('SELECT VERSION, DATABASE_NAME, CURRENT_SCHEMA FROM SYS.M_DATABASE')
    const schemas = (await this.read(`SELECT SCHEMA_NAME FROM SYS.SCHEMAS WHERE HAS_PRIVILEGES = 'TRUE' ORDER BY SCHEMA_NAME`)).map((r) => r[0]!)
    const [version, name, own] = about!
    const user = schemas.filter((s) => s !== own)
    return {
      version: version!, flavor: 'SAP HANA', encrypted: this.encrypted, database: name!, databases: [name!],
      schemas: [own!, ...user.filter((s) => !SYSTEM(s)), ...user.filter((s) => SYSTEM(s) && !OWN.test(s)), ...user.filter((s) => /^_SYS_(?:BIC?|REPO|STATISTICS)$/.test(s))],
    }
  }

  async listObjects(schema: string): Promise<DbObject[]> {
    const s = literal(schema, 'text', 'hana')
    // Someone who may read a table may not always see how large it is.
    const sizes = new Map((await this.read(`SELECT TABLE_NAME, RECORD_COUNT, TABLE_SIZE FROM SYS.M_TABLES WHERE SCHEMA_NAME = ${s}`).catch(() => [])).map((r) => [r[0]!, r]))
    const out: DbObject[] = []
    for (const [name] of await this.read(`SELECT TABLE_NAME FROM SYS.TABLES WHERE SCHEMA_NAME = ${s} AND IS_USER_DEFINED_TYPE = 'FALSE' AND TABLE_NAME NOT LIKE '#%' ORDER BY TABLE_NAME`)) {
      const size = sizes.get(name!)
      out.push({ name: name!, kind: 'table', rowEstimate: size?.[1] ? Number(size[1]) : null, sizeBytes: size?.[2] ? Number(size[2]) : null })
    }
    for (const [name] of await this.read(`SELECT VIEW_NAME FROM SYS.VIEWS WHERE SCHEMA_NAME = ${s} ORDER BY VIEW_NAME`)) out.push({ name: name!, kind: 'view', rowEstimate: null, sizeBytes: null })
    out.sort((a, b) => (a.name < b.name ? -1 : 1))
    const words = (rows: Row[]): Map<string, string> => {
      const all = new Map<string, string[]>()
      for (const [routine, name, type, way] of rows) all.set(routine!, [...(all.get(routine!) ?? []), `${way === 'IN' ? '' : `${way} `}${name} ${type === 'TABLE_TYPE' ? 'TABLE' : type}`])
      return new Map([...all].map(([k, v]) => [k, v.join(', ')]))
    }
    const given = words(await this.read(`SELECT PROCEDURE_NAME, PARAMETER_NAME, DATA_TYPE_NAME, PARAMETER_TYPE FROM SYS.PROCEDURE_PARAMETERS WHERE SCHEMA_NAME = ${s} ORDER BY PROCEDURE_NAME, POSITION`))
    for (const [name] of await this.read(`SELECT PROCEDURE_NAME FROM SYS.PROCEDURES WHERE SCHEMA_NAME = ${s} ORDER BY PROCEDURE_NAME`)) out.push({ name: name!, kind: 'procedure', rowEstimate: null, sizeBytes: null, signature: given.get(name!) ?? '' })
    const taken = words(await this.read(`SELECT FUNCTION_NAME, PARAMETER_NAME, DATA_TYPE_NAME, PARAMETER_TYPE FROM SYS.FUNCTION_PARAMETERS WHERE SCHEMA_NAME = ${s} AND PARAMETER_TYPE = 'IN' ORDER BY FUNCTION_NAME, POSITION`))
    for (const [name, use] of await this.read(`SELECT FUNCTION_NAME, FUNCTION_USAGE_TYPE FROM SYS.FUNCTIONS WHERE SCHEMA_NAME = ${s} ORDER BY FUNCTION_NAME`)) out.push({ name: name!, kind: 'function', rowEstimate: null, sizeBytes: null, signature: taken.get(name!) ?? '', ...(use === 'TABLE' ? { rows: true } : {}) })
    // It checks some foreign keys with triggers of its own.
    for (const [name, table] of await this.read(`SELECT TRIGGER_NAME, SUBJECT_TABLE_NAME FROM SYS.TRIGGERS WHERE SCHEMA_NAME = ${s} AND TRIGGER_NAME NOT LIKE '!_SYS!_%' ESCAPE '!' ORDER BY TRIGGER_NAME`)) out.push({ name: name!, kind: 'trigger', rowEstimate: null, sizeBytes: null, table: table ?? '' })
    return out
  }

  /** The statement that makes a thing, as the server writes it. */
  private async source(schema: string, name: string): Promise<string | null> {
    const [row] = await this.read(`CALL SYS.GET_OBJECT_DEFINITION(${literal(schema, 'text', 'hana')}, ${literal(name, 'text', 'hana')})`)
    return row?.[4]?.trim() ?? null
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const [s, t] = [literal(schema, 'text', 'hana'), literal(table, 'text', 'hana')]
    const [found] = await this.read(`SELECT 'table' AS KIND FROM SYS.TABLES WHERE SCHEMA_NAME = ${s} AND TABLE_NAME = ${t} UNION ALL SELECT 'view' FROM SYS.VIEWS WHERE SCHEMA_NAME = ${s} AND VIEW_NAME = ${t}`)
    if (!found) throw new DbError(`${schema}.${table} no longer exists.`, { code: 'NOT_FOUND' })
    const kind = found[0] as ObjectKind
    const systems = new Map((await this.read(`SELECT COLUMN_NAME, SRS_ID FROM SYS.ST_GEOMETRY_COLUMNS WHERE SCHEMA_NAME = ${s} AND TABLE_NAME = ${t}`).catch(() => [])).map((r) => [r[0]!, r[1]]))
    const rows = kind === 'table'
      ? await this.read(`SELECT COLUMN_NAME, DATA_TYPE_NAME, LENGTH, SCALE, IS_NULLABLE, DEFAULT_VALUE, GENERATION_TYPE, GENERATED_ALWAYS_AS, COMMENTS FROM SYS.TABLE_COLUMNS WHERE SCHEMA_NAME = ${s} AND TABLE_NAME = ${t} ORDER BY POSITION`)
      : await this.read(`SELECT COLUMN_NAME, DATA_TYPE_NAME, LENGTH, SCALE, IS_NULLABLE, NULL AS A, NULL AS B, NULL AS C, COMMENTS FROM SYS.VIEW_COLUMNS WHERE SCHEMA_NAME = ${s} AND VIEW_NAME = ${t} ORDER BY POSITION`)
    // Whether a default such as CURRENT_USER is a word or a text is only told by the statement.
    const source = rows.some((r) => r[5] && /^[A-Z_]{4,}$/.test(r[5]) && hanaKind(r[1]!) === 'text') ? await this.source(schema, table).catch(() => null) : null
    const columns = rows.map(([name, type, length, scale, nullable, value, identity, computed, comment]): TableColumn => {
      const its = hanaKind(type!)
      return {
        name: name!, type: hanaType(type!, length!, scale!, systems.get(name!) ?? null), kind: its, nullable: nullable === 'TRUE', primaryKey: false, comment: comment ?? '',
        default: computed ? computed : hanaDefault(value!, { name: name!, kind: its }, source ?? '') || null, autoIncrement: /IDENTITY/.test(identity ?? ''), generated: Boolean(computed) || identity === 'ALWAYS AS IDENTITY',
      }
    })
    const indexes = new Map<string, TableIndex>()
    for (const [name, method, constraint, column] of await this.read(
      `SELECT I.INDEX_NAME, I.INDEX_TYPE, I."CONSTRAINT", C.COLUMN_NAME FROM SYS.INDEXES I JOIN SYS.INDEX_COLUMNS C ON C.SCHEMA_NAME = I.SCHEMA_NAME AND C.TABLE_NAME = I.TABLE_NAME AND C.INDEX_NAME = I.INDEX_NAME
       WHERE I.SCHEMA_NAME = ${s} AND I.TABLE_NAME = ${t} AND I.INDEX_NAME NOT LIKE '!_SYS!_FULLTEXT!_%' ESCAPE '!' ORDER BY CASE I."CONSTRAINT" WHEN 'PRIMARY KEY' THEN 0 ELSE 1 END, I.INDEX_NAME, C.POSITION`,
    )) {
      const primary = constraint === 'PRIMARY KEY'
      const index = indexes.get(name!) ?? { name: name!, columns: [], unique: primary || constraint === 'UNIQUE' || constraint === 'NOT NULL UNIQUE', primary, method: method!.toLowerCase() }
      index.columns.push(column!)
      indexes.set(name!, index)
    }
    const keys = new Map<string, ForeignKey>()
    for (const [name, column, refSchema, refTable, refColumn, onUpdate, onDelete] of await this.read(
      `SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_SCHEMA_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME, UPDATE_RULE, DELETE_RULE FROM SYS.REFERENTIAL_CONSTRAINTS WHERE SCHEMA_NAME = ${s} AND TABLE_NAME = ${t} ORDER BY CONSTRAINT_NAME, POSITION`,
    )) {
      const key = keys.get(name!) ?? { name: name!, columns: [], refSchema: refSchema!, refTable: refTable!, refColumns: [], onUpdate: onUpdate!, onDelete: onDelete! }
      key.columns.push(column!)
      key.refColumns.push(refColumn!)
      keys.set(name!, key)
    }
    const checks = await this.read(`SELECT CONSTRAINT_NAME, CHECK_CONDITION FROM SYS.CONSTRAINTS WHERE SCHEMA_NAME = ${s} AND TABLE_NAME = ${t} AND CHECK_CONDITION IS NOT NULL ORDER BY CONSTRAINT_NAME`)
    const incoming = await this.read(`SELECT CONSTRAINT_NAME, SCHEMA_NAME, TABLE_NAME, COLUMN_NAME, REFERENCED_COLUMN_NAME FROM SYS.REFERENTIAL_CONSTRAINTS WHERE REFERENCED_SCHEMA_NAME = ${s} AND REFERENCED_TABLE_NAME = ${t} ORDER BY SCHEMA_NAME, TABLE_NAME, CONSTRAINT_NAME, POSITION`)
    const all = [...indexes.values()]
    const primary = all.find((i) => i.primary)
    for (const c of columns) c.primaryKey = primary?.columns.includes(c.name) ?? false
    const sure = primary ?? all.find((i) => i.unique && i.columns.every((name) => columns.find((c) => c.name === name)?.nullable === false))
    return {
      schema, name: table, kind, columns, indexes: all, foreignKeys: [...keys.values()], checks: checks.map(([name, body]) => ({ name: name!, sql: body! })), referencedBy: incomingKeys(incoming), rowKey: kind === 'table' ? (sure?.columns ?? []) : [],
    }
  }

  async diagram(schema: string): Promise<Diagram> {
    const s = literal(schema, 'text', 'hana')
    const columns = await this.read(
      `SELECT C.TABLE_NAME, C.COLUMN_NAME, C.DATA_TYPE_NAME, C.LENGTH, C.SCALE, CASE WHEN K.COLUMN_NAME IS NULL THEN '0' ELSE '1' END FROM SYS.TABLE_COLUMNS C
       JOIN SYS.TABLES T ON T.SCHEMA_NAME = C.SCHEMA_NAME AND T.TABLE_NAME = C.TABLE_NAME AND T.IS_USER_DEFINED_TYPE = 'FALSE'
       LEFT JOIN SYS.CONSTRAINTS K ON K.SCHEMA_NAME = C.SCHEMA_NAME AND K.TABLE_NAME = C.TABLE_NAME AND K.COLUMN_NAME = C.COLUMN_NAME AND K.IS_PRIMARY_KEY = 'TRUE' WHERE C.SCHEMA_NAME = ${s} ORDER BY C.TABLE_NAME, C.POSITION`,
    )
    return diagramOf(
      columns.map(([table, name, type, length, scale, key]) => [table!, name!, hanaType(type!, length!, scale!), key!]),
      await this.read(`SELECT CONSTRAINT_NAME, TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME FROM SYS.REFERENTIAL_CONSTRAINTS WHERE SCHEMA_NAME = ${s} AND REFERENCED_SCHEMA_NAME = ${s} ORDER BY TABLE_NAME, CONSTRAINT_NAME, POSITION`),
    )
  }

  async columnNames(schema: string): Promise<Record<string, string[]>> {
    const s = literal(schema, 'text', 'hana')
    const out: Record<string, string[]> = Object.create(null)
    for (const [table, name] of await this.read(`SELECT TABLE_NAME, COLUMN_NAME, POSITION FROM SYS.TABLE_COLUMNS WHERE SCHEMA_NAME = ${s} UNION ALL SELECT VIEW_NAME, COLUMN_NAME, POSITION FROM SYS.VIEW_COLUMNS WHERE SCHEMA_NAME = ${s} ORDER BY 1, 3`)) (out[table!] ??= []).push(name!)
    return { ...out }
  }

  async definition(schema: string, { name, kind }: Pick<DbObject, 'name' | 'kind'>): Promise<string> {
    const at = `SCHEMA_NAME = ${literal(schema, 'text', 'hana')}`
    const n = literal(name, 'text', 'hana')
    // The text of a routine is kept as it was typed, so its name may stand there without the schema.
    const [table, column] = { procedure: ['PROCEDURES', 'PROCEDURE_NAME'], function: ['FUNCTIONS', 'FUNCTION_NAME'], trigger: ['TRIGGERS', 'TRIGGER_NAME'], view: ['VIEWS', 'VIEW_NAME'] }[kind as 'view'] ?? []
    if (table) {
      const [row] = await this.read(`SELECT DEFINITION FROM SYS.${table} WHERE ${at} AND ${column} = ${n}`)
      const text = row?.[0]?.trim()
      if (!text) throw new DbError(`${name} no longer exists, or you may not see how it is made.`, { code: 'NOT_FOUND' })
      if (kind !== 'view') return text.replace(/^(CREATE\s+(?:OR\s+REPLACE\s+)?(?:PROCEDURE|FUNCTION|TRIGGER)\s+)(?:"(?:[^"]|"")+"|[^\s.("]+)(?:\s*\.\s*(?:"(?:[^"]|"")+"|[^\s("]+))?/i, (_all, start: string) => `${start}${qualified(schema, name, 'hana')}`)
      const columns = await this.read(`SELECT COLUMN_NAME FROM SYS.VIEW_COLUMNS WHERE ${at} AND VIEW_NAME = ${n} ORDER BY POSITION`)
      return `CREATE VIEW ${qualified(schema, name, 'hana')} (${columns.map((c) => `"${c[0]!.replaceAll('"', '""')}"`).join(', ')}) AS\n${text}`
    }
    const text = await this.source(schema, name)
    if (!text) throw new DbError(`${name} no longer exists, or you may not see how it is made.`, { code: 'NOT_FOUND' })
    // One line holds the whole table, which nobody can read.
    return text.replace(/^(CREATE [^(]*?\()(.*?)(\)(?: UNLOAD| AUTO MERGE| COMMENT| WITH|;| *$))/, (_all, start: string, body: string, end: string) => `${start}\n  ${splitTop(body).join(',\n  ')}\n${end}`)
  }

  async processes(): Promise<ServerProcess[]> {
    const rows = await this.read(
      `SELECT C.CONNECTION_ID, C.USER_NAME, C.CLIENT_HOST, C.CLIENT_APPLICATION, C.CONNECTION_STATUS, C.CURRENT_SCHEMA_NAME, SECONDS_BETWEEN(COALESCE(S.LAST_EXECUTED_TIME, C.START_TIME), CURRENT_TIMESTAMP), B.LOCK_OWNER_CONNECTION_ID, S.STATEMENT_STRING, C.IDLE_TIME, X.TRANSACTION_STATUS, X.UPDATE_TRANSACTION_ID
       FROM SYS.M_CONNECTIONS C LEFT JOIN SYS.M_ACTIVE_STATEMENTS S ON S.CONNECTION_ID = C.CONNECTION_ID AND S.STATEMENT_ID = C.CURRENT_STATEMENT_ID
       LEFT JOIN SYS.M_BLOCKED_TRANSACTIONS B ON B.BLOCKED_CONNECTION_ID = C.CONNECTION_ID LEFT JOIN SYS.M_TRANSACTIONS X ON X.CONNECTION_ID = C.CONNECTION_ID AND X.TRANSACTION_TYPE = 'USER TRANSACTION'
       WHERE C.CONNECTION_ID > 0 AND C.CONNECTION_TYPE = 'Remote' AND C.CONNECTION_STATUS IN ('RUNNING', 'IDLE', 'QUEUING') AND C.OWN = 'FALSE' ORDER BY C.CONNECTION_ID`,
    )
    const all = new Map<string, ServerProcess>()
    for (const [id, user, host, app, state, schema, seconds, blocker, sql, idle, , change] of rows) {
      const known = all.get(id!)
      if (known) { if (blocker && !known.blockedBy.includes(blocker)) known.blockedBy.push(blocker); continue }
      all.set(id!, {
        id: id!, user: user ?? '', from: host ?? '', app: app ?? '', database: schema ?? '', state: state !== 'IDLE' ? 'running' : change && change !== '0' && change !== '-1' ? 'transaction' : 'idle',
        detail: blocker ? 'Waiting for a lock' : state === 'QUEUING' ? 'Waiting for its turn' : '', seconds: Math.max(0, state === 'IDLE' ? Math.round(Number(idle ?? 0) / 1000) : Number(seconds ?? 0)), sql: sql ?? '', blockedBy: blocker ? [blocker] : [],
      })
    }
    return [...all.values()]
  }

  async stopProcess(now: ServerProcess, what: 'query' | 'connection'): Promise<void> {
    const id = String(now.id)
    if (!/^\d+$/.test(id)) throw new DbError('This connection cannot be stopped.')
    await this.read(`ALTER SYSTEM ${what === 'query' ? 'CANCEL WORK IN' : 'DISCONNECT'} SESSION '${id}'`)
  }
}

const tlsWanted = (mode: string): string => (mode === 'disable' ? 'SAP HANA Cloud and many other servers only accept encrypted connections. Try it with encryption.' : 'The port of a database is 3, the number of the instance and 15, such as 30015, or 443 for SAP HANA Cloud.')
const whole = (large: Large): Promise<Buffer> => new Promise((resolve, reject) => large.read((error, bytes) => (error ? reject(error) : resolve(bytes))))

/** Splits at the commas that are in no brackets and no quotes. */
function splitTop(text: string): string[] {
  const out: string[] = []
  let [depth, from, quote] = [0, 0, '']
  for (const [i, c] of [...text].entries()) {
    if (quote) { if (c === quote) quote = '' } else if (c === '"' || c === "'") quote = c
    else if (c === '(') depth++
    else if (c === ')') depth--
    else if (c === ',' && depth === 0) { out.push(text.slice(from, i).trim()); from = i + 1 }
  }
  return [...out, text.slice(from).trim()]
}
