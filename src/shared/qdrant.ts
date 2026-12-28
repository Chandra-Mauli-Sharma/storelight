/**
 * Qdrant is asked with requests, written like those of Elasticsearch:
 *   POST /collections/products/points/scroll
 *   { "filter": { "must": [{ "key": "city", "match": { "value": "Pune" } }] }, "limit": 20 }
 * Each collection is shown as a table and its points as rows: the id, one column for each field of the payload, and the vectors.
 */
import { decoded, ElasticSyntaxError, isObject, isRaw, parseElastic, readJson, splitElastic, type Json } from './elastic'
import type { Judgement, Statement } from './sql'
import type { BrowseRequest, ColumnFilter, ColumnKind, FindRequest, RowChange, TableColumn, TableDetail } from './types'

type Dict = { [key: string]: Json }
export interface QdrantCommand { method: string; path: string; query: string; body: string[] }

export function parseQdrant(sql: string): QdrantCommand {
  if (!/^\s*(?:GET|POST|PUT|DELETE|HEAD|PATCH)\s/i.test(sql)) throw new ElasticSyntaxError('Start with a request, such as GET /collections or POST /collections/products/points/scroll with its body below.', 0)
  const command = parseElastic(sql)
  if (command.type !== 'request') throw new ElasticSyntaxError('Start with a request.', 0)
  return command
}
const parseOrNull = (sql: string): QdrantCommand | null => { try { return parseQdrant(sql) } catch { return null } }
export const splitQdrant = (script: string): Statement[] => splitElastic(script)

/** The collection of a request, and what is done there, such as `points/scroll`. */
export function qdrantPlace(path: string): { collection: string; api: string } {
  const [root = '', collection = '', ...rest] = path.split('/').filter(Boolean).map(decoded)
  return root === 'collections' ? { collection: collection === 'aliases' ? '' : collection, api: collection === 'aliases' ? 'aliases' : rest.join('/') } : { collection: '', api: [root, collection, ...rest].filter(Boolean).join('/') }
}
const ASKS = /^(?:points|facet|points\/(?:scroll|count|search|query|recommend|discover)(?:\/(?:batch|groups|matrix\/(?:pairs|offsets)))?)$/
const bodyOf = (command: QdrantCommand): Dict => { try { const value = readJson(command.body[0] ?? '{}'); return isObject(value) ? value : {} } catch { return {} } }
/** Without a condition in it, a filter means every point. */
const isEverything = (filter: Json | undefined): boolean => isObject(filter) && Object.values(filter).every((v) => (Array.isArray(v) && !v.length) || v === null)

