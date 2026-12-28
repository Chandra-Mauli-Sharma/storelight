import { setTimeout as wait } from 'node:timers/promises'
import type { Diagram } from '../shared/diagram'
import { databricksHolds, databricksKind, databricksOptions, databricksText, isDatabricks, readDatabricks, type DatabricksOptions } from '../shared/databricks'
import { judge, qualified, quoteIdent, readOnlyObjection, tokenize } from '../shared/sql'
import type { DbObject, ResultColumn, ResultSet, ServerInfo, ServerProcess, TableDetail } from '../shared/types'
import { cellSize, clip, diagramOf, emptyResult, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { DbError } from './errors'
import { openDoor, send, type Door } from './http'

type Row = (string | null)[]
interface Chunk { data_array?: Row[]; next_chunk_index?: number }
interface Answer {
  statement_id?: string
  status?: { state: 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELED' | 'CLOSED'; error?: { error_code?: string; message?: string } }
  manifest?: { schema?: { columns?: { name: string; type_text: string }[] }; truncated?: boolean }
  result?: Chunk
}
interface Constraint { primary_key_constraint?: { name: string; child_columns: string[] }; foreign_key_constraint?: { name: string; child_columns: string[]; parent_table: string; parent_columns: string[] } }
interface Table { name: string; table_type?: string; comment?: string; columns?: { name: string; type_text: string; nullable?: boolean; comment?: string; partition_index?: number }[]; table_constraints?: Constraint[] }
interface Routine { name: string; input_params?: { parameters?: { name: string; type_text: string; parameter_default?: string }[] }; full_data_type?: string; data_type?: string; routine_body?: string; routine_definition?: string; external_language?: string; comment?: string }

const parse = <T>(text: string): T | null => { try { return JSON.parse(text) as T } catch { return null } }
/** The catalog of before Unity Catalog, which only queries know. */
const OLD = 'hive_metastore'
const LAST = ['samples', 'system', '__databricks_internal', OLD]
const UC = '/api/2.1/unity-catalog'

/** What the server said, in words that help. `sql` is what was asked, to find the place of a mistake in it. */
export function readDatabricksError(status: number, error: { error_code?: string; message?: string } | null | undefined, sql = ''): DbError {
  if (!error || (error.message === undefined && error.error_code === undefined)) return new DbError(status === 200 || status === 404 ? 'There is no Databricks workspace at this address.' : `This is not Databricks, or something in front of it answered ${status}.`, { code: 'NOT_DATABRICKS' })
  const code = /^\[([A-Z\d_.]+)\]/.exec(error.message ?? '')?.[1] ?? error.error_code ?? String(status)
  const said = (error.message ?? code).replace(/^\[[A-Z\d_.]+\]\s*/, '')
  if (status === 401 || (status === 403 && /token/i.test(said))) return new DbError(/expired/i.test(said) ? 'This access has expired. Make a new access token.' : 'Databricks did not accept this sign-in.', { code: 'AUTHENTICATION_FAILED', detail: said })
  if (/INLINE.*(?:LIMIT|BYTE)|25 ?MiB/i.test(`${error.error_code} ${said}`)) return new DbError('Databricks gives at most 25 MB for one query. Ask for fewer rows or columns.', { code: 'TOO_LARGE', detail: said })
  const place = /\bline (\d+),? pos(?:ition)? (\d+)/.exec(said)
  const message = said.split(/\n\s*==\s*SQL|;\s*line \d+ pos \d+|\(line \d+, pos \d+\)/)[0]!.replace(/\s*SQLSTATE: \w+\s*;?\s*$/, '').replace(/\s*\n\s*/g, ' ').trim()
  if (!place) return new DbError(message, { code })
  const position = sql.split('\n').slice(0, Number(place[1]) - 1).reduce((n, l) => n + l.length + 1, 0) + Number(place[2])
  return new DbError(message, { code, ...(position <= sql.length ? { position } : {}) })
}

interface Running { id: string | null; stop: AbortController; cancelled: boolean }

/** A connection to one catalog. Each request has a session of its own on the server, so what USE chooses is kept here. */
export class DatabricksSession implements DbSession {
  private closed = false
  private running: Running | null = null
  private signed: { value: string; until: number } | null = null
  private catalog = ''
  private schema = ''
  private databases: string[] = []

  private constructor(private readonly options: OpenOptions, private readonly settings: DatabricksOptions, private readonly door: Door, private readonly encrypted: boolean) {}

  static async open(options: OpenOptions): Promise<DatabricksSession> {
    const { profile, secrets } = options
    const settings = databricksOptions(profile.options ?? '')
    if (!secrets.password) throw new DbError(profile.user ? 'Enter the secret of this service principal.' : 'Enter a personal access token.', { code: 'NO_SIGN_IN' })
    const there: OpenOptions = isDatabricks(profile.host) ? { ...options, profile: { ...profile, tls: { ...profile.tls, mode: 'verify' } } } : options
    const { door, encrypted } = await openDoor(there, 'A server for testing usually has none, so choose no encryption for it.')
    const session = new DatabricksSession(there, settings, door, encrypted)
    try {
      await session.start(options.database)
      return session
    } catch (error) {
      await session.close()
      throw error
    }
  }

  /** Reads the catalogs, which needs no warehouse and costs nothing. */
  private async start(wanted: string): Promise<void> {
    const found = await this.all<{ name: string }>('catalogs', {}).catch((error: unknown) => {
      // A workspace without Unity Catalog has only the old one.
      if (error instanceof DbError && !['AUTHENTICATION_FAILED', 'NOT_DATABRICKS'].includes(error.info.code ?? '') && error.info.code) return []
      throw error
    })
    const place = (n: string): number => LAST.indexOf(n) + 1
    this.databases = found.map((c) => c.name).sort((a, b) => place(a) - place(b) || a.localeCompare(b))
    if (wanted === OLD || !this.databases.length) this.databases = [...this.databases.filter((d) => d !== OLD), OLD]
    const catalog = wanted ? this.databases.find((d) => d === wanted) ?? this.databases.find((d) => d === wanted.toLowerCase()) : this.databases.includes('main') ? 'main' : this.databases[0]
    if (!catalog) throw new DbError(`There is no catalog ${wanted}, or this account may not see it.`, { code: 'NO_DATABASE' })
    this.catalog = catalog
    this.schema = this.settings.schema ?? ''
  }

  readonly transactionFailed = false
  readonly inTransaction = false
  /** What was written stays, also when something after it fails. */
  readonly atomic = false
  get alive(): boolean { return !this.closed }

  /** The access token itself, or for a service principal one that is good for an hour. */
  private async token(signal: AbortSignal): Promise<string> {
    const { user } = this.options.profile
    const secret = this.options.secrets.password ?? ''
    if (!user || user === 'token') return secret
    if (this.signed && this.signed.until > Date.now()) return this.signed.value
    const { status, answer } = await this.letter('POST', '/oidc/v1/token', { 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${Buffer.from(`${user}:${secret}`).toString('base64')}` }, 'grant_type=client_credentials&scope=all-apis', signal)
    const got = parse<{ access_token?: string; expires_in?: number; error_description?: string }>(answer)
    if (status !== 200 || !got?.access_token) throw new DbError('Databricks did not accept this service principal.', { code: 'AUTHENTICATION_FAILED', ...(got?.error_description ? { detail: got.error_description } : {}) })
    this.signed = { value: got.access_token, until: Date.now() + ((got.expires_in ?? 3600) - 120) * 1000 }
    return this.signed.value
  }

  private letter(method: string, path: string, headers: Record<string, string>, body: string | undefined, signal: AbortSignal): Promise<{ status: number; answer: string }> {
    const { host, port } = this.options.profile
    const name = host.includes(':') ? `[${host}]` : host
    return send(this.door, { method, host, port, path, headers: { host: port === 443 ? name : `${name}:${port}`, accept: 'application/json', 'accept-encoding': 'gzip', ...headers }, ...(body === undefined ? {} : { body }) }, signal)
  }

  private async ask<T>(method: string, path: string, body: object | undefined, signal: AbortSignal, sql = ''): Promise<T> {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    for (let attempt = 0; ; attempt++) {
      const { status, answer } = await this.letter(method, path, { authorization: `Bearer ${await this.token(signal)}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body && JSON.stringify(body), signal)
      const got = parse<T & { error_code?: string; message?: string }>(answer)
      if (status === 200 && got && typeof got === 'object') return got
      // A statement that may have been taken already is not sent twice.
      if (!(status === 429 || (method === 'GET' && status >= 500)) || attempt >= 4) throw readDatabricksError(status, got, sql)
      await wait(300 * 2 ** attempt, undefined, { signal })
    }
  }

  /** Reads a whole list of Unity Catalog. A page can be empty and still have one after it. */
  private async all<T>(what: string, query: Record<string, string>): Promise<T[]> {
    const out: T[] = []
    let page = ''
    do {
      const got = await this.ask<Record<string, unknown>>('GET', `${UC}/${what}?${new URLSearchParams({ ...query, max_results: '0', ...(page ? { page_token: page } : {}) }).toString()}`, undefined, AbortSignal.timeout(120_000))
      out.push(...((got[what] as T[] | undefined) ?? []))
      page = (got['next_page_token'] as string | undefined) ?? ''
    } while (page)
    return out
  }

  /** Starts a statement and waits for its end. The server answers at once, so that it can be stopped. */
  private async submit(sql: string, now: Running, rows?: number, place = { catalog: this.catalog, schema: this.schema }): Promise<Answer> {
    if (!this.settings.warehouse) throw new DbError('No warehouse is chosen to run this. Enter the HTTP path of a SQL warehouse in the settings of the connection.', { code: 'NO_WAREHOUSE' })
    const body = { statement: sql, warehouse_id: this.settings.warehouse, ...(place.catalog ? { catalog: place.catalog } : {}), ...(place.schema ? { schema: place.schema } : {}), wait_timeout: '0s', on_wait_timeout: 'CONTINUE', disposition: 'INLINE', format: 'JSON_ARRAY', ...(rows ? { row_limit: rows } : {}) }
    const { statementTimeoutMs } = this.options.profile
    const until = statementTimeoutMs > 0 ? Date.now() + statementTimeoutMs : Infinity
    let answer = await this.ask<Answer>('POST', '/api/2.0/sql/statements', body, AbortSignal.any([now.stop.signal, AbortSignal.timeout(120_000)]), sql)
    now.id = answer.statement_id ?? null
    if (now.cancelled) await this.stopNow(now)
    for (let pause = 60; answer.status?.state === 'PENDING' || answer.status?.state === 'RUNNING'; pause = Math.min(1500, pause * 1.5)) {
      if (!now.id) throw new DbError('The server did not say which statement this is.')
      if (Date.now() > until) { await this.stopNow(now); throw new DbError('The statement took longer than this connection allows, and was stopped.', { code: 'TIMEOUT' }) }
      await wait(pause, undefined, { signal: now.stop.signal }).catch(() => { throw now.stop.signal.reason })
      answer = await this.ask<Answer>('GET', `/api/2.0/sql/statements/${encodeURIComponent(now.id)}`, undefined, now.stop.signal, sql)
    }
    if (answer.status?.state !== 'SUCCEEDED') {
      if (answer.status?.state === 'CANCELED') throw new DbError('Cancelled.', { code: 'CANCELLED' })
      throw readDatabricksError(200, answer.status?.error ?? { message: 'The result is no longer kept. Run the query again.' }, sql)
    }
    return answer
  }

  private columns(answer: Answer): ResultColumn[] {
    return (answer.manifest?.schema?.columns ?? []).map((c) => { const type = c.type_text.toLowerCase(); return { name: c.name, type, kind: databricksKind(type) } })
  }
  /** The rows of an answer, part by part. Only the first part comes with it. */
  private async *parts(answer: Answer, now: Running): AsyncGenerator<Row[]> {
    const types = this.columns(answer).map((c) => c.type)
    for (let part = answer.result; part; ) {
      yield (part.data_array ?? []).map((r) => r.map((v, i) => readDatabricks(types[i] ?? '', v)))
      if (part.next_chunk_index === undefined || part.next_chunk_index === null) return
      now.stop.signal.throwIfAborted()
      part = await this.ask<Chunk>('GET', `/api/2.0/sql/statements/${encodeURIComponent(now.id!)}/result/chunks/${part.next_chunk_index}`, undefined, now.stop.signal)
    }
  }

  private begin(): Running {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    if (this.running) throw new DbError('This tab is already running a statement.', { code: 'BUSY' })
    return (this.running = { id: null, stop: new AbortController(), cancelled: false })
  }

  /** Runs a statement of the app's own. This needs the warehouse. */
  private async show(sql: string): Promise<Row[]> {
    const now: Running = { id: null, stop: new AbortController(), cancelled: false }
    const answer = await this.submit(sql, now, undefined, { catalog: this.catalog, schema: '' })
    const out: Row[] = []
    for await (const rows of this.parts(answer, now)) out.push(...rows)
    return out
  }

  /** USE alone would be forgotten by the server, so it changes what is sent along with the next statements. */
  private async choose(sql: string): Promise<ResultSet | null> {
    const words = tokenize(sql, 'databricks').filter((t) => t.kind !== 'comment' && t.kind !== 'semicolon')
    if (words[0]?.text.toUpperCase() !== 'USE') return null
    const said = words[1]?.text.toUpperCase() ?? ''
    const what = /^(?:CATALOG|DATABASE|SCHEMA)$/.test(said) && words.length > 2 ? said : ''
    const names = words.slice(what ? 2 : 1).filter((t) => t.text !== '.').map((t) => (t.kind === 'ident' ? t.text.slice(1, -1).replaceAll('``', '`') : t.text))
    if (!names.length || names.length > 2) return null
    const next = what === 'CATALOG' ? { catalog: names[0]!, schema: '' } : names.length === 2 ? { catalog: names[0]!, schema: names[1]! } : { catalog: this.catalog, schema: names[0]! }
    const schemas = await this.schemas(next.catalog)
    if (next.schema && !schemas.some((s) => s.toLowerCase() === next.schema.toLowerCase())) throw new DbError(`There is no schema ${next.schema} in ${next.catalog}, or this account may not see it.`, { code: 'NOT_FOUND' })
    this.catalog = next.catalog
    this.schema = next.schema
    const set = emptyResult(sql)
    set.notices.push(`The next statements of this tab use ${names.join('.')}.`)
    return set
  }

  async execute(sql: string, { maxRows, readOnly = false }: ExecuteOptions): Promise<ResultSet[]> {
    const started = performance.now()
    const now = this.begin()
    const set = emptyResult(sql)
    try {
      if (readOnly || this.options.profile.readOnly) {
        const objection = readOnlyObjection(sql, 'databricks') ?? (judge(sql, 'databricks').effect === 'read' || /^\s*use\b/i.test(sql) ? null : 'This may only read, so it was not run.')
        if (objection) throw new DbError(objection, { code: 'READ_ONLY' })
      }
      const chosen = await this.choose(sql)
      if (chosen) return [{ ...chosen, durationMs: performance.now() - started }]
      const words = tokenize(sql, 'databricks').filter((t) => t.kind !== 'comment').map((t) => (t.kind === 'word' ? t.text.toUpperCase() : ''))
      if (databricksHolds(words)) throw new DbError(`${words[0] === 'CREATE' ? 'A temporary view is' : `${words[0]} is`} forgotten as soon as this is done, because Databricks keeps nothing between two statements. Put it with the statements that need it between BEGIN and END.`, { code: 'NOTHING_KEPT' })
      // One row more than asked for tells whether there are any more.
      const answer = await this.submit(sql, now, Math.max(1, maxRows) + 1)
      set.columns = this.columns(answer)
      const changed = set.columns.findIndex((c) => c.name === 'num_affected_rows')
      if (changed >= 0 && judge(sql, 'databricks').effect !== 'read') {
        set.affected = Number(answer.result?.data_array?.[0]?.[changed] ?? 0)
        set.columns = []
      } else {
        let size = 0
        for await (const rows of this.parts(answer, now)) {
          for (const row of rows) {
            if (set.rows.length >= maxRows || size > MAX_RESULT_CHARS) { set.truncated = true; break }
            const cells = row.map(clip)
            for (const cell of cells) size += cellSize(cell)
            set.rows.push(cells)
          }
          if (set.truncated) break
        }
      }
    } catch (error) {
      if (!now.cancelled) throw error
      if (!set.rows.length) throw new DbError('Cancelled.', { code: 'CANCELLED' })
      set.cancelled = true
    } finally {
      this.running = null
    }
    set.durationMs = performance.now() - started
    return [set]
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const now = this.begin()
    const abort = (): void => void this.cancel()
    signal.addEventListener('abort', abort, { once: true })
    try {
      const objection = this.options.profile.readOnly ? readOnlyObjection(sql, 'databricks') : null
      if (objection) throw new DbError(objection, { code: 'READ_ONLY' })
      const answer = await this.submit(sql, now)
      const columns = this.columns(answer)
      if (!columns.length) throw new DbError('Only a statement that returns rows can be exported.')
      await sink.columns(columns)
      for await (const rows of this.parts(answer, now)) if (rows.length) await sink.rows(rows)
      signal.throwIfAborted()
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
      this.running = null
    }
  }

  async cancel(): Promise<void> {
    const now = this.running
    if (!now || now.cancelled) return
    now.cancelled = true
    if (now.id) await this.stopNow(now)
  }
  /** Hanging up does not stop a statement, and its warehouse would go on, so the server is told. */
  private async stopNow(now: Running): Promise<void> {
    await this.stopId(now.id!).catch(() => {})
    now.stop.abort(new DbError('Cancelled.', { code: 'CANCELLED' }))
  }
  private async stopId(id: string): Promise<void> {
    await this.ask('POST', `/api/2.0/sql/statements/${encodeURIComponent(id)}/cancel`, {}, AbortSignal.timeout(20_000))
  }

  async useDatabase(name: string): Promise<void> { this.catalog = name; this.schema = '' }

  async close(): Promise<void> {
    if (this.closed) return
    if (this.running?.id) await this.stopNow(this.running)
    this.closed = true
    this.door.destroy()
  }

  private async schemas(catalog = this.catalog): Promise<string[]> {
    const names = catalog === OLD ? (await this.show(`SHOW SCHEMAS IN ${OLD}`)).map((r) => r[0]!) : (await this.all<{ name: string }>('schemas', { catalog_name: catalog })).map((s) => s.name)
    const place = (s: string): number => (s === 'default' ? 0 : s === 'information_schema' ? 2 : 1)
    return names.sort((a, b) => place(a) - place(b) || a.localeCompare(b))
  }

  async serverInfo(): Promise<ServerInfo> {
    return { version: '', flavor: 'Databricks', encrypted: this.encrypted, database: this.catalog, databases: this.databases, schemas: await this.schemas(), atomic: false }
  }

  private at(schema: string): Record<string, string> { return { catalog_name: this.catalog, schema_name: schema } }
  private path(schema: string, name: string): string { return `${quoteIdent(this.catalog, 'databricks')}.${qualified(schema, name, 'databricks')}` }

  async listObjects(schema: string): Promise<DbObject[]> {
    const none = { rowEstimate: null, sizeBytes: null }
    if (this.catalog === OLD) {
      const [tables, views] = [await this.show(`SHOW TABLES IN ${OLD}.${quoteIdent(schema, 'databricks')}`), await this.show(`SHOW VIEWS IN ${OLD}.${quoteIdent(schema, 'databricks')}`)]
      const seen = new Set(views.map((v) => v[1]))
      return tables.filter((t) => t[2] !== 'true').map((t): DbObject => ({ name: t[1]!, kind: seen.has(t[1]!) ? 'view' : 'table', ...none })).sort((a, b) => a.name.localeCompare(b.name))
    }
    const [tables, functions] = await Promise.all([
      this.all<Table>('tables', { ...this.at(schema), omit_columns: 'true', omit_properties: 'true' }),
      // Not everyone who may see the tables may also see these.
      schema === 'information_schema' ? [] : this.all<Routine>('functions', this.at(schema)).catch(() => []),
    ])
    return [
      ...tables.map((t): DbObject => ({ name: t.name, kind: kindOf(t), ...none })),
      ...functions.map((f): DbObject => ({ name: f.name, kind: 'function', signature: (f.input_params?.parameters ?? []).map((p) => `${p.name} ${p.type_text}`).join(', '), ...(/^TABLE/i.test(f.full_data_type ?? f.data_type ?? '') ? { rows: true as const } : {}), ...none })),
    ].sort((a, b) => a.name.localeCompare(b.name))
  }

  private async table(schema: string, name: string): Promise<Table> {
    if (this.catalog !== OLD) return this.ask<Table>('GET', `${UC}/tables/${encodeURIComponent(`${this.catalog}.${schema}.${name}`)}`, undefined, AbortSignal.timeout(60_000)).catch((error: unknown) => {
      throw error instanceof DbError && /does not exist/i.test(error.message) ? new DbError(`${schema}.${name} no longer exists.`, { code: 'NOT_FOUND' }) : error
    })
    const views = await this.show(`SHOW VIEWS IN ${OLD}.${quoteIdent(schema, 'databricks')}`)
    const columns: NonNullable<Table['columns']> = []
    for (const [column, type, comment] of await this.show(`DESCRIBE TABLE ${this.path(schema, name)}`)) {
      // The columns that it is divided by are listed again below.
      if (!column || column.startsWith('#')) break
      columns.push({ name: column, type_text: type!, comment: comment ?? '' })
    }
    return { name, table_type: views.some((v) => v[1] === name) ? 'VIEW' : 'MANAGED', columns }
  }

  async describeTable(schema: string, name: string): Promise<TableDetail> {
    const table = await this.table(schema, name)
    const primary = table.table_constraints?.find((c) => c.primary_key_constraint)?.primary_key_constraint
    const parted = (table.columns ?? []).filter((c) => c.partition_index !== undefined).sort((a, b) => a.partition_index! - b.partition_index!)
    return {
      schema, name, kind: kindOf(table),
      columns: (table.columns ?? []).map((c) => ({ name: c.name, type: c.type_text.toLowerCase(), kind: databricksKind(c.type_text), nullable: c.nullable !== false, default: null, primaryKey: primary?.child_columns.includes(c.name) ?? false, generated: false, autoIncrement: false, comment: c.comment ?? '' })),
      indexes: [
        ...(primary ? [{ name: primary.name, columns: primary.child_columns, method: 'not checked', unique: true, primary: true }] : []),
        // Not an index, but it says which filters make a query fast.
        ...(parted.length ? [{ name: 'partitions', columns: parted.map((c) => c.name), method: 'divided by', unique: false, primary: false }] : []),
      ],
      foreignKeys: (table.table_constraints ?? []).flatMap(({ foreign_key_constraint: k }) => {
        const [refTable = '', refSchema = ''] = (k?.parent_table ?? '').split('.').reverse()
        return k ? [{ name: k.name, columns: k.child_columns, refSchema, refTable, refColumns: k.parent_columns, onUpdate: '', onDelete: '' }] : []
      }),
      // The server does not check a primary key, so two rows can have the same one.
      referencedBy: [], rowKey: [], ...(primary ? { pageOrder: primary.child_columns } : {}),
    }
  }

  async columnNames(schema: string): Promise<Record<string, string[]>> {
    if (this.catalog === OLD) return {}
    const tables = await this.all<Table>('tables', { ...this.at(schema), omit_properties: 'true' })
    return Object.fromEntries(tables.map((t) => [t.name, (t.columns ?? []).map((c) => c.name)]))
  }

  async diagram(schema: string): Promise<Diagram> {
    if (this.catalog === OLD) throw new DbError('Tables of hive_metastore have no keys, so there is no diagram of them.', { code: 'NOT_SUPPORTED' })
    const tables = (await this.all<Table>('tables', { ...this.at(schema), omit_properties: 'true' })).filter((t) => kindOf(t) === 'table')
    // Keys only come with one table at a time.
    const details: TableDetail[] = []
    for (let i = 0; i < tables.length; i += 8) details.push(...await Promise.all(tables.slice(i, i + 8).map((t) => this.describeTable(schema, t.name))))
    return diagramOf(
      details.flatMap((d) => d.columns.map((c) => [d.name, c.name, c.type, String(c.primaryKey)])),
      details.flatMap((d) => d.foreignKeys.filter((k) => k.refSchema === schema).flatMap((k) => k.columns.map((c, i) => [k.name, d.name, c, k.refTable, k.refColumns[i]!]))),
    )
  }

  async definition(schema: string, object: Pick<DbObject, 'name' | 'kind' | 'signature'>): Promise<string> {
    if (object.kind !== 'function') {
      const [row] = await this.show(`SHOW CREATE TABLE ${this.path(schema, object.name)}`)
      return (row?.[0] ?? '').trim().replace(/;$/, '')
    }
    const f = await this.ask<Routine>('GET', `${UC}/functions/${encodeURIComponent(`${this.catalog}.${schema}.${object.name}`)}`, undefined, AbortSignal.timeout(60_000))
    const params = (f.input_params?.parameters ?? []).map((p) => `${quoteIdent(p.name, 'databricks')} ${p.type_text}${p.parameter_default ? ` DEFAULT ${p.parameter_default}` : ''}`).join(', ')
    const body = f.routine_body === 'EXTERNAL' ? `LANGUAGE ${f.external_language ?? 'PYTHON'}\nAS $$\n${f.routine_definition ?? ''}\n$$` : `RETURN ${f.routine_definition ?? ''}`
    return `CREATE OR REPLACE FUNCTION ${qualified(schema, object.name, 'databricks')}(${params})\nRETURNS ${f.full_data_type ?? f.data_type ?? 'STRING'}${f.comment ? `\nCOMMENT ${databricksText(f.comment)}` : ''}\n${body}`
  }

  async processes(): Promise<ServerProcess[]> {
    const query = new URLSearchParams([['max_results', '200'], ['filter_by.statuses', 'RUNNING'], ['filter_by.statuses', 'QUEUED']])
    const got = await this.ask<{ res?: { query_id: string; user_name?: string; status?: string; query_text?: string; query_start_time_ms?: number; warehouse_id?: string }[] }>('GET', `/api/2.0/sql/history/queries?${query.toString()}`, undefined, AbortSignal.timeout(30_000))
    return (got.res ?? []).map((q) => ({
      id: q.query_id, user: q.user_name ?? '', from: '', database: '', app: q.warehouse_id ?? '', state: 'running', detail: q.status === 'QUEUED' ? 'Waiting for the warehouse' : '',
      seconds: q.query_start_time_ms ? Math.max(0, Math.round((Date.now() - q.query_start_time_ms) / 1000)) : 0, sql: q.query_text ?? '', blockedBy: [],
    }))
  }
  stopProcess({ id }: ServerProcess): Promise<void> { return this.stopId(id) }
}

const kindOf = (t: Table): 'table' | 'view' | 'materialized view' => (t.table_type === 'MATERIALIZED_VIEW' ? 'materialized view' : /VIEW/.test(t.table_type ?? '') ? 'view' : 'table')
