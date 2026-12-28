import { access, constants, realpath } from 'node:fs/promises'
import type { Diagram } from '../shared/diagram'
import { withoutBrackets } from '../shared/checks'
import { motherDuckOf } from '../shared/motherduck'
import { judge, literal } from '../shared/sql'
import type { ColumnKind, DbObject, ForeignKey, ObjectKind, ResultSet, ServerInfo, TableDetail, TableIndex } from '../shared/types'
import { clip, diagramOf, emptyResult, incomingKeys, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import type { DuckColumn, DuckReply, DuckRequest, DuckResult } from './duckdbHost'
import { DbError } from './errors'
import { sqlitePath } from './sqlite'

/** The process that DuckDB runs in. The app and the tests start it in different ways. */
export interface DuckProcess {
  send(message: DuckRequest): void
  onMessage(listener: (reply: DuckReply) => void): void
  onExit(listener: () => void): void
  kill(): void
}
let start: (() => DuckProcess) | null = null
export const setDuckdbProcess = (spawn: () => DuckProcess): void => { start = spawn }

type Request = DuckRequest extends infer R ? (R extends { id: number } ? Omit<R, 'id' | 'session'> : never) : never

const IDLE_MS = 30_000

export function duckdbKind(type: string): ColumnKind {
  const t = type.toUpperCase()
  if (/^(?:.*\]|STRUCT|MAP|UNION|LIST|VARIANT|GEOMETRY)/.test(t)) return 'other'
  if (/^(?:U?(?:TINY|SMALL|BIG|HUGE)?INT\b|U?INTEGER|DECIMAL|NUMERIC|FLOAT|DOUBLE|REAL|BIGNUM)/.test(t)) return 'number'
  if (/^(?:VARCHAR|CHAR|TEXT|STRING|ENUM|UUID)/.test(t)) return t === 'UUID' ? 'other' : 'text'
  if (t === 'JSON') return 'json'
  if (t === 'BOOLEAN') return 'boolean'
  if (t === 'BLOB') return 'binary'
  if (/^(?:DATE|TIME)/.test(t)) return 'temporal'
  return t ? 'other' : 'text'
}
/** Names inside a type, such as the values of an ENUM, keep their case. */
export const typeName = (type: string): string => type.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|[^'"]+/g, (part) => (/^['"]/.test(part) ? part : part.toLowerCase()))
const resultColumn = ({ name, type }: DuckColumn): ResultSet['columns'][number] => ({ name, type: typeName(type), kind: duckdbKind(type) })

export function friendly({ message: given, interrupted }: { message: string; interrupted?: boolean }, sql = ''): DbError {
  const message = given.replace(/^Failed to \w+ statements?: /i, '')
  if (interrupted) return new DbError('Cancelled.', { code: 'CANCELLED' })
  if (/could not set lock|conflicting lock|being used by another process/i.test(message)) return new DbError('Another program has this file open. DuckDB lets only one program write to a file, so close it there and try again.', { code: 'DUCKDB_LOCKED' })
  if (/motherduck/i.test(message) && /could not establish connection|failed to download|could not connect|HTTP Error|unavailable/i.test(message)) return new DbError('MotherDuck cannot be reached. DuckDB needs extensions.duckdb.org the first time and api.motherduck.com each time, and a firewall or a proxy may be in the way.', { code: 'UNREACHABLE', detail: message })
  if (/motherduck|\bjwt\b/i.test(message) && /token|authenticat|unauthori[sz]ed|sign.?in/i.test(message)) return new DbError('MotherDuck did not accept this token.', { code: 'AUTHENTICATION_FAILED', detail: message })
  if (/not a valid DuckDB database file/i.test(message)) return new DbError('This file is not a DuckDB database, or it is encrypted.', { code: 'DUCKDB_INVALID' })
  if (/version number|storage version|newer version of DuckDB/i.test(message)) return new DbError('This file was made by another version of DuckDB, which this one cannot read.', { code: 'DUCKDB_VERSION', detail: message })
  const [, text = message, line, shown, caret] = /^([\s\S]*?)\s*\n\s*LINE (\d+): (.*)\n( *)\^/.exec(message) ?? []
  // A long line is shortened in the message, and then the place in it is not known.
  if (line === undefined || !caret || shown!.startsWith('...')) return new DbError(text)
  const before = sql.split('\n').slice(0, Number(line) - 1).reduce((sum, l) => sum + l.length + 1, 0)
  return new DbError(text, { position: before + Math.max(0, caret.length - `LINE ${line}: `.length) })
}

/**
 * All sessions on one file. A file that is only read can be open in other programs too, but
 * the first session that writes needs it alone, so the ones that read then move over.
 */
class Host {
  static readonly open = new Map<string, Host>()
  static async for(path: string, readOnly: boolean, token = ''): Promise<Host> {
    // Two people can have a database with the same name at MotherDuck.
    const key = `${path}\n${token}`
    const found = Host.open.get(key)
    if (found && (readOnly || !found.readOnly)) return found
    if (found) {
      if ([...found.sessions.values()].some((s) => s.busy)) throw new DbError('Another tab is reading this file. Try again when it has finished.', { code: 'BUSY' })
      await found.stop()
    }
    // Another session may have come first while that process ended.
    const now = Host.open.get(key)
    if (now) return Host.for(path, readOnly, token)
    return new Host(key, readOnly)
  }

  readonly sessions = new Map<number, DuckdbSession>()
  private readonly waiting = new Map<number, { resolve: (r: DuckResult) => void; reject: (e: Error) => void; sql: string; session: number }>()
  private readonly child: DuckProcess
  private readonly gone: Promise<void>
  private nextId = 0
  private idle: NodeJS.Timeout | null = null
  private ended = false

  private constructor(private readonly key: string, readonly readOnly: boolean) {
    if (!start) throw new Error('DuckDB was not set up.')
    Host.open.set(key, this)
    this.child = start()
    this.child.onMessage((reply) => {
      const waiting = this.waiting.get(reply.id)
      if (!waiting) return
      this.waiting.delete(reply.id)
      if (reply.result) waiting.resolve(reply.result)
      else {
        this.sessions.get(reply.session)?.afterError(reply.error!.failed)
        waiting.reject(friendly(reply.error!, waiting.sql))
      }
    })
    this.gone = new Promise((resolve) => this.child.onExit(() => { this.end(); resolve() }))
  }

  private end(): void {
    if (this.ended) return
    this.ended = true
    if (this.idle) clearTimeout(this.idle)
    if (Host.open.get(this.key) === this) Host.open.delete(this.key)
    for (const session of [...this.sessions.values()]) session.lost()
    this.sessions.clear()
    for (const { reject } of this.waiting.values()) reject(new DbError('DuckDB stopped unexpectedly.', { code: 'CONNECTION_LOST' }))
    this.waiting.clear()
  }

  /** The file is free for others once the process has ended. */
  stop(): Promise<void> {
    if (!this.ended) {
      this.end()
      this.child.send({ id: 0, session: 0, op: 'end' })
      const late = setTimeout(() => this.child.kill(), 3000)
      void this.gone.then(() => clearTimeout(late))
    }
    return this.gone
  }

  ask(session: number, request: Request): Promise<DuckResult> {
    if (this.ended) return Promise.reject(new DbError('DuckDB stopped unexpectedly.', { code: 'CONNECTION_LOST' }))
    return new Promise((resolve, reject) => {
      const id = ++this.nextId
      this.waiting.set(id, { resolve, reject, session, sql: 'sql' in request ? request.sql : '' })
      this.child.send({ ...request, id, session } as DuckRequest)
    })
  }

  /** Lets the file go when nothing needs it for a while, so that other programs can use it. */
  rest(): void {
    if (this.idle) clearTimeout(this.idle)
    const free = (): boolean => [...this.sessions.values()].every((s) => !s.busy && !s.keeps)
    if (!free()) return
    this.idle = setTimeout(() => { if (free()) void this.stop() }, this.sessions.size ? IDLE_MS : 1000)
    this.idle.unref()
  }
}

/** Ends every process, so that no file stays locked. */
export const closeDuckdb = async (): Promise<void> => { await Promise.all([...Host.open.values()].map((h) => h.stop())) }

let nextSession = 0

export class DuckdbSession implements DbSession {
  private readonly id = ++nextSession
  private host: Host | null = null
  private dead = false
  private running = false
  private transaction = false
  private failed = false
  /** Holds something that a new process would not have, such as a temporary table or a setting. */
  private sticky = false

  /** The database at MotherDuck, as its name is really written. */
  private there = ''

  private constructor(private readonly path: string, private readonly readOnly: boolean, private readonly limit: number, private readonly token = '') {}

  static async open(options: OpenOptions): Promise<DuckdbSession> {
    const { file = '', readOnly, statementTimeoutMs } = options.profile
    const name = motherDuckOf(file)
    if (name !== null) {
      const token = options.secrets.password?.trim()
      // Without one, DuckDB would open a browser by itself and wait for it.
      if (!token) throw new DbError('Enter an access token of MotherDuck.', { code: 'AUTHENTICATION_FAILED' })
      // Only this database, and what a tab attaches is not kept for the next time.
      return DuckdbSession.tried(new DuckdbSession(`md:${name}?attach_mode=single`, readOnly, statementTimeoutMs, token))
    }
    const given = sqlitePath(file)
    // DuckDB would otherwise create an empty database wherever a path is mistyped.
    const path = await realpath(given).catch(() => { throw new DbError(`There is no file at ${file}.`, { code: 'DUCKDB_CANTOPEN' }) })
    const writable = !readOnly && (await access(path, constants.W_OK).then(() => true, () => false))
    return DuckdbSession.tried(new DuckdbSession(path, !writable, statementTimeoutMs))
  }
  private static async tried(session: DuckdbSession): Promise<DuckdbSession> {
    try {
      const [[name]] = (await session.read('SELECT current_database()')) as [[string]]
      if (session.token) session.there = name
      return session
    } catch (error) {
      await session.close()
      throw error
    }
  }

  get alive(): boolean { return !this.dead }
  get inTransaction(): boolean { return this.transaction }
  get transactionFailed(): boolean { return this.failed }
  get busy(): boolean { return this.running }
  get keeps(): boolean { return this.transaction || this.sticky }

  /** The process has gone. That only matters to a session that kept something in it. */
  lost(): void {
    this.host = null
    if (this.keeps) this.dead = true
  }

  afterError(failed: boolean): void { this.failed = this.transaction && failed }

  /** Runs one piece of work at a time, and stops it when it takes longer than the limit. */
  private async work<T>(job: (host: Host) => Promise<T>): Promise<T> {
    if (this.dead) throw new DbError('The database file was closed.', { code: 'CONNECTION_LOST' })
    if (this.running) throw new DbError('This tab is already running a statement.', { code: 'BUSY' })
    this.running = true
    let late = false
    let timer: NodeJS.Timeout | null = null
    try {
      if (!this.host) {
        const host = await Host.for(this.path, this.readOnly, this.token)
        host.sessions.set(this.id, this)
        this.host = host
        await host.ask(this.id, { op: 'open', path: this.path, readOnly: this.readOnly, ...(this.token ? { token: this.token } : {}) }).catch(async (error: unknown) => {
          host.sessions.delete(this.id)
          this.host = null
          if (!host.sessions.size) await host.stop()
          throw error
        })
      }
      if (this.limit > 0) timer = setTimeout(() => { late = true; void this.cancel() }, this.limit)
      return await job(this.host)
    } catch (error) {
      if (late) throw new DbError(`Stopped after ${this.limit / 1000} seconds, the limit set for this connection.`, { code: 'TIMEOUT' })
      throw error
    } finally {
      if (timer) clearTimeout(timer)
      this.running = false
      this.host?.rest()
    }
  }

  execute(sql: string, { maxRows, readOnly = false }: ExecuteOptions): Promise<ResultSet[]> {
    const { effect, verb } = judge(sql, 'duckdb')
    const started = performance.now()
    return this.work(async (host) => {
      const result = await host.ask(this.id, { op: 'run', sql, maxRows: effect === 'read' ? maxRows : Math.max(maxRows, 1000), maxChars: MAX_RESULT_CHARS, inside: readOnly })
      if (/^(?:BEGIN|START)$/.test(verb)) this.transaction = true
      else if (/^(?:COMMIT|END|ROLLBACK|ABORT)$/.test(verb)) { this.transaction = false; this.failed = false }
      else if (effect === 'session' || effect === 'unknown' || (effect === 'schema' && /\btemp(?:orary)?\b/i.test(sql))) this.sticky = true
      return [{
        ...emptyResult(sql),
        columns: result.columns.map(resultColumn),
        rows: result.rows.map((row) => row.map(clip)),
        truncated: result.truncated,
        affected: effect !== 'write' ? null : result.changes === null ? (result.columns.length ? result.rows.length : null) : Number(result.changes),
        durationMs: performance.now() - started,
      }]
    }).catch((error: unknown) => {
      // A transaction that could not be committed is over.
      if (/^(?:COMMIT|END)$/.test(verb) && this.transaction && !this.failed) this.transaction = false
      throw error
    })
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const abort = (): void => void this.cancel()
    signal.addEventListener('abort', abort, { once: true })
    try {
      await this.work(async (host) => {
        const { columns } = await host.ask(this.id, { op: 'start', sql })
        await sink.columns(columns.map(resultColumn))
        for (;;) {
          const { rows, truncated } = await host.ask(this.id, { op: 'next', count: 500 })
          if (rows.length) await sink.rows(rows)
          signal.throwIfAborted()
          if (!truncated) return
        }
      })
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  async cancel(): Promise<void> {
    if (this.running && this.host) await this.host.ask(this.id, { op: 'cancel' }).catch(() => {})
  }

  /** A file holds one database. */
  useDatabase(): Promise<void> { return Promise.resolve() }

  async close(): Promise<void> {
    this.dead = true
    const { host } = this
    if (!host) return
    this.host = null
    await host.ask(this.id, { op: 'close' }).catch(() => {})
    host.sessions.delete(this.id)
    host.rest()
  }

  private async read(sql: string): Promise<(string | null)[][]> {
    const [set] = await this.execute(sql, { maxRows: 200_000 })
    return set!.rows as (string | null)[][]
  }

  async serverInfo(): Promise<ServerInfo> {
    const [[version, database]] = (await this.read(`SELECT version(), ${this.there ? literal(this.there, 'text', 'duckdb') : FIRST}`)) as [[string, string]]
    // Attached databases belong to one tab, so only the file itself is listed.
    const schemas = await this.read(`SELECT schema_name FROM duckdb_schemas() WHERE database_name = ${literal(database, 'text', 'duckdb')} ORDER BY schema_name <> 'main', schema_name`)
    return { version: version.replace(/^v/, ''), flavor: 'DuckDB', ...(this.there ? { service: 'MotherDuck' } : {}), encrypted: this.there !== '', database, databases: [database], schemas: schemas.map((r) => r[0]!) }
  }

  async listObjects(schema: string): Promise<DbObject[]> {
    const at = this.at(schema)
    const rows = await this.read(`SELECT table_name, 'table', estimated_size FROM duckdb_tables() WHERE ${at} UNION ALL SELECT view_name, 'view', NULL FROM duckdb_views() WHERE ${at} AND NOT internal ORDER BY 1`)
    const macros = await this.read(`SELECT function_name, function_type, array_to_string(parameters, ', ') FROM duckdb_functions() WHERE ${at} AND NOT internal AND function_type IN ('macro', 'table_macro') ORDER BY 1`)
    const triggers = await this.read(`SELECT trigger_name, table_name FROM duckdb_triggers() WHERE ${at} ORDER BY 1`)
    return [
      ...rows.map(([name, kind, count]): DbObject => ({ name: name!, kind: kind as ObjectKind, rowEstimate: count === null ? null : Number(count), sizeBytes: null })),
      ...macros.map(([name, kind, signature]): DbObject => ({ name: name!, kind: 'function', signature: signature ?? '', ...(kind === 'table_macro' ? { rows: true as const } : {}), rowEstimate: null, sizeBytes: null })),
      ...triggers.map(([name, table]): DbObject => ({ name: name!, kind: 'trigger', table: table!, rowEstimate: null, sizeBytes: null })),
    ]
  }

  private at(schema: string): string { return inFile(schema, this.there ? literal(this.there, 'text', 'duckdb') : FIRST) }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const at = this.at(schema)
    const t = literal(table, 'text', 'duckdb')
    const [found] = await this.read(`SELECT 'table' FROM duckdb_tables() WHERE ${at} AND table_name = ${t} UNION ALL SELECT 'view' FROM duckdb_views() WHERE ${at} AND view_name = ${t}`)
    if (!found) throw new DbError(`${table} no longer exists.`, { code: 'NOT_FOUND' })
    const view = found[0] === 'view'
    const columnRows = await this.read(`SELECT column_name, data_type, is_nullable, column_default, is_generated, comment FROM duckdb_columns() WHERE ${at} AND table_name = ${t} ORDER BY column_index`)
    // Lists are turned into rows, because a name can hold any character.
    const constraints = view ? [] : await this.read(
      `SELECT constraint_name, constraint_type, unnest(constraint_column_names), referenced_table, unnest(CASE WHEN constraint_type = 'FOREIGN KEY' THEN referenced_column_names ELSE constraint_column_names END)
       FROM duckdb_constraints() WHERE ${at} AND table_name = ${t} AND constraint_type IN ('PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY') ORDER BY constraint_index`,
    )
    const checkRows = view ? [] : await this.read(`SELECT constraint_name, expression FROM duckdb_constraints() WHERE ${at} AND table_name = ${t} AND constraint_type = 'CHECK' ORDER BY constraint_index`)
    const indexRows = view ? [] : await this.read(`SELECT index_name, is_unique, unnest(expressions::VARCHAR[]) FROM duckdb_indexes() WHERE ${at} AND table_name = ${t} ORDER BY index_name`)
    const incoming = view ? [] : await this.read(
      `SELECT constraint_name, schema_name, table_name, unnest(constraint_column_names), unnest(referenced_column_names) FROM duckdb_constraints() WHERE ${at} AND constraint_type = 'FOREIGN KEY' AND referenced_table = ${t} ORDER BY table_name, constraint_index`,
    )

    const indexes = new Map<string, TableIndex>()
    const foreignKeys = new Map<string, ForeignKey>()
    for (const [name, type, column, refTable, refColumn] of constraints) {
      if (type === 'FOREIGN KEY') {
        const key = foreignKeys.get(name!) ?? { name: name!, columns: [], refSchema: schema, refTable: refTable!, refColumns: [], onUpdate: 'NO ACTION', onDelete: 'NO ACTION' }
        key.columns.push(column!)
        key.refColumns.push(refColumn!)
        foreignKeys.set(name!, key)
      } else {
        const index = indexes.get(name!) ?? { name: name!, columns: [], unique: true, primary: type === 'PRIMARY KEY', method: 'art', constraint: true }
        index.columns.push(column!)
        indexes.set(name!, index)
      }
    }
    const known = new Set(columnRows.map((c) => c[0]!))
    const plain = new Map<string, boolean>([...indexes.keys()].map((n) => [n, true]))
    for (const [name, unique, expression] of indexRows) {
      const index = indexes.get(name!) ?? { name: name!, columns: [], unique: unique === 'true', primary: false, method: 'art' }
      const column = expression!.replace(/^['"](.*)['"]$/, '$1').replaceAll('""', '"')
      index.columns.push(known.has(column) ? column : '(expression)')
      plain.set(name!, (plain.get(name!) ?? true) && known.has(column))
      indexes.set(name!, index)
    }
    const all = [...indexes.values()]
    const primary = all.find((i) => i.primary)?.columns ?? []
    const columns = columnRows.map(([name, type, nullable, value, generated, comment]) => {
      const def = value === null ? null : value!.replace(/^CAST\('((?:[^']|'')*)' AS (?:VARCHAR|BOOLEAN)\)$/i, "'$1'")
      return {
        name: name!, type: typeName(type!), kind: duckdbKind(type!), nullable: nullable === 'true', default: def, comment: comment ?? '',
        primaryKey: primary.includes(name!), generated: generated === 'true', autoIncrement: generated !== 'true' && /^nextval\(/i.test(def ?? ''),
      }
    })
    const required = new Set(columns.filter((c) => !c.nullable).map((c) => c.name))
    const key = primary.length ? primary : all.find((i) => i.unique && plain.get(i.name) && i.columns.every((c) => required.has(c)))?.columns
    return {
      schema, name: table, kind: view ? 'view' : 'table', columns, indexes: all, foreignKeys: [...foreignKeys.values()],
      ...(view ? {} : { checks: checkRows.map(([name, sql]) => ({ name: name!, sql: withoutBrackets(sql ?? '', 'duckdb'), fixed: 'DuckDB cannot remove a rule from a table that exists.' })) }), referencedBy: incomingKeys(incoming), rowKey: view ? [] : (key ?? []),
    }
  }

  async diagram(schema: string): Promise<Diagram> {
    const at = this.at(schema)
    return diagramOf(
      await this.read(
        `SELECT c.table_name, c.column_name, c.data_type, EXISTS (SELECT 1 FROM duckdb_constraints() k WHERE k.table_oid = c.table_oid AND k.database_name = c.database_name AND k.constraint_type = 'PRIMARY KEY' AND list_contains(k.constraint_column_names, c.column_name))
         FROM (SELECT * FROM duckdb_columns() WHERE ${at}) c WHERE c.table_name IN (SELECT table_name FROM duckdb_tables() WHERE ${at}) ORDER BY c.table_name, c.column_index`,
      ).then((rows) => rows.map(([table, name, type, key]) => [table!, name!, typeName(type!), key!])),
      await this.read(`SELECT constraint_name, table_name, unnest(constraint_column_names), referenced_table, unnest(referenced_column_names) FROM duckdb_constraints() WHERE ${at} AND constraint_type = 'FOREIGN KEY' ORDER BY table_name, constraint_index`),
    )
  }

  async columnNames(schema: string): Promise<Record<string, string[]>> {
    const rows = await this.read(`SELECT table_name, column_name FROM duckdb_columns() WHERE ${this.at(schema)} ORDER BY table_name, column_index`)
    const out = new Map<string, string[]>()
    for (const [table, column] of rows) out.set(table!, [...(out.get(table!) ?? []), column!])
    return Object.fromEntries(out)
  }

  async definition(schema: string, object: Pick<DbObject, 'name' | 'kind' | 'table'>): Promise<string> {
    const at = this.at(schema)
    const name = literal(object.name, 'text', 'duckdb')
    const q = (n: string): string => `"${n.replaceAll('"', '""')}"`
    if (object.kind === 'function') {
      const found = await this.read(`SELECT function_type, array_to_string(parameters, ', '), macro_definition FROM duckdb_functions() WHERE ${at} AND NOT internal AND function_name = ${name}`)
      if (!found.length) throw new DbError(`${object.name} no longer exists.`, { code: 'NOT_FOUND' })
      return `CREATE OR REPLACE MACRO ${q(schema)}.${q(object.name)}${found.map(([type, parameters, body]) => `(${parameters}) AS ${type === 'table_macro' ? 'TABLE ' : ''}${body}`).join(',\n  ')};`
    }
    const rows = await this.read(
      object.kind === 'trigger' ? `SELECT sql FROM duckdb_triggers() WHERE ${at} AND trigger_name = ${name}`
        : `SELECT sql FROM (SELECT 0 AS n, sql FROM duckdb_tables() WHERE ${at} AND table_name = ${name} UNION ALL SELECT 0, sql FROM duckdb_views() WHERE ${at} AND view_name = ${name} UNION ALL SELECT 1, sql FROM duckdb_indexes() WHERE ${at} AND table_name = ${name}) WHERE sql IS NOT NULL ORDER BY n, sql`,
    )
    if (!rows.length) throw new DbError(`${object.name} no longer exists.`, { code: 'NOT_FOUND' })
    return rows.map((r) => `${r[0]!.replace(/;\s*$/, '')};`).join('\n\n')
  }
}

const FIRST = '(SELECT database_name FROM duckdb_databases() WHERE NOT internal ORDER BY database_oid LIMIT 1)'
/** Only what is in the file itself, and not in a database that a tab attached. */
export const inFile = (schema: string, database = FIRST): string => `database_name = ${database} AND schema_name = ${literal(schema, 'text', 'duckdb')}`

/** The table of a plain query and where each of its columns comes from: a name, * for all of them, or null for something that was worked out. */
export function duckdbOrigins(tree: string): { schema: string; table: string; columns: (string | null)[] } | null {
  interface Node { type?: string; schema_name?: string; table_name?: string; catalog_name?: string; column_names?: string[]; select_list?: Node[]; from_table?: Node; exclude_list?: unknown[]; replace_list?: unknown[]; rename_list?: unknown[]; qualified_exclude_list?: unknown[]; expr?: unknown; columns?: boolean }
  const parsed = JSON.parse(tree) as { error?: boolean; statements?: { node: Node }[] }
  const node = parsed.statements?.length === 1 ? parsed.statements[0]!.node : null
  const from = node?.from_table
  if (parsed.error || node?.type !== 'SELECT_NODE' || from?.type !== 'BASE_TABLE' || !from.table_name || from.catalog_name) return null
  const columns = (node.select_list ?? []).map((c): string | null | undefined => {
    if (c.type === 'COLUMN_REF') return c.column_names?.at(-1) ?? null
    if (c.type !== 'STAR') return null
    const changed = [c.exclude_list, c.replace_list, c.rename_list, c.qualified_exclude_list].some((l) => (l ?? []).length > 0) || c.expr || c.columns
    return changed ? undefined : '*'
  })
  if (columns.includes(undefined)) return null
  return { schema: from.schema_name ?? '', table: from.table_name, columns: columns as (string | null)[] }
}

/** Makes an empty database. An empty file is not one, unlike with SQLite. */
export async function createDuckdb(path: string): Promise<void> {
  if (await access(path).then(() => true, () => false)) throw new DbError('There is already a file with that name. Choose it to open it, or pick another name.')
  const host = await Host.for(path, false)
  try {
    await host.ask(0, { op: 'open', path, readOnly: false })
    await host.ask(0, { op: 'run', sql: 'CHECKPOINT', maxRows: 0, maxChars: 0, inside: false })
    await host.ask(0, { op: 'close' })
  } finally {
    await host.stop()
  }
}
