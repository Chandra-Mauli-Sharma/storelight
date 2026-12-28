/** What SAP HANA does in its own way. */
import { splitBlocks } from './blocks'
import type { PlanNode } from './plan'
import type { Statement } from './sql'
import type { ColumnKind } from './types'

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i

/** Procedures, functions, triggers and `DO BEGIN` hold statements of their own. */
export const splitHana = (script: string): Statement[] => splitBlocks(script, 'hana', () => false)

export function hanaLiteral(value: string | null, kind: ColumnKind): string {
  if (value === null) return 'NULL'
  if (kind === 'number') {
    if (!NUMBER.test(value.trim())) throw new Error(`"${value}" is not a number.`)
    return value.trim()
  }
  if (kind === 'boolean' && /^(?:true|false|0|1)$/i.test(value.trim())) return /^(?:true|1)$/i.test(value.trim()) ? 'TRUE' : 'FALSE'
  if (kind === 'binary') {
    if (!/^(?:0x)?(?:[0-9a-f]{2})*$/i.test(value)) throw new Error('Binary values must be written as pairs of hex digits.')
    return `X'${value.replace(/^0x/i, '')}'`
  }
  const text = `'${value.replaceAll("'", "''")}'`
  return value.includes('\0') ? `(${text.split('\0').join("' || CHAR(0) || '")})` : text
}

/** A value for a column of its type. A shape is made from its text, in the system of its column. */
export function hanaTyped(value: string | null, { kind, type }: { kind: ColumnKind; type: string }): string {
  if (value !== null && /^ST_/.test(type)) return `ST_GeomFromText(${hanaLiteral(value, 'text')}, ${/\((\d+)\)/.exec(type)?.[1] ?? '0'})`
  return hanaLiteral(value, kind)
}

/** Large values cannot be compared, and what is searchable text cannot even be looked through as it is. */
export const isHanaLarge = (type: string): boolean => /LOB$|TEXT$/.test(type) && type !== 'SHORTTEXT'

/** A value as the text that the app shows. */
export function hanaText(name: string, type: string): string {
  if (/BINARY|^BLOB$/.test(type)) return `'0x' || LOWER(BINTOHEX(${name}))`
  if (/^ST_/.test(type)) return `TO_NVARCHAR(${name}.ST_AsText())`
  if (type === 'TIMESTAMP') return `RTRIM(RTRIM(TO_NVARCHAR(${name}), '0'), '.')`
  return `TO_NVARCHAR(${name})`
}

export const hanaKind = (type: string): ColumnKind =>
  /^(?:(?:TINY|SMALL|BIG)INT|INT(?:EGER)?|(?:SMALL)?DECIMAL|REAL|DOUBLE|FLOAT)\b/.test(type) ? 'number' : type === 'BOOLEAN' ? 'boolean' : /^(?:N?(?:VAR)?CHAR|ALPHANUM|SHORTTEXT|N?CLOB|(?:BIN)?TEXT)\b/.test(type) ? 'text' : /^(?:DATE|TIME|SECONDDATE|TIMESTAMP)$/.test(type) ? 'temporal' : /^(?:(?:VAR)?BINARY\b|BLOB$)/.test(type) ? 'binary' : 'other'

/** A type as it is written, from what the catalog says of it. */
export function hanaType(name: string, length: string | null, scale: string | null, system: string | null = null): string {
  if (name === 'DECIMAL' && scale !== null) return `DECIMAL(${length},${scale})`
  if (/^(?:N?(?:VAR)?CHAR|ALPHANUM|SHORTTEXT|(?:VAR)?BINARY)$/.test(name) && length !== null) return `${name}(${length})`
  if (/^ST_/.test(name) && system !== null && system !== '0') return `${name}(${system})`
  return name === 'REAL_VECTOR' && length !== null && length !== '0' ? `REAL_VECTOR(${length})` : name
}

