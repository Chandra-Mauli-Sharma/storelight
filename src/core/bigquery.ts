import { createSign } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import { bigqueryKind, bigqueryOptions, bigqueryText, bigqueryType, datasetParts, isGoogle, readCell, readSize, USUAL_LIMIT_GB, type BigqueryField, type BigqueryOptions } from '../shared/bigquery'
import type { Diagram } from '../shared/diagram'
import { qualified, quoteIdent, tokenize } from '../shared/sql'
import type { Cell, DbObject, ObjectKind, ResultColumn, ResultSet, ServerInfo, ServerProcess, TableDetail } from '../shared/types'
import { cellSize, clip, diagramOf, emptyResult, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { DbError } from './errors'
import { openDoor, send, type Door } from './http'

const run = promisify(execFile)
const GB = 1024 ** 3
const SCOPE = 'https://www.googleapis.com/auth/bigquery'
/** How many rows are asked for at a time. The server sends fewer when they are long. */
const PAGE = 10_000

/** What stands in the key file of a service account, and in what the gcloud tool keeps of a sign-in. */
interface KeyFile {
  type?: string; project_id?: string; quota_project_id?: string; private_key_id?: string; private_key?: string; client_email?: string; token_uri?: string
  client_id?: string; client_secret?: string; refresh_token?: string
}
interface Token { value: string; until: number }
interface JobReference { projectId: string; jobId: string; location?: string }
interface Row { f: { v: unknown }[] }
interface Answer {
  jobReference?: JobReference; jobComplete?: boolean; schema?: { fields?: BigqueryField[] }; rows?: Row[]; pageToken?: string; totalRows?: string
  numDmlAffectedRows?: string; totalBytesProcessed?: string; totalBytesBilled?: string; cacheHit?: boolean
}
interface Stage { name: string; id?: string; startMs?: string; endMs?: string; recordsRead?: string; recordsWritten?: string; steps?: { kind: string; substeps?: string[] }[] }
interface TableName { projectId: string; datasetId: string; tableId: string }
interface Job {
  jobReference: JobReference; user_email?: string; state?: string
  configuration?: { query?: { query?: string; defaultDataset?: { datasetId?: string } }; jobType?: string }
  statistics?: { startTime?: string; creationTime?: string; totalBytesProcessed?: string; query?: { statementType?: string; totalBytesProcessed?: string; totalBytesProcessedAccuracy?: string; referencedTables?: TableName[]; queryPlan?: Stage[] } }
}
interface Table {
  type?: string; description?: string; schema?: { fields?: BigqueryField[] }; numRows?: string; numBytes?: string; requirePartitionFilter?: boolean
  view?: { query?: string }; materializedView?: { query?: string }
  timePartitioning?: { type?: string; field?: string; expirationMs?: string }; rangePartitioning?: { field?: string; range?: { start?: string; end?: string; interval?: string } }; clustering?: { fields?: string[] }
  tableConstraints?: { primaryKey?: { columns?: string[] }; foreignKeys?: { name?: string; referencedTable: TableName; columnReferences: { referencingColumn: string; referencedColumn: string }[] }[] }
}

const parse = <T>(text: string): T | null => { try { return JSON.parse(text) as T } catch { return null } }

/** What the server said, in words that help. `sql` is what was asked, to find the place of a mistake in it. */
export function readBigqueryError(status: number, answer: string, sql = ''): DbError {
  const error = parse<{ error?: { message?: string; status?: string; errors?: { reason?: string; message?: string }[] } | string }>(answer)?.error
  if (!error || typeof error === 'string') return new DbError(status === 200 ? 'This is not BigQuery.' : `This is not BigQuery, or something in front of it answered ${status}.`, { code: 'NOT_BIGQUERY' })
  const reason = error.errors?.[0]?.reason ?? error.status ?? String(status)
  let message = error.message ?? reason
  if (status === 401) return new DbError('Google did not accept this sign-in.', { code: 'AUTHENTICATION_FAILED', detail: message })
  if (reason === 'bytesBilledLimitExceeded') {
    const needed = /(\d+) or higher required/.exec(message)
    return new DbError(`This query was not run, because it would read ${needed ? readSize(Number(needed[1])) : 'more'}, which is over the limit of this connection. Ask for fewer columns, filter by the column that the table is partitioned by, or raise the limit in the settings of the connection.`, { code: reason, detail: message })
  }
  if (reason === 'accessNotConfigured') return new DbError('The BigQuery API is not turned on in this project. Turn it on in the Google Cloud console.', { code: reason, detail: message })
  const at = /\s+at \[(\d+):(\d+)\]/.exec(message)
  if (!at) return new DbError(message, { code: reason })
  message = message.replace(at[0], '')
  const lines = sql.split('\n')
  const position = lines.slice(0, Number(at[1]) - 1).reduce((n, l) => n + l.length + 1, 0) + Number(at[2]) - 1
  return new DbError(message, { code: reason, ...(position <= sql.length ? { position } : {}) })
}

const cloudFolder = (): string => process.env['CLOUDSDK_CONFIG'] || (process.platform === 'win32' ? join(process.env['APPDATA'] ?? homedir(), 'gcloud') : join(homedir(), '.config', 'gcloud'))
const NO_SIGN_IN = 'Choose the key file of a service account, or sign in on this computer with: gcloud auth application-default login'

async function readKey(path: string | undefined): Promise<KeyFile> {
  const at = path ? path.replace(/^~(?=[\\/])/, homedir()) : process.env['GOOGLE_APPLICATION_CREDENTIALS'] || join(cloudFolder(), 'application_default_credentials.json')
  const text = await readFile(at, 'utf8').catch(() => null)
  if (text === null) throw new DbError(path ? `The key file could not be read: ${path}` : `There is no Google sign-in on this computer. ${NO_SIGN_IN}`, { code: 'NO_SIGN_IN' })
  const key = parse<KeyFile>(text)
  if (!key || typeof key !== 'object' || !key.type) throw new DbError(`This is not a key file of Google Cloud: ${at}`, { code: 'NO_SIGN_IN' })
  if (path && key.type !== 'service_account' && key.type !== 'authorized_user') throw new DbError(`A key file of the kind ${key.type} cannot be used here. ${NO_SIGN_IN}`, { code: 'NO_SIGN_IN' })
  return key
}

const base64 = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url')
/** What a service account shows in place of a password: who it is, signed with its key, good for an hour. */
export function signedClaim(key: KeyFile, audience: string, now = Math.floor(Date.now() / 1000)): string {
  const head = `${base64({ alg: 'RS256', typ: 'JWT', ...(key.private_key_id ? { kid: key.private_key_id } : {}) })}.${base64({ iss: key.client_email, scope: SCOPE, aud: audience, iat: now, exp: now + 3600 })}`
  try {
    return `${head}.${createSign('RSA-SHA256').update(head).sign(key.private_key!, 'base64url')}`
  } catch { throw new DbError('The private key in this key file cannot be read. Download the file again.', { code: 'NO_SIGN_IN' }) }
}

/** A sign-in that only the gcloud tool knows how to use, such as one through a company. */
async function toolToken(): Promise<Token> {
  // An app opened from the Finder does not get the PATH of the terminal.
  const path = [process.env['PATH'] ?? '', ...(process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), 'google-cloud-sdk', 'bin')])].join(delimiter)
  try {
    const { stdout } = await run('gcloud', ['auth', 'application-default', 'print-access-token'], { env: { ...process.env, PATH: path }, timeout: 30_000, windowsHide: true, shell: process.platform === 'win32' })
    return { value: stdout.trim(), until: Date.now() + 300_000 }
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') throw new DbError('This sign-in needs the gcloud command line tool, which was not found on this computer.', { code: 'NO_SIGN_IN' })
    throw new DbError('The gcloud tool gave no access. Run this in a terminal, and connect again: gcloud auth application-default login', { code: 'EXPIRED' })
  }
}

