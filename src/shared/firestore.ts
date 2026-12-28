/**
 * Firestore is asked in the notation of its own libraries, such as
 *   db.collection("orders").where("total", ">", 100).orderBy("total", "desc").limit(20).get()
 * It is read by the small parser here and never run as JavaScript. A collection is shown as a table and its documents as rows.
 */
import { MongoSyntaxError, mongoKey, Reader, type MongoCall, type MongoValue } from './mongo'
import type { Judgement } from './sql'
import { isClipped, type BrowseRequest, type ColumnFilter, type ColumnKind, type FindRequest, type RowChange, type TableColumn, type TableDetail } from './types'

/* What connects */

export const FIRESTORE_HOST = 'firestore.googleapis.com'
export const DEFAULT_DATABASE = '(default)'
export interface FirestoreOptions {
  /** The project. Empty means the one of the key file. */
  project?: string
  /** The key file of a service account. Empty means the sign-in of the gcloud tool. */
  key?: string
}
export function firestoreOptions(text: string): FirestoreOptions {
  const out: FirestoreOptions = {}
  for (const [name, raw] of new URLSearchParams(text)) {
    const value = raw.trim()
    if (name !== 'project' && name !== 'key') throw new Error(`${name} is not a setting of a Firestore connection. There are project and key.`)
    if (!value) continue
    if (name === 'project' && !/^(?:[a-z\d.-]+:)?[a-z][a-z\d-]{1,62}$/.test(value)) throw new Error(`"${value}" is not the ID of a project. It has small letters, digits and hyphens, such as my-shop-123456.`)
    if (name === 'key' && !/^(?:\/|~\/|[a-z]:[\\/])/i.test(value)) throw new Error('Give the full path of the key file, starting with / or ~/.')
    out[name] = value
  }
  return out
}
export const writeFirestoreOptions = (options: FirestoreOptions): string => new URLSearchParams(Object.entries(options).filter((e): e is [string, string] => Boolean(e[1]))).toString()

/* Values, in the form that the server sends and takes */

export type FireValue =
  | { nullValue: null } | { booleanValue: boolean } | { integerValue: string } | { doubleValue: number | string } | { timestampValue: string } | { stringValue: string }
  | { bytesValue: string } | { referenceValue: string } | { geoPointValue: { latitude?: number; longitude?: number } } | { arrayValue: { values?: FireValue[] } } | { mapValue: { fields?: Record<string, FireValue> } }
export type FireFields = Record<string, FireValue>

/** Where the documents of a database begin in the full name of one. */
export const documentsOf = (project: string, database: string): string => `projects/${project}/databases/${database || DEFAULT_DATABASE}/documents`
const pathIn = (name: string): string => name.replace(/^projects\/[^/]+\/databases\/[^/]+\/documents\/?/, '')

export function fireType(value: FireValue | undefined): string {
  if (!value || 'nullValue' in value) return ''
  if ('stringValue' in value) return 'string'
  if ('integerValue' in value || 'doubleValue' in value) return 'number'
  if ('booleanValue' in value) return 'boolean'
  if ('timestampValue' in value) return 'timestamp'
  if ('arrayValue' in value) return 'array'
  if ('mapValue' in value) return 'map'
  if ('referenceValue' in value) return 'reference'
  if ('geoPointValue' in value) return 'geopoint'
  return 'bytesValue' in value ? 'bytes' : ''
}
export const FIRE_TYPES = ['string', 'number', 'boolean', 'timestamp', 'map', 'array', 'geopoint', 'reference', 'bytes']
export const fireKind = (type: string): ColumnKind => (type === 'number' ? 'number' : type === 'boolean' ? 'boolean' : type === 'timestamp' ? 'temporal' : type === 'array' || type === 'map' ? 'json' : type === 'geopoint' ? 'other' : type === 'mixed' ? 'other' : 'text')
export const joinFire = (a: string, b: string): string => (!a || a === b ? b : !b ? a : 'mixed')

const double = (value: number | string): string => (typeof value === 'number' && Number.isInteger(value) && Math.abs(value) < 1e15 ? `${value}.0` : String(value))
/** A value inside a list or a map. What JSON has no word for is an object with one name that starts with $. */
export function fireJson(value: FireValue): string {
  if ('nullValue' in value) return 'null'
  if ('stringValue' in value) return JSON.stringify(value.stringValue)
  if ('integerValue' in value) return value.integerValue
  if ('doubleValue' in value) return typeof value.doubleValue === 'number' ? double(value.doubleValue) : `{"$number":"${value.doubleValue}"}`
  if ('booleanValue' in value) return String(value.booleanValue)
  if ('timestampValue' in value) return `{"$timestamp":"${value.timestampValue}"}`
  if ('referenceValue' in value) return `{"$ref":${JSON.stringify(pathIn(value.referenceValue))}}`
  if ('geoPointValue' in value) return `{"$geo":[${value.geoPointValue.latitude ?? 0},${value.geoPointValue.longitude ?? 0}]}`
  if ('bytesValue' in value) return `{"$bytes":"${value.bytesValue}"}`
  if ('arrayValue' in value) return `[${(value.arrayValue.values ?? []).map(fireJson).join(',')}]`
  return `{${Object.entries(value.mapValue.fields ?? {}).map(([k, v]) => `${JSON.stringify(k)}:${fireJson(v)}`).join(',')}}`
}
/** What a cell shows. In a column with several types, everything but text is written as in a command, so that it can be told apart. */
export function fireText(value: FireValue | undefined): string | null {
  if (!value || 'nullValue' in value) return null
  if ('stringValue' in value) return value.stringValue
  if ('doubleValue' in value) return typeof value.doubleValue === 'number' ? String(value.doubleValue) : value.doubleValue
  if ('timestampValue' in value) return value.timestampValue
  if ('referenceValue' in value) return pathIn(value.referenceValue)
  if ('geoPointValue' in value) return `${value.geoPointValue.latitude ?? 0}, ${value.geoPointValue.longitude ?? 0}`
  if ('bytesValue' in value) return `0x${Array.from(atob(value.bytesValue), (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('').toUpperCase()}`
  return fireJson(value)
}

