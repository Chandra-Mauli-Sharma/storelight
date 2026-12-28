import { request as httpRequest, type IncomingMessage } from 'node:http'
import { setTimeout as wait } from 'node:timers/promises'
import { bigqueryText, isGoogle } from '../shared/bigquery'
import type { Diagram } from '../shared/diagram'
import { spannerCell, spannerKind, spannerName, spannerOptions, spannerType, type SpannerNode, type SpannerType } from '../shared/spanner'
import { judge, readOnlyObjection, tokenize } from '../shared/sql'
import type { DbObject, ResultColumn, ResultSet, ServerInfo, TableDetail } from '../shared/types'
import { cellSize, clip, diagramOf, emptyResult, incomingKeys, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { DbError } from './errors'
import { GoogleSignIn, readKey } from './google'
import { openDoor, send, type Door } from './http'

const SCOPE = 'https://www.googleapis.com/auth/cloud-platform'
/** Another transaction was first, which the server only says at the end. A statement on its own can simply run again. */
const TRIES = 5

type Row = (string | null)[]
interface Field { name?: string; type: SpannerType }
interface Part {
  metadata?: { rowType?: { fields?: Field[] }; transaction?: { id?: string } }; values?: unknown[]; chunkedValue?: boolean
  stats?: { rowCountExact?: string; rowCountLowerBound?: string; queryPlan?: { planNodes?: SpannerNode[] } }; error?: Failure; result?: Part
}
interface Failure { code?: number; message?: string; status?: string }
interface Operation { name: string; done?: boolean; error?: Failure }
interface Transaction { id: string; readOnly: boolean; database: string; failed: boolean }
interface Running { stop: AbortController; cancelled: boolean }

export function readSpannerError(status: number, failure: Failure | undefined, sql = ''): DbError {
  if (!failure || (failure.code === undefined && failure.message === undefined)) return new DbError(`This is not Spanner, or something in front of it answered ${status}.`, { code: 'NOT_SPANNER' })
  const text = failure.message ?? 'The server gave no reason.'
  const code = failure.status ?? ({ 3: 'INVALID_ARGUMENT', 5: 'NOT_FOUND', 6: 'ALREADY_EXISTS', 7: 'PERMISSION_DENIED', 9: 'FAILED_PRECONDITION', 10: 'ABORTED', 16: 'UNAUTHENTICATED' }[failure.code ?? 0] ?? String(failure.code ?? status))
  if (code === 'UNAUTHENTICATED' || status === 401) return new DbError('Google did not accept this sign-in.', { code: 'AUTHENTICATION_FAILED', detail: text })
  if (code === 'ABORTED') return new DbError('Another transaction changed the same rows first, so Spanner took this one back. Nothing was saved. Run it again.', { code, detail: text })
  if (code === 'PERMISSION_DENIED') return new DbError(/has not been used|is disabled/i.test(text) ? 'The Cloud Spanner API is not turned on in this project.' : 'This sign-in may not do that. It needs the role Cloud Spanner Database Reader to read, or Cloud Spanner Database User to change rows and tables.', { code, detail: text })
  // The emulator cannot say over the web what is wrong with a query.
  if (text === 'failed to marshal error message') return new DbError('There is a mistake in this statement. The emulator writes which one into its own log.', { code: 'INVALID_ARGUMENT' })
  const at = /\s*\[at (\d+):(\d+)\]/.exec(text)
  if (!at) return new DbError(text, { code })
  const position = sql.split('\n').slice(0, Number(at[1]) - 1).reduce((n, l) => n + l.length + 1, 0) + Number(at[2]) - 1
  return new DbError(text.slice(0, at.index), { code, ...(position <= sql.length ? { position } : {}) })
}

/** Finds the objects in a list of them, or in lines of them, while the text is still coming. */
export class Pieces {
  private text = ''
  private at = 0
  private start = -1
  private depth = 0
  private inText = false
  private escaped = false
  add(more: string): string[] {
    this.text += more
    const out: string[] = []
    for (; this.at < this.text.length; this.at++) {
      const c = this.text[this.at]
      if (this.escaped) this.escaped = false
      else if (this.inText) { if (c === '\\') this.escaped = true; else if (c === '"') this.inText = false }
      else if (c === '"') this.inText = true
      else if (c === '{') { if (this.depth++ === 0) this.start = this.at }
      else if (c === '}' && --this.depth === 0) { out.push(this.text.slice(this.start, this.at + 1)); this.start = -1 }
    }
    const keep = this.start < 0 ? this.text.length : this.start
    this.text = this.text.slice(keep)
    this.at -= keep
    if (this.start >= 0) this.start = 0
    return out
  }
}

/** A value that was cut in two between parts goes on in the next one: text and lists are joined, and so are their last and first items. */
export function joinValue(a: unknown, b: unknown): unknown {
  if (typeof a === 'string' && typeof b === 'string') return a + b
  if (!Array.isArray(a) || !Array.isArray(b)) return b
  const last: unknown = a.at(-1)
  const first: unknown = b[0]
  if (a.length && b.length && ((typeof last === 'string' && typeof first === 'string') || (Array.isArray(last) && Array.isArray(first)))) return [...(a as unknown[]).slice(0, -1), joinValue(last, first), ...(b as unknown[]).slice(1)]
  return [...(a as unknown[]), ...(b as unknown[])]
}

/** A connection to the databases of an instance. */
export class SpannerSession implements DbSession {
  private closed = false
  private database: string
  private readonly google: GoogleSignIn | null
  /** The server wants one of these for every request, and ends it after an hour without any. */
  private readonly sessions = new Map<string, Promise<string>>()
  private running: Running | null = null
  private transaction: Transaction | null = null
  private turn = 0
  private databases: string[] = []

  private constructor(private readonly options: OpenOptions, private readonly instance: string, private readonly door: Door, private readonly encrypted: boolean, google: GoogleSignIn | null) {
    this.database = options.database || options.profile.database
    this.google = google
  }

  static async open(options: OpenOptions): Promise<SpannerSession> {
    const hosted = isGoogle(options.profile.host)
    const settings = spannerOptions(options.profile.options ?? '')
    const key = hosted || settings.key ? await readKey(settings.key) : null
    const project = settings.project ?? key?.project_id ?? key?.quota_project_id
    if (!project) throw new DbError('Enter the ID of the project, because the sign-in does not name one.', { code: 'NO_PROJECT' })
    if (!settings.instance) throw new DbError('Enter the ID of the instance.', { code: 'NO_INSTANCE' })
    const there: OpenOptions = hosted ? { ...options, profile: { ...options.profile, tls: { ...options.profile.tls, mode: 'verify' } } } : options
    const { door, encrypted } = await openDoor(there, 'The emulator has none, so choose no encryption for it.')
    const session = new SpannerSession(there, `projects/${project}/instances/${settings.instance}`, door, encrypted, key ? new GoogleSignIn(there, key, SCOPE) : null)
    try {
      await session.start()
      return session
    } catch (error) {
      await session.close()
      throw error
    }
  }

  private async start(): Promise<void> {
    const { signal } = new AbortController()
    let page = ''
    do {
      const got = await this.ask<{ databases?: { name: string }[]; nextPageToken?: string }>('GET', `${this.instance}/databases?pageSize=1000${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`, undefined, signal).catch((error: unknown) => {
        const { code, detail } = (error as DbError).info ?? {}
        // Someone who may use one database may not have the right to list them.
        if (code === 'PERMISSION_DENIED' && this.database) return { databases: [{ name: this.database }] }
        if (code === 'NOT_FOUND') throw new DbError('There is no such instance in this project.', { code: 'NO_INSTANCE', ...(detail ? { detail } : {}) })
        throw error
      })
      this.databases.push(...(got.databases ?? []).map((d) => d.name.split('/').at(-1)!))
      page = ('nextPageToken' in got && got.nextPageToken) || ''
    } while (page)
    this.databases.sort((a, b) => a.localeCompare(b))
    if (this.database && !this.databases.includes(this.database)) throw new DbError(`There is no database ${this.database} in this instance.`, { code: 'NO_DATABASE' })
    if (this.database) await this.sessionOf(this.database)
  }

  get alive(): boolean { return !this.closed }
  get inTransaction(): boolean { return this.transaction !== null }
  get transactionFailed(): boolean { return this.transaction?.failed ?? false }

  private async letter(method: string, path: string, body: object | undefined): Promise<Parameters<typeof send>[1]> {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    const { host, port } = this.options.profile
    const name = host.includes(':') ? `[${host}]` : host
    const token = await this.google?.token()
    return {
      method, host, port, path: `/v1/${path}`, ...(body ? { body: JSON.stringify(body) } : {}),
      headers: { host: port === 443 ? name : `${name}:${port}`, accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    }
  }

  private async ask<T>(method: string, path: string, body: object | undefined, signal: AbortSignal): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const { status, answer } = await send(this.door, await this.letter(method, path, body), signal)
      let got: unknown
      try { got = JSON.parse(answer || '{}') } catch { /* Said below. */ }
      if (status >= 200 && status < 300 && got) return got as T
      const failure = got && typeof got === 'object' ? ((got as { error?: Failure }).error ?? (got as Failure)) : undefined
      if (status === 401 && this.google && attempt === 0) { this.google.forget(); continue }
      if (![429, 503].includes(status) || attempt >= 4) throw readSpannerError(status, failure)
      await wait(300 * 2 ** attempt, undefined, { signal })
    }
  }

  private sessionOf(database: string): Promise<string> {
    if (!database) return Promise.reject(new DbError('Choose a database first.', { code: 'NO_DATABASE' }))
    const known = this.sessions.get(database)
    if (known) return known
    const { signal } = new AbortController()
    const made = (async () => {
      const about = await this.ask<{ databaseDialect?: string }>('GET', `${this.instance}/databases/${encodeURIComponent(database)}`, undefined, signal).catch(() => null)
      if (about?.databaseDialect === 'POSTGRESQL') throw new DbError(`${database} speaks the SQL of PostgreSQL. Start Google's PGAdapter for it, and connect to that as PostgreSQL.`, { code: 'OTHER_DIALECT' })
      return (await this.ask<{ name: string }>('POST', `${this.instance}/databases/${encodeURIComponent(database)}/sessions`, {}, signal)).name
    })()
    this.sessions.set(database, made)
    made.catch(() => this.sessions.delete(database))
    return made
  }

  /** Sends a statement, and hands over the parts of its answer as they come. */
  private async *parts(database: string, body: Record<string, unknown>, sql: string, signal: AbortSignal): AsyncGenerator<Part> {
    for (let attempt = 0; ; attempt++) {
      const session = await this.sessionOf(database)
      const { body: text, headers, ...to } = await this.letter('POST', `${session}:executeStreamingSql`, { sql, ...body })
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        signal.throwIfAborted()
        const req = httpRequest({ ...to, agent: this.door, headers: { 'user-agent': 'Storelight', ...headers, 'content-length': Buffer.byteLength(text!) } })
        const stop = (): void => { req.destroy(signal.reason as Error) }
        signal.addEventListener('abort', stop, { once: true })
        req.on('close', () => signal.removeEventListener('abort', stop))
        req.on('error', reject)
        req.on('response', resolve)
        req.end(text)
      })
      try {
        response.setEncoding('utf8')
        const status = response.statusCode ?? 0
        const pieces = new Pieces()
        let some = false
        let failure: Failure | undefined
        for await (const more of response as AsyncIterable<string>) {
          for (const piece of pieces.add(more)) {
            const got = JSON.parse(piece) as Part & Failure
            if (got.error || status >= 300) { failure ??= got.error ?? got; continue }
            some = true
            yield got.result ?? got
          }
        }
        if (failure || status >= 300) {
          // It was left alone for an hour, or the server put it away.
          if (!some && attempt === 0 && !this.transaction && /session not found/i.test(failure?.message ?? '')) { this.sessions.delete(database); continue }
          throw readSpannerError(status, failure, sql)
        }
        return
      } catch (error) {
        signal.throwIfAborted()
        throw error
      } finally {
        response.destroy()
      }
    }
  }

  /** Runs a query and hands over its rows until `onRows` says that it has enough. */
  private async rows(database: string, sql: string, body: Record<string, unknown>, signal: AbortSignal, onStart: (columns: ResultColumn[]) => Promise<void> | void, onRows: (rows: Row[]) => Promise<boolean | void> | boolean | void): Promise<{ stats: Part['stats']; transaction: string | undefined }> {
    let fields: Field[] = []
    let started = false
    let stats: Part['stats']
    let transaction: string | undefined
    let open: unknown
    let half = false
    let row: Row = []
    for await (const part of this.parts(database, body, sql, signal)) {
      if (part.metadata && !started) {
        fields = part.metadata.rowType?.fields ?? []
        transaction = part.metadata.transaction?.id
        started = true
        await onStart(fields.map((f, i): ResultColumn => { const type = spannerType(f.type); return { name: f.name || `column ${i + 1}`, type, kind: spannerKind(type) } }))
      }
      if (part.stats) stats = part.stats
      const values = [...(part.values ?? [])]
      if (half && values.length) { values[0] = joinValue(open, values[0]); half = false }
      if (part.chunkedValue && values.length) { open = values.pop(); half = true }
      const done: Row[] = []
      for (const value of values) {
        row.push(spannerCell(fields[row.length]!.type, value))
        if (row.length === fields.length) { done.push(row); row = [] }
      }
      if (done.length && (await onRows(done))) break
    }
    return { stats, transaction }
  }

  /** Runs a query of the app's own. */
  private async read(sql: string, database = this.database): Promise<Row[]> {
    const out: Row[] = []
    await this.rows(database, sql, {}, new AbortController().signal, () => {}, (rows) => { out.push(...rows) })
    return out
  }

  private begin(): Running {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    if (this.running) throw new DbError('This tab is already running a statement.', { code: 'BUSY' })
    return (this.running = { stop: new AbortController(), cancelled: false })
  }

  private async startTransaction(readOnly: boolean, database: string, signal: AbortSignal): Promise<Transaction> {
    const session = await this.sessionOf(database)
    const { id } = await this.ask<{ id: string }>('POST', `${session}:beginTransaction`, { options: readOnly ? { readOnly: { strong: true } } : { readWrite: {} } }, signal)
    return { id, readOnly, database, failed: false }
  }

  /** BEGIN, COMMIT and ROLLBACK, which Spanner has as requests of their own. */
  private async control(words: string[], signal: AbortSignal): Promise<void> {
    const [verb] = words
    const open = this.transaction
    if (verb === 'BEGIN' || verb === 'START') {
      if (open) throw new DbError('A transaction is already open.', { code: 'IN_TRANSACTION' })
      this.transaction = await this.startTransaction(this.options.profile.readOnly || (words.includes('READ') && words.includes('ONLY')), this.database, signal)
      return
    }
    this.transaction = null
    if (!open || open.readOnly) return
    const session = await this.sessionOf(open.database)
    if (verb === 'COMMIT') {
      if (open.failed) throw new DbError('A statement in this transaction failed, so nothing was saved.', { code: 'TRANSACTION_FAILED' })
      await this.ask('POST', `${session}:commit`, { transactionId: open.id }, signal)
    } else await this.ask('POST', `${session}:rollback`, { transactionId: open.id }, signal).catch(() => {})
  }

  /** Tables are changed by a request of their own, that takes a while and stands outside of every transaction. */
  private async change(sql: string, signal: AbortSignal): Promise<void> {
    if (this.transaction) throw new DbError('Spanner changes tables outside of transactions. Commit or roll back first.', { code: 'IN_TRANSACTION' })
    if (/^\s*(?:create|drop)\s+database\b/i.test(sql)) throw new DbError('Create or remove a database in the Google Cloud console.', { code: 'NOT_SUPPORTED' })
    if (!this.database) throw new DbError('Choose a database first.', { code: 'NO_DATABASE' })
    let now = await this.ask<Operation>('PATCH', `${this.instance}/databases/${encodeURIComponent(this.database)}/ddl`, { statements: [sql.replace(/;\s*$/, '')] }, signal)
    for (let ms = 100; !now.done; ms = Math.min(ms * 1.5, 3000)) {
      await wait(ms, undefined, { signal })
      now = await this.ask<Operation>('GET', now.name, undefined, signal)
    }
    if (now.error) throw readSpannerError(200, now.error, sql)
  }

  async execute(sql: string, { maxRows, readOnly = false }: ExecuteOptions): Promise<ResultSet[]> {
    const started = performance.now()
    const only = readOnly || this.options.profile.readOnly
    const words = tokenize(sql, 'spanner').filter((t) => t.kind !== 'comment' && t.kind !== 'semicolon')
    const first = words[0]?.text.toUpperCase() ?? ''
    const { effect } = judge(sql, 'spanner')
    const now = this.begin()
    const { signal } = now.stop
    const limit = this.options.profile.statementTimeoutMs
    const timer = limit > 0 ? setTimeout(() => now.stop.abort(new DbError(`Stopped after ${limit / 1000} seconds, the limit set for this connection.`, { code: 'TIMEOUT' })), limit) : null
    const set = emptyResult(sql)
    try {
      if (/^(?:BEGIN|START|COMMIT|ROLLBACK)$/.test(first)) { await this.control(words.map((t) => t.text.toUpperCase()), signal); return [set] }
      if (first === 'EXPLAIN') return [{ ...(await this.explain(sql, words, signal)), durationMs: performance.now() - started }]
      const objection = only ? readOnlyObjection(sql, 'spanner') : null
      if (objection) throw new DbError(objection, { code: 'READ_ONLY' })
      if (effect === 'schema') { await this.change(sql, signal); set.durationMs = performance.now() - started; return [set] }
      let size = 0
      const once = async (body: Record<string, unknown>): ReturnType<SpannerSession['rows']> => {
        set.rows = []
        size = 0
        return this.rows(this.transaction?.database ?? this.database, sql, body, signal, (columns) => { set.columns = columns }, (rows) => {
          for (const row of rows) {
            if (set.rows.length >= maxRows || size > MAX_RESULT_CHARS) {
              // A change goes on to its end, because hanging up would take it back.
              set.truncated = true
              return effect !== 'write'
            }
            const cells = row.map(clip)
            for (const cell of cells) size += cellSize(cell)
            set.rows.push(cells)
          }
          return false
        })
      }
      let stats: Part['stats']
      if (this.transaction) {
        const { id } = this.transaction
        ;({ stats } = await once({ transaction: { id }, ...(effect === 'write' ? { seqno: String(++this.turn) } : {}) }).catch((error: unknown) => { if (error instanceof DbError && error.info.code === 'ABORTED') this.transaction!.failed = true; throw error }))
      } else if (effect === 'write') {
        for (let attempt = 1; ; attempt++) {
          try {
            const done = await once({ transaction: { begin: { readWrite: {} } }, seqno: '1' })
            stats = done.stats
            await this.ask('POST', `${await this.sessionOf(this.database)}:commit`, { transactionId: done.transaction }, signal)
            break
          } catch (error) {
            if (!(error instanceof DbError) || error.info.code !== 'ABORTED' || attempt >= TRIES) throw error
            await wait(50 * 2 ** attempt * (1 + Math.random()), undefined, { signal })
          }
        }
      } else ({ stats } = await once({}))
      const count = stats?.rowCountExact ?? stats?.rowCountLowerBound
      if (effect === 'write' && count !== undefined) set.affected = Number(count)
    } catch (error) {
      if (!now.cancelled) throw error
      if (!set.columns.length || effect === 'write') throw new DbError('Cancelled.', { code: 'CANCELLED' })
      set.cancelled = true
    } finally {
      if (timer) clearTimeout(timer)
      this.running = null
    }
    set.durationMs = performance.now() - started
    return [set]
  }

  /** Spanner has no EXPLAIN. It gives the plan when a query is sent for it. */
  private async explain(sql: string, words: { text: string; start: number }[], signal: AbortSignal): Promise<ResultSet> {
    const measured = /^analyze$/i.test(words[1]?.text ?? '')
    const inner = words[measured ? 2 : 1]
    if (!inner) throw new DbError('Write a query after EXPLAIN.')
    const query = sql.slice(inner.start).replace(/;\s*$/, '')
    const { effect } = judge(query, 'spanner')
    if (effect !== 'read' && (measured || effect !== 'write')) throw new DbError(measured ? 'EXPLAIN ANALYZE runs the query, so it only takes a SELECT here.' : 'Spanner has a plan only for queries and changes of rows.')
    const { stats } = await this.rows(this.database, query, { queryMode: measured ? 'PROFILE' : 'PLAN', ...(effect === 'write' ? { transaction: { begin: { readWrite: {} } }, seqno: '1' } : {}) }, signal, () => {}, () => false)
    const nodes = stats?.queryPlan?.planNodes ?? []
    const set = emptyResult(sql)
    set.columns = [{ name: 'QUERY PLAN', type: 'JSON', kind: 'json' }]
    set.rows = [[JSON.stringify(nodes)]]
    return set
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const objection = this.options.profile.readOnly ? readOnlyObjection(sql, 'spanner') : null
    if (objection) throw new DbError(objection, { code: 'READ_ONLY' })
    const now = this.begin()
    const stop = (): void => now.stop.abort(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    try {
      await this.rows(this.transaction?.database ?? this.database, sql, this.transaction ? { transaction: { id: this.transaction.id } } : {}, now.stop.signal, (columns) => {
        if (!columns.length) throw new DbError('Only statements that return rows can be exported.')
        return sink.columns(columns)
      }, async (rows) => { await sink.rows(rows); return false })
      signal.throwIfAborted()
    } finally {
      signal.removeEventListener('abort', stop)
      this.running = null
    }
  }

  cancel(): Promise<void> {
    const now = this.running
    if (now && !now.cancelled) {
      now.cancelled = true
      now.stop.abort(new DbError('Cancelled.', { code: 'CANCELLED' }))
    }
    return Promise.resolve()
  }

  useDatabase(name: string): Promise<void> {
    if (this.transaction && name !== this.database) return Promise.reject(new DbError('Commit or roll back before you change the database.', { code: 'IN_TRANSACTION' }))
    this.database = name
    return Promise.resolve()
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.running?.stop.abort(new DbError('This connection is closed.', { code: 'CLOSED' }))
    if (this.transaction) await this.control(['ROLLBACK'], AbortSignal.timeout(5000)).catch(() => {})
    // The server counts them, and only takes so many.
    await Promise.all([...this.sessions.values()].map((made) => made.then((name) => this.ask('DELETE', name, undefined, AbortSignal.timeout(5000))).catch(() => {})))
    this.closed = true
    this.door.destroy()
    this.google?.close()
  }

  serverInfo(): Promise<ServerInfo> {
    return Promise.resolve({ version: '', flavor: 'Spanner', encrypted: this.encrypted, database: this.database, databases: this.databases, schemas: this.databases })
  }

  /** Tables of a schema with a name are listed as schema.table. */
  private static readonly NAME = "IF(t.table_schema = '', t.table_name, CONCAT(t.table_schema, '.', t.table_name))"
  private static readonly OWN = "t.table_schema NOT IN ('INFORMATION_SCHEMA', 'SPANNER_SYS')"
  private static at(name: string): { schema: string; table: string } {
    const dot = name.lastIndexOf('.')
    return { schema: bigqueryText(name.slice(0, Math.max(0, dot))), table: bigqueryText(name.slice(dot + 1)) }
  }

  async listObjects(schema: string): Promise<DbObject[]> {
    const rows = await this.read(`SELECT ${SpannerSession.NAME}, t.table_type FROM information_schema.tables t WHERE ${SpannerSession.OWN}`, schema)
    return rows.map(([name, type]): DbObject => ({ name: name!, kind: type === 'VIEW' ? 'view' : 'table', rowEstimate: null, sizeBytes: null })).sort((a, b) => a.name.localeCompare(b.name))
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const at = SpannerSession.at(table)
    const here = `t.table_schema = ${at.schema} AND t.table_name = ${at.table}`
    const joined = (alias: string): string => `IF(${alias}.table_schema = '', ${alias}.table_name, CONCAT(${alias}.table_schema, '.', ${alias}.table_name))`
    const keys = (where: string): string => `SELECT r.constraint_name, ${joined('k')}, k.column_name, ${joined('u')}, u.column_name, r.delete_rule
      FROM information_schema.referential_constraints r
      JOIN information_schema.key_column_usage k ON k.constraint_schema = r.constraint_schema AND k.constraint_name = r.constraint_name
      JOIN information_schema.key_column_usage u ON u.constraint_schema = r.unique_constraint_schema AND u.constraint_name = r.unique_constraint_name AND u.ordinal_position = k.position_in_unique_constraint
      WHERE ${where} ORDER BY r.constraint_name, k.ordinal_position`
    const [[about], columns, indexes, links, incoming, checks] = await Promise.all([
      this.read(`SELECT t.table_type FROM information_schema.tables t WHERE ${here}`, schema),
      this.read(`SELECT t.column_name, t.spanner_type, t.is_nullable, t.column_default, t.is_generated, t.generation_expression, t.is_identity FROM information_schema.columns t WHERE ${here} ORDER BY t.ordinal_position`, schema),
      this.read(`SELECT i.index_name, i.index_type, i.is_unique, t.column_name FROM information_schema.indexes i JOIN information_schema.index_columns t ON t.table_schema = i.table_schema AND t.table_name = i.table_name AND t.index_name = i.index_name
        WHERE ${here} AND t.ordinal_position IS NOT NULL AND NOT i.spanner_is_managed ORDER BY i.index_type = 'PRIMARY_KEY' DESC, i.index_name, t.ordinal_position`, schema),
      this.read(keys(`k.table_schema = ${at.schema} AND k.table_name = ${at.table}`), schema),
      this.read(keys(`u.table_schema = ${at.schema} AND u.table_name = ${at.table}`), schema),
      this.read(`SELECT c.constraint_name, c.check_clause FROM information_schema.check_constraints c JOIN information_schema.table_constraints t ON t.constraint_schema = c.constraint_schema AND t.constraint_name = c.constraint_name
        WHERE ${here} AND NOT STARTS_WITH(c.constraint_name, 'CK_IS_NOT_NULL_')`, schema),
    ])
    if (!about) throw new DbError(`${table} no longer exists.`, { code: 'NOT_FOUND' })
    const found = new Map<string, TableDetail['indexes'][number]>()
    for (const [name, type, unique, column] of indexes) {
      const primary = type === 'PRIMARY_KEY'
      const index = found.get(name!) ?? { name: name!, columns: [], method: '', unique: primary || unique === 'true', primary }
      index.columns.push(column!)
      found.set(name!, index)
    }
    const primary = [...found.values()].find((i) => i.primary)?.columns ?? []
    const foreign = new Map<string, TableDetail['foreignKeys'][number]>()
    for (const [name, , column, refTable, refColumn, onDelete] of links) {
      const key = foreign.get(name!) ?? { name: name!, columns: [], refSchema: schema, refTable: refTable!, refColumns: [], onUpdate: 'NO ACTION', onDelete: onDelete ?? 'NO ACTION' }
      key.columns.push(column!)
      key.refColumns.push(refColumn!)
      foreign.set(name!, key)
    }
    return {
      schema, name: table, kind: about[0] === 'VIEW' ? 'view' : 'table',
      columns: columns.map(([name, type, nullable, value, generated, expression, identity]) => ({
        name: name!, type: type!, kind: spannerKind(type!), nullable: nullable === 'YES', default: value ?? expression ?? null, primaryKey: primary.includes(name!), generated: generated === 'ALWAYS', autoIncrement: identity === 'YES', comment: '',
      })),
      indexes: [...found.values()], foreignKeys: [...foreign.values()],
      referencedBy: incomingKeys(incoming.map(([name, from, column, , refColumn]) => [name!, schema, from!, column!, refColumn!])),
      ...(checks.length ? { checks: checks.map(([name, sql]) => ({ name: name!, sql: sql! })) } : {}),
      rowKey: about[0] === 'VIEW' ? [] : primary,
    }
  }

  private columnRows(schema: string): Promise<Row[]> {
    return this.read(`SELECT ${SpannerSession.NAME}, t.column_name, t.spanner_type, CAST(EXISTS (SELECT 1 FROM information_schema.index_columns i WHERE i.table_schema = t.table_schema AND i.table_name = t.table_name AND i.index_type = 'PRIMARY_KEY' AND i.column_name = t.column_name) AS STRING)
      FROM information_schema.columns t WHERE ${SpannerSession.OWN} ORDER BY t.table_schema, t.table_name, t.ordinal_position`, schema)
  }
  async columnNames(schema: string): Promise<Record<string, string[]>> {
    const out = new Map<string, string[]>()
    for (const [table, column] of await this.columnRows(schema)) out.set(table!, [...(out.get(table!) ?? []), column!])
    return Object.fromEntries(out)
  }
  async diagram(schema: string): Promise<Diagram> {
    const joined = (alias: string): string => `IF(${alias}.table_schema = '', ${alias}.table_name, CONCAT(${alias}.table_schema, '.', ${alias}.table_name))`
    const [columns, keys, parents] = await Promise.all([
      this.columnRows(schema),
      this.read(`SELECT r.constraint_name, ${joined('k')}, k.column_name, ${joined('u')}, u.column_name FROM information_schema.referential_constraints r
        JOIN information_schema.key_column_usage k ON k.constraint_schema = r.constraint_schema AND k.constraint_name = r.constraint_name
        JOIN information_schema.key_column_usage u ON u.constraint_schema = r.unique_constraint_schema AND u.constraint_name = r.unique_constraint_name AND u.ordinal_position = k.position_in_unique_constraint ORDER BY r.constraint_name, k.ordinal_position`, schema),
      // A table whose rows lie inside those of another begins with the same key.
      this.read(`SELECT 'interleaved', ${SpannerSession.NAME}, i.column_name, IF(t.table_schema = '', t.parent_table_name, CONCAT(t.table_schema, '.', t.parent_table_name)), i.column_name FROM information_schema.tables t
        JOIN information_schema.index_columns i ON i.table_schema = t.table_schema AND i.table_name = t.parent_table_name AND i.index_type = 'PRIMARY_KEY' WHERE ${SpannerSession.OWN} AND t.parent_table_name IS NOT NULL AND t.parent_table_name != '' ORDER BY t.table_name, i.ordinal_position`, schema),
    ])
    return diagramOf(columns, [...parents, ...keys])
  }

  async definition(schema: string, object: Pick<DbObject, 'name' | 'kind'>): Promise<string> {
    const { statements = [] } = await this.ask<{ statements?: string[] }>('GET', `${this.instance}/databases/${encodeURIComponent(schema || this.database)}/ddl`, undefined, new AbortController().signal)
    const plain = (text: string): string => text.replaceAll('`', '').toLowerCase()
    const name = plain(spannerName(object.name)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const about = new RegExp(`^(?:create (?:or replace )?(?:table|view)(?: if not exists)?|alter table|create (?:(?:unique|null_filtered|search|vector) )*index(?: if not exists)? [\\w.]+\\s+on) ${name}(?![\\w.])`)
    const found = statements.filter((s) => about.test(plain(s).replace(/\s+/g, ' ')))
    if (!found.length) throw new DbError(`${object.name} no longer exists.`, { code: 'NOT_FOUND' })
    return `${found.join(';\n\n')};`
  }
}