interface Running { job: JobReference | null; stop: AbortController; cancelled: boolean }

/** A connection to the datasets of a project. The server keeps nothing between two requests. */
export class BigquerySession implements DbSession {
  private closed = false
  private database: string
  private token: Promise<Token> | null = null
  private signDoor: Door | null = null
  private running: Running | null = null
  private project = ''

  private constructor(private readonly options: OpenOptions, private readonly settings: BigqueryOptions, private readonly door: Door, private readonly encrypted: boolean, private readonly key: KeyFile | null) {
    this.database = options.database
  }

  static async open(options: OpenOptions): Promise<BigquerySession> {
    const google = isGoogle(options.profile.host)
    const settings = bigqueryOptions(options.profile.options ?? '')
    const key = google || settings.key ? await readKey(settings.key) : null
    const there: OpenOptions = google ? { ...options, profile: { ...options.profile, tls: { ...options.profile.tls, mode: 'verify' } } } : options
    const { door, encrypted } = await openDoor(there, 'A server for testing usually has none, so choose no encryption for it.')
    const session = new BigquerySession(there, settings, door, encrypted, key)
    try {
      session.project = settings.project ?? key?.project_id ?? key?.quota_project_id ?? ''
      if (!session.project) throw new DbError('Enter the ID of the Google Cloud project, because the sign-in does not name one.', { code: 'NO_PROJECT' })
      await session.ask('GET', `${session.home}/datasets`, { maxResults: '1' })
      return session
    } catch (error) {
      await session.close()
      throw error
    }
  }

