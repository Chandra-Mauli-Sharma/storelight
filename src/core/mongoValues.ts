/** Turns documents into rows of text and commands into values, without losing the type of anything. */
import {
  Binary, BSONRegExp, BSONSymbol, Code, DBRef, Decimal128, Double, Int32, Long, MaxKey, MinKey, ObjectId, Timestamp, UUID, type Document,
} from 'mongodb'
import { mongoKind, WRAPPED, type MongoValue } from '../shared/mongo'
import type { Cell, ResultColumn } from '../shared/types'
import { clip } from './driver'
import { DbError } from './errors'

/** Documents are read with these, so that the types of numbers survive. */
export const READ_AS = { promoteValues: false, promoteLongs: false, promoteBuffers: false, bsonRegExp: true, useBigInt64: false } as const

export function typeOf(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return 'string'
  if (typeof value === 'boolean') return 'bool'
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'double'
  if (typeof value === 'bigint') return 'long'
  if (value instanceof Date) return 'date'
  if (Array.isArray(value)) return 'array'
  switch ((value as { _bsontype?: string })._bsontype) {
    case 'Int32': return 'int'
    case 'Double': return 'double'
    case 'Long': return 'long'
    case 'Decimal128': return 'decimal'
    case 'ObjectId': return 'objectId'
    case 'Binary': return (value as Binary).sub_type === 4 ? 'uuid' : (value as Binary).sub_type === 0 ? 'binary' : 'binData'
    case 'BSONRegExp': return 'regex'
    case 'BSONSymbol': return 'symbol'
    case 'Timestamp': return 'timestamp'
    case 'MinKey': return 'minKey'
    case 'MaxKey': return 'maxKey'
    case 'Code': return 'javascript'
    default: return 'object'
  }
}

const dateText = (value: Date): string | null => (Number.isNaN(value.getTime()) ? null : value.toISOString())
const doubleText = (n: number): string => (Object.is(n, -0) ? '-0' : String(n))
const uuidText = (value: Binary): string => value.toUUID().toHexString(true)

/** JSON as MongoDB writes it, in which every value keeps its type. A whole double is written as 5.0. */
export function jsonText(value: unknown): string {
  switch (typeOf(value)) {
    case 'null': return 'null'
    case 'string': return JSON.stringify(value)
    case 'bool': return String(value)
    case 'int': return String(value)
    case 'double': {
      const n = Number(value)
      if (!Number.isFinite(n)) return `{"$numberDouble": "${n}"}`
      return /^-?\d+$/.test(doubleText(n)) ? `${doubleText(n)}.0` : doubleText(n)
    }
    case 'long': {
      const text = String(value)
      // Without its type, a small one would come back as an int.
      return Math.abs(Number(text)) > 0x7fffffff ? text : `{"$numberLong": "${text}"}`
    }
    case 'decimal': return `{"$numberDecimal": "${String(value)}"}`
    case 'objectId': return `{"$oid": "${(value as ObjectId).toHexString()}"}`
    case 'date': {
      const text = dateText(value as Date)
      return text ? `{"$date": "${text}"}` : '{"$date": null}'
    }
    case 'uuid': return `{"$uuid": "${uuidText(value as Binary)}"}`
    case 'binary':
    case 'binData': return `{"$binary": {"base64": "${(value as Binary).toString('base64')}", "subType": "${(value as Binary).sub_type.toString(16).padStart(2, '0')}"}}`
    case 'regex': return `{"$regularExpression": {"pattern": ${JSON.stringify((value as BSONRegExp).pattern)}, "options": "${(value as BSONRegExp).options}"}}`
    case 'timestamp': return `{"$timestamp": {"t": ${(value as Timestamp).getHighBitsUnsigned()}, "i": ${(value as Timestamp).getLowBitsUnsigned()}}}`
    case 'minKey': return '{"$minKey": 1}'
    case 'maxKey': return '{"$maxKey": 1}'
    case 'symbol': return `{"$symbol": ${JSON.stringify(String(value))}}`
    case 'javascript': return `{"$code": ${JSON.stringify(String((value as Code).code))}}`
    case 'array': return `[${(value as unknown[]).map(jsonText).join(', ')}]`
    default: {
      const source = value instanceof DBRef ? { $ref: value.collection, $id: value.oid, ...(value.db ? { $db: value.db } : {}), ...value.fields } : (value as object)
      return `{${Object.entries(source).map(([k, v]) => `${JSON.stringify(k)}: ${jsonText(v)}`).join(', ')}}`
    }
  }
}

