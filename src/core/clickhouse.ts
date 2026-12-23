import { randomUUID } from 'node:crypto'
import { Agent, request, type IncomingHttpHeaders, type IncomingMessage } from 'node:http'
import { connect as netConnect, isIP } from 'node:net'
import type { Duplex } from 'node:stream'
import { connect as tlsConnect } from 'node:tls'
import type { Diagram } from '../shared/diagram'
import { judge, literal, qualified, quoteIdent, tokenize } from '../shared/sql'
import type { Cell, ColumnKind, DbObject, ObjectKind, ResultColumn, ResultSet, ServerInfo, ServerProcess, TableDetail } from '../shared/types'
import { cellSize, clip, emptyResult, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { DbError } from './errors'
import { tlsOptions, type TlsOptions } from './tls'

const FORMAT = 'JSONCompactEachRowWithNamesAndTypes'
const LOCKED = 'SESSION_IS_LOCKED'

/** The type without what only says how it is stored or that it can be empty. */
export function bareType(type: string): string {
  const inner = /^(?:Nullable|LowCardinality)\((.*)\)$/s.exec(type)
  return inner ? bareType(inner[1]!) : type
}

export function clickhouseKind(type: string): ColumnKind {
  const t = bareType(type)
  if (/^(?:U?Int\d|B?Float|Decimal)/.test(t)) return 'number'
  if (t === 'Bool') return 'boolean'
  if (/^(?:Date|Time)/.test(t)) return 'temporal'
  if (/^(?:String|FixedString)/.test(t)) return 'text'
  if (/^(?:Array|Map|Tuple|JSON|Object|Nested|Variant|Dynamic)/.test(t)) return 'json'
  return 'other'
}

/** Where the string that starts at `from` ends. */
function endOfString(line: string, from: number): number {
  let p = from + 1
  while (p < line.length && line[p] !== '"') p += line[p] === '\\' ? 2 : 1
  return p + 1
}

/** Splits one row of JSON into its values. Numbers stay as the server wrote them, because JavaScript would round the long ones. */
export function readRow(line: string): (string | null)[] {
  const out: (string | null)[] = []
  let i = 1
  while (i < line.length) {
    const c = line[i]!
    if (c === ' ' || c === ',') { i++; continue }
    if (c === ']') break
    const start = i
    if (c === '"') {
      i = endOfString(line, i)
      const raw = line.slice(start + 1, i - 1)
      out.push(raw.includes('\\') ? (JSON.parse(line.slice(start, i)) as string) : raw)
      continue
    }
    if (c === '[' || c === '{') {
      let depth = 0
      do {
        const d = line[i]!
        if (d === '"') { i = endOfString(line, i); continue }
        if (d === '[' || d === '{') depth++
        else if (d === ']' || d === '}') depth--
        i++
      } while (depth > 0 && i < line.length)
    } else while (i < line.length && line[i] !== ',' && line[i] !== ']') i++
    const text = line.slice(start, i).trim()
    out.push(text === 'null' ? null : text)
  }
  return out
}

/** "Code: 60. DB::Exception: Table shop.x does not exist. (UNKNOWN_TABLE) (version 26.12.4.14 (official build))" */
export function readError(text: string, sql = ''): DbError {
  const found = /Code: \d+\. DB::(?:\w+)?Exception: ([\s\S]*?)(?: \(version [^\n]*\))?\s*$/.exec(text)
  if (!found) return new DbError(text.trim().slice(0, 2000) || 'The server gave no answer.')
  let message = found[1]!.trim()
  const code = / ?\(([A-Z][A-Z0-9_]+)\)\s*$/.exec(message)
  if (code) message = message.slice(0, code.index)
  const info: { code?: string; position?: number } = code ? { code: code[1]! } : {}
  if (info.code === 'SYNTAX_ERROR') {
    // Counted in bytes, from 1.
    const at = /failed at position (\d+)/.exec(message)
    if (at) info.position = Buffer.from(sql).subarray(0, Number(at[1]) - 1).toString().length
    // What could have come instead is a list of everything the server knows.
    message = message.replace(/\.? Expected one of: [\s\S]*$/, (rest) => (rest.length > 200 ? '.' : rest))
  }
  if (info.code === 'AUTHENTICATION_FAILED') message = 'The server did not accept this user name and password.'
  return new DbError(message, info)
}

interface Answer { response: IncomingMessage; stop: () => void }
interface Ask { params?: Record<string, string>; id?: string; session?: boolean }

/** How to reach a server, in plain or encrypted, directly or through the SSH tunnel. */
class Door extends Agent {
  constructor(private readonly options: OpenOptions, private readonly tls: TlsOptions | null) {
    super({ keepAlive: true })
  }

  async socket(): Promise<Duplex> {
    const { profile, dial } = this.options
    const { host, port, connectTimeoutMs } = profile
    const through = await dial?.()
    const name = isIP(host) ? {} : { servername: host }
    const socket = this.tls ? tlsConnect({ ...this.tls, ...name, ...(through ? { socket: through, host } : { host, port }) }) : (through ?? netConnect({ host, port }))
    if (through && !this.tls) return through
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => fail(Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' })), connectTimeoutMs)
      const fail = (error: Error): void => { clearTimeout(timer); socket.destroy(); reject(error) }
      socket.once('error', fail)
      socket.once('close', () => fail(Object.assign(new Error('Closed'), { code: 'ECONNRESET' })))
      socket.once(this.tls ? 'secureConnect' : 'connect', () => { clearTimeout(timer); socket.removeListener('error', fail); resolve() })
    })
    return socket
  }

  override createConnection(_options: unknown, done?: (error: Error | null, socket: Duplex) => void): undefined {
    this.socket().then((socket) => done?.(null, socket), (error: Error) => done?.(error, undefined as unknown as Duplex))
  }
}

