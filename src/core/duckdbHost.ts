/**
 * Runs DuckDB in a process of its own. DuckDB lets only one process write to a file, so every tab
 * of the app that uses the file shares this one, each with a connection of its own.
 *
 * Tests start this file directly with Node, so it imports nothing from the project at run time.
 */
import {
  DuckDBArrayValue, DuckDBBlobValue, DuckDBInstance, DuckDBListValue, DuckDBMapValue, DuckDBStructValue, DuckDBTypeId, DuckDBUnionValue, ResultReturnType,
  type DuckDBArrayType, type DuckDBConnection, type DuckDBListType, type DuckDBMapType, type DuckDBResult, type DuckDBStructType, type DuckDBType, type DuckDBUnionType, type DuckDBValue,
} from '@duckdb/node-api'

export type DuckRequest = { id: number; session: number } & (
  | { op: 'open'; path: string; readOnly: boolean; /** For MotherDuck. */ token?: string }
  | { op: 'run'; sql: string; maxRows: number; maxChars: number; inside: boolean }
  | { op: 'start'; sql: string }
  | { op: 'next'; count: number }
  | { op: 'cancel' }
  | { op: 'close' }
  | { op: 'end' }
)
export interface DuckColumn {
  name: string
  /** As DuckDB writes it, such as DECIMAL(10,2) or INTEGER[]. */
  type: string
}
export interface DuckResult {
  columns: DuckColumn[]
  rows: (string | null)[][]
  /** More rows were waiting. */
  truncated: boolean
  /** How many rows were changed, or null when it was not that kind of statement. */
  changes: string | null
}
export interface DuckReply {
  id: number
  session: number
  result?: DuckResult
  error?: { message: string; interrupted: boolean; /** The transaction takes nothing but a rollback now. */ failed: boolean }
}

/** What a query may do that must stay inside the file. */
const TABLE_FUNCTIONS = new Set([
  'range', 'generate_series', 'unnest', 'repeat', 'json_each', 'json_tree', 'pragma_table_info', 'pragma_show', 'pragma_version', 'pragma_database_size', 'pg_timezone_names', 'icu_calendar_names',
  'duckdb_columns', 'duckdb_constraints', 'duckdb_databases', 'duckdb_dependencies', 'duckdb_extensions', 'duckdb_functions', 'duckdb_indexes', 'duckdb_keywords', 'duckdb_schemas', 'duckdb_sequences',
  'duckdb_tables', 'duckdb_triggers', 'duckdb_types', 'duckdb_views',
])
const OUTSIDE_FUNCTIONS = /^(?:current_setting|write_log|sleep_ms|nextval)$/i

let instance: Promise<DuckDBInstance> | null = null
interface Session { connection: DuckDBConnection; reading: Reader | null }
const sessions = new Map<number, Promise<Session>>()

/** The shortest text that means the same number. */
function numberText(value: number, single: boolean): string {
  if (Number.isNaN(value)) return 'nan'
  if (!Number.isFinite(value)) return value > 0 ? 'inf' : '-inf'
  let text = String(value)
  if (single) for (let digits = 6; digits <= 9; digits++) { const short = Number(value.toPrecision(digits)); if (Math.fround(short) === value) { text = String(short); break } }
  return /^-?\d+$/.test(text) ? `${text}.0` : text
}

/** Text inside a list or a struct, written so that DuckDB reads the same value back. */
const inner = (text: string): string => (/^[\p{L}\p{N}_](?:[\p{L}\p{N}_ .@/-]*[\p{L}\p{N}_])?$/u.test(text) && !/^null$/i.test(text) ? text : `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`)

