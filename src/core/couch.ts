import type { Diagram } from '../shared/diagram'
import { COUCH_KEYS, couchColumn, couchKind, couchPath, couchPlace, couchType, joinCouch, parseCouch, type CouchCommand } from '../shared/couch'
import { ElasticSyntaxError, elasticRequest, isObject, isRaw, jsonText, readJson, type Json } from '../shared/elastic'
import { readOnlyObjection } from '../shared/sql'
import type { Cell, DbObject, ResultColumn, ResultSet, ServerInfo, ServerProcess, TableColumn, TableDetail } from '../shared/types'
import { cellSize, clip, emptyResult, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { DbError, PartlySaved } from './errors'
import { openDoor, send, type Door } from './http'

type Dict = { [key: string]: Json }
const PAGE = 1000
/** How many documents show which fields a database has. */
const SAMPLE = 200
const dict = (value: Json | undefined): Dict => (isObject(value) ? value : {})
const list = (value: Json | undefined): Json[] => (Array.isArray(value) ? value : [])
const text = (value: Json | undefined): string => jsonText(value) ?? ''
const count = (value: Json | undefined): number => (value === undefined || value === null ? 0 : Number(isRaw(value) ? value.rawJSON : value))

export function readCouchError(status: number, answer: string): DbError {
  let error = ''
  let reason = ''
  try { const all = dict(readJson(answer)); error = text(all['error']); reason = text(all['reason']) } catch { reason = answer.trim().slice(0, 500) }
  if (status === 401 && /incorrect|name or password|jwt|token|session/i.test(reason)) return new DbError('CouchDB did not accept this user name and password.', { code: 'AUTHENTICATION_FAILED' })
  if (status === 401) return new DbError(`This needs a sign-in, or a user with more rights. ${reason}`.trim(), { code: 'AUTHENTICATION_FAILED' })
  if (status === 409) return new DbError('The document is there already, or someone else changed it since you loaded it.', { code: 'conflict' })
  if (error === 'no_usable_index') return new DbError('CouchDB sorts only by fields that have an index. Make one with POST /database/_index and { "index": { "fields": ["name"] } }.', { code: error })
  if (status === 404 && /^(?:missing|deleted)$/.test(reason)) return new DbError('There is no such document.', { code: error })
  return new DbError(reason ? reason.charAt(0).toUpperCase() + reason.slice(1) : `The server answered ${status}.`, error ? { code: error } : {})
}

/** The fields that documents have, in the order they were seen. */
export function couchColumns(documents: Dict[], known: TableColumn[] = []): TableColumn[] {
  const types = new Map(known.map((c) => [c.name, c.type]))
  for (const doc of documents) for (const [name, value] of Object.entries(doc)) types.set(name, joinCouch(types.get(name) ?? '', couchType(value)))
  return [...types].map(([name, type]) => COUCH_KEYS.find((k) => k.name === name) ?? couchColumn(name, type || 'null', type ? {} : { kind: 'text' }))
}

/** A connection to CouchDB. The server keeps nothing between requests. */
export class CouchSession implements DbSession {
  private closed = false
  private readonly stops = new Set<() => void>()
  private version = ''

  private constructor(private readonly options: OpenOptions, private readonly door: Door, private readonly encrypted: boolean) {}

  static async open(options: OpenOptions): Promise<CouchSession> {
    const { door, encrypted } = await openDoor(options, 'CouchDB takes only one kind at a port, so choose no encryption if your server has none.')
    const session = new CouchSession(options, door, encrypted)
    try {
      const about = dict(await session.ask('GET', '/'))
      if (!about['couchdb']) throw new DbError('This is not CouchDB.', { code: 'NOT_COUCH' })
      session.version = text(about['version'])
      await session.databases()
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

  private async ask(method: string, path: string, body?: Json | string): Promise<Json> {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    const { profile: { host, port, user, statementTimeoutMs }, secrets: { password } } = this.options
    // Without a user name, the password is a token (JWT).
    const authorization = user ? `Basic ${Buffer.from(`${user}:${password ?? ''}`).toString('base64')}` : password ? `Bearer ${password}` : null
    const stopping = new AbortController()
    const timer = statementTimeoutMs > 0 ? setTimeout(() => stopping.abort(new DbError(`Stopped after ${statementTimeoutMs / 1000} seconds, the limit of this connection.`, { code: 'TIMEOUT' })), statementTimeoutMs) : undefined
    const stop = (): void => stopping.abort(new DbError('Cancelled.', { code: 'CANCELLED' }))
    this.stops.add(stop)
    try {
      const { status, answer } = await send(this.door, {
        method, host, port, path, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
        headers: { host: `${host.includes(':') ? `[${host}]` : host}:${port}`, accept: 'application/json', ...(authorization ? { authorization } : {}), ...(body === undefined && method !== 'POST' ? {} : { 'content-type': 'application/json' }) },
      }, stopping.signal)
      if (method === 'HEAD') return { exists: status < 300 }
      if (status >= 300) throw readCouchError(status, answer)
      try { return answer ? readJson(answer) : {} } catch { return answer }
    } finally {
      clearTimeout(timer)
      this.stops.delete(stop)
    }
  }

  /** Every database that this user may list, or only the one that was named. */
  private async databases(): Promise<string[]> {
    const only = new URLSearchParams(this.options.profile.options ?? '').get('only')
    if (only) { await this.ask('GET', couchPath(only)); return [only] }
    try { return list(await this.ask('GET', '/_all_dbs')).map(text).filter((n) => !n.startsWith('_')) } catch (error) {
      if (error instanceof DbError && error.info.code === 'AUTHENTICATION_FAILED' && /not a server admin/i.test(error.message) && this.options.profile.user) throw new DbError('Only an admin of this server may list its databases. Enter the name of the database that you may use.', { code: 'NOT_ADMIN' })
      throw error
    }
  }

  /** Runs what was written, and gives the answer as it came. */
  private async run(sql: string): Promise<{ command: CouchCommand; answer: Json }> {
    let command: CouchCommand
    try { command = parseCouch(sql) } catch (error) {
      if (error instanceof ElasticSyntaxError) throw new DbError(error.message, { code: 'SYNTAX', position: error.position })
      throw error
    }
    if (command.body.length > 1) throw new DbError('A request takes one body.')
    const path = command.path.split('/').map((p) => (/%[\da-f]{2}/i.test(p) ? p : encodeURIComponent(p))).join('/')
    const query = command.query ? `?${/%[\da-f]{2}/i.test(command.query) ? command.query : encodeURI(command.query)}` : ''
    if (command.method === 'PATCH') return { command, answer: await this.patch(path, query, command) }
    return { command, answer: await this.ask(command.method, path + query, command.body[0]) }
  }

  private async patch(path: string, query: string, { body }: CouchCommand): Promise<Json> {
    const set = body[0] ? readJson(body[0]) : null
    if (!isObject(set)) throw new DbError('PATCH needs an object with the fields to change.')
    const now = dict(await this.ask('GET', path))
    const rev = new URLSearchParams(query).get('rev')
    if (rev && now['_rev'] !== rev) throw new DbError('Someone else changed this document since you loaded it. Refresh and try again.', { code: 'conflict' })
    // Attachments are kept as they are, because their stubs come along.
    return this.ask('PUT', path, { ...now, ...set, _id: now['_id']!, _rev: now['_rev']! })
  }

  async execute(sql: string, { maxRows, readOnly = false }: ExecuteOptions): Promise<ResultSet[]> {
    if (/^(?:BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return []
    if (readOnly || this.options.profile.readOnly) {
      const objection = readOnlyObjection(sql, 'couch')
      if (objection) throw new DbError(objection, { code: 'READ_ONLY' })
    }
    const started = performance.now()
    const { command, answer } = await this.run(sql)
    const set = this.setOf(sql, command, answer, maxRows)
    set.durationMs = performance.now() - started
    return [set]
  }

  private setOf(sql: string, command: CouchCommand, answer: Json, maxRows: number): ResultSet {
    const set = emptyResult(sql)
    const { api } = couchPlace(command.path)
    const all = dict(answer)
    if (api === '_bulk_docs' && Array.isArray(answer)) {
      const failed = answer.map(dict).filter((r) => r['error'])
      set.affected = answer.length - failed.length
      if (failed.length) throw new PartlySaved(`${failed.length} of ${answer.length} were refused. ${failed[0]!['error'] === 'conflict' ? `There is already a document with the _id ${text(failed[0]!['id'])}.` : text(failed[0]!['reason'])}`, { code: text(failed[0]!['error']), detail: `${set.affected} of them were saved.` }, set.affected)
      return set
    }
    if (command.method !== 'GET' && all['ok'] === true && 'rev' in all) { set.affected = 1; if (command.method === 'POST') set.insertId = text(all['id']); return set }
    if (Array.isArray(all['docs'])) {
      if (typeof all['warning'] === 'string' && !/^no matching index/i.test(all['warning'])) set.notices.push(all['warning'])
      if (!/"limit"\s*:/.test(command.body[0] ?? '') && all['docs'].length === 25) set.notices.push('CouchDB gives 25 documents when a request says no "limit".')
      return fill(set, all['docs'].map(dict), maxRows)
    }
    if (Array.isArray(all['rows'])) {
      const rows = all['rows'].map(dict)
      if (api === '_all_docs' && rows.some((r) => isObject(r['doc']))) return fill(set, rows.flatMap((r) => (isObject(r['doc']) ? [r['doc']] : [])), maxRows)
      return fill(set, rows.map((r) => (api === '_all_docs' ? { _id: r['id'] ?? r['key'] ?? null, _rev: dict(r['value'])['rev'] ?? null } : r)), maxRows)
    }
    if (Array.isArray(all['results'])) return fill(set, all['results'].map(dict), maxRows)
    if (Array.isArray(answer)) return fill(set, answer.map((v) => (isObject(v) ? (isObject(v['info']) ? { key: v['key'] ?? null, ...v['info'] } : v) : { name: v })), maxRows)
    if (typeof answer === 'string') return fill(set, answer.trimEnd().split('\n').map((line) => ({ answer: line })), maxRows)
    if ('_id' in all) return fill(set, [all], maxRows)
    if (Object.keys(all).length === 1 && all['ok'] === true) return set
    return fill(set, [all], maxRows)
  }

  /** The documents that a request finds, for the tab of a database. */
  async documents(sql: string): Promise<{ documents: Dict[]; durationMs: number }> {
    const started = performance.now()
    return { documents: list(dict((await this.run(sql)).answer)['docs']).map(dict), durationMs: performance.now() - started }
  }

  /** Every page of a search, one after the other. */
  private async *pages(path: string, body: Dict): AsyncGenerator<Dict[]> {
    let bookmark: Json = null
    for (;;) {
      const answer = dict(await this.ask('POST', path, { ...body, limit: PAGE, ...(bookmark ? { bookmark } : {}) }))
      const found = list(answer['docs']).map(dict)
      if (found.length) yield found
      if (found.length < PAGE || !answer['bookmark'] || answer['bookmark'] === bookmark) return
      bookmark = answer['bookmark']
    }
  }

  async count(sql: string): Promise<string> {
    const command = parseCouch(sql)
    if (command.method === 'GET') {
      const [info, design] = await Promise.all([this.ask('GET', command.path), this.ask('GET', `${command.path}/_design_docs?limit=0`)])
      return String(count(dict(info)['doc_count']) - count(dict(design)['total_rows']))
    }
    let found = 0
    for await (const page of this.pages(command.path, dict(readJson(command.body[0]!)))) found += page.length
    return String(found)
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const abort = (): void => { void this.cancel() }
    signal.addEventListener('abort', abort, { once: true })
    try {
      const objection = this.options.profile.readOnly ? readOnlyObjection(sql, 'couch') : null
      if (objection) throw new DbError(objection, { code: 'READ_ONLY' })
      const command = ((): CouchCommand | null => { try { return parseCouch(sql) } catch { return null } })()
      const body = command?.body[0] ? dict(readJson(command.body[0])) : {}
      if (command && couchPlace(command.path).api === '_find' && !('limit' in body)) {
        // Each document can have fields of its own, so all are looked at once before the first is written.
        let columns: TableColumn[] = []
        for await (const page of this.pages(command.path, body)) { signal.throwIfAborted(); columns = couchColumns(page, columns) }
        const shown = columns.map(({ name, type, kind }): ResultColumn => ({ name, type, kind }))
        await sink.columns(shown)
        for await (const page of this.pages(command.path, body)) { signal.throwIfAborted(); await sink.rows(page.map((doc) => shown.map((c) => jsonText(doc[c.name])))) }
        return
      }
      const set = (await this.execute(sql, { maxRows: Number.MAX_SAFE_INTEGER })).find((s) => s.columns.length)
      signal.throwIfAborted()
      if (!set) throw new DbError('Only requests that return documents can be exported.')
      if (set.truncated) throw new DbError('This result is too large to export. Export the database itself, or ask for less.')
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
    return { version: this.version, flavor: 'CouchDB', encrypted: this.encrypted, database: 'server', databases: ['server'], schemas: ['server'], atomic: false }
  }

  async listObjects(): Promise<DbObject[]> {
    const names = await this.databases()
    const info = new Map<string, Dict>()
    const parts = Array.from({ length: Math.ceil(names.length / 100) }, (_, i) => names.slice(i * 100, i * 100 + 100))
    for (const keys of parts) for (const one of list(await this.ask('POST', '/_dbs_info', { keys }).catch(() => [])).map(dict)) info.set(text(one['key']), dict(one['info']))
    return names.map((name): DbObject => { const own = info.get(name); return { name, kind: 'table', rowEstimate: own ? count(own['doc_count']) : null, sizeBytes: own ? count(dict(own['sizes'])['file']) : null } }).sort((a, b) => a.name.localeCompare(b.name))
  }

  private async sample(name: string, size: number): Promise<Dict[]> {
    const ask = async (descending: boolean): Promise<Dict[]> => list(dict(await this.ask('POST', `${couchPath(name)}/_find`, { selector: { _id: { $gt: null } }, sort: [{ _id: descending ? 'desc' : 'asc' }], limit: size }))['docs']).map(dict)
    const first = await ask(false)
    return first.length < size ? first : [...first, ...await ask(true)]
  }

  private async indexes(name: string): Promise<Dict[]> {
    return list(dict(await this.ask('GET', `${couchPath(name)}/_index`).catch(() => ({})))['indexes']).map(dict).filter((i) => i['ddoc'])
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const documents = await this.sample(table, SAMPLE / 2).catch((error: unknown) => { throw error instanceof DbError && /does not exist/i.test(error.message) ? new DbError(`${table} no longer exists.`, { code: 'NOT_FOUND' }) : error })
    return {
      schema, name: table, kind: 'table', columns: couchColumns(documents, COUCH_KEYS), foreignKeys: [], referencedBy: [], rowKey: ['_id', '_rev'],
      indexes: (await this.indexes(table)).map((i) => ({ name: text(i['name']), columns: list(dict(i['def'])['fields']).map((f) => (isObject(f) ? Object.keys(f)[0]! : text(f))), unique: false, primary: false, method: text(i['type']) })),
    }
  }

  async columnNames(): Promise<Record<string, string[]>> {
    const out: Record<string, string[]> = {}
    const names = (await this.databases()).slice(0, 60)
    for (let i = 0; i < names.length; i += 6) await Promise.all(names.slice(i, i + 6).map(async (name) => { out[name] = couchColumns(await this.sample(name, 10).catch(() => []), COUCH_KEYS).map((c) => c.name) }))
    return out
  }

  diagram(): Promise<Diagram> { return Promise.reject(new DbError('Databases of CouchDB have no keys to each other, so there is nothing to draw.')) }

  /** The requests that make the same database without its documents, with its views and indexes. */
  async definition(_schema: string, { name }: { name: string }): Promise<string> {
    const design = list(dict(await this.ask('GET', `${couchPath(name)}/_design_docs?include_docs=true`))['rows']).map((r) => dict(dict(r)['doc']))
    const indexes = await this.indexes(name)
    const made = new Set(indexes.map((i) => text(i['ddoc'])))
    return [
      `PUT ${couchPath(name)}`,
      ...indexes.map((i) => elasticRequest('POST', `${couchPath(name)}/_index`, { index: i['def']!, name: i['name']!, ddoc: text(i['ddoc']).replace('_design/', ''), type: i['type']! })),
      ...design.filter((d) => !made.has(text(d['_id']))).map(({ _rev, _id, ...rest }) => elasticRequest('PUT', `${couchPath(name)}/_design/${encodeURIComponent(text(_id).replace('_design/', ''))}`, rest)),
    ].join('\n\n')
  }

  async processes(): Promise<ServerProcess[]> {
    const now = Date.now() / 1000
    return list(await this.ask('GET', '/_active_tasks')).map(dict).map((t): ServerProcess => ({
      id: text(t['pid']), user: text(t['user']), from: '', database: text(t['database']).replace(/^shards\/[^/]+\/|\.\d+$/g, ''), app: '', state: 'running',
      detail: `${text(t['type'])}${t['progress'] === undefined ? '' : `, ${text(t['progress'])}% done`}`, seconds: Math.max(0, Math.floor(now - count(t['started_on']))), sql: text(t['design_document']) || text(t['doc_id']), blockedBy: [],
    }))
  }
  stopProcess(): Promise<void> { return Promise.reject(new DbError('CouchDB cannot stop a task of its own from here.')) }
}

function fill(set: ResultSet, objects: Dict[], maxRows: number): ResultSet {
  const columns = couchColumns(objects)
  set.columns = columns.map(({ name, type }) => ({ name, type, kind: couchKind(type) }))
  let size = 0
  for (const object of objects) {
    if (set.rows.length >= maxRows || size > MAX_RESULT_CHARS) { set.truncated = true; return set }
    const cells: Cell[] = columns.map((c) => (maxRows === Number.MAX_SAFE_INTEGER ? jsonText(object[c.name]) : clip(jsonText(object[c.name]))))
    for (const cell of cells) size += cellSize(cell)
    set.rows.push(cells)
  }
  return set
}