const WORDS = /^(?:NULL|(?:CURRENT|SESSION)_\w+|SYSUUID|NOW\(\))$/i
/** The catalog keeps the default of a column without the quotes that it was written with. `source` is the statement that makes the table. */
export function hanaDefault(value: string | null, column: { name: string; kind: ColumnKind }, source = ''): string {
  if (value === null) return ''
  if (column.kind === 'number') return value
  if (column.kind === 'boolean') return /^(?:1|true)$/i.test(value) ? 'TRUE' : 'FALSE'
  if (WORDS.test(value) && !(column.kind === 'text' && source.split(`"${column.name.replaceAll('"', '""')}" `)[1]?.split(/, "|\n/)[0]?.includes(`DEFAULT '${value}'`))) return value
  return hanaLiteral(value, column.kind === 'binary' && !/^[0-9a-f]*$/i.test(value) ? 'text' : column.kind)
}

/** A decimal without a scale comes as a number and a power of ten. */
export function plainDecimal(text: string): string {
  const [, sign = '', whole = '', part = '', power = '0'] = /^(-?)(\d+)(?:\.(\d+))?e([+-]?\d+)$/i.exec(text) ?? []
  if (!whole) return text
  const digits = whole + part
  const point = whole.length + Number(power)
  const written = point <= 0 ? `0.${'0'.repeat(-point)}${digits}` : point >= digits.length ? digits + '0'.repeat(point - digits.length) : `${digits.slice(0, point)}.${digits.slice(point)}`
  return sign + (written.includes('.') ? written.replace(/\.?0+$/, '') : written)
}

/** Large text comes in CESU-8, where a character outside the first plane is written as two halves of three bytes each. */
export function fromCesu(bytes: Uint8Array): string {
  const text = new TextDecoder('utf-8', { ignoreBOM: true })
  let out = ''
  let from = 0
  for (let i = 0; i + 5 < bytes.length; i++) {
    if (bytes[i] !== 0xed || bytes[i + 1]! < 0xa0 || bytes[i + 1]! > 0xaf || bytes[i + 3] !== 0xed || bytes[i + 4]! < 0xb0) continue
    out += text.decode(bytes.subarray(from, i)) + String.fromCharCode(0xd000 | ((bytes[i + 1]! & 0x3f) << 6) | (bytes[i + 2]! & 0x3f), 0xd000 | ((bytes[i + 4]! & 0x3f) << 6) | (bytes[i + 5]! & 0x3f))
    from = i + 6
    i += 5
  }
  return out + text.decode(bytes.subarray(from))
}

const SHAPES = ['', 'POINT', 'LINESTRING', 'POLYGON', 'MULTIPOINT', 'MULTILINESTRING', 'MULTIPOLYGON', 'GEOMETRYCOLLECTION', 'CIRCULARSTRING']
/** Reads a shape from the bytes that the server sends, or gives null for one that is of another form. */
export function shapeText(bytes: Uint8Array): string | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let at = 0
  const read = (): { name: string; body: string } => {
    const little = view.getUint8(at) === 1
    const whole = (): number => { const n = view.getUint32(at, little); at += 4; return n }
    at++
    const code = whole()
    const kind = code % 1000
    const name = SHAPES[kind]
    const more = Math.floor(code / 1000)
    if (!name || more > 3) throw new Error('unknown shape')
    const size = more === 0 ? 2 : more === 3 ? 4 : 3
    const spot = (): string => Array.from({ length: size }, () => { const n = view.getFloat64(at, little); at += 8; return n }).join(' ')
    const many = (one: () => string): string => { const n = whole(); return n ? `(${Array.from({ length: n }, one).join(', ')})` : 'EMPTY' }
    const words = `${name}${['', ' Z', ' M', ' ZM'][more]}`
    if (kind === 1) { const point = spot(); return { name: words, body: point.includes('NaN') ? 'EMPTY' : `(${point})` } }
    if (kind === 2 || kind === 8) return { name: words, body: many(spot) }
    if (kind === 3) return { name: words, body: many(() => many(spot)) }
    if (kind === 7) return { name: words, body: many(() => { const inner = read(); return `${inner.name} ${inner.body}` }) }
    return { name: words, body: many(() => read().body) }
  }
  try { const { name, body } = read(); return `${name} ${body}` } catch { return null }
}

/** The steps of EXPLAIN PLAN, each with the number of the one that waits for it. */
export function hanaPlan(columns: string[], rows: (string | null)[][]): PlanNode[] {
  const nodes = new Map<string, PlanNode>()
  const roots: PlanNode[] = []
  for (const row of rows) {
    const at = (name: string): string => row[columns.indexOf(name)] ?? ''
    const title = at('OPERATOR_NAME').trim()
    const size = Number(at('TABLE_SIZE'))
    const found = Number(at('OUTPUT_SIZE'))
    const node: PlanNode = {
      title: `${title[0] ?? 'S'}${title.slice(1).toLowerCase() || 'tep'}${at('TABLE_NAME') ? ` on ${at('TABLE_NAME')}` : ''}`, detail: at('OPERATOR_DETAILS').replaceAll('"', '').slice(0, 600),
      estimatedRows: at('OUTPUT_SIZE') === '' ? null : Math.round(found), actualRows: null, ms: null, cost: at('SUBTREE_COST') === '' ? null : Number(at('SUBTREE_COST')),
      // A column table is always read by its columns, so only what finds nothing to skip is worth a word.
      fullScan: /TABLE SCAN$/.test(title) && size > 0 && found >= size, advice: 'It reads every row. A condition on fewer rows helps more here than an index does, because each column is stored by itself.', children: [],
    }
    nodes.set(at('OPERATOR_ID'), node)
    ;(nodes.get(at('PARENT_OPERATOR_ID'))?.children ?? roots).push(node)
  }
  return roots
}