async function openDoor(options: OpenOptions): Promise<{ door: Door; encrypted: boolean }> {
  const tls = await tlsOptions(options.profile)
  if (!tls) return { door: new Door(options, null), encrypted: false }
  const door = new Door(options, tls)
  try {
    ;(await door.socket()).destroy()
    return { door, encrypted: true }
  } catch (error) {
    // Something answered, but not in TLS.
    const plain = /^(?:ERR_SSL_|EPROTO$|ECONNRESET$)/.test((error as { code?: string }).code ?? '')
    if (!plain) throw error
    if (options.profile.tls.mode !== 'prefer') throw new DbError('This server does not support encrypted connections at this port. ClickHouse usually has them at port 8443.', { code: 'TLS_UNSUPPORTED' })
    return { door: new Door(options, null), encrypted: false }
  }
}

/** One session on a ClickHouse server, over HTTP. The server remembers its settings and temporary tables by its id. */
export class ClickhouseSession implements DbSession {
  private closed = false
  private readonly id = randomUUID()
  private database: string
  /** The readonly setting of this user. At 1 no other setting can be given along. */
  private level = 0
  private current: { id: string; stop: () => void } | null = null
  private cancelRequested = false
  private killing: Promise<void> | null = null

  private constructor(private readonly options: OpenOptions, private readonly door: Door, private readonly encrypted: boolean) {
    this.database = options.database
  }

