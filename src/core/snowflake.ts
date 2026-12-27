import { createHash, createPrivateKey, createPublicKey, createSign, randomUUID, type KeyObject } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import type { Diagram } from '../shared/diagram'
import { judge, qualified, quoteIdent, readOnlyObjection, tokenize } from '../shared/sql'
import { accountOf, isSnowflake, piecesOf, readSnowflake, shortType, snowflakeHolds, snowflakeKind, snowflakeOptions, snowflakeText, snowflakeType, typedName, type SnowflakeField, type SnowflakeOptions } from '../shared/snowflake'
import type { DbObject, ResultColumn, ResultSet, ServerInfo, ServerProcess, TableDetail } from '../shared/types'
import { cellSize, clip, diagramOf, emptyResult, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { DbError } from './errors'
import { openDoor, send, type Door } from './http'

type Row = (string | null)[]
/** One answer of the server: that it still works on a statement, what came out of it, or why it failed. */
interface Answer {
  code?: string; sqlState?: string; message?: string; statementHandle?: string; statementHandles?: string[]
  resultSetMetaData?: { numRows?: number; rowType?: SnowflakeField[]; partitionInfo?: { rowCount: number }[] }
  data?: Row[]
  stats?: Record<string, number | string | null>
}

const parse = <T>(text: string): T | null => { try { return JSON.parse(text) as T } catch { return null } }
/** The most rows that a SHOW gives. */
const MOST_SHOWN = 10_000

/** What the server said, in words that help. `sql` is what was asked, to find the place of a mistake in it. */
export function readSnowflakeError(status: number, answer: string, sql = ''): DbError {
  const error = parse<Answer>(answer)
  if (!error || typeof error !== 'object' || (error.code === undefined && error.message === undefined)) {
    if (status === 403 || status === 404) return new DbError('There is no Snowflake account at this address, or it does not let this computer in.', { code: 'NOT_SNOWFLAKE' })
    return new DbError(status === 200 ? 'This is not Snowflake.' : `This is not Snowflake, or something in front of it answered ${status}.`, { code: 'NOT_SNOWFLAKE' })
  }
  const code = error.code ?? String(status)
  const said = (error.message ?? code).replace(/^SQL (?:compilation|execution) error:\s*/i, '').trim()
  if (status === 401 || code.startsWith('3901') || code.startsWith('3903')) {
    return new DbError(/network policy/i.test(said) ? 'Snowflake wants a network policy for this user before it takes an access token.' : /expired/i.test(said) ? 'This access has expired. Make a new access token.' : 'Snowflake did not accept this sign-in.', { code: 'AUTHENTICATION_FAILED', detail: said })
  }
  if (code === '000606') return new DbError('No warehouse is chosen to run this. Name one in the settings of the connection, or run USE WAREHOUSE with its name.', { code, detail: said })
  const place = /\bline (\d+) at position (\d+)\s*/.exec(said)
  const message = said.replace(/^(?:syntax )?error line \d+ at position \d+\s+/i, (m) => (/^syntax/i.test(m) ? 'Syntax error, ' : '')).replace(/\s*\n\s*/g, ' ')
  if (!place) return new DbError(message, { code })
  const lines = sql.split('\n')
  const position = lines.slice(0, Number(place[1]) - 1).reduce((n, l) => n + l.length + 1, 0) + Number(place[2])
  return new DbError(message, { code, ...(position <= sql.length ? { position } : {}) })
}

async function readPrivateKey(path: string, passphrase: string): Promise<KeyObject> {
  const at = path.replace(/^~(?=[\\/])/, homedir())
  const text = await readFile(at, 'utf8').catch(() => { throw new DbError(`The key file could not be read: ${path}`, { code: 'NO_SIGN_IN' }) })
  if (/ENCRYPTED/.test(text) && !passphrase) throw new DbError('This key file has a passphrase. Enter it as well.', { code: 'REQUIRED_PASSWORD' })
  let key: KeyObject
  try { key = createPrivateKey({ key: text, ...(passphrase ? { passphrase } : {}) }) } catch {
    throw new DbError(/ENCRYPTED/.test(text) ? 'The passphrase does not fit this key file.' : 'This is not a private key. Snowflake uses the file that is often called rsa_key.p8.', { code: 'NO_SIGN_IN' })
  }
  if (key.asymmetricKeyType !== 'rsa') throw new DbError('Snowflake only takes RSA keys.', { code: 'NO_SIGN_IN' })
  return key
}

const base64 = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url')
/** What a private key shows in place of a password: whose it is, signed with it, good for less than an hour. */
export function signedName(key: KeyObject, account: string, user: string, now = Math.floor(Date.now() / 1000)): string {
  const who = `${account}.${user.toUpperCase()}`
  const print = createHash('sha256').update(createPublicKey(key).export({ type: 'spki', format: 'der' })).digest('base64')
  const head = `${base64({ alg: 'RS256', typ: 'JWT' })}.${base64({ iss: `${who}.SHA256:${print}`, sub: who, iat: now, exp: now + 3540 })}`
  return `${head}.${createSign('RSA-SHA256').update(head).sign(key, 'base64url')}`
}

interface Running { handle: string | null; stop: AbortController; cancelled: boolean }
interface Place { database: string; schema: string; warehouse: string; role: string }

/** A connection to one database. The server keeps nothing between two requests, so what USE chooses is kept here. */
export class SnowflakeSession implements DbSession {
  private closed = false
  private running: Running | null = null
  private signed: { value: string; until: number } | null = null
  private readonly place: Place
  private databases: string[] = []

  private constructor(private readonly options: OpenOptions, private readonly settings: SnowflakeOptions, private readonly door: Door, private readonly encrypted: boolean, private readonly key: KeyObject | null) {
    this.place = { database: '', schema: '', warehouse: typedName(settings.warehouse ?? ''), role: typedName(settings.role ?? '') }
  }

  static async open(options: OpenOptions): Promise<SnowflakeSession> {
    const { profile, secrets } = options
    const settings = snowflakeOptions(profile.options ?? '')
    if (settings.key && !profile.user) throw new DbError('Enter the user that this key belongs to.', { code: 'NO_SIGN_IN' })
    if (!settings.key && !secrets.password) throw new DbError('Enter an access token, or choose the file of a private key.', { code: 'NO_SIGN_IN' })
    const key = settings.key ? await readPrivateKey(settings.key, secrets.password ?? '') : null
    const there: OpenOptions = isSnowflake(profile.host) ? { ...options, profile: { ...profile, tls: { ...profile.tls, mode: 'verify' } } } : options
    const { door, encrypted } = await openDoor(there, 'A server for testing usually has none, so choose no encryption for it.')
    const session = new SnowflakeSession(there, settings, door, encrypted, key)
    try {
      await session.start(options.database)
      return session
    } catch (error) {
      await session.close()
      throw error
    }
  }

  /** Finds the database and the schema as they are really written. None of this needs a warehouse, so it costs nothing. */
  private async start(wanted: string): Promise<void> {
    const found = await this.show('SHOW TERSE DATABASES')
    this.databases = found.map((d) => d['name']!).sort((a, b) => a.localeCompare(b))
    const own = this.databases.filter((d) => !/^SNOWFLAKE(?:_SAMPLE_DATA)?$/.test(d))
    const database = wanted ? this.databases.find((d) => d === wanted) ?? this.databases.find((d) => d === typedName(wanted)) : own[0] ?? this.databases[0]
    if (!database) throw new DbError(wanted ? `There is no database ${wanted}, or this role may not see it.` : 'This role may not see any database.', { code: 'NO_DATABASE' })
    this.place.database = database
    const schemas = await this.schemas()
    const { schema } = this.settings
    this.place.schema = (schema && (schemas.find((s) => s === schema) ?? schemas.find((s) => s === typedName(schema)))) || (schemas.includes('PUBLIC') ? 'PUBLIC' : '')
  }

  readonly transactionFailed = false
  readonly inTransaction = false
  /** What was written stays, also when something after it fails. */
  readonly atomic = false
  get alive(): boolean { return !this.closed }

  private token(): { value: string; type: string } {
    if (!this.key) return { value: this.options.secrets.password ?? '', type: 'PROGRAMMATIC_ACCESS_TOKEN' }
    if (!this.signed || this.signed.until < Date.now()) {
      const { host, user } = this.options.profile
      this.signed = { value: signedName(this.key, accountOf(host, this.settings), user), until: Date.now() + 50 * 60_000 }
    }
    return { value: this.signed.value, type: 'KEYPAIR_JWT' }
  }

  /** Sends one request. The same number on a second try keeps the server from doing it twice. */
  private async ask(method: string, path: string, query: Record<string, string>, body: object | undefined, sql: string, signal: AbortSignal): Promise<{ status: number; answer: Answer }> {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    const { host, port } = this.options.profile
    const name = host.includes(':') ? `[${host}]` : host
    const once: Record<string, string> = method === 'POST' ? { requestId: randomUUID() } : {}
    for (let attempt = 0; ; attempt++) {
      const { value, type } = this.token()
      const search = new URLSearchParams({ ...query, ...once, ...(attempt && method === 'POST' ? { retry: 'true' } : {}) }).toString()
      const { status, answer } = await send(this.door, {
        method, host, port, path: search ? `${path}?${search}` : path,
        headers: { host: port === 443 ? name : `${name}:${port}`, accept: 'application/json', 'accept-encoding': 'gzip', 'content-type': 'application/json', authorization: `Bearer ${value}`, 'x-snowflake-authorization-token-type': type },
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
      }, signal)
      if (status === 200 || status === 202) {
        const got = parse<Answer>(answer)
        if (!got || typeof got !== 'object') throw readSnowflakeError(status, answer)
        return { status, answer: got }
      }
      if (!(status === 429 || (status >= 500 && status !== 501)) || attempt >= 4) throw readSnowflakeError(status, answer, sql)
      await wait(300 * 2 ** attempt, undefined, { signal })
    }
  }

  private body(sql: string, place: Place, parameters: Record<string, string>): object {
    const { statementTimeoutMs } = this.options.profile
    return {
      statement: sql, ...(statementTimeoutMs > 0 ? { timeout: Math.max(1, Math.ceil(statementTimeoutMs / 1000)) } : {}),
      ...Object.fromEntries(Object.entries(place).filter(([, v]) => v)), ...(Object.keys(parameters).length ? { parameters } : {}),
    }
  }

  /** Starts statements and waits for the end of them. The server answers at once, so that they can be stopped. */
  private async submit(sql: string, now: Running, parameters: Record<string, string> = {}, place: Place = this.place): Promise<Answer> {
    const limit = AbortSignal.any([now.stop.signal, AbortSignal.timeout(120_000)])
    let { status, answer } = await this.ask('POST', '/api/v2/statements', { async: 'true' }, this.body(sql, place, parameters), sql, limit)
    now.handle = answer.statementHandle ?? null
    if (now.cancelled) await this.stopNow(now)
    for (let pause = 40; status === 202; pause = Math.min(1000, pause * 1.5)) {
      if (!now.handle) throw new DbError('The server did not say which statement this is.')
      await wait(pause, undefined, { signal: now.stop.signal }).catch(() => { throw now.stop.signal.reason })
      ;({ status, answer } = await this.fetch(now.handle, 0, now, sql))
    }
    return answer
  }
  private fetch(handle: string, partition: number, now: Running, sql = ''): Promise<{ status: number; answer: Answer }> {
    return this.ask('GET', `/api/v2/statements/${encodeURIComponent(handle)}`, partition ? { partition: String(partition) } : {}, undefined, sql, now.stop.signal)
  }

  private columns(answer: Answer): ResultColumn[] {
    return (answer.resultSetMetaData?.rowType ?? []).map((f) => { const type = snowflakeType(f); return { name: f.name, type, kind: snowflakeKind(type) } })
  }
  /** The rows of an answer, part by part. Only the first part comes with it. */
  private async *parts(answer: Answer, now: Running): AsyncGenerator<Row[]> {
    const types = (answer.resultSetMetaData?.rowType ?? []).map((f) => f.type)
    const read = (rows: Row[] | undefined): Row[] => (rows ?? []).map((r) => r.map((v, i) => readSnowflake(types[i] ?? '', v)))
    yield read(answer.data)
    const parts = answer.resultSetMetaData?.partitionInfo?.length ?? 1
    for (let i = 1; i < parts; i++) {
      now.stop.signal.throwIfAborted()
      yield read((await this.fetch(answer.statementHandle ?? now.handle!, i, now)).answer.data)
    }
  }

  private begin(): Running {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    if (this.running) throw new DbError('This tab is already running a statement.', { code: 'BUSY' })
    return (this.running = { handle: null, stop: new AbortController(), cancelled: false })
  }

  /** Runs a statement of the app's own, and gives its rows by the names of the columns. */
  private async show(sql: string): Promise<Record<string, string | null>[]> {
    const now: Running = { handle: null, stop: new AbortController(), cancelled: false }
    const answer = await this.submit(sql, now, {}, { ...this.place })
    const names = this.columns(answer).map((c) => c.name.toLowerCase())
    const out: Record<string, string | null>[] = []
    for await (const rows of this.parts(answer, now)) for (const r of rows) out.push(Object.fromEntries(names.map((n, i) => [n, r[i] ?? null])))
    return out
  }
  /** Reads a list that is longer than one SHOW gives. It is sorted by name, and goes on after the last one. */
  private async showAll(sql: string): Promise<Record<string, string | null>[]> {
    const out: Record<string, string | null>[] = []
    for (;;) {
      const last = out.at(-1)?.['name']
      const some = await this.show(`${sql} LIMIT ${MOST_SHOWN}${last ? ` FROM ${snowflakeText(last)}` : ''}`)
      const more = last ? some.filter((r) => r['name'] !== last) : some
      out.push(...more)
      if (some.length < MOST_SHOWN || !more.length) return out
    }
  }

  /** USE alone would be forgotten by the server, so it changes what is sent along with the next statements. */
  private async choose(sql: string): Promise<ResultSet | null> {
    const words = tokenize(sql, 'snowflake').filter((t) => t.kind !== 'comment' && t.kind !== 'semicolon')
    if (words[0]?.text.toUpperCase() !== 'USE') return null
    const said = words[1]?.text.toUpperCase() ?? ''
    const what = /^(?:DATABASE|SCHEMA|WAREHOUSE|ROLE)$/.test(said) && words.length > 2 ? said : ''
    const names = words.slice(what ? 2 : 1).filter((t) => t.text !== '.').map((t) => (t.kind === 'ident' ? t.text.slice(1, -1).replaceAll('""', '"') : t.text.toUpperCase()))
    if (/^SECONDARY$/.test(said) || !names.length || names.length > 2) return null
    const next: Place = { ...this.place }
    if (what === 'WAREHOUSE') next.warehouse = names[0]!
    else if (what === 'ROLE') next.role = names[0]!
    else if (names.length === 2) { next.database = names[0]!; next.schema = names[1]! }
    else if (what === 'SCHEMA') next.schema = names[0]!
    else { next.database = names[0]!; next.schema = '' }
    const now: Running = { handle: null, stop: new AbortController(), cancelled: false }
    const answer = await this.submit('SELECT CURRENT_WAREHOUSE(), CURRENT_ROLE(), CURRENT_DATABASE(), CURRENT_SCHEMA()', now, {}, next)
    const [warehouse, role, database, schema] = answer.data?.[0] ?? []
    const taken = (!next.warehouse || warehouse === next.warehouse) && (!next.role || role === next.role) && database === next.database && (!next.schema || schema === next.schema)
    if (!taken) throw new DbError(`${names.join('.')} does not exist, or this role may not use it.`, { code: 'NOT_FOUND' })
    Object.assign(this.place, next, { schema: next.schema || (schema ?? '') })
    const set = emptyResult(sql)
    set.notices.push(`The next statements of this tab use ${names.join('.')}.`)
    return set
  }

  private forgets(sql: string): void {
    const words = tokenize(sql, 'snowflake').filter((t) => t.kind !== 'comment').map((t) => (t.kind === 'word' ? t.text.toUpperCase() : ''))
    if (piecesOf(sql).length > 1 || !(snowflakeHolds(words) || /^(?:COMMIT|ROLLBACK)$/.test(words[0] ?? ''))) return
    const made = words[0] === 'CREATE'
    throw new DbError(`${made ? 'A temporary table is' : `${words[0]} is`} forgotten as soon as this is done, because Snowflake keeps nothing between two runs. Run it together with the statements that need it.`, { code: 'NOTHING_KEPT' })
  }

  async execute(sql: string, { maxRows, readOnly = false }: ExecuteOptions): Promise<ResultSet[]> {
    const started = performance.now()
    const now = this.begin()
    const sets: ResultSet[] = []
    try {
      if (readOnly || this.options.profile.readOnly) {
        const objection = readOnlyObjection(sql, 'snowflake') ?? (judge(sql, 'snowflake').effect === 'read' || /^\s*use\b/i.test(sql) ? null : 'This may only read, so it was not run.')
        if (objection) throw new DbError(objection, { code: 'READ_ONLY' })
      }
      const chosen = await this.choose(sql)
      if (chosen) return [{ ...chosen, durationMs: performance.now() - started }]
      this.forgets(sql)
      const pieces = piecesOf(sql)
      // One row more than asked for tells whether there are any more.
      const rows = { ROWS_PER_RESULTSET: String(Math.max(1, maxRows) + 1) }
      const answer = await this.submit(sql, now, pieces.length > 1 ? { ...rows, MULTI_STATEMENT_COUNT: String(pieces.length) } : rows).catch((error: unknown) => {
        if (pieces.length < 2 || !(error instanceof DbError) || now.cancelled) throw error
        const { position: _of, message, ...info } = error.info
        throw new DbError(message, { ...info, detail: 'The statements before this one were run. A transaction that was still open has been rolled back.' })
      })
      const handles = answer.statementHandles ?? []
      if (!handles.length) sets.push(await this.read(sql, answer, maxRows, now))
      for (const [i, handle] of handles.entries()) sets.push(await this.read(pieces[i]?.sql ?? sql, (await this.fetch(handle, 0, now)).answer, maxRows, now, handle))
    } catch (error) {
      if (!now.cancelled) throw error
      if (!sets.length) throw new DbError('Cancelled.', { code: 'CANCELLED' })
      sets.at(-1)!.cancelled = true
    } finally {
      this.running = null
    }
    for (const set of sets) set.durationMs = (performance.now() - started) / sets.length
    return sets
  }

  private async read(sql: string, answer: Answer, maxRows: number, now: Running, handle?: string): Promise<ResultSet> {
    const set = emptyResult(sql)
    const { stats } = answer
    const counted = (name: string): number => Number(stats?.[name] ?? 0)
    if (stats && ['numRowsInserted', 'numRowsUpdated', 'numRowsDeleted'].some((n) => stats[n] !== undefined && stats[n] !== null) && judge(sql, 'snowflake').effect !== 'read') {
      set.affected = counted('numRowsInserted') + counted('numRowsUpdated') + counted('numRowsDeleted')
      return set
    }
    set.columns = this.columns(answer)
    // Everything that makes or changes something answers with one line of text.
    if (set.columns.length === 1 && set.columns[0]!.name.toLowerCase() === 'status' && judge(sql, 'snowflake').effect !== 'read' && (answer.data?.length ?? 0) < 2) {
      set.columns = []
      if (answer.data?.[0]?.[0]) set.notices.push(answer.data[0][0])
      return set
    }
    let size = 0
    for await (const rows of this.parts(handle ? { ...answer, statementHandle: handle } : answer, now)) {
      for (const row of rows) {
        if (set.rows.length >= maxRows || size > MAX_RESULT_CHARS) { set.truncated = true; return set }
        const cells = row.map(clip)
        for (const cell of cells) size += cellSize(cell)
        set.rows.push(cells)
      }
    }
    return set
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const now = this.begin()
    const abort = (): void => void this.cancel()
    signal.addEventListener('abort', abort, { once: true })
    try {
      const objection = this.options.profile.readOnly ? readOnlyObjection(sql, 'snowflake') : null
      if (objection) throw new DbError(objection, { code: 'READ_ONLY' })
      const answer = await this.submit(sql, now)
      const columns = this.columns(answer)
      if (!columns.length || answer.statementHandles?.length) throw new DbError('Only one statement that returns rows can be exported.')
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
    if (now.handle) await this.stopNow(now)
  }
  /** Hanging up does not stop a statement, and its warehouse would go on, so the server is told. */
  private async stopNow(now: Running): Promise<void> {
    await this.ask('POST', `/api/v2/statements/${encodeURIComponent(now.handle!)}/cancel`, {}, undefined, '', AbortSignal.timeout(20_000)).catch(() => {})
    now.stop.abort(new DbError('Cancelled.', { code: 'CANCELLED' }))
  }

  /** Each database has a connection of its own, as in PostgreSQL. */
  async useDatabase(name: string): Promise<void> { this.place.database = name; this.place.schema = '' }

  async close(): Promise<void> {
    if (this.closed) return
    if (this.running?.handle) await this.stopNow(this.running)
    this.closed = true
    this.door.destroy()
  }

  private async schemas(): Promise<string[]> {
    const found = await this.showAll(`SHOW TERSE SCHEMAS IN DATABASE ${quoteIdent(this.place.database, 'snowflake')}`)
    return found.map((s) => s['name']!).sort((a, b) => Number(a === 'INFORMATION_SCHEMA') - Number(b === 'INFORMATION_SCHEMA') || a.localeCompare(b))
  }

  async serverInfo(): Promise<ServerInfo> {
    const [about, schemas] = await Promise.all([this.show('SELECT CURRENT_VERSION() AS version').catch(() => []), this.schemas()])
    return { version: about[0]?.['version'] ?? '', flavor: 'Snowflake', encrypted: this.encrypted, database: this.place.database, databases: this.databases, schemas, atomic: false }
  }

  private schemaName(schema: string): string { return `${quoteIdent(this.place.database, 'snowflake')}.${quoteIdent(schema, 'snowflake')}` }

  async listObjects(schema: string): Promise<DbObject[]> {
    const at = this.schemaName(schema)
    // Not everyone who may see the tables may also see the rest.
    const [objects, stored, functions, procedures] = await Promise.all([
      this.showAll(`SHOW OBJECTS IN SCHEMA ${at}`),
      ...['MATERIALIZED VIEWS', 'USER FUNCTIONS', 'PROCEDURES'].map((what) => this.show(`SHOW ${what} IN SCHEMA ${at}`).catch(() => [])),
    ]) as [Record<string, string | null>[], Record<string, string | null>[], Record<string, string | null>[], Record<string, string | null>[]]
    const kept = new Set(stored.map((v) => v['name']))
    const number = (v: string | null | undefined): number | null => (v ? Number(v) : null)
    const routine = (kind: 'function' | 'procedure') => (r: Record<string, string | null>): DbObject => ({
      name: r['name']!, kind, signature: argumentsOf(r['arguments'] ?? ''), ...(r['is_table_function'] === 'Y' ? { rows: true as const } : {}), rowEstimate: null, sizeBytes: null,
    })
    const own = (r: Record<string, string | null>): boolean => r['is_builtin'] !== 'Y' && r['schema_name'] === schema
    return [
      ...objects.map((o): DbObject => ({ name: o['name']!, kind: o['kind'] === 'TABLE' ? 'table' : kept.has(o['name']!) ? 'materialized view' : 'view', rowEstimate: o['kind'] === 'TABLE' ? number(o['rows']) : null, sizeBytes: o['kind'] === 'TABLE' ? number(o['bytes']) : null })),
      ...functions.filter(own).map(routine('function')), ...procedures.filter(own).map(routine('procedure')),
    ].sort((a, b) => a.name.localeCompare(b.name))
  }

  private async object(schema: string, table: string): Promise<Record<string, string | null>> {
    // LIKE takes no notice of capitals, and _ stands for any letter.
    const found = await this.show(`SHOW OBJECTS LIKE ${snowflakeText(table.replace(/[\\_%]/g, '\\$&'))} IN SCHEMA ${this.schemaName(schema)}`)
    const one = found.find((o) => o['name'] === table)
    if (!one) throw new DbError(`${schema}.${table} no longer exists.`, { code: 'NOT_FOUND' })
    return one
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const name = `${this.schemaName(schema)}.${quoteIdent(table, 'snowflake')}`
    const about = await this.object(schema, table)
    const plain = about['kind'] === 'TABLE'
    const [columns, keys, links] = await Promise.all([
      this.show(`DESCRIBE ${plain ? 'TABLE' : 'VIEW'} ${name}`),
      plain ? this.show(`SHOW IMPORTED KEYS IN TABLE ${name}`).catch(() => []) : [],
      plain ? this.show(`SHOW EXPORTED KEYS IN TABLE ${name}`).catch(() => []) : [],
    ])
    const sorted = columnsOf(about['cluster_by'] ?? '')
    const linked = grouped(keys)
    return {
      schema, name: table, kind: plain ? 'table' : 'view',
      columns: columns.filter((c) => (c['kind'] ?? 'COLUMN') === 'COLUMN').map((c) => {
        const type = shortType(c['type'] ?? '')
        const numbered = /^IDENTITY\b|^AUTOINCREMENT\b/i.test(c['default'] ?? '')
        return {
          name: c['name']!, type, kind: snowflakeKind(type), nullable: c['null?'] !== 'N', default: numbered ? null : c['default'] || null, primaryKey: c['primary key'] === 'Y',
          generated: Boolean(c['expression']), autoIncrement: numbered, comment: c['comment'] ?? '',
        }
      }),
      // Not an index, but it says which filters make a query fast.
      indexes: sorted.length ? [{ name: 'clustering', columns: sorted, method: 'sorted by', unique: false, primary: false }] : [],
      foreignKeys: linked.map((k) => ({
        name: k[0]!['fk_name'] ?? '', columns: k.map((c) => c['fk_column_name']!), refSchema: k[0]!['pk_schema_name']!, refTable: k[0]!['pk_table_name']!, refColumns: k.map((c) => c['pk_column_name']!), onUpdate: k[0]!['update_rule'] ?? 'NO ACTION', onDelete: k[0]!['delete_rule'] ?? 'NO ACTION',
      })),
      referencedBy: grouped(links).map((k) => ({ schema: k[0]!['fk_schema_name']!, table: k[0]!['fk_table_name']!, columns: k.map((c) => c['fk_column_name']!), refColumns: k.map((c) => c['pk_column_name']!) })),
      // The server does not check a primary key, so two rows can have the same one.
      rowKey: [],
    }
  }

  private async columnRows(schema: string): Promise<[string, string, string][]> {
    const found = await this.show(`SHOW COLUMNS IN SCHEMA ${this.schemaName(schema)}`)
    if (found.length < MOST_SHOWN) return found.map((c) => [c['table_name']!, c['column_name']!, typeOf(c['data_type'] ?? '')])
    // This list has no end, but it needs a warehouse.
    const all = await this.show(`SELECT table_name AS t, column_name AS c, data_type AS d FROM ${quoteIdent(this.place.database, 'snowflake')}.INFORMATION_SCHEMA.COLUMNS WHERE table_schema = ${snowflakeText(schema)} ORDER BY table_name, ordinal_position`)
    return all.map((c) => [c['t']!, c['c']!, c['d']!])
  }

  async columnNames(schema: string): Promise<Record<string, string[]>> {
    const out: Record<string, string[]> = {}
    for (const [table, column] of await this.columnRows(schema)) (out[table] ??= []).push(column)
    return out
  }

  async diagram(schema: string): Promise<Diagram> {
    const at = this.schemaName(schema)
    const [columns, primary, links] = await Promise.all([this.columnRows(schema), this.show(`SHOW PRIMARY KEYS IN SCHEMA ${at}`).catch(() => []), this.show(`SHOW IMPORTED KEYS IN SCHEMA ${at}`).catch(() => [])])
    const keys = new Set(primary.map((k) => JSON.stringify([k['table_name'], k['column_name']])))
    return diagramOf(
      columns.map(([table, column, type]) => [table, column, type, String(keys.has(JSON.stringify([table, column])))]),
      grouped(links).flat().filter((k) => k['pk_schema_name'] === schema).map((k) => [k['fk_name'] ?? '', k['fk_table_name']!, k['fk_column_name']!, k['pk_table_name']!, k['pk_column_name']!]),
    )
  }

  async definition(schema: string, object: Pick<DbObject, 'name' | 'kind' | 'signature'>): Promise<string> {
    const routine = object.kind === 'function' || object.kind === 'procedure'
    const name = `${this.schemaName(schema)}.${quoteIdent(object.name, 'snowflake')}${routine ? `(${object.signature ?? ''})` : ''}`
    const [row] = await this.show(`SELECT GET_DDL(${snowflakeText(routine ? object.kind.toUpperCase() : object.kind === 'table' ? 'TABLE' : 'VIEW')}, ${snowflakeText(name)}) AS ddl`)
    const ddl = row?.['ddl']?.trim().replace(/;$/, '') ?? ''
    if (!ddl) throw new DbError(`${schema}.${object.name} no longer exists.`, { code: 'NOT_FOUND' })
    // Run as it comes, the text of a table would empty the one that is there. The name comes without its schema.
    const words = tokenize(ddl, 'snowflake').filter((t) => t.kind !== 'comment')
    const at = words.findIndex((t) => /^(?:TABLE|VIEW|FUNCTION|PROCEDURE)$/i.test(t.text))
    const named = words[at + 1]
    if (at < 0 || !named || words[at + 2]?.text === '.' || /^IF$/i.test(named.text)) return ddl
    const kind = ddl.slice(words[1]!.text.toUpperCase() === 'OR' ? words[3]!.start : words[1]!.start, words[at]!.end)
    return `CREATE ${object.kind === 'table' ? '' : 'OR REPLACE '}${kind.toUpperCase()} ${qualified(schema, object.name, 'snowflake')}${ddl.slice(named.end)}`
  }

  async processes(): Promise<ServerProcess[]> {
    const found = await this.show(`SELECT query_id AS id, user_name AS who, database_name AS db, warehouse_name AS wh, execution_status AS status, total_elapsed_time AS ms, query_text AS text
      FROM TABLE(${quoteIdent(this.place.database, 'snowflake')}.INFORMATION_SCHEMA.QUERY_HISTORY(RESULT_LIMIT => 1000))
      WHERE execution_status ILIKE ANY ('running%', 'queued%', 'blocked%', 'resuming%') AND query_text NOT ILIKE '%INFORMATION_SCHEMA.QUERY_HISTORY%'`)
    return found.map((q) => ({
      id: q['id']!, user: q['who'] ?? '', from: '', database: q['db'] ?? '', app: q['wh'] ?? '', state: 'running', detail: /^running/i.test(q['status'] ?? '') ? '' : (q['status'] ?? '').replaceAll('_', ' ').toLowerCase(),
      seconds: Math.round(Number(q['ms'] ?? 0) / 1000), sql: q['text'] ?? '', blockedBy: [],
    }))
  }
  async stopProcess({ id }: ServerProcess): Promise<void> {
    await this.show(`SELECT SYSTEM$CANCEL_QUERY(${snowflakeText(id)}) AS done`)
  }
}

/** The types inside the brackets of ADD_TAX(NUMBER, VARCHAR) RETURN NUMBER. */
function argumentsOf(text: string): string {
  const from = text.indexOf('(')
  let depth = 0
  for (let i = from; i >= 0 && i < text.length; i++) {
    if (text[i] === '(') depth++
    if (text[i] === ')' && --depth === 0) return text.slice(from + 1, i).replace(/\bDEFAULT\s+/gi, '').trim()
  }
  return ''
}
/** The columns of a list such as LINEAR(ORDER_DATE, "city"). An expression stays as it is. */
function columnsOf(text: string): string[] {
  const inside = /^\s*(?:LINEAR)?\s*\(([\s\S]*)\)\s*$/i.exec(text)?.[1] ?? ''
  const out: string[] = []
  let from = 0
  for (const t of tokenize(inside, 'snowflake')) if (t.text === ',' && t.depth === 0) { out.push(inside.slice(from, t.start)); from = t.end }
  return [...out, inside.slice(from)].map((c) => typedName(c.trim())).filter(Boolean)
}
/** SHOW COLUMNS gives a type as JSON. */
function typeOf(json: string): string {
  const field = parse<SnowflakeField>(json)
  return field?.type ? shortType(snowflakeType(field)) : json
}
/** Puts the columns of each key together, in their order. */
function grouped(rows: Record<string, string | null>[]): Record<string, string | null>[][] {
  const keys = new Map<string, Record<string, string | null>[]>()
  for (const r of rows) {
    const id = JSON.stringify([r['fk_schema_name'], r['fk_table_name'], r['fk_name'], r['pk_schema_name'], r['pk_table_name']])
    keys.set(id, [...(keys.get(id) ?? []), r])
  }
  return [...keys.values()].map((k) => k.sort((a, b) => Number(a['key_sequence']) - Number(b['key_sequence'])))
}
