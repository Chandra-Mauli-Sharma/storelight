import type { Duplex } from 'node:stream'
import mysql, { type Connection, type ConnectionOptions } from 'mysql2'
import type { Diagram } from '../shared/diagram'
import { checksIn } from '../shared/checks'
import { judge, literal, quoteIdent, qualified } from '../shared/sql'
import type {
  Cell, ColumnKind, DbObject, ForeignKey, ObjectKind, ResultColumn, ResultSet, ServerInfo, TableCheck, TableDetail, TableIndex,
} from '../shared/types'
import {
  cellSize, clip, diagramOf, emptyResult, incomingKeys, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink,
} from './driver'
import { DbError } from './errors'
import { tlsOptions, type TlsOptions } from './tls'

/** Statements that report how many rows they changed. */
const CHANGES_ROWS = new Set(['INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'LOAD', 'WITH'])

const BINARY_CHARSET = 63
const TYPE_NAMES: Record<number, [string, ColumnKind]> = {
  0: ['decimal', 'number'], 1: ['tinyint', 'number'], 2: ['smallint', 'number'], 3: ['int', 'number'],
  4: ['float', 'number'], 5: ['double', 'number'], 6: ['null', 'other'], 7: ['timestamp', 'temporal'],
  8: ['bigint', 'number'], 9: ['mediumint', 'number'], 10: ['date', 'temporal'], 11: ['time', 'temporal'],
  12: ['datetime', 'temporal'], 13: ['year', 'number'], 15: ['varchar', 'text'], 16: ['bit', 'number'],
  242: ['vector', 'binary'], 245: ['json', 'json'], 246: ['decimal', 'number'], 247: ['enum', 'text'],
  248: ['set', 'text'], 249: ['tinytext', 'text'], 250: ['mediumtext', 'text'], 251: ['longtext', 'text'],
  252: ['text', 'text'], 253: ['varchar', 'text'], 254: ['char', 'text'], 255: ['geometry', 'other'],
}
const BINARY_NAMES: Record<number, string> = {
  249: 'tinyblob', 250: 'mediumblob', 251: 'longblob', 252: 'blob', 253: 'varbinary', 254: 'binary', 15: 'varbinary',
}

interface RawField {
  name: string
  columnType: number
  characterSet: number
  schema: string
  orgTable: string
  orgName: string
}
interface Header {
  affectedRows: number | string
  insertId: number | string
  info?: string
  warningStatus?: number
}
type Decode = (value: Buffer | null) => string | null

const hex: Decode = (b) => (b === null ? null : '0x' + b.toString('hex').toUpperCase())
const utf8: Decode = (b) => (b === null ? null : b.toString('utf8'))
const bits: Decode = (b) => (b === null ? null : b.length ? BigInt('0x' + b.toString('hex')).toString() : '0')

function describeField(field: RawField): { column: ResultColumn; decode: Decode } {
  const { column, decode } = describeType(field)
  if (field.orgTable && field.orgName) column.origin = { schema: field.schema, table: field.orgTable, column: field.orgName }
  return { column, decode }
}

function describeType(field: RawField): { column: ResultColumn; decode: Decode } {
  const binaryName = field.characterSet === BINARY_CHARSET ? BINARY_NAMES[field.columnType] : undefined
  if (binaryName) return { column: { name: field.name, type: binaryName, kind: 'binary' }, decode: hex }
  const [type, kind] = TYPE_NAMES[field.columnType] ?? ['unknown', 'other']
  const decode = field.columnType === 16 ? bits : field.columnType === 255 || kind === 'binary' ? hex : utf8
  return { column: { name: field.name, type, kind }, decode }
}

export function mysqlKind(dataType: string): ColumnKind {
  const t = dataType.toLowerCase()
  if (/^(?:tinyint|smallint|mediumint|int|bigint|decimal|float|double|bit|year)/.test(t)) return 'number'
  if (/blob$|binary$|^vector/.test(t)) return 'binary'
  if (/^(?:date|datetime|timestamp|time)$/.test(t)) return 'temporal'
  if (t === 'json') return 'json'
  if (/^(?:geometry|point|linestring|polygon|multi|geomcollection)/.test(t)) return 'other'
  return 'text'
}

function connect(options: ConnectionOptions): Promise<Connection> {
  return new Promise((resolve, reject) => {
    const connection = mysql.createConnection(options)
    connection.on('error', () => {})
    // MySQL speaks first. A server of another kind waits instead, which is not the silence of a firewall.
    let reached = false
    ;(connection as unknown as { stream?: { once?: (event: string, then: () => void) => void } }).stream?.once?.('connect', () => { reached = true })
    connection.connect((error) => {
      if (error) {
        connection.destroy()
        reject(reached && (error as { code?: string }).code === 'ETIMEDOUT' ? new Error('The server sent no greeting in time') : error)
      } else resolve(connection)
    })
  })
}

/** Whether the server refused a connection because too many are open. The first code also stands for other limits, such as queries in an hour. */
function isFull(error: unknown): boolean {
  const { code, message } = error as { code?: string; message?: string }
  return code === 'ER_TOO_MANY_USER_CONNECTIONS' || code === 'ER_CON_COUNT_ERROR' || (code === 'ER_USER_LIMIT_REACHED' && /max_user_connections/.test(message ?? ''))
}

/** Connects, and gives up idle connections of this app when the server allows no more. */
async function dialServer(options: OpenOptions, wait = true): Promise<{ connection: Connection; encrypted: boolean }> {
  const since = wait ? Date.now() : null
  for (;;) {
    try {
      return await dialOnce(options)
    } catch (error) {
      if (!isFull(error)) throw error
      if (await options.makeRoom?.(since)) continue
      const { code, sqlMessage, message } = error as { code: string; sqlMessage?: string; message: string }
      throw new DbError(sqlMessage || message, { code, hint: 'The server allows no more connections, and Storelight has no idle one left to close. Close tabs of this connection that hold a transaction, variables or temporary tables, or other programs that use the same user.' })
    }
  }
}

async function dialOnce(options: OpenOptions): Promise<{ connection: Connection; encrypted: boolean }> {
  const { profile, secrets, database } = options
  const attempt = async (tls: TlsOptions | null): Promise<Connection> => {
    const stream: Duplex | undefined = await options.dial?.()
    const config: ConnectionOptions = {
      host: profile.host,
      port: profile.port,
      user: profile.user,
      password: secrets.password ?? '',
      connectTimeout: profile.connectTimeoutMs,
      charset: 'utf8mb4',
      multipleStatements: false,
      disableEval: true,
      enableKeepAlive: true,
      keepAliveInitialDelay: 30_000,
      supportBigNumbers: true,
      bigNumberStrings: true,
      // Without this a hostile server could ask for files from this computer.
      flags: ['-LOCAL_FILES'],
    }
    if (database) config.database = database
    // The token of AWS goes as it is, which is only safe when it is encrypted on the way.
    if (profile.aws && tls) config.enableCleartextPlugin = true
    if (stream) config.stream = stream
    if (tls) config.ssl = { ...tls, verifyIdentity: tls.rejectUnauthorized } as NonNullable<ConnectionOptions['ssl']>
    return connect(config)
  }

  const tls = await tlsOptions(profile)
  if (!tls) return { connection: await attempt(null), encrypted: false }
  try {
    return { connection: await attempt(tls), encrypted: true }
  } catch (error) {
    if ((error as { code?: string }).code !== 'HANDSHAKE_NO_SSL_SUPPORT') throw error
    if (profile.tls.mode !== 'prefer') {
      throw new DbError('This server does not support encrypted connections.', { code: 'TLS_UNSUPPORTED' })
    }
    return { connection: await attempt(null), encrypted: false }
  }
}

export class MysqlSession implements DbSession {
  private dead = false
  private cancelRequested = false
  private killing: Promise<void> | null = null
  private running = false
  /** Ends the statement that is running, because its answer can no longer come. */
  private lost: ((error: Error) => void) | null = null

  private constructor(
    private readonly connection: Connection,
    private readonly options: OpenOptions,
    private readonly encrypted: boolean,
    private readonly mariadb: boolean,
  ) {
    const died = (error?: Error): void => {
      this.dead = true
      // The driver tells the connection when the server goes away, and not the statement that waits for it.
      this.lost?.(error instanceof Error ? error : new DbError('The connection to the server was lost.', { code: 'CONNECTION_LOST' }))
    }
    connection.on('error', died)
    connection.on('end', died)
    ;(connection as unknown as { stream: Duplex }).stream.on('close', () => died())
  }

  static async open(options: OpenOptions): Promise<MysqlSession> {
    const { connection, encrypted } = await dialServer(options)
    const version = (connection as unknown as { _handshakePacket: { serverVersion: string } })._handshakePacket.serverVersion
    const mariadb = /mariadb/i.test(version)
    const session = new MysqlSession(connection, options, encrypted, mariadb)
    try {
      const { readOnly, statementTimeoutMs } = options.profile
      if (readOnly) await session.execute('SET SESSION TRANSACTION READ ONLY', { maxRows: 0 })
      if (statementTimeoutMs > 0) {
        await session.execute(
          mariadb ? `SET SESSION max_statement_time = ${statementTimeoutMs / 1000}` : `SET SESSION max_execution_time = ${statementTimeoutMs}`,
          { maxRows: 0 },
        )
      }
      return session
    } catch (error) {
      await session.close()
      throw error
    }
  }

  get alive(): boolean {
    return !this.dead
  }

  readonly transactionFailed = false

  get inTransaction(): boolean {
    // SERVER_STATUS_IN_TRANS, which the server reports after every statement.
    return ((this.connection as unknown as { serverStatus: number }).serverStatus & 1) === 1
  }

  execute(sql: string, { maxRows }: ExecuteOptions): Promise<ResultSet[]> {
    const { effect, verb } = judge(sql, 'mysql')
    // Stopping early is only safe when the statement has no side effects to roll back.
    const mayStopEarly = effect === 'read' && verb !== 'FETCH'
    const started = performance.now()
    this.begin()

    return new Promise<ResultSet[]>((resolve, reject) => {
      const sets: ResultSet[] = []
      let current: ResultSet | null = null
      let decoders: Decode[] = []
      let size = 0
      let warnings = 0
      let stoppedEarly = false
      let failure: Error | null = null
      let settled = false

      const finish = async (): Promise<void> => {
        if (settled) return
        settled = true
        // The kill must land before anything else runs on this connection.
        await this.killing?.catch(() => {})
        const cancelled = this.cancelRequested
        this.finish()
        const interrupted = ['ER_QUERY_INTERRUPTED', 'ER_CONNECTION_KILLED'].includes((failure as { code?: string } | null)?.code ?? '')
        if (failure && !(interrupted && (stoppedEarly || (cancelled && sets.length > 0)))) {
          reject(cancelled && interrupted ? new DbError('Cancelled.', { code: 'CANCELLED' }) : failure)
          return
        }
        const durationMs = performance.now() - started
        for (const set of sets) {
          set.durationMs = durationMs
          set.cancelled = cancelled
        }
        const last = sets.at(-1)
        if (warnings > 0 && last && !this.dead) last.notices.push(...(await this.warnings()))
        resolve(sets)
      }

      const query = this.connection.query({ sql, rowsAsArray: true, typeCast: (field) => field.buffer() })
      query.on('fields', (fields: unknown) => {
        if (!fields) {
          current = null
          return
        }
        const described = (fields as RawField[]).map(describeField)
        decoders = described.map((d) => d.decode)
        current = { ...emptyResult(sql), columns: described.map((d) => d.column) }
        sets.push(current)
      })
      query.on('result', (row: unknown) => {
        if (!current) {
          const header = row as Header
          warnings += header.warningStatus ?? 0
          // CALL ends with a status that adds nothing once it has returned rows.
          if (verb === 'CALL' && sets.length > 0) return
          const insertId = String(header.insertId ?? '0')
          sets.push({
            ...emptyResult(sql),
            // The server says 0 for a statement that has nothing to do with rows, such as DROP or SET.
            affected: Number(header.affectedRows) || (CHANGES_ROWS.has(verb) ? 0 : null),
            insertId: insertId === '0' ? null : insertId,
            notices: header.info ? [header.info.trim()] : [],
          })
          return
        }
        if (current.truncated) return
        if (current.rows.length >= maxRows || size > MAX_RESULT_CHARS) {
          current.truncated = true
          if (mayStopEarly) {
            stoppedEarly = true
            void this.kill()
          }
          return
        }
        const cells = (row as (Buffer | null)[]).map((value, i) => clip(decoders[i]!(value)))
        for (const cell of cells) size += cellSize(cell)
        current.rows.push(cells)
      })
      query.on('error', (error: Error) => {
        failure = error
        void finish()
      })
      query.on('end', () => void finish())
      this.lost = (error) => {
        failure ??= error
        void finish()
      }
    })
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    this.begin()
    const query = this.connection.query({ sql, rowsAsArray: true, typeCast: (field) => field.buffer() })
    let decoders: Decode[] = []
    let columns: ResultColumn[] | null = null
    query.on('fields', (fields: unknown) => {
      if (!fields || columns) return
      const described = (fields as RawField[]).map(describeField)
      decoders = described.map((d) => d.decode)
      columns = described.map((d) => d.column)
    })
    const readable = query.stream({ highWaterMark: 500 })
    this.lost = (error) => void readable.destroy(error)
    const abort = (): void => void this.kill()
    signal.addEventListener('abort', abort, { once: true })
    try {
      let batch: Cell[][] = []
      let sentColumns = false
      const flush = async (): Promise<void> => {
        if (!sentColumns && columns) {
          await sink.columns(columns)
          sentColumns = true
        }
        if (batch.length) await sink.rows(batch)
        batch = []
      }
      for await (const row of readable) {
        if (!columns) throw new DbError('Only statements that return rows can be exported.')
        batch.push((row as (Buffer | null)[]).map((value, i) => decoders[i]!(value)))
        if (batch.length >= 500) await flush()
      }
      await flush()
      signal.throwIfAborted()
    } catch (error) {
      // Leaving rows unread would desynchronise the connection, so drop it.
      this.dead = true
      this.connection.destroy()
      signal.throwIfAborted()
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
      await this.killing?.catch(() => {})
      this.finish()
    }
  }

  async cancel(): Promise<void> {
    if (!this.running) return
    this.cancelRequested = true
    await this.kill()
  }

  private begin(): void {
    if (this.dead) throw new DbError('The connection to the server was lost.', { code: 'CONNECTION_LOST' })
    if (this.running) throw new DbError('This tab is already running a statement.', { code: 'BUSY' })
    this.running = true
    this.cancelRequested = false
    this.killing = null
  }

  private finish(): void {
    this.running = false
    this.lost = null
    this.killing = null
  }

  private kill(): Promise<void> {
    this.killing ??= (async () => {
      // Millions of rows can already be on their way, and reading them would leave no time to stop the query.
      this.connection.pause()
      try {
        const { connection } = await dialServer({ ...this.options, database: '' }, false)
        await new Promise<void>((resolve, reject) => {
          connection.query(`KILL QUERY ${Number(this.connection.threadId)}`, (error) => (error ? reject(error) : resolve()))
        }).finally(() => connection.end())
      } catch {
        // No second connection is available, so closing this one is the only way to stop.
        this.dead = true
        this.connection.destroy()
      }
      if (!this.dead) this.connection.resume()
    })()
    return this.killing
  }

  private async warnings(): Promise<string[]> {
    try {
      const [set] = await this.execute('SHOW WARNINGS LIMIT 20', { maxRows: 20 })
      return set!.rows.map((r) => `${String(r[0])} ${String(r[1])}: ${String(r[2])}`)
    } catch {
      return []
    }
  }

  async useDatabase(name: string): Promise<void> {
    await this.execute(`USE ${quoteIdent(name, 'mysql')}`, { maxRows: 0 })
  }

  close(): Promise<void> {
    if (this.dead) return Promise.resolve()
    this.dead = true
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.connection.destroy()
        resolve()
      }, 1500)
      this.connection.end(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  private async read(sql: string): Promise<(string | null)[][]> {
    const [set] = await this.execute(sql, { maxRows: 200_000 })
    return (set?.rows ?? []) as (string | null)[][]
  }

  async serverInfo(): Promise<ServerInfo> {
    const [info] = await this.read('SELECT VERSION(), DATABASE()')
    const databases = (await this.read('SHOW DATABASES')).map((r) => r[0]!)
    const system = new Set(['information_schema', 'mysql', 'performance_schema', 'sys'])
    databases.sort((a, b) => Number(system.has(a)) - Number(system.has(b)) || a.localeCompare(b))
    return {
      version: info?.[0] ?? '',
      flavor: this.mariadb ? 'MariaDB' : 'MySQL',
      encrypted: this.encrypted,
      database: info?.[1] ?? '',
      databases,
      schemas: databases,
    }
  }

  async listObjects(schema: string): Promise<DbObject[]> {
    const s = literal(schema, 'text', 'mysql')
    const tables = await this.read(
      `SELECT TABLE_NAME, TABLE_TYPE, TABLE_ROWS, DATA_LENGTH + INDEX_LENGTH FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${s} ORDER BY TABLE_NAME`,
    )
    const routines = await this.read(
      `SELECT ROUTINE_NAME, ROUTINE_TYPE FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ${s} ORDER BY ROUTINE_NAME`,
    )
    const parameters = await this.read(
      `SELECT ROUTINE_TYPE, SPECIFIC_NAME, PARAMETER_MODE, PARAMETER_NAME, DTD_IDENTIFIER FROM information_schema.PARAMETERS
       WHERE SPECIFIC_SCHEMA = ${s} AND ORDINAL_POSITION > 0 ORDER BY SPECIFIC_NAME, ORDINAL_POSITION`,
    )
    const signature = (type: string, name: string): string =>
      parameters.filter((p) => p[0] === type && p[1] === name).map(([, , mode, arg, dataType]) => `${mode && mode !== 'IN' ? `${mode} ` : ''}${arg} ${dataType}`).join(', ')
    const events = await this.read(`SELECT EVENT_NAME FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ${s} ORDER BY EVENT_NAME`)
    const triggers = await this.read(`SELECT TRIGGER_NAME, EVENT_OBJECT_TABLE FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ${s} ORDER BY TRIGGER_NAME`)
    return [
      ...tables.map(([name, type, rows, size]): DbObject => {
        const view = type!.includes('VIEW')
        return {
          name: name!,
          kind: view ? 'view' : 'table',
          rowEstimate: view || rows == null ? null : Number(rows),
          sizeBytes: view || size == null ? null : Number(size),
        }
      }),
      ...routines.map(([name, type]): DbObject => ({
        name: name!, kind: type === 'PROCEDURE' ? 'procedure' : 'function', signature: signature(type!, name!), rowEstimate: null, sizeBytes: null,
      })),
      ...events.map(([name]): DbObject => ({ name: name!, kind: 'event', rowEstimate: null, sizeBytes: null })),
      ...triggers.map(([name, table]): DbObject => ({ name: name!, kind: 'trigger', table: table!, rowEstimate: null, sizeBytes: null })),
    ]
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const where = `TABLE_SCHEMA = ${literal(schema, 'text', 'mysql')} AND TABLE_NAME = ${literal(table, 'text', 'mysql')}`
    const [type] = await this.read(`SELECT TABLE_TYPE FROM information_schema.TABLES WHERE ${where}`)
    if (!type) throw new DbError(`${schema}.${table} no longer exists.`, { code: 'NOT_FOUND' })
    const columns = await this.read(
      `SELECT COLUMN_NAME, COLUMN_TYPE, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA, COLUMN_COMMENT, GENERATION_EXPRESSION
       FROM information_schema.COLUMNS WHERE ${where} ORDER BY ORDINAL_POSITION`,
    )
    const stats = await this.read(
      `SELECT INDEX_NAME, COLUMN_NAME, NON_UNIQUE, INDEX_TYPE, SUB_PART FROM information_schema.STATISTICS WHERE ${where} ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
    )
    const keys = await this.read(
      `SELECT k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME, r.UPDATE_RULE, r.DELETE_RULE
       FROM information_schema.KEY_COLUMN_USAGE k
       JOIN information_schema.REFERENTIAL_CONSTRAINTS r
         ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME
       WHERE k.${where.replace('AND ', 'AND k.')} AND k.REFERENCED_TABLE_NAME IS NOT NULL
       ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
    )

    const incoming = await this.read(
      `SELECT CONSTRAINT_NAME, TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE
       WHERE REFERENCED_TABLE_SCHEMA = ${literal(schema, 'text', 'mysql')} AND REFERENCED_TABLE_NAME = ${literal(table, 'text', 'mysql')}
       ORDER BY TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`,
    )

    // The catalog of the two servers differs here, and older ones have none. The statement says it on every version.
    const [made] = type[0]!.includes('VIEW') ? [] : await this.read(`SHOW CREATE TABLE ${qualified(schema, table, 'mysql')}`)
    const checks = made?.[1] ? checksIn(made[1], 'mysql').map((c): TableCheck => ({
      name: c.name ?? c.column ?? '', sql: c.sql.replace(/\b_utf8mb[34](?=')/g, ''),
      ...(c.column !== null ? { fixed: `It is a part of the column ${c.column}.` } : {}),
    })) : []

    const indexes = new Map<string, TableIndex & { partial: boolean }>()
    for (const [name, column, nonUnique, method, subPart] of stats) {
      const index = indexes.get(name!) ?? {
        name: name!, columns: [], unique: nonUnique === '0', primary: name === 'PRIMARY', method: method!, partial: false,
      }
      index.columns.push(column ?? '(expression)')
      if (subPart !== null || column === null) index.partial = true
      indexes.set(name!, index)
    }
    const foreignKeys = new Map<string, ForeignKey>()
    for (const [name, column, refSchema, refTable, refColumn, onUpdate, onDelete] of keys) {
      const fk = foreignKeys.get(name!) ?? {
        name: name!, columns: [], refSchema: refSchema!, refTable: refTable!, refColumns: [], onUpdate: onUpdate!, onDelete: onDelete!,
      }
      fk.columns.push(column!)
      fk.refColumns.push(refColumn!)
      foreignKeys.set(name!, fk)
    }

    const cols = columns.map(([name, columnType, dataType, nullable, def, , extra, comment, generation]) => ({
      name: name!,
      type: columnType!,
      kind: mysqlKind(dataType!),
      nullable: nullable === 'YES',
      default: def === 'NULL' && this.mariadb ? null : (def ?? null),
      primaryKey: indexes.get('PRIMARY')?.columns.includes(name!) ?? false,
      generated: Boolean(generation),
      autoIncrement: (extra ?? '').includes('auto_increment'),
      comment: comment ?? '',
    }))
    const required = new Set(cols.filter((c) => !c.nullable).map((c) => c.name))
    const all = [...indexes.values()]
    const key =
      all.find((i) => i.primary && !i.partial) ??
      all.find((i) => i.unique && !i.partial && i.columns.every((c) => required.has(c)))
    return {
      schema,
      name: table,
      kind: type[0]!.includes('VIEW') ? 'view' : 'table',
      columns: cols,
      indexes: all.map(({ partial: _partial, ...index }) => index),
      foreignKeys: [...foreignKeys.values()],
      ...(type[0]!.includes('VIEW') ? {} : { checks }),
      referencedBy: incomingKeys(incoming),
      rowKey: key?.columns ?? [],
    }
  }

  async diagram(schema: string): Promise<Diagram> {
    const s = literal(schema, 'text', 'mysql')
    return diagramOf(
      await this.read(
        `SELECT c.TABLE_NAME, c.COLUMN_NAME, c.COLUMN_TYPE, IF(c.COLUMN_KEY = 'PRI', '1', '0') FROM information_schema.COLUMNS c
         JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME AND t.TABLE_TYPE = 'BASE TABLE'
         WHERE c.TABLE_SCHEMA = ${s} ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`,
      ),
      await this.read(
        `SELECT CONSTRAINT_NAME, TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE
         WHERE TABLE_SCHEMA = ${s} AND REFERENCED_TABLE_SCHEMA = ${s} ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`,
      ),
    )
  }

  async columnNames(schema: string): Promise<Record<string, string[]>> {
    const rows = await this.read(
      `SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${literal(schema, 'text', 'mysql')} ORDER BY TABLE_NAME, ORDINAL_POSITION`,
    )
    const out: Record<string, string[]> = Object.create(null)
    for (const [table, column] of rows) (out[table!] ??= []).push(column!)
    return { ...out }
  }

  async definition(schema: string, object: { name: string; kind: ObjectKind }): Promise<string> {
    const what = { table: 'TABLE', view: 'VIEW', 'materialized view': 'VIEW', procedure: 'PROCEDURE', function: 'FUNCTION', trigger: 'TRIGGER', event: 'EVENT', package: 'PACKAGE' }[object.kind]
    const [row] = await this.read(`SHOW CREATE ${what} ${qualified(schema, object.name, 'mysql')}`)
    const text = row?.[what === 'TABLE' || what === 'VIEW' ? 1 : what === 'EVENT' ? 3 : 2]
    if (!text) throw new DbError('Your account is not allowed to see this definition.')
    return text
  }
}
