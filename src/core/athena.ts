import { randomUUID } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { athenaOf, athenaSql, athenaType, checkAthena, type AthenaOptions } from '../shared/athena'
import type { Diagram } from '../shared/diagram'
import { judge, quoteIdent, readOnlyObjection } from '../shared/sql'
import { trinoKind } from '../shared/trino'
import type { DbObject, ResultColumn, ResultSet, ServerInfo, ServerProcess, TableDetail } from '../shared/types'
import { awsProfileKeys, signAws, type AwsKeys } from './aws'
import { cellSize, clip, diagramOf, emptyResult, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { DbError } from './errors'
import { openDoor, send, type Door } from './http'
import { readTrinoError } from './trino'

/** Waits, and says why when it was told to stop. */
const wait = (ms: number, signal?: AbortSignal): Promise<void> => pause(ms, undefined, signal ? { signal } : {}).catch(() => { throw signal!.reason })
interface Column { Name?: string; Type?: string; Comment?: string }
interface Table { Name: string; TableType?: string; Columns?: Column[]; PartitionKeys?: Column[]; Parameters?: Record<string, string> }
interface Execution {
  QueryExecutionId?: string; Query?: string; StatementType?: string; WorkGroup?: string
  QueryExecutionContext?: { Database?: string; Catalog?: string }
  Status?: { State?: string; StateChangeReason?: string; SubmissionDateTime?: number }
  Statistics?: { DataScannedInBytes?: number }
}
interface Answer {
  NextToken?: string
  QueryExecutionId?: string
  QueryExecution?: Execution
  QueryExecutions?: Execution[]
  QueryExecutionIds?: string[]
  UpdateCount?: number
  ResultSet?: { Rows?: { Data?: { VarCharValue?: string }[] }[]; ResultSetMetadata?: { ColumnInfo?: { Name?: string; Label?: string; Type?: string }[] } }
  DataCatalogsSummary?: { CatalogName?: string }[]
  DatabaseList?: { Name: string }[]
  TableMetadataList?: Table[]
  TableMetadata?: Table
  WorkGroup?: { Configuration?: { EngineVersion?: { EffectiveEngineVersion?: string } } }
}
type Row = (string | null)[]

const SIGN_IN = /^(?:UnrecognizedClient|InvalidSignature|InvalidClientTokenId|MissingAuthenticationToken|IncompleteSignature|ExpiredToken|SignatureDoesNotMatch)/
const THROTTLED = /^(?:TooManyRequests|Throttling|RequestLimitExceeded|SlowDown|InternalServer|ServiceUnavailable)/
/** AWS sends no more rows at a time. */
const PAGE = 1000

/** What AWS said about a request. */
export function readAthenaError(status: number, answer: string): DbError {
  let found: Record<string, unknown> = {}
  try { found = JSON.parse(answer) as Record<string, unknown> } catch { /* Not from Athena. */ }
  const type = String(found['__type'] ?? '').replace(/^.*#/, '')
  const said = String(found['message'] ?? found['Message'] ?? '').trim()
  if (!type) return new DbError(`This is not Amazon Athena. The server answered ${status}.`, { code: 'NOT_ATHENA' })
  if (SIGN_IN.test(type)) return new DbError(type.startsWith('Expired') ? 'The AWS sign-in has ended. Sign in again, and connect again.' : `AWS did not accept this access key. ${said}`.trim(), { code: 'AUTHENTICATION_FAILED' })
  if (/^AccessDenied/.test(type)) return new DbError(`AWS does not allow this. ${said}`.trim(), { code: 'ACCESS_DENIED' })
  if (/output location|outputlocation/i.test(said)) return new DbError('Athena has no place for the results. Enter one in the connection, such as s3://my-bucket/results/, or set one for the workgroup.', { code: 'NO_OUTPUT', detail: said })
  return new DbError(said || type, { code: type })
}

/** Why a query failed, such as SYNTAX_ERROR: line 1:8: Column 'x' cannot be resolved. `sql` is what was asked, to find the place. */
function whyFailed(reason: string, sql: string): DbError {
  const [, name, rest] = /^([A-Z][A-Z\d_]+): (.*)$/s.exec(reason) ?? [null, 'FAILED', reason]
  const at = /^line (\d+):(\d+): /.exec(rest!)
  return readTrinoError({ errorName: name!, message: rest!.replace(/\s*You may need to manually clean the data at location[\s\S]*$/, ''), ...(at ? { errorLocation: { lineNumber: Number(at[1]), columnNumber: Number(at[2]) } } : {}) }, sql)
}

/** Bytes are written as 01 ff. */
const cell = (value: string | undefined, type: string): string | null => (value === undefined ? null : type === 'varbinary' ? `0x${value.replace(/\s/g, '')}` : value)
const amount = (bytes: number): string => { const units = ['bytes', 'KB', 'MB', 'GB', 'TB']; const i = Math.min(units.length - 1, bytes > 0 ? Math.floor(Math.log10(bytes) / 3) : 0); return `${(bytes / 1000 ** i).toLocaleString('en', { maximumFractionDigits: 1 })} ${units[i]}` }

interface Running { stop: AbortController; id: string; cancelled: boolean }
interface Page { columns: ResultColumn[]; rows: Row[]; updated: number | null; last: boolean; scanned: number; statement: string }

/** Amazon Athena. Each statement is a query of its own that puts its result into S3, from where AWS gives it in pages. */
export class AthenaSession implements DbSession {
  private closed = false
  private running: Running | null = null
  private keys: Promise<AwsKeys> | null = null
  private catalog = ''
  private schema = ''
  private databases: string[] = []
  private schemas: string[] = []
  readonly inTransaction = false
  readonly transactionFailed = false
  readonly atomic = false
  /** A query can have 262,144 characters. */
  readonly longest = 120_000

  private constructor(private readonly options: OpenOptions, private readonly settings: AthenaOptions, private readonly door: Door, private readonly encrypted: boolean) {}

  static async open(options: OpenOptions): Promise<AthenaSession> {
    const settings = athenaOf(options.profile)!
    try { checkAthena(settings) } catch (error) { throw new DbError((error as Error).message) }
    const { door, encrypted } = await openDoor(options, 'Athena always has them, at port 443.')
    const session = new AthenaSession(options, settings, door, encrypted)
    try {
      await session.start(options.database)
      return session
    } catch (error) {
      await session.close()
      throw error
    }
  }

  get alive(): boolean { return !this.closed }

  /** Everything here is asked without a query, so it costs nothing. */
  private async start(wanted: string): Promise<void> {
    this.databases = (await this.all('ListDataCatalogs', {}, (a) => a.DataCatalogsSummary).catch((error: unknown) => {
      // Some may use only what they were given, and may not list the rest.
      if (error instanceof DbError && error.info.code === 'ACCESS_DENIED') return [{ CatalogName: wanted || 'AwsDataCatalog' }]
      throw error
    })).map((c) => c.CatalogName ?? '').filter(Boolean)
    const usual = this.databases.find((d) => d.toLowerCase() === 'awsdatacatalog') ?? this.databases[0]
    const catalog = wanted ? this.databases.find((d) => d.toLowerCase() === wanted.toLowerCase()) : usual
    if (!catalog) throw new DbError(wanted ? `There is no catalog ${wanted}, or this user may not see it.` : 'This user may not see any catalog.', { code: 'NO_DATABASE' })
    await this.useDatabase(catalog, true)
  }
  async useDatabase(name: string, anew = false): Promise<void> {
    if (name === this.catalog && !anew) return
    const wanted = this.settings.schema?.toLowerCase()
    const rank = (s: string): number => (s === wanted ? 0 : s === 'default' ? 1 : 2)
    this.schemas = (await this.all('ListDatabases', { CatalogName: name }, (a) => a.DatabaseList)).map((d) => d.Name).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    this.catalog = name
    this.schema = this.schemas[0] ?? ''
  }

  private signIn(): Promise<AwsKeys> {
    const { profile: { user }, secrets: { password } } = this.options
    if (user) return Promise.resolve({ id: user, secret: password ?? '' })
    this.keys ??= awsProfileKeys(this.settings.profile || 'default')
    this.keys.catch(() => { this.keys = null })
    return this.keys
  }

  /** Sends one operation. Waits and tries again when there were too many. */
  private async ask(operation: string, body: object, signal: AbortSignal = AbortSignal.timeout(60_000)): Promise<Answer> {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    const { host, port, user } = this.options.profile
    const text = JSON.stringify(body)
    const name = host.includes(':') ? `[${host}]` : host
    for (let attempt = 0; ; attempt++) {
      let keys = await this.signIn()
      if (keys.until && keys.until < Date.now() + 60_000) { this.keys = null; keys = await this.signIn() }
      const headers = signAws(keys, { region: this.settings.region, service: 'athena', body: text, headers: { host: port === 443 ? name : `${name}:${port}`, 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': `AmazonAthena.${operation}` } })
      const { status, answer } = await send(this.door, { method: 'POST', host, port, path: '/', headers, body: text }, signal)
      if (status === 200) { try { return JSON.parse(answer) as Answer } catch { throw readAthenaError(status, answer) } }
      const error = readAthenaError(status, answer)
      let type = ''
      try { type = String((JSON.parse(answer) as { __type?: string }).__type ?? '').replace(/^.*#/, '') } catch { /* Said already. */ }
      if (type.startsWith('ExpiredToken') && !user && attempt === 0) { this.keys = null; continue }
      if (!THROTTLED.test(type) || attempt >= 6) throw error
      await wait(Math.min(5000, 200 * 2 ** attempt) * (0.5 + Math.random() / 2), signal)
    }
  }
  private async all<T>(operation: string, body: object, pick: (answer: Answer) => T[] | undefined): Promise<T[]> {
    const out: T[] = []
    let next: string | undefined
    do {
      const answer = await this.ask(operation, { ...body, MaxResults: 50, ...(next ? { NextToken: next } : {}) })
      out.push(...(pick(answer) ?? []))
      next = answer.NextToken
    } while (next)
    return out
  }

  private begin(): Running {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    if (this.running) throw new DbError('This tab is already running a statement.', { code: 'BUSY' })
    return (this.running = { stop: new AbortController(), id: '', cancelled: false })
  }
  /** Runs one statement and gives its result page by page. */
  private async *pages(given: string, now: Running): AsyncGenerator<Page> {
    const { workgroup, output } = this.settings
    const { signal } = now.stop
    const sql = athenaSql(given)
    // With the same token, AWS starts a request that is sent again only once.
    const { QueryExecutionId: id = '' } = await this.ask('StartQueryExecution', {
      QueryString: sql, ClientRequestToken: randomUUID(), QueryExecutionContext: { Catalog: this.catalog, ...(this.schema ? { Database: this.schema } : {}) },
      ...(workgroup ? { WorkGroup: workgroup } : {}), ...(output ? { ResultConfiguration: { OutputLocation: output } } : {}),
    }, signal)
    now.id = id
    let done: Execution = {}
    for (let ms = 100; ; ms = Math.min(2000, ms * 1.5)) {
      done = (await this.ask('GetQueryExecution', { QueryExecutionId: id }, signal)).QueryExecution ?? {}
      const state = done.Status?.State
      if (state === 'SUCCEEDED') break
      if (state === 'FAILED') { now.id = ''; throw whyFailed(done.Status?.StateChangeReason ?? 'Athena gave no reason.', sql) }
      if (state === 'CANCELLED') { now.id = ''; throw new DbError('The query was stopped.', { code: 'CANCELLED' }) }
      await wait(ms, signal)
    }
    now.id = ''
    const [scanned, statement] = [done.Statistics?.DataScannedInBytes ?? 0, done.StatementType ?? '']
    let next: string | undefined
    let first = true
    do {
      const answer = await this.ask('GetQueryResults', { QueryExecutionId: id, MaxResults: PAGE, ...(next ? { NextToken: next } : {}) }, signal)
      const info = answer.ResultSet?.ResultSetMetadata?.ColumnInfo ?? []
      const columns = info.map((c): ResultColumn => ({ name: c.Label || c.Name || '', type: c.Type ?? '', kind: trinoKind(c.Type ?? '') }))
      let raw = answer.ResultSet?.Rows ?? []
      // A query puts the names of its columns into the first row.
      if (first && statement === 'DML' && raw[0]?.Data?.every((d, i) => d.VarCharValue === (info[i]?.Name ?? ''))) raw = raw.slice(1)
      first = false
      next = answer.NextToken
      yield { columns, rows: raw.map((r) => columns.map((c, i) => cell(r.Data?.[i]?.VarCharValue, c.type))), updated: answer.UpdateCount ?? null, last: !next, scanned, statement }
    } while (next)
  }

  private limit(now: Running): NodeJS.Timeout | undefined {
    const { statementTimeoutMs: ms } = this.options.profile
    return ms > 0 ? setTimeout(() => void this.leave(now, new DbError(`Stopped after ${ms / 1000} seconds, the limit set for this connection.`, { code: 'TIMEOUT' })), ms) : undefined
  }
  /** Stops the query in AWS too, which would go on and cost something. */
  private async leave(now: Running, reason: Error): Promise<void> {
    // The name of a query that was only just sent may still be on its way.
    for (let i = 0; !now.id && this.running === now && i < 40; i++) await wait(50)
    const { id } = now
    now.id = ''
    if (id) await this.ask('StopQueryExecution', { QueryExecutionId: id }, AbortSignal.timeout(10_000)).catch(() => {})
    now.stop.abort(reason)
  }
  async cancel(): Promise<void> {
    const now = this.running
    if (!now || now.cancelled) return
    now.cancelled = true
    await this.leave(now, new DbError('Cancelled.', { code: 'CANCELLED' }))
  }

  /** Nothing is kept between two statements, so what USE chooses is kept here. */
  private use(sql: string): string | null {
    const found = /^\s*use\s+(?:("(?:[^"]|"")+"|\w+)\s*\.\s*)?("(?:[^"]|"")+"|\w+)\s*;?\s*$/i.exec(sql)
    if (!found) return null
    const plain = (text: string): string => (text.startsWith('"') ? text.slice(1, -1).replaceAll('""', '"') : text)
    if (found[1] && plain(found[1]).toLowerCase() !== this.catalog.toLowerCase()) throw new DbError('Choose another catalog above the query.')
    const schema = this.schemas.find((s) => s.toLowerCase() === plain(found[2]!).toLowerCase())
    if (!schema) throw new DbError(`There is no database ${plain(found[2]!)} in ${this.catalog}.`)
    this.schema = schema
    return schema
  }

  async execute(sql: string, { maxRows, readOnly = false }: ExecuteOptions): Promise<ResultSet[]> {
    const started = performance.now()
    if (readOnly || this.options.profile.readOnly) {
      const objection = readOnlyObjection(sql, 'trino') ?? (/^(?:read|session)$/.test(judge(sql, 'trino').effect) ? null : 'This may only read, so it was not run.')
      if (objection) throw new DbError(objection, { code: 'READ_ONLY' })
    }
    const set = emptyResult(sql)
    const chosen = this.use(sql)
    if (chosen) return [{ ...set, notices: [`The next statements of this tab use ${chosen}.`] }]
    const now = this.begin()
    const late = this.limit(now)
    try {
      let size = 0
      read: for await (const page of this.pages(sql, now)) {
        const writes = /^(?:write|schema)$/.test(judge(sql, 'trino').effect)
        if (page.last && page.scanned) set.notices = [`Athena read ${amount(page.scanned)}.`]
        if (writes) { set.affected = page.updated ?? set.affected; continue }
        set.columns = page.columns
        for (const row of page.rows) {
          if (set.rows.length >= maxRows || size > MAX_RESULT_CHARS) { set.truncated = true; if (page.scanned) set.notices = [`Athena read ${amount(page.scanned)}.`]; break read }
          const cells = row.map(clip)
          for (const c of cells) size += cellSize(c)
          set.rows.push(cells)
        }
      }
    } catch (error) {
      if (!now.cancelled) throw error
      if (!set.rows.length) throw new DbError('Cancelled.', { code: 'CANCELLED' })
      set.cancelled = true
    } finally {
      clearTimeout(late)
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
      let told = false
      for await (const page of this.pages(sql, now)) {
        if (!page.columns.length) throw new DbError('Only statements that return rows can be exported.')
        if (!told) { told = true; await sink.columns(page.columns) }
        if (page.rows.length) await sink.rows(page.rows)
        signal.throwIfAborted()
      }
    } catch (error) {
      if (now.id) await this.leave(now, error as Error)
      signal.throwIfAborted()
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
      this.running = null
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    if (this.running?.id) await this.leave(this.running, new DbError('This connection is closed.', { code: 'CLOSED' }))
    this.closed = true
    this.door.destroy()
  }

  async serverInfo(): Promise<ServerInfo> {
    const group = await this.ask('GetWorkGroup', { WorkGroup: this.settings.workgroup || 'primary' }).catch(() => null)
    const version = /\d+/.exec(group?.WorkGroup?.Configuration?.EngineVersion?.EffectiveEngineVersion ?? '')?.[0] ?? ''
    return { version, flavor: 'Trino', service: 'Amazon Athena', encrypted: this.encrypted, database: this.catalog, databases: this.databases, schemas: this.schemas, atomic: false }
  }

  private tables(schema: string): Promise<Table[]> { return this.all('ListTableMetadata', { CatalogName: this.catalog, DatabaseName: schema }, (a) => a.TableMetadataList) }
  async listObjects(schema: string): Promise<DbObject[]> {
    return (await this.tables(schema)).map((t): DbObject => ({ name: t.Name, kind: t.TableType === 'VIRTUAL_VIEW' ? 'view' : 'table', rowEstimate: null, sizeBytes: null })).sort((a, b) => a.name.localeCompare(b.name))
  }
  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const found = (await this.ask('GetTableMetadata', { CatalogName: this.catalog, DatabaseName: schema, TableName: table }).catch((error: unknown) => {
      if (error instanceof DbError && /^MetadataException$/.test(error.info.code ?? '')) throw new DbError(`${schema}.${table} no longer exists.`, { code: 'NOT_FOUND', detail: error.message })
      throw error
    })).TableMetadata!
    const divided = (found.PartitionKeys ?? []).map((c) => c.Name!)
    return {
      schema, name: table, kind: found.TableType === 'VIRTUAL_VIEW' ? 'view' : 'table',
      columns: [...(found.Columns ?? []), ...(found.PartitionKeys ?? [])].map((c) => {
        const type = athenaType(c.Type ?? '')
        return { name: c.Name!, type, kind: trinoKind(type), nullable: true, default: null, primaryKey: false, generated: false, autoIncrement: false, comment: c.Comment ?? '' }
      }),
      // Not an index, but it says which filters make a query read less, which is what AWS charges for.
      indexes: divided.length ? [{ name: 'partitions', columns: divided, method: 'divided by', unique: false, primary: false }] : [],
      foreignKeys: [], referencedBy: [], rowKey: [],
    }
  }
  async columnNames(schema: string): Promise<Record<string, string[]>> {
    return Object.fromEntries((await this.tables(schema)).map((t) => [t.Name, [...(t.Columns ?? []), ...(t.PartitionKeys ?? [])].map((c) => c.Name!)]))
  }
  async diagram(schema: string): Promise<Diagram> {
    return diagramOf((await this.tables(schema)).flatMap((t) => [...(t.Columns ?? []), ...(t.PartitionKeys ?? [])].map((c) => [t.Name, c.Name!, athenaType(c.Type ?? ''), 'false'])), [])
  }
  async definition(schema: string, object: Pick<DbObject, 'name' | 'kind'>): Promise<string> {
    const [set] = await this.execute(`SHOW CREATE ${object.kind === 'view' ? 'VIEW' : 'TABLE'} ${quoteIdent(schema, 'trino')}.${quoteIdent(object.name, 'trino')}`, { maxRows: 100_000 })
    return `${set!.rows.map(([line]) => line ?? '').join('\n')};`
  }

  /** The queries that run now, of everyone in the same workgroup. */
  async processes(): Promise<ServerProcess[]> {
    const { workgroup } = this.settings
    const { QueryExecutionIds: ids = [] } = await this.ask('ListQueryExecutions', { MaxResults: 50, ...(workgroup ? { WorkGroup: workgroup } : {}) })
    if (!ids.length) return []
    const { QueryExecutions: found = [] } = await this.ask('BatchGetQueryExecution', { QueryExecutionIds: ids })
    return found.filter((e) => /^(?:QUEUED|RUNNING)$/.test(e.Status?.State ?? '')).map((e) => ({
      id: e.QueryExecutionId!, user: '', from: '', database: e.QueryExecutionContext?.Database ?? '', app: e.WorkGroup ?? '', state: 'running' as const, detail: e.Status?.State === 'QUEUED' ? 'waiting' : '',
      seconds: Math.max(0, Math.round(Date.now() / 1000 - (e.Status?.SubmissionDateTime ?? Date.now() / 1000))), sql: e.Query ?? '', blockedBy: [],
    }))
  }
  async stopProcess({ id }: ServerProcess): Promise<void> { await this.ask('StopQueryExecution', { QueryExecutionId: id }) }
}