export function judgeQdrant(sql: string): Judgement {
  const command = parseOrNull(sql)
  if (!command) return { verb: '', effect: 'unknown', dangers: [] }
  const { method, path } = command
  const { collection, api } = qdrantPlace(path)
  const is = (effect: Judgement['effect'], ...dangers: string[]): Judgement => ({ verb: api ? `${method} ${api.split('/')[0]!}` : method, effect, dangers })
  if (/(?:^|\/)\.{1,2}(?:\/|$)|\/\//.test(decoded(path))) return is('unknown')
  if (method === 'GET' || method === 'HEAD') return is('read')
  if (!collection) return is(api === 'aliases' ? 'schema' : 'unknown')
  if (method === 'POST' && ASKS.test(api)) return is('read')
  if (!api) return method === 'DELETE' ? is('schema', `It permanently deletes the collection ${collection} and every point in it.`) : is(method === 'PUT' || method === 'PATCH' ? 'schema' : 'unknown')
  if (api === 'index' || api.startsWith('index/')) return is('schema')
  if (/^points(?:\/(?:payload|vectors|batch|delete|payload\/delete|payload\/clear|vectors\/delete))?$/.test(api)) {
    const { filter, operations } = bodyOf(command)
    const every = isEverything(filter) || (Array.isArray(operations) && operations.some((o) => isObject(o) && Object.values(o).some((v) => isObject(v) && isEverything(v['filter']))))
    return is('write', ...(every ? [`Its filter has no condition, so it reaches every point of ${collection}.`] : []))
  }
  return is('unknown')
}

/** Why an AI tool may not send a request as a plain read, or null when it may. */
export function qdrantAiObjection(sql: string): string | null {
  const command = parseOrNull(sql)
  if (!command) return 'This is not a request that can be read.'
  const { collection, api } = qdrantPlace(command.path)
  if (/^snapshots|\/snapshots|^shards/.test(api)) return 'Snapshots are whole copies of the data, so they are not accepted here.'
  return collection || command.path.replace(/\/+$/, '') === '' || /^\/?collections\/?$/.test(command.path) || api === 'aliases' ? null : `${command.path} is not accepted here.`
}

/** What could show a private field in a way that looking for its name does not find. */
export const qdrantPrivacyObjection = (sql: string): string | null => (/\\u/i.test(sql) ? 'Escapes in names are not accepted, because the user keeps some names private.' : null)

/* What fields hold */

export const qdrantKind = (type: string): ColumnKind => (/^(?:integer|float|number)$/.test(type) ? 'number' : type === 'boolean' ? 'boolean' : type === 'date' ? 'temporal' : /^(?:array|object|(?:multi)?vector\(\d+\)|sparse vector|vector)$/.test(type) ? 'json' : 'text')
export const qdrantColumn = (name: string, type: string, more: Partial<TableColumn> = {}): TableColumn => ({ name, type, kind: qdrantKind(type), nullable: true, default: null, primaryKey: false, generated: false, autoIncrement: false, comment: '', ...more })
export const QDRANT_ID = qdrantColumn('id', 'id', { nullable: false, primaryKey: true, autoIncrement: true, comment: 'A whole number or a UUID' })
const DATE = /^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?$/
export function qdrantType(value: Json | undefined): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return DATE.test(value) ? 'date' : 'string'
  if (typeof value === 'boolean') return 'boolean'
  if (Array.isArray(value)) return 'array'
  if (isObject(value)) return 'object'
  return /^-?\d+$/.test(isRaw(value) ? value.rawJSON : String(value)) ? 'integer' : 'float'
}
/** A field that holds different things in different points says so. */
export const joinQdrant = (a: string, b: string): string =>
  !a || a === b ? b : !b ? a : qdrantKind(a) === 'number' && qdrantKind(b) === 'number' ? 'float' : /^(?:date|string)$/.test(a) && /^(?:date|string)$/.test(b) ? 'string' : 'mixed'

/** A field of the payload that is called like something else here gets a longer name. */
export const columnOf = (field: string): string => (field === 'id' || field === 'score' || /^(?:vector|payload)(?:\.|$)/.test(field) ? `payload.${field}` : field)
const fieldOf = (column: string): string => (/^payload\.(?:id$|score$|(?:vector|payload)(?:\.|$))/.test(column) ? column.slice(8) : column)
export const isVector = (column: string): boolean => /^vector(?:\.|$)/.test(column)

/** A point as one row. */
export function flatPoint(point: Dict): Dict {
  const { id, score, payload, vector } = point
  return {
    id: id ?? null, ...(score === undefined ? {} : { score }),
    ...(isObject(payload) ? Object.fromEntries(Object.entries(payload).map(([k, v]) => [columnOf(k), v])) : {}),
    ...(isObject(vector) ? Object.fromEntries(Object.entries(vector).map(([k, v]) => [`vector.${k}`, v])) : vector === undefined || vector === null ? {} : { vector }),
  }
}

type Fields = Pick<TableDetail, 'columns'>
const column = (detail: Fields, name: string): TableColumn => detail.columns.find((c) => c.name === name) ?? qdrantColumn(name, '')