const KNOWN = new Set(['Timestamp', 'Date', 'GeoPoint', 'Bytes'])
class FireReader extends Reader {
  protected override known(name: string, at: number, depth: number): MongoValue | null {
    if (name === 'db') {
      this.need('.', 'after db')
      if (this.word() !== 'doc') this.fail('Point at a document here, such as db.doc("users/1").', at)
      return { t: 'call', name: 'db.doc', args: this.args('doc', depth), at }
    }
    if (name === 'FieldValue' || name === 'Filter') {
      this.need('.', `after ${name}`)
      const what = this.word()
      const all = name === 'Filter' ? ['where', 'or', 'and'] : ['serverTimestamp', 'delete', 'increment', 'arrayUnion', 'arrayRemove']
      if (!all.includes(what)) this.fail(`${name}.${what} is not known here. There are ${all.join(', ')}.`, at)
      return { t: 'call', name: `${name}.${what}`, args: this.args(what, depth), at }
    }
    if (!KNOWN.has(name)) this.fail(`${name || 'This'} is not known here. Put text in quotes. Variables and functions are not supported.`, at)
    if (name === 'Timestamp' && this.take('.')) {
      const what = this.word()
      if (what !== 'fromDate' && what !== 'now') this.fail('Write a time as Timestamp("2026-01-31T09:30:00Z").', at)
      return { t: 'call', name: 'Timestamp', args: this.args(what, depth), at }
    }
    return { t: 'call', name, args: this.args(name, depth), at }
  }
  /** db.batch([...]) holds whole commands. */
  batch(): FireCommand[] {
    this.need('(', 'after batch')
    this.need('[', 'around the changes of a batch')
    const out: FireCommand[] = []
    while (!this.take(']')) {
      const at = this.at
      const one = this.command()
      if (one.type !== 'write') this.fail('A batch only holds changes, such as db.doc("users/1").update({ … }).', at)
      out.push(one)
      if (!this.take(',') && this.peek() !== ']') this.fail(this.peek() ? 'Expected a comma or ] here.' : 'This [ has no closing ].')
    }
    this.take(',')
    this.need(')', 'after the changes')
    if (!out.length) this.fail('This batch is empty.')
    return out
  }

  command(): FireCommand {
    this.space()
    const start = this.at
    if (this.word() !== 'db') this.fail('A command starts with db, such as db.collection("orders").get().', start)
    /** The path so far. An odd number of parts is a collection, and an even one a document. */
    const path: string[] = []
    let group = false
    const calls: MongoCall[] = []
    while (this.take('.')) {
      this.space()
      const at = this.at
      const name = this.word()
      if (!name) this.fail('Expected a name after the point.')
      if (name === 'batch' && !path.length && !calls.length) return { type: 'batch', writes: this.batch() }
      const call: MongoCall = { name, args: this.args(name), at }
      const inside = (what: string, odd: boolean): string[] => {
        const [first] = call.args
        const parts = first?.t === 'string' && call.args.length === 1 ? first.value.split('/').filter(Boolean) : []
        if (!parts.length || (path.length + parts.length) % 2 !== Number(odd)) this.fail(`${name} takes ${what} in quotes.`, at)
        return parts
      }
      if (calls.length) calls.push(call)
      else if (name === 'collection' && path.length % 2 === 0 && !group) path.push(...inside('the name of a collection, such as "orders" or "orders/1/items",', true))
      else if (name === 'collectionGroup' && !path.length) { const parts = inside('the name of a collection', true); if (parts.length > 1) this.fail('collectionGroup takes one name, such as "items".', at); path.push(...parts); group = true }
      else if (name === 'doc' && !group && (path.length % 2 === 1 || !path.length)) path.push(...inside(path.length ? 'the ID of a document' : 'the path of a document, such as "orders/1",', false))
      else calls.push(call)
    }
    if (!calls.length) this.fail(path.length ? 'Say what to do with it, such as .get().' : 'Say what to do, such as db.collection("orders").get().')
    return finish(this, { path, group, calls })
  }
}

