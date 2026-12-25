import { isUtf8 } from 'node:buffer'
import type { AddressInfo, Server } from 'node:net'
import { createClient, RESP_TYPES } from '@redis/client'
import type { Diagram } from '../shared/diagram'
import { ALL_KEYS, fieldColumn, groupKeys, inPattern, isHashTable, parseRedis, redisColumns, redisObjection, redisText, redisWord, RedisSyntaxError, type RedisValue } from '../shared/redis'
import { isClipped, type BrowseRequest, type Cell, type ColumnFilter, type ConnectionProfile, type DbObject, type ResultColumn, type ResultSet, type RowChange, type ServerInfo, type ServerProcess, type TableColumn, type TableDetail } from '../shared/types'
import { cellSize, clip, emptyResult, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { answersPlain, openDoor } from './door'
import { DbError } from './errors'
import { tlsOptions } from './tls'

/** How many keys are asked for in one step. The server looks at these without a pause. */
const STEP = 2000
/** How many keys are looked at to find the groups of a database. */
const SAMPLE = 50_000
/** How many keys of a group can be paged through, and how many can be sorted or filtered by what they hold. */
const MOST_KEYS = 200_000
const MOST_READ = 10_000
const MOST_GROUPS = 300
/** A list, set or hash with more parts than this is shown in part and cannot be edited. */
const MOST_PARTS = 1000
const MOST_CHARS = 256 * 1024
/** More fields than this, and hashes are not things of the same kind. */
const MOST_FIELDS = 60

type Reply = Buffer | string | null | Reply[] | Map<Reply, Reply> | Error
type Client = ReturnType<typeof connectOptions>

function connectOptions(options: Parameters<typeof createClient>[0]) { return createClient(options) }

const MAPPING = {
  [RESP_TYPES.BLOB_STRING]: Buffer, [RESP_TYPES.SIMPLE_STRING]: String, [RESP_TYPES.VERBATIM_STRING]: String, [RESP_TYPES.MAP]: Map, [RESP_TYPES.SET]: Array,
  // As text, so that no digit is lost.
  [RESP_TYPES.NUMBER]: String, [RESP_TYPES.BIG_NUMBER]: String, [RESP_TYPES.DOUBLE]: String,
}

const numberOf = (database: string): number => {
  const found = /^(?:db)?(\d{1,6})$/i.exec(database.trim() || '0')
  if (!found) throw new DbError(`Redis databases are numbers, so ${database} is not one.`, { code: 'NO_DATABASE' })
  return Number(found[1])
}
export const redisDatabase = (database: string): string => (database.trim() ? `db${numberOf(database)}` : '')

function friendly(error: unknown): Error {
  if (error instanceof DbError) return error
  if (error instanceof RedisSyntaxError) return new DbError(error.message, { code: 'SYNTAX', position: error.position })
  if (!(error instanceof Error)) return new Error(String(error))
  const code = /^([A-Z][A-Z0-9]{2,})\b/.exec(error.message)?.[1]
  if (code === 'NOAUTH' || /called without any password configured/.test(error.message)) {
    return code === 'NOAUTH' ? new DbError('This server needs a password.', { code }) : new DbError('This server has no password, so leave the password empty.', { code: 'NO_PASSWORD' })
  }
  if (code === 'WRONGPASS' || /invalid password/i.test(error.message)) return new DbError('The user name or password is wrong. Leave the user empty when the server only has a password.', { code: 'WRONGPASS' })
  if (code === 'WRONGTYPE') return new DbError('This command does not fit the type of that key. TYPE shows what it holds.', { code })
  if (code === 'MOVED' || code === 'ASK') return new DbError(`This key is on another server of the cluster, ${error.message.split(' ').at(-1)}. Storelight talks to one server at a time, so connect to that one.`, { code })
  if (code === 'NOPERM') return new DbError(`This user is not allowed to do that. ${error.message.replace(/^NOPERM\s*/, '')}`, { code })
  if (code === 'READONLY') return new DbError('This server is a replica, so it only takes reads. Connect to the primary to change something.', { code })
  if (/^(?:Socket closed unexpectedly|The client is closed|Disconnects client)/i.test(error.message)) return new DbError('The connection was closed.', { code: 'CONNECTION_LOST' })
  if (/^Connection timeout$/i.test(error.message)) return new DbError('The server did not answer in time. It may be behind a VPN or a firewall.', { code: 'ETIMEDOUT' })
  return code && !(error as { code?: unknown }).code ? new DbError(error.message, { code }) : error
}

/** For what a user with few rights can do without: another answer when the server does not allow this one. */
const ifAllowed = <T, U>(asked: Promise<T>, otherwise: U): Promise<T | U> => asked.catch((error: unknown) => { if (/^NOPERM/.test((error as Error).message)) return otherwise; throw error })

/** Text as it is, and anything else in the escapes that redis-cli uses. */
const textOf = (value: Reply | undefined): string => (Buffer.isBuffer(value) ? (isUtf8(value) ? value.toString() : [...value.subarray(0, 2000)].map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : `\\x${b.toString(16).padStart(2, '0')}`)).join('')) : value === null || value === undefined ? '' : String(value))
const readable = (value: Reply): boolean => !Buffer.isBuffer(value) || isUtf8(value)
/** Pairs come as a map from new servers, as a list of pairs for scores, and flat from old servers. */
function pairsOf(reply: Reply): [Reply, Reply][] {
  if (reply instanceof Map) return [...reply]
  if (!Array.isArray(reply)) return []
  if (reply.every((r) => Array.isArray(r) && r.length === 2)) return reply as [Reply, Reply][]
  return Array.from({ length: Math.floor(reply.length / 2) }, (_, i) => [reply[i * 2]!, reply[i * 2 + 1]!])
}
/** Something that can be written as JSON. */
function plain(reply: Reply): unknown {
  if (reply instanceof Map) return Object.fromEntries([...reply].map(([k, v]) => [textOf(k), plain(v)]))
  if (Array.isArray(reply)) return reply.map(plain)
  return reply === null ? null : reply instanceof Error ? reply.message : textOf(reply)
}
const cellOf = (reply: Reply): Cell => (reply === null ? null : reply instanceof Map || Array.isArray(reply) ? clip(JSON.stringify(plain(reply))) : Buffer.isBuffer(reply) && !isUtf8(reply) ? { preview: textOf(reply), bytes: reply.length } : clip(textOf(reply)))