/** Values inside a list or a struct are told apart by their type, because whole and floating numbers both come as numbers. */
function textOf(value: DuckDBValue, type: DuckDBType, nested = false): string {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'string') return nested ? inner(value) : value
  if (typeof value === 'number') return type.typeId === DuckDBTypeId.FLOAT || type.typeId === DuckDBTypeId.DOUBLE ? numberText(value, type.typeId === DuckDBTypeId.FLOAT) : String(value)
  if (value instanceof DuckDBBlobValue) {
    const hex = Buffer.from(value.bytes).toString('hex').toUpperCase()
    return nested ? `'${hex.replace(/../g, '\\\\x$&')}'` : `0x${hex}`
  }
  if (value instanceof DuckDBListValue || value instanceof DuckDBArrayValue) return `[${value.items.map((v) => textOf(v, (type as DuckDBListType | DuckDBArrayType).valueType, true)).join(', ')}]`
  if (value instanceof DuckDBStructValue) {
    const { entryNames, entryTypes } = type as DuckDBStructType
    return `{${entryNames.map((k, i) => `'${k.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}': ${textOf(value.entries[k]!, entryTypes[i]!, true)}`).join(', ')}}`
  }
  if (value instanceof DuckDBMapValue) {
    const { keyType, valueType } = type as DuckDBMapType
    return `{${value.entries.map((e) => `${textOf(e.key, keyType, true)}=${textOf(e.value, valueType, true)}`).join(', ')}}`
  }
  if (value instanceof DuckDBUnionValue) {
    const { memberTags, memberTypes } = type as DuckDBUnionType
    return textOf(value.value, memberTypes[memberTags.indexOf(value.tag)]!, nested)
  }
  const text = String(value)
  return nested && /[:,]/.test(text) ? `'${text}'` : text
}

class Reader {
  readonly columns: DuckColumn[]
  private readonly types: DuckDBType[]
  private readonly result: DuckDBResult
  private rows: (string | null)[][] = []
  private at = 0
  private done = false

  constructor(result: DuckDBResult) {
    this.result = result
    this.types = result.columnTypes()
    this.columns = result.columnNames().map((name, i) => {
      const type = this.types[i]!
      return { name, type: type.typeId === DuckDBTypeId.SQLNULL ? '' : (type.alias ?? String(type)) }
    })
  }

  async next(): Promise<(string | null)[] | null> {
    while (this.at >= this.rows.length) {
      if (this.done) return null
      const chunk = await this.result.fetchChunk()
      if (!chunk?.rowCount) { this.done = true; return null }
      this.rows = chunk.getRows().map((row) => row.map((v, i) => (v === null ? null : textOf(v, this.types[i]!))))
      this.at = 0
    }
    return this.rows[this.at++]!
  }

  close(): void {
    this.result.closeSync()
  }
}

/** Refuses a query that would read files or other servers. DuckDB itself says what the query is made of. */
async function keepInside(connection: DuckDBConnection, sql: string): Promise<void> {
  const query = sql.replace(/^\s*EXPLAIN\s+(?:ANALYZE\s+)?(?:\([^)]*\)\s*)?/i, '')
  const parsed = await connection.runAndReadAll('SELECT json_serialize_sql($1)', [query])
  const tree = JSON.parse(String(parsed.getRows()[0]![0])) as { error?: boolean; statements?: unknown[] }
  if (tree.error || tree.statements?.length !== 1) throw new Error('Only a plain query can be run here. Write it as a SELECT.')
  const names: string[] = []
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk)
    if (typeof node !== 'object' || node === null) return
    const n = node as Record<string, unknown>
    if (n['type'] === 'TABLE_FUNCTION') {
      const name = String((n['function'] as { function_name?: string } | undefined)?.function_name ?? '').toLowerCase()
      if (!TABLE_FUNCTIONS.has(name)) throw new Error(`${name || 'This function'} is not accepted here, because it can reach files or other servers.`)
    }
    if (n['class'] === 'FUNCTION' && OUTSIDE_FUNCTIONS.test(String(n['function_name']))) throw new Error(`${String(n['function_name'])} is not accepted here.`)
    if (typeof n['table_name'] === 'string' && /[./\\:*?]/.test(n['table_name'])) names.push(n['table_name'])
    Object.values(n).forEach(walk)
  }
  walk(tree.statements)
  for (const name of names) {
    // The name of a file stands for its rows, unless there is a table with that name.
    const found = await connection.runAndReadAll('SELECT 1 FROM (SELECT table_name AS n FROM duckdb_tables() UNION ALL SELECT view_name FROM duckdb_views()) WHERE n = $1', [name])
    if (!found.getRows().length) throw new Error(`${name} is not a table of this database. Files cannot be read here.`)
  }
}

