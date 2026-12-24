/**
 * Elasticsearch and OpenSearch are asked with requests, written as in the console of Kibana:
 *   GET /orders/_search
 *   { "query": { "match": { "city": "Pune" } } }
 * A statement that starts with SELECT is sent as SQL, and one that starts with FROM as ES|QL.
 */
import type { Statement, StatementEffect } from './sql'
import { isClipped, type BrowseRequest, type Cell, type ColumnFilter, type ColumnKind, type DbObject, type FindRequest, type Hidden, type RowChange, type TableColumn, type TableDetail } from './types'

export class ElasticSyntaxError extends Error {
  constructor(message: string, readonly position: number) { super(message) }
}

/** What JSON can hold. A number that JavaScript would round or write in another way is kept as it is. */
export type Json = string | number | boolean | null | RawNumber | Json[] | { [key: string]: Json }
export interface RawNumber { rawJSON: string }
const raw = JSON as unknown as { rawJSON(text: string): RawNumber; isRawJSON(value: unknown): value is RawNumber }
export const isRaw = (value: unknown): value is RawNumber => raw.isRawJSON(value)
export const readJson = (text: string): Json =>
  JSON.parse(text, ((_key: string, value: unknown, context?: { source?: string }) => (typeof value === 'number' && context?.source !== undefined && context.source !== String(value) ? raw.rawJSON(context.source) : value)) as (key: string, value: unknown) => unknown) as Json
export const isObject = (value: Json | undefined): value is { [key: string]: Json } => typeof value === 'object' && value !== null && !Array.isArray(value) && !isRaw(value)

export type ElasticCommand =
  | { type: 'request'; method: string; path: string; query: string; body: string[] }
  | { type: 'sql' | 'esql'; text: string }

const METHOD = /^(GET|POST|PUT|DELETE|HEAD|PATCH)\s+(\S+)/i
const SQL_START = /^(?:SELECT|SHOW|DESCRIBE|DESC|SYS)\b/i
const ESQL_START = /^(?:FROM|ROW|TS)\b/i

/** Where the text, comment or character that starts at `i` ends. Triple quotes hold text of several lines, as in Kibana. */
function skip(text: string, i: number): number {
  if (text.startsWith('"""', i)) { const end = text.indexOf('"""', i + 3); return end < 0 ? text.length : end + 3 }
  if (text[i] === '"') {
    let p = i + 1
    while (p < text.length && text[p] !== '"' && text[p] !== '\n') p += text[p] === '\\' ? 2 : 1
    return Math.min(text.length, p + 1)
  }
  if (text[i] === '#' || (text[i] === '/' && text[i + 1] === '/')) { const end = text.indexOf('\n', i); return end < 0 ? text.length : end }
  if (text[i] === '/' && text[i + 1] === '*') { const end = text.indexOf('*/', i + 2); return end < 0 ? text.length : end + 2 }
  return i + 1
}
const isComment = (text: string, i: number): boolean => text[i] === '#' || (text[i] === '/' && (text[i + 1] === '/' || text[i + 1] === '*'))

/** The JSON values of a body, one after the other, without comments and each on a line of its own. */
function bodyOf(text: string, from: number): string[] {
  const out: string[] = []
  let value = ''
  let start = -1
  let depth = 0
  const add = (): void => {
    if (start < 0) return
    try { out.push(JSON.stringify(readJson(value))) } catch (error) {
      const at = /position (\d+)/.exec((error as Error).message)
      throw new ElasticSyntaxError(`This is not valid JSON: ${(error as Error).message.replace(/ in JSON at position.*| at position.*|, "[\s\S]*" is not valid JSON/s, '')}.`, Math.min(text.length, start + Number(at?.[1] ?? 0)))
    }
    value = ''
    start = -1
  }
  for (let i = from; i < text.length;) {
    const end = skip(text, i)
    if (isComment(text, i)) { value += ' '.repeat(start < 0 ? 0 : end - i); i = end; continue }
    const c = text[i]!
    if (start < 0) { if (/\s/.test(c)) { i++; continue } start = i }
    if (c === '"') value += text.startsWith('"""', i) ? JSON.stringify(text.slice(i + 3, end - 3)) : text.slice(i, end)
    else value += c
    if (c === '{' || c === '[') depth++
    if (c === '}' || c === ']') depth--
    i = end
    if (depth === 0 && /[}\]"]/.test(c)) add()
  }
  add()
  return out
}

