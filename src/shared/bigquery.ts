import { judge, tokenize, type Judgement, type Statement } from './sql'
import type { ColumnKind } from './types'

/** Where Google answers. Any other host is a server for testing, which needs no sign-in. */
export const BIGQUERY_HOST = 'bigquery.googleapis.com'
export const isGoogle = (host: string): boolean => /(?:^|\.)googleapis\.com$/i.test(host.trim())

/** What a connection to BigQuery needs besides its host. */
export interface BigqueryOptions {
  /** The project that pays for the queries. Empty means the one of the key file. */
  project?: string
  /** The key file of a service account. Empty means the sign-in of the gcloud tool. */
  key?: string
  /** Where the queries run. Google finds that out itself from the tables. */
  location?: string
  /** The most that one query may read, in GB. 0 means no limit. */
  limit?: string
  /** Other projects whose datasets are shown too, such as bigquery-public-data. */
  also?: string
}
/** What one query may read unless the person says otherwise. */
export const USUAL_LIMIT_GB = 10

const PROJECT = /^(?:[a-z\d.-]+:)?[a-z][a-z\d-]{4,28}[a-z\d]$/
const CHECKS: Record<keyof BigqueryOptions, (value: string) => string | null> = {
  project: (v) => (PROJECT.test(v) ? null : `"${v}" is not the ID of a Google Cloud project. It has small letters, digits and hyphens, such as my-shop-123456.`),
  key: (v) => (/^(?:\/|~\/|[a-z]:[\\/])/i.test(v) ? null : 'Give the full path of the key file, starting with / or ~/.'),
  location: (v) => (/^[a-z\d-]{2,40}$/i.test(v) ? null : `"${v}" is not a location of BigQuery, such as EU or asia-south1.`),
  limit: (v) => (/^\d{1,9}(?:\.\d{1,3})?$/.test(v) ? null : 'The most that a query may read has to be a number of GB, or 0 for no limit.'),
  also: (v) => { const wrong = v.split(',').find((p) => !PROJECT.test(p.trim())); return wrong === undefined ? null : `"${wrong.trim()}" is not the ID of a Google Cloud project.` },
}

export function bigqueryOptions(text: string): BigqueryOptions {
  const out: BigqueryOptions = {}
  for (const [name, raw] of new URLSearchParams(text)) {
    if (!(name in CHECKS)) throw new Error(`${name} is not a setting of a BigQuery connection. There are ${Object.keys(CHECKS).join(', ')}.`)
    const key = name as keyof BigqueryOptions
    const value = raw.trim()
    if (!value) continue
    const wrong = CHECKS[key](value)
    if (wrong) throw new Error(wrong)
    out[key] = value
  }
  return out
}
export const writeBigqueryOptions = (options: BigqueryOptions): string =>
  new URLSearchParams(Object.entries(options).filter((e): e is [string, string] => Boolean(e[1]))).toString()

/** Bytes as Google counts them for its prices, where a GB is 1024³. */
export function readSize(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB', 'PB']
  let n = bytes
  let unit = 0
  while (n >= 1024 && unit < units.length - 1) { n /= 1024; unit++ }
  return `${n >= 100 || unit === 0 ? Math.round(n).toLocaleString('en') : Number(n.toFixed(n >= 10 ? 1 : 2))} ${units[unit]}`
}

/** A column or a part of one, as the server describes it. */
export interface BigqueryField {
  name: string
  type: string
  mode?: string
  fields?: BigqueryField[]
  description?: string
  defaultValueExpression?: string
  maxLength?: string
  precision?: string
  scale?: string
  rangeElementType?: { type: string }
}

/** The names that the interface of the server uses for the types that SQL knows by others. */
const SQL_NAMES: Record<string, string> = { INTEGER: 'INT64', FLOAT: 'FLOAT64', BOOLEAN: 'BOOL', RECORD: 'STRUCT' }

export function bigqueryType(field: BigqueryField): string {
  const plain = SQL_NAMES[field.type] ?? field.type
  const size = field.precision ? `(${field.precision}${field.scale && field.scale !== '0' ? `, ${field.scale}` : ''})` : field.maxLength ? `(${field.maxLength})` : ''
  const one = plain === 'STRUCT' ? `STRUCT<${(field.fields ?? []).map((f) => `${nameOf(f.name)} ${bigqueryType(f)}`).join(', ')}>` : plain === 'RANGE' ? `RANGE<${field.rangeElementType?.type ?? 'DATE'}>` : `${plain}${size}`
  return field.mode === 'REPEATED' ? `ARRAY<${one}>` : one
}
const nameOf = (name: string): string => (/^[a-z_]\w*$/i.test(name) ? name : `\`${name}\``)