export interface FireQuery { path: string[]; group: boolean; calls: MongoCall[] }
export type FireWrite = { type: 'write'; verb: 'add' | 'create' | 'set' | 'update' | 'delete'; path: string[]; args: MongoValue[]; at: number }
export type FireCommand =
  | { type: 'query'; query: FireQuery; end: { name: 'get' | 'count' | 'sum' | 'average'; field?: string } }
  | { type: 'document'; path: string[] }
  | { type: 'collections'; path: string[] }
  | FireWrite
  | { type: 'batch'; writes: FireCommand[] }

const STEPS = new Set(['where', 'orderBy', 'limit', 'limitToLast', 'offset', 'select', 'startAt', 'startAfter', 'endAt', 'endBefore'])

function finish(r: FireReader, { path, group, calls }: FireQuery): FireCommand {
  const last = calls.at(-1)!
  const only = (call: MongoCall): void => { if (calls.length > 1) r.fail(`${call.name} stands alone after ${path.length ? 'the document or collection' : 'db'}.`, call.at) }
  if (last.name === 'listCollections') { only(last); if (path.length % 2) r.fail('Collections are below a document. Use db.listCollections() for those of the database.', last.at); return { type: 'collections', path } }
  if (!path.length) r.fail(`${last.name} is not known here. Start with db.collection("orders") or db.doc("orders/1").`, last.at)
  if (path.length % 2 === 0) {
    only(last)
    if (last.name === 'get') return { type: 'document', path }
    if (last.name !== 'set' && last.name !== 'update' && last.name !== 'delete' && last.name !== 'create') r.fail(`${calls[0]!.name} cannot be done with a document. There are get, set, create, update, delete, collection and listCollections.`, calls[0]!.at)
    return { type: 'write', verb: last.name, path, args: last.args, at: last.at }
  }
  if (last.name === 'add' && !group) { only(last); return { type: 'write', verb: 'add', path, args: last.args, at: last.at } }
  const end = calls.findIndex((c) => c.name === 'get' || c.name === 'count' || c.name === 'sum' || c.name === 'average')
  const steps = end < 0 ? calls : calls.slice(0, end)
  const wrong = steps.find((c) => !STEPS.has(c.name))
  if (wrong) r.fail(wrong.name === 'delete' || wrong.name === 'update' || wrong.name === 'set' ? `Firestore can only ${wrong.name} one document at a time. Name it with .doc("its ID").` : `${wrong.name} is not known here. After a collection come ${[...STEPS].join(', ')}, and then get, count, sum or average.`, wrong.at)
  if (end < 0) r.fail('End with .get() to run this query, or with .count().')
  const what = calls[end]!
  const rest = calls.slice(end + 1)
  if (rest.length && !(what.name !== 'get' && rest.length === 1 && rest[0]!.name === 'get')) r.fail(`Nothing comes after ${what.name}().`, rest[0]!.at)
  const query = { path, group, calls: steps }
  if (what.name === 'get' || what.name === 'count') return { type: 'query', query, end: { name: what.name } }
  const [field] = what.args
  if (field?.t !== 'string') r.fail(`${what.name} takes the name of a field in quotes.`, what.at)
  return { type: 'query', query, end: { name: what.name as 'sum' | 'average', field: field.value } }
}

export function parseFirestore(text: string): FireCommand {
  const r = new FireReader(text)
  const command = r.command()
  r.take(';')
  if (r.peek()) r.fail(`${r.peek()} does not belong here.`)
  return command
}
const parseOrNull = (sql: string): FireCommand | null => { try { return parseFirestore(sql) } catch { return null } }

export function judgeFirestore(sql: string): Judgement {
  const command = parseOrNull(sql)
  if (!command) return { verb: '', effect: 'unknown', dangers: [] }
  if (command.type === 'write') return { verb: command.verb, effect: 'write', dangers: [] }
  if (command.type === 'batch') return { verb: 'batch', effect: 'write', dangers: [] }
  return { verb: command.type === 'query' ? command.end.name : command.type === 'collections' ? 'listCollections' : 'get', effect: 'read', dangers: [] }
}

/* From a command to what the server takes */

const bad = (message: string, at = 0): never => { throw new MongoSyntaxError(message, at) }
const text = (value: MongoValue | undefined): string | null => (value?.t === 'string' ? value.value : null)
const timeOf = (written: string): string | null => {
  const found = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d)(:\d\d)?(\.\d{1,9})?\s*(Z|[+-]\d\d:?\d\d)?)?$/i.exec(written.trim())
  if (!found) return null
  const [, day, time = '00:00', seconds = ':00', part = '', zone = 'Z'] = found
  const at = new Date(`${day}T${time}${seconds}${/^[+-]\d{4}$/.test(zone) ? `${zone.slice(0, 3)}:${zone.slice(3)}` : zone}`)
  // Firestore keeps millionths of a second, and a Date only thousandths.
  return Number.isNaN(at.getTime()) ? null : at.toISOString().replace('.000Z', `${part}Z`)
}

