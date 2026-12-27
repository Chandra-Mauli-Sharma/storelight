/**
 * CouchDB is asked with requests, written like those of Elasticsearch:
 *   POST /orders/_find
 *   { "selector": { "city": "Pune" } }
 * Each database is shown as a table, and its documents as rows.
 */
import { decoded, ElasticSyntaxError, elasticRequest, isObject, parseElastic, readJson, splitElastic, type Json } from './elastic'
import type { Judgement, Statement } from './sql'
import type { BrowseRequest, ColumnFilter, ColumnKind, FindRequest, RowChange, TableColumn, TableDetail } from './types'

export interface CouchCommand { method: string; path: string; query: string; body: string[] }

export function parseCouch(sql: string): CouchCommand {
  if (!/^\s*(?:GET|POST|PUT|DELETE|HEAD|PATCH)\s/i.test(sql)) throw new ElasticSyntaxError('Start with a request, such as GET /orders/_all_docs or POST /orders/_find with its body below.', 0)
  const command = parseElastic(sql)
  if (command.type !== 'request') throw new ElasticSyntaxError('Start with a request.', 0)
  return command
}
const parseOrNull = (sql: string): CouchCommand | null => { try { return parseCouch(sql) } catch { return null } }
export const splitCouch = (script: string): Statement[] => splitElastic(script)

/** Where a request goes: the database, and what is done there or the document. */
export function couchPlace(path: string): { database: string; api: string; rest: string[] } {
  const parts = path.split('/').filter(Boolean).map(decoded)
  const [database = '', api = '', ...rest] = parts
  return database.startsWith('_') && database !== '_users' && database !== '_replicator' && database !== '_global_changes' ? { database: '', api: database, rest: [api, ...rest].filter(Boolean) } : { database, api, rest }
}
const ASKS = new Set(['_find', '_explain', '_all_docs', '_bulk_get', '_dbs_info', '_revs_diff', '_missing_revs', '_changes', '_design_docs', '_local_docs', '_search_analyze'])

export function judgeCouch(sql: string): Judgement {
  const command = parseOrNull(sql)
  if (!command) return { verb: '', effect: 'unknown', dangers: [] }
  const { method, path } = command
  const { database, api, rest } = couchPlace(path)
  const is = (effect: Judgement['effect'], ...dangers: string[]): Judgement => ({ verb: api.startsWith('_') ? `${method} ${api}` : method, effect, dangers })
  if (/(?:^|\/)\.{1,2}(?:\/|$)|\/\//.test(decoded(path))) return is('unknown')
  if (method === 'GET' || method === 'HEAD') return is('read')
  if (!database) return is(ASKS.has(api) ? 'read' : 'unknown')
  if (method === 'POST' && (ASKS.has(api) || (api === '_design' && /^_(?:view|search|nouveau)$/.test(rest[1] ?? '')) || (api === '_partition' && /^_(?:find|explain|all_docs)$/.test(rest[1] ?? '')))) return is('read')
  if (!api) return method === 'PUT' ? is('schema') : method === 'DELETE' ? is('schema', `It permanently deletes the database ${database} and every document in it.`) : is('write')
  if (api === '_index') return is('schema')
  if (api === '_design') return /^_(?:update|rewrite)$/.test(rest[1] ?? '') ? is('unknown') : is('schema', ...(method === 'DELETE' ? ['It deletes a design document with its views and indexes.'] : []))
  if (api === '_purge') return is('write', 'It removes documents as if they had never been there, which copies of this database do not notice.')
  if (api === '_bulk_docs' || api === '_local' || !api.startsWith('_')) return is('write')
  return is(api === '_compact' || api === '_view_cleanup' || api === '_ensure_full_commit' ? 'write' : 'unknown')
}

/** Why an AI tool may not send a request as a plain read, or null when it may. */
export function couchAiObjection(sql: string): string | null {
  const command = parseOrNull(sql)
  if (!command) return 'This is not a request that can be read.'
  const { database, api, rest } = couchPlace(command.path)
  if (database.startsWith('_')) return `${database} belongs to the server, and can hold passwords.`
  if (!database) return api === '' || api === '_all_dbs' || api === '_dbs_info' || api === '_up' ? null : `${api} is not accepted here.`
  if (api === '_design' && /^_(?:show|list|rewrite|update)$/.test(rest[1] ?? '')) return `${rest[1]} runs code on the server.`
  return /(?:^|&)feed=(?:continuous|longpoll|eventsource)/.test(decoded(command.query)) ? 'A feed that never ends is not accepted here.' : null
}

/** What could show a private field in a way that looking for its name does not find. */
export function couchPrivacyObjection(sql: string): string | null {
  if (/\\u/i.test(sql)) return 'Escapes in names are not accepted, because the user keeps some names private.'
  const command = parseOrNull(sql)
  if (!command) return null
  const { api, rest } = couchPlace(command.path)
  return api === '_design' && rest.length > 1 ? 'Views can show a field under another name, so they are not accepted while the user keeps some names private. Use _find.' : null
}

/* What fields hold */

export const couchKind = (type: string): ColumnKind => (type === 'number' ? 'number' : type === 'boolean' ? 'boolean' : type === 'date' ? 'temporal' : type === 'array' || type === 'object' ? 'json' : 'text')
export const couchColumn = (name: string, type: string, more: Partial<TableColumn> = {}): TableColumn => ({ name, type, kind: couchKind(type), nullable: true, default: null, primaryKey: false, generated: false, autoIncrement: false, comment: '', ...more })
export const COUCH_KEYS = [
  couchColumn('_id', 'string', { nullable: false, primaryKey: true, autoIncrement: true }),
  couchColumn('_rev', 'string', { nullable: false, generated: true, comment: 'Changes each time the document does' }),
]
const DATE = /^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?$/
export function couchType(value: Json | undefined): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return DATE.test(value) ? 'date' : 'string'
  if (typeof value === 'boolean') return 'boolean'
  return Array.isArray(value) ? 'array' : isObject(value) ? 'object' : 'number'
}
/** A field that holds different things in different documents says so. */
export const joinCouch = (a: string, b: string): string => (!a || a === b ? b : !b ? a : /^(?:date|string)$/.test(a) && /^(?:date|string)$/.test(b) ? 'string' : 'mixed')