const COLLATOR = new Intl.Collator('en', { numeric: true })
const byName = (a: string, b: string): number => COLLATOR.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0)

/** Whether a cell passes a filter. The server cannot do this by itself. */
export function passes(cell: Cell | undefined, filter: ColumnFilter, numeric: boolean): boolean {
  const value = cell === null || cell === undefined ? null : isClipped(cell) ? cell.preview : cell
  if (filter.op === 'is null') return value === null
  if (filter.op === 'is not null') return value !== null
  if (value === null) return false
  const wanted = filter.value
  const compare = (to: string): number => (numeric || (value.trim() !== '' && to.trim() !== '' && !Number.isNaN(Number(value)) && !Number.isNaN(Number(to))) ? Number(value) - Number(to) : value < to ? -1 : value > to ? 1 : 0)
  switch (filter.op) {
    case 'contains': return value.toLowerCase().includes(wanted.toLowerCase())
    case 'starts with': return value.toLowerCase().startsWith(wanted.toLowerCase())
    case 'in': return wanted.split(',').map((v) => v.trim()).filter(Boolean).some((v) => value === v || compare(v) === 0)
    case '=': return value === wanted || (numeric && compare(wanted) === 0)
    case '!=': return value !== wanted
    case '<': return compare(wanted) < 0
    case '<=': return compare(wanted) <= 0
    case '>': return compare(wanted) > 0
    case '>=': return compare(wanted) >= 0
  }
}

export interface KeyPage { columns: TableColumn[]; rows: Cell[][]; hasMore: boolean; durationMs: number; note?: string }
interface KeyRow { type: string; ttl: string | null; value: Cell; fields: Map<string, Cell> | null }

export class RedisSession implements DbSession {
  private closed = false
  private running: AbortController | null = null
  /** Set while there are pauses between commands, in which a stop is noticed without closing the connection. */
  private stepping = false
  private queueing = false

  private constructor(private readonly client: Client, private readonly profile: ConnectionProfile, private database: number, private readonly encrypted: boolean, private readonly door: Server | null) {
    client.on('error', () => { this.closed = true })
    client.on('end', () => { this.closed = true })
  }

  static async open({ profile, secrets, database, dial }: OpenOptions): Promise<RedisSession> {
    const number = numberOf(database || profile.database)
    const tls = await tlsOptions(profile)
    const door = dial ? await openDoor(dial) : null
    const at = door ? { host: '127.0.0.1', port: (door.address() as AddressInfo).port } : { host: profile.host.replace(/^\[|\]$/g, ''), port: profile.port }
    let client: Client | null = null
    let encrypted = false
    try {
      encrypted = tls !== null && (profile.tls.mode !== 'prefer' || !(await answersPlain(at.host, at.port, Math.min(profile.connectTimeoutMs, 4000))))
      const connect = async (RESP: 2 | 3): Promise<Client> => {
        let failed: unknown
        client = connectOptions({
          RESP: RESP as 3, disableOfflineQueue: true, maintNotifications: 'disabled', disableClientInfo: true, name: 'Storelight', database: number,
          ...(profile.user ? { username: profile.user } : {}), ...(secrets.password ? { password: secrets.password } : {}),
          socket: { ...at, connectTimeout: profile.connectTimeoutMs, reconnectStrategy: false, ...(encrypted ? { ...tls, tls: true as const, ...(/^[\d.]+$|:/.test(profile.host) ? {} : { servername: profile.host }) } : {}) },
        })
        client.on('error', (error) => { failed ??= error })
        try { return await client.connect() as Client } catch (error) { client.destroy(); throw failed ?? error }
      }
      const own = await connect(3).catch((error: Error) => {
        // Servers before version 6 only know the old way to talk.
        if (/unknown command|NOPROTO/i.test(error.message)) return connect(2)
        throw error
      })
      const session = new RedisSession(own, profile, number, encrypted, door)
      // Without a password this is the first command that is refused. A user who may not even ask this is still signed in.
      await ifAllowed(session.send('PING'), null)
      return session
    } catch (error) {
      try { (client as Client | null)?.destroy() } catch { /* It was closed already. */ }
      door?.close()
      const reason = friendly(error)
      if (!encrypted && reason instanceof DbError && reason.info.code === 'CONNECTION_LOST') throw new DbError('The server closed the connection. It may only accept encrypted ones, which you can turn on under Encryption and timeouts.', { code: 'CONNECTION_LOST' })
      throw reason
    }
  }

