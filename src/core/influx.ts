import type { Diagram } from '../shared/diagram'
import { isObject, isRaw, jsonText, readJson, type Json } from '../shared/elastic'
import { influxColumn, influxKind, influxName, influxSql, isFlux, isInfluxQl, judgeInflux, pointEnd } from '../shared/influx'
import { readOnlyObjection, tokenize } from '../shared/sql'
import type { DbObject, ResultColumn, ResultSet, ServerInfo, ServerProcess, TableDetail } from '../shared/types'
import { cellSize, clip, emptyResult, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { DbError } from './errors'
import { openDoor, send, type Door } from './http'

/** How many points are read at once for a file. */
const PART = 20_000
type Dict = { [key: string]: Json }
type Row = (string | null)[]
interface Series { name: string; tags: Dict; columns: string[]; values: Json[][] }
const dict = (value: Json | undefined): Dict => (isObject(value) ? value : {})
const list = (value: Json | undefined): Json[] => (Array.isArray(value) ? value : [])
const text = (value: Json | undefined): string => jsonText(value) ?? ''

/** The text of a failure, wherever this version puts it. */
export function readInfluxError(status: number, answer: string, sql: string): DbError {
  let message = answer.trim()
  try { const all = dict(readJson(answer)); message = text(all['error']) || text(all['message']) || message; const more = all['data']; if (Array.isArray(more)) message += ` ${more.map((m) => text(dict(m)['error_message'])).filter(Boolean).join(' ')}`; else if (isObject(more) && more['error_message']) message += ` ${text(more['error_message'])}` } catch { /* It is plain text. */ }
  if (status === 401 || status === 403 || /unable to parse authentication credentials|authorization failed/.test(message)) return new DbError(status === 403 ? `This user may not do that. ${message}`.trim() : 'InfluxDB did not accept this sign-in.', { code: status === 403 ? 'FORBIDDEN' : 'AUTHENTICATION_FAILED' })
  const at = / at line (\d+), char (\d+)/.exec(message) ?? / at Line: (\d+), Column: (\d+)/.exec(message)
  const position = at ? sql.split('\n').slice(0, Number(at[1]) - 1).reduce((n, l) => n + l.length + 1, 0) + Number(at[2]) - 1 : undefined
  message = message.replace(at?.[0] ?? '', '').replace(/^(?:error parsing query|failed to parse query|Error during planning|Schema error): /, '').replace(/^SQL error: ParserError\("(.*)"\)$/s, '$1').replace(/, expected ((?:\S+, ){6}).*$/s, ', expected $1and others')
  return new DbError(message || `The server answered ${status}.`, { code: 'ERROR', ...(position !== undefined && position <= sql.length ? { position } : {}) })
}

const typeOf = (value: Json | undefined): string => (value === null || value === undefined ? '' : typeof value === 'boolean' ? 'boolean' : typeof value === 'number' || isRaw(value) ? 'float' : typeof value === 'string' ? 'string' : 'list')

/** Flux answers with tables as CSV, each with three lines before it that say the types. */
export function readFlux(answer: string): { columns: { name: string; type: string }[]; rows: Row[] }[] {
  const lines: string[][] = [[]]
  let value = ''
  let quoted = false
  for (let i = 0; i <= answer.length; i++) {
    const c = answer[i]
    if (quoted) { if (c === '"' && answer[i + 1] === '"') { value += '"'; i++ } else if (c === '"') quoted = false; else value += c ?? ''; if (c === undefined) break; continue }
    if (c === '"') { quoted = true; continue }
    if (c === ',' || c === '\n' || c === undefined) { lines.at(-1)!.push(value); value = ''; if (c === '\n') lines.push([]); continue }
    if (c !== '\r') value += c
  }
  const tables: { columns: { name: string; type: string }[]; rows: Row[] }[] = []
  let types: string[] = []
  let current: { keep: number[]; rows: Row[] } | null = null
  for (const line of lines) {
    if (line.length < 2) { current = null; continue }
    if (line[0]!.startsWith('#')) { if (line[0] === '#datatype') types = line; continue }
    if (!current) {
      if (line[1] === 'error') continue
      const keep = line.flatMap((name, i) => (i === 0 || name === 'result' || name === 'table' ? [] : [i]))
      const columns = keep.map((i) => ({ name: line[i]!, type: (types[i] ?? 'string').replace(/^dateTime.*/, 'time') }))
      const same = tables.find((t) => JSON.stringify(t.columns) === JSON.stringify(columns))
      if (!same) tables.push({ columns, rows: [] })
      current = { keep, rows: (same ?? tables.at(-1)!).rows }
      continue
    }
    current.rows.push(current.keep.map((i) => (line[i] === '' && types[i] !== 'string' ? null : line[i] ?? null)))
  }
  return tables
}

/** A connection to InfluxDB 1, 2 or 3. All of them answer to InfluxQL in the way of the first. */
export class InfluxSession implements DbSession {
  private closed = false
  private stop: (() => void) | null = null
  private version = ''
  private major = 1
  private database = ''
  private databases: string[] = []
  private organization = ''

  private constructor(private readonly options: OpenOptions, private readonly door: Door, private readonly encrypted: boolean) {}

  static async open(options: OpenOptions): Promise<InfluxSession> {
    const { door, encrypted } = await openDoor(options, 'InfluxDB takes only one kind at a port, so choose no encryption if your server has none.')
    const session = new InfluxSession(options, door, encrypted)
    try {
      const { status, answer, headers } = await session.send('GET', '/ping')
      const found = headers['x-influxdb-version']
      if (typeof found !== 'string') throw status === 401 ? readInfluxError(status, answer, '') : new DbError('This is not InfluxDB.', { code: 'NOT_INFLUX' })
      session.version = found.replace(/^v/, '')
      session.major = Number(/^\d+/.exec(session.version)?.[0] ?? 1)
      const own = (name: string): number => (/^_/.test(name) ? 1 : 0)
      session.databases = (await session.read('SHOW DATABASES').catch((error: unknown) => {
        throw options.profile.user && session.major > 1 && error instanceof DbError && error.info.code === 'AUTHENTICATION_FAILED' ? new DbError(`InfluxDB ${session.major} did not accept this sign-in. It takes a token, so leave the user empty and enter the token.`, { code: 'AUTHENTICATION_FAILED' }) : error
      })).map(([name]) => name!).sort((a, b) => own(a) - own(b) || a.localeCompare(b))
      session.database = options.database || (session.databases[0] ?? '')
      if (options.database && !session.databases.includes(options.database)) throw new DbError(`There is no database ${options.database}, or this user may not see it.`, { code: 'NO_DATABASE' })
      return session
    } catch (error) {
      await session.close()
      throw error
    }
  }

  readonly inTransaction = false
  readonly transactionFailed = false
  readonly atomic = false
  get alive(): boolean { return !this.closed }

  private async send(method: string, path: string, body?: string, type = 'text/plain; charset=utf-8'): Promise<Awaited<ReturnType<typeof send>>> {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    const { profile: { host, port, user, statementTimeoutMs }, secrets: { password } } = this.options
    // Without a user name, the password is a token.
    const authorization = user ? `Basic ${Buffer.from(`${user}:${password ?? ''}`).toString('base64')}` : password ? `Token ${password}` : null
    const stopping = new AbortController()
    const timer = statementTimeoutMs > 0 ? setTimeout(() => stopping.abort(new DbError(`Stopped after ${statementTimeoutMs / 1000} seconds, the limit of this connection.`, { code: 'TIMEOUT' })), statementTimeoutMs) : undefined
    // The server stops a query when nobody waits for it any more.
    this.stop = () => stopping.abort(new DbError('Cancelled.', { code: 'CANCELLED' }))
    try {
      return await send(this.door, {
        method, host, port, path, ...(body === undefined ? {} : { body }),
        headers: { host: `${host.includes(':') ? `[${host}]` : host}:${port}`, 'accept-encoding': 'gzip', ...(authorization ? { authorization } : {}), ...(body === undefined ? {} : { 'content-type': type }) },
      }, stopping.signal)
    } finally {
      clearTimeout(timer)
      this.stop = null
    }
  }

  /** Asks in InfluxQL, which every version answers in the same way. */
  private async series(sql: string): Promise<Series[]> {
    const { status, answer } = await this.send('POST', '/query', new URLSearchParams({ q: sql, ...(this.database ? { db: this.database } : {}) }).toString(), 'application/x-www-form-urlencoded')
    if (status >= 300) throw readInfluxError(status, answer, sql)
    return list(dict(readJson(answer))['results']).flatMap((result) => {
      const { error, series } = dict(result)
      if (error) throw readInfluxError(200, JSON.stringify({ error }), sql)
      return list(series).map((s) => { const d = dict(s); return { name: text(d['name']), tags: dict(d['tags']), columns: list(d['columns']).map(text), values: list(d['values']).map(list) } })
    })
  }
  private async read(sql: string): Promise<Row[]> { return (await this.series(sql)).flatMap((s) => s.values.map((v) => v.map((x) => jsonText(x)))) }

  private setsOf(sql: string, all: Series[], maxRows: number): ResultSet[] {
    const groups = new Map<string, Series[]>()
    for (const s of all) { const key = JSON.stringify([s.columns, Object.keys(s.tags)]); groups.set(key, [...(groups.get(key) ?? []), s]) }
    const sets = [...groups.values()].map((same) => {
      const set = emptyResult(sql)
      const [{ columns, tags }] = same as [Series, ...Series[]]
      const several = new Set(same.map((s) => s.name)).size > 1 || (/^\s*show\s/i.test(sql) && same[0]!.name !== '' && !/^\s*show\s+(?:databases|measurements)/i.test(sql))
      const shown = columns.flatMap((c, i) => (c === 'iox::measurement' ? [] : [i]))
      const rows = function* (): Generator<Json[]> { for (const s of same) for (const v of s.values) yield [...(several ? [s.name] : []), ...Object.values(s.tags), ...shown.map((i) => v[i] ?? null)] }
      set.columns = [...(several ? ['measurement'] : []), ...Object.keys(tags), ...shown.map((i) => columns[i]!)].map((name): ResultColumn => ({ name, type: name === 'time' ? 'time' : 'string', kind: 'text' }))
      const types = set.columns.map((c) => (c.type === 'time' ? 'time' : ''))
      fill(set, rows(), types, maxRows)
      return set
    })
    return sets.length ? sets : [emptyResult(sql)]
  }

  /** SQL, which InfluxDB 3 has. Its answer leaves out what is null and says no order, so the columns are asked for. */
  private async sql(sql: string, maxRows: number, shown = sql): Promise<ResultSet[]> {
    const ask = async (q: string): Promise<Dict[]> => {
      const { status, answer } = await this.send('POST', '/api/v3/query_sql', JSON.stringify({ db: this.database, q, format: 'json' }), 'application/json')
      if (status >= 300) throw readInfluxError(status, answer, shown)
      return list(readJson(answer)).map(dict)
    }
    const plain = /^\s*(?:select|with|values)\b/i.test(sql)
    const [rows, about] = await Promise.all([ask(sql), plain ? ask(`DESCRIBE ${sql}`).catch(() => []) : []])
    const set = emptyResult(shown)
    const names = about.length ? about.map((c) => text(c['column_name'])) : [...new Set(rows.flatMap((r) => Object.keys(r)))]
    const types = about.map((c) => text(c['data_type']).replace(/^Dictionary\(.*$/, 'string').replace(/^(?:Large)?Utf8(?:View)?$/, 'string').replace(/^Timestamp.*/, 'time').replace(/^Null$/, '').toLowerCase())
    set.columns = names.map((name) => ({ name, type: 'string', kind: 'text' }))
    fill(set, rows.map((r) => names.map((n) => r[n] ?? null)), names.map((_, i) => types[i] ?? ''), maxRows)
    return [set]
  }

  /** Flux needs the organization, which the token belongs to. */
  private async flux(sql: string, maxRows: number): Promise<ResultSet[]> {
    if (this.major !== 2) throw new DbError(`InfluxDB ${this.major} is asked in ${this.major === 3 ? 'SQL or ' : ''}InfluxQL here. Flux works on InfluxDB 2.`)
    if (!this.organization) {
      const { status, answer } = await this.send('GET', '/api/v2/orgs?limit=1')
      if (status >= 300) throw readInfluxError(status, answer, sql)
      this.organization = text(dict(list(dict(readJson(answer))['orgs'])[0])['id'])
    }
    const { status, answer } = await this.send('POST', `/api/v2/query?orgID=${encodeURIComponent(this.organization)}`, JSON.stringify({ query: sql, type: 'flux', dialect: { header: true, annotations: ['datatype'] } }), 'application/json')
    if (status >= 300) throw readInfluxError(status, answer, sql)
    const failed = /(?:^|\n)#datatype,string,string\r?\n,error,reference\r?\n,([\s\S]*?),\d*\r?\n/.exec(answer)
    if (failed) throw readInfluxError(400, failed[1]!, sql)
    const sets = readFlux(answer).map((table) => {
      const set = emptyResult(sql)
      set.columns = table.columns.map(({ name, type }) => ({ name, type, kind: influxKind(type) }))
      for (const row of table.rows) { if (set.rows.length >= maxRows) { set.truncated = true; break } set.rows.push(row.map((c) => clip(c))) }
      return set
    })
    return sets.length ? sets : [emptyResult(sql)]
  }

  /** Points in the line protocol, one on each line. */
  private async insert(sql: string): Promise<ResultSet> {
    const lines = sql.replace(/^\s*insert\s+(?:into\s+(?:"[^"]*"|\S+)\s+)?/i, '').replace(/;\s*$/, '')
    const policy = /^\s*insert\s+into\s+(?:"([^"]*)"|(\S+))\s/i.exec(sql)
    const { status, answer } = await this.send('POST', `/write?${new URLSearchParams({ db: this.database, precision: 'ns', ...(policy ? { rp: policy[1] ?? policy[2]! } : {}) }).toString()}`, lines)
    if (status >= 300) throw readInfluxError(status, answer, sql)
    const set = emptyResult(sql)
    set.affected = 0
    for (let at = 0, end = 0; end >= 0; at = end + 1) {
      end = pointEnd(lines, at)
      if (/^\s*[^\s#]/.test(lines.slice(at, end < 0 ? undefined : end))) set.affected++
    }
    return set
  }

  /** What InfluxDB 3 has no statement for, but does at an address of its own. */
  private async manage(sql: string): Promise<ResultSet | null> {
    const tokens = tokenize(sql, 'influx').filter((t) => t.kind !== 'comment')
    const [verb, what] = tokens.map((t) => t.text.toUpperCase())
    if (this.major < 3 || (verb !== 'DROP' && verb !== 'CREATE' && verb !== 'DELETE')) return null
    if (verb === 'DELETE') throw new DbError('InfluxDB 3 cannot delete points. It can only drop a whole measurement or database.')
    const last = tokens.at(-1)!
    const name = last.kind === 'ident' ? last.text.slice(1, -1).replace(/\\(.)/g, '$1') : last.text
    const table = what === 'MEASUREMENT' || what === 'TABLE'
    if (tokens.length !== 3 || (!table && what !== 'DATABASE') || (table && verb === 'CREATE')) throw new DbError('InfluxDB 3 has no such statement. CREATE DATABASE, DROP DATABASE and DROP MEASUREMENT work here.')
    const { status, answer } = verb === 'CREATE' ? await this.send('POST', '/api/v3/configure/database', JSON.stringify({ db: name }), 'application/json')
      : await this.send('DELETE', table ? `/api/v3/configure/table?${new URLSearchParams({ db: this.database, table: name })}` : `/api/v3/configure/database?${new URLSearchParams({ db: name })}`)
    if (status >= 300) throw readInfluxError(status, answer, sql)
    return emptyResult(sql)
  }

  async execute(sql: string, { maxRows, readOnly = false }: ExecuteOptions): Promise<ResultSet[]> {
    if (/^(?:BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return []
    const started = performance.now()
    if (readOnly || this.options.profile.readOnly) {
      const objection = readOnlyObjection(sql, 'influx')
      if (objection) throw new DbError(objection, { code: 'READ_ONLY' })
    }
    const sets = await this.run(sql, maxRows)
    for (const set of sets) set.durationMs = performance.now() - started
    return sets
  }

  private async run(sql: string, maxRows: number): Promise<ResultSet[]> {
    if (isFlux(sql)) return this.flux(sql, maxRows)
    const { verb } = judgeInflux(sql)
    if (verb === 'INSERT') return [await this.insert(sql)]
    const managed = await this.manage(sql)
    if (managed) return [managed]
    if (verb === 'DELETE') {
      // It does not say how many points there were.
      const found = await this.series(sql.replace(/^\s*delete/i, 'SELECT count(*)')).catch(() => null)
      await this.series(sql)
      return [{ ...emptyResult(sql), affected: found ? Math.max(0, ...found.flatMap((s) => s.values.flatMap((v) => v.slice(1).map((n) => Number(jsonText(n) ?? 0))))) : null }]
    }
    // Without a limit the server would send everything it has.
    const words = tokenize(sql, 'influx').filter((t) => t.kind === 'word' && t.depth === 0).map((t) => t.text.toUpperCase())
    const own = words.some((w) => /^(?:LIMIT|SLIMIT|INTO|GROUP|OFFSET|FETCH)$/.test(w))
    const asked = (verb === 'SELECT' && !own && Number.isSafeInteger(maxRows + 1) && maxRows > 0) ? `${sql.replace(/;\s*$/, '')}\nLIMIT ${maxRows + 1}` : sql
    if (this.major < 3) {
      return this.setsOf(sql, await this.series(asked).catch((error: unknown) => { throw error instanceof DbError && (error.info.position ?? 0) > sql.length ? new DbError(error.message, { ...error.info, position: sql.length }) : error }), maxRows)
    }
    const inSql = influxSql(sql)
    if (isInfluxQl(inSql)) return this.setsOf(sql, await this.series(sql), maxRows)
    // What both languages could mean is tried in the other one too, such as a time compared with a number.
    return this.sql(inSql + asked.slice(asked === sql ? sql.length : sql.replace(/;\s*$/, '').length), maxRows, sql).catch((error: unknown) => (error instanceof DbError && error.info.code === 'ERROR' && verb === 'SELECT' ? this.series(sql).then((found) => this.setsOf(sql, found, maxRows), () => { throw error }) : Promise.reject(error as Error)))
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const abort = (): void => { this.stop?.() }
    signal.addEventListener('abort', abort, { once: true })
    try {
      const objection = this.options.profile.readOnly ? readOnlyObjection(sql, 'influx') : null
      if (objection) throw new DbError(objection, { code: 'READ_ONLY' })
      // All at once could be too much. InfluxQL always answers in the order of time, so it can be read in parts.
      const words = tokenize(sql, 'influx').filter((t) => t.kind === 'word' && t.depth === 0).map((t) => t.text.toUpperCase())
      if (words[0] === 'SELECT' && !isFlux(sql) && this.major < 3 && !words.some((w) => /^(?:LIMIT|SLIMIT|OFFSET|INTO|GROUP)$/.test(w))) {
        for (let offset = 0; ; offset += PART) {
          const [part] = this.setsOf(sql, await this.series(`${sql.replace(/;\s*$/, '')}\nLIMIT ${PART} OFFSET ${offset}`), Number.MAX_SAFE_INTEGER)
          signal.throwIfAborted()
          if (!offset && !part!.columns.length) throw new DbError('There are no points to export.')
          if (!offset) await sink.columns(part!.columns)
          if (part!.rows.length) await sink.rows(part!.rows)
          if (part!.truncated) throw new DbError('These points are too large to export.')
          if (part!.rows.length < PART) return
        }
      }
      const set = (await this.execute(sql, { maxRows: Number.MAX_SAFE_INTEGER })).find((s) => s.columns.length)
      signal.throwIfAborted()
      if (!set) throw new DbError('Only queries that find points can be exported.')
      if (set.truncated) throw new DbError('This result is too large to export at once. Ask for a shorter time.')
      await sink.columns(set.columns)
      if (set.rows.length) await sink.rows(set.rows)
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  /** The points of a measurement. A tag that a point does not have is an empty text, as the server means it. */
  async points(sql: string, detail: TableDetail, maxRows: number): Promise<ResultSet> {
    const started = performance.now()
    const [found] = this.major < 3 ? this.setsOf(sql, await this.series(sql), maxRows) : await this.sql(influxSql(sql), maxRows, sql)
    const set = emptyResult(sql)
    const columns = detail.columns
    set.columns = columns.map(({ name, type, kind }) => ({ name, type, kind }))
    const from = columns.map((c) => found!.columns.findIndex((x) => x.name === c.name))
    set.rows = found!.rows.map((row) => from.map((i, n) => (i < 0 ? null : row[i] ?? null) ?? (columns[n]!.type === 'tag' ? '' : null)))
    set.truncated = found!.truncated
    set.durationMs = performance.now() - started
    return set
  }

  /** Points are counted by the values of their fields. */
  async count(sql: string): Promise<string> {
    return String((await this.series(sql)).flatMap((s) => s.values.flatMap((v) => v.flatMap((x, i) => (/^count(?:_|$)/.test(s.columns[i]!) ? [BigInt(jsonText(x) ?? 0)] : [])))).reduce((a, b) => (b > a ? b : a), 0n))
  }

  async cancel(): Promise<void> { this.stop?.() }
  async useDatabase(name: string): Promise<void> { this.database = name }
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.stop?.()
    this.door.destroy()
  }

  async serverInfo(): Promise<ServerInfo> {
    return { version: this.version, flavor: 'InfluxDB', encrypted: this.encrypted, database: this.database, databases: this.databases, schemas: [this.database], atomic: false }
  }

  async listObjects(): Promise<DbObject[]> {
    return (await this.read('SHOW MEASUREMENTS')).map(([name]): DbObject => ({ name: name!, kind: 'table', rowEstimate: null, sizeBytes: null })).sort((a, b) => a.name.localeCompare(b.name))
  }

  private async keys(table?: string): Promise<{ tags: Map<string, string[]>; fields: Map<string, [string, string][]> }> {
    const from = table === undefined ? '' : ` FROM ${influxName(table)}`
    const [tags, fields] = [await this.series(`SHOW TAG KEYS${from}`), await this.series(`SHOW FIELD KEYS${from}`)]
    return { tags: new Map(tags.map((s) => [s.name, s.values.map((v) => text(v[0]))])), fields: new Map(fields.map((s) => [s.name, s.values.map((v): [string, string] => [text(v[0]), text(v[1])])])) }
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const { tags, fields } = await this.keys(table)
    if (!fields.has(table)) throw new DbError(`${table} no longer exists.`, { code: 'NOT_FOUND' })
    const own = tags.get(table) ?? []
    return {
      schema, name: table, kind: 'table', indexes: [], foreignKeys: [], referencedBy: [], rowKey: ['time', ...own],
      columns: [influxColumn('time', 'time'), ...own.map((t) => influxColumn(t, 'tag')), ...[...new Map(fields.get(table)!)].map(([name, type]) => influxColumn(name, type))],
    }
  }

  async columnNames(): Promise<Record<string, string[]>> {
    const { tags, fields } = await this.keys()
    return Object.fromEntries([...fields].map(([name, own]) => [name, ['time', ...(tags.get(name) ?? []), ...new Set(own.map(([f]) => f))]]))
  }

  diagram(): Promise<Diagram> { return Promise.reject(new DbError('Measurements have no keys to other ones, so there is nothing to draw.')) }

  async definition(schema: string, { name }: { name: string }): Promise<string> {
    const { columns } = await this.describeTable(schema, name)
    const example: Record<string, string> = { float: '1.5', integer: '1i', unsigned: '1u', boolean: 'true', string: '"text"' }
    const tags = columns.filter((c) => c.type === 'tag').map((c) => `,${c.name}=text`).join('')
    return `-- InfluxDB makes a measurement when its first point arrives, such as this one:\nINSERT ${name}${tags} ${columns.filter((c) => c.type !== 'tag' && c.type !== 'time').map((c) => `${c.name}=${example[c.type] ?? '1'}`).join(',')}`
  }

  async processes(): Promise<ServerProcess[]> {
    if (this.major !== 1) throw new DbError(`InfluxDB ${this.major} does not tell what it is running.`)
    return (await this.read('SHOW QUERIES')).filter((r) => r[1] !== 'SHOW QUERIES').map(([id, sql, database, took]) => ({ id: id!, user: '', from: '', database: database ?? '', app: '', state: 'running' as const, detail: '', seconds: seconds(took ?? ''), sql: sql ?? '', blockedBy: [] }))
  }
  async stopProcess({ id }: ServerProcess): Promise<void> { await this.series(`KILL QUERY ${Math.trunc(Number(id))}`) }
}

const seconds = (took: string): number => Math.floor([...took.matchAll(/([\d.]+)(h|ms|µs|us|ns|m|s)/g)].reduce((n, [, x, unit]) => n + Number(x) * ({ h: 3600, m: 60, s: 1, ms: 1e-3 }[unit!] ?? 0), 0))

/** Puts rows in a result, and finds the types that were not said from what is there. */
function fill(set: ResultSet, rows: Iterable<Json[]>, types: string[], maxRows: number): void {
  let size = 0
  for (const row of rows) {
    if (set.rows.length >= maxRows || size > MAX_RESULT_CHARS) { set.truncated = true; break }
    const cells = row.map((v) => (maxRows === Number.MAX_SAFE_INTEGER ? jsonText(v) : clip(jsonText(v))))
    for (const [i, v] of row.entries()) types[i] ||= typeOf(v)
    for (const c of cells) size += cellSize(c)
    set.rows.push(cells)
  }
  set.columns = set.columns.map((c, i) => ({ ...c, type: types[i] || 'string', kind: influxKind(types[i] || 'string') }))
}