  readonly transactionFailed = false
  readonly inTransaction = false
  /** What was written stays, also when something after it fails. */
  readonly atomic = false
  get alive(): boolean { return !this.closed }

  private get home(): string { return `/bigquery/v2/projects/${encodeURIComponent(this.project)}` }

  /** The address of a dataset, which can be in another project. */
  private place(schema: string): { projectId: string; datasetId: string } {
    const { project, dataset } = datasetParts(schema)
    return { projectId: project ?? this.project, datasetId: dataset }
  }
  private path(schema: string): string {
    const { projectId, datasetId } = this.place(schema)
    return `/bigquery/v2/projects/${encodeURIComponent(projectId)}/datasets/${encodeURIComponent(datasetId)}`
  }

  private async fetchToken(key: KeyFile): Promise<Token> {
    const service = key.type === 'service_account'
    if (!service && key.type !== 'authorized_user') return toolToken()
    const url = new URL((service && key.token_uri) || 'https://oauth2.googleapis.com/token')
    const plain = url.protocol === 'http:'
    if (plain && !/^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname)) throw new DbError('This key file asks to sign in without encryption, which is not safe.', { code: 'NO_SIGN_IN' })
    const { profile } = this.options
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const port = Number(url.port || (plain ? 80 : 443))
    // A certificate that was given for the database is of no use here.
    this.signDoor ??= (await openDoor({ ...this.options, profile: { ...profile, host, port, tls: { mode: plain ? 'disable' : 'verify', caPath: profile.tls.caPath, certPath: '', keyPath: '' } } }, '')).door
    const form: Record<string, string> = service
      ? { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: signedClaim(key, url.href) }
      : { grant_type: 'refresh_token', client_id: key.client_id ?? '', client_secret: key.client_secret ?? '', refresh_token: key.refresh_token ?? '' }
    const { status, answer } = await send(this.signDoor, { method: 'POST', host, port, path: url.pathname + url.search, headers: { host: url.host, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() }, AbortSignal.timeout(30_000))
    const got = parse<{ access_token?: string; expires_in?: number; error?: string; error_description?: string }>(answer)
    if (status === 200 && got?.access_token) return { value: got.access_token, until: Date.now() + (got.expires_in ?? 3600) * 1000 }
    const said = got?.error_description ?? got?.error ?? `The answer was ${status}.`
    if (got?.error === 'invalid_grant' && !service) throw new DbError('The Google sign-in on this computer has ended. Run this in a terminal, and connect again: gcloud auth application-default login', { code: 'EXPIRED', detail: said })
    if (/iat|exp|time ?frame/i.test(said)) throw new DbError('The clock of this computer is wrong, so Google refused the sign-in.', { code: 'CLOCK', detail: said })
    throw new DbError('Google did not accept this key file. The key may have been deleted.', { code: 'AUTHENTICATION_FAILED', detail: said })
  }

  private async signIn(): Promise<string | null> {
    if (!this.key) return null
    const now = await (this.token ??= this.renew())
    if (now.until > Date.now() + 60_000) return now.value
    return (await (this.token = this.renew())).value
  }
  private renew(): Promise<Token> {
    const token = this.fetchToken(this.key!)
    token.catch(() => { this.token = null })
    return token
  }