async function handle(request: DuckRequest): Promise<DuckResult> {
  const empty: DuckResult = { columns: [], rows: [], truncated: false, changes: null }
  if (request.op === 'open') {
    instance ??= DuckDBInstance.create(request.path, request.token ? { motherduck_token: request.token } : request.readOnly ? { access_mode: 'READ_ONLY' } : {})
    instance.catch(() => { instance = null })
    const opening = instance.then(async (i): Promise<Session> => ({ connection: await i.connect(), reading: null }))
    opening.catch(() => sessions.delete(request.session))
    sessions.set(request.session, opening)
    await opening
    return empty
  }
  if (request.op === 'end') {
    // Writes what waits in the log into the file itself, as DuckDB does when it is closed.
    for (const opening of sessions.values()) (await opening.catch(() => null))?.connection.closeSync()
    ;(await instance?.catch(() => null))?.closeSync()
    process.exit()
  }
  const session = await sessions.get(request.session)
  if (!session) throw new Error('This connection is closed.')
  const { connection } = session
  switch (request.op) {
    case 'cancel':
      connection.interrupt()
      return empty
    case 'close':
      sessions.delete(request.session)
      connection.interrupt()
      session.reading?.close()
      connection.closeSync()
      return empty
    case 'run': {
      session.reading?.close()
      session.reading = null
      if (request.inside) await keepInside(connection, request.sql)
      const result = await connection.stream(request.sql)
      if (result.returnType !== ResultReturnType.QUERY_RESULT) {
        const changes = result.returnType === ResultReturnType.CHANGED_ROWS ? String(result.rowsChanged) : null
        result.closeSync()
        return { ...empty, changes }
      }
      const reader = new Reader(result)
      const rows: (string | null)[][] = []
      let size = 0
      try {
        for (;;) {
          const row = await reader.next()
          if (!row) return { ...empty, columns: reader.columns, rows }
          if (rows.length >= request.maxRows || size > request.maxChars) return { ...empty, columns: reader.columns, rows, truncated: true }
          rows.push(row)
          for (const cell of row) size += cell?.length ?? 4
        }
      } finally {
        reader.close()
      }
    }
    case 'start': {
      session.reading?.close()
      session.reading = null
      const result = await connection.stream(request.sql)
      if (result.returnType !== ResultReturnType.QUERY_RESULT) { result.closeSync(); throw new Error('Only statements that return rows can be exported.') }
      session.reading = new Reader(result)
      return { ...empty, columns: session.reading.columns }
    }
    case 'next': {
      const rows: (string | null)[][] = []
      while (rows.length < request.count) {
        const row = await session.reading!.next()
        if (!row) {
          session.reading!.close()
          session.reading = null
          return { ...empty, rows }
        }
        rows.push(row)
      }
      return { ...empty, rows, truncated: true }
    }
  }
}

interface ParentPort { on(event: 'message', listener: (e: { data: DuckRequest }) => void): void; postMessage(message: DuckReply): void }
const parent = (process as unknown as { parentPort?: ParentPort }).parentPort

async function answer(request: DuckRequest): Promise<void> {
  const reply = (message: Omit<DuckReply, 'id' | 'session'>): void => {
    const whole = { id: request.id, session: request.session, ...message }
    if (parent) parent.postMessage(whole)
    else process.send!(whole)
  }
  try {
    reply({ result: await handle(request) })
  } catch (error) {
    const { message } = error as Error
    // Any error can end a transaction, and only DuckDB knows whether this one did.
    const session = await sessions.get(request.session)?.catch(() => null)
    if (session?.reading) { session.reading.close(); session.reading = null }
    const failed = session ? await session.connection.run('SELECT 1').then(() => false, (e: Error) => /transaction is aborted/i.test(e.message)) : false
    reply({ error: { message, interrupted: /^INTERRUPT/i.test(message), failed } })
  }
}
if (parent) parent.on('message', (e) => void answer(e.data))
else {
  process.on('message', (m) => void answer(m as DuckRequest))
  process.on('disconnect', () => process.exit())
}
