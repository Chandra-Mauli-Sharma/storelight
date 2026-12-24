import { request as httpRequest, type IncomingMessage } from 'node:http'
import type { Diagram } from '../shared/diagram'
import {
  definitionPath, elasticColumn, elasticKind, elasticRequest, ElasticSyntaxError, endpointOf, ID_COLUMN, isObject, isRaw, jsonText, parseElastic, readJson, STREAM, type ElasticCommand, type Json,
} from '../shared/elastic'
import type { Cell, DbErrorInfo, DbObject, ObjectKind, ResultColumn, ResultSet, ServerInfo, ServerProcess, TableColumn, TableDetail } from '../shared/types'
import { cellSize, clip, emptyResult, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { DbError } from './errors'
import { openDoor, type Door } from './http'

type Dict = { [key: string]: Json }
export interface ElasticHit { id: string; index: string; fields: Dict }

const PAGE = 1000
/** An answer is read whole, because JSON has to be, so there is a limit to it. */
const MAX_ANSWER = 200 * 1024 * 1024
const dict = (value: Json | undefined): Dict => (isObject(value) ? value : {})
const list = (value: Json | undefined): Json[] => (Array.isArray(value) ? value : [])
const text = (value: Json | undefined): string => jsonText(value) ?? ''
const count = (value: Json | undefined): number => (value === undefined || value === null ? 0 : Number(isRaw(value) ? value.rawJSON : value))

/** The kind of a field, and the keyword that comes with a text, such as "text, keyword". */
function typeOf(mapping: Dict): string {
  const type = text(mapping['type']) || 'object'
  const inner = Object.entries(dict(mapping['fields'])).find(([, f]) => /^(?:keyword|wildcard|constant_keyword)$/.test(text(dict(f)['type'])))
  return inner ? `${type}, ${inner[0]}` : type
}

/** The names of the fields inside an object, with a dot before each part. */
function* leaves(properties: Dict, before = ''): Generator<string> {
  for (const [name, value] of Object.entries(properties)) {
    const inner = dict(value)['properties']
    if (isObject(inner)) yield* leaves(inner, `${before}${name}.`)
    else yield before + name
  }
}

function columnsOf(properties: Dict): TableColumn[] {
  return Object.entries(properties).map(([name, value]) => {
    const inner = [...leaves(dict(dict(value)['properties']), `${name}.`)]
    return elasticColumn(name, typeOf(dict(value)), inner.length ? { comment: `Holds ${inner.slice(0, 12).join(', ')}${inner.length > 12 ? ` and ${inner.length - 12} more` : ''}` } : {})
  })
}

/** What a field that is not in the mapping seems to hold. */
export function guessType(value: Json): string {
  if (Array.isArray(value)) return value.length ? guessType(value[0]!) : ''
  if (value === null) return ''
  if (typeof value === 'boolean') return 'boolean'
  if (typeof value === 'number' || isRaw(value)) return 'double'
  return typeof value === 'string' ? 'keyword' : 'object'
}

const hitOf = (value: Json): ElasticHit => {
  const hit = dict(value)
  return { id: text(hit['_id']), index: text(hit['_index']), fields: { ...dict(hit['_source']), ...dict(hit['fields']) } }
}

/** The server counts in decimals, so the sum of whole numbers comes as 38.0 or 1.2E9. */
const short = (value: Json): Json => (isRaw(value) && Number.isSafeInteger(Number(value.rawJSON)) ? Number(value.rawJSON) : value)

/** Every combination of buckets becomes a row, with a column for each level and each number. */
export function bucketRows(aggregations: Dict): { columns: string[]; rows: Dict[] } {
  const columns: string[] = []
  const add = (name: string): string => { if (!columns.includes(name)) columns.push(name); return name }
  const plain = (name: string, value: Dict): Dict => {
    if ('value' in value) return { [add(name)]: value['value_as_string'] ?? short(value['value']!) }
    if (isObject(value['values'])) return Object.fromEntries(Object.entries(value['values']).map(([k, v]) => [add(`${name}.${k}`), short(v)]))
    if (isObject(value['hits'])) return { [add(name)]: list(value['hits']['hits']).map((h) => dict(h)['_source'] ?? null) }
    return Object.fromEntries(Object.entries(value).filter(([k, v]) => !k.endsWith('_as_string') && !isObject(v)).map(([k, v]) => [add(`${name}.${k}`), short(v)]))
  }
  const walk = (value: Dict, before: Dict): Dict[] => {
    let own: Dict = {}
    const inner: [string, Dict][] = []
    for (const [name, agg] of Object.entries(value)) {
      if (!isObject(agg)) continue
      const type = agg['buckets']
      if (type !== undefined) inner.push([name, agg])
      else if ('doc_count' in agg) {
        // One bucket, such as of a filter.
        const [first = {}] = walk(agg, {})
        own = { ...own, [add(name)]: agg['doc_count']!, ...first }
      } else own = { ...own, ...plain(name, agg) }
    }
    const base = { ...before, ...own }
    if (!inner.length) return [base]
    return inner.flatMap(([name, agg]) => {
      const buckets = agg['buckets']!
      const all: [Json, Dict][] = Array.isArray(buckets) ? buckets.map((b) => { const d = dict(b); return [d['key_as_string'] ?? d['key'] ?? null, d] }) : Object.entries(dict(buckets)).map(([k, b]) => [k, dict(b)])
      return all.flatMap(([key, bucket]) => {
        const keys: Dict = isObject(key) ? Object.fromEntries(Object.entries(key).map(([k, v]) => [add(k), v])) : { [add(name)]: key }
        const deeper = Object.values(bucket).some((v) => isObject(v) && v['buckets'] !== undefined)
        add(deeper ? `${name} count` : 'count')
        return walk(bucket, { ...base, ...keys, [deeper ? `${name} count` : 'count']: bucket['doc_count'] ?? null })
      })
    })
  }
  const rows = walk(aggregations, {})
  // Counts read best after what they count.
  return { columns: [...columns.filter((c) => c !== 'count'), ...columns.filter((c) => c === 'count')], rows }
}

export function readElasticError(status: number, answer: string, command: ElasticCommand | null, sql: string): DbError {
  let error: Dict = {}
  try {
    const all = dict(readJson(answer))
    error = isObject(all['error']) ? all['error'] : { reason: all['error'] ?? all['message'] ?? answer.slice(0, 500) }
  } catch { error = { reason: answer.trim().slice(0, 500) || `The server answered ${status}.` } }
  if (status === 401) return new DbError('The server did not accept this user name and password.', { code: 'AUTHENTICATION_FAILED' })
  const cause = dict(list(dict(list(error['failed_shards'])[0])['root_cause'])[0] ?? dict(list(error['failed_shards'])[0])['reason'])
  let message = text(cause['reason']) || text(error['reason']) || `The server answered ${status}.`
  const type = text(cause['type']) || text(error['type'])
  const deeper = dict(error['caused_by'])
  if (/failed to parse|compile error|runtime error/i.test(message) && text(deeper['reason'])) message += `: ${text(deeper['reason'])}`
  const info: { code?: string; position?: number } = type ? { code: type } : {}
  if (status === 403 && /security/.test(type)) return new DbError(`This user may not do that. ${message}`, { code: type })
  if (type === 'version_conflict_engine_exception') return new DbError(/already exists/.test(message) ? 'There is already a document with this _id.' : 'Someone else changed this document at the same time.', { code: type })
  // SQL and ES|QL say where, counted from 1. Requests are sent without their spaces, so those places mean nothing.
  const at = /line (\d+):(\d+): ([\s\S]*)/.exec(message)
  if (at && command && command.type !== 'request') {
    const lines = sql.split('\n')
    info.position = lines.slice(0, Number(at[1]) - 1).reduce((n, l) => n + l.length + 1, 0) + Number(at[2]) - 1
    message = at[3]!
  }
  return new DbError(message.replace(/\n at \[Source:[\s\S]*$/, '').replace(/ expecting \{[\s\S]{200,}\}/, ''), info)
}

/** A connection to Elasticsearch or OpenSearch. The server keeps nothing between requests. */
export class ElasticSession implements DbSession {
  private closed = false
  private stop: (() => void) | null = null
  private opensearch = false
  private version = ''
  private cluster = ''

  private constructor(private readonly options: OpenOptions, private readonly door: Door, private readonly encrypted: boolean) {}

  static async open(options: OpenOptions): Promise<ElasticSession> {
    const { door, encrypted } = await openDoor(options, 'Elasticsearch usually takes only one kind at a port, so choose no encryption if your server has none.')
    const session = new ElasticSession(options, door, encrypted)
    try {
      const about = dict(await session.ask('GET', '/'))
      const version = dict(about['version'])
      if (!version['number']) throw new DbError('This is not Elasticsearch or OpenSearch.')
      session.version = text(version['number'])
      session.opensearch = text(version['distribution']) === 'opensearch'
      session.cluster = text(about['cluster_name'])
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

  private async send(method: string, path: string, body?: string): Promise<{ status: number; answer: string }> {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    const { profile, secrets } = this.options
    const host = profile.host.includes(':') ? `[${profile.host}]` : profile.host
    // Without a user name, the password is an API key.
    const authorization = profile.user ? `Basic ${Buffer.from(`${profile.user}:${secrets.password ?? ''}`).toString('base64')}` : secrets.password ? `ApiKey ${secrets.password}` : null
    return new Promise((resolve, reject) => {
      const req = httpRequest({
        agent: this.door, method, host: profile.host, port: profile.port, path,
        headers: { host: `${host}:${profile.port}`, 'user-agent': 'Storelight', accept: 'application/json', ...(authorization ? { authorization } : {}), ...(body !== undefined ? { 'content-type': /\/_(?:bulk|msearch)\b/.test(path) ? 'application/x-ndjson' : 'application/json', 'content-length': Buffer.byteLength(body) } : {}) },
      })
      const timer = profile.statementTimeoutMs > 0 ? setTimeout(() => { req.destroy(new DbError(`Stopped after ${profile.statementTimeoutMs / 1000} seconds, the limit of this connection.`, { code: 'TIMEOUT' })) }, profile.statementTimeoutMs) : undefined
      const done = (): void => { clearTimeout(timer); this.stop = null }
      // The server stops a search when nobody waits for it any more.
      this.stop = () => req.destroy(new DbError('Cancelled.', { code: 'CANCELLED' }))
      req.on('error', (error) => { done(); reject(error) })
      req.on('response', (response: IncomingMessage) => {
        const parts: Buffer[] = []
        let size = 0
        response.on('data', (part: Buffer) => {
          size += part.length
          if (size > MAX_ANSWER) req.destroy(new DbError('This answer is larger than 200 MB. Ask for less at a time.'))
          else parts.push(part)
        })
        response.on('error', (error) => { done(); reject(error) })
        response.on('end', () => { done(); resolve({ status: response.statusCode ?? 0, answer: Buffer.concat(parts).toString() }) })
      })
      req.end(body)
    })
  }

  private async ask(method: string, path: string, body?: Json | string, command: ElasticCommand | null = null, sql = ''): Promise<Json> {
    const { status, answer } = await this.send(method, path, body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body))
    if (method === 'HEAD') return { exists: status < 300 }
    if (status >= 300) throw readElasticError(status, answer, command, sql)
    if (!answer) return {}
    try { return readJson(answer) } catch { return answer }
  }

  /** Runs what was written, and gives the answer as it came. */
  private async run(sql: string): Promise<{ command: ElasticCommand; answer: Json }> {
    const command = read(sql)
    if (command.type === 'request') return { command, answer: await this.request(command, sql) }
    if (command.type === 'sql') {
      return { command, answer: await this.ask('POST', this.opensearch ? '/_plugins/_sql' : '/_sql?format=json', this.opensearch ? { query: command.text } : { query: command.text, fetch_size: PAGE }, command, sql) }
    }
    if (this.opensearch) throw new DbError('OpenSearch has no ES|QL. Use SELECT or a request.')
    return { command, answer: await this.ask('POST', '/_query?format=json', { query: command.text }, command, sql) }
  }

  private request(command: Extract<ElasticCommand, { type: 'request' }>, sql: string): Promise<Json> {
    const { api } = endpointOf(command.path)
    const lines = api === '_bulk' || api === '_msearch'
    if (command.body.length > 1 && !lines) throw new DbError('This request takes one body. Only _bulk and _msearch take several.')
    let { query } = command
    if (/^_(?:cat|sql|query)$/.test(api) && !/(?:^|&)format=/.test(query)) query = [query, 'format=json'].filter(Boolean).join('&')
    const body = command.body.length ? command.body.join('\n') + (lines ? '\n' : '') : undefined
    const path = command.path.split('/').map((p) => (/%[\da-f]{2}/i.test(p) ? p : encodeURI(p))).join('/')
    return this.ask(command.method, query ? `${path}?${encodeURI(decodeSafe(query))}` : path, body, command, sql)
  }

  async execute(sql: string, { maxRows }: ExecuteOptions): Promise<ResultSet[]> {
    if (/^(?:BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return []
    const started = performance.now()
    const { command, answer } = await this.run(sql)
    const sets = this.setsOf(sql, command, answer, maxRows)
    const cursor = isObject(answer) ? answer['cursor'] : undefined
    if (command.type === 'sql' && typeof cursor === 'string' && !this.opensearch) await this.moreRows(sets[0]!, cursor, maxRows)
    for (const set of sets) set.durationMs = performance.now() - started
    return sets
  }

  private async moreRows(set: ResultSet, first: string, maxRows: number): Promise<void> {
    let cursor: string | null = first
    while (cursor && set.rows.length < maxRows) {
      const more = dict(await this.ask('POST', '/_sql?format=json', { cursor }))
      fill(set, list(more['rows']).map((r) => list(r)), maxRows)
      cursor = typeof more['cursor'] === 'string' ? more['cursor'] : null
    }
    if (cursor) { set.truncated = true; await this.ask('POST', '/_sql/close', { cursor }).catch(() => {}) }
  }

  private setsOf(sql: string, command: ElasticCommand, answer: Json, maxRows: number): ResultSet[] {
    const set = emptyResult(sql)
    const all = dict(answer)
    const columns = all['columns'] ?? all['schema']
    const table = all['rows'] ?? all['values'] ?? all['datarows']
    if (Array.isArray(columns) && Array.isArray(table)) {
      set.columns = columns.map((c) => { const type = text(dict(c)['type']); return { name: text(dict(c)['alias']) || text(dict(c)['name']), type, kind: elasticKind(type) } })
      fill(set, table.map((r) => list(r)), maxRows)
      return [set]
    }
    if (command.type !== 'request') return [fromObjects(set, [all], maxRows)]
    const { method } = command
    const { api } = endpointOf(command.path)
    if (isObject(all['hits']) || isObject(all['aggregations'])) return this.fromSearch(sql, all, maxRows)
    if (api === '_msearch' && Array.isArray(all['responses'])) {
      return all['responses'].flatMap((r) => {
        const error = dict(r)['error']
        if (error) throw readElasticError(count(dict(r)['status']), JSON.stringify({ error }), command, sql)
        return this.fromSearch(sql, dict(r), maxRows)
      })
    }
    if (api === '_bulk') {
      const items = list(all['items']).map((i) => dict(Object.values(dict(i))[0]))
      const failed = items.filter((i) => i['error'])
      set.affected = items.filter((i) => count(i['status']) < 300).length
      if (failed.length) {
        const first = readElasticError(count(failed[0]!['status']), JSON.stringify({ error: failed[0]!['error'] }), command, sql)
        throw new PartlySaved(`${failed.length} of ${items.length} were refused. ${first.message}`, { ...(first.info.code ? { code: first.info.code } : {}), detail: `${set.affected} of them were saved.` }, set.affected)
      }
      return [set]
    }
    if (method !== 'GET' && typeof all['result'] === 'string' && '_id' in all) {
      set.affected = all['result'] === 'noop' || all['result'] === 'not_found' ? 0 : 1
      if (all['result'] === 'created') set.insertId = text(all['_id'])
      return [set]
    }
    if (/^_(?:update_by_query|delete_by_query|reindex)$/.test(api) && 'total' in all) {
      set.affected = count(all['updated']) + count(all['deleted']) + count(all['created'])
      return [set]
    }
    if (Array.isArray(all['docs'])) return [fromHits(set, all['docs'].map(hitOf), maxRows)]
    if ('_source' in all && '_id' in all) return [fromHits(set, [hitOf(all)], maxRows)]
    if (Array.isArray(answer) && answer.every(isObject)) return [fromObjects(set, answer, maxRows)]
    if (typeof answer === 'string') { set.columns = [{ name: 'answer', type: 'text', kind: 'text' }]; fill(set, answer.trimEnd().split('\n').map((l) => [l]), maxRows); return [set] }
    if (api === '_count' || (Object.keys(all).length <= 8 && Object.values(all).every((v) => !isObject(v) && !Array.isArray(v)))) return [fromObjects(set, [api === '_count' ? { count: all['count'] ?? null } : all], maxRows)]
    set.columns = [{ name: 'answer', type: 'object', kind: 'json' }]
    fill(set, [[JSON.stringify(answer, null, 2)]], maxRows)
    return [set]
  }

  private fromSearch(sql: string, all: Dict, maxRows: number): ResultSet[] {
    const hits = list(dict(all['hits'])['hits'])
    const out: ResultSet[] = []
    if (isObject(all['aggregations'])) {
      const { columns, rows } = bucketRows(all['aggregations'])
      const set = emptyResult(sql)
      set.columns = columns.map((name) => { const type = guessType(rows.find((r) => r[name] != null)?.[name] ?? null); return { name, type, kind: elasticKind(type) } })
      fill(set, rows.map((r) => columns.map((c) => r[c] ?? null)), maxRows)
      out.push(set)
    }
    if (hits.length || !out.length) out.push(fromHits(emptyResult(sql), hits.map(hitOf), maxRows))
    const { failed } = dict(all['_shards'])
    if (count(failed)) out[0]!.notices.push(`${text(failed)} parts of the index did not answer, so documents can be missing.`)
    if (all['timed_out'] === true) out[0]!.notices.push('The search ran out of time, so documents can be missing.')
    return out
  }

  /** The documents that a search finds, for the tab of an index. */
  async documents(sql: string): Promise<{ hits: ElasticHit[]; durationMs: number }> {
    const started = performance.now()
    const { answer } = await this.run(sql)
    return { hits: list(dict(dict(answer)['hits'])['hits']).map(hitOf), durationMs: performance.now() - started }
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const abort = (): void => { this.stop?.() }
    signal.addEventListener('abort', abort, { once: true })
    try {
      let command: ElasticCommand | null = null
      try { command = parseElastic(sql) } catch { /* Running it says what is wrong. */ }
      if (command?.type === 'request' && endpointOf(command.path).api === '_search' && !/size=/.test(command.query)) {
        const body = command.body[0] ? dict(readJson(command.body[0])) : {}
        if (!('size' in body) && !('aggs' in body) && !('aggregations' in body) && !('from' in body)) return await this.streamAll(command.path, command.query, body, sink, signal)
      }
      const sets = await this.execute(sql, { maxRows: Number.MAX_SAFE_INTEGER })
      signal.throwIfAborted()
      const set = sets.find((s) => s.columns.length)
      if (!set) throw new DbError('Only requests that return rows can be exported.')
      if (set.truncated) throw new DbError('This result is too large to export. Export the index itself, or ask for less.')
      await sink.columns(set.columns)
      if (set.rows.length) await sink.rows(set.rows)
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  /** Reads every document that a search finds, as they were when it began. */
  private async streamAll(path: string, query: string, body: Dict, sink: StreamSink, signal: AbortSignal): Promise<void> {
    let scroll: string | null = null
    try {
      const { index } = endpointOf(path)
      const known = index ? columnsOf(await this.properties(index)) : []
      let answer = dict(await this.ask('POST', `${path}?${[query, 'scroll=5m'].filter(Boolean).join('&')}`, { sort: ['_doc'], ...body, size: PAGE }))
      let columns: ResultColumn[] | null = null
      for (;;) {
        scroll = text(answer['_scroll_id']) || null
        const hits = list(dict(answer['hits'])['hits']).map(hitOf)
        if (!columns) {
          columns = [ID_COLUMN, ...known].map(({ name, type, kind }) => ({ name, type, kind }))
          for (const c of columnsIn(hits)) if (!columns.some((k) => k.name === c.name)) columns.push(c)
          await sink.columns(columns)
        }
        if (!hits.length) return
        await sink.rows(hits.map((h) => columns!.map((c) => (c.name === '_id' ? h.id : jsonText(h.fields[c.name])))))
        signal.throwIfAborted()
        answer = dict(await this.ask('POST', '/_search/scroll', { scroll: '5m', scroll_id: scroll }))
      }
    } finally {
      if (scroll && !this.closed) await this.ask('DELETE', '/_search/scroll', { scroll_id: scroll }).catch(() => {})
    }
  }

  async cancel(): Promise<void> { this.stop?.() }
  async useDatabase(): Promise<void> { /* There is only one. */ }
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.stop?.()
    this.door.destroy()
  }

  async serverInfo(): Promise<ServerInfo> {
    const name = this.cluster || 'cluster'
    return { version: this.version, flavor: this.opensearch ? 'OpenSearch' : 'Elasticsearch', encrypted: this.encrypted, database: name, databases: [name], schemas: [name], atomic: false }
  }

  async listObjects(): Promise<DbObject[]> {
    const indices = list(await this.ask('GET', '/_cat/indices?format=json&bytes=b&h=index,docs.count,store.size,status')).map(dict)
    const streams = await this.streams()
    const aliases = new Set(list(await this.ask('GET', '/_cat/aliases?format=json&h=alias')).map((a) => text(dict(a)['alias'])))
    const own = (name: string): boolean => !name.startsWith('.')
    return [
      ...indices.filter((i) => own(text(i['index']))).map((i): DbObject => ({ name: text(i['index']), kind: 'table', rowEstimate: i['docs.count'] == null ? null : count(i['docs.count']), sizeBytes: i['store.size'] == null ? null : count(i['store.size']) })),
      ...[...streams].filter(own).map((name): DbObject => ({ name, kind: 'table', signature: STREAM, rowEstimate: null, sizeBytes: null })),
      ...[...aliases].filter(own).map((name): DbObject => ({ name, kind: 'view', rowEstimate: null, sizeBytes: null })),
    ].sort((a, b) => a.name.localeCompare(b.name))
  }

  /** Not every server has data streams, and not every user may see them. */
  private async streams(): Promise<Set<string>> {
    const answer = await this.ask('GET', '/_data_stream').catch(() => ({}))
    return new Set(list(dict(answer)['data_streams']).map((s) => text(dict(s)['name'])))
  }

  /** The fields of an index, and of every index behind an alias or a pattern. */
  private async properties(name: string): Promise<Dict> {
    const answer = dict(await this.ask('GET', `${definitionPath(name)}/_mapping`))
    return Object.assign({}, ...Object.values(answer).map((i) => dict(dict(dict(i)['mappings'])['properties']))) as Dict
  }

  private async kindOf(name: string): Promise<{ kind: ObjectKind; stream: boolean; indices: string[] }> {
    const answer = dict(await this.ask('GET', `${definitionPath(name)}/_alias`).catch((error: unknown) => {
      if (error instanceof DbError && error.info.code === 'index_not_found_exception') throw new DbError(`${name} no longer exists.`, { code: 'NOT_FOUND' })
      throw error
    }))
    const indices = Object.keys(answer)
    if (indices.length === 1 && indices[0] === name) return { kind: 'table', stream: false, indices }
    return (await this.streams()).has(name) ? { kind: 'table', stream: true, indices } : { kind: 'view', stream: false, indices }
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const { kind, stream } = await this.kindOf(table)
    const columns = columnsOf(await this.properties(table))
    return {
      schema, name: table, kind, columns: [ID_COLUMN, ...columns], indexes: [], foreignKeys: [], referencedBy: [],
      // A data stream only takes new documents, and behind an alias there can be several indices.
      rowKey: kind === 'table' && !stream ? ['_id'] : [],
    }
  }

  diagram(): Promise<Diagram> { return Promise.reject(new DbError('An index has no keys to other ones, so there is nothing to draw.')) }

  async columnNames(): Promise<Record<string, string[]>> {
    const answer = dict(await this.ask('GET', '/_mapping'))
    const out: Record<string, string[]> = Object.create(null)
    for (const [name, value] of Object.entries(answer)) if (!name.startsWith('.')) out[name] = [...leaves(dict(dict(dict(value)['mappings'])['properties']))]
    return { ...out }
  }

  async definition(_schema: string, { name }: { name: string }): Promise<string> {
    const { kind, stream, indices } = await this.kindOf(name)
    const answer = dict(await this.ask('GET', definitionPath(name)))
    if (kind === 'view') return elasticRequest('POST', '/_aliases', { actions: indices.map((index) => ({ add: { index, alias: name, ...dict(dict(dict(answer[index])['aliases'])[name]) } })) })
    if (stream) return `# The indices behind the data stream ${name} are ${indices.join(', ')}.\n${elasticRequest('PUT', `/_data_stream/${encodeURIComponent(name)}`)}`
    const { mappings = {}, settings, aliases } = dict(answer[name])
    const index = { ...dict(dict(settings)['index']) }
    // The server gives these out itself.
    for (const key of ['uuid', 'creation_date', 'provided_name', 'version', 'resize', 'history']) delete index[key]
    return elasticRequest('PUT', definitionPath(name), { settings: { index }, ...(Object.keys(dict(aliases)).length ? { aliases: aliases! } : {}), mappings })
  }

  async processes(): Promise<ServerProcess[]> {
    const answer = dict(await this.ask('GET', '/_tasks?detailed=true&group_by=none'))
    return list(answer['tasks']).map(dict).filter((t) => t['cancellable'] === true && !t['parent_task_id']).map((t): ServerProcess => ({
      id: `${text(t['node'])}:${text(t['id'])}`, user: '', from: '', database: this.cluster, app: text(dict(t['headers'])['X-Opaque-Id']), state: 'running', detail: text(t['action']),
      seconds: Math.floor(count(t['running_time_in_nanos']) / 1e9), sql: text(t['description']).slice(0, 20_000), blockedBy: [],
    }))
  }

  async stopProcess(now: ServerProcess): Promise<void> { await this.ask('POST', `/_tasks/${encodeURIComponent(now.id)}/_cancel`) }
}

function read(sql: string): ElasticCommand {
  try { return parseElastic(sql) } catch (error) {
    if (error instanceof ElasticSyntaxError) throw new DbError(error.message, { code: 'SYNTAX', position: error.position })
    throw error
  }
}

/** Some documents of a request were saved and others were not, because each is on its own. */
export class PartlySaved extends DbError {
  constructor(message: string, info: Omit<DbErrorInfo, 'message'>, readonly saved: number) { super(message, info) }
}

const decodeSafe = (query: string): string => { try { return decodeURI(query) } catch { return query } }

function fill(set: ResultSet, rows: Json[][], maxRows: number): void {
  let size = 0
  for (const row of rows) {
    if (set.rows.length >= maxRows || size > MAX_RESULT_CHARS) { set.truncated = true; return }
    const cells: Cell[] = set.columns.map((_, i) => (maxRows === Number.MAX_SAFE_INTEGER ? jsonText(row[i]) : clip(jsonText(row[i]))))
    for (const cell of cells) size += cellSize(cell)
    set.rows.push(cells)
  }
}

/** The fields that documents have, in the order they were seen. */
export function columnsIn(hits: { fields: Dict }[]): ResultColumn[] {
  const types = new Map<string, string>()
  for (const { fields } of hits) for (const [name, value] of Object.entries(fields)) if (!types.get(name)) types.set(name, guessType(value))
  return [...types].map(([name, type]) => ({ name, type, kind: elasticKind(type) }))
}

function fromHits(set: ResultSet, hits: ElasticHit[], maxRows: number): ResultSet {
  const several = new Set(hits.map((h) => h.index)).size > 1
  const fields = columnsIn(hits)
  set.columns = [...(several ? [{ name: '_index', type: 'keyword', kind: 'text' as const }] : []), { name: '_id', type: '_id', kind: 'text' }, ...fields]
  fill(set, hits.map((h) => [...(several ? [h.index] : []), h.id, ...fields.map((f) => h.fields[f.name] ?? null)]), maxRows)
  return set
}

function fromObjects(set: ResultSet, objects: Json[], maxRows: number): ResultSet {
  const rows = objects.map(dict)
  set.columns = columnsIn(rows.map((fields) => ({ fields })))
  fill(set, rows.map((r) => set.columns.map((c) => r[c.name] ?? null)), maxRows)
  return set
}