export function idOf(text: string): Json {
  const t = text.trim()
  if (/^\d{1,20}$/.test(t)) return readJson(String(BigInt(t)))
  if (/^[\da-f]{8}-?(?:[\da-f]{4}-?){3}[\da-f]{12}$/i.test(t)) return t
  throw new Error(t ? `"${t.slice(0, 60)}" is not an id. Qdrant takes a whole number or a UUID.` : 'Give the point an id: a whole number or a UUID.')
}
function valueOf(text: string | null, { name, type, kind }: TableColumn): Json {
  if (text === null) return null
  const t = text.trim()
  if (kind === 'number') {
    if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(t)) throw new Error(`"${t.slice(0, 60)}" is not a number, which ${name} holds.`)
    // An index for decimals passes over whole numbers.
    return readJson(type === 'float' && /^-?\d+$/.test(t) ? `${t}.0` : t)
  }
  if (kind === 'boolean') { if (!/^(?:true|false|0|1)$/i.test(t)) throw new Error(`"${t.slice(0, 60)}" is not true or false, which ${name} holds.`); return /^(?:true|1)$/i.test(t) }
  if (kind === 'json') { try { return readJson(t) } catch (error) { throw new Error(`${name} needs valid JSON. ${(error as Error).message}`, { cause: error }) } }
  // What a new or mixed field holds is seen from how the value is written.
  if ((!type || type === 'mixed') && /^(?:-?\d|true$|false$|[[{])/.test(t)) { try { return readJson(t) } catch { return text } }
  return text
}
export function qdrantLiteral(value: string | null, kind: ColumnKind): string {
  if (value === null) return 'null'
  if (kind === 'number' || kind === 'boolean' || kind === 'json') { try { return JSON.stringify(readJson(value)) } catch { /* Written as text. */ } }
  return JSON.stringify(value)
}

/* Writing requests */

/** Vectors stay on one line, because they can hold thousands of numbers. */
const request = (method: string, path: string, body: Json): string =>
  `${method} ${path}\n${JSON.stringify(body, null, 2).replace(/\[\n\s*(-?[\d.eE+-]+(?:,\n\s*-?[\d.eE+-]+)*)\n\s*\]/g, (_, numbers: string) => `[${numbers.replace(/,\n\s*/g, ', ')}]`)}`

export const qdrantPath = (collection: string, ...rest: string[]): string => `/collections/${encodeURIComponent(collection)}${rest.map((r) => `/${r}`).join('')}`
/** A dot in a key would mean a field inside a field. */
const keyOf = (name: string): string => { const field = fieldOf(name); return /^[\w-]+$/.test(field) ? field : `"${field}"` }

type Tests = { must?: Json[]; must_not?: Json[] }
function condition({ column: name, op, value }: ColumnFilter, detail: Fields): Tests {
  const col = column(detail, name)
  if (isVector(name)) throw new Error('A vector cannot be filtered. Search by meaning finds the points near to one.')
  if (name === 'id') {
    if (op === '=') return { must: [{ has_id: [idOf(value)] }] }
    if (op === '!=') return { must_not: [{ has_id: [idOf(value)] }] }
    if (op === 'in') return { must: [{ has_id: value.split(',').map((v) => v.trim()).filter(Boolean).map(idOf) }] }
    if (op === 'is null') return { must: [{ has_id: [] }] }
    if (op === 'is not null') return {}
    throw new Error('An id can only be equal to one, or in a list of them.')
  }
  const key = keyOf(name)
  const equal = (v: string): Json => {
    const one = valueOf(v, col)
    const type = qdrantType(one)
    // Only whole numbers, texts and booleans can be matched. A decimal is between itself and itself.
    if (type === 'float' || col.type === 'float') return { key, range: { gte: one, lte: one } }
    if (type === 'array' || type === 'object') throw new Error(`${name} holds ${type === 'array' ? 'a list' : 'fields of its own'}. Write a filter by hand for what is inside.`)
    return { key, match: { value: one } }
  }
  /** A field with both can hold 5 as a number or as a text. */
  const either = (v: string): Json[] => (col.type === 'mixed' && typeof valueOf(v, col) !== 'string' ? [equal(v), { key, match: { value: v } }] : [equal(v)])
  const any = (tests: Json[]): Json => (tests.length > 1 ? { should: tests } : tests[0]!)
  switch (op) {
    case 'is null': return { must: [{ should: [{ is_empty: { key } }, { is_null: { key } }] }] }
    case 'is not null': return { must_not: [{ is_empty: { key } }, { is_null: { key } }] }
    case '=': return { must: [any(either(value))] }
    case '!=': return { must_not: either(value) }
    case 'in': {
      const values = value.split(',').map((v) => v.trim()).filter(Boolean)
      if (!values.length) throw new Error(`Enter at least one value for ${name}, separated by commas.`)
      return { must: [any(values.flatMap(either))] }
    }
    case 'contains':
      if (col.kind !== 'text') throw new Error(`Only texts can be searched, and ${name} is of type ${col.type}.`)
      return { must: [{ key, match: { text: value } }] }
    case 'starts with': throw new Error('Qdrant cannot look for the start of a text. “Contains” finds whole words in it.')
    default: {
      if (col.kind !== 'number' && col.kind !== 'temporal' && col.type !== 'mixed' && col.type) throw new Error(`Only numbers and dates can be compared, and ${name} is of type ${col.type}.`)
      return { must: [{ key, range: { [{ '<': 'lt', '<=': 'lte', '>': 'gt', '>=': 'gte' }[op]]: valueOf(value, col) } }] }
    }
  }
}

/** The filter of a tab, or null when it leaves out nothing. */
export function qdrantFilter(asked: Pick<BrowseRequest, 'filters' | 'rawWhere'>, detail: Fields): Dict | null {
  const must: Json[] = []
  const not: Json[] = []
  for (const f of asked.filters) { const c = condition(f, detail); must.push(...(c.must ?? [])); not.push(...(c.must_not ?? [])) }
  const own = asked.rawWhere.trim()
  if (own) {
    const said = 'The condition is a filter in JSON, such as { "must": [{ "key": "total", "range": { "gt": 100 } }] }.'
    let value: Json
    try { value = readJson(own) } catch (error) { throw new Error(`${said} ${(error as Error).message}`, { cause: error }) }
    if (!isObject(value)) throw new Error(said)
    must.push(isObject(value['filter']) && Object.keys(value).length === 1 ? value['filter'] : value)
  }
  return must.length || not.length ? { ...(must.length ? { must } : {}), ...(not.length ? { must_not: not } : {}) } : null
}
type Named = Pick<TableDetail, 'name' | 'columns'>
/** The page comes from the session, because Qdrant goes on from a point and not from a number of them. */
export function browseQdrant(asked: BrowseRequest, detail: Named, paged = true): string {
  const filter = qdrantFilter(asked, detail)
  const { sort } = asked
  if (sort && isVector(sort.column)) throw new Error('Points cannot be sorted by a vector.')
  if (sort?.column === 'id' && sort.descending) throw new Error('Qdrant gives points only from the lowest id to the highest.')
  return request('POST', qdrantPath(detail.name, 'points', 'scroll'), {
    ...(filter ? { filter } : {}), ...(sort && sort.column !== 'id' ? { order_by: { key: keyOf(sort.column), direction: sort.descending ? 'desc' : 'asc' } } : {}), ...(paged ? { limit: Math.trunc(asked.limit) } : {}), with_payload: true, with_vector: true,
  })
}
/** The nearest points first, near to a vector or to the point with an id. That point itself is left out by the server. */
export function nearQdrant(detail: Named, column: string, to: number[] | string, asked: BrowseRequest, limit: number): string {
  const filter = qdrantFilter(asked, detail)
  return request('POST', qdrantPath(detail.name, 'points', 'query'), { query: typeof to === 'string' ? idOf(to) : to, ...(column === 'vector' ? {} : { using: column.slice(7) }), ...(filter ? { filter } : {}), limit, with_payload: true })
}
export function countQdrant(asked: BrowseRequest, detail: Named): string {
  const filter = qdrantFilter(asked, detail)
  return request('POST', qdrantPath(detail.name, 'points', 'count'), { ...(filter ? { filter } : {}), exact: true })
}
export function findQdrant(detail: Named, { text, exact }: FindRequest, limit: number): { sql: string; columns: string[] } | null {
  const tests = detail.columns.filter((c) => c.kind !== 'json' && c.kind !== 'boolean').flatMap((c) => {
    try { const [test] = condition({ column: c.name, op: exact || c.kind !== 'text' || c.name === 'id' ? '=' : 'contains', value: text }, detail).must ?? []; return test === undefined ? [] : [{ name: c.name, test }] } catch { return [] }
  })
  return tests.length ? { sql: request('POST', qdrantPath(detail.name, 'points', 'scroll'), { filter: { should: tests.map((t) => t.test) }, limit, with_payload: true }), columns: tests.map((t) => t.name) } : null
}

/** The payload and the vectors of some columns. */
function parts(values: Record<string, string | null>, detail: Fields): { payload: Dict; vector: Json | undefined } {
  const payload: Dict = {}
  let vector: Json | undefined
  for (const [name, value] of Object.entries(values)) {
    if (name === 'id' || name === 'score') continue
    if (!isVector(name)) { payload[fieldOf(name)] = valueOf(value, column(detail, name)); continue }
    if (value === null) continue
    let one: Json
    try { one = readJson(value) } catch { throw new Error(`${name} needs a list of numbers, such as [0.1, 0.2].`) }
    if (name === 'vector') vector = one
    else vector = { ...(isObject(vector) ? vector : {}), [name.slice(7)]: one }
  }
  return { payload, vector }
}
function pointOf(values: Record<string, string | null>, detail: Fields): Dict {
  const { payload, vector } = parts(values, detail)
  // The server gives no ids of its own.
  return { id: values['id']?.trim() ? idOf(values['id']) : crypto.randomUUID(), vector: vector ?? (detail.columns.some((c) => c.name === 'vector') ? (() => { throw new Error('This collection needs a vector for each point.') })() : {}), payload }
}
export function changeQdrant(change: RowChange, detail: Named): string {
  const path = (api: string): string => `${qdrantPath(detail.name, api)}?wait=true`
  // An id that is there already is refused, and not written over.
  if (change.type === 'insert') return request('PUT', path('points'), { points: [pointOf(change.values, detail)], update_mode: 'insert_only' })
  const id = idOf(change.key['id'] ?? '')
  if (change.type === 'delete') return request('POST', path('points/delete'), { points: [id] })
  if ('id' in change.set) throw new Error('The id of a point cannot change. Duplicate the point and delete this one.')
  if (Object.entries(change.set).some(([name, value]) => isVector(name) && value === null)) throw new Error('Take a vector out with POST points/vectors/delete.')
  const { payload, vector } = parts(change.set, detail)
  const set = Object.keys(payload).length ? { payload, points: [id] } : null
  const vectors = vector === undefined ? null : { points: [{ id, vector }] }
  if (!set && !vectors) throw new Error('There is nothing to update.')
  if (set && vectors) return request('POST', path('points/batch'), { operations: [{ set_payload: set }, { update_vectors: vectors }] })
  return set ? request('POST', path('points/payload'), set) : request('PUT', path('points/vectors'), vectors!)
}
/** One point of an import. A gap in the file leaves the field out. */
export const qdrantLine = (row: (string | null)[], columns: string[], detail: Fields): string => JSON.stringify(pointOf(Object.fromEntries(columns.flatMap((name, i) => (row[i] === null || row[i] === undefined ? [] : [[name, row[i]]]))), detail))
export const insertQdrant = (points: string[], detail: Pick<TableDetail, 'name'>): string => `PUT ${qdrantPath(detail.name, 'points')}?wait=true\n{ "update_mode": "insert_only", "points": [\n${points.join(',\n')}\n] }`

/** A collection for the columns of a file. Only its vectors are declared. */
export function createQdrant(name: string, columns: { name: string; type: string }[]): string {
  const sizes = columns.flatMap((c) => { const size = /^vector\((\d+)\)$/.exec(c.type)?.[1]; return size && isVector(c.name) ? [{ name: c.name, about: { size: Number(size), distance: 'Cosine' } }] : [] })
  const own = sizes.find((s) => s.name === 'vector')
  return request('PUT', qdrantPath(name), { vectors: own ? own.about : Object.fromEntries(sizes.map((s) => [s.name.slice(7), s.about])) })
}
/** One request with its body, for what the session writes itself. */
export const qdrantRequest = request

export const NEW_COLLECTION = `# The size is how many numbers your model gives for a text.
PUT /collections/products
{
  "vectors": { "size": 768, "distance": "Cosine" }
}`