/** The value the way the shell writes it, for a column that has another type. */
function wrapped(value: unknown): string {
  const type = typeOf(value)
  switch (type) {
    case 'string': return `String(${JSON.stringify(value)})`
    case 'bool': return `Boolean(${String(value)})`
    case 'int': return `NumberInt(${String(value)})`
    case 'long': return `NumberLong("${String(value)}")`
    case 'double': return `Double(${doubleText(Number(value))})`
    case 'decimal': return `NumberDecimal("${String(value)}")`
    case 'objectId': return `ObjectId("${(value as ObjectId).toHexString()}")`
    case 'uuid': return `UUID("${uuidText(value as Binary)}")`
    case 'object': return `Object(${jsonText(value)})`
    case 'array': return `Array(${jsonText(value)})`
    case 'regex': return `RegExp(${JSON.stringify((value as BSONRegExp).pattern)}, "${(value as BSONRegExp).options}")`
    case 'date': {
      const text = dateText(value as Date)
      if (text) return `ISODate("${text}")`
    }
  }
  return `EJSON(${jsonText(value)})`
}

export function cellOf(value: unknown, type: string): Cell {
  const own = typeOf(value)
  if (own === 'null') return null
  const numeric = ['int', 'long', 'double']
  // Whole numbers are the same number in each of these types, as far as MongoDB is concerned.
  if (numeric.includes(own) && (numeric.includes(type) || type === 'decimal') && !(own === 'double' && type === 'decimal') && !(own === 'long' && type === 'double' && !Number.isSafeInteger(Number(String(value))))) {
    return own === 'double' ? doubleText(Number(value)) : String(value)
  }
  if (own !== type) return clip(wrapped(value))
  switch (own) {
    // A text that looks like a value of another type is marked as text.
    case 'string': return clip(WRAPPED.test((value as string).trim()) ? wrapped(value) : (value as string))
    case 'bool': case 'decimal': return String(value)
    case 'objectId': return (value as ObjectId).toHexString()
    case 'uuid': return uuidText(value as Binary)
    case 'date': return dateText(value as Date) ?? wrapped(value)
    case 'binary': return clip(`0x${(value as Binary).toString('hex')}`)
    case 'object': case 'array': return clip(jsonText(value))
    default: return clip(wrapped(value))
  }
}

export interface FieldStats { counts: Map<string, number>; seen: number }
/** Adds up which fields documents have, and of which types. `_id` always comes first. */
export function gatherFields(documents: Document[], into = new Map<string, FieldStats>()): Map<string, FieldStats> {
  for (const document of documents) {
    for (const [name, value] of Object.entries(document)) {
      let stats = into.get(name)
      if (!stats) into.set(name, (stats = { counts: new Map(), seen: 0 }))
      stats.seen++
      const type = typeOf(value)
      if (type !== 'null') stats.counts.set(type, (stats.counts.get(type) ?? 0) + 1)
    }
  }
  return into
}
export function mainType(stats: FieldStats): string {
  const { counts } = stats
  // One double among whole numbers is enough to make it a column of doubles.
  if ((counts.get('double') ?? 0) > 0 && ['int', 'long'].includes([...counts].sort((a, b) => b[1] - a[1])[0]![0])) return 'double'
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'null'
}
export const namesOf = (fields: Map<string, FieldStats>): string[] => [...fields.keys()].sort((a, b) => Number(b === '_id') - Number(a === '_id'))

export function columnsOf(documents: Document[]): ResultColumn[] {
  const fields = gatherFields(documents)
  return namesOf(fields).map((name) => {
    const type = mainType(fields.get(name)!)
    return { name, type, kind: mongoKind(type) }
  })
}
export const rowOf = (document: Document, columns: { name: string; type: string }[]): Cell[] =>
  columns.map((c) => (Object.hasOwn(document, c.name) ? cellOf(document[c.name], c.type) : null))

/* From a command to values */

const INT_MAX = 0x7fffffff
function number(text: string): unknown {
  if (/^-?\d+$/.test(text)) {
    const n = Number(text)
    if (n >= -INT_MAX - 1 && n <= INT_MAX) return new Int32(n)
    if (BigInt(text) >= -(2n ** 63n) && BigInt(text) < 2n ** 63n) return Long.fromString(text)
  }
  return new Double(Number(text))
}

const bad = (message: string): never => { throw new DbError(message) }

