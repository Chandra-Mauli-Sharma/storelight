import { setTimeout as wait } from 'node:timers/promises'
import type { Diagram } from '../shared/diagram'
import { isObject, isRaw, readJson, type Json } from '../shared/elastic'
import { judge, quoteIdent, readOnlyObjection } from '../shared/sql'
import { trinoKind, trinoText, trinoValue, type TrinoType } from '../shared/trino'
import type { DbObject, ObjectKind, ResultColumn, ResultSet, ServerInfo, ServerProcess, TableDetail } from '../shared/types'
import { cellSize, clip, diagramOf, emptyResult, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { DbError } from './errors'
import { openDoor, send, type Door } from './http'

type Row = (string | null)[]
interface Column { name: string; type: string; typeSignature?: TrinoType }
interface Answer {
  id?: string; nextUri?: string; columns?: Column[]; data?: Json[][]; updateType?: string; updateCount?: unknown
  error?: { message?: string; errorName?: string; errorLocation?: { lineNumber: number; columnNumber: number } }
  warnings?: { message?: string }[]
}

const q = (name: string): string => quoteIdent(name, 'trino')
const count = (value: unknown): number | null => (value === undefined || value === null ? null : Number(isRaw(value) ? value.rawJSON : value))

/** What the server said about a statement. `sql` is what was asked, to find the place of a mistake in it. */
export function readTrinoError(error: NonNullable<Answer['error']>, sql: string): DbError {
  const at = error.errorLocation
  const position = at ? sql.split('\n').slice(0, at.lineNumber - 1).reduce((n, l) => n + l.length + 1, 0) + at.columnNumber - 1 : undefined
  const said = (error.message ?? 'The server gave no reason.').replace(/^line \d+:\d+: /, '')
  // Every word that could come next is listed, which buries the reason.
  const message = said.replace(/(\. Expecting: )(.{200}).+$/s, (_all, lead: string, some: string) => `${lead}${some.slice(0, some.lastIndexOf(','))} and others`)
  return new DbError(message, { code: error.errorName ?? 'ERROR', ...(position !== undefined && position <= sql.length ? { position } : {}) })
}

function cell(value: Json, column: Column): string | null {
  if (value === null) return null
  if (typeof value === 'string') return trinoKind(column.type) === 'binary' ? `0x${Buffer.from(value, 'base64').toString('hex')}` : value
  if (isRaw(value)) return value.rawJSON
  if (typeof value !== 'object') return String(value)
  return JSON.stringify(trinoValue(value, column.typeSignature))
}

interface Running { stop: AbortController; next: string; cancelled: boolean }

/** The server keeps nothing between two requests. What a statement changes for the next ones comes back in headers, and is kept here. */
export class TrinoSession implements DbSession {
  private closed = false
  private running: Running | null = null
  private catalog = ''
  private schema = ''
  private readonly settings = new Map<string, string>()
  private readonly prepared = new Map<string, string>()
  private readonly roles = new Map<string, string>()
  private transaction = ''
  private failed = false
  private databases: string[] = []
  private schemas: string[] = []

  private constructor(private readonly options: OpenOptions, private readonly door: Door, private readonly encrypted: boolean) {
    const { statementTimeoutMs } = options.profile
    if (statementTimeoutMs > 0) this.settings.set('query_max_run_time', `${Math.max(1, Math.trunc(statementTimeoutMs))}ms`)
  }

  static async open(options: OpenOptions): Promise<TrinoSession> {
    const { profile, secrets } = options
    if (!profile.user && !secrets.password) throw new DbError('Enter a user name. Trino asks everyone for one, even where it wants no password.', { code: 'NO_SIGN_IN' })
    const { door, encrypted } = await openDoor(options, 'Trino often uses 8443 or 443 for them, and 8080 without.')
    const session = new TrinoSession(options, door, encrypted)
    try {
      if (secrets.password && !encrypted) throw new DbError('Trino takes a password or an access token only over an encrypted connection. Use its encrypted port, or leave the password empty.', { code: 'TLS_UNSUPPORTED' })
      await session.start(options.database)
      return session
    } catch (error) {
      await session.close()
      throw error
    }
  }

  /** The first of these is the one that names without a schema mean. */
  private async readSchemas(): Promise<string[]> {
    const wanted = new URLSearchParams(this.options.profile.options ?? '').get('schema') ?? ''
    const rank = (name: string): number => (name === wanted.toLowerCase() ? 0 : name === 'default' ? 1 : name === 'public' ? 2 : name === 'information_schema' ? 4 : 3)
    return (await this.read(`SHOW SCHEMAS FROM ${q(this.catalog)}`)).map(([s]) => s!).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  }

  private async start(wanted: string): Promise<void> {
    const later = (name: string): number => (/^(?:system|jmx)$/.test(name) ? 1 : 0)
    this.databases = (await this.read('SHOW CATALOGS')).map(([name]) => name!).sort((a, b) => later(a) - later(b) || a.localeCompare(b))
    const catalog = wanted ? this.databases.find((d) => d.toLowerCase() === wanted.toLowerCase()) : this.databases[0]
    if (!catalog) throw new DbError(wanted ? `There is no catalog ${wanted}, or this user may not see it.` : 'This user may not see any catalog.', { code: 'NO_DATABASE' })
    this.catalog = catalog
    this.schemas = await this.readSchemas()
    this.schema = this.schemas[0] ?? ''
  }

  get alive(): boolean { return !this.closed }
  get inTransaction(): boolean { return this.transaction !== '' }
  get transactionFailed(): boolean { return this.inTransaction && this.failed }
  /** What was written stays, also when something after it fails. */
  readonly atomic = false

  private headers(first: boolean): Record<string, string> {
    const { profile: { host, port, user }, secrets: { password } } = this.options
    const name = host.includes(':') ? `[${host}]` : host
    const pairs = (map: Map<string, string>): string => [...map].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join(',')
    return {
      host: port === (this.encrypted ? 443 : 80) ? name : `${name}:${port}`, accept: 'application/json', 'accept-encoding': 'gzip',
      // With a password and no user, it is an access token that says itself who this is.
      ...(password ? { authorization: user ? `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` : `Bearer ${password}` } : {}),
      ...(user ? { 'x-trino-user': encodeURIComponent(user) === user ? user : Buffer.from(user).toString('latin1') } : {}),
      ...(first ? {
        'content-type': 'text/plain; charset=utf-8', 'x-trino-source': 'Storelight', 'x-trino-client-capabilities': 'PATH,PARAMETRIC_DATETIME', 'x-trino-transaction-id': this.transaction || 'NONE',
        ...(this.catalog ? { 'x-trino-catalog': encodeURIComponent(this.catalog) } : {}), ...(this.schema ? { 'x-trino-schema': encodeURIComponent(this.schema) } : {}),
        ...(this.settings.size ? { 'x-trino-session': pairs(this.settings) } : {}), ...(this.prepared.size ? { 'x-trino-prepared-statement': pairs(this.prepared) } : {}),
        ...(this.roles.size ? { 'x-trino-role': [...this.roles].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join(',') } : {}),
      } : {}),
    }
  }

  /** What the next statements are to be sent with. */
  private remember(headers: Record<string, string | string[] | undefined>): void {
    const all = (name: string): string[] => [headers[`x-trino-${name}`] ?? []].flat().flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean)
    const pair = (text: string): [string, string] => { const at = text.indexOf('='); return [text.slice(0, at), decodeURIComponent(text.slice(at + 1).replaceAll('+', ' '))] }
    for (const v of all('set-catalog')) this.catalog = decodeURIComponent(v)
    for (const v of all('set-schema')) this.schema = decodeURIComponent(v)
    for (const v of all('set-session')) this.settings.set(...pair(v))
    for (const v of all('clear-session')) this.settings.delete(v)
    for (const v of all('added-prepare')) this.prepared.set(...pair(v))
    for (const v of all('deallocated-prepare')) this.prepared.delete(decodeURIComponent(v))
    for (const v of all('set-role')) this.roles.set(...pair(v))
    for (const v of all('started-transaction-id')) { this.transaction = v; this.failed = false }
    if (all('clear-transaction-id').length) { this.transaction = ''; this.failed = false }
  }

  private async ask(method: string, path: string, body: string | undefined, signal: AbortSignal): Promise<Answer> {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    const { host, port } = this.options.profile
    for (let attempt = 0; ; attempt++) {
      const { status, answer, headers } = await send(this.door, { method, host, port, path, headers: this.headers(body !== undefined), ...(body !== undefined ? { body } : {}) }, signal)
      if (status === 200) {
        let got: Json | undefined
        try { got = readJson(answer) } catch { /* Told below. */ }
        if (!isObject(got) || !('id' in got || 'stats' in got)) throw new DbError('This is not Trino.', { code: 'NOT_TRINO' })
        this.remember(headers)
        return got as unknown as Answer
      }
      if (status === 401 || status === 403) throw new DbError(this.options.secrets.password ? 'Trino did not accept this sign-in.' : 'Trino wants a password.', { code: this.options.secrets.password ? 'AUTHENTICATION_FAILED' : 'REQUIRED_PASSWORD', detail: answer.replace(/<[^>]*>/g, ' ').trim().slice(0, 300) })
      if (![429, 502, 503, 504].includes(status) || attempt >= 5) throw new DbError(status === 404 ? 'This is not Trino, or it has forgotten this query.' : `The server answered ${status}, which Trino does not do. ${answer.replace(/<[^>]*>/g, ' ').trim().slice(0, 300)}`.trim(), { code: 'NOT_TRINO' })
      await wait(100 * 2 ** attempt, undefined, { signal })
    }
  }

  /** Every answer of a statement until it is done. The address of the next one is only followed on this server. */
  private async *pages(sql: string, now: Running): AsyncGenerator<Answer> {
    const { signal } = now.stop
    let answer = await this.ask('POST', '/v1/statement', sql.replace(/;\s*$/, ''), signal)
    for (;;) {
      now.next = answer.nextUri ?? ''
      if (answer.error) {
        if (this.transaction) this.failed = true
        throw readTrinoError(answer.error, sql)
      }
      yield answer
      if (!answer.nextUri) return
      const { pathname, search } = new URL(answer.nextUri)
      answer = await this.ask('GET', pathname + search, undefined, signal)
    }
  }
  /** Ends a statement whose rows are no longer wanted, because the server would go on with it. */
  private async leave(now: Running): Promise<void> {
    if (!now.next) return
    const { pathname, search } = new URL(now.next)
    now.next = ''
    const { host, port } = this.options.profile
    await send(this.door, { method: 'DELETE', host, port, path: pathname + search, headers: this.headers(false) }, AbortSignal.timeout(10_000)).catch(() => {})
  }

  private begin(): Running {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    if (this.running) throw new DbError('This tab is already running a statement.', { code: 'BUSY' })
    return (this.running = { stop: new AbortController(), next: '', cancelled: false })
  }

  /** Runs a statement of the app's own. */
  private async read(sql: string): Promise<Row[]> {
    const rows: Row[] = []
    let columns: Column[] = []
    for await (const answer of this.pages(sql, { stop: new AbortController(), next: '', cancelled: false })) {
      if (answer.columns) columns = answer.columns
      for (const row of answer.data ?? []) rows.push(row.map((v, i) => cell(v, columns[i]!)))
    }
    return rows
  }

  async execute(sql: string, { maxRows, readOnly = false }: ExecuteOptions): Promise<ResultSet[]> {
    const started = performance.now()
    if (readOnly || this.options.profile.readOnly) {
      const objection = readOnlyObjection(sql, 'trino') ?? (/^(?:read|session)$/.test(judge(sql, 'trino').effect) ? null : 'This may only read, so it was not run.')
      if (objection) throw new DbError(objection, { code: 'READ_ONLY' })
    }
    const now = this.begin()
    const set = emptyResult(sql)
    try {
      let columns: Column[] = []
      let size = 0
      read: for await (const answer of this.pages(sql, now)) {
        if (answer.columns) columns = answer.columns
        if (!answer.nextUri) set.notices.push(...(answer.warnings ?? []).flatMap((w) => w.message ?? []))
        // Something was done, and the only row says to how many.
        if (answer.updateType) { set.affected = count(answer.updateCount) ?? set.affected; set.columns = []; set.rows = []; continue }
        if (!set.columns.length) set.columns = columns.map((c): ResultColumn => ({ name: c.name, type: c.type, kind: trinoKind(c.type) }))
        for (const row of answer.data ?? []) {
          if (set.rows.length >= maxRows || size > MAX_RESULT_CHARS) { set.truncated = true; await this.leave(now); break read }
          const cells = row.map((v, i) => clip(cell(v, columns[i]!)))
          for (const c of cells) size += cellSize(c)
          set.rows.push(cells)
        }
      }
      if (/^\s*use\b/i.test(sql)) set.notices.push(`The next statements of this tab use ${this.catalog}${this.schema ? `.${this.schema}` : ''}.`)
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
    const objection = this.options.profile.readOnly ? readOnlyObjection(sql, 'trino') : null
    if (objection) throw new DbError(objection, { code: 'READ_ONLY' })
    const now = this.begin()
    const abort = (): void => void this.cancel()
    signal.addEventListener('abort', abort, { once: true })
    try {
      let columns: Column[] | null = null
      for await (const answer of this.pages(sql, now)) {
        if (answer.updateType) continue
        if (!columns && answer.columns?.length) {
          columns = answer.columns
          await sink.columns(columns.map((c) => ({ name: c.name, type: c.type, kind: trinoKind(c.type) })))
        }
        if (answer.data?.length) await sink.rows(answer.data.map((row) => row.map((v, i) => cell(v, columns![i]!))))
        signal.throwIfAborted()
      }
      signal.throwIfAborted()
      if (!columns) throw new DbError('Only statements that return rows can be exported.')
    } catch (error) {
      await this.leave(now)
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
    // The address of the first answer may still be on its way.
    for (let i = 0; !now.next && this.running === now && i < 40; i++) await wait(50)
    await this.leave(now)
    now.stop.abort(new DbError('Cancelled.', { code: 'CANCELLED' }))
  }

  async useDatabase(name: string): Promise<void> {
    if (name === this.catalog) return
    this.catalog = name
    this.schemas = await this.readSchemas()
    this.schema = this.schemas[0] ?? ''
  }

  async close(): Promise<void> {
    if (this.closed) return
    if (this.running) await this.leave(this.running)
    this.closed = true
    this.door.destroy()
  }

  async serverInfo(): Promise<ServerInfo> {
    const [version, schemas] = await Promise.all([this.read('SELECT version()').then((r) => r[0]?.[0] ?? '', () => ''), this.readSchemas()])
    return {
      version, flavor: 'Trino', encrypted: this.encrypted, database: this.catalog, databases: this.databases, schemas, atomic: false,
    }
  }

  private at(schema: string, name: string): string { return `${q(this.catalog)}.${q(schema)}.${q(name)}` }

  async listObjects(schema: string): Promise<DbObject[]> {
    const [tables, stored, functions] = await Promise.all([
      this.read(`SELECT table_name, table_type FROM ${q(this.catalog)}.information_schema.tables WHERE table_schema = ${trinoText(schema)}`),
      this.read(`SELECT name FROM system.metadata.materialized_views WHERE catalog_name = ${trinoText(this.catalog)} AND schema_name = ${trinoText(schema)}`).catch(() => []),
      // Not every catalog can hold functions.
      this.read(`SHOW FUNCTIONS FROM ${q(this.catalog)}.${q(schema)}`).catch(() => []),
    ])
    const kept = new Set(stored.map(([name]) => name))
    return [
      ...tables.map(([name, type]): DbObject => ({ name: name!, kind: (kept.has(name!) ? 'materialized view' : type === 'VIEW' ? 'view' : 'table') satisfies ObjectKind, rowEstimate: null, sizeBytes: null })),
      ...functions.map(([name, , signature]): DbObject => ({ name: name!, kind: 'function', catalog: this.catalog, signature: signature ?? '', rowEstimate: null, sizeBytes: null })),
    ].sort((a, b) => a.name.localeCompare(b.name))
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const [columns, about, [kind], stored] = await Promise.all([
      this.read(`SHOW COLUMNS FROM ${this.at(schema, table)}`),
      this.read(`SELECT column_name, is_nullable, column_default FROM ${q(this.catalog)}.information_schema.columns WHERE table_schema = ${trinoText(schema)} AND table_name = ${trinoText(table)}`).catch(() => []),
      this.read(`SELECT table_type FROM ${q(this.catalog)}.information_schema.tables WHERE table_schema = ${trinoText(schema)} AND table_name = ${trinoText(table)}`),
      this.read(`SELECT name FROM system.metadata.materialized_views WHERE catalog_name = ${trinoText(this.catalog)} AND schema_name = ${trinoText(schema)} AND name = ${trinoText(table)}`).catch(() => []),
    ])
    const more = new Map(about.map(([name, nullable, value]) => [name, { nullable: nullable !== 'NO', value: value ?? null }]))
    const divided = columns.filter(([, , extra]) => /partition key/i.test(extra ?? '')).map(([name]) => name!)
    return {
      schema, name: table, kind: stored.length ? 'materialized view' : kind?.[0] === 'VIEW' ? 'view' : 'table',
      columns: columns.map(([name, type, , comment]) => ({
        name: name!, type: type!, kind: trinoKind(type!), nullable: more.get(name!)?.nullable ?? true, default: more.get(name!)?.value ?? null, primaryKey: false, generated: false, autoIncrement: false, comment: comment ?? '',
      })),
      // Not an index, but it says which filters make a query fast.
      indexes: divided.length ? [{ name: 'partitions', columns: divided, method: 'divided by', unique: false, primary: false }] : [],
      foreignKeys: [], referencedBy: [], rowKey: [],
    }
  }

  private columnRows(schema: string): Promise<Row[]> {
    return this.read(`SELECT table_name, column_name, data_type FROM ${q(this.catalog)}.information_schema.columns WHERE table_schema = ${trinoText(schema)} ORDER BY table_name, ordinal_position`)
  }
  async columnNames(schema: string): Promise<Record<string, string[]>> {
    const out = new Map<string, string[]>()
    for (const [table, column] of await this.columnRows(schema)) out.set(table!, [...(out.get(table!) ?? []), column!])
    return Object.fromEntries(out)
  }
  async diagram(schema: string): Promise<Diagram> { return diagramOf((await this.columnRows(schema)).map((r) => [...r, 'false']), []) }

  async definition(schema: string, object: Pick<DbObject, 'name' | 'kind'>): Promise<string> {
    const rows = await this.read(`SHOW CREATE ${object.kind.toUpperCase()} ${this.at(schema, object.name)}`)
    if (!rows.length) throw new DbError(`${schema}.${object.name} no longer exists.`, { code: 'NOT_FOUND' })
    return `${rows.map(([sql]) => sql!).join('\n\n')};`
  }

  async processes(): Promise<ServerProcess[]> {
    const found = await this.read("SELECT query_id, state, \"user\", source, query, date_diff('second', created, now()) FROM system.runtime.queries WHERE state NOT IN ('FINISHED', 'FAILED') AND query NOT LIKE '%system.runtime.queries%' ORDER BY created")
    return found.map(([id, state, user, source, sql, seconds]) => ({
      id: id!, user: user ?? '', from: '', database: '', app: source ?? '', state: 'running' as const, detail: state === 'RUNNING' ? '' : (state ?? '').replaceAll('_', ' ').toLowerCase(), seconds: Number(seconds ?? 0), sql: sql ?? '', blockedBy: [],
    }))
  }
  async stopProcess({ id }: ServerProcess): Promise<void> {
    await this.read(`CALL system.runtime.kill_query(query_id => ${trinoText(id)}, message => 'Stopped in Storelight')`)
  }
}