  /** Sends one request. Tries again when the server is busy, which it says before it has done anything. */
  private async ask<T>(method: string, path: string, query: Record<string, string> = {}, body?: object, sql = '', signal: AbortSignal = AbortSignal.timeout(120_000)): Promise<T> {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    const { host, port } = this.options.profile
    const name = host.includes(':') ? `[${host}]` : host
    const search = new URLSearchParams(query).toString()
    let renewed = false
    for (let attempt = 0; ; attempt++) {
      const token = await this.signIn()
      const { status, answer } = await send(this.door, {
        method, host, port, path: search ? `${path}?${search}` : path,
        headers: { host: port === 443 ? name : `${name}:${port}`, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
      }, signal)
      if (status >= 200 && status < 300) {
        const got = answer ? parse<T>(answer) : ({} as T)
        if (!got) throw readBigqueryError(status, answer)
        return got
      }
      const error = readBigqueryError(status, answer, sql)
      if (status === 401 && token && !renewed) { renewed = true; this.token = null; continue }
      const busy = status === 503 || error.info.code === 'rateLimitExceeded' || error.info.code === 'jobRateLimitExceeded'
      if (!busy || attempt >= 4) throw error
      await wait(300 * 2 ** attempt, undefined, { signal })
    }
  }

  /** Reads a list of the server page by page. */
  private async all<T>(path: string, name: string, query: Record<string, string> = {}): Promise<T[]> {
    const out: T[] = []
    let pageToken = ''
    do {
      const page = await this.ask<Record<string, unknown>>('GET', path, { maxResults: '1000', ...query, ...(pageToken ? { pageToken } : {}) })
      out.push(...((page[name] as T[] | undefined) ?? []))
      pageToken = (page['nextPageToken'] as string | undefined) ?? ''
    } while (pageToken)
    return out
  }

  private query(sql: string): Record<string, unknown> {
    return { query: sql, useLegacySql: false, ...(this.database ? { defaultDataset: this.place(this.database) } : {}) }
  }

  /** What a query would do and read, which the server tells without running it and free of charge. */
  private async dry(sql: string): Promise<NonNullable<NonNullable<Job['statistics']>['query']>> {
    const { location } = this.settings
    const job = await this.ask<Job>('POST', `${this.home}/jobs`, {}, { configuration: { dryRun: true, query: this.query(sql) }, ...(location ? { jobReference: { projectId: this.project, location } } : {}) }, sql)
    return job.statistics?.query ?? {}
  }

  /** The most that a query may read, or null for no limit. */
  private get limit(): string | null {
    const gb = Number(this.settings.limit ?? USUAL_LIMIT_GB)
    return gb > 0 ? String(Math.round(gb * GB)) : null
  }

  /** Runs a query and hands over its rows page by page, until `onRows` says that it has enough. */
  private async pages(sql: string, first: number, now: Running, onStart: (columns: ResultColumn[]) => Promise<void> | void, onRows: (rows: (string | null)[][], more: boolean) => Promise<boolean | void> | boolean | void): Promise<Answer> {
    const { statementTimeoutMs } = this.options.profile
    const { location } = this.settings
    let answer = await this.ask<Answer>('POST', `${this.home}/queries`, {}, {
      ...this.query(sql), maxResults: Math.min(first, PAGE), timeoutMs: 1000, formatOptions: { useInt64Timestamp: true },
      ...(this.limit ? { maximumBytesBilled: this.limit } : {}), ...(statementTimeoutMs > 0 ? { jobTimeoutMs: String(statementTimeoutMs) } : {}), ...(location ? { location } : {}),
    }, sql)
    now.job = answer.jobReference ?? null
    const { jobReference: job } = answer
    const more = (query: Record<string, string>): Promise<Answer> => {
      if (!job) throw new DbError('The server did not say which query this is.')
      return this.ask<Answer>('GET', `/bigquery/v2/projects/${encodeURIComponent(job.projectId)}/queries/${encodeURIComponent(job.jobId)}`, { 'formatOptions.useInt64Timestamp': 'true', ...(job.location ? { location: job.location } : {}), ...query }, undefined, sql, now.stop.signal)
    }
    if (now.cancelled) await this.stopJob(now)
    while (!answer.jobComplete) answer = { ...answer, ...(await more({ maxResults: String(Math.min(first, PAGE)), timeoutMs: '10000' })) }
    const fields = answer.schema?.fields ?? []
    await onStart(fields.map((f): ResultColumn => { const type = bigqueryType(f); return { name: f.name, type, kind: bigqueryKind(type) } }))
    let page: Answer = answer
    for (;;) {
      const rows = (page.rows ?? []).map((r) => fields.map((f, i) => readCell(f, r.f[i]?.v)))
      const enough = await onRows(rows, Boolean(page.pageToken))
      if (enough || !page.pageToken) return answer
      now.stop.signal.throwIfAborted()
      page = await more({ pageToken: page.pageToken, maxResults: String(PAGE) })
    }
  }

  private begin(): Running {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    if (this.running) throw new DbError('This tab is already running a statement.', { code: 'BUSY' })
    return (this.running = { job: null, stop: new AbortController(), cancelled: false })
  }

  /** The server itself says whether a statement only reads, so nothing depends on how it is written. */
  private async onlyReads(sql: string): Promise<void> {
    const { statementType } = await this.dry(sql)
    if (statementType === 'SELECT') return
    throw new DbError(statementType === 'SCRIPT' ? 'This may only read, so send one SELECT and not a script.' : `This may only read, so ${statementType ?? 'this statement'} was not run.`, { code: 'READ_ONLY' })
  }

  async execute(sql: string, { maxRows, readOnly = false }: ExecuteOptions): Promise<ResultSet[]> {
    const started = performance.now()
    const set = emptyResult(sql)
    const explained = /^explain$/i.test(tokenize(sql, 'bigquery').find((t) => t.kind !== 'comment')?.text ?? '')
    const now = this.begin()
    let size = 0
    try {
      if (explained) return [{ ...(await this.explain(sql, now)), durationMs: performance.now() - started }]
      if (readOnly || this.options.profile.readOnly) await this.onlyReads(sql)
      const answer = await this.pages(sql, Math.max(1, maxRows), now, (columns) => { set.columns = columns }, (rows, more) => {
        for (const [i, row] of rows.entries()) {
          const cells = row.map(clip)
          for (const cell of cells) size += cellSize(cell)
          set.rows.push(cells)
          if ((set.rows.length < maxRows && size <= MAX_RESULT_CHARS) || (i === rows.length - 1 && !more)) continue
          set.truncated = true
          return true
        }
        return false
      })
      set.rows.length = Math.min(set.rows.length, maxRows)
      if (answer.totalRows !== undefined && set.columns.length) set.truncated = Number(answer.totalRows) > set.rows.length
      if (answer.numDmlAffectedRows !== undefined) set.affected = Number(answer.numDmlAffectedRows)
      if (answer.cacheHit) set.notices.push('The server still had this answer, so it cost nothing.')
      else if (Number(answer.totalBytesProcessed ?? 0) > 0) set.notices.push(`This read ${readSize(Number(answer.totalBytesProcessed))}.`)
    } catch (error) {
      if (!now.cancelled) throw error
      if (!set.columns.length) throw new DbError('Cancelled.', { code: 'CANCELLED' })
    } finally {
      this.running = null
    }
    set.cancelled = now.cancelled
    set.durationMs = performance.now() - started
    return [set]
  }

  /** BigQuery has no EXPLAIN. What it would read comes from a dry run, and what it did from the job itself. */
  private async explain(sql: string, now: Running): Promise<ResultSet> {
    const words = tokenize(sql, 'bigquery').filter((t) => t.kind !== 'comment')
    const measured = /^analyze$/i.test(words[1]?.text ?? '')
    const inner = words[measured ? 2 : 1]
    if (!inner) throw new DbError('Write a query after EXPLAIN.')
    const query = sql.slice(inner.start)
    const plan = await this.dry(query)
    if (measured && plan.statementType !== 'SELECT') throw new DbError('EXPLAIN ANALYZE runs the query, so it only takes a SELECT here.')
    const bytes = Number(plan.totalBytesProcessed ?? 0)
    const limit = this.limit
    const set = emptyResult(sql)
    set.columns = (['step', 'detail', 'rows_read', 'rows_written', 'ms'] as const).map((name, i) => ({ name, type: i < 2 ? 'STRING' : 'INT64', kind: i < 2 ? 'text' : 'number' }))
    const about = plan.totalBytesProcessedAccuracy === 'UPPER_BOUND' ? 'at most ' : plan.totalBytesProcessedAccuracy === 'LOWER_BOUND' ? 'at least ' : ''
    set.rows.push([`Reads ${about}${readSize(bytes)}`, limit && bytes > Number(limit) ? `More than the ${readSize(Number(limit))} that this connection allows, so it would not run` : (plan.statementType ?? ''), null, null, null])
    for (const t of plan.referencedTables ?? []) set.rows.push([`Table ${t.projectId === this.project ? '' : `${t.projectId}.`}${t.datasetId}.${t.tableId}`, '', null, null, null])
    if (!measured) return set
    await this.pages(query, 1, now, () => {}, () => true)
    if (!now.job) return set
    const { projectId, jobId, location } = now.job
    const job = await this.ask<Job>('GET', `/bigquery/v2/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}`, location ? { location } : {})
    for (const s of job.statistics?.query?.queryPlan ?? []) {
      const ms = s.startMs && s.endMs ? String(Number(s.endMs) - Number(s.startMs)) : null
      set.rows.push([s.name, (s.steps ?? []).map((p) => `${p.kind} ${(p.substeps ?? []).filter((x) => !/^\$\d+:/.test(x)).join(', ')}`.trim()).join('. ').slice(0, 2000), s.recordsRead ?? null, s.recordsWritten ?? null, ms])
    }
    return set
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const now = this.begin()
    const abort = (): void => void this.cancel()
    signal.addEventListener('abort', abort, { once: true })
    try {
      if (this.options.profile.readOnly) await this.onlyReads(sql)
      await this.pages(sql, PAGE, now, (columns) => {
        if (!columns.length) throw new DbError('Only statements that return rows can be exported.')
        return sink.columns(columns)
      }, async (rows) => {
        if (rows.length) await sink.rows(rows)
        return false
      })
      signal.throwIfAborted()
    } catch (error) {
      if (now.job && !now.cancelled) void this.stopJob(now)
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
    if (now.job) await this.stopJob(now)
  }

  /** Hanging up does not stop a query, and it would still be paid for, so the server is told. */
  private async stopJob(now: Running): Promise<void> {
    const { projectId, jobId, location } = now.job!
    await this.ask('POST', `/bigquery/v2/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}/cancel`, location ? { location } : {}).catch(() => {})
    now.stop.abort(new DbError('Cancelled.', { code: 'CANCELLED' }))
  }

  /**
   * Rows of a table as they are stored, which costs nothing. A SELECT is paid for by the columns it names,
   * and its LIMIT does not make it any cheaper.
   */
  async rowsOf(schema: string, table: string, offset: number, limit: number): Promise<ResultSet> {
    const now = this.begin()
    const started = performance.now()
    try {
      const path = `${this.path(schema)}/tables/${encodeURIComponent(table)}`
      const { schema: shape } = await this.table(schema, table)
      const fields = shape?.fields ?? []
      const set = emptyResult('')
      set.columns = fields.map((f) => { const type = bigqueryType(f); return { name: f.name, type, kind: bigqueryKind(type) } })
      let from: Record<string, string> = { startIndex: String(offset) }
      while (set.rows.length < limit) {
        const page = await this.ask<Answer>('GET', `${path}/data`, { ...from, maxResults: String(Math.min(limit - set.rows.length, PAGE)), 'formatOptions.useInt64Timestamp': 'true' }, undefined, '', now.stop.signal)
        for (const r of page.rows ?? []) set.rows.push(fields.map((f, i): Cell => clip(readCell(f, r.f[i]?.v))))
        if (!page.pageToken) break
        from = { pageToken: page.pageToken }
      }
      set.durationMs = performance.now() - started
      return set
    } finally {
      this.running = null
    }
  }

  async useDatabase(name: string): Promise<void> { this.database = name }

  async close(): Promise<void> {
    if (this.closed) return
    if (this.running?.job) await this.stopJob(this.running)
    this.closed = true
    this.door.destroy()
    this.signDoor?.destroy()
  }

  async serverInfo(): Promise<ServerInfo> {
    const others = [...new Set((this.settings.also ?? '').split(',').map((p) => p.trim()).filter((p) => p && p !== this.project))]
    const lists = await Promise.all([this.project, ...others].map(async (project, i) => {
      const found = await this.all<{ datasetReference: { datasetId: string } }>(`/bigquery/v2/projects/${encodeURIComponent(project)}/datasets`, 'datasets').catch((error: unknown) => {
        throw i ? new DbError(`The datasets of the project ${project} cannot be read. ${(error as Error).message}`, { code: 'NO_PROJECT' }) : error
      })
      return found.map((d) => (i ? `${project}.${d.datasetReference.datasetId}` : d.datasetReference.datasetId)).sort((a, b) => a.localeCompare(b))
    }))
    const databases = lists.flat()
    return { version: '', flavor: 'BigQuery', encrypted: this.encrypted, database: this.database, databases, schemas: databases, atomic: false }
  }

  async listObjects(schema: string): Promise<DbObject[]> {
    const path = this.path(schema)
    const [tables, routines] = await Promise.all([
      this.all<{ tableReference: TableName; type?: string }>(`${path}/tables`, 'tables'),
      // Not everyone who may see the tables may also see these.
      this.all<{ routineReference: { routineId: string }; routineType?: string }>(`${path}/routines`, 'routines').catch(() => []),
    ])
    const plain = { rowEstimate: null, sizeBytes: null }
    return [
      ...tables.map((t): DbObject => ({ name: t.tableReference.tableId, kind: kindOf(t.type), ...plain })),
      ...routines.map((r): DbObject => ({ name: r.routineReference.routineId, kind: r.routineType === 'PROCEDURE' ? 'procedure' : 'function', ...(r.routineType === 'TABLE_VALUED_FUNCTION' ? { rows: true as const } : {}), ...plain })),
    ].sort((a, b) => a.name.localeCompare(b.name))
  }

  private table(schema: string, table: string): Promise<Table> {
    return this.ask<Table>('GET', `${this.path(schema)}/tables/${encodeURIComponent(table)}`).catch((error: unknown) => {
      throw error instanceof DbError && error.info.code === 'notFound' ? new DbError(`${schema}.${table} no longer exists.`, { code: 'NOT_FOUND' }) : error
    })
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const about = await this.table(schema, table)
    const { timePartitioning: time, rangePartitioning: range, clustering, tableConstraints: keys } = about
    const primary = keys?.primaryKey?.columns ?? []
    const none = { unique: false, primary: false }
    return {
      schema, name: table, kind: kindOf(about.type),
      columns: (about.schema?.fields ?? []).map((f) => {
        const type = bigqueryType(f)
        return { name: f.name, type, kind: bigqueryKind(type), nullable: f.mode !== 'REQUIRED', default: f.defaultValueExpression ?? null, primaryKey: primary.includes(f.name), generated: false, autoIncrement: false, comment: f.description ?? '' }
      }),
      // Neither is an index, but both say which filters make a query cheap.
      indexes: [
        ...(time ? [{ name: 'partitions', columns: [time.field ?? '_PARTITIONTIME'], method: `one for each ${(time.type ?? 'DAY').toLowerCase()}${about.requirePartitionFilter ? ', a filter is required' : ''}`, ...none }] : []),
        ...(range?.field ? [{ name: 'partitions', columns: [range.field], method: `from ${range.range?.start} to ${range.range?.end} by ${range.range?.interval}`, ...none }] : []),
        ...(clustering?.fields?.length ? [{ name: 'clustering', columns: clustering.fields, method: 'sorted by', ...none }] : []),
      ],
      foreignKeys: (keys?.foreignKeys ?? []).map((k) => ({
        name: k.name ?? '', columns: k.columnReferences.map((c) => c.referencingColumn), refSchema: k.referencedTable.projectId === this.project ? k.referencedTable.datasetId : `${k.referencedTable.projectId}.${k.referencedTable.datasetId}`,
        refTable: k.referencedTable.tableId, refColumns: k.columnReferences.map((c) => c.referencedColumn), onUpdate: 'NO ACTION', onDelete: 'NO ACTION',
      })),
      // The server does not check a primary key, so two rows can have the same one.
      referencedBy: [], rowKey: [],
    }
  }

  private async columnRows(schema: string): Promise<(string | null)[][]> {
    const { projectId, datasetId } = this.place(schema)
    const set = emptyResult('')
    await this.pages(`SELECT table_name, column_name, data_type FROM ${quoteIdent(projectId, 'bigquery')}.${quoteIdent(datasetId, 'bigquery')}.INFORMATION_SCHEMA.COLUMNS ORDER BY table_name, ordinal_position`, PAGE, this.begin(), () => {}, (rows) => { set.rows.push(...rows); return set.rows.length >= 500_000 })
      .finally(() => { this.running = null })
    return set.rows as (string | null)[][]
  }

  async columnNames(schema: string): Promise<Record<string, string[]>> {
    const out: Record<string, string[]> = {}
    for (const [table, column] of await this.columnRows(schema)) (out[table!] ??= []).push(column!)
    return out
  }

  async diagram(schema: string): Promise<Diagram> {
    return diagramOf((await this.columnRows(schema)).map((r) => [...r, null]), [])
  }

  async definition(schema: string, object: Pick<DbObject, 'name' | 'kind'>): Promise<string> {
    if (object.kind === 'function' || object.kind === 'procedure') {
      const { projectId, datasetId } = this.place(schema)
      let ddl = ''
      await this.pages(`SELECT ddl FROM ${quoteIdent(projectId, 'bigquery')}.${quoteIdent(datasetId, 'bigquery')}.INFORMATION_SCHEMA.ROUTINES WHERE routine_name = ${bigqueryText(object.name)}`, 1, this.begin(), () => {}, (rows) => { ddl = rows[0]?.[0] ?? ''; return true })
        .finally(() => { this.running = null })
      if (!ddl) throw new DbError(`${schema}.${object.name} no longer exists.`, { code: 'NOT_FOUND' })
      return ddl
    }
    return tableSql(schema, object.name, await this.table(schema, object.name))
  }

  async processes(): Promise<ServerProcess[]> {
    const list = (query: Record<string, string>): Promise<Job[]> => this.all<Job>(`${this.home}/jobs`, 'jobs', { stateFilter: 'running', projection: 'full', ...query })
    // Only some may see the queries of others.
    const jobs = await list({ allUsers: 'true' }).catch(() => list({}))
    return jobs.map((j) => ({
      id: j.jobReference.location ? `${j.jobReference.location}.${j.jobReference.jobId}` : j.jobReference.jobId, user: j.user_email ?? '', from: '', database: j.configuration?.query?.defaultDataset?.datasetId ?? '', app: '',
      state: 'running', detail: j.configuration?.jobType ?? '', seconds: Math.max(0, Math.round((Date.now() - Number(j.statistics?.startTime ?? j.statistics?.creationTime ?? Date.now())) / 1000)),
      sql: j.configuration?.query?.query ?? '', blockedBy: [],
    }))
  }

  async stopProcess({ id }: ServerProcess): Promise<void> {
    const [location, jobId] = id.includes('.') ? id.split('.') as [string, string] : ['', id]
    await this.ask('POST', `${this.home}/jobs/${encodeURIComponent(jobId)}/cancel`, location ? { location } : {})
  }
}

function kindOf(type: string | undefined): ObjectKind {
  return type === 'VIEW' ? 'view' : type === 'MATERIALIZED_VIEW' ? 'materialized view' : 'table'
}

const PERIOD: Record<string, string> = { HOUR: 'HOUR', MONTH: 'MONTH', YEAR: 'YEAR' }

/** The statement that makes a table or a view, put together from what the server says about it. */
export function tableSql(schema: string, name: string, about: Table): string {
  const place = qualified(schema, name, 'bigquery')
  const options = [
    ...(about.timePartitioning?.expirationMs ? [`partition_expiration_days = ${Number(about.timePartitioning.expirationMs) / 86_400_000}`] : []),
    ...(about.requirePartitionFilter ? ['require_partition_filter = TRUE'] : []), ...(about.description ? [`description = ${bigqueryText(about.description)}`] : []),
  ]
  const end = options.length ? `\nOPTIONS (${options.join(', ')})` : ''
  if (about.view?.query) return `CREATE VIEW ${place}${end}\nAS\n${about.view.query}`
  if (about.materializedView?.query) return `CREATE MATERIALIZED VIEW ${place}${end}\nAS\n${about.materializedView.query}`
  const fields = about.schema?.fields ?? []
  const lines = fields.map((f) => `  ${quoteIdent(f.name, 'bigquery')} ${bigqueryType(f)}${f.defaultValueExpression ? ` DEFAULT ${f.defaultValueExpression}` : ''}${f.mode === 'REQUIRED' ? ' NOT NULL' : ''}${f.description ? ` OPTIONS (description = ${bigqueryText(f.description)})` : ''}`)
  const list = (names: string[]): string => names.map((n) => quoteIdent(n, 'bigquery')).join(', ')
  const { primaryKey, foreignKeys = [] } = about.tableConstraints ?? {}
  if (primaryKey?.columns?.length) lines.push(`  PRIMARY KEY (${list(primaryKey.columns)}) NOT ENFORCED`)
  for (const k of foreignKeys) lines.push(`  FOREIGN KEY (${list(k.columnReferences.map((c) => c.referencingColumn))}) REFERENCES ${qualified(k.referencedTable.datasetId, k.referencedTable.tableId, 'bigquery')} (${list(k.columnReferences.map((c) => c.referencedColumn))}) NOT ENFORCED`)
  const { timePartitioning: time, rangePartitioning: range, clustering } = about
  const by = time?.field ? quoteIdent(time.field, 'bigquery') : '_PARTITIONTIME'
  const type = fields.find((f) => f.name === time?.field)?.type ?? 'TIMESTAMP'
  const period = PERIOD[time?.type ?? '']
  const split = time
    ? `\nPARTITION BY ${type === 'DATE' ? (period ? `DATE_TRUNC(${by}, ${period})` : by) : period ? `${type}_TRUNC(${by}, ${period})` : `DATE(${by})`}`
    : range?.field ? `\nPARTITION BY RANGE_BUCKET(${quoteIdent(range.field, 'bigquery')}, GENERATE_ARRAY(${range.range?.start}, ${range.range?.end}, ${range.range?.interval}))` : ''
  return `CREATE TABLE ${place} (\n${lines.join(',\n')}\n)${split}${clustering?.fields?.length ? `\nCLUSTER BY ${list(clustering.fields)}` : ''}${end}`
}