/** `{"$oid": "…"}` and its kin, or undefined when the object is an ordinary one. */
function extended(entries: [string, MongoValue][]): unknown {
  const [first, second] = entries
  if (!first || second || !first[0].startsWith('$')) return undefined
  const [key, value] = first
  const text = value.t === 'string' ? value.value : value.t === 'number' ? value.text : null
  if (text !== null) {
    if (key === '$oid') return ObjectId.isValid(text) ? new ObjectId(text) : bad(`${text} is not an ObjectId.`)
    if (key === '$numberInt') return new Int32(text)
    if (key === '$numberLong') return Long.fromString(text)
    if (key === '$numberDouble') return new Double(Number(text))
    if (key === '$numberDecimal') return Decimal128.fromString(text)
    if (key === '$uuid') return new UUID(text)
    if (key === '$symbol') return new BSONSymbol(text)
    if (key === '$code') return new Code(text)
    if (key === '$minKey') return new MinKey()
    if (key === '$maxKey') return new MaxKey()
    if (key === '$date') return date(value)
  }
  if (key === '$date' && value.t === 'null') return new Date(Number.NaN)
  if (value.t !== 'object') return undefined
  const inner = Object.fromEntries(value.entries)
  const part = (name: string): string => { const v = inner[name]; return v?.t === 'string' ? v.value : v?.t === 'number' ? v.text : '' }
  if (key === '$date' && inner['$numberLong']) return new Date(Number(part('$numberLong')))
  if (key === '$binary' && inner['base64']) return new Binary(Buffer.from(part('base64'), 'base64'), Number.parseInt(part('subType') || '0', 16))
  if (key === '$timestamp' && inner['t']) return new Timestamp({ t: Number(part('t')), i: Number(part('i')) })
  if (key === '$regularExpression' && inner['pattern']) return new BSONRegExp(part('pattern'), part('options'))
  return undefined
}

function date(value: MongoValue | undefined): Date {
  if (!value) return new Date()
  const time = value.t === 'number' ? new Date(Number(value.text)) : value.t === 'string' ? new Date(/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?$/.test(value.value) ? `${value.value.replace(' ', 'T')}Z` : value.value) : new Date(Number.NaN)
  return Number.isNaN(time.getTime()) ? bad('This is not a date. Write it as "2026-01-31T09:30:00Z".') : time
}

export function toBson(value: MongoValue): unknown {
  switch (value.t) {
    case 'null': return null
    case 'string': case 'boolean': return value.value
    case 'number': return number(value.text)
    case 'regex': return new BSONRegExp(value.source, [...value.flags].filter((f) => 'imsx'.includes(f)).sort().join(''))
    case 'array': return value.items.map(toBson)
    case 'object': {
      const special = extended(value.entries)
      if (special !== undefined) return special
      // JavaScript moves names that are whole numbers to the front, which would change the order of a sort.
      if (value.entries.length > 1 && value.entries.some(([k]) => /^\d+$/.test(k))) return new Map(value.entries.map(([k, v]) => [k, toBson(v)]))
      const out: Document = {}
      for (const [k, v] of value.entries) Object.defineProperty(out, k, { value: toBson(v), enumerable: true, configurable: true, writable: true })
      return out
    }
    case 'call': {
      const { name, args: [first, second] } = value
      const text = first?.t === 'string' ? first.value : first?.t === 'number' ? first.text : ''
      try {
        switch (name) {
          case 'ObjectId': return first ? (ObjectId.isValid(text) ? new ObjectId(text) : bad(`"${text}" is not an ObjectId.`)) : new ObjectId()
          case 'ISODate': case 'Date': return date(first)
          case 'NumberInt': case 'Int32': return /^-?\d+$/.test(text) && Math.abs(Number(text)) <= INT_MAX + 1 ? new Int32(Number(text)) : bad(`${text} is not a whole number that fits an int.`)
          case 'NumberLong': case 'Long': return /^[+-]?\d+$/.test(text) && Long.fromString(text).toString() === BigInt(text).toString() ? Long.fromString(text) : bad(`${text} is not a whole number that fits a long.`)
          case 'NumberDecimal': case 'Decimal128': return Decimal128.fromString(text)
          case 'Double': return new Double(Number(text))
          case 'UUID': return first ? new UUID(text) : new UUID()
          case 'BinData': return new Binary(Buffer.from(second?.t === 'string' ? second.value : '', 'base64'), Number(text))
          case 'Timestamp': return new Timestamp({ t: Number(text), i: second?.t === 'number' ? Number(second.text) : 0 })
          case 'MinKey': return new MinKey()
          case 'MaxKey': return new MaxKey()
          case 'RegExp': return new BSONRegExp(text, second?.t === 'string' ? second.value : '')
          case 'Code': return new Code(text)
          case 'String': return first?.t === 'string' ? first.value : text
          default: return first ? toBson(first) : null
        }
      } catch (error) {
        if (error instanceof DbError) throw error
        throw new DbError(`${name}("${text}") is not valid.`)
      }
    }
  }
}