/** `root` is where the documents of the database begin. */
export function toFire(value: MongoValue, root: string): FireValue {
  switch (value.t) {
    case 'null': return { nullValue: null }
    case 'boolean': return { booleanValue: value.value }
    case 'string': return { stringValue: value.value }
    case 'number': return /^-?\d+$/.test(value.text) && BigInt(value.text) >= -(2n ** 63n) && BigInt(value.text) < 2n ** 63n ? { integerValue: BigInt(value.text).toString() } : /^-?(?:Infinity|NaN)$/.test(value.text) ? { doubleValue: value.text } : { doubleValue: Number(value.text) }
    case 'regex': return bad('Firestore cannot look for a pattern.')
    case 'array': return { arrayValue: { values: value.items.map((v) => (v.t === 'array' ? bad('Firestore does not keep a list directly in a list. Put a map around it.') : toFire(v, root))) } }
    case 'object': {
      const [first] = value.entries
      if (first && value.entries.length === 1 && first[0].startsWith('$')) {
        const [name, inner] = first
        const own = text(inner)
        if (name === '$timestamp' && own !== null) return { timestampValue: timeOf(own) ?? bad(`"${own}" is not a time.`) }
        if (name === '$ref' && own !== null) return { referenceValue: `${root}/${own}` }
        if (name === '$bytes' && own !== null) return { bytesValue: own }
        if (name === '$number' && own !== null) return { doubleValue: own }
        if (name === '$geo' && inner.t === 'array') return geo(inner.items, 0)
      }
      return { mapValue: { fields: Object.fromEntries(value.entries.map(([k, v]) => [k, toFire(v, root)])) } }
    }
    case 'call': {
      const [first] = value.args
      const own = text(first)
      if (value.name === 'db.doc') return own && own.split('/').filter(Boolean).length % 2 === 0 ? { referenceValue: `${root}/${own.split('/').filter(Boolean).join('/')}` } : bad('db.doc takes the path of a document, such as "users/1".', value.at)
      if (value.name === 'GeoPoint') return geo(value.args, value.at)
      if (value.name === 'Bytes') return { bytesValue: own ?? bad('Bytes takes base64 in quotes.', value.at) }
      if (value.name === 'Timestamp' || value.name === 'Date') {
        if (!first) return { timestampValue: new Date().toISOString() }
        if (first.t === 'call') return toFire(first, root)
        return { timestampValue: (own === null ? null : timeOf(own)) ?? bad('This is not a time. Write it as Timestamp("2026-01-31T09:30:00Z").', value.at) }
      }
      return bad(value.name.startsWith('FieldValue.') ? `${value.name} only works on a field of its own in set, create, add and update.` : `${value.name} does not belong here.`, value.at)
    }
  }
}
function geo(args: MongoValue[], at: number): FireValue {
  const [latitude, longitude] = args.map((a) => (a.t === 'number' ? Number(a.text) : Number.NaN))
  return args.length === 2 && Math.abs(latitude!) <= 90 && Math.abs(longitude!) <= 180 ? { geoPointValue: { latitude: latitude!, longitude: longitude! } } : bad('GeoPoint takes a latitude and a longitude, such as GeoPoint(18.52, 73.85).', at)
}

/** Everywhere a field is named, a name with a point or a space stands between backquotes. */
export const fieldPath = (name: string): string => (/^[A-Za-z_]\w*$/.test(name) ? name : `\`${name.replace(/[\\`]/g, '\\$&')}\``)
/** What a person writes: points go into maps, unless they wrote the backquotes. */
const written = (name: string): string => (name.includes('`') ? name : name.split('.').map(fieldPath).join('.'))

type Filter = { fieldFilter: { field: { fieldPath: string }; op: string; value: FireValue } } | { unaryFilter: { field: { fieldPath: string }; op: string } } | { compositeFilter: { op: 'AND' | 'OR'; filters: Filter[] } }
export interface FireOrder { field: { fieldPath: string }; direction: 'ASCENDING' | 'DESCENDING' }
export interface StructuredQuery {
  from: { collectionId: string; allDescendants?: true }[]
  select?: { fields: { fieldPath: string }[] }
  where?: Filter
  orderBy?: FireOrder[]
  startAt?: { values: FireValue[]; before: boolean }
  endAt?: { values: FireValue[]; before: boolean }
  offset?: number
  limit?: number
}
const OPS: Record<string, string> = { '==': 'EQUAL', '=': 'EQUAL', '!=': 'NOT_EQUAL', '<': 'LESS_THAN', '<=': 'LESS_THAN_OR_EQUAL', '>': 'GREATER_THAN', '>=': 'GREATER_THAN_OR_EQUAL', 'array-contains': 'ARRAY_CONTAINS', 'array-contains-any': 'ARRAY_CONTAINS_ANY', in: 'IN', 'not-in': 'NOT_IN' }
const RANGE = new Set(['NOT_EQUAL', 'LESS_THAN', 'LESS_THAN_OR_EQUAL', 'GREATER_THAN', 'GREATER_THAN_OR_EQUAL', 'NOT_IN'])

/** The name of a document as the value of __name__, which is its ID or its path. */
const nameValue = (value: FireValue, base: string, root: string): FireValue => {
  if ('stringValue' in value) return { referenceValue: `${value.stringValue.includes('/') ? root : base}/${value.stringValue}` }
  if ('arrayValue' in value) return { arrayValue: { values: (value.arrayValue.values ?? []).map((v) => nameValue(v, base, root)) } }
  return value
}

