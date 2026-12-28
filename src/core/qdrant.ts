import type { Diagram } from '../shared/diagram'
import { ElasticSyntaxError, isObject, isRaw, jsonText, readJson, type Json } from '../shared/elastic'
import { columnOf, flatPoint, joinQdrant, parseQdrant, QDRANT_ID, qdrantColumn, qdrantKind, qdrantPath, qdrantPlace, qdrantRequest, qdrantType, type QdrantCommand } from '../shared/qdrant'
import { readOnlyObjection } from '../shared/sql'
import type { Cell, DbObject, ResultColumn, ResultSet, ServerInfo, ServerProcess, TableColumn, TableDetail } from '../shared/types'
import { cellSize, clip, emptyResult, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { DbError } from './errors'
import { openDoor, send, type Door } from './http'

type Dict = { [key: string]: Json }
const PAGE = 500
/** How many points show which fields a collection has. */
const SAMPLE = 200
const dict = (value: Json | undefined): Dict => (isObject(value) ? value : {})
const list = (value: Json | undefined): Json[] => (Array.isArray(value) ? value : [])
const text = (value: Json | undefined): string => jsonText(value) ?? ''
const count = (value: Json | undefined): number => (value === undefined || value === null ? 0 : Number(isRaw(value) ? value.rawJSON : value))

export function readQdrantError(status: number, answer: string): DbError {
  let reason = answer.trim().slice(0, 500)
  try { reason = text(dict(dict(readJson(answer))['status'])['error']) || reason } catch { /* Written as text. */ }
  if (status === 401 || /^(?:must provide an api key|invalid api key)/i.test(reason)) return new DbError(/must provide/i.test(reason) ? 'This server needs an API key.' : 'Qdrant did not accept this API key.', { code: 'AUTHENTICATION_FAILED' })
  if (status === 403) return new DbError(`This API key may not do that. ${reason}`.trim(), { code: 'FORBIDDEN' })
  const sort = /No range index for `order_by` key: `(.+?)`/.exec(reason)
  if (sort) return new DbError(`Qdrant sorts only by fields that have an index. Make one with PUT /collections/name/index and { "field_name": "${sort[1]}", "field_schema": "integer" }, or "float" or "datetime".`, { code: 'NO_INDEX' })
  if (status === 404) return new DbError(reason.replace(/^Not found: /, '').replace(/ does not exists!$/, ' does not exist.').replace(/doesn't exist!$/, 'does not exist.'), { code: 'NOT_FOUND' })
  return new DbError(reason ? reason.replace(/^(?:Wrong input|Bad request): /, '') : `The server answered ${status}.`)
}

/** The fields that points have, in the order they were seen, and the vectors after them. */
export function qdrantColumns(rows: Dict[], known: TableColumn[] = []): TableColumn[] {
  const types = new Map(known.map((c) => [c.name, c.type]))
  for (const row of rows) for (const [name, value] of Object.entries(row)) if (name !== 'id') types.set(name, /vector/.test(types.get(name) ?? '') ? types.get(name)! : joinQdrant(types.get(name) ?? '', qdrantType(value)))
  types.delete('id')
  const all = [...types].map(([name, type]) => known.find((k) => k.name === name && k.type === type) ?? qdrantColumn(name, type || 'null', type ? {} : { kind: 'text' }))
  const vector = (c: TableColumn): boolean => /vector/.test(c.type)
  return [QDRANT_ID, ...all.filter((c) => !vector(c)), ...all.filter(vector)]
}

/** The vectors of a collection, by the name of their column. */
function vectorTypes(params: Dict): TableColumn[] {
  const one = (name: string, about: Dict): TableColumn => qdrantColumn(name, `${isObject(about['multivector_config']) ? 'multivector' : 'vector'}(${text(about['size'])})`, { comment: text(about['distance']) })
  const vectors = dict(params['vectors'])
  return [
    ...('size' in vectors ? [one('vector', vectors)] : Object.entries(vectors).map(([name, about]) => one(`vector.${name}`, dict(about)))),
    ...Object.keys(dict(params['sparse_vectors'])).map((name) => qdrantColumn(`vector.${name}`, 'sparse vector')),
  ]
}
const INDEXED: Record<string, string> = { keyword: 'string', text: 'string', uuid: 'string', integer: 'integer', float: 'float', bool: 'boolean', datetime: 'date', geo: 'object' }

/** A connection to Qdrant. The server keeps nothing between requests. */
export class QdrantSession implements DbSession {
  private closed = false
  private readonly stops = new Set<() => void>()
  private version = ''

  private constructor(private readonly options: OpenOptions, private readonly door: Door, private readonly encrypted: boolean) {}

  static async open(options: OpenOptions): Promise<QdrantSession> {
    const { door, encrypted } = await openDoor(options, 'Qdrant takes only one kind at a port, so choose no encryption if your server has none.')
    const session = new QdrantSession(options, door, encrypted)
    try {
      const about = dict(await session.ask('GET', '/'))
      if (!/qdrant/i.test(text(about['title']))) throw new DbError('This is not Qdrant. Its requests go to port 6333, and not to 6334.', { code: 'NOT_QDRANT' })
      session.version = text(about['version'])
      await session.collections()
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

  /** Gives what is in `result`, or the whole answer of what has none. */
  private async ask(method: string, path: string, body?: Json | string): Promise<Json> {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    const { profile: { host, port, statementTimeoutMs }, secrets: { password } } = this.options
    const stopping = new AbortController()
    const timer = statementTimeoutMs > 0 ? setTimeout(() => stopping.abort(new DbError(`Stopped after ${statementTimeoutMs / 1000} seconds, the limit of this connection.`, { code: 'TIMEOUT' })), statementTimeoutMs) : undefined
    const stop = (): void => stopping.abort(new DbError('Cancelled.', { code: 'CANCELLED' }))
    this.stops.add(stop)
    try {
      const { status, answer } = await send(this.door, {
        method, host, port, path, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
        headers: { host: `${host.includes(':') ? `[${host}]` : host}:${port}`, accept: 'application/json', ...(password ? { 'api-key': password } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      }, stopping.signal)
      if (method === 'HEAD') return { exists: status < 300 }
      if (status >= 300) throw readQdrantError(status, answer)
      try { const all = answer ? readJson(answer) : {}; return isObject(all) && 'result' in all ? all['result']! : all } catch { return answer }
    } finally {
      clearTimeout(timer)
      this.stops.delete(stop)
    }
  }

  private async collections(): Promise<string[]> {
    return list(dict(await this.ask('GET', '/collections'))['collections']).map((c) => text(dict(c)['name'])).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
  }

  private parse(sql: string): QdrantCommand {
    let command: QdrantCommand
    try { command = parseQdrant(sql) } catch (error) {
      if (error instanceof ElasticSyntaxError) throw new DbError(error.message, { code: 'SYNTAX', position: error.position })
      throw error
    }
    if (command.body.length > 1) throw new DbError('A request takes one body.')
    return command
  }

  private async run(sql: string): Promise<{ command: QdrantCommand; answer: Json }> {
    const command = this.parse(sql)
    const path = command.path.split('/').map((p) => (/%[\da-f]{2}/i.test(p) ? p : encodeURIComponent(p))).join('/')
    const query = command.query ? `?${/%[\da-f]{2}/i.test(command.query) ? command.query : encodeURI(command.query)}` : ''
    const body = command.body[0]
    if (body && command.method === 'PUT' && /"update_mode"\s*:\s*"insert_only"/.test(body)) await this.refuseKnown(path, dict(readJson(body)))
    return { command, answer: await this.ask(command.method, path + query, body) }
  }

  /** The server passes over an id that is there already without a word, and an older one writes over it. */
  private async refuseKnown(path: string, { points }: Dict): Promise<void> {
    const there = list(await this.ask('POST', path, { ids: list(points).map((p) => dict(p)['id'] ?? null), with_payload: false }))
    if (there.length) throw new DbError(`There is already a point with the id ${text(dict(there[0])['id'])}.`, { code: 'conflict' })
  }

  async execute(sql: string, { maxRows, readOnly = false }: ExecuteOptions): Promise<ResultSet[]> {
    if (/^(?:BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return []
    if (readOnly || this.options.profile.readOnly) {
      const objection = readOnlyObjection(sql, 'qdrant')
      if (objection) throw new DbError(objection, { code: 'READ_ONLY' })
    }
    const started = performance.now()
    const { command, answer } = await this.run(sql)
    const set = this.setOf(sql, command, answer, maxRows)
    set.durationMs = performance.now() - started
    return [set]
  }

  private setOf(sql: string, command: QdrantCommand, answer: Json, maxRows: number): ResultSet {
    const set = emptyResult(sql)
    const { api } = qdrantPlace(command.path)
    const all = dict(answer)
    const body = command.body[0] ? dict(readJson(command.body[0])) : {}
    if (command.method !== 'GET' && /^points(?:\/(?:payload|vectors|batch|delete)(?:\/\w+)?)?$/.test(api) && ('operation_id' in all || (Array.isArray(answer) && api === 'points/batch'))) {
      // How many a filter reached is not said.
      set.affected = Array.isArray(body['points']) ? body['points'].length : Array.isArray(body['operations']) ? 1 : null
      if (set.affected === null) set.notices.push('Qdrant does not say how many points a filter reached.')
      return set
    }
    if (answer === true || 'operation_id' in all) return set
    if (/^points\/(?:scroll|query|search|recommend|discover)$/.test(api) && !/"limit"\s*:/.test(command.body[0] ?? '') && (list(all['points']).length === 10 || list(answer).length === 10)) set.notices.push('Qdrant gives 10 points when a request says no "limit".')
    const points = (found: Json[], more: Dict = {}): Dict[] => found.map((p) => ({ ...more, ...flatPoint(dict(p)) }))
    if (Array.isArray(all['points'])) return fill(set, points(all['points']), maxRows)
    if (Array.isArray(all['groups'])) return fill(set, all['groups'].map(dict).flatMap((g) => points(list(g['hits']), { group: g['id'] ?? null })), maxRows)
    if (Array.isArray(all['hits'])) return fill(set, all['hits'].map(dict), maxRows)
    if (Array.isArray(all['collections'])) return fill(set, all['collections'].map(dict), maxRows)
    if (Array.isArray(all['aliases'])) return fill(set, all['aliases'].map(dict), maxRows)
    if (Array.isArray(answer)) {
      const parts = /\/batch$/.test(api) ? answer.flatMap((part, i) => points(list(isObject(part) ? part['points'] : part), { query: i + 1 })) : null
      return fill(set, parts ?? (api.startsWith('points') ? points(answer) : answer.map((v) => (isObject(v) ? v : { value: v }))), maxRows)
    }
    if (typeof answer === 'string') return fill(set, answer.trimEnd().split('\n').map((line) => ({ answer: line })), maxRows)
    return fill(set, [/^points\/[^/]+$/.test(api) && 'payload' in all ? flatPoint(all) : all], maxRows)
  }

  /** The points that a request finds, for the tab of a collection. */
  async points(sql: string, skip: number): Promise<{ rows: Dict[]; durationMs: number }> {
    const started = performance.now()
    const { path, body } = this.parse(sql)
    const asked = dict(readJson(body[0]!))
    const find = async (more: Dict): Promise<Dict> => dict(await this.ask('POST', path, { ...asked, ...more }))
    const done = (found: Json[]): { rows: Dict[]; durationMs: number } => ({ rows: found.map((p) => flatPoint(dict(p))), durationMs: performance.now() - started })
    if (!skip) return done(list((await find({}))['points']))
    // A sorted search has no place to go on from.
    if (asked['order_by']) return done(list((await find({ limit: count(asked['limit']) + skip }))['points']).slice(skip))
    const from = (await find({ limit: skip, with_payload: false, with_vector: false }))['next_page_offset']
    return done(from === null || from === undefined ? [] : list((await find({ offset: from }))['points']))
  }

  private async *pages(path: string, body: Dict): AsyncGenerator<Dict[]> {
    let from: Json = null
    for (;;) {
      const answer = dict(await this.ask('POST', path, { with_payload: true, ...body, limit: PAGE, ...(from === null ? {} : { offset: from }) }))
      const found = list(answer['points']).map((p) => flatPoint(dict(p)))
      if (found.length) yield found
      from = answer['next_page_offset'] ?? null
      if (from === null) return
    }
  }

  async count(sql: string): Promise<string> {
    return text(dict((await this.run(sql)).answer)['count'])
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const abort = (): void => { void this.cancel() }
    signal.addEventListener('abort', abort, { once: true })
    try {
      const objection = this.options.profile.readOnly ? readOnlyObjection(sql, 'qdrant') : null
      if (objection) throw new DbError(objection, { code: 'READ_ONLY' })
      const command = ((): QdrantCommand | null => { try { return parseQdrant(sql) } catch { return null } })()
      const body = command?.body[0] ? dict(readJson(command.body[0])) : {}
      const { collection, api } = qdrantPlace(command?.path ?? '')
      if (command && api === 'points/scroll' && !('limit' in body) && !('order_by' in body)) {
        // Each point can have fields of its own, so all are looked at once before the first is written.
        let columns = body['with_vector'] === true ? vectorTypes(await this.params(collection)) : []
        for await (const page of this.pages(command.path, { ...body, with_vector: false })) { signal.throwIfAborted(); columns = qdrantColumns(page, columns) }
        const shown = qdrantColumns([], columns).map(({ name, type, kind }): ResultColumn => ({ name, type, kind }))
        await sink.columns(shown)
        for await (const page of this.pages(command.path, body)) { signal.throwIfAborted(); await sink.rows(page.map((row) => shown.map((c) => jsonText(row[c.name])))) }
        return
      }
      const set = (await this.execute(sql, { maxRows: Number.MAX_SAFE_INTEGER })).find((s) => s.columns.length)
      signal.throwIfAborted()
      if (!set) throw new DbError('Only requests that return points can be exported.')
      if (set.truncated) throw new DbError('This result is too large to export. Export the collection itself, or ask for less.')
      await sink.columns(set.columns)
      if (set.rows.length) await sink.rows(set.rows)
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  async cancel(): Promise<void> { for (const stop of this.stops) stop() }
  async useDatabase(): Promise<void> { /* There is only the server. */ }
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.cancel()
    this.door.destroy()
  }

  async serverInfo(): Promise<ServerInfo> {
    return { version: this.version, flavor: 'Qdrant', encrypted: this.encrypted, database: 'server', databases: ['server'], schemas: ['server'], atomic: false }
  }

  private async config(name: string): Promise<Dict> { return dict(await this.ask('GET', qdrantPath(name))) }
  private async params(name: string): Promise<Dict> { return dict(dict((await this.config(name))['config'])['params']) }

  async listObjects(): Promise<DbObject[]> {
    const names = await this.collections()
    const counts = new Map<string, number>()
    const asked = names.slice(0, 200)
    for (let i = 0; i < asked.length; i += 10) await Promise.all(asked.slice(i, i + 10).map(async (name) => { const about = await this.config(name).catch(() => null); if (about) counts.set(name, count(about['points_count'])) }))
    return names.map((name): DbObject => ({ name, kind: 'table', rowEstimate: counts.get(name) ?? null, sizeBytes: null }))
  }

  /** The first points, and some from anywhere, because the last ones added may have other fields. */
  private async sample(name: string, size: number): Promise<Dict[]> {
    const first = list(dict(await this.ask('POST', qdrantPath(name, 'points', 'scroll'), { limit: size, with_payload: true }))['points'])
    const more = first.length < size ? [] : list(dict(await this.ask('POST', qdrantPath(name, 'points', 'query'), { query: { sample: 'random' }, limit: size, with_payload: true }).catch(() => ({})))['points'])
    return [...first, ...more].map((p) => { const { score: _, ...row } = flatPoint({ ...dict(p), score: null }); return row })
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const about = await this.config(table).catch((error: unknown) => { throw error instanceof DbError && error.info.code === 'NOT_FOUND' ? new DbError(`${table} no longer exists.`, { code: 'NOT_FOUND' }) : error })
    const indexed = Object.entries(dict(about['payload_schema'])).map(([field, index]) => ({ field, type: text(dict(index)['data_type']) }))
    // A field inside another one has an index, but no column of its own.
    const known = indexed.filter((i) => !/[.[\]]/.test(i.field)).map((i) => qdrantColumn(columnOf(i.field), INDEXED[i.type] ?? 'string'))
    const columns = qdrantColumns(await this.sample(table, SAMPLE / 2), [...vectorTypes(dict(dict(about['config'])['params'])), ...known])
    return {
      schema, name: table, kind: 'table', columns, foreignKeys: [], referencedBy: [], rowKey: ['id'],
      indexes: indexed.map((i) => ({ name: i.field, columns: [columnOf(i.field)], unique: false, primary: false, method: i.type })),
    }
  }

  async columnNames(): Promise<Record<string, string[]>> {
    const out: Record<string, string[]> = {}
    const names = (await this.collections()).slice(0, 60)
    for (let i = 0; i < names.length; i += 6) await Promise.all(names.slice(i, i + 6).map(async (name) => { out[name] = qdrantColumns(await this.sample(name, 10).catch(() => [])).map((c) => c.name) }))
    return out
  }

  diagram(): Promise<Diagram> { return Promise.reject(new DbError('Collections of Qdrant have no keys to each other, so there is nothing to draw.')) }

  /** The requests that make the same collection without its points. */
  async definition(_schema: string, { name }: { name: string }): Promise<string> {
    const about = await this.config(name)
    const config = dict(about['config'])
    const { hnsw_config: hnsw, quantization_config: quantization } = config
    return [
      qdrantRequest('PUT', qdrantPath(name), { ...dict(config['params']), ...(hnsw ? { hnsw_config: hnsw } : {}), ...(quantization ? { quantization_config: quantization } : {}) }),
      ...Object.entries(dict(about['payload_schema'])).map(([field, index]) => qdrantRequest('PUT', qdrantPath(name, 'index'), { field_name: field, field_schema: dict(index)['params'] ?? dict(index)['data_type'] ?? 'keyword' })),
    ].join('\n\n')
  }

  processes(): Promise<ServerProcess[]> { return Promise.reject(new DbError('Qdrant does not say what it is doing.')) }
  stopProcess(): Promise<void> { return Promise.reject(new DbError('Qdrant cannot stop a request from here.')) }
}

function fill(set: ResultSet, objects: Dict[], maxRows: number): ResultSet {
  const types = new Map<string, string>()
  for (const object of objects) for (const [name, value] of Object.entries(object)) types.set(name, joinQdrant(types.get(name) ?? '', qdrantType(value)))
  const columns = [...types].map(([name, type]): ResultColumn => ({ name, type: type || 'null', kind: name === 'id' ? 'text' : qdrantKind(type) }))
  set.columns = columns
  let size = 0
  for (const object of objects) {
    if (set.rows.length >= maxRows || size > MAX_RESULT_CHARS) { set.truncated = true; return set }
    const cells: Cell[] = columns.map((c) => (maxRows === Number.MAX_SAFE_INTEGER ? jsonText(object[c.name]) : clip(jsonText(object[c.name]))))
    for (const cell of cells) size += cellSize(cell)
    set.rows.push(cells)
  }
  return set
}
