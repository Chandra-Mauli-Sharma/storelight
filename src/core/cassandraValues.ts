import { types } from 'cassandra-driver'
import { cqlKind } from '../shared/cassandra'
import { quoteIdent } from '../shared/sql'
import type { ResultColumn } from '../shared/types'

/** How the driver describes a type. What `info` holds depends on the code. */
export interface TypeInfo { code: number; info?: unknown }

const NAMES: Record<number, string> = {
  1: 'ascii', 2: 'bigint', 3: 'blob', 4: 'boolean', 5: 'counter', 6: 'decimal', 7: 'double', 8: 'float', 9: 'int', 10: 'text', 11: 'timestamp', 12: 'uuid', 13: 'text', 14: 'varint',
  15: 'timeuuid', 16: 'inet', 17: 'date', 18: 'time', 19: 'smallint', 20: 'tinyint', 21: 'duration',
}
const inner = (type: TypeInfo): TypeInfo[] => (Array.isArray(type.info) ? type.info : type.info ? [type.info] : []) as TypeInfo[]
/** The server gives some types by the name of their class. */
const ofClass = (name: string): string => name.replace(/org\.apache\.cassandra\.db\.marshal\./g, '')
const FLOAT: TypeInfo = { code: 8 }

export function typeName(type: TypeInfo): string {
  const plain = NAMES[type.code]
  if (plain) return plain
  if (type.code === 32) return `list<${inner(type).map(typeName).join(', ')}>`
  if (type.code === 33) return `map<${inner(type).map(typeName).join(', ')}>`
  if (type.code === 34) return `set<${inner(type).map(typeName).join(', ')}>`
  if (type.code === 49) return `tuple<${inner(type).map(typeName).join(', ')}>`
  if (type.code === 48) return (type.info as { name?: string } | undefined)?.name ?? 'type'
  const custom = ofClass(String(type.info ?? 'other'))
  const vector = /^VectorType\((\w+?)(?:Type)?(?:\(.*\))?\s*,\s*(\d+)\)$/.exec(custom)
  if (vector) return `vector<${({ Int32: 'int', Long: 'bigint', UTF8: 'text' } as Record<string, string>)[vector[1]!] ?? vector[1]!.toLowerCase()}, ${vector[2]}>`
  return custom.replace(/Type$/, '').toLowerCase()
}

export const columnOf = (column: { name: string; type: TypeInfo }): ResultColumn => {
  const type = typeName(column.type)
  return { name: column.name, type, kind: cqlKind(type) }
}

/** A float holds about 7 digits, and as a JavaScript number it seems to hold 17. */
function shortFloat(value: number): string {
  for (let digits = 6; digits < 9; digits++) {
    const short = Number(value.toPrecision(digits))
    if (Math.fround(short) === value) return String(short)
  }
  return String(value)
}

const time = (value: Date): string => (Number.isNaN(value.getTime()) ? 'unknown' : value.toISOString().replace('T', ' ').replace('Z', '+0000'))
const quote = (value: string): string => `'${value.replaceAll("'", "''")}'`

/** The text of a value. Inside a list or another one, it is written as in a query. */
export function cqlText(value: unknown, type: TypeInfo, inside = false): string | null {
  if (value === null || value === undefined) return inside ? 'null' : null
  const within = (v: unknown, t: TypeInfo | undefined): string => cqlText(v, t ?? { code: 0 }, true)!
  const word = (text: string): string => (inside ? quote(text) : text)
  if (typeof value === 'string') return word(value)
  if (typeof value === 'number') return type.code === 8 ? shortFloat(value) : String(value)
  if (typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  if (Buffer.isBuffer(value)) return `0x${value.toString('hex')}`
  if (value instanceof Date) return word(time(value))
  if (value instanceof types.LocalDate || value instanceof types.LocalTime || value instanceof types.InetAddress) return word(value.toString())
  if (value instanceof types.Vector) {
    const of = /FloatType/.test(String(type.info)) ? FLOAT : undefined
    return `[${[...(value as unknown as Iterable<unknown>)].map((v) => within(v, of)).join(', ')}]`
  }
  if (value instanceof types.Tuple) return `(${value.values().map((v: unknown, i: number) => within(v, inner(type)[i])).join(', ')})`
  if (Array.isArray(value)) return `[${value.map((v) => within(v, inner(type)[0])).join(', ')}]`
  if (value instanceof Set) return `{${[...value].map((v) => within(v, inner(type)[0])).join(', ')}}`
  if (value instanceof Map) return `{${[...value].map(([k, v]) => `${within(k, inner(type)[0])}: ${within(v, inner(type)[1])}`).join(', ')}}`
  if (type.code === 48) {
    const { fields } = type.info as { fields: { name: string; type: TypeInfo }[] }
    return `{${fields.map((f) => `${/^[a-z][a-z\d_]*$/.test(f.name) ? f.name : quoteIdent(f.name, 'cassandra')}: ${within((value as Record<string, unknown>)[f.name], f.type)}`).join(', ')}}`
  }
  // Numbers beyond what JavaScript holds, identifiers and durations write themselves.
  return String(value)
}