/** The query for the server, and the collection it goes to. */
export function structured({ path, group, calls }: FireQuery, root: string): { parent: string; query: StructuredQuery; reversed: boolean } {
  const parent = path.length > 1 ? `${root}/${path.slice(0, -1).join('/')}` : root
  const base = `${parent}/${path.at(-1)!}`
  const query: StructuredQuery = { from: [{ collectionId: path.at(-1)!, ...(group ? { allDescendants: true } : {}) }] }
  const filters: Filter[] = []
  let reversed = false
  const test = (args: MongoValue[], at: number): Filter => {
    const [first, op, value] = args
    if (first?.t === 'call' && args.length === 1) return combined(first)
    const field = text(first)
    const code = OPS[text(op) ?? '']
    if (field === null || !code || !value || args.length !== 3) return bad(`where takes a field, a comparison and a value, such as where("total", ">", 100). The comparisons are ${Object.keys(OPS).filter((o) => o !== '=').join(', ')}.`, at)
    const own = toFire(value, root)
    const place = { fieldPath: written(field) }
    if ('nullValue' in own && (code === 'EQUAL' || code === 'NOT_EQUAL')) return { unaryFilter: { field: place, op: code === 'EQUAL' ? 'IS_NULL' : 'IS_NOT_NULL' } }
    if ('doubleValue' in own && own.doubleValue === 'NaN' && (code === 'EQUAL' || code === 'NOT_EQUAL')) return { unaryFilter: { field: place, op: code === 'EQUAL' ? 'IS_NAN' : 'IS_NOT_NAN' } }
    return { fieldFilter: { field: place, op: code, value: field === '__name__' ? nameValue(own, base, root) : own } }
  }
  const combined = (value: MongoValue & { t: 'call' }): Filter => {
    if (value.name === 'Filter.where') return test(value.args, value.at)
    if (value.name !== 'Filter.or' && value.name !== 'Filter.and') return bad(`${value.name} does not belong here.`, value.at)
    if (!value.args.length) return bad(`${value.name} is empty.`, value.at)
    const inner = value.args.map((a) => (a.t === 'call' ? combined(a) : bad(`${value.name} takes filters, such as Filter.where("city", "==", "Pune").`, value.at)))
    return inner.length === 1 ? inner[0]! : { compositeFilter: { op: value.name === 'Filter.or' ? 'OR' : 'AND', filters: inner } }
  }
  const whole = (call: MongoCall): number => { const [n] = call.args; return n?.t === 'number' && /^\d+$/.test(n.text) && Number(n.text) <= 2147483647 ? Number(n.text) : bad(`${call.name} takes a whole number.`, call.at) }
  for (const call of calls) {
    const { name, args, at } = call
    if (name === 'where') filters.push(test(args, at))
    else if (name === 'orderBy') {
      const field = text(args[0])
      const direction = args[1] === undefined ? 'asc' : text(args[1])
      if (field === null || (direction !== 'asc' && direction !== 'desc')) bad('orderBy takes a field, and "desc" to turn the order around.', at)
      ;(query.orderBy ??= []).push({ field: { fieldPath: written(field!) }, direction: direction === 'desc' ? 'DESCENDING' : 'ASCENDING' })
    } else if (name === 'select') query.select = { fields: args.length ? args.map((a) => ({ fieldPath: written(text(a) ?? bad('select takes names of fields in quotes.', at)) })) : [{ fieldPath: '__name__' }] }
    else if (name === 'limit' || name === 'limitToLast') { query.limit = whole(call); reversed = name === 'limitToLast' }
    else if (name === 'offset') query.offset = whole(call)
    else {
      if (!args.length || !query.orderBy || args.length > query.orderBy.length) bad(`${name} takes a value for each orderBy that stands before it.`, at)
      const cursor = { values: args.map((a, i) => { const v = toFire(a, root); return query.orderBy![i]!.field.fieldPath === '__name__' ? nameValue(v, base, root) : v }), before: name === 'startAt' || name === 'endBefore' }
      if (name.startsWith('start')) query.startAt = cursor
      else query.endAt = cursor
    }
  }
  if (filters.length) query.where = filters.length === 1 ? filters[0]! : { compositeFilter: { op: 'AND', filters } }
  if (reversed) {
    if (!query.orderBy) bad('limitToLast needs an orderBy.')
    query.orderBy = query.orderBy!.map((o) => ({ ...o, direction: o.direction === 'ASCENDING' ? 'DESCENDING' : 'ASCENDING' }))
    const turn = (c: StructuredQuery['startAt']): StructuredQuery['startAt'] => c && { ...c, before: !c.before }
    const { startAt, endAt, ...rest } = query
    return { parent, query: { ...rest, ...(endAt ? { startAt: turn(endAt)! } : {}), ...(startAt ? { endAt: turn(startAt)! } : {}) }, reversed }
  }
  return { parent, query, reversed }
}