  get alive(): boolean { return !this.closed }
  get inTransaction(): boolean { return this.queueing }
  readonly transactionFailed = false

  private async send(...command: string[]): Promise<Reply> {
    if (this.closed) throw new DbError('The connection was closed.', { code: 'CONNECTION_LOST' })
    return this.client.sendCommand(command, { typeMapping: MAPPING } as never) as unknown as Promise<Reply>
  }

  /** Runs one piece of work at a time, and gives up on it when it is stopped. */
  private async work<T>(stepping: boolean, job: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.closed) throw new DbError('The connection was closed.', { code: 'CONNECTION_LOST' })
    if (this.running) throw new DbError('This tab is already running a command.', { code: 'BUSY' })
    const running = (this.running = new AbortController())
    this.stepping = stepping
    const limit = this.profile.statementTimeoutMs
    const late = limit > 0 ? setTimeout(() => this.stop(new DbError(`Stopped after ${limit / 1000} seconds, the limit set for this connection.`, { code: 'TIMEOUT' })), limit) : null
    try {
      const stopped = new Promise<never>((_, reject) => running.signal.addEventListener('abort', () => reject(running.signal.reason as Error), { once: true }))
      stopped.catch(() => {})
      const done = job(running.signal)
      done.catch(() => {})
      return await Promise.race([done, stopped])
    } catch (error) {
      throw friendly(running.signal.aborted ? running.signal.reason : error)
    } finally {
      if (late) clearTimeout(late)
      this.running = null
    }
  }

  private stop(reason: DbError): void {
    if (!this.running) return
    this.running.abort(reason)
    // The server cannot be told to stop one command, so the connection goes. The next command opens a new one.
    if (!this.stepping) this.end()
  }
  private end(): void {
    this.closed = true
    try { this.client.destroy() } catch { /* It was closed already. */ }
    this.door?.close()
  }

  async execute(sql: string, { maxRows }: ExecuteOptions): Promise<ResultSet[]> {
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      if (sql !== 'BEGIN' && this.queueing) return this.execute(sql === 'COMMIT' ? 'EXEC' : 'DISCARD', { maxRows: 1000 })
      return [emptyResult(sql)]
    }
    const started = performance.now()
    const result = emptyResult(sql)
    try {
      await this.work(false, async () => {
        const command = parseRedis(sql)
        const objection = redisObjection(command)
        if (objection) throw new DbError(objection, { code: 'NOT_SUPPORTED' })
        const name = command[0]!.toUpperCase()
        if (name === 'SELECT') numberOf(command[1] ?? '')
        const reply = await this.send(...command).catch((error: unknown) => {
          // A transaction that is refused is over.
          if (name === 'EXEC') this.queueing = false
          throw error
        })
        if (name === 'MULTI') this.queueing = true
        if (name === 'EXEC' || name === 'DISCARD') this.queueing = false
        if (name === 'SELECT') this.database = numberOf(command[1]!)
        if (name === 'EXEC' && reply === null) result.notices.push('Nothing was run, because a watched key was changed by someone else.')
        present(command, reply, result, maxRows)
      })
    } catch (error) {
      if (error instanceof DbError && error.info.code === 'CANCELLED') return [{ ...result, cancelled: true, durationMs: performance.now() - started }]
      throw error
    }
    result.durationMs = performance.now() - started
    return [result]
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const abort = (): void => void this.cancel()
    signal.addEventListener('abort', abort, { once: true })
    try {
      const [result] = await this.execute(sql, { maxRows: Number.MAX_SAFE_INTEGER })
      signal.throwIfAborted()
      await sink.columns(result!.columns)
      await sink.rows(result!.rows)
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  cancel(): Promise<void> {
    this.stop(new DbError('Cancelled.', { code: 'CANCELLED' }))
    return Promise.resolve()
  }

  async useDatabase(name: string): Promise<void> {
    const number = numberOf(name)
    if (number === this.database) return
    if (this.queueing) throw new DbError('Commit or roll back before you change database.')
    await this.work(false, () => this.send('SELECT', String(number)))
    this.database = number
  }

  async listen(channels: string[], ready: () => void, heard: (channel: string, text: string) => void): Promise<never> {
    if (this.closed) throw new DbError('The connection was closed.', { code: 'CONNECTION_LOST' })
    const lost = new Promise<never>((_, reject) => { for (const event of ['end', 'error']) this.client.once(event, () => reject(new DbError('The server closed the connection.', { code: 'CONNECTION_LOST' }))) })
    lost.catch(() => {})
    const tell = (message: Buffer, channel: Buffer): void => heard(String(channel), textOf(message))
    try {
      // A name with a wildcard stands for every channel like it.
      const [many, one] = [channels.filter((c) => /[*?[]/.test(c)), channels.filter((c) => !/[*?[]/.test(c))]
      if (one.length) await this.client.subscribe(one, tell, true)
      if (many.length) await this.client.pSubscribe(many, tell, true)
    } catch (error) {
      throw friendly(error)
    }
    ready()
    return lost
  }

  async close(): Promise<void> {
    if (this.closed) { this.door?.close(); return }
    this.running?.abort(new DbError('Cancelled.', { code: 'CANCELLED' }))
    this.end()
  }

  private async inDatabase(schema: string): Promise<void> {
    const number = numberOf(schema)
    if (number === this.database) return
    await this.send('SELECT', String(number))
    this.database = number
  }

  serverInfo(): Promise<ServerInfo> {
    return this.work(true, async () => {
      // A user may be allowed to use keys, but not to ask about the server.
      const facts = new Map(lines(textOf(await this.send('INFO').catch(() => ''))).map((l) => [l.name, l.value]))
      const numbers = new Set([0, numberOf(this.profile.database), ...[...facts.keys()].filter((k) => /^db\d+$/.test(k)).map(numberOf)])
      const other = facts.get('dragonfly_version') ? 'Dragonfly' : facts.get('valkey_version') ? 'Valkey' : null
      const version = other ? facts.get(`${other.toLowerCase()}_version`)! : (facts.get('redis_version') ?? '')
      return {
        version: version.replace(/^df-v?/, ''), flavor: other ?? 'Redis', encrypted: this.encrypted, database: `db${numberOf(this.profile.database)}`,
        databases: [...numbers].sort((a, b) => a - b).map((n) => `db${n}`), schemas: [], atomic: true,
      }
    })
  }

  /** Goes through the keys that match, each once, until there are `most` or `look` were looked at. */
  private async scan(match: string, most: number, look: number, signal: AbortSignal, wanted: (key: string) => boolean = () => true): Promise<{ keys: string[]; all: boolean; unreadable: number }> {
    const keys = new Set<string>()
    let cursor = '0'
    let looked = 0
    let unreadable = 0
    do {
      signal.throwIfAborted()
      const [next, found] = await this.send('SCAN', cursor, ...(match === ALL_KEYS ? [] : ['MATCH', match]), 'COUNT', String(STEP)) as [Reply, Reply[]]
      cursor = textOf(next)
      looked += STEP
      for (const key of found) {
        if (!readable(key)) unreadable++
        else { const text = textOf(key); if (wanted(text)) keys.add(text) }
      }
    } while (cursor !== '0' && keys.size < most && looked < look)
    return { keys: [...keys].slice(0, most), all: cursor === '0' && keys.size <= most, unreadable }
  }

  listObjects(schema: string): Promise<DbObject[]> {
    return this.work(true, async (signal) => {
      await this.inDatabase(schema)
      const size = await ifAllowed(this.send('DBSIZE'), null)
      const { keys, all } = await this.scan(ALL_KEYS, SAMPLE, SAMPLE * 2, signal)
      const total = size === null ? keys.length : Number(textOf(size))
      const share = all || !keys.length ? 1 : Math.max(1, total / keys.length)
      const object = (name: string, count: number): DbObject => ({ name, kind: 'table', rowEstimate: count, sizeBytes: null })
      return [object(ALL_KEYS, total), ...[...groupKeys(keys, MOST_GROUPS)].map(([name, count]) => object(name, Math.round(count * share)))]
    })
  }

  /** The fields of a group in which every key is a hash, or null for any other group. */
  private async fieldsOf(keys: string[]): Promise<string[] | null> {
    if (!keys.length) return null
    const types = await Promise.all(keys.map((k) => this.send('TYPE', k)))
    if (types.some((t) => textOf(t) !== 'hash')) return null
    const some = keys.slice(0, 100)
    const sizes = await Promise.all(some.map((k) => this.send('HLEN', k)))
    if (sizes.some((n) => Number(textOf(n)) > MOST_FIELDS)) return null
    const names = await Promise.all(some.map((k) => this.send('HKEYS', k)))
    const fields = new Set<string>()
    for (const list of names) for (const name of list as Reply[]) { if (!readable(name)) return null; fields.add(textOf(name)) }
    return fields.size > MOST_FIELDS ? null : [...fields]
  }

  describeTable(schema: string, table: string): Promise<TableDetail> {
    return this.work(true, async (signal) => {
      await this.inDatabase(schema)
      const { keys } = table === ALL_KEYS ? { keys: [] } : await this.scan(table, 200, SAMPLE * 2, signal, inPattern(table))
      return { schema, name: table, kind: 'table', columns: redisColumns(await ifAllowed(this.fieldsOf(keys), null)), foreignKeys: [], referencedBy: [], indexes: [], rowKey: ['key'] }
    })
  }

  /** What each key holds. A key that is gone by now gives null. */
  private async readKeys(keys: string[], values: boolean, fields: string[] | null): Promise<(KeyRow | null)[]> {
    const heads = await Promise.all(keys.map((k) => Promise.all([ifAllowed(this.send('TYPE', k), null), ifAllowed(this.send('PTTL', k), null)])))
    return Promise.all(keys.map(async (key, i): Promise<KeyRow | null> => {
      // The server names every key, also those that this user may not look into.
      if (heads[i]![0] === null) return { type: '', ttl: null, value: { preview: '(This user is not allowed to see this key.)', bytes: 0 }, fields: null }
      const type = textOf(heads[i]![0])
      const left = heads[i]![1] === null ? -1 : Number(textOf(heads[i]![1]))
      if (type === 'none') return null
      const row: KeyRow = { type: TYPES[type] ?? type, ttl: left < 0 ? null : String(Math.max(1, Math.ceil(left / 1000))), value: null, fields: null }
      if (values) await this.readValue(key, row, fields).catch((error: unknown) => {
        // The key can change into something else in between, or a user may not be allowed to read it.
        row.value = { preview: `(${friendly(error).message})`, bytes: 0 }
      })
      return row
    }))
  }

  private async readValue(key: string, row: KeyRow, fields: string[] | null): Promise<void> {
    const size = async (command: string): Promise<number> => Number(textOf(await this.send(command, key)))
    const partly = async (parts: unknown, count: number): Promise<Cell> => ({ preview: `${JSON.stringify(parts).slice(0, 1900)} and more, ${count.toLocaleString('en-US')} in all`, bytes: Number(textOf(await this.send('MEMORY', 'USAGE', key).catch(() => '0'))) })
    const whole = (value: RedisValue, parts: Reply[]): Cell => {
      const text = redisText(value)
      return parts.every(readable) ? clip(text) : { preview: text.slice(0, 2000), bytes: Buffer.byteLength(text) }
    }
    const texts = (pairs: [Reply, Reply][]): [string, string][] => pairs.map(([k, v]) => [textOf(k), textOf(v)])
    switch (row.type) {
      case 'string': {
        const length = await size('STRLEN')
        const bytes = await (length > MOST_CHARS ? this.send('GETRANGE', key, '0', '1999') : this.send('GET', key)) as Buffer | null
        row.value = bytes === null ? '' : length > MOST_CHARS || !isUtf8(bytes) ? { preview: textOf(bytes), bytes: length } : bytes.toString()
        return
      }
      case 'hash': {
        const count = await size('HLEN')
        if (count > MOST_PARTS) {
          row.value = await partly(Object.fromEntries(texts(pairsOf(await this.send('HRANDFIELD', key, '20', 'WITHVALUES').catch(() => [])))), count)
          if (fields?.length) { const found = await this.send('HMGET', key, ...fields) as Reply[]; row.fields = new Map(fields.map((f, i) => [f, cellOf(found[i]!)])) }
          return
        }
        const pairs = pairsOf(await this.send('HGETALL', key))
        row.value = whole({ type: 'hash', value: texts(pairs) }, pairs.flat())
        if (pairs.every(([k]) => readable(k))) row.fields = new Map(pairs.map(([k, v]) => [textOf(k), cellOf(v)]))
        return
      }
      case 'list': {
        const count = await size('LLEN')
        const parts = await this.send('LRANGE', key, '0', count > MOST_PARTS ? '19' : '-1') as Reply[]
        row.value = count > MOST_PARTS ? await partly(parts.map(textOf), count) : whole({ type: 'list', value: parts.map(textOf) }, parts)
        return
      }
      case 'set': {
        const count = await size('SCARD')
        const parts = await (count > MOST_PARTS ? this.send('SRANDMEMBER', key, '20') : this.send('SMEMBERS', key)) as Reply[]
        // The server gives them in any order, and another one each time.
        row.value = count > MOST_PARTS ? await partly(parts.map(textOf), count) : whole({ type: 'set', value: parts.map(textOf).sort(byName) }, parts)
        return
      }
      case 'zset': {
        const count = await size('ZCARD')
        const pairs = pairsOf(await this.send('ZRANGE', key, '0', count > MOST_PARTS ? '19' : '-1', 'WITHSCORES'))
        row.value = count > MOST_PARTS ? await partly(Object.fromEntries(texts(pairs)), count) : whole({ type: 'zset', value: texts(pairs) }, pairs.flat())
        return
      }
      case 'json': row.value = clip(textOf(await this.send('JSON.GET', key))); return
      case 'stream': {
        const count = await size('XLEN')
        const newest = await this.send('XREVRANGE', key, '+', '-', 'COUNT', '20') as [Reply, Reply][]
        const text = JSON.stringify(newest.map(([id, parts]) => ({ id: textOf(id), ...Object.fromEntries(texts(pairsOf(parts))) })))
        // Entries of a stream never change, so this is always only to look at.
        row.value = { preview: `${text.slice(0, 1900)}${count > 20 ? ` and more, ${count.toLocaleString('en-US')} in all, the newest first` : ''}`, bytes: Buffer.byteLength(text) }
        return
      }
      default: row.value = { preview: `(${row.type})`, bytes: Number(textOf(await this.send('MEMORY', 'USAGE', key).catch(() => '0'))) }
    }
  }

  /** The keys of a group that pass the filters, in order. */
  private async select(request: BrowseRequest, detail: TableDetail, signal: AbortSignal): Promise<{ keys: string[]; note?: string }> {
    await this.inDatabase(request.schema)
    const own = request.filters.filter((f) => f.column === 'key')
    const others = request.filters.filter((f) => f.column !== 'key')
    for (const f of others) if (!detail.columns.some((c) => c.name === f.column)) throw new DbError(`There is no column ${f.column}.`)
    const inside = inPattern(request.table)
    const typed = request.rawWhere.trim()
    const { keys, all, unreadable } = await this.scan(typed || request.table, MOST_KEYS, Infinity, signal, (key) => inside(key) && own.every((f) => passes(key, f, false)))
    const notes = [...(all ? [] : [`Only ${MOST_KEYS.toLocaleString('en-US')} keys are shown. Filter to see others.`]), ...(unreadable ? [`${unreadable} keys with names that are not text are left out.`] : [])]
    const done = (list: string[]) => ({ keys: list, ...(notes.length ? { note: notes.join(' ') } : {}) })
    const { sort } = request
    keys.sort(byName)
    if (!others.length && (!sort || sort.column === 'key')) return done(sort?.descending ? keys.reverse() : keys)

    // Only the keys themselves are known to the server, so anything else means reading them all.
    if (keys.length > MOST_READ) notes.push(`Only the first ${MOST_READ.toLocaleString('en-US')} keys were looked at, because every one has to be read for this.`)
    const looked = keys.slice(0, MOST_READ)
    const used = new Set([...others.map((f) => f.column), ...(sort ? [sort.column] : [])])
    const hashes = isHashTable(detail)
    const values = [...used].some((c) => !(c === 'ttl' || (c === 'type' && !hashes) || c === 'key'))
    let found: { key: string; cells: Record<string, Cell> }[] = []
    for (let i = 0; i < looked.length; i += 500) {
      signal.throwIfAborted()
      const part = looked.slice(i, i + 500)
      const rows = await this.readKeys(part, values, null)
      for (const [n, row] of rows.entries()) if (row) found.push({ key: part[n]!, cells: cellsOf(part[n]!, row, hashes) })
    }
    const numeric = (name: string): boolean => detail.columns.find((c) => c.name === name)?.kind === 'number'
    found = found.filter((r) => others.every((f) => passes(r.cells[f.column] ?? null, f, numeric(f.column))))
    if (sort) {
      const text = (cell: Cell | undefined): string | null => (cell === null || cell === undefined ? null : isClipped(cell) ? cell.preview : cell)
      found.sort((a, b) => {
        const [x, y] = [text(a.cells[sort.column]), text(b.cells[sort.column])]
        // Keys without a value come last, whichever way the others go.
        if (x === null || y === null) return x === y ? byName(a.key, b.key) : x === null ? 1 : -1
        return (sort.descending ? -1 : 1) * byName(x, y) || byName(a.key, b.key)
      })
    }
    return done(found.map((r) => r.key))
  }

  /** One page of keys with what they hold. The columns can differ from those of `detail` when a key holds something new. */
  async browseKeys(request: BrowseRequest, detail: TableDetail): Promise<KeyPage> {
    const started = performance.now()
    const page = await this.work(true, async (signal) => {
      const { keys, note } = await this.select(request, detail, signal)
      const part = keys.slice(request.offset, request.offset + request.limit)
      return { ...(await this.table(part, detail)), hasMore: keys.length > request.offset + request.limit, ...(note ? { note } : {}) }
    })
    return { ...page, durationMs: performance.now() - started }
  }

  private async table(keys: string[], detail: TableDetail): Promise<{ columns: TableColumn[]; rows: Cell[][] }> {
    const fields = isHashTable(detail) ? detail.columns.map((c) => c.name).filter((n) => n !== 'key' && n !== 'ttl') : null
    const read = await this.readKeys(keys, true, fields)
    const rows = keys.flatMap((key, i) => (read[i] ? [{ key, row: read[i] }] : []))
    let columns = detail.columns
    if (fields) {
      const seen = new Set(fields)
      for (const { row } of rows) for (const name of row.fields?.keys() ?? []) seen.add(fieldColumn(name))
      columns = rows.some(({ row }) => !row.fields) || seen.size > MOST_FIELDS * 2 ? redisColumns(null) : [...redisColumns([]), ...[...seen].map((name) => ({ ...redisColumns([''])[2]!, name }))]
    }
    const hashes = isHashTable({ columns })
    return { columns, rows: rows.map(({ key, row }) => { const cells = cellsOf(key, row, hashes); return columns.map((c) => cells[c.name] ?? null) }) }
  }

  countKeys(request: BrowseRequest, detail: TableDetail): Promise<string> {
    return this.work(true, async (signal) => {
      await this.inDatabase(request.schema)
      if (request.table === ALL_KEYS && !request.filters.length && !request.rawWhere.trim()) {
        const size = await ifAllowed(this.send('DBSIZE'), null)
        if (size !== null) return textOf(size)
      }
      return String((await this.select(request, detail, signal)).keys.length)
    })
  }

  /** Every key that passes, for exports. */
  async streamKeys(request: BrowseRequest, detail: TableDetail, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const abort = (): void => void this.cancel()
    signal.addEventListener('abort', abort, { once: true })
    try {
      await this.work(true, async (stop) => {
        const { keys } = await this.select(request, detail, stop)
        // A file has one set of columns, and a hash can always be written as JSON.
        const { columns } = detail
        await sink.columns(columns.map(({ name, type, kind }) => ({ name, type, kind })))
        const hashes = isHashTable(detail)
        for (let i = 0; i < keys.length; i += 500) {
          stop.throwIfAborted()
          const part = keys.slice(i, i + 500)
          const rows = await this.readKeys(part, true, null)
          await sink.rows(rows.flatMap((row, n) => { if (!row) return []; const cells = cellsOf(part[n]!, row, hashes); return [columns.map((c) => cells[c.name] ?? null)] }))
        }
      })
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  whichExist(schema: string, keys: string[]): Promise<string[]> {
    return this.work(true, async () => {
      await this.inDatabase(schema)
      const found = await Promise.all(keys.map((k) => this.send('EXISTS', k)))
      return keys.filter((_, i) => textOf(found[i]) !== '0')
    })
  }

  /** Saves every change or none of them, and nothing when a key is not as it was shown. */
  saveKeys(changes: { change: RowChange; sql: string }[], detail: TableDetail): Promise<void> {
    return this.work(true, async (signal) => {
      await this.inDatabase(detail.schema)
      const hashes = isHashTable(detail)
      const gone = new Set(changes.flatMap(({ change }) => (change.type === 'delete' ? [change.key['key']!] : [])))
      const olds = changes.flatMap(({ change }) => (change.type === 'insert' ? [] : [change.key['key']!]))
      const news = changes.flatMap(({ change }) => (change.type === 'insert' ? [change.values['key']!] : change.type === 'update' && change.set['key'] ? [change.set['key']] : []))
      const twice = news.find((k, i) => news.indexOf(k) !== i)
      if (twice !== undefined) throw new DbError(`Two changes give the key ${twice}. Nothing was saved.`, { code: 'ROW_CONFLICT' })
      let watching = true
      try {
        await this.send('WATCH', ...new Set([...olds, ...news]))
        const rows = new Map((await this.readKeys(olds, true, null)).map((row, i) => [olds[i]!, row]))
        for (const { change } of changes) {
          if (change.type === 'insert') continue
          const key = change.key['key']!
          const row = rows.get(key)
          const now = row ? cellsOf(key, row, hashes && row.fields !== null) : null
          const same = now && (change.type === 'delete' || Object.entries(change.before).every(([name, cell]) => name === 'ttl' || name === 'key' || cell === undefined || isClipped(cell) || (now[name] ?? null) === cell))
          if (!same) throw new DbError(`${key} was changed or deleted by someone else since you loaded it. Nothing was saved. Refresh and try again.`, { code: 'ROW_CONFLICT' })
        }
        for (const key of news) if (!gone.has(key) && textOf(await this.send('EXISTS', key)) !== '0') throw new DbError(`There is already a key ${key}. Nothing was saved.`, { code: 'ROW_CONFLICT' })
        signal.throwIfAborted()
        watching = false
        const commands = changes.flatMap(({ sql }) => sql.split('\n').map(parseRedis))
        const refused: Error[] = []
        const [, ...rest] = await Promise.all([this.send('MULTI'), ...commands.map((c) => this.send(...c).catch((error: Error) => { refused.push(error); return null })), this.send('EXEC').catch((error: Error) => error)])
        const answers = rest.at(-1) as Reply
        // A command that is refused beforehand, such as one the user may not use, stops them all.
        if (refused[0]) throw new DbError(`${friendly(refused[0]).message} Nothing was saved.`, { code: 'REFUSED' })
        if (answers instanceof Error) throw answers
        if (answers === null) throw new DbError('A key was changed by someone else at the same moment. Nothing was saved. Refresh and try again.', { code: 'ROW_CONFLICT' })
        const failed = (answers as Reply[]).findIndex((a) => a instanceof Error)
        if (failed >= 0) throw new DbError(friendly((answers as Reply[])[failed]).message, { code: 'PARTLY_SAVED', detail: `This command failed, and Redis keeps what the others changed: ${commands[failed]!.map(redisWord).join(' ')}`, hint: 'Refresh to see what is saved.' })
      } finally {
        if (watching && !this.closed) await this.send('UNWATCH').catch(() => {})
      }
    })
  }

  /** Redis runs one command at a time, so a client is only ever seen waiting for something. */
  processes(): Promise<ServerProcess[]> {
    return this.work(true, async () => {
      const own = textOf(await ifAllowed(this.send('CLIENT', 'ID'), ''))
      return textOf(await this.send('CLIENT', 'LIST')).split('\n').flatMap((l): ServerProcess[] => {
        const facts = new Map(l.trim().split(' ').map((part) => { const at = part.indexOf('='); return [part.slice(0, at), part.slice(at + 1)] }))
        const get = (name: string): string => facts.get(name) ?? ''
        const flags = get('flags')
        // M and S are the other servers of a replica set.
        if (!get('id') || get('id') === own || /[MS]/.test(flags)) return []
        const channels = Number(get('sub')) + Number(get('psub')) + Number(get('ssub') || 0)
        const detail = flags.includes('b') ? 'Waiting for data' : flags.includes('O') ? 'Watching every command' : channels > 0 ? `Listening to ${channels} ${channels === 1 ? 'channel' : 'channels'}` : flags.includes('x') ? `${get('multi')} commands waiting for EXEC` : ''
        return [{
          id: get('id'), user: get('user') || 'default', from: get('addr').replace(/:\d+$/, '') || 'local', database: `db${get('db')}`, app: get('name') || get('lib-name'),
          state: flags.includes('b') || flags.includes('O') || channels > 0 ? 'running' : flags.includes('x') ? 'transaction' : 'idle',
          detail, seconds: Number(get('idle')) || 0, sql: get('cmd') === 'NULL' ? '' : get('cmd').replace('|', ' ').toUpperCase(), blockedBy: [],
        }]
      })
    })
  }

  stopProcess({ id, detail }: ServerProcess, what: 'query' | 'connection'): Promise<void> {
    return this.work(true, async () => {
      if (what === 'query' && detail !== 'Waiting for data') throw new DbError('Redis can only stop a command that waits for data. Close the connection instead.')
      const done = textOf(await (what === 'query' ? this.send('CLIENT', 'UNBLOCK', id, 'ERROR') : this.send('CLIENT', 'KILL', 'ID', id)))
      if (done === '0') throw new DbError(what === 'query' ? 'That command has already finished.' : 'That connection has already ended.')
    })
  }

  diagram(): Promise<Diagram> { return Promise.resolve({ tables: [], keys: [] }) }
  /** For completion: the start of each group. */
  async columnNames(schema: string): Promise<Record<string, string[]>> { return Object.fromEntries((await this.listObjects(schema)).filter((o) => o.name !== ALL_KEYS).map((o) => [o.name, []])) }
  definition(_schema: string, { name }: Pick<DbObject, 'name'>): Promise<string> { return Promise.resolve(`SCAN 0 MATCH ${redisWord(name)} COUNT 100`) }
}

/** The names that people use, where the server's differ. */
const TYPES: Record<string, string> = { 'ReJSON-RL': 'json' }

function cellsOf(key: string, row: KeyRow, hashes: boolean): Record<string, Cell> {
  const cells: Record<string, Cell> = Object.create(null) as Record<string, Cell>
  cells['key'] = key
  cells['ttl'] = row.ttl
  if (hashes) for (const [name, value] of row.fields ?? []) cells[fieldColumn(name)] = value
  else { cells['type'] = row.type; cells['value'] = row.value }
  return cells
}

/** The facts in the answer of INFO. */
function lines(text: string): { section: string; name: string; value: string }[] {
  let section = ''
  return text.split(/\r?\n/).flatMap((l) => {
    if (l.startsWith('#')) section = l.slice(1).trim()
    const at = l.indexOf(':')
    return l.startsWith('#') || at < 1 ? [] : [{ section, name: l.slice(0, at), value: l.slice(at + 1) }]
  })
}

/** Lays the answer to a command out as a table. */
function present(command: string[], reply: Reply, result: ResultSet, maxRows: number): void {
  const name = command[0]!.toUpperCase()
  const text = (n: string): ResultColumn => ({ name: n, type: 'text', kind: 'text' })
  const show = (columns: string[], rows: Reply[][]): void => {
    result.columns = columns.map(text)
    let size = 0
    for (const row of rows) {
      if (result.rows.length >= maxRows || size > MAX_RESULT_CHARS) { result.truncated = true; break }
      const cells = columns.map((_, i) => cellOf(row[i] ?? null))
      size += cells.reduce((sum, c) => sum + cellSize(c), 0)
      result.rows.push(cells)
    }
  }
  if (/^(?:[HSZ])?SCAN$/.test(name) && Array.isArray(reply) && reply.length === 2 && Array.isArray(reply[1])) {
    const next = textOf(reply[0])
    result.notices.push(next === '0' ? 'That was the last part.' : `There is more. Run it again with ${next} in place of ${command[name === 'SCAN' ? 1 : 2]}.`)
    return name === 'HSCAN' || name === 'ZSCAN' ? show(name === 'HSCAN' ? ['field', 'value'] : ['member', 'score'], pairsOf(reply[1])) : show([name === 'SCAN' ? 'key' : 'member'], reply[1].map((r) => [r]))
  }
  if (name === 'INFO') return show(['section', 'name', 'value'], lines(textOf(reply)).map((l) => [l.section, l.name, l.value]))
  if (reply instanceof Map) return show(['field', 'value'], [...reply])
  if (Array.isArray(reply)) {
    if (name === 'MGET' || name === 'HMGET') return show([name === 'MGET' ? 'key' : 'field', 'value'], reply.map((r, i) => [command[i + (name === 'MGET' ? 1 : 2)]!, r]))
    if (/^X(?:REV)?RANGE$/.test(name)) return show(['id', 'fields'], reply.map((r) => { const [id, parts] = r as [Reply, Reply]; return [id, new Map(pairsOf(parts))] }))
    // Old servers give pairs one after the other.
    if (['HGETALL', 'CONFIG'].includes(name) && reply.every((r) => !Array.isArray(r))) return show(['field', 'value'], pairsOf(reply))
    if (reply.length && reply.every((r) => r instanceof Map)) {
      const names = [...new Set(reply.flatMap((r) => [...(r as Map<Reply, Reply>).keys()].map(textOf)))]
      return show(names, reply.map((r) => { const cells = new Map([...(r as Map<Reply, Reply>)].map(([k, v]) => [textOf(k), v])); return names.map((n) => cells.get(n) ?? null) }))
    }
    const width = Array.isArray(reply[0]) ? reply[0].length : 0
    if (width > 0 && width <= 8 && reply.every((r) => Array.isArray(r) && r.length === width)) {
      return show(width === 2 && /^Z/.test(name) ? ['member', 'score'] : Array.from({ length: width }, (_, i) => String(i + 1)), reply as Reply[][])
    }
    if (/^Z(?!RANGESTORE)/.test(name) && command.some((w) => /^WITHSCORES$/i.test(w)) && reply.every((r) => !Array.isArray(r))) return show(['member', 'score'], pairsOf(reply))
    return show(['value'], reply.map((r) => [r]))
  }
  show(['result'], [[reply]])
}