export function bigqueryKind(type: string): ColumnKind {
  if (/^(?:INT64|INTEGER|FLOAT64|FLOAT|(?:BIG)?NUMERIC|(?:BIG)?DECIMAL|(?:SMALL|BIG|TINY|BYTE)?INT)\b/i.test(type)) return 'number'
  if (/^(?:STRING)\b/i.test(type)) return 'text'
  if (/^BYTES\b/i.test(type)) return 'binary'
  if (/^BOOL(?:EAN)?\b/i.test(type)) return 'boolean'
  if (/^(?:DATE|DATETIME|TIME|TIMESTAMP)\b/i.test(type)) return 'temporal'
  if (/^(?:ARRAY|STRUCT|RECORD|JSON)\b/i.test(type)) return 'json'
  return 'other'
}

const two = (n: number): string => String(n).padStart(2, '0')
/** Microseconds since 1970, which is how the server sends moments without rounding them. */
export function readMoment(micros: string): string {
  if (!/^-?\d+$/.test(micros)) return micros
  const all = BigInt(micros)
  let rest = all % 1_000_000n
  if (rest < 0n) rest += 1_000_000n
  const at = new Date(Number((all - rest) / 1000n))
  const fraction = rest ? `.${String(rest).padStart(6, '0').replace(/0+$/, '')}` : ''
  return `${String(at.getUTCFullYear()).padStart(4, '0')}-${two(at.getUTCMonth() + 1)}-${two(at.getUTCDate())} ${two(at.getUTCHours())}:${two(at.getUTCMinutes())}:${two(at.getUTCSeconds())}${fraction}+00`
}

function toHex(base64: string): string {
  let hex = '0x'
  for (const c of atob(base64)) hex += c.charCodeAt(0).toString(16).padStart(2, '0')
  return hex
}

interface Wrapped { v: unknown }
function plainValue(field: BigqueryField, value: string): string {
  if (field.type === 'TIMESTAMP') return readMoment(value)
  if (field.type === 'BYTES') return toHex(value)
  if (field.type === 'DATETIME') return value.replace('T', ' ')
  if (field.type === 'RANGE' && field.rangeElementType?.type === 'TIMESTAMP') return value.replace(/-?\d{6,}/g, readMoment)
  return value
}

/** A value inside a list or a record, as JSON. Long whole numbers keep all of their digits. */
function asJson(field: BigqueryField, value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (field.mode === 'REPEATED') return `[${(value as Wrapped[]).map((x) => asJson({ ...field, mode: 'NULLABLE' }, x.v)).join(', ')}]`
  if (field.type === 'RECORD' || field.type === 'STRUCT') {
    const parts = (value as { f?: Wrapped[] }).f ?? []
    return `{${(field.fields ?? []).map((f, i) => `${JSON.stringify(f.name)}: ${asJson(f, parts[i]?.v)}`).join(', ')}}`
  }
  const text = plainValue(field, String(value))
  if (field.type === 'JSON') return text
  if (/^(?:BOOL|BOOLEAN)$/.test(field.type)) return text.toLowerCase()
  if (bigqueryKind(field.type) === 'number' && /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(text)) return text
  return JSON.stringify(text)
}

export function readCell(field: BigqueryField, value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (field.mode === 'REPEATED' || field.type === 'RECORD' || field.type === 'STRUCT') return asJson(field, value)
  return plainValue(field, String(value))
}

/** Text in the way that the server reads it, whatever it holds. */
export const bigqueryText = (text: string): string =>
  `'${text.replace(/[\\'\n\r\t\0]/g, (c) => ({ '\\': '\\\\', "'": "\\'", '\n': '\\n', '\r': '\\r', '\t': '\\t', '\0': '\\000' })[c]!)}'`

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i
export function bigqueryLiteral(value: string | null, kind: ColumnKind): string {
  if (value === null) return 'NULL'
  if (kind === 'number') {
    const v = value.trim()
    if (NUMBER.test(v)) return v
    if (/^[+-]?(?:nan|inf(?:inity)?)$/i.test(v)) return `CAST('${v}' AS FLOAT64)`
    throw new Error(`"${value}" is not a number.`)
  }
  if (kind === 'boolean' && /^(?:true|false|0|1)$/i.test(value.trim())) return /^(?:true|1)$/i.test(value.trim()) ? 'TRUE' : 'FALSE'
  if (kind === 'binary') {
    if (!/^0x(?:[0-9a-f]{2})*$/i.test(value)) throw new Error('Binary values must be written as 0x followed by pairs of hex digits.')
    return `FROM_HEX('${value.slice(2)}')`
  }
  return bigqueryText(value)
}