/** The whole order of a query, which the server otherwise only follows without saying it. A page after another one needs it. */
export function fullOrder(query: StructuredQuery): FireOrder[] {
  const order = [...(query.orderBy ?? [])]
  const has = (name: string): boolean => order.some((o) => o.field.fieldPath === name)
  const direction = order.at(-1)?.direction ?? 'ASCENDING'
  const ranges = new Set<string>()
  const walk = (f: Filter | undefined): void => {
    if (!f) return
    if ('compositeFilter' in f) f.compositeFilter.filters.forEach(walk)
    else if ('unaryFilter' in f ? f.unaryFilter.op.startsWith('IS_NOT') : RANGE.has(f.fieldFilter.op)) ranges.add('unaryFilter' in f ? f.unaryFilter.field.fieldPath : f.fieldFilter.field.fieldPath)
  }
  walk(query.where)
  for (const name of [...ranges].sort()) if (!has(name) && name !== '__name__') order.push({ field: { fieldPath: name }, direction })
  if (!has('__name__')) order.push({ field: { fieldPath: '__name__' }, direction })
  return order
}

export interface Write { update?: { name: string; fields: FireFields }; delete?: string; updateMask?: { fieldPaths: string[] }; updateTransforms?: object[]; currentDocument?: { exists?: boolean; updateTime?: string } }

const transform = (path: string, value: MongoValue & { t: 'call' }, root: string): object => {
  const what = value.name.slice('FieldValue.'.length)
  if (what === 'serverTimestamp') return { fieldPath: path, setToServerValue: 'REQUEST_TIME' }
  if (what === 'increment') return { fieldPath: path, increment: value.args[0]?.t === 'number' ? toFire(value.args[0], root) : bad('increment takes a number.', value.at) }
  return { fieldPath: path, [what === 'arrayUnion' ? 'appendMissingElements' : 'removeAllFromArray']: { values: value.args.map((a) => toFire(a, root)) } }
}
const isSpecial = (value: MongoValue): value is MongoValue & { t: 'call' } => value.t === 'call' && value.name.startsWith('FieldValue.')

