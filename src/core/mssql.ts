import type { Duplex } from 'node:stream'
import type { Socket } from 'node:net'
import { Connection, Request, type ConnectionConfiguration } from 'tedious'
import './tdsValues'
import type { Diagram } from '../shared/diagram'
import { withoutBrackets } from '../shared/checks'
import { mssqlOptions, windowsAccount } from '../shared/mssql'
import { judge, literal, qualified, quoteIdent } from '../shared/sql'
import type { Cell, ColumnKind, DbErrorInfo, DbObject, ForeignKey, ObjectKind, ResultColumn, ResultSet, ServerInfo, TableColumn, TableDetail, TableIndex } from '../shared/types'
import { cellSize, clip, diagramOf, emptyResult, incomingKeys, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { entraToken } from './entra'
import { DbError } from './errors'
import { tlsOptions } from './tls'

const KINDS: Record<string, ColumnKind> = {
  bit: 'number', tinyint: 'number', smallint: 'number', int: 'number', bigint: 'number', decimal: 'number', numeric: 'number', money: 'number', smallmoney: 'number', float: 'number', real: 'number',
  char: 'text', varchar: 'text', nchar: 'text', nvarchar: 'text', text: 'text', ntext: 'text', sysname: 'text',
  binary: 'binary', varbinary: 'binary', image: 'binary', timestamp: 'binary', rowversion: 'binary', geography: 'binary', geometry: 'binary', hierarchyid: 'binary',
  date: 'temporal', time: 'temporal', datetime: 'temporal', datetime2: 'temporal', smalldatetime: 'temporal', datetimeoffset: 'temporal', json: 'json',
}

interface Metadata { colName: string; type: { name: string }; precision?: number; scale?: number; dataLength?: number; udtInfo?: { typeName: string } }
interface Column { value: unknown; metadata: Metadata }
interface ServerError extends Error { number?: number; class?: number; lineNumber?: number; procName?: string; code?: string }

const text = (value: unknown): string | null => {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  if (Buffer.isBuffer(value)) return `0x${value.toString('hex').toUpperCase()}`
  if (typeof value === 'boolean') return value ? '1' : '0'
  if (value instanceof Date) return value.toISOString()
  return typeof value === 'object' ? JSON.stringify(ArrayBuffer.isView(value) ? Array.from(value as unknown as ArrayLike<number>) : value) : String(value)
}

const NAMES: Record<string, string> = { NumericN: 'numeric', DecimalN: 'decimal', UniqueIdentifier: 'uniqueidentifier', Variant: 'sql_variant', UDT: 'udt', BitN: 'bit' }
function column(m: Metadata): ResultColumn {
  const wide = m.type.name.startsWith('N') && /^N(?:VarChar|Char)$/.test(m.type.name)
  let name = NAMES[m.type.name] ?? m.type.name.toLowerCase()
  if (name === 'intn') name = { 1: 'tinyint', 2: 'smallint', 4: 'int', 8: 'bigint' }[m.dataLength ?? 4] ?? 'int'
  else if (name === 'floatn') name = m.dataLength === 4 ? 'real' : 'float'
  else if (name === 'moneyn') name = m.dataLength === 4 ? 'smallmoney' : 'money'
  else if (name === 'datetimen') name = m.dataLength === 4 ? 'smalldatetime' : 'datetime'
  else if (name === 'udt') name = m.udtInfo?.typeName ?? 'udt'
  const kind = KINDS[name] ?? (name === 'udt' ? 'binary' : 'other')
  let type = name
  if (name === 'numeric' || name === 'decimal') type = `${name}(${m.precision},${m.scale})`
  else if (['datetime2', 'time', 'datetimeoffset'].includes(name)) type = `${name}(${m.scale})`
  else if (/^n?(?:var)?char$|^(?:var)?binary$/.test(name)) type = `${name}(${m.dataLength === 65_535 ? 'max' : (m.dataLength ?? 0) / (wide ? 2 : 1)})`
  return { name: m.colName, type, kind }
}

/** The tunnel gives a plain stream, and the driver expects the few extra methods of a socket. */
function asSocket(stream: Duplex): Socket {
  const socket = stream as unknown as Socket
  for (const name of ['setKeepAlive', 'setNoDelay', 'setTimeout', 'ref', 'unref'] as const) if (typeof socket[name] !== 'function') (socket as unknown as Record<string, () => Socket>)[name] = () => socket
  return socket
}

/** Who signs in, in the words of the driver. */
export async function signInFor({ profile, secrets }: Pick<OpenOptions, 'profile' | 'secrets'>): Promise<NonNullable<ConnectionConfiguration['authentication']>> {
  const { signin = 'sql' } = mssqlOptions(profile.options ?? '')
  const password = secrets.password ?? ''
  if (signin === 'sql') return { type: 'default', options: { userName: profile.user, password } }
  if (signin === 'windows') return { type: 'ntlm', options: { ...windowsAccount(profile.user), password } }
  // The token would let anyone in who reads it on the way.
  if (profile.tls.mode === 'disable') throw new DbError('Signing in with Microsoft Entra needs an encrypted connection. Choose another setting under Encryption.', { code: 'TLS_NEEDED' })
  return { type: 'azure-active-directory-access-token', options: { token: await entraToken(profile, secrets) } }
}

async function dialServer(options: OpenOptions): Promise<{ connection: Connection; encrypted: boolean; current: string }> {
  const { profile, database } = options
  let current = ''
  const tls = await tlsOptions(profile)
  const { instance, signin = 'sql' } = mssqlOptions(profile.options ?? '')
  if (instance && options.dial) throw new DbError(`The port of the instance ${instance} cannot be asked for through a tunnel or a proxy. Enter its port in place of the name.`, { code: 'NO_INSTANCE' })
  const authentication = await signInFor(options)
  const attempt = (encrypt: boolean): Promise<Connection> => new Promise((resolve, reject) => {
    const { rejectUnauthorized: _verify, ...credentials } = tls ?? { rejectUnauthorized: false }
    const wanted = database || profile.database
    const config: ConnectionConfiguration = {
      server: profile.host,
      authentication,
      options: {
        ...(instance ? { instanceName: instance } : { port: profile.port }), encrypt, trustServerCertificate: profile.tls.mode !== 'verify', cryptoCredentialsDetails: credentials,
        connectTimeout: profile.connectTimeoutMs, requestTimeout: 0, appName: 'Storelight', useUTC: true, enableArithAbort: true,
        ...(wanted ? { database: wanted } : {}), ...(options.dial ? { connector: async () => asSocket(await options.dial!()) } : {}),
      },
    }
    const connection = new Connection(config)
    connection.on('error', () => {})
    connection.once('databaseChange', (name) => { current = name })
    connection.connect((error) => {
      if (!error) return resolve(connection)
      connection.close()
      reject(error)
    })
  })
  try {
    if (!tls) return { connection: await attempt(false), encrypted: false, current }
    try {
      return { connection: await attempt(true), encrypted: true, current }
    } catch (error) {
      if (!/does not support encryption|encryption is (?:not|required)/i.test((error as Error).message)) throw error
      if (profile.tls.mode !== 'prefer' || !/^(?:sql|windows)$/.test(signin)) throw new DbError('This server does not support encrypted connections.', { code: 'TLS_UNSUPPORTED' })
      return { connection: await attempt(false), encrypted: false, current }
    }
  } catch (error) {
    if (instance && /SQL Server Browser|Port for .* not found/.test((error as Error).message)) {
      throw new DbError(/not found in/.test((error as Error).message) ? `There is no instance ${instance} on ${profile.host}, or it takes no connections over the network.` : `${profile.host} did not say on which port the instance ${instance} is. Its SQL Server Browser service has to run, and UDP port 1434 has to be open. You can also enter the port in place of the name.`, { code: 'NO_INSTANCE' })
    }
    if (!/^(?:sql|windows)$/.test(signin) && /^Login failed for user/i.test((error as Error).message)) {
      throw new DbError('Microsoft Entra gave access, but this server did not let you in. Your account needs a user in the database, so enter the name of that database too.', { code: '18456', detail: (error as Error).message })
    }
    const { cause: found } = error as { cause?: unknown }
    const cause: unknown = found instanceof AggregateError ? found.errors[0] : found
    const code = (cause as { code?: string } | undefined)?.code
    // What went wrong with the network says more than the driver's own words.
    if (cause instanceof DbError || (cause instanceof Error && code && code !== 'ELOGIN')) throw cause
    if ((error as { code?: string }).code === 'ETIMEOUT') throw Object.assign(new Error('The server did not answer in time.'), { code: 'ETIMEDOUT' })
    throw error
  }
}

/** Says what the server said, with the place in the statement. */
function serverError(error: unknown, sql: string): unknown {
  const list = (error instanceof AggregateError ? error.errors : [error]) as ServerError[]
  const first = list[0]!
  if (first.number === undefined) return error
  const info: Omit<DbErrorInfo, 'message'> = { code: String(first.number) }
  const more = list.slice(1).map((e) => e.message).filter((m) => m !== first.message)
  if (first.procName) more.unshift(`In ${first.procName}, line ${first.lineNumber}.`)
  if (more.length) info.detail = more.join(' ')
  if (!first.procName && first.lineNumber && first.lineNumber > 0) {
    const lines = sql.split('\n')
    if (first.lineNumber <= lines.length) {
      const line = lines[first.lineNumber - 1]!
      info.position = lines.slice(0, first.lineNumber - 1).reduce((n, l) => n + l.length + 1, 0) + (line.length - line.trimStart().length)
    }
  }
  return new DbError(first.message, info)
}

/** Writes a column's type the way it is declared. Needs `c` for the column, `t` for its type and `b` for the type below that. */
export const COLUMN_TYPE = `CASE WHEN t.is_user_defined = 1 THEN QUOTENAME(SCHEMA_NAME(t.schema_id)) + '.' + QUOTENAME(t.name)
  WHEN t.name IN ('nvarchar', 'nchar') THEN t.name + '(' + CASE WHEN c.max_length = -1 THEN 'max' ELSE CAST(c.max_length / 2 AS varchar(9)) END + ')'
  WHEN t.name IN ('varchar', 'char', 'varbinary', 'binary') THEN t.name + '(' + CASE WHEN c.max_length = -1 THEN 'max' ELSE CAST(c.max_length AS varchar(9)) END + ')'
  WHEN t.name IN ('decimal', 'numeric') THEN t.name + '(' + CAST(c.precision AS varchar(9)) + ',' + CAST(c.scale AS varchar(9)) + ')'
  WHEN t.name IN ('datetime2', 'time', 'datetimeoffset') THEN t.name + '(' + CAST(c.scale AS varchar(9)) + ')' ELSE t.name END`
const TYPES = 'JOIN sys.types t ON t.user_type_id = c.user_type_id LEFT JOIN sys.types b ON b.user_type_id = c.system_type_id'
const n = (value: string): string => literal(value, 'text', 'mssql')

export class MssqlSession implements DbSession {
  private dead = false
  private running: Request | null = null
  private cancelRequested = false
  private notices: string[] = []
  readonly transactionFailed = false
  /** Changes when a script says USE. */
  private database = ''

  private constructor(private readonly connection: Connection, private readonly encrypted: boolean, private readonly timeoutMs: number) {
    connection.on('end', () => { this.dead = true })
    connection.on('databaseChange', (name) => { this.database = name })
    connection.on('infoMessage', (m) => { if (m.number !== 5701 && m.number !== 5703 && this.notices.length < 100) this.notices.push(m.message) })
  }

  static async open(options: OpenOptions): Promise<MssqlSession> {
    const { connection, encrypted, current } = await dialServer(options)
    const session = new MssqlSession(connection, encrypted, options.profile.statementTimeoutMs)
    session.database = current
    return session
  }

  get alive(): boolean {
    return !this.dead
  }

  get inTransaction(): boolean {
    return (this.connection as unknown as { inTransaction: boolean }).inTransaction
  }

  /**
   * Sends one batch. Rejects with the driver's own error.
   * The driver's own limit ends with the first piece of an answer, which a loop or a slow query sends early, so that
   * is only right for an export. Anything else is stopped here.
   */
  private send(sql: string, listen: (request: Request) => void, exporting = false): Promise<void> {
    if (this.dead) return Promise.reject(new DbError('The connection to the server was lost.', { code: 'CONNECTION_LOST' }))
    if (this.running) return Promise.reject(new DbError('This tab is already running a statement.', { code: 'BUSY' }))
    return new Promise((resolve, reject) => {
      let late = false
      const limit = this.timeoutMs > 0 && !exporting ? setTimeout(() => { late = true; this.connection.cancel() }, this.timeoutMs) : undefined
      const request = new Request(sql, (error) => {
        clearTimeout(limit)
        this.running = null
        if (late && !this.dead) reject(Object.assign(new Error('Stopped.'), { code: 'ETIMEOUT' }))
        else if (error) reject(error)
        // The answer can end in the moment that it is stopped, and then nothing says that the rest of it is missing.
        else if (request.canceled) reject(Object.assign(new Error('Stopped.'), { code: 'ETIMEOUT' }))
        else resolve()
      })
      if (this.timeoutMs > 0 && exporting) request.setTimeout(this.timeoutMs)
      listen(request)
      this.running = request
      this.connection.execSqlBatch(request)
    })
  }

  async execute(given: string, { maxRows }: ExecuteOptions): Promise<ResultSet[]> {
    // The app's own words for transactions. T-SQL needs one more, and complains when there is nothing to undo.
    if (given === 'ROLLBACK' && !this.inTransaction) return [emptyResult(given)]
    const plan = /^EXPLAIN (ANALYZE )?/.exec(given)
    if (plan) return this.explain(given.slice(plan[0].length), plan[1] !== undefined, maxRows)
    const { verb, effect } = judge(given, 'mssql')
    // MERGE is the one statement that must end with a semicolon.
    const sql = given === 'BEGIN' ? 'BEGIN TRANSACTION' : effect !== 'schema' && /\bmerge\b/i.test(given) ? `${given}\n;` : given
    this.cancelRequested = false
    this.notices = []
    const started = performance.now()
    const sets: ResultSet[] = []
    let current: ResultSet | null = null
    let size = 0
    let affected: number | null = null
    let enough = false
    const count = (rows: number | undefined): void => {
      if (current) current = null
      else if (rows !== undefined) affected = (affected ?? 0) + rows
    }
    try {
      await this.send(sql, (request) => {
        request.on('columnMetadata', (columns) => {
          current = emptyResult(given)
          current.columns = (columns as unknown as Metadata[]).map((c) => ({ ...column(c), origin: { schema: this.database, table: '', column: '' } }))
          sets.push(current)
        })
        request.on('row', (columns: Column[]) => {
          if (!current) return
          if (current.rows.length >= maxRows || size > MAX_RESULT_CHARS) {
            current.truncated = true
            // Statements after this one still have to run, unless all of them only read.
            if (effect === 'read' && !enough) { enough = true; this.connection.cancel() }
            return
          }
          const cells = columns.map((c) => clip(text(c.value)))
          for (const cell of cells) size += cellSize(cell)
          current.rows.push(cells)
        })
        request.on('done', (rows) => count(rows))
        request.on('doneInProc', (rows) => { if (verb === 'EXEC' || verb === 'EXECUTE') count(rows); else if (current) current = null })
      })
    } catch (error) {
      // A batch that stops half way would leave this on, and then no other table can use it.
      const table = /^SET IDENTITY_INSERT (.+) ON;/.exec(sql)?.[1]
      if (table && this.alive) await this.send(`SET IDENTITY_INSERT ${table} OFF`, () => {}).catch(() => {})
      if (!enough || this.dead || this.cancelRequested) this.fail(error, sql)
    }
    const all = sets.length ? sets : [{ ...emptyResult(given), affected }]
    for (const set of all) set.durationMs = performance.now() - started
    all[0]!.notices = this.notices
    return all
  }

  private fail(error: unknown, sql: string): never {
    if (this.cancelRequested) throw new DbError('Cancelled.', { code: 'CANCELLED' })
    const { code } = error as { code?: string }
    if (code === 'ETIMEOUT') throw new DbError(`Stopped, because it took longer than the limit of ${this.timeoutMs / 1000} seconds for this connection.`, { code: 'TIMEOUT' })
    if (this.dead || code === 'ECLOSE' || code === 'ESOCKET') {
      this.dead = true
      throw new DbError('The connection to the server was lost.', { code: 'CONNECTION_LOST' })
    }
    throw serverError(error, sql)
  }

  /** SQL Server shows a plan through a setting of the session, which must never be left on. */
  private async explain(sql: string, analyze: boolean, maxRows: number): Promise<ResultSet[]> {
    const setting = analyze ? 'STATISTICS PROFILE' : 'SHOWPLAN_ALL'
    await this.execute(`SET ${setting} ON`, { maxRows: 0 })
    try {
      const sets = await this.execute(sql, { maxRows })
      return [sets.findLast((s) => s.columns.some((c) => c.name === 'StmtText')) ?? emptyResult(sql)]
    } finally {
      if (!this.dead) await this.send(`SET ${setting} OFF`, () => {}).catch(() => this.close())
    }
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    this.cancelRequested = false
    const abort = (): void => void this.connection.cancel()
    signal.addEventListener('abort', abort, { once: true })
    let columns = 0
    let batch: Cell[][] = []
    let failure: unknown = null
    let work: Promise<void> = Promise.resolve()
    const flush = (request: Request | null): void => {
      if (!batch.length) return
      const rows = batch
      batch = []
      request?.pause()
      work = work.then(() => (failure ? undefined : sink.rows(rows))).catch((error: unknown) => {
        failure ??= error
        this.connection.cancel()
      }).finally(() => request?.resume())
    }
    try {
      await this.send(sql, (request) => {
        request.on('columnMetadata', (list) => {
          if (++columns > 1) return
          work = work.then(async () => sink.columns((list as unknown as Metadata[]).map(column))).catch((error: unknown) => { failure ??= error })
        })
        request.on('row', (row: Column[]) => {
          if (columns !== 1 || failure) return
          batch.push(row.map((c) => text(c.value)))
          if (batch.length >= 500) flush(request)
        })
      }, true)
      flush(null)
      await work
      if (failure) throw failure
      if (!columns) throw new DbError('Only statements that return rows can be exported.')
    } catch (error) {
      await work
      signal.throwIfAborted()
      if (failure) throw failure
      if (error instanceof DbError) throw error
      this.fail(error, sql)
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  async cancel(): Promise<void> {
    if (!this.running) return
    this.cancelRequested = true
    this.connection.cancel()
  }

  async useDatabase(name: string): Promise<void> {
    await this.execute(`USE ${quoteIdent(name, 'mssql')}`, { maxRows: 0 })
  }

  close(): Promise<void> {
    this.dead = true
    this.connection.close()
    return Promise.resolve()
  }

  private async read(sql: string): Promise<(string | null)[][]> {
    const [set] = await this.execute(sql, { maxRows: 200_000 })
    return set!.rows as (string | null)[][]
  }

  async serverInfo(): Promise<ServerInfo> {
    const [info] = await this.read(`SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(60)), DB_NAME()`)
    const databases = await this.read(`SELECT name FROM sys.databases WHERE state = 0 AND HAS_DBACCESS(name) = 1 ORDER BY CASE WHEN name IN ('master', 'model', 'msdb', 'tempdb') THEN 1 ELSE 0 END, name`)
    // The schemas of the built-in roles are always empty.
    const schemas = await this.read(
      `SELECT name FROM sys.schemas WHERE schema_id < 16384 AND name <> 'guest' ORDER BY CASE WHEN name IN ('sys', 'INFORMATION_SCHEMA') THEN 2 WHEN name = 'dbo' THEN 0 ELSE 1 END, name`,
    )
    return { version: info?.[0] ?? '', flavor: 'SQL Server', encrypted: this.encrypted, database: info?.[1] ?? '', databases: databases.map((r) => r[0]!), schemas: schemas.map((r) => r[0]!) }
  }

  async listObjects(schema: string): Promise<DbObject[]> {
    const s = n(schema)
    const objects = await this.read(
      `SELECT o.name, RTRIM(o.type), OBJECT_NAME(o.parent_object_id),
         (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = o.object_id AND p.index_id IN (0, 1)),
         (SELECT SUM(a.total_pages) * 8192 FROM sys.partitions p JOIN sys.allocation_units a ON a.container_id = CASE WHEN a.type = 2 THEN p.partition_id ELSE p.hobt_id END WHERE p.object_id = o.object_id), o.object_id
       FROM sys.all_objects o WHERE o.schema_id = SCHEMA_ID(${s}) AND o.type IN ('U', 'S', 'V', 'P', 'FN', 'IF', 'TF', 'TR') ORDER BY o.name`,
    )
    // Thousands of system procedures have arguments that nobody asked for.
    const parameters = schema === 'sys' ? [] : await this.read(
      `SELECT c.object_id, c.name + ' ' + ${COLUMN_TYPE} + CASE WHEN c.is_output = 1 THEN ' OUTPUT' ELSE '' END
       FROM sys.parameters c JOIN sys.objects o ON o.object_id = c.object_id ${TYPES} WHERE o.schema_id = SCHEMA_ID(${s}) AND c.parameter_id > 0 ORDER BY c.object_id, c.parameter_id`,
    )
    const signatures = new Map<string, string[]>()
    for (const [id, parameter] of parameters) signatures.set(id!, [...(signatures.get(id!) ?? []), parameter!])
    const found = objects.map(([name, type, parent, rows, size, id]): DbObject => {
      const kind: ObjectKind = type === 'V' ? 'view' : type === 'P' ? 'procedure' : type === 'TR' ? 'trigger' : type === 'U' || type === 'S' ? 'table' : 'function'
      const table = kind === 'table'
      return {
        name: name!, kind, rowEstimate: table && rows ? Number(rows) : null, sizeBytes: table && size ? Number(size) : null,
        ...(kind === 'function' || kind === 'procedure' ? { signature: (signatures.get(id!) ?? []).join(', ') } : {}),
        ...(type === 'IF' || type === 'TF' ? { rows: true as const } : {}), ...(kind === 'trigger' ? { table: parent! } : {}),
      }
    })
    const place: Partial<Record<ObjectKind, number>> = { table: 0, view: 0, procedure: 1, function: 1, trigger: 2 }
    return found.sort((a, b) => place[a.kind]! - place[b.kind]!)
  }

  private async relation(schema: string, table: string): Promise<{ id: string; kind: ObjectKind }> {
    const [row] = await this.read(`SELECT object_id, RTRIM(type) FROM sys.all_objects WHERE schema_id = SCHEMA_ID(${n(schema)}) AND name = ${n(table)} AND type IN ('U', 'S', 'V')`)
    if (!row) throw new DbError(`${schema}.${table} no longer exists.`, { code: 'NOT_FOUND' })
    return { id: row[0]!, kind: row[1] === 'V' ? 'view' : 'table' }
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const { id, kind } = await this.relation(schema, table)
    const columns = await this.read(
      `SELECT c.name, ${COLUMN_TYPE}, COALESCE(b.name, t.name), c.is_nullable, d.definition, c.is_identity, CASE WHEN c.is_computed = 1 OR COALESCE(b.name, t.name) = 'timestamp' OR c.generated_always_type > 0 THEN 1 ELSE 0 END,
         (SELECT CAST(x.value AS nvarchar(4000)) FROM sys.extended_properties x WHERE x.class = 1 AND x.major_id = c.object_id AND x.minor_id = c.column_id AND x.name = 'MS_Description')
       FROM sys.all_columns c ${TYPES} LEFT JOIN sys.default_constraints d ON d.object_id = c.default_object_id WHERE c.object_id = ${id} ORDER BY c.column_id`,
    )
    const indexRows = await this.read(
      `SELECT i.name, i.is_primary_key, i.is_unique, CASE WHEN i.has_filter = 1 OR i.is_disabled = 1 THEN 0 ELSE 1 END, LOWER(i.type_desc) + CASE WHEN i.has_filter = 1 THEN ', filtered' ELSE '' END, CASE WHEN i.is_primary_key = 1 OR i.is_unique_constraint = 1 THEN 1 ELSE 0 END, c.name
       FROM sys.indexes i JOIN sys.index_columns x ON x.object_id = i.object_id AND x.index_id = i.index_id AND (x.is_included_column = 0 OR i.type IN (5, 6)) JOIN sys.all_columns c ON c.object_id = x.object_id AND c.column_id = x.column_id
       WHERE i.object_id = ${id} AND i.index_id > 0 AND i.is_hypothetical = 0 ORDER BY i.is_primary_key DESC, i.name, x.key_ordinal, x.index_column_id`,
    )
    const fkRows = await this.read(
      `SELECT f.name, pc.name, SCHEMA_NAME(r.schema_id), r.name, rc.name, REPLACE(f.update_referential_action_desc, '_', ' '), REPLACE(f.delete_referential_action_desc, '_', ' ')
       FROM sys.foreign_keys f JOIN sys.foreign_key_columns k ON k.constraint_object_id = f.object_id JOIN sys.objects r ON r.object_id = f.referenced_object_id
       JOIN sys.columns pc ON pc.object_id = k.parent_object_id AND pc.column_id = k.parent_column_id JOIN sys.columns rc ON rc.object_id = k.referenced_object_id AND rc.column_id = k.referenced_column_id
       WHERE f.parent_object_id = ${id} ORDER BY f.name, k.constraint_column_id`,
    )
    const checkRows = await this.read(`SELECT name, definition FROM sys.check_constraints WHERE parent_object_id = ${id} ORDER BY name`)
    const incoming = await this.read(
      `SELECT f.name, SCHEMA_NAME(o.schema_id), o.name, pc.name, rc.name
       FROM sys.foreign_keys f JOIN sys.foreign_key_columns k ON k.constraint_object_id = f.object_id JOIN sys.objects o ON o.object_id = f.parent_object_id
       JOIN sys.columns pc ON pc.object_id = k.parent_object_id AND pc.column_id = k.parent_column_id JOIN sys.columns rc ON rc.object_id = k.referenced_object_id AND rc.column_id = k.referenced_column_id
       WHERE f.referenced_object_id = ${id} ORDER BY SCHEMA_NAME(o.schema_id), o.name, f.name, k.constraint_column_id`,
    )
    const indexes = new Map<string, TableIndex & { usable: boolean }>()
    for (const [name, primary, unique, usable, method, constraint, columnName] of indexRows) {
      const index = indexes.get(name!) ?? { name: name!, columns: [], unique: unique === '1', primary: primary === '1', method: method!, usable: unique === '1' && usable === '1', ...(constraint === '1' ? { constraint: true } : {}) }
      index.columns.push(columnName!)
      indexes.set(name!, index)
    }
    const keys = new Map<string, ForeignKey>()
    for (const [name, columnName, refSchema, refTable, refColumn, onUpdate, onDelete] of fkRows) {
      const key = keys.get(name!) ?? { name: name!, columns: [], refSchema: refSchema!, refTable: refTable!, refColumns: [], onUpdate: onUpdate!, onDelete: onDelete! }
      key.columns.push(columnName!)
      key.refColumns.push(refColumn!)
      keys.set(name!, key)
    }
    const all = [...indexes.values()]
    const primary = all.find((i) => i.primary)
    const cols = columns.map(([name, type, base, nullable, def, identity, generated, comment]): TableColumn => ({
      name: name!, type: type!, kind: KINDS[base!] ?? 'other', nullable: nullable === '1', default: def ?? null, primaryKey: primary?.columns.includes(name!) ?? false,
      generated: generated === '1', autoIncrement: identity === '1', comment: comment ?? '',
    }))
    const required = new Set(cols.filter((c) => !c.nullable).map((c) => c.name))
    const key = all.find((i) => i.primary && i.usable) ?? all.find((i) => i.usable && i.columns.every((c) => required.has(c)))
    return {
      schema, name: table, kind, columns: cols, indexes: all.map(({ usable: _usable, ...index }) => index), foreignKeys: [...keys.values()],
      ...(kind === 'table' ? { checks: checkRows.map(([name, sql]) => ({ name: name!, sql: withoutBrackets(sql ?? '', 'mssql') })) } : {}), referencedBy: incomingKeys(incoming), rowKey: key?.columns ?? [],
    }
  }

  async diagram(schema: string): Promise<Diagram> {
    const s = n(schema)
    return diagramOf(
      await this.read(
        `SELECT o.name, c.name, ${COLUMN_TYPE}, CASE WHEN EXISTS (SELECT 1 FROM sys.indexes i JOIN sys.index_columns x ON x.object_id = i.object_id AND x.index_id = i.index_id WHERE i.object_id = o.object_id AND i.is_primary_key = 1 AND x.column_id = c.column_id) THEN 1 ELSE 0 END
         FROM sys.tables o JOIN sys.columns c ON c.object_id = o.object_id ${TYPES} WHERE o.schema_id = SCHEMA_ID(${s}) ORDER BY o.name, c.column_id`,
      ),
      await this.read(
        `SELECT f.name, o.name, pc.name, r.name, rc.name
         FROM sys.foreign_keys f JOIN sys.foreign_key_columns k ON k.constraint_object_id = f.object_id JOIN sys.tables o ON o.object_id = f.parent_object_id JOIN sys.tables r ON r.object_id = f.referenced_object_id AND r.schema_id = o.schema_id
         JOIN sys.columns pc ON pc.object_id = k.parent_object_id AND pc.column_id = k.parent_column_id JOIN sys.columns rc ON rc.object_id = k.referenced_object_id AND rc.column_id = k.referenced_column_id
         WHERE o.schema_id = SCHEMA_ID(${s}) ORDER BY o.name, f.name, k.constraint_column_id`,
      ),
    )
  }

  async columnNames(schema: string): Promise<Record<string, string[]>> {
    const rows = await this.read(
      `SELECT o.name, c.name FROM sys.all_objects o JOIN sys.all_columns c ON c.object_id = o.object_id WHERE o.schema_id = SCHEMA_ID(${n(schema)}) AND o.type IN ('U', 'V') ORDER BY o.name, c.column_id`,
    )
    const out: Record<string, string[]> = Object.create(null)
    for (const [table, name] of rows) (out[table!] ??= []).push(name!)
    return { ...out }
  }

  async definition(schema: string, object: Pick<DbObject, 'name' | 'kind' | 'signature' | 'table'>): Promise<string> {
    const name = qualified(schema, object.name, 'mssql')
    if (object.kind !== 'table') {
      const [row] = await this.read(`SELECT OBJECT_DEFINITION(OBJECT_ID(${n(name)})), OBJECT_ID(${n(name)})`)
      if (!row?.[1]) throw new DbError(`${object.name} no longer exists.`, { code: 'NOT_FOUND' })
      if (!row[0]) throw new DbError('This definition is encrypted, or your account may not see it.')
      return row[0].trim()
    }
    const detail = await this.describeTable(schema, object.name)
    const { id } = await this.relation(schema, object.name)
    const computed = new Map((await this.read(`SELECT name, definition + CASE WHEN is_persisted = 1 THEN ' PERSISTED' ELSE '' END FROM sys.computed_columns WHERE object_id = ${id}`)).map((r) => [r[0]!, r[1]!]))
    const identity = new Map((await this.read(`SELECT name, CAST(seed_value AS varchar(40)) + ',' + CAST(increment_value AS varchar(40)) FROM sys.identity_columns WHERE object_id = ${id}`)).map((r) => [r[0]!, r[1]!]))
    const checks = await this.read(`SELECT name, definition FROM sys.check_constraints WHERE parent_object_id = ${id} ORDER BY name`)
    // Filters and included columns are left out of the table's description, but not of the statement.
    const extras = new Map((await this.read(
      `SELECT i.name, COALESCE((SELECT ' INCLUDE (' + STUFF((SELECT ', ' + QUOTENAME(c.name) FROM sys.index_columns x JOIN sys.columns c ON c.object_id = x.object_id AND c.column_id = x.column_id
         WHERE x.object_id = i.object_id AND x.index_id = i.index_id AND x.is_included_column = 1 AND i.type NOT IN (5, 6) ORDER BY x.index_column_id FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, '') + ')'), '') + COALESCE(' WHERE ' + i.filter_definition, '')
       FROM sys.indexes i WHERE i.object_id = ${id} AND i.name IS NOT NULL`,
    )).map((r) => [r[0]!, r[1]!]))
    const list = (names: string[]): string => names.map((c) => quoteIdent(c, 'mssql')).join(', ')
    const lines = detail.columns.map((c) => {
      const q = `  ${quoteIdent(c.name, 'mssql')}`
      if (computed.has(c.name)) return `${q} AS ${computed.get(c.name)}`
      return `${q} ${c.type}${identity.has(c.name) ? ` IDENTITY(${identity.get(c.name)})` : ''} ${c.nullable ? 'NULL' : 'NOT NULL'}${c.default ? ` DEFAULT ${c.default}` : ''}`
    })
    for (const i of detail.indexes.filter((x) => x.constraint)) lines.push(`  CONSTRAINT ${quoteIdent(i.name, 'mssql')} ${i.primary ? 'PRIMARY KEY' : 'UNIQUE'} ${i.method.toUpperCase()} (${list(i.columns)})`)
    for (const k of detail.foreignKeys) {
      const action = (on: string, what: string): string => (what && what !== 'NO ACTION' ? ` ON ${on} ${what}` : '')
      lines.push(`  CONSTRAINT ${quoteIdent(k.name, 'mssql')} FOREIGN KEY (${list(k.columns)}) REFERENCES ${qualified(k.refSchema, k.refTable, 'mssql')} (${list(k.refColumns)})${action('UPDATE', k.onUpdate)}${action('DELETE', k.onDelete)}`)
    }
    for (const [check, body] of checks) lines.push(`  CONSTRAINT ${quoteIdent(check!, 'mssql')} CHECK ${body}`)
    return [
      '-- Rebuilt from the catalog. Storage options, triggers and rights are not included.',
      `CREATE TABLE ${name} (\n${lines.join(',\n')}\n);`,
      ...detail.indexes.filter((i) => !i.constraint).map((i) => `CREATE ${i.unique ? 'UNIQUE ' : ''}${i.method.replace(/,.*/, '').toUpperCase()} INDEX ${quoteIdent(i.name, 'mssql')} ON ${name}${i.method === 'clustered columnstore' ? '' : ` (${list(i.columns)})`}${extras.get(i.name) ?? ''};`),
    ].join('\n')
  }
}
