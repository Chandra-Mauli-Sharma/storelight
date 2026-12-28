import { request as httpRequest, type IncomingMessage } from 'node:http'
import type { Readable } from 'node:stream'
import { createGunzip } from 'node:zlib'
import { remoteOf, serviceName, type RemoteSqlite } from '../shared/remoteSqlite'
import { judge } from '../shared/sql'
import type { OpenOptions } from './driver'
import { DbError } from './errors'
import { openDoor, send, type Door } from './http'
import type { SqliteProcess } from './sqlite'
import type { HostColumn, HostReply, HostRequest, HostResult } from './sqliteHost'

type Dict = Record<string, unknown>
type Row = (string | null)[]
const dict = (value: unknown): Dict => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Dict) : {})
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const text = (value: unknown): string => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value))
const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString('hex').toUpperCase()}`

/** Fails in the server when the statement before it did not reach one row, so that nothing of a batch is kept. */
const ONE_ROW = 'SELECT CASE WHEN changes() = 1 THEN 1 ELSE abs(-9223372036854775808) END'

const empty = { columns: [] as HostColumn[], rows: [] as Row[], truncated: false, changes: '0', lastId: '0' }

/** Works like the process that SQLite runs in, for a database that is asked over the web. */
export class RemoteProcess implements SqliteProcess {
  private listener: (reply: HostReply) => void = () => {}
  private readonly stopping = new AbortController()
  private doors = new Map<string, Promise<Door>>()
  /** Names the open connection inside a libSQL server, which holds a transaction. Without one, each request stands alone. */
  private baton: string | null = null
  private base: RemoteSqlite
  inTransaction = false
  private reading: { rows: AsyncIterator<Row>; ahead: Row | null } | null = null

  constructor(private readonly options: OpenOptions, private readonly remote: RemoteSqlite) { this.base = remote }

  onMessage(listener: (reply: HostReply) => void): void { this.listener = listener }
  /** It never goes by itself. Each request says when the server cannot be reached. */
  onExit(): void {}
  kill(): void {
    this.stopping.abort(new DbError('Cancelled.', { code: 'CANCELLED' }))
    const { baton, base } = this
    this.baton = null
    const doors = [...this.doors.values()]
    const shut = (): void => { for (const door of doors) void door.then((d) => d.destroy(), () => {}) }
    if (!baton) return shut()
    // Lets go of the locks now, and not when the server has waited long enough.
    void this.post(base, '/v3/pipeline', { baton, requests: [{ type: 'close' }] }, AbortSignal.timeout(3000)).catch(() => {}).finally(shut)
  }

  send(request: HostRequest): void {
    this.handle(request).then(
      (result) => this.listener({ id: request.id, result: { ...result, inTransaction: this.inTransaction } }),
      (error: unknown) => this.listener({ id: request.id, error: error as Error }),
    )
  }

  private async handle(request: HostRequest): Promise<Omit<HostResult, 'inTransaction'>> {
    if (request.op === 'open') return empty
    if (request.op === 'next') return this.next(request.count)
    const { effect, verb } = judge(request.sql, 'sqlite')
    if (this.options.profile.readOnly && effect !== 'read' && effect !== 'transaction') throw new DbError('This connection is read-only.', { code: 'READ_ONLY' })
    const rows = effect === 'read' && ['SELECT', 'WITH', 'VALUES'].includes(verb)
    if (request.op === 'start') {
      const { columns, rows: all } = this.remote.kind === 'd1' ? await this.askD1(request.sql).then(([set]) => ({ columns: set!.columns, rows: later(set!.rows) })) : await this.cursor(request.sql)
      if (!columns.length) throw new DbError('Only statements that return rows can be exported.')
      this.reading = { rows: all[Symbol.asyncIterator](), ahead: null }
      return { ...empty, columns }
    }
    const { sql, maxRows, maxChars } = request
    if (this.remote.kind === 'd1') {
      const set = await this.askLimited(sql, rows ? maxRows : null)
      return cut(set, maxRows, maxChars)
    }
    // In a transaction the answer is read whole, because one that is left half way ends the transaction.
    if (!rows || this.baton) return cut(await this.execute(sql, effect === 'transaction' || /^\s*pragma\b[^;]*=/i.test(sql)), maxRows, maxChars)
    const { columns, rows: all, stop } = await this.cursor(sql)
    const out: Row[] = []
    let size = 0
    for await (const row of all) {
      if (out.length >= maxRows || size > maxChars) { stop(); return finish({ ...empty, columns, rows: out, truncated: true, changes: String(out.length) }) }
      out.push(row)
      size += row.reduce((sum, v) => sum + (v?.length ?? 4), 0)
    }
    return finish({ ...empty, columns, rows: out, changes: String(out.length) })
  }

  /** The first row that is over the count says that there are more, and is kept for the next time. */
  private async next(count: number): Promise<Omit<HostResult, 'inTransaction'>> {
    const { reading } = this
    const rows: Row[] = reading!.ahead ? [reading!.ahead] : []
    reading!.ahead = null
    for (;;) {
      const next = await reading!.rows.next()
      if (next.done) return { ...empty, rows }
      if (rows.length >= count) { reading!.ahead = next.value; return { ...empty, rows, truncated: true } }
      rows.push(next.value)
    }
  }

  private door({ host, port, encrypted }: RemoteSqlite): Promise<Door> {
    const key = `${encrypted} ${host}:${port}`
    const profile = { ...this.options.profile, host, port, tls: { mode: encrypted ? 'verify' as const : 'disable' as const, caPath: '', certPath: '', keyPath: '' } }
    const door = this.doors.get(key) ?? openDoor({ ...this.options, profile }, 'Write http:// in front of the address if your server has no encryption.').then((d) => d.door)
    this.doors.set(key, door)
    door.catch(() => this.doors.delete(key))
    return door
  }
  private headers({ host, port, encrypted }: RemoteSqlite): Record<string, string> {
    const { password } = this.options.secrets
    const name = host.includes(':') ? `[${host}]` : host
    return { host: port === (encrypted ? 443 : 80) ? name : `${name}:${port}`, 'accept-encoding': 'gzip', 'content-type': 'application/json', ...(password ? { authorization: `Bearer ${password}` } : {}) }
  }
  private async post(to: RemoteSqlite, path: string, body: unknown, signal = this.stopping.signal): Promise<Dict> {
    const { status, answer } = await send(await this.door(to), { method: 'POST', host: to.host, port: to.port, path: `${to.path}${path}`, headers: this.headers(to), body: JSON.stringify(body) }, signal)
    return this.read(status, answer)
  }
  /** Reads an answer, or says what is wrong in words that name the service. */
  private read(status: number, answer: string): Dict {
    let found: Dict = {}
    try { found = dict(JSON.parse(answer)) } catch { /* Said below. */ }
    const name = serviceName(this.remote)
    const first = dict(list(found['errors'])[0])
    const message = (text(found['message']) || text(found['error']) || text(first['message']) || (/^\s*</.test(answer) ? '' : answer.trim().slice(0, 300))).trim()
    const said = message ? ` It says: ${message}` : ''
    if (status === 401 || status === 403 || Number(first['code']) === 10000) {
      throw new DbError(this.options.secrets.password ? `${name} did not accept this token.${this.remote.kind === 'd1' ? ' It needs the permission D1 Edit, or D1 Read for reading only.' : ''}${said}` : `${name} asks for a token.${said}`, { code: 'AUTHENTICATION_FAILED' })
    }
    if (status >= 200 && status < 300 && found['success'] !== false && Object.keys(found).length) return found
    if (status === 404 && !first['message']) throw new DbError(`There is no database at this address.${said}`, { code: 'NO_DATABASE' })
    if (status >= 200 && status < 300 && !message) throw new DbError(`What answers at ${this.remote.host} is not ${this.remote.kind === 'd1' ? 'Cloudflare D1' : 'a libSQL server'}.`, { code: 'NOT_SQLITE' })
    throw sqlError(message || `${name} answered with the status ${status}.`, text(found['code']))
  }

  // libSQL, which speaks Hrana: https://github.com/tursodatabase/libsql/blob/main/docs/HRANA_3_SPEC.md

  /** Keeps what the server says about the open connection. */
  private follow(found: Dict): void {
    this.baton = text(found['baton']) || null
    const base = text(found['base_url'])
    if (base) this.base = remoteOf(base) ?? this.base
    if (!this.baton) this.base = this.remote
  }
  private lostStream(): DbError {
    this.baton = null
    this.base = this.remote
    this.inTransaction = false
    return new DbError(`${serviceName(this.remote)} ended this transaction, because it stayed open for too long. Nothing of it was saved.`, { code: 'TRANSACTION_ENDED' })
  }

  private async execute(sql: string, keep: boolean, again = false): Promise<Omit<HostResult, 'inTransaction'>> {
    const { baton, inTransaction } = this
    const open = baton !== null || keep
    const requests = [{ type: 'execute', stmt: { sql } }, ...(open ? [{ type: 'get_autocommit' }] : [{ type: 'close' }])]
    let found: Dict
    try {
      found = await this.post(this.base, '/v3/pipeline', { baton, requests })
    } catch (error) {
      const gone = baton !== null && error instanceof DbError && /stream|baton/i.test(`${error.info.code ?? ''} ${error.message}`)
      if (!gone) throw error
      const lost = this.lostStream()
      if (inTransaction) throw lost
      return this.execute(sql, keep)
    }
    this.follow(found)
    const [done, state] = list(found['results']).map(dict)
    if (open) {
      const committed = dict(dict(state?.['response'])['result'] ?? state?.['response'])['is_autocommit']
      this.inTransaction = committed === false
      // Whatever a PRAGMA set stays until the next transaction has ended.
      if (committed !== false && (inTransaction || !keep)) await this.release()
    }
    const problem = dict(done?.['error'])
    if (done?.['type'] !== 'ok') {
      if (/stream.*(?:expired|closed)|expired|STREAM_/i.test(`${text(problem['code'])} ${text(problem['message'])}`)) {
        const lost = this.lostStream()
        if (inTransaction || again) throw lost
        return this.execute(sql, keep, true)
      }
      throw sqlError(text(problem['message']) || 'The server gave no answer.', text(problem['code']), sql)
    }
    const result = dict(dict(done['response'])['result'])
    const rows = list(result['rows']).map(rowOf)
    return finish({ ...empty, columns: columnsOf(result['cols']), rows, changes: text(result['affected_row_count']) || '0', lastId: text(result['last_insert_rowid']) || '0' })
  }
  private async release(): Promise<void> {
    const { baton, base } = this
    this.baton = null
    this.base = this.remote
    if (baton) await this.post(base, '/v3/pipeline', { baton, requests: [{ type: 'close' }] }).catch(() => {})
  }

  /** Reads row by row, so that a large answer can be left when there is enough of it. */
  private async cursor(sql: string): Promise<{ columns: HostColumn[]; rows: AsyncIterable<Row>; stop: () => void }> {
    const to = this.base
    const door = await this.door(to)
    const { signal } = this.stopping
    signal.throwIfAborted()
    const body = JSON.stringify({ baton: this.baton, batch: { steps: [{ stmt: { sql } }] } })
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = httpRequest({ method: 'POST', host: to.host, port: to.port, path: `${to.path}/v3/cursor`, agent: door, headers: { 'user-agent': 'Storelight', ...this.headers(to), 'content-length': Buffer.byteLength(body) } }, resolve)
      signal.addEventListener('abort', () => req.destroy(signal.reason as Error), { once: true })
      req.on('error', reject)
      req.end(body)
    })
    const failed = (error: Error): Error => (signal.aborted ? (signal.reason as Error) : error)
    const plain: Readable = response.headers['content-encoding'] === 'gzip' ? response.pipe(createGunzip()) : response
    if (plain !== response) response.on('error', (error) => plain.destroy(error))
    if (response.statusCode !== 200) {
      let answer = ''
      for await (const part of plain) if (answer.length < 10_000) answer += String(part)
      try { this.read(response.statusCode ?? 0, answer) } catch (error) {
        if (this.inTransaction && /stream|baton/i.test((error as Error).message)) throw this.lostStream()
        throw error
      }
    }
    const lines = linesOf(plain)[Symbol.asyncIterator]()
    const line = async (): Promise<Dict | null> => {
      try {
        const { value, done } = await lines.next()
        return done ? null : dict(JSON.parse(value as string))
      } catch (error) { throw failed(error as Error) }
    }
    const entry = async (): Promise<Dict | null> => {
      const next = await line()
      const type = next?.['type']
      if (type === 'step_error' || type === 'error') {
        const problem = dict(next!['error'])
        throw sqlError(text(problem['message']), text(problem['code']), sql)
      }
      return next
    }
    const first = await line()
    if (first) { const before = this.baton; this.follow(first); if (!before && !this.inTransaction) this.baton = null }
    const begin = await entry()
    const columns = columnsOf(begin?.['cols'])
    const rows = async function* (): AsyncGenerator<Row> {
      for (;;) {
        const next = await entry()
        if (!next) throw new DbError('The server stopped in the middle of its answer.', { code: 'CONNECTION_LOST' })
        if (next['type'] === 'step_end') return void plain.resume()
        if (next['type'] === 'row') yield rowOf(next['row'])
      }
    }
    return { columns, rows: rows(), stop: () => { response.destroy(); plain.destroy() } }
  }

  // Cloudflare D1. It has no transaction that stays open, but it saves the statements of one request together.

  private async askD1(sql: string | string[]): Promise<Omit<HostResult, 'inTransaction'>[]> {
    const { account, database } = this.remote
    const body = typeof sql === 'string' ? { sql } : { batch: sql.map((one) => ({ sql: one })) }
    const found = await this.post(this.remote, `/client/v4/accounts/${account}/d1/database/${database}/raw`, body)
    const sets = list(found['result']).map((one) => {
      const { results, meta } = dict(one)
      const { columns, rows } = dict(results)
      const { changes, last_row_id: lastId } = dict(meta)
      return finish({ ...empty, columns: list(columns).map((name) => ({ name: text(name), type: null, numeric: true })), rows: list(rows).map((row) => list(row).map(plainText)), changes: text(changes) || '0', lastId: text(lastId) || '0' })
    })
    return sets.length ? sets : [empty]
  }
  /** D1 sends every row at once and charges by the row, so it is asked for no more than is shown. */
  private async askLimited(sql: string, maxRows: number | null): Promise<Omit<HostResult, 'inTransaction'>> {
    if (maxRows !== null && maxRows < 100_000 && !/\blimit\s+\d+(?:\s+offset\s+\d+)?\s*;?\s*$/i.test(sql)) {
      try { return (await this.askD1(`${sql.replace(/;\s*$/, '')}\nLIMIT ${maxRows + 1}`))[0]! } catch (error) {
        // It says itself how many it wants, or ends in a way that takes no limit.
        if (!(error instanceof DbError) || !/syntax error|incomplete input|LIMIT/i.test(error.message)) throw error
      }
    }
    return (await this.askD1(sql))[0]!
  }
  /** Saves all of these or none. With `one`, each has to reach exactly one row. */
  async batch(statements: string[], one: boolean): Promise<void> {
    if (this.options.profile.readOnly) throw new DbError('This connection is read-only.', { code: 'READ_ONLY' })
    try {
      await this.askD1(one ? statements.flatMap((sql) => [sql, ONE_ROW]) : statements)
    } catch (error) {
      if (one && error instanceof DbError && /integer overflow/i.test(error.message)) throw new DbError('A row was changed or deleted by someone else since you loaded it. Nothing was saved. Refresh and try again.', { code: 'ROW_CONFLICT' })
      throw error
    }
  }
}

function sqlError(message: string, code = '', sql = ''): DbError {
  const plain = message.replace(/^(?:D1_ERROR|SQLite(?: input)? error|SQL (?:input|string) (?:error|could not be parsed)|error):\s*/i, '').replace(/:\s*SQLITE_\w+$/, '').trim()
  if (/SQLITE_BUSY|database is locked/i.test(`${code} ${plain}`)) return new DbError('Another connection is writing to this database. Try again when it has finished.', { code: 'SQLITE_BUSY' })
  if (/\b(?:ADD|DROP)\s+CONSTRAINT\b/i.test(sql) && /syntax error/i.test(plain)) return new DbError('This server has an older SQLite, which takes a check only when a table is created.', { code: 'NOT_SUPPORTED', detail: plain })
  return new DbError(plain || message, code.startsWith('SQLITE_') ? { code } : {})
}

/** A column with no declared type is a number when all of its values are. The marks were left by the values. */
function finish(result: Omit<HostResult, 'inTransaction'>): Omit<HostResult, 'inTransaction'> {
  return { ...result, columns: result.columns.map((c, i) => ({ ...c, numeric: result.rows.every((r) => r[i] === null || /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(r[i]!)) })) }
}
function cut(result: Omit<HostResult, 'inTransaction'>, maxRows: number, maxChars: number): Omit<HostResult, 'inTransaction'> {
  let size = 0
  let count = 0
  for (const row of result.rows) {
    if (count >= maxRows || size > maxChars) return { ...result, rows: result.rows.slice(0, count), truncated: true }
    size += row.reduce((sum, v) => sum + (v?.length ?? 4), 0)
    count++
  }
  return result
}

const columnsOf = (cols: unknown): HostColumn[] => list(cols).map((c) => ({ name: text(dict(c)['name']), type: text(dict(c)['decltype']) || null, numeric: true }))
const real = (value: number): string => (Number.isInteger(value) && Math.abs(value) < 1e21 ? `${value}.0` : String(value))
const rowOf = (row: unknown): Row => list(row).map((cell) => {
  const { type, value, base64 } = dict(cell)
  if (type === 'null' || type === undefined) return null
  if (type === 'blob') return hex(Buffer.from(text(base64), 'base64'))
  return type === 'float' ? (typeof value === 'number' ? real(value) : text(value)) : text(value)
})
/** D1 writes values as plain JSON, and binary ones as a list of bytes. */
const plainText = (value: unknown): string | null => (value === null || value === undefined ? null : Array.isArray(value) ? hex(Uint8Array.from(value as number[])) : String(value))

async function* later(rows: Row[]): AsyncGenerator<Row> { yield* rows }
async function* linesOf(source: Readable): AsyncGenerator<string> {
  let rest = ''
  source.setEncoding('utf8')
  for await (const part of source) {
    const lines = (rest + String(part)).split('\n')
    rest = lines.pop()!
    for (const line of lines) if (line.trim()) yield line
  }
  if (rest.trim()) yield rest
}
