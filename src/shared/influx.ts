/** InfluxDB: points in time, with tags that they are found by and fields that hold what was measured. One measurement is shown as a table. */
import { tokenize, type Judgement, type Statement } from './sql'
import { type TableDraft } from './ddl'
import { isClipped, type BrowseRequest, type ColumnFilter, type ColumnKind, type RowChange, type TableColumn, type TableDetail } from './types'

export const INFLUX_TYPES = ['time', 'tag', 'float', 'integer', 'unsigned', 'string', 'boolean']
export function influxKind(type: string): ColumnKind {
  if (/^(?:float|integer|unsigned|u?int\d*|float\d+|decimal|double|long|unsignedlong)\b/i.test(type)) return 'number'
  if (/^(?:time|timestamp|date|datetime)/i.test(type)) return 'temporal'
  if (/^bool/i.test(type)) return 'boolean'
  return /^(?:list|struct|map)/i.test(type) ? 'json' : 'text'
}

export const influxName = (name: string): string => `"${name.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
export const influxText = (text: string): string => `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\n', '\\n')}'`
export function influxLiteral(value: string | null, kind: ColumnKind): string {
  if (value === null) return 'NULL'
  if (kind === 'number' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return value.trim()
  if (kind === 'boolean' && /^(?:true|false)$/i.test(value.trim())) return value.trim().toLowerCase()
  return influxText(value)
}

/* Points, as the line protocol writes them */

const escaped = (text: string): string => text.replace(/[,= ]/g, '\\$&').replaceAll('\n', '\\n')
/** A moment as the nanoseconds since 1970. A number is one already. */
export function nanoseconds(text: string): string {
  const t = text.trim()
  if (/^-?\d{5,}$/.test(t)) return t
  const parts = /^(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d)(?::(\d\d)(?:\.(\d{1,9})\d*)?)?)?\s*(Z|UTC|[+-]\d\d:?\d\d)?$/i.exec(t)
  const zone = parts?.[5] && !/^(?:z|utc)$/i.test(parts[5]) ? parts[5].replace(/^(...):?(..)$/, '$1:$2') : 'Z'
  const at = parts ? Date.parse(`${parts[1]}T${parts[2] ?? '00:00'}:${parts[3] ?? '00'}${zone}`) : Number.NaN
  if (Number.isNaN(at)) throw new Error(`"${text.slice(0, 60)}" is not a time. Write it as 2026-01-31 10:00:00 or as nanoseconds since 1970.`)
  return String(BigInt(at) * 1_000_000n + BigInt((parts![4] ?? '').padEnd(9, '0')))
}
/** The same moment as every version reads it. */
function moments(text: string): string {
  const all = BigInt(nanoseconds(text))
  const within = ((all % 1_000_000_000n) + 1_000_000_000n) % 1_000_000_000n
  return `${new Date(Number((all - within) / 1_000_000n)).toISOString().slice(0, 19)}${within ? `.${String(within).padStart(9, '0')}` : ''}Z`
}
function fieldValue(value: string, { name, type }: Pick<TableColumn, 'name' | 'type'>): string {
  const t = value.trim()
  const refuse = (what: string): never => { throw new Error(`"${value.slice(0, 60)}" is not ${what}, which ${name} holds.`) }
  switch (type) {
    case 'integer': return /^[+-]?\d+$/.test(t) ? `${t.replace('+', '')}i` : refuse('a whole number')
    case 'unsigned': return /^\+?\d+$/.test(t) ? `${t.replace('+', '')}u` : refuse('a whole number from 0 on')
    case 'float': return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(t) ? t : refuse('a number')
    case 'boolean': return /^(?:true|1)$/i.test(t) ? 'true' : /^(?:false|0)$/i.test(t) ? 'false' : refuse('true or false')
    default: return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
  }
}
let latest = 0n
/** Points without a time get one here. The server would give the same to all of a request, and keep only the last of them. */
const moment = (): string => { const now = BigInt(Date.now()) * 1_000_000n; latest = now > latest ? now : latest + 1n; return String(latest) }

type Fields = Pick<TableDetail, 'name' | 'columns'>
/** One point as a line. What has no value is left out. */
export function pointLine(values: Record<string, string | null>, detail: Fields): string {
  const tags: string[] = []
  const fields: string[] = []
  let time = ''
  for (const [name, value] of Object.entries(values)) {
    const column = detail.columns.find((c) => c.name === name)
    if (!column) throw new Error(`Column ${name} is not in ${detail.name}.`)
    if (value === null || (column.type === 'tag' && value === '')) continue
    if (column.type === 'time') time = value.trim() ? ` ${nanoseconds(value)}` : ''
    else if (column.type === 'tag') {
      if (/\\$/.test(value)) throw new Error(`A tag cannot end with a backslash, as the value of ${name} does.`)
      tags.push(`,${escaped(name)}=${escaped(value)}`)
    } else fields.push(`${escaped(name)}=${fieldValue(value, column)}`)
  }
  if (!fields.length) throw new Error('A point needs a value in at least one field.')
  return `${detail.name.replace(/[, ]/g, '\\$&')}${tags.sort().join('')} ${fields.join(',')}${time || ` ${moment()}`}`
}
export const influxColumn = (name: string, type: string): TableColumn => ({ name, type, kind: influxKind(type), nullable: type !== 'time', default: null, primaryKey: type === 'time' || type === 'tag', generated: false, autoIncrement: type === 'time', comment: type === 'tag' ? 'Points are found by it quickly' : '' })
/** What the columns of a file become. A measurement is made by its first point, so nothing is created before that. */
export function influxFields({ columns }: Pick<TableDraft, 'columns'>): TableColumn[] {
  const time = columns.find((c) => c.type === 'time')
  // Points at the same moment are told apart by their tags, so what is short stays one. At least one field has to remain.
  const only = columns.every((c) => c.type === 'time' || c.type === 'tag') ? columns.findLast((c) => c.type === 'tag') : undefined
  return columns.map((c) => influxColumn(c.name, c === only || (c.type === 'time' && c !== time) ? 'string' : c.type))
}
export const rowLine = (row: (string | null)[], columns: string[], detail: Fields): string => pointLine(Object.fromEntries(columns.map((c, i) => [c, row[i] ?? null])), detail)
export const insertLines = (lines: string[]): string => `INSERT ${lines.join('\n')}`

/* Reading */

/** Text in a pattern that stands for itself, whatever its letters are. */
const pattern = (text: string, start: boolean): string => `/(?i)${start ? '^' : ''}${text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')}/`

function condition({ column, op, value }: ColumnFilter, detail: TableDetail): string {
  const col = detail.columns.find((c) => c.name === column)
  if (!col) throw new Error(`Column ${column} is not in ${detail.name}.`)
  const name = influxName(column)
  const one = (v: string): string => (col.type === 'time' ? `'${moments(v)}'` : influxLiteral(v, col.kind))
  if (col.type === 'time') {
    if (op === '<' || op === '>' || op === '<=' || op === '>=' || op === '=') return `time ${op} ${one(value)}`
    if (op === 'starts with' && /^\d{4}-\d\d-\d\d$/.test(value.trim())) return `time >= '${value.trim()}T00:00:00Z' AND time < '${new Date(Date.parse(value.trim()) + 86_400_000).toISOString().slice(0, 10)}T00:00:00Z'`
    throw new Error('Compare the time with =, < or >.')
  }
  switch (op) {
    case 'is null': case 'is not null':
      if (col.type !== 'tag') throw new Error('InfluxDB cannot look for points where a field is missing.')
      return `${name} ${op === 'is null' ? '=' : '!='} ''`
    case 'in': {
      const values = value.split(',').map((v) => v.trim()).filter(Boolean)
      if (!values.length) throw new Error(`Enter at least one value for ${column}, separated by commas.`)
      return `(${values.map((v) => `${name} = ${one(v)}`).join(' OR ')})`
    }
    case 'contains': case 'starts with':
      if (col.kind !== 'text') throw new Error(`Only texts can be searched, and ${column} is of type ${col.type}.`)
      return `${name} =~ ${pattern(value, op === 'starts with')}`
    default:
      if (/[<>]/.test(op) && col.type === 'tag') throw new Error('Tags are texts without an order. Use = or contains.')
      return `${name} ${op} ${one(value)}`
  }
}
function where(request: BrowseRequest, detail: TableDetail): string {
  const own = request.rawWhere.trim().replace(/;$/, '')
  const parts = [...request.filters.map((f) => condition(f, detail)), ...(own ? [`(${own})`] : [])]
  return parts.length ? ` WHERE ${parts.join(' AND ')}` : ''
}
export function browseInflux(request: BrowseRequest, detail: TableDetail, paged = true): string {
  if (request.sort && request.sort.column !== 'time') throw new Error('InfluxDB keeps points in the order of their time, and cannot sort them by anything else.')
  // The newest points are what people look for.
  const order = ` ORDER BY time ${request.sort && !request.sort.descending ? 'ASC' : 'DESC'}`
  return `SELECT * FROM ${influxName(detail.name)}${where(request, detail)}${order}${paged ? ` LIMIT ${Math.trunc(request.limit)}${request.offset ? ` OFFSET ${Math.trunc(request.offset)}` : ''}` : ''}`
}
/** Counts the values of each field. The highest of them is the number of points, unless every field is missing somewhere. */
export const countInflux = (request: BrowseRequest, detail: TableDetail): string => `SELECT count(*) FROM ${influxName(detail.name)}${where(request, detail)}`

export function changeInflux(change: RowChange, detail: TableDetail): string {
  if (change.type === 'insert') return insertLines([pointLine(change.values, detail)])
  if (!detail.rowKey.length) throw new Error(`The points of ${detail.name} cannot be edited here.`)
  const key = detail.rowKey.map((name): [string, string] => {
    const value = change.key[name]
    if (value === undefined) throw new Error(`The key column ${name} is missing.`)
    return [name, value]
  })
  if (change.type === 'delete') return `DELETE FROM ${influxName(detail.name)} WHERE ${key.map(([n, v]) => (n === 'time' ? `time = '${v}'` : `${influxName(n)} = ${influxText(v)}`)).join(' AND ')}`
  const names = Object.keys(change.set)
  if (!names.length) throw new Error('There is nothing to update.')
  const fixed = names.find((n) => detail.rowKey.includes(n))
  if (fixed) throw new Error(`${fixed} says which point this is, and cannot change. Duplicate the row and delete this one.`)
  const empty = names.find((n) => change.set[n] === null && change.before[n] !== null)
  if (empty) throw new Error(`InfluxDB cannot empty ${empty} of a point that is there. It can only write another value.`)
  if (names.some((n) => { const was = change.before[n]; return was !== undefined && isClipped(was) })) throw new Error('This value is too long to be edited here.')
  // A point with the same time and tags takes the new values and keeps its other fields.
  return insertLines([pointLine({ ...Object.fromEntries(key), ...change.set }, detail)])
}

/* Reading scripts */

/** Where the line of a point ends, or -1. Only the text of a field can go on over a line break. */
export function pointEnd(text: string, from: number): number {
  let fields = false
  let quoted = false
  for (let i = from; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') i++
    else if (quoted) quoted = c !== '"'
    else if (c === '\n') return i
    else if (c === ' ') fields = true
    else if (c === '"' && fields && text[i - 1] === '=') quoted = true
  }
  return -1
}

const STARTS = /^\s*(?:SELECT|SHOW|INSERT|DELETE|DROP|CREATE|ALTER|GRANT|REVOKE|SET|KILL|EXPLAIN|WITH|DESCRIBE)\s/i
/** Flux is a language of its own, that InfluxDB 2 has. */
export const isFlux = (sql: string): boolean => /^\s*(?:(?:\/\/[^\n]*\n)\s*)*(?:from\s*\(|import\s+"|option\s+\w+\s*=|buckets\s*\(|\w+\s*=\s*(?:from\s*\(|\())/.test(sql)

export function splitInflux(script: string): Statement[] {
  const add = (out: Statement[], from: number, to: number): void => { const raw = script.slice(from, to); const sql = raw.trim(); if (sql) { const start = from + raw.indexOf(sql); out.push({ sql, start, end: start + sql.length }) } }
  const out: Statement[] = []
  if (isFlux(script)) { add(out, 0, script.length); return out }
  let start = 0
  const skipSpace = (i: number): number => { while (/[\s;]/.test(script[i] ?? '')) i++; return i }
  for (;;) {
    start = skipSpace(start)
    if (start >= script.length) return out
    // Points are written one on each line, and hold what would be a quote or the end of a statement elsewhere.
    if (/^INSERT\s/i.test(script.slice(start, start + 7))) {
      // The space after the word is not the one before the fields.
      let end = pointEnd(script, start + 7)
      while (end >= 0) {
        const stop = script.indexOf('\n', end + 1)
        const line = script.slice(end + 1, stop < 0 ? undefined : stop)
        if (!line.trim() || STARTS.test(`${line} `) || /^\s*--/.test(line)) break
        end = pointEnd(script, end + 1)
      }
      const to = end < 0 ? script.length : end
      const text = script.slice(start, to)
      add(out, start, start + text.replace(/;\s*$/, '').length)
      start = to
      continue
    }
    const tokens = tokenize(script.slice(start), 'influx')
    const end = tokens.findIndex((t) => t.kind === 'semicolon')
    const own = end < 0 ? tokens : tokens.slice(0, end)
    // An INSERT after a comment starts anew.
    const first = own.find((t) => t.kind !== 'comment')
    if (first && first !== own[0] && /^INSERT$/i.test(first.text)) { start += first.start; continue }
    const last = own.filter((t) => t.kind !== 'comment').at(-1)
    if (last) add(out, start, start + last.end)
    if (end < 0) return out
    start += tokens[end]!.end
  }
}

export function judgeInflux(sql: string): Judgement {
  if (isFlux(sql)) return { verb: 'FLUX', effect: /\b(?:to|wideTo|http\.\w+|post|requests\.\w+|experimental\.to|sql\.to|mqtt\.\w+|kafka\.\w+|secrets\.\w+|sql\.from)\s*\(|import\s+"(?!(?:date|math|strings|regexp|types|array|dict|join|timezone|system|sampledata|interpolate|influxdata\/influxdb\/schema|experimental\/(?:aggregate|array|date\/\w+|json|query|table))")/.test(sql) ? 'unknown' : 'read', dangers: [] }
  const tokens = tokenize(sql, 'influx').filter((t) => t.kind !== 'comment')
  const words = tokens.filter((t) => t.kind === 'word').map((t) => t.text.toUpperCase())
  const [verb = '', second = ''] = words
  switch (verb) {
    case 'EXPLAIN': return { verb, effect: words.includes('INTO') ? 'write' : 'read', dangers: [] }
    case 'SELECT': case 'WITH': case 'VALUES': return { verb: verb === 'WITH' ? 'SELECT' : verb, effect: tokens.some((t) => t.depth === 0 && t.kind === 'word' && /^INTO$/i.test(t.text)) ? 'write' : words.some((w) => /^(?:INSERT|UPDATE|DELETE|COPY)$/.test(w) && verb === 'WITH') ? 'unknown' : 'read', dangers: [] }
    case 'SHOW': case 'DESCRIBE': case 'DESC': return { verb, effect: 'read', dangers: [] }
    case 'INSERT': return { verb, effect: 'write', dangers: [] }
    case 'DELETE': return { verb, effect: 'write', dangers: words.includes('WHERE') ? [] : ['It deletes every point, because it has no WHERE clause.'] }
    case 'DROP': return second === 'SERIES' ? { verb, effect: 'write', dangers: ['It permanently deletes these series and their points.'] } : { verb, effect: 'schema', dangers: [second === 'DATABASE' ? 'It permanently deletes a database with every point in it.' : second === 'RETENTION' ? 'It permanently deletes a retention policy with every point in it.' : second === 'MEASUREMENT' ? 'It permanently deletes a measurement with every point in it.' : 'It permanently drops an object.'] }
    case 'CREATE': case 'ALTER': case 'GRANT': case 'REVOKE': case 'SET': return { verb, effect: 'schema', dangers: [] }
    default: return { verb, effect: 'unknown', dangers: [] }
  }
}

/** Why an AI tool may not run a statement that reads, or null when it may. */
export function influxAiObjection(sql: string): string | null {
  if (isFlux(sql)) return null
  const words = tokenize(sql, 'influx').filter((t) => t.kind === 'word' || t.kind === 'ident').map((t) => t.text.replace(/^"|"$/g, '').toLowerCase())
  if (words[0] === 'show' && /^(?:users|grants|queries|diagnostics|stats|subscriptions|shards?)$/.test(words[1] ?? '')) return `SHOW ${words[1]!.toUpperCase()} is about the server and its users, which is not accepted here.`
  return words.some((w) => w === '_internal' || w === '_monitoring' || w === '_tasks') || (words.includes('system') && /\bsystem\s*\.|"system"\s*\./i.test(sql)) ? 'What the server writes about itself is not accepted here.' : null
}

/** What only InfluxQL has. InfluxDB 3 has both that and SQL, and is asked in SQL otherwise. */
export function isInfluxQl(sql: string): boolean {
  const tokens = tokenize(sql, 'influx').filter((t) => t.kind !== 'comment')
  const words = tokens.map((t) => (t.kind === 'word' ? t.text.toUpperCase() : t.text))
  if (words[0] === 'SHOW') return /^(?:MEASUREMENTS?|TAG|FIELD|SERIES|DATABASES|RETENTION)$/.test(words[1] ?? '')
  if (words.includes('WITH') || words.includes('JOIN') || words.includes('OVER') || words.includes('CAST') || words.includes('CASE')) return false
  return words.some((w, i) => (w === '~' && /^[=!]$/.test(words[i - 1] ?? '')) || (/^(?:SLIMIT|SOFFSET)$/.test(w)) || (w === 'FILL' && words[i + 1] === '(') || (w === 'TIME' && words[i + 1] === '(' && words.slice(0, i).lastIndexOf('BY') > words.slice(0, i).lastIndexOf('WHERE')) || (w === ':' && words[i - 1] === ':' && /^(?:TAG|FIELD)$/.test(words[i + 1] ?? '')))
    || tokens.some((t) => (t.kind === 'string' || t.kind === 'ident') && t.text.includes('\\'))
}

/** What could show a private name in a way that looking for names does not find. */
export function influxPrivacyObjection(sql: string): string | null {
  const why = 'is not accepted, because the user keeps some names private.'
  if (isFlux(sql)) return `Flux ${why} Use InfluxQL.`
  const tokens = tokenize(sql, 'influx').filter((t) => t.kind !== 'comment')
  if (tokens.some((t) => t.kind !== 'symbol' && t.text.includes('\\'))) return `A backslash in a name or text ${why}`
  if (tokens.some((t) => t.kind === 'string' && t.text.startsWith('/'))) return `A pattern ${why}`
  const words = tokens.map((t) => t.text.toUpperCase())
  if (words[0] === 'SHOW' && words[1] === 'SERIES') return `SHOW SERIES ${why}`
  return words[0] === 'SHOW' && words[1] === 'TAG' && words[2] === 'VALUES' && words.some((w, i) => w === 'KEY' && words[i + 1] !== '=' && words[i + 1] !== 'IN') ? `SHOW TAG VALUES with anything but KEY = ${why}` : null
}

const UNITS: Record<string, string> = { ns: 'nanoseconds', u: 'microseconds', µ: 'microseconds', ms: 'milliseconds', s: 'seconds', m: 'minutes', h: 'hours', d: 'days', w: 'weeks' }
/**
 * The same in the SQL of InfluxDB 3, as far as single words go. That server also reads InfluxQL, but then
 * counts LIMIT for each field by itself and leaves values out.
 */
export function influxSql(sql: string): string {
  const tokens = tokenize(sql, 'influx')
  const plain = (text: string): string => text.slice(1, -1).replace(/\\(.)/gs, (_, c: string) => (c === 'n' ? '\n' : c))
  let out = ''
  let at = 0
  const put = (from: number, to: number, text: string): void => { out += sql.slice(at, from) + text; at = to }
  for (const [i, t] of tokens.entries()) {
    const before = tokens[i - 1]
    const sign = tokens[i - 2]
    if (t.kind === 'string' && t.text.startsWith('/')) {
      if (before?.text !== '~' || !sign || !/^[=!]$/.test(sign.text)) return sql
      const pattern = t.text.slice(1, -1).replaceAll('\\/', '/')
      put(sign.start, t.end, `${sign.text === '!' ? '!' : ''}~${pattern.startsWith('(?i)') ? '*' : ''} '${pattern.replace(/^\(\?i\)/, '').replaceAll("'", "''")}'`)
    } else if (t.text === "''" && before?.text === '=' && (sign?.kind === 'ident' || (sign?.text === '!' && tokens[i - 3]?.kind === 'ident'))) put(sign.kind === 'ident' ? before.start : sign.start, t.end, sign.kind === 'ident' ? 'IS NULL' : 'IS NOT NULL')
    else if (t.kind === 'string' && t.text.includes('\\')) put(t.start, t.end, `'${plain(t.text).replaceAll("'", "''")}'`)
    else if (t.kind === 'ident' && t.text.includes('\\')) put(t.start, t.end, `"${plain(t.text).replaceAll('"', '""')}"`)
    else {
      const span = t.kind === 'symbol' && before?.text === '-' ? /^(\d+)(ns|ms|[uµsmhdw])$/.exec(t.text) : null
      if (span) put(t.start, t.end, `INTERVAL '${span[1]} ${UNITS[span[2]!]}'`)
    }
  }
  return out + sql.slice(at)
}