/** One change as the server takes it. `newId` names a document that has no ID yet. */
export function writeOf(command: FireWrite, root: string, newId: () => string): Write {
  const { verb, args, at } = command
  const [data, more] = args
  const name = `${root}/${[...command.path, ...(verb === 'add' ? [newId()] : [])].join('/')}`
  const option = (from: MongoValue | undefined, key: string): MongoValue | undefined => (from?.t === 'object' ? from.entries.find(([k]) => k === key)?.[1] : undefined)
  const when = option(verb === 'delete' ? data : more, 'lastUpdateTime')
  const seen = when ? toFire(when, root) : null
  const known = seen ? ('timestampValue' in seen ? { updateTime: seen.timestampValue } : bad('lastUpdateTime takes a Timestamp.', at)) : null
  if (verb === 'delete') return { delete: name, ...(known ? { currentDocument: known } : {}) }
  if (data?.t !== 'object') return bad(`${verb} takes the fields of the document, such as { name: "Asha" }.`, at)
  const transforms: object[] = []
  if (verb === 'update') {
    if (!data.entries.length) return bad('There is nothing to update.', at)
    const fields: FireFields = {}
    const mask: string[] = []
    for (const [key, value] of data.entries) {
      const path = written(key)
      if (isSpecial(value) && value.name !== 'FieldValue.delete') { transforms.push(transform(path, value, root)); continue }
      mask.push(path)
      if (isSpecial(value)) continue
      // A path through maps is sent as the maps themselves.
      const parts = key.includes('`') ? [key.replace(/^`|`$/g, '').replace(/\\([\\`])/g, '$1')] : key.split('.')
      let into = fields
      for (const part of parts.slice(0, -1)) {
        const there = (into[part] ??= { mapValue: { fields: {} } }) as { mapValue: { fields: FireFields } }
        into = there.mapValue.fields
      }
      into[parts.at(-1)!] = toFire(value, root)
    }
    return { update: { name, fields }, updateMask: { fieldPaths: mask }, ...(transforms.length ? { updateTransforms: transforms } : {}), currentDocument: known ?? { exists: true } }
  }
  const merge = option(more, 'merge')
  const fields: FireFields = {}
  const mask: string[] = []
  for (const [key, value] of data.entries) {
    if (isSpecial(value)) { if (value.name === 'FieldValue.delete') mask.push(fieldPath(key)); else transforms.push(transform(fieldPath(key), value, root)); continue }
    fields[key] = toFire(value, root)
    mask.push(...(value.t === 'object' && value.entries.length && merge ? leaves(value, fieldPath(key)) : [fieldPath(key)]))
  }
  return {
    update: { name, fields }, ...(merge?.t === 'boolean' && merge.value ? { updateMask: { fieldPaths: mask } } : {}), ...(transforms.length ? { updateTransforms: transforms } : {}),
    ...(verb === 'add' || verb === 'create' ? { currentDocument: { exists: false } } : {}),
  }
}
/** A merge reaches into maps, and leaves what they hold besides. */
const leaves = (value: MongoValue & { t: 'object' }, path: string): string[] => value.entries.flatMap(([k, v]) => (v.t === 'object' && v.entries.length && !v.entries[0]![0].startsWith('$') ? leaves(v, `${path}.${fieldPath(k)}`) : [v.t === 'object' && v.entries[0]?.[0].startsWith('$') ? path : `${path}.${fieldPath(k)}`]))

/* Columns */

export const fireColumn = (name: string, type: string, more: Partial<TableColumn> = {}): TableColumn => ({ name, type, kind: fireKind(type), nullable: true, default: null, primaryKey: false, generated: false, autoIncrement: false, comment: '', ...more })
/** The names that Firestore keeps for itself, so no field can have them. */
export const FIRE_ID = '__name__'
export const FIRE_TIME = '__update_time__'
export const FIRE_KEYS = [
  fireColumn(FIRE_ID, 'string', { nullable: false, primaryKey: true, autoIncrement: true, comment: 'The ID of the document' }),
  fireColumn(FIRE_TIME, 'timestamp', { nullable: false, generated: true, comment: 'When the document last changed' }),
]
/** A collection that lies below documents is shown once, whatever the documents above it are. */
export const isGroup = (table: string): boolean => table.startsWith('*/')
const quote = (value: string): string => JSON.stringify(value).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')
export const fireCollection = (table: string): string => (isGroup(table) ? `db.collectionGroup(${quote(table.slice(2))})` : `db.collection(${quote(table)})`)
const fireDoc = (table: string, id: string): string => (isGroup(table) || id.includes('/') ? `db.doc(${quote(id)})` : `db.collection(${quote(table)}).doc(${quote(id)})`)

/* Writing commands */

type Fields = Pick<TableDetail, 'columns'>
const field = (detail: Fields, name: string): TableColumn => detail.columns.find((c) => c.name === name) ?? fireColumn(name, '')
const wrong = (value: string, what: string): never => { throw new Error(`"${value.slice(0, 60)}" is not ${what}.`) }

/** Writes what is in a cell as a value of the type that its column has. */
export function fireLiteral(value: string | null, type: string): string {
  if (value === null) return 'null'
  const t = value.trim()
  const number = /^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(t) || /^-?Infinity$|^NaN$/.test(t)
  const json = (): string => { try { toFire(new FireReader(t).value(), ''); return parseWhole(t) } catch (error) { throw new Error(`This is not valid JSON. ${(error as Error).message}`, { cause: error }) } }
  switch (type) {
    case 'string': return quote(value)
    case 'number': return number ? t : wrong(t, 'a number')
    case 'boolean': return /^(?:true|1)$/i.test(t) ? 'true' : /^(?:false|0)$/i.test(t) ? 'false' : wrong(t, 'true or false')
    case 'timestamp': return `Timestamp(${quote(timeOf(t) ?? wrong(t, 'a time such as 2026-01-31 or 2026-01-31T09:30:00Z'))})`
    case 'reference': return t.split('/').filter(Boolean).length % 2 === 0 && t ? `db.doc(${quote(t)})` : wrong(t, 'the path of a document, such as users/1')
    case 'geopoint': { const at = /^\(?\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)?$/.exec(t); return at ? `GeoPoint(${at[1]}, ${at[2]})` : wrong(t, 'a place such as 18.52, 73.85') }
    case 'bytes': return /^0x(?:[\da-f]{2})*$/i.test(t) ? `Bytes(${quote(btoa(t.slice(2).replace(/../g, (h) => String.fromCharCode(Number.parseInt(h, 16)))))})` : wrong(t, 'binary. Write 0x followed by pairs of hex digits')
    case 'array': case 'map': return json()
    default:
      // What a new or mixed field holds is seen from how the value is written.
      if (number || /^(?:true|false)$/.test(t)) return t
      if (/^(?:[[{"]|Timestamp\(|GeoPoint\(|Bytes\(|db\.doc\()/.test(t)) { try { return json() } catch { /* Plain text. */ } }
      return quote(value)
  }
}
function parseWhole(value: string): string {
  const r = new FireReader(value)
  r.value()
  if (r.peek()) r.fail(`${r.peek()} does not belong here.`)
  return value
}
const literalFor = (detail: Fields, name: string, value: string | null): string => fireLiteral(value, field(detail, name).type)
/** The name of a field in where, orderBy and update. */
const named = (name: string): string => quote(name === FIRE_ID ? name : fieldPath(name))

function condition({ column, op, value }: ColumnFilter, detail: Fields): string {
  const { type } = field(detail, column)
  if (column === FIRE_TIME) throw new Error('Firestore cannot search by the time of the last change.')
  const is = (test: string, literal: string): string => `.where(${named(column)}, "${test}", ${literal})`
  switch (op) {
    case 'is null': return is('==', 'null')
    case 'is not null': return is('!=', 'null')
    case '=': return is('==', literalFor(detail, column, value))
    case 'in': {
      const values = value.split(',').map((v) => v.trim()).filter(Boolean)
      if (!values.length) throw new Error(`Enter at least one value for ${column}, separated by commas.`)
      return is('in', `[${values.map((v) => literalFor(detail, column, v)).join(', ')}]`)
    }
    case 'starts with':
      if (type !== 'string') throw new Error(`Only texts can start with something, and ${column} is of type ${type || 'unknown'}.`)
      // The last character there is comes after every text that starts in this way.
      return `${is('>=', quote(value))}.where(${named(column)}, "<=", ${quote(value).slice(0, -1)}\\uf8ff")`
    case 'contains':
      if (type !== 'array') throw new Error('Firestore cannot search inside texts. Use “starts with”, or = for a whole value. It can look for one value in a list.')
      return is('array-contains', fireLiteral(value, ''))
    default: return is(op, literalFor(detail, column, value))
  }
}

export function whereFire(request: BrowseRequest, detail: Fields): string {
  let out = request.filters.map((f) => condition(f, detail)).join('')
  const own = request.rawWhere.trim()
  if (own) {
    const chain = own.startsWith('.') ? own : `.${own}`
    let command: FireCommand
    try { command = parseFirestore(`db.collection("x")${chain}.get()`) } catch (error) { throw new Error(`The condition is written as in a query, such as where("total", ">", 100). ${(error as Error).message}`, { cause: error }) }
    if (command.type !== 'query' || command.query.calls.some((c) => c.name !== 'where')) throw new Error('Only where(…) can stand in the condition.')
    out += chain
  }
  return out
}
export function browseFirestore(request: BrowseRequest, detail: TableDetail, paged = true): string {
  const { sort } = request
  if (sort?.column === FIRE_TIME) throw new Error('Firestore cannot sort by the time of the last change.')
  return `${fireCollection(detail.name)}${whereFire(request, detail)}${sort ? `.orderBy(${named(sort.column)}${sort.descending ? ', "desc"' : ''})` : ''}${paged ? `${request.offset ? `.offset(${Math.trunc(request.offset)})` : ''}.limit(${Math.trunc(request.limit)})` : ''}.get()`
}
export const countFirestore = (request: BrowseRequest, detail: TableDetail): string => `${fireCollection(detail.name)}${whereFire(request, detail)}.count().get()`

/** Finds the documents that hold a value in one of these fields. Firestore can only find whole values, and tests up to 30 fields at once. */
export function findFirestore(detail: TableDetail, { text: wanted, exact }: FindRequest, limit: number): { sql: string; columns: string[] } | null {
  if (!exact) return null
  const tests = detail.columns.flatMap((c) => {
    if (c.generated || c.kind === 'json' || c.type === 'bytes' || c.type === 'geopoint' || (c.name === FIRE_ID && (isGroup(detail.name) || wanted.includes('/')))) return []
    try { return [{ name: c.name, test: `Filter.where(${named(c.name)}, "==", ${fireLiteral(wanted, c.type)})` }] } catch { return [] }
  }).slice(0, 30)
  if (!tests.length) return null
  return { sql: `${fireCollection(detail.name)}.where(Filter.or(${tests.map((t) => t.test).join(', ')})).limit(${limit}).get()`, columns: tests.map((t) => t.name) }
}

const document = (values: Record<string, string | null>, detail: Fields): string => {
  const names = Object.keys(values).filter((n) => n !== FIRE_ID && n !== FIRE_TIME)
  return names.length ? `{ ${names.map((n) => `${mongoKey(n)}: ${literalFor(detail, n, values[n]!)}`).join(', ')} }` : '{}'
}
const insertOne = (values: Record<string, string | null>, detail: TableDetail): string => {
  const id = values[FIRE_ID]
  if (isGroup(detail.name) && !id?.includes('/')) throw new Error(`Give the whole path of the new document in ${FIRE_ID}, such as orders/1/${detail.name.slice(2)}/2.`)
  return id ? `${fireDoc(detail.name, id)}.create(${document(values, detail)})` : `${fireCollection(detail.name)}.add(${document(values, detail)})`
}

export function changeFirestore(change: RowChange, detail: TableDetail): string {
  if (change.type === 'insert') return insertOne(change.values, detail)
  const id = change.key[FIRE_ID]
  if (!id) throw new Error('The ID of a document is missing.')
  const time = change.key[FIRE_TIME]
  const seen = time ? `{ lastUpdateTime: Timestamp(${quote(time)}) }` : ''
  if (change.type === 'delete') return `${fireDoc(detail.name, id)}.delete(${seen})`
  const names = Object.keys(change.set)
  if (!names.length) throw new Error('There is nothing to update.')
  if (names.includes(FIRE_ID)) throw new Error('Firestore does not let the ID of a document change. Duplicate the document and delete this one.')
  for (const n of names) { const v = change.before[n]; if (v !== undefined && isClipped(v)) throw new Error(`${n} is too long to be changed here.`) }
  // An update takes a path, so a name with a point in it needs its backquotes.
  const fields = names.map((n) => `${/^[A-Za-z_]\w*$/.test(n) ? mongoKey(n) : quote(fieldPath(n))}: ${literalFor(detail, n, change.set[n]!)}`)
  return `${fireDoc(detail.name, id)}.update({ ${fields.join(', ')} }${seen ? `, ${seen}` : ''})`
}

/** One document of an import. A gap in the file leaves the field out. */
export const fireLine = (row: (string | null)[], columns: string[], detail: TableDetail): string => insertOne(Object.fromEntries(columns.flatMap((name, i) => (row[i] === null || row[i] === undefined ? [] : [[name, row[i]]]))), detail)
export const insertFirestore = (lines: string[]): string => (lines.length === 1 ? lines[0]! : `db.batch([\n${lines.map((l) => `  ${l}`).join(',\n')}\n])`)