type Fields = Pick<TableDetail, 'columns'>
const field = (detail: Fields, name: string): TableColumn => detail.columns.find((c) => c.name === name) ?? couchColumn(name, '')

function valueOf(text: string | null, { name, type, kind }: TableColumn): Json {
  if (text === null) return null
  const t = text.trim()
  if (kind === 'number') { if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(t)) throw new Error(`"${t.slice(0, 60)}" is not a number, which ${name} holds.`); return readJson(t) }
  if (kind === 'boolean') { if (!/^(?:true|false|0|1)$/i.test(t)) throw new Error(`"${t.slice(0, 60)}" is not true or false, which ${name} holds.`); return /^(?:true|1)$/i.test(t) }
  if (kind === 'json') { try { return readJson(t) } catch (error) { throw new Error(`${name} needs valid JSON. ${(error as Error).message}`, { cause: error }) } }
  // What a new or mixed field holds is seen from how the value is written.
  if ((!type || type === 'mixed') && /^(?:-?\d|true$|false$|[[{])/.test(t)) { try { return readJson(t) } catch { return text } }
  return text
}
export function couchLiteral(value: string | null, kind: ColumnKind): string {
  if (value === null) return 'null'
  if (kind === 'number' || kind === 'boolean' || kind === 'json') { try { return JSON.stringify(readJson(value)) } catch { /* Written as text. */ } }
  return JSON.stringify(value)
}

/* Writing requests */

export const couchPath = (...parts: string[]): string => parts.map((p) => `/${encodeURIComponent(p)}`).join('')
const document = (values: Record<string, string | null>, detail: Fields): { [key: string]: Json } => Object.fromEntries(Object.entries(values).flatMap(([name, value]) => (name === '_rev' || (name === '_id' && !value) ? [] : [[name, name === '_id' ? value : valueOf(value, field(detail, name))]])))

/** A dot in a name would mean a field inside a field. */
const named = (name: string): string => name.replace(/[\\.]/g, '\\$&').replace(/^\$/, '\\$')
const literalPattern = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
function condition({ column, op, value }: ColumnFilter, detail: Fields): { [key: string]: Json } {
  const col = field(detail, column)
  const name = named(column)
  const is = (test: { [key: string]: Json }): { [key: string]: Json } => ({ [name]: test })
  // A field with both can hold 5 as a number or as a text.
  const either = (v: string): Json[] => { const one = valueOf(v, col); return col.type === 'mixed' && typeof one !== 'string' ? [one, v] : [one] }
  switch (op) {
    case 'is null': return { $or: [is({ $exists: false }), is({ $eq: null })] }
    case 'is not null': return is({ $exists: true, $ne: null })
    case '=': { const all = either(value); return is(all.length > 1 ? { $in: all } : { $eq: all[0]! }) }
    case '!=': return is({ $nin: either(value) })
    case 'in': {
      const values = value.split(',').map((v) => v.trim()).filter(Boolean)
      if (!values.length) throw new Error(`Enter at least one value for ${column}, separated by commas.`)
      return is({ $in: values.flatMap(either) })
    }
    case 'contains': case 'starts with':
      if (col.kind !== 'text' && col.kind !== 'temporal') throw new Error(`Only texts can be searched, and ${column} is of type ${col.type}.`)
      return is({ $regex: `(?i)${op === 'starts with' ? '^' : ''}${literalPattern(value)}` })
    default: return is({ [{ '<': '$lt', '<=': '$lte', '>': '$gt', '>=': '$gte' }[op]]: valueOf(value, col) })
  }
}

function selector(request: BrowseRequest, detail: Fields): { [key: string]: Json } {
  const parts = request.filters.map((f) => condition(f, detail))
  const own = request.rawWhere.trim()
  if (own) {
    let value: Json
    try { value = readJson(own) } catch (error) { throw new Error(`The condition is a selector in JSON, such as { "total": { "$gt": 100 } }. ${(error as Error).message}`, { cause: error }) }
    if (!isObject(value)) throw new Error('The condition is a selector in JSON, such as { "total": { "$gt": 100 } }.')
    parts.push(isObject(value['selector']) && Object.keys(value).length === 1 ? value['selector'] : value)
  }
  if (request.sort && request.sort.column !== '_id') parts.push({ [named(request.sort.column)]: { $gt: null } })
  return parts.length > 1 ? { $and: parts } : parts[0] ?? { _id: { $gt: null } }
}
export function browseCouch(request: BrowseRequest, detail: Pick<TableDetail, 'name' | 'columns'>, paged = true): string {
  const body: { [key: string]: Json } = { selector: selector(request, detail) }
  if (request.sort) body['sort'] = [{ [named(request.sort.column)]: request.sort.descending ? 'desc' : 'asc' }]
  if (paged) { body['limit'] = Math.trunc(request.limit); if (request.offset) body['skip'] = Math.trunc(request.offset) }
  return elasticRequest('POST', `${couchPath(detail.name)}/_find`, body)
}
/** The server counts all documents of a database, and no others. */
export const countCouch = (request: BrowseRequest, detail: Pick<TableDetail, 'name' | 'columns'>): string =>
  !request.filters.length && !request.rawWhere.trim() ? `GET ${couchPath(detail.name)}` : elasticRequest('POST', `${couchPath(detail.name)}/_find`, { selector: selector({ ...request, sort: null }, detail), fields: ['_id'] })

export function findCouch(detail: Pick<TableDetail, 'name' | 'columns'>, { text, exact }: FindRequest, limit: number): { sql: string; columns: string[] } | null {
  const tests = detail.columns.filter((c) => c.name !== '_rev' && c.kind !== 'json' && c.kind !== 'boolean').flatMap((c) => { try { return [{ name: c.name, test: condition({ column: c.name, op: exact || c.kind === 'number' ? '=' : 'contains', value: text }, detail) }] } catch { return [] } })
  return tests.length ? { sql: elasticRequest('POST', `${couchPath(detail.name)}/_find`, { selector: { $or: tests.map((t) => t.test) }, limit }), columns: tests.map((t) => t.name) } : null
}

/** The server only takes whole documents, so PATCH is done by Storelight: it reads that revision, puts these fields in and writes it back. */
export function changeCouch(change: RowChange, detail: Pick<TableDetail, 'name' | 'columns'>): string {
  if (change.type === 'insert') {
    const doc = document(change.values, detail)
    return change.values['_id'] ? elasticRequest('PUT', couchPath(detail.name, change.values['_id']), doc) : elasticRequest('POST', couchPath(detail.name), doc)
  }
  const { _id: id, _rev: rev } = change.key
  if (!id || !rev) throw new Error('The _id and _rev of a document are missing.')
  const at = `${couchPath(detail.name, id)}?rev=${encodeURIComponent(rev)}`
  if (change.type === 'delete') return `DELETE ${at}`
  const names = Object.keys(change.set)
  if (!names.length) throw new Error('There is nothing to update.')
  if (names.some((n) => n === '_id' || n === '_rev')) throw new Error('The _id of a document cannot change. Duplicate the document and delete this one.')
  return elasticRequest('PATCH', at, document(change.set, detail))
}
/** One document of an import. A gap in the file leaves the field out. */
export const couchLine = (row: (string | null)[], columns: string[], detail: Fields): string => JSON.stringify(document(Object.fromEntries(columns.flatMap((name, i) => (row[i] === null || row[i] === undefined ? [] : [[name, row[i]]]))), detail))
export const insertCouch = (documents: string[], detail: Pick<TableDetail, 'name'>): string => `POST ${couchPath(detail.name)}/_bulk_docs\n{ "docs": [\n${documents.join(',\n')}\n] }`