  static async open(options: OpenOptions): Promise<ClickhouseSession> {
    const { door, encrypted } = await openDoor(options)
    const session = new ClickhouseSession(options, door, encrypted)
    try {
      session.level = 1
      const [row] = await session.read("SELECT getSetting('readonly')")
      session.level = Number(row?.[0] ?? 0)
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

  private async send(sql: string, { params = {}, id = randomUUID(), session = true }: Ask): Promise<Answer> {
    const { profile, secrets } = this.options
    const query = new URLSearchParams({ default_format: FORMAT, query_id: id, ...params })
    if (this.database) query.set('database', this.database)
    if (session) { query.set('session_id', this.id); query.set('session_timeout', '3600') }
    const user = profile.user || 'default'
    // Header values cannot hold every letter, but this form can.
    const authorization = `Basic ${Buffer.from(`${user}:${secrets.password ?? ''}`).toString('base64')}`
    return new Promise((resolve, reject) => {
      const host = profile.host.includes(':') ? `[${profile.host}]` : profile.host
      const req = request({ agent: this.door, method: 'POST', host: profile.host, port: profile.port, path: `/?${query}`, headers: { host: `${host}:${profile.port}`, authorization, 'content-type': 'text/plain; charset=UTF-8', 'user-agent': 'Storelight' } })
      req.on('error', reject)
      req.on('response', (response) => resolve({ response, stop: () => { response.on('error', () => {}); req.destroy() } }))
      req.end(sql)
    })
  }

  private settings(effect: string, readOnly: boolean): Record<string, string> {
    if (this.level === 1) return {}
    const { profile } = this.options
    const out: Record<string, string> = { output_format_json_quote_denormals: '1' }
    if (profile.statementTimeoutMs > 0) out['max_execution_time'] = String(Math.max(1, Math.round(profile.statementTimeoutMs / 1000)))
    if (this.level === 0 && (profile.readOnly || readOnly)) out['readonly'] = '2'
    else if (effect === 'write') {
      // Rows are written before the answer, so that it can say how many. Dates are taken in every usual form.
      out['async_insert'] = '0'
      out['date_time_input_format'] = 'best_effort'
    }
    // Otherwise the answer to a change could start before it is done.
    if (effect !== 'read') out['wait_end_of_query'] = '1'
    return out
  }

  /** Sends a statement and hands over its lines as they arrive. `onLine` can say that it has enough. */
  private async lines(sql: string, readOnly: boolean, onStart: (headers: IncomingHttpHeaders) => void, onLines: (lines: string[]) => Promise<void> | boolean | void): Promise<IncomingHttpHeaders> {
    const { effect, verb } = judge(sql, 'clickhouse')
    const params = this.settings(effect, readOnly)
    for (let tries = 0; ; tries++) {
      const id = randomUUID()
      const waiting = { id, stop: () => {} }
      this.current = waiting
      const { response, stop } = await this.send(sql, { params, id, session: verb !== 'USE' })
      waiting.stop = stop
      if (this.cancelRequested) stop()
      if (response.statusCode !== 200) {
        let text = ''
        response.setEncoding('utf8')
        for await (const part of response) text += part
        const error = readError(text, sql)
        // The query that was stopped before this one is still being cleaned up.
        if (error.info.code === LOCKED && tries < 40) { await new Promise((r) => setTimeout(r, 100)); continue }
        throw error
      }
      onStart(response.headers)
      const tag = response.headers['x-clickhouse-exception-tag']
      const json = response.headers['x-clickhouse-format'] === FORMAT
      // The server has said that all is well before a query fails half way, so the error comes after the rows.
      // It starts with a line break of its own kind, which JSON never has.
      const errorIn = (bytes: Buffer): number => {
        const at = json ? bytes.indexOf(13) : typeof tag === 'string' ? bytes.indexOf(`__exception__\r\n${tag}`) : -1
        return at < 0 && json ? bytes.indexOf('\nCode: ') : at
      }
      let rest: Buffer = Buffer.alloc(0)
      let failed: string | null = null
      try {
        for await (const part of response) {
          const chunk = part as Buffer
          if (failed !== null) { failed += chunk.toString(); continue }
          const all = rest.length ? Buffer.concat([rest, chunk]) : chunk
          // A line break inside a value is always escaped in JSON.
          const end = all.lastIndexOf(10) + 1
          const bad = errorIn(all)
          if (bad >= 0) { failed = all.subarray(bad).toString(); continue }
          rest = all.subarray(end)
          if (!end) continue
          const enough = await onLines(all.toString('utf8', 0, end - 1).split('\n'))
          if (enough) { stop(); break }
        }
      } catch (error) {
        // It also hangs up after an error.
        if (failed === null) throw error
      }
      if (failed === null && json && rest.toString('utf8', 0, 6) === 'Code: ') failed = rest.toString()
      if (failed !== null) {
        const from = failed.indexOf('Code: ')
        throw readError(failed.slice(from).replace(/\r?\n\d+ \w+\r\n__exception__[\s\S]*$/, ''), sql)
      }
      if (rest.length) await onLines([rest.toString()])
      return response.headers
    }
  }

  async execute(sql: string, { maxRows, readOnly = false }: ExecuteOptions): Promise<ResultSet[]> {
    this.begin()
    const started = performance.now()
    const set = emptyResult(sql)
    const { effect, verb } = judge(sql, 'clickhouse')
    let size = 0
    let head = 0
    let own = true
    let early = false
    try {
      const headers = await this.lines(sql, readOnly, (h) => {
        // The query can ask for another format, which is shown line by line.
        own = h['x-clickhouse-format'] === FORMAT
      }, (lines) => {
        for (const line of lines) {
          if (own && !line) continue
          if (!own && !set.columns.length) set.columns = [{ name: 'result', type: 'String', kind: 'text' }]
          if (own && head < 2) {
            const names = readRow(line)
            if (head++ === 0) set.columns = names.map((name) => ({ name: name!, type: '', kind: 'other' }))
            else set.columns = set.columns.map((c, i) => ({ ...c, type: names[i]!, kind: clickhouseKind(names[i]!) }))
            continue
          }
          if (set.rows.length >= maxRows || size > MAX_RESULT_CHARS) {
            set.truncated = true
            if (effect !== 'read') continue
            early = true
            return true
          }
          const cells = (own ? readRow(line) : [line]).map(clip)
          for (const cell of cells) size += cellSize(cell)
          set.rows.push(cells)
        }
        return false
      })
      const summary = headers['x-clickhouse-summary']
      if (!set.columns.length && verb === 'INSERT' && typeof summary === 'string') set.affected = Number((JSON.parse(summary) as { written_rows?: string }).written_rows ?? 0)
      this.followUse(sql)
    } catch (error) {
      if (!this.cancelRequested) throw error
      if (!set.columns.length) throw new DbError('Cancelled.', { code: 'CANCELLED' })
    } finally {
      if (early) void this.kill()
      await this.killing
      this.finish()
    }
    set.cancelled = this.cancelRequested
    set.durationMs = performance.now() - started
    return [set]
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    this.begin()
    const abort = (): void => void this.cancel()
    signal.addEventListener('abort', abort, { once: true })
    let columns: ResultColumn[] | null = null
    let names: string[] | null = null
    let own = true
    try {
      await this.lines(sql, false, (h) => { own = h['x-clickhouse-format'] === FORMAT }, async (lines) => {
        if (!own) throw new DbError('Leave out FORMAT, because the export has a format of its own.')
        const rows: Cell[][] = []
        for (const line of lines) {
          if (!line) continue
          const row = readRow(line)
          if (!names) { names = row as string[]; continue }
          if (!columns) {
            columns = names.map((name, i) => ({ name, type: row[i]!, kind: clickhouseKind(row[i]!) }))
            await sink.columns(columns)
            continue
          }
          rows.push(row)
        }
        if (rows.length) await sink.rows(rows)
      })
      signal.throwIfAborted()
      if (!columns) throw new DbError('Only statements that return rows can be exported.')
    } catch (error) {
      if (this.current) void this.kill()
      signal.throwIfAborted()
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
      await this.killing
      this.finish()
    }
  }

  async cancel(): Promise<void> {
    if (!this.current) return
    this.cancelRequested = true
    await this.kill()
  }

  private begin(): void {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    if (this.current) throw new DbError('This tab is already running a statement.', { code: 'BUSY' })
    this.current = { id: '', stop: () => {} }
    this.cancelRequested = false
    this.killing = null
  }

  private finish(): void {
    this.current = null
    this.killing = null
  }

  /** Hanging up does not stop a query, so the server is told as well. A user who may only read cannot do that. */
  private kill(): Promise<void> {
    this.killing ??= (async () => {
      const { id, stop } = this.current!
      stop()
      if (!id || this.level === 1) return
      try {
        const { response } = await this.send(`KILL QUERY WHERE query_id = ${literal(id, 'text', 'clickhouse')} ASYNC`, { session: false })
        response.resume()
      } catch { /* It ends by itself. */ }
    })()
    return this.killing
  }

  async useDatabase(name: string): Promise<void> {
    await this.execute(`USE ${quoteIdent(name, 'clickhouse')}`, { maxRows: 0 })
  }

  /** The database is named with every statement, and the server's own session stays out of it, because it could not leave a database that is gone. */
  private followUse(sql: string): void {
    const words = tokenize(sql, 'clickhouse').filter((t) => t.kind !== 'comment')
    const name = (at: number): string => {
      const t = words[at]
      return !t ? '' : t.kind === 'ident' ? t.text.slice(1, -1).replace(/\\(.)|``|""/gs, (all, escaped: string | undefined) => escaped ?? all[0]!) : t.text
    }
    const first = words[0]?.text.toUpperCase()
    if (first === 'USE') this.database = name(words[1]?.text.toUpperCase() === 'DATABASE' && words[2] ? 2 : 1)
    if (first === 'DROP' && words[1]?.text.toUpperCase() === 'DATABASE' && name(words[2]?.text.toUpperCase() === 'IF' ? 4 : 2) === this.database) this.database = ''
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.current?.stop()
    this.door.destroy()
  }

  private async read(sql: string): Promise<(string | null)[][]> {
    const [set] = await this.execute(sql, { maxRows: 500_000 })
    return (set?.rows ?? []) as (string | null)[][]
  }

  async serverInfo(): Promise<ServerInfo> {
    const [info] = await this.read('SELECT version(), currentDatabase()')
    const databases = (await this.read('SELECT name FROM system.databases')).map((r) => r[0]!)
    const system = new Set(['system', 'information_schema', 'INFORMATION_SCHEMA'])
    databases.sort((a, b) => Number(system.has(a)) - Number(system.has(b)) || a.localeCompare(b))
    return { version: info?.[0] ?? '', flavor: 'ClickHouse', encrypted: this.encrypted, database: info?.[1] ?? '', databases, schemas: databases, atomic: false }
  }

  async listObjects(schema: string): Promise<DbObject[]> {
    const rows = await this.read(
      `SELECT name, engine, total_rows, total_bytes FROM system.tables WHERE database = ${literal(schema, 'text', 'clickhouse')} AND NOT is_temporary AND NOT startsWith(name, '.inner') ORDER BY name`,
    )
    return rows.map(([name, engine, count, size]): DbObject => {
      const kind = kindOf(engine!)
      return { name: name!, kind, rowEstimate: kind === 'view' || count == null ? null : Number(count), sizeBytes: kind === 'view' || size == null ? null : Number(size) }
    })
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const s = literal(schema, 'text', 'clickhouse')
    const t = literal(table, 'text', 'clickhouse')
    const [about] = await this.read(`SELECT engine, sorting_key, primary_key FROM system.tables WHERE database = ${s} AND name = ${t}`)
    if (!about) throw new DbError(`${schema}.${table} no longer exists.`, { code: 'NOT_FOUND' })
    const [engine, sorting, primary] = (about as string[]).map((v, i) => (i && splitList(v).length === 1 ? v.replace(/^\(([^()]*)\)$/, '$1') : v))
    const found = await this.read(
      `SELECT name, type, default_kind, default_expression, comment, is_in_primary_key, is_in_sorting_key FROM system.columns WHERE database = ${s} AND table = ${t} ORDER BY position`,
    )
    const skipping = await this.read(`SELECT name, expr, type_full FROM system.data_skipping_indices WHERE database = ${s} AND table = ${t} ORDER BY name`)
    const kind = kindOf(engine!)
    const names = new Set(found.map((c) => c[0]!))
    const sorted = sorting ? splitList(sorting).map((part) => (part.startsWith('`') ? part.slice(1, -1).replace(/\\(.)/gs, '$1') : part)) : []
    const detail: TableDetail = {
      schema, name: table, kind,
      columns: found.map(([name, type, how, expression, comment, key]) => ({
        name: name!, type: type!, kind: clickhouseKind(type!), nullable: /^(?:LowCardinality\()?Nullable\(/.test(type!), default: how === 'DEFAULT' && expression ? expression : null,
        primaryKey: key === '1', generated: how === 'MATERIALIZED' || how === 'ALIAS', autoIncrement: false, comment: comment ?? '',
      })),
      indexes: [
        ...(sorting ? [{ name: 'Sorting key', columns: splitList(sorting), unique: false, primary: true, method: engine! }] : []),
        ...(primary && primary !== sorting ? [{ name: 'Primary key', columns: splitList(primary), unique: false, primary: true, method: engine! }] : []),
        ...skipping.map(([name, expression, type]) => ({ name: name!, columns: splitList(expression!), unique: false, primary: false, method: type! })),
      ],
      foreignKeys: [], referencedBy: [],
      // The primary key of ClickHouse does not have to be unique, so nothing identifies one row.
      rowKey: [],
    }
    // Reading in the order that the rows are stored in costs nothing, but in part of it or in another order the whole table would be sorted.
    if (sorted.length && sorted.every((n) => names.has(n))) detail.pageOrder = sorted
    return detail
  }

  diagram(): Promise<Diagram> {
    return Promise.reject(new DbError('ClickHouse tables have no foreign keys to draw.'))
  }

  async columnNames(schema: string): Promise<Record<string, string[]>> {
    const rows = await this.read(`SELECT table, name FROM system.columns WHERE database = ${literal(schema, 'text', 'clickhouse')} AND NOT startsWith(table, '.inner') ORDER BY table, position`)
    const out: Record<string, string[]> = Object.create(null)
    for (const [table, column] of rows) (out[table!] ??= []).push(column!)
    return { ...out }
  }

  async definition(schema: string, object: { name: string; kind: ObjectKind }): Promise<string> {
    const [row] = await this.read(`SHOW CREATE TABLE ${qualified(schema, object.name, 'clickhouse')}`)
    if (!row?.[0]) throw new DbError('Your account is not allowed to see this definition.')
    return row[0]
  }

  async processes(): Promise<ServerProcess[]> {
    // The query that asks is not of interest.
    const rows = await this.read(
      `SELECT query_id, user, replaceRegexpOne(toString(address), '^::ffff:', ''), current_database, if(client_name = '', http_user_agent, client_name), floor(elapsed), left(query, 20000), read_rows, formatReadableSize(memory_usage)
       FROM system.processes WHERE is_initial_query AND query_id != queryID() ORDER BY elapsed DESC`,
    )
    return rows.map((r) => r.map((v) => v ?? '')).map(([id, user, from, database, app, seconds, sql, read, memory]): ServerProcess => ({
      id: id!, user: user!, from: from!, database: database!, app: app!, state: 'running', detail: `${Number(read).toLocaleString('en')} rows read, ${memory} of memory`, seconds: Number(seconds), sql: sql!, blockedBy: [],
    }))
  }

  async stopProcess(now: ServerProcess): Promise<void> {
    await this.execute(`KILL QUERY WHERE query_id = ${literal(now.id, 'text', 'clickhouse')} ASYNC`, { maxRows: 100 })
  }
}

const kindOf = (engine: string): ObjectKind => (engine === 'MaterializedView' ? 'materialized view' : /View$/.test(engine) ? 'view' : 'table')

/** Splits at commas that are not inside brackets or quotes. */
function splitList(text: string): string[] {
  const out: string[] = []
  let from = 0
  for (const t of tokenize(text, 'clickhouse')) if (t.text === ',' && t.depth === 0) { out.push(text.slice(from, t.start).trim()); from = t.end }
  out.push(text.slice(from).trim())
  return out.filter(Boolean)
}