/** Splits the inside of STRUCT<…> at its commas, but not at those of the types in it. */
function parts(inside: string): string[] {
  const out: string[] = []
  let depth = 0
  let from = 0
  for (let i = 0; i < inside.length; i++) {
    const c = inside[i]!
    if (c === '<' || c === '(') depth++
    else if (c === '>' || c === ')') depth--
    else if (c === ',' && depth === 0) { out.push(inside.slice(from, i).trim()); from = i + 1 }
  }
  const last = inside.slice(from).trim()
  return last ? [...out, last] : out
}

/** JSON.parse would round long whole numbers, so they become text first. */
const parseExact = (json: string): unknown => JSON.parse(json.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi, (m) => (m[0] === '"' ? m : `"${m}"`)))

function typedValue(value: unknown, type: string): string {
  if (value === null || value === undefined) return 'NULL'
  const list = /^ARRAY<([\s\S]*)>$/i.exec(type)
  if (list) {
    if (!Array.isArray(value)) throw new Error('A list is written in square brackets.')
    return `${type}[${value.map((v) => typedValue(v, list[1]!)).join(', ')}]`
  }
  const record = /^STRUCT<([\s\S]*)>$/i.exec(type)
  if (record) {
    if (typeof value !== 'object' || Array.isArray(value)) throw new Error('A record is written in curly brackets.')
    const given = value as Record<string, unknown>
    return `${type}(${parts(record[1]!).map((p) => { const [, quoted, bare, rest] = /^(?:`([^`]+)`|(\w+))\s+([\s\S]+)$/.exec(p)!; return typedValue(given[(quoted ?? bare)!], rest!) }).join(', ')})`
  }
  if (typeof value === 'object') throw new Error(`"${JSON.stringify(value)}" does not fit into ${type}.`)
  return bigqueryTyped(String(value), type)
}

/** A value with the type of its column, for a new row. Lists and records are given as JSON. */
export function bigqueryTyped(value: string | null, type: string): string {
  if (value === null) return 'NULL'
  if (/^JSON$/i.test(type)) return `PARSE_JSON(${bigqueryText(value)}, wide_number_mode=>'round')`
  if (/^(?:ARRAY|STRUCT)</i.test(type)) {
    let parsed: unknown
    try { parsed = parseExact(value) } catch { throw new Error(`"${value.slice(0, 60)}" is not JSON, which a column of the type ${type.slice(0, 60)} needs.`) }
    return typedValue(parsed, type)
  }
  if (/^GEOGRAPHY$/i.test(type)) return `ST_GEOGFROMTEXT(${bigqueryText(value)})`
  if (/^(?:INTERVAL|RANGE<)/i.test(type)) return `CAST(${bigqueryText(value)} AS ${type})`
  return bigqueryLiteral(value, bigqueryKind(type))
}

const word = (t: { kind: string; text: string } | undefined): string => (t?.kind === 'word' ? t.text.toUpperCase() : '')
const LOOPS = new Set(['IF', 'LOOP', 'WHILE', 'REPEAT', 'FOR'])

/**
 * Splits a script into statements. The server keeps nothing between two requests, so whatever a later statement
 * could use, such as a variable, a temporary table or a transaction, makes the rest of the script one request.
 */
export function splitBigquery(script: string): Statement[] {
  const tokens = tokenize(script, 'bigquery').filter((t) => t.kind !== 'comment')
  const out: Statement[] = []
  const add = (from: number, to: number): void => {
    const [first, last] = [tokens[from], tokens[to - 1]]
    if (first && last && from < to) out.push({ sql: script.slice(first.start, last.end), start: first.start, end: last.end })
  }
  /** What is open: a block of statements, or a CASE inside an expression. */
  const open: ('block' | 'case')[] = []
  let from = 0
  let starts = true
  for (const [i, t] of tokens.entries()) {
    const w = word(t)
    if (t.kind === 'semicolon') {
      if (!open.length) { add(from, i); from = i + 1 }
      starts = true
      continue
    }
    if (from === i && holdsOn(tokens.slice(i, i + 5).map(word))) {
      let end = tokens.length
      while (end > i && tokens[end - 1]!.kind === 'semicolon') end--
      add(i, end)
      return out
    }
    const began = starts
    starts = false
    if (word(tokens[i - 1]) === 'END' && (LOOPS.has(w) || w === 'CASE')) continue
    if (w === 'END') open.pop()
    else if (w === 'CASE') open.push(began ? 'block' : 'case')
    else if (w === 'BEGIN' && t.depth === 0 && (began || word(tokens[from]) === 'CREATE')) { open.push('block'); starts = true }
    else if (began && LOOPS.has(w)) { open.push('block'); starts = w === 'LOOP' || w === 'REPEAT' }
    else if (w === 'THEN' || w === 'ELSE' || w === 'DO') starts = open.at(-1) === 'block'
    else if (t.text === ':' && open.length === 0) starts = true
  }
  let end = tokens.length
  while (end > from && tokens[end - 1]!.kind === 'semicolon') end--
  add(from, end)
  return out
}

/** Whether what follows this start needs what it makes. */
function holdsOn(words: string[]): boolean {
  const [first, second = ''] = words
  if (first === 'DECLARE' || first === 'SET') return true
  if (first === 'BEGIN') return second === 'TRANSACTION' || second === ''
  if (first !== 'CREATE') return false
  const rest = second === 'OR' ? words.slice(3) : words.slice(1)
  return /^TEMP(?:ORARY)?$/.test(rest[0] ?? '') || (rest[0] === 'AGGREGATE' && /^TEMP/.test(rest[1] ?? ''))
}

const CONTROL = new Set(['DECLARE', 'SET', 'BEGIN', 'IF', 'LOOP', 'WHILE', 'REPEAT', 'FOR', 'CASE'])
const TABLES = new Set(['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'GRANT', 'REVOKE', 'UNDROP'])
const ROWS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'EXPORT', 'LOAD'])
const HIDDEN = new Set(['CALL', 'EXECUTE'])

/** What only BigQuery has. Null leaves the statement to the rules that all databases share. */
export function judgeBigquery(sql: string): Judgement | null {
  const tokens = tokenize(sql, 'bigquery').filter((t) => t.kind !== 'comment')
  const verb = word(tokens[0])
  while (tokens.at(-1)?.kind === 'semicolon') tokens.pop()
  const several = tokens.some((t) => t.kind === 'semicolon')
  if (!several && !CONTROL.has(verb)) {
    if (verb === 'EXPORT' || verb === 'LOAD') return { verb, effect: 'write', dangers: [] }
    if (verb === 'UNDROP') return { verb, effect: 'schema', dangers: [] }
    if (verb === 'ASSERT') return { verb, effect: 'read', dangers: [] }
    if (verb !== 'FROM' && verb !== 'SELECT' && verb !== 'WITH') return null
    // A query can go on with |>, and some of what can come then writes.
    const writes = tokens.find((t, i) => tokens[i - 1]?.text === '>' && tokens[i - 2]?.text === '|' && /^(?:EXPORT|INSERT|CREATE|TEE|FORK)$/.test(word(t)))
    if (writes) return { verb: word(writes), effect: word(writes) === 'CREATE' ? 'schema' : 'write', dangers: [] }
    return verb === 'FROM' ? { verb, effect: 'read', dangers: [] } : null
  }
  if (tokens.length === 1) return null
  const found = new Set<string>()
  const dangers = new Set<string>()
  let merging = false
  for (const [i, t] of tokens.entries()) {
    if (t.kind === 'semicolon') merging = false
    const w = word(t)
    const before = tokens[i - 1]?.text
    if (t.depth > 0 || before === '.' || before === '>' || tokens[i + 1]?.text === '(' || tokens[i + 1]?.text === '.') continue
    if (!TABLES.has(w) && !ROWS.has(w) && !HIDDEN.has(w)) continue
    found.add(w)
    if (merging || HIDDEN.has(w)) continue
    if (w === 'MERGE') merging = true
    const end = tokens.findIndex((x, n) => n > i && x.kind === 'semicolon')
    for (const d of judge(sql.slice(t.start, end < 0 ? undefined : tokens[end]!.start), 'bigquery').dangers) dangers.add(d)
  }
  const any = (set: Set<string>): boolean => [...found].some((w) => set.has(w))
  return { verb: verb || 'SCRIPT', effect: any(HIDDEN) ? 'unknown' : any(TABLES) ? 'schema' : any(ROWS) ? 'write' : 'read', dangers: [...dangers] }
}

/** Functions of a query that ask other servers, or models that are paid for each row. */
const OUT = /^(?:external_query|(?:ai_)?generate_(?:text|embedding|table|bool|int|double)\w*|process_document|annotate_image|transcribe|translate|understand_text)$/i
export function bigqueryOutside(sql: string): string | null {
  const tokens = tokenize(sql, 'bigquery').filter((t) => t.kind !== 'comment')
  for (const [i, t] of tokens.entries()) {
    if (tokens[i + 1]?.text !== '(') continue
    const name = t.text.replace(/^`|`$/g, '').split('.').at(-1)!
    const ai = tokens[i - 1]?.text === '.' && word(tokens[i - 2]) === 'AI'
    if (ai || OUT.test(name)) return `${ai ? `AI.${name}` : name} asks another service, which can cost money for every row.`
  }
  return null
}

/** A dataset of another project is shown with the name of that project before it. */
export function datasetParts(schema: string): { project: string | null; dataset: string } {
  const at = schema.lastIndexOf('.')
  return at < 0 ? { project: null, dataset: schema } : { project: schema.slice(0, at), dataset: schema.slice(at + 1) }
}