export function parseElastic(sql: string): ElasticCommand {
  const text = sql.trim().replace(/;$/, '')
  if (SQL_START.test(text)) return { type: 'sql', text }
  if (ESQL_START.test(text)) return { type: 'esql', text }
  const found = METHOD.exec(text)
  if (!found) throw new ElasticSyntaxError('Start with a request such as GET /orders/_search, with SELECT, or with FROM.', 0)
  const [, method, target] = found as unknown as [string, string, string]
  const line = text.indexOf('\n')
  const extra = text.slice(found[0].length, line < 0 ? undefined : line).trim()
  // The body may start on the first line.
  if (extra && !/^[[{#]|^\/\//.test(extra)) throw new ElasticSyntaxError('Put the body of the request on the next line.', found[0].length + 1)
  const mark = target.indexOf('?')
  const path = `/${(mark < 0 ? target : target.slice(0, mark)).replace(/^\/+/, '')}`
  return { type: 'request', method: method.toUpperCase(), path, query: mark < 0 ? '' : target.slice(mark + 1), body: bodyOf(text, found[0].length) }
}
const parseOrNull = (sql: string): ElasticCommand | null => { try { return parseElastic(sql) } catch { return null } }

export function splitElastic(script: string): Statement[] {
  const out: Statement[] = []
  let start = -1
  let query = false
  let depth = 0
  let last = 0
  const add = (): void => {
    if (start >= 0) { const sql = script.slice(start, last).trimEnd(); if (sql) out.push({ sql, start, end: start + sql.length }) }
    start = -1
    depth = 0
  }
  let fresh = true // Nothing but space on this line yet.
  for (let i = 0; i < script.length;) {
    const c = script[i]!
    if (c === '\n') { fresh = true; i++; continue }
    if (/\s/.test(c)) { i++; continue }
    if (fresh) {
      const rest = script.slice(i, i + 400)
      const request = METHOD.test(rest)
      if (request || ((SQL_START.test(rest) || ESQL_START.test(rest)) && (start < 0 || (!query && depth <= 0)))) {
        add()
        start = i
        query = !request
        if (request) {
          // The path can hold what would be a comment elsewhere.
          i += METHOD.exec(rest)![0].length
          last = i
          fresh = false
          continue
        }
      }
    }
    fresh = false
    if (!(query && c === '#') && isComment(script, i)) { i = skip(script, i); continue }
    if (c === ';' && depth <= 0) { add(); i++; continue }
    if (start < 0) start = i
    if (query && c === "'") { const end = script.indexOf("'", i + 1); i = end < 0 ? script.length : end + 1; last = i; continue }
    if (c === '{' || c === '[' || c === '(') depth++
    if (c === '}' || c === ']' || c === ')') depth--
    i = skip(script, i)
    last = i
  }
  add()
  return out
}

const words = (list: string): Set<string> => new Set(list.split(' '))
const READS = words('_search _count _msearch _mget _sql _query _field_caps _analyze _validate _explain _termvectors _mtermvectors _rank_eval _render _search_shards _terms_enum _eql _pit _knn_search _async_search')
const DOCUMENTS = words('_doc _create _update _bulk _update_by_query _delete_by_query _reindex')
const INDICES = words('_mapping _mappings _settings _alias _aliases _open _close _clone _split _shrink _rollover _refresh _flush _forcemerge _cache _index_template _component_template _template _data_stream _block _ingest _ilm')

export const decoded = (text: string): string => { try { return decodeURIComponent(text) } catch { return text } }
const partsOf = (path: string): string[] => path.split('/').filter(Boolean).map(decoded)
/** The first part that starts with _ says what a request does, and what comes before it is where. */
export function endpointOf(path: string): { index: string; api: string; rest: string[] } {
  const parts = partsOf(path)
  const at = parts.findIndex((p) => p.startsWith('_') && p !== '_all')
  const plugin = parts[at] === '_plugins' || parts[at] === '_opendistro' ? 1 : 0
  return at < 0 ? { index: parts.join('/'), api: '', rest: [] } : { index: parts.slice(0, at).join('/'), api: parts[at + plugin] ?? '', rest: parts.slice(at + plugin + 1) }
}
/** Whether a query leaves nothing out. */
const matchesAll = (body: string[]): boolean => {
  const value = body[0] ? readJson(body[0]) : null
  const query = isObject(value) ? value['query'] : undefined
  return !query || (isObject(query) && (!Object.keys(query).length || 'match_all' in query))
}

export function judgeElastic(sql: string): { verb: string; effect: StatementEffect; dangers: string[] } {
  const command = parseOrNull(sql)
  if (!command) return { verb: '', effect: 'unknown', dangers: [] }
  if (command.type !== 'request') return { verb: /^\w+/.exec(command.text)?.[0].toUpperCase() ?? '', effect: 'read', dangers: [] }
  const { method, path, body } = command
  const { index, api, rest } = endpointOf(path)
  const is = (effect: StatementEffect, ...dangers: string[]) => ({ verb: api && method !== 'DELETE' ? `${method} ${api}` : method, effect, dangers })
  if (api === '_refresh' || api === '_flush') return is('write')
  if (method === 'GET' || method === 'HEAD') return is('read')
  if (READS.has(api) || (api === '_ppl' && method === 'POST')) return is(method === 'DELETE' ? 'session' : 'read')
  if (method === 'DELETE') {
    if (api === '_doc') return is('write')
    if (api === '_search') return is('session')
    if (!api) return is('schema', `It permanently deletes ${/[*,]|^_all$/.test(index) ? `every index that matches ${index}` : `the index ${index} and its documents`}.`)
    return is(INDICES.has(api) ? 'schema' : 'unknown', api === '_data_stream' ? `It permanently deletes the data stream ${rest.join('/')} and its documents.` : 'It permanently deletes something.')
  }
  if (DOCUMENTS.has(api)) {
    if (api === '_delete_by_query' && matchesAll(body)) return is('write', 'It deletes every document, because its query matches all of them.')
    if (api === '_update_by_query' && matchesAll(body)) return is('write', 'It updates every document, because its query matches all of them.')
    return is('write')
  }
  if (!api && method === 'PUT') return is('schema')
  if (INDICES.has(api)) return is('schema', ...(api === '_close' ? ['A closed index cannot be searched until it is opened again.'] : []))
  if (api === '_cluster' && rest[0] === 'settings') return is('unknown', 'It changes settings of the whole cluster.')
  return is('unknown')
}

function* keysOf(value: Json): Generator<string> {
  if (Array.isArray(value)) for (const item of value) yield* keysOf(item)
  else if (isObject(value)) for (const [key, inner] of Object.entries(value)) { yield key; yield* keysOf(inner) }
}
const keysIn = (command: ElasticCommand): string[] => (command.type === 'request' ? command.body.flatMap((b) => [...keysOf(readJson(b))]) : [])
const FOR_AI = words('_search _count _msearch _mget _sql _query _field_caps _analyze _validate _explain _terms_enum _doc _source _mapping _mappings _stats _alias _aliases _data_stream _resolve _cat _ppl')

/** Why an AI tool may not send a request as a plain read, or null when it may. */
export function elasticAiObjection(sql: string): string | null {
  const command = parseOrNull(sql)
  if (!command) return 'This is not a request that can be read.'
  if (command.type !== 'request') return /(?:^|[\s,:"`(])\.[a-z]/i.test(command.text.replace(/'[^']*'/g, "''")) ? 'Indices whose name starts with a dot belong to the server.' : null
  const { index, api, rest } = endpointOf(command.path)
  if (api ? !FOR_AI.has(api) : !!index && command.method !== 'GET' && command.method !== 'HEAD') return `${api || command.method} is not accepted here. Use _search, _count, _mapping, _cat/indices, SELECT or FROM.`
  if (api === '_cat' && !/^(?:indices|count|aliases|health)$/.test(rest[0] ?? '')) return `_cat/${rest[0] ?? ''} is not accepted here.`
  const names = [index, ...rest].flatMap((p) => p.split(','))
  if (names.some((n) => /^[-.]/.test(n.trim())) || /expand_wildcards|scroll/i.test(decoded(command.query))) return 'Indices whose name starts with a dot, and scrolls, are not accepted.'
  const keys = keysIn(command)
  if (api === '_msearch' || api === '_mget' || api === '_sql' || api === '_query' || api === '_ppl') {
    if (command.body.some((b) => /["\s,`]\.[a-z]/i.test(b))) return 'Indices whose name starts with a dot belong to the server.'
  }
  const script = keys.find((k) => /^(?:script|script_fields|script_score|scripted_metric|runtime_mappings|init_script|map_script)$/.test(k))
  if (script) return `${script} runs code on the server.`
  // These can name another index.
  const elsewhere = keys.find((k) => /^(?:index|_index|indexed_shape|percolate|scroll|pit)$/.test(k))
  return elsewhere && api !== '_msearch' && api !== '_mget' ? `${elsewhere} is not accepted here.` : null
}

/** Why a request could show what the user keeps private under another name, or tell what is in it. */
export function elasticPrivacyObjection(sql: string, hidden: Hidden): string | null {
  if (/\\u/i.test(sql)) return 'Escapes in names are not accepted, because the user keeps some names private.'
  const command = parseOrNull(sql)
  if (!command) return null
  const wide = 'Name each index without * in it, because the user keeps some private.'
  if (command.type !== 'request') {
    if (hidden.tables.length && [...command.text.matchAll(/\b(?:from|join|ts)\b([^|]*?)(?=\b(?:where|group|order|limit|having|join|on|metadata)\b|\||$)/gi)].some((m) => m[1]!.includes('*'))) return wide
    if (!hidden.columns.length) return null
    const search = /\b(?:query|qstr|kql|multi_match|to_json)\s*\(/i.exec(command.text)?.[0] ?? (command.type === 'sql' ? /\bmatch\s*\(/i.exec(command.text)?.[0] : undefined) ?? /\b_source\b/i.exec(command.text)?.[0]
    return search ? `${search.replace(/\s*\($/, '')} is not accepted, because the user keeps some fields private. Compare the fields you need by name.` : null
  }
  const { index, api } = endpointOf(command.path)
  const reads = /^(?:_search|_count|_msearch|_mget|_doc|_source|_sql|_query|_ppl|)$/.test(api)
  if (hidden.tables.length && reads && ((!index && /^_(?:search|count)$/.test(api)) || /[*<]|(?:^|,)_all\b/.test(index) || (/^_(?:msearch|sql|query|ppl)$/.test(api) && command.body.some((b) => /[*]|_all\b/.test(b))) || (api === '_msearch' && !index && command.body.some((b, i) => i % 2 === 0 && !b.includes('"index"'))))) return wide
  if (!hidden.columns.length) return null
  if (/^(?:_explain|_termvectors|_mtermvectors|_terms_enum|_sql|_query|_ppl)$/.test(api)) return `${api} is not accepted, because the user keeps some fields private.${/_sql|_query/.test(api) ? ' Send the SELECT or FROM itself.' : ''}`
  if (/(?:^|&)(?:q|df|docvalue_fields|stored_fields)=/.test(decoded(command.query))) return 'Searching in every field is not accepted, because the user keeps some fields private. Name the field in a query.'
  const key = keysIn(command).find((k) => /^(?:query_string|simple_query_string|multi_match|combined_fields|more_like_this|intervals|highlight|suggest|explain|docvalue_fields|fields|stored_fields|wrapper|copy_to)$/.test(k))
  return key ? `${key} is not accepted, because the user keeps some fields private. Name one field in a match, term or range query.` : null
}

/* What fields hold */

export function elasticKind(type: string): ColumnKind {
  const [first] = type.split(',') as [string]
  if (/^(?:long|integer|short|byte|double|float|half_float|scaled_float|unsigned_long|token_count|rank_feature|counter_\w+|bigint|int|smallint|tinyint|real)$/.test(first)) return 'number'
  if (/^(?:text|keyword|constant_keyword|wildcard|match_only_text|semantic_text|search_as_you_type|version|ip|string|varchar|_id|annotated_text|completion)$/.test(first)) return 'text'
  if (/^(?:date|date_nanos|datetime|time|timestamp)$/.test(first)) return 'temporal'
  if (first === 'boolean') return 'boolean'
  if (/^(?:object|nested|flattened|flat_object|geo_\w+|point|shape|\w+_range|dense_vector|sparse_vector|knn_vector|rank_features|join|_source|histogram|aggregate_metric_double|json|percolator)$/.test(first)) return 'json'
  return 'other'
}

export const elasticColumn = (name: string, type: string, more: Partial<TableColumn> = {}): TableColumn => ({ name, type, kind: elasticKind(type), nullable: true, default: null, primaryKey: false, generated: false, autoIncrement: false, comment: '', ...more })
export const ID_COLUMN = elasticColumn('_id', '_id', { nullable: false, primaryKey: true, autoIncrement: true })

/** A value as it is shown in a cell. */
export const jsonText = (value: Json | undefined): string | null => (value === undefined || value === null ? null : typeof value === 'string' ? value : isRaw(value) ? value.rawJSON : JSON.stringify(value))

type Fields = Pick<TableDetail, 'columns'>
function field(detail: Fields, name: string): TableColumn {
  return detail.columns.find((c) => c.name === name) ?? elasticColumn(name, '')
}

/** What is in a cell as a value of the kind that its field holds. Any field can hold a list. */
function valueOf(text: string | null, { name, type, kind }: TableColumn): Json {
  if (text === null) return null
  const t = text.trim()
  const parsed = (): Json => { try { return readJson(t) } catch (error) { throw new Error(`${name} needs valid JSON. ${(error as Error).message}`, { cause: error }) } }
  if (/^\[[\s\S]*\]$/.test(t) && kind !== 'text') return parsed()
  if (kind === 'text' && /^\[[\s\S]*\]$/.test(t)) { try { return readJson(t) } catch { return text } }
  if (kind === 'json') return /^[[{"]/.test(t) || /^-?\d/.test(t) && !t.includes(',') ? parsed() : text
  if (kind === 'number') { if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(t)) throw new Error(`"${t.slice(0, 60)}" is not a number, which ${name} holds.`); return readJson(t.replace(/^\+/, '').replace(/^(-?)\./, '$10.').replace(/\.(?=e|$)/i, '')) }
  if (kind === 'boolean') { if (!/^(?:true|false|0|1)$/i.test(t)) throw new Error(`"${t.slice(0, 60)}" is not true or false, which ${name} holds.`); return /^(?:true|1)$/i.test(t) }
  if (kind === 'temporal') {
    if (/^-?\d{5,}$/.test(t)) return readJson(t)
    return text.replace(/^(\d{4}-\d\d-\d\d) (\d\d:)/, '$1T$2')
  }
  // Nothing is known about the field yet, so what looks like a number, a list or an object is one.
  if (!type && (/^-?\d+(?:\.\d+)?$/.test(t) || /^(?:true|false)$/.test(t) || /^[[{]/.test(t))) { try { return readJson(t) } catch { return text } }
  return text
}

/* Writing requests */

const place = (name: string): string => `/${encodeURIComponent(name).replaceAll('%2C', ',').replaceAll('%3A', ':')}`
export const elasticRequest = (method: string, path: string, body?: Json): string => `${method} ${path}${body === undefined ? '' : `\n${JSON.stringify(body, null, 2)}`}`

/** A value as it is written in the body of a request. */
export function elasticLiteral(value: string | null, kind: ColumnKind): string {
  if (value === null) return 'null'
  if (kind === 'number' || kind === 'boolean' || kind === 'json') { try { return JSON.stringify(readJson(value)) } catch { /* Written as text. */ } }
  return JSON.stringify(value)
}

/** Takes out the passwords and keys that requests to _security and to a snapshot store hold. */
export const redactElastic = (sql: string): string => sql.replace(/("[^"]*(?:password|passwd|secret|api_key|token|access_key)[^"]*"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"***"')

/** Text that is split into words cannot be sorted or compared whole, but its keyword can. */
function wholeField({ name, type }: TableColumn): string | null {
  if (name === '_id') return name
  const [first, inner] = type.split(', ')
  return !/^(?:text|match_only_text|search_as_you_type|annotated_text|semantic_text)$/.test(first!) ? name : inner ? `${name}.${inner}` : null
}

function filterQuery({ column, op, value }: ColumnFilter, detail: TableDetail): Json {
  const col = field(detail, column)
  const whole = wholeField(col)
  const not = (query: Json): Json => ({ bool: { must_not: [query] } })
  const equal = (text: string): Json => {
    if (column === '_id') return { ids: { values: [text] } }
    if (col.kind === 'json') throw new Error(`${column} holds objects, which cannot be compared. Write a condition for a field inside it, such as { "term": { "${column}.field": "x" } }.`)
    return whole ? { term: { [whole]: valueOf(text, col) } } : { match_phrase: { [column]: text } }
  }
  switch (op) {
    case 'is null': return not({ exists: { field: column } })
    case 'is not null': return { exists: { field: column } }
    case '=': return equal(value)
    case '!=': return not(equal(value))
    case 'in': {
      const values = value.split(',').map((v) => v.trim()).filter(Boolean)
      if (!values.length) throw new Error(`Enter at least one value for ${column}, separated by commas.`)
      if (column === '_id') return { ids: { values } }
      return whole && col.kind !== 'json' ? { terms: { [whole]: values.map((v) => valueOf(v, col)) } } : { bool: { should: values.map(equal), minimum_should_match: 1 } }
    }
    case 'contains':
    case 'starts with': {
      if (column === '_id' || (col.kind !== 'text' && col.kind !== 'other') || /^ip\b/.test(col.type)) return equal(value)
      if (!whole) return { match_phrase_prefix: { [column]: value } }
      const pattern = value.replace(/[\\*?]/g, '\\$&')
      return { wildcard: { [whole]: { value: `${op === 'contains' ? '*' : ''}${pattern}*`, case_insensitive: true } } }
    }
    default: return { range: { [whole ?? column]: { [{ '<': 'lt', '<=': 'lte', '>': 'gt', '>=': 'gte' }[op]]: valueOf(value, col) } } }
  }
}

/** The condition is a query in JSON, or words as in the search bar of Kibana, such as status:500 AND host:web* */
export function elasticQuery(request: BrowseRequest, detail: TableDetail): Json {
  const parts = request.filters.map((f) => filterQuery(f, detail))
  const condition = request.rawWhere.trim()
  if (condition.startsWith('{')) {
    let value: Json
    try { value = readJson(condition) } catch (error) { throw new Error(`The condition is not valid JSON. ${(error as Error).message}`, { cause: error }) }
    parts.push(isObject(value) && isObject(value['query']) && Object.keys(value).length === 1 ? value['query'] : value)
  } else if (condition) parts.push({ query_string: { query: condition } })
  return parts.length === 0 ? { match_all: {} } : parts.length === 1 ? parts[0]! : { bool: { filter: parts } }
}

/** The server looks this deep into a sorted list, unless the index says otherwise. */
export const ELASTIC_WINDOW = 10_000
export function browseElastic(request: BrowseRequest, detail: TableDetail, paged = true): string {
  const body: { [key: string]: Json } = { query: elasticQuery(request, detail) }
  if (request.sort) {
    const { column, descending } = request.sort
    const whole = column === '_id' ? null : wholeField(field(detail, column))
    if (!whole) throw new Error(column === '_id' ? 'Elasticsearch cannot sort by _id.' : `${column} is split into words, so it cannot be sorted. A field of type keyword can.`)
    if (field(detail, column).kind === 'json') throw new Error(`${column} holds objects, which cannot be sorted.`)
    body['sort'] = [{ [whole]: { order: descending ? 'desc' : 'asc', missing: '_last' } }]
  }
  if (paged) {
    const from = Math.trunc(request.offset)
    if (from + 1 >= ELASTIC_WINDOW) throw new Error(`Elasticsearch shows the first ${ELASTIC_WINDOW.toLocaleString('en')} documents of a search. Filter to see others, or export them all.`)
    if (from) body['from'] = from
    body['size'] = Math.min(Math.trunc(request.limit), ELASTIC_WINDOW - from)
  }
  return elasticRequest('GET', `${place(detail.name)}/_search`, body)
}
export const countElastic = (request: BrowseRequest, detail: TableDetail): string => elasticRequest('GET', `${place(detail.name)}/_count`, { query: elasticQuery(request, detail) })

/** Finds the documents that hold a value in one of these fields. Which field it was is seen in the documents. */
export function findElastic(detail: TableDetail, { text, exact }: FindRequest, limit: number): { sql: string; columns: string[] } | null {
  const tests = detail.columns.flatMap((c): { name: string; query: Json }[] => {
    if (c.kind === 'json' || c.kind === 'binary' || c.kind === 'boolean') return []
    try { return [{ name: c.name, query: filterQuery({ column: c.name, op: exact || c.kind === 'temporal' ? '=' : 'contains', value: text }, detail) }] } catch { return [] }
  }).filter((t) => field(detail, t.name).kind !== 'temporal' || /^\d{4}-\d\d-\d\d/.test(text.trim())).filter((t) => !/^ip\b/.test(field(detail, t.name).type) || /^(?:\d+(?:\.\d+){3}|[\da-f]*:[\da-f:.]*)(?:\/\d+)?$/i.test(text.trim()))
  if (!tests.length) return null
  return { sql: elasticRequest('GET', `${place(detail.name)}/_search`, { query: { bool: { should: tests.map((t) => t.query), minimum_should_match: 1 } }, size: limit }), columns: tests.map((t) => t.name) }
}

/** Two requests for the summary of a field. The names are those that readColumnSummary looks for. */
export function summaryElastic(request: BrowseRequest, detail: TableDetail, column: TableColumn, ranged: boolean, top: number): [string, string] {
  const whole = column.name === '_id' ? null : wholeField(column)
  if (!whole) throw new Error(column.name === '_id' ? 'Every document has an _id of its own.' : `${column.name} is split into words, so its values cannot be counted. A field of type keyword can.`)
  const of = (more: { [key: string]: Json } = {}): Json => ({ field: whole, ...more })
  const ask = (aggs: Json): string => elasticRequest('GET', `${place(detail.name)}/_search`, { size: 0, query: elasticQuery(request, detail), aggs })
  return [
    ask({
      s_total: { filter: { match_all: {} } }, s_filled: { filter: { exists: { field: whole } } }, s_different: { cardinality: of({ precision_threshold: 40_000 }) },
      ...(ranged ? { s_low: { min: of() }, s_high: { max: of() } } : {}), ...(column.kind === 'number' ? { s_average: { avg: of() } } : {}),
    }),
    ask({ s_value: { terms: of({ size: top }) } }),
  ]
}

const document = (values: Record<string, string | null>, detail: Fields): { [key: string]: Json } =>
  Object.fromEntries(Object.entries(values).flatMap(([name, value]) => (name === '_id' ? [] : [[name, valueOf(value, field(detail, name))]])))

/** Leaves a document alone when one of these fields was changed since it was read. */
const CHECKED = "for (e in params.was.entrySet()) { def now = ctx._source[e.getKey()]; if (now != e.getValue() && String.valueOf(now) != String.valueOf(e.getValue())) { ctx.op = 'none'; return } } ctx._source.putAll(params.set)"

export function changeElastic(change: RowChange, detail: TableDetail): string {
  const index = place(detail.name)
  if (change.type === 'insert') {
    const id = change.values['_id']
    return elasticRequest('POST', `${index}/${id ? `_create/${encodeURIComponent(id)}` : '_doc'}?refresh=true`, document(change.values, detail))
  }
  const id = change.key['_id']
  if (id === undefined) throw new Error('The _id of a document is missing.')
  if (change.type === 'delete') return `DELETE ${index}/_doc/${encodeURIComponent(id)}?refresh=true`
  const names = Object.keys(change.set)
  if (!names.length) throw new Error('There is nothing to update.')
  if (names.includes('_id')) throw new Error('The _id of a document cannot change. Duplicate the document and delete this one.')
  const before = Object.fromEntries(names.flatMap((name): [string, string | null][] => { const was: Cell | undefined = change.before[name]; return was === undefined || isClipped(was) ? [] : [[name, was]] }))
  return elasticRequest('POST', `${index}/_update/${encodeURIComponent(id)}?refresh=true`, { script: { source: CHECKED, params: { was: document(before, detail), set: document(change.set, detail) } } })
}

/** One document of an import, as the two lines that _bulk takes. A gap in the file leaves the field out. */
export function elasticLines(row: (string | null)[], columns: string[], detail: Fields): string {
  const values = Object.fromEntries(columns.flatMap((name, i) => (row[i] === null || row[i] === undefined ? [] : [[name, row[i]]])))
  return `${JSON.stringify({ create: values['_id'] ? { _id: values['_id'] } : {} })}\n${JSON.stringify(document(values, detail))}`
}
export const insertElastic = (documents: string[], detail: Pick<TableDetail, 'name'>): string => `POST ${place(detail.name)}/_bulk?refresh=true\n${documents.join('\n')}`
/** An alias goes without its index. A data stream takes its indices with it. */
export const dropElastic = ({ name, kind, signature }: Pick<DbObject, 'name' | 'kind' | 'signature'>): string =>
  `DELETE ${kind === 'view' ? `/_all/_alias${place(name)}` : `${signature === STREAM ? '/_data_stream' : ''}${place(name)}`}`
/** What the list of indices says about a data stream. */
export const STREAM = 'data stream'
export const definitionPath = (name: string): string => place(name)

/** The mapping of a new index. A field of text also gets a keyword, as the server does by itself. */
export function createElastic(name: string, columns: { name: string; type: string }[]): string {
  const properties = Object.fromEntries(columns.filter((c) => c.name !== '_id').map((c): [string, Json] => {
    const [type, inner] = c.type.split(',').map((t) => t.trim()) as [string, string | undefined]
    return [c.name, { type, ...(inner ? { fields: { [inner]: { type: inner, ignore_above: 256 } } } : {}) }]
  }))
  return elasticRequest('PUT', place(name), { mappings: { properties } })
}
