/**
 * The query language of Cassandra and ScyllaDB, which looks like SQL and is far smaller. Rows are found by their key,
 * a value is written by its exact type, and there is no OR, no != and no search inside a text.
 */
import { isRaw, readJson, type Json } from './elastic'
import { quoteIdent, tokenize, type Judgement, type Statement } from './sql'
import { isClipped, type BrowseRequest, type Cell, type ColumnFilter, type ColumnKind, type RowChange, type TableColumn, type TableDetail } from './types'

const name = (text: string): string => quoteIdent(text, 'cassandra')
const place = (detail: Pick<TableDetail, 'schema' | 'name'>): string => (detail.schema ? `${name(detail.schema)}.${name(detail.name)}` : name(detail.name))
const text = (value: string): string => `'${value.replaceAll("'", "''")}'`

/* Types */

export interface CqlType { name: string; of: CqlType[] }

/** Reads a type such as map<text, frozen<list<int>>>. Whether a type is frozen changes nothing about how its values are written. */
export function readType(type: string): CqlType {
  const plain = type.trim()
  const open = plain.indexOf('<')
  if (open < 0) return { name: plain.toLowerCase(), of: [] }
  const inside = plain.slice(open + 1, plain.lastIndexOf('>'))
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (const [i, c] of [...inside].entries()) {
    if (c === '<') depth++
    else if (c === '>') depth--
    else if (c === ',' && !depth) { parts.push(inside.slice(start, i)); start = i + 1 }
  }
  parts.push(inside.slice(start))
  const outer = plain.slice(0, open).trim().toLowerCase()
  if (outer === 'frozen') return readType(parts[0]!)
  return { name: outer, of: (outer === 'vector' ? parts.slice(0, 1) : parts).map(readType) }
}

export function cqlKind(type: string): ColumnKind {
  const { name: base } = readType(type)
  if (/^(?:tinyint|smallint|int|bigint|varint|counter|decimal|float|double)$/.test(base)) return 'number'
  if (/^(?:ascii|text|varchar)$/.test(base)) return 'text'
  if (/^(?:date|time|timestamp)$/.test(base)) return 'temporal'
  return base === 'boolean' ? 'boolean' : base === 'blob' ? 'binary' : 'other'
}
const isScalar = (type: string): boolean => /^(?:tinyint|smallint|int|bigint|varint|counter|decimal|float|double|ascii|text|varchar|date|time|timestamp|boolean|blob|uuid|timeuuid|inet|duration)$/.test(readType(type).name)

/* Writing values */

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i
const refuse = (value: string, type: string, column: string): never => { throw new Error(`"${value.slice(0, 60)}" is not a ${type}, which ${column || 'this column'} holds.`) }

/** Whether this is one list, set, map or record and nothing after it. */
function isWhole(value: string): boolean {
  const tokens = tokenize(value, 'cassandra')
  const closing: string[] = []
  for (const [i, t] of tokens.entries()) {
    if (t.kind === 'comment' || t.kind === 'semicolon') return false
    // Nothing is called in here.
    if (t.text === '(' && tokens[i - 1]?.kind === 'word') return false
    if (t.kind === 'word' && !/^(?:true|false|null|nan|infinity)$/i.test(t.text) && !/^[\da-f]+$/i.test(t.text) && tokens[i + 1]?.text !== ':') return false
    if (t.kind === 'ident' && tokens[i + 1]?.text !== ':') return false
    if (t.kind === 'string' && !/^'[\s\S]*'$/.test(t.text)) return false
    if (t.kind !== 'symbol') continue
    if (t.text === '{') closing.push('}')
    else if (t.text === '[') closing.push(']')
    else if (t.text === '(') closing.push(')')
    else if (/^[}\])]$/.test(t.text)) {
      if (closing.pop() !== t.text) return false
      if (!closing.length) return i === tokens.length - 1
    } else if (!closing.length) return false
  }
  return false
}

const isJsonText = (value: string): boolean => tokenize(value, 'cassandra').some((t) => t.kind === 'ident')

/** Writes what came from a JSON file in the way of the type. */
function fromJson(value: unknown, type: CqlType, column: string): string {
  if (value === null) return 'null'
  const plain = typeof value === 'string' ? value : isRaw(value as Json) ? (value as { rawJSON: string }).rawJSON : typeof value === 'object' ? JSON.stringify(value) : String(value)
  if ((type.name === 'list' || type.name === 'set' || type.name === 'vector') && Array.isArray(value)) {
    const items = value.map((v) => fromJson(v, type.of[0]!, column)).join(', ')
    return type.name === 'set' ? `{${items}}` : `[${items}]`
  }
  if (type.name === 'tuple' && Array.isArray(value)) return `(${value.map((v, i) => fromJson(v, type.of[i] ?? readType('text'), column)).join(', ')})`
  if (type.name === 'map' && typeof value === 'object' && !Array.isArray(value) && !isRaw(value as Json)) return `{${Object.entries(value).map(([k, v]) => `${fromJson(k, type.of[0]!, column)}: ${fromJson(v, type.of[1]!, column)}`).join(', ')}}`
  return cqlValue(plain, type.name, column)
}

/** A value as it is written in a statement, checked against the type of its column. */
export function cqlValue(value: string | null, type: string, column = ''): string {
  if (value === null) return 'null'
  const t = value.trim()
  const read = readType(type)
  switch (read.name) {
    case 'tinyint': case 'smallint': case 'int': case 'bigint': case 'varint': case 'counter':
      return /^[+-]?\d+$/.test(t) ? t.replace('+', '') : refuse(value, 'whole number', column)
    case 'decimal': case 'float': case 'double':
      if (read.name !== 'decimal' && /^(?:nan|-?infinity)$/i.test(t)) return t
      return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(t) ? t.replace(/^\+/, '').replace(/^(-?)\./, '$10.').replace(/\.(?=e|$)/i, '') : refuse(value, 'number', column)
    case 'boolean': return /^(?:true|1)$/i.test(t) ? 'true' : /^(?:false|0)$/i.test(t) ? 'false' : refuse(value, 'true or false', column)
    case 'uuid': case 'timeuuid': return UUID.test(t) ? t : refuse(value, read.name, column)
    case 'blob': return /^0x(?:[\da-f]{2})*$/i.test(t) ? t : refuse(value, 'value in bytes such as 0x00ff', column)
    case 'duration': return /^-?(?:P[\dYMWDTHS:-]+|(?:\d+(?:y|mo|w|d|h|m|s|ms|us|µs|ns))+)$/i.test(t) ? t : refuse(value, 'duration such as 1h30m', column)
    case 'ascii': case 'text': case 'varchar': return text(value)
    // Without a zone the server would take its own.
    case 'timestamp': return /^-?\d+$/.test(t) ? t : text(/\d:\d\d(?::\d\d(?:\.\d+)?)?$/.test(t) ? `${t}+0000` : t)
    case 'inet': case 'date': case 'time': return text(t)
  }
  // JSON puts text in other quotes, and has no brackets of its own for a set. Such a value comes from a file or another database.
  const json = read.of.length > 0 && (t.startsWith('[') ? read.name === 'set' || read.name === 'tuple' || isJsonText(t) : t.startsWith('{') && isJsonText(t))
  if (json) { try { return fromJson(readJson(t), read, column) } catch (error) { if (!(error instanceof SyntaxError)) throw error } }
  if (!isWhole(t)) throw new Error(`"${value.slice(0, 60)}" is not a value of type ${type}. Write it as in a query, such as ${read.name === 'list' || read.name === 'vector' ? '[1, 2]' : read.name === 'map' ? "{'a': 1}" : read.name === 'tuple' ? "(1, 'a')" : read.name === 'set' ? "{'a', 'b'}" : "{name: 'a'}"}.`)
  return t
}

/** For places that know the kind of a value and not its type. */
export function cqlLiteral(value: string | null, kind: ColumnKind): string {
  if (value === null) return 'null'
  if (kind === 'number') return cqlValue(value, 'double')
  if (kind === 'boolean') return cqlValue(value, 'boolean')
  return (kind === 'other' && UUID.test(value)) || (kind === 'binary' && /^0x[\da-f]*$/i.test(value)) ? value : text(value)
}

/* Reading scripts */

/** A batch holds several statements, and ends with APPLY BATCH. */
export function splitCql(script: string): Statement[] {
  const out: Statement[] = []
  const tokens = tokenize(script, 'cassandra')
  let first = -1
  let last = 0
  let batch = false
  let before = ''
  const add = (): void => {
    if (first >= 0) out.push({ sql: script.slice(first, last), start: first, end: last })
    first = -1
    batch = false
    before = ''
  }
  let begun = 0
  for (const t of tokens) {
    if (t.kind === 'semicolon' && !batch) { add(); begun = 0; continue }
    if (t.kind === 'comment' && first < 0) { begun ||= t.start + 1; continue }
    if (first < 0) { first = begun ? begun - 1 : t.start; begun = 0 }
    if (t.kind !== 'comment') last = t.end
    if (t.kind !== 'word') continue
    const word = t.text.toUpperCase()
    if (word === 'BATCH') batch = before !== 'APPLY'
    before = before === 'BEGIN' && /^(?:UNLOGGED|COUNTER|LOGGED)$/.test(word) ? before : word
  }
  add()
  return out
}

export function judgeCql(sql: string): Judgement {
  const tokens = tokenize(sql, 'cassandra').filter((t) => t.kind !== 'comment')
  const verb = tokens[0]?.kind === 'word' ? tokens[0].text.toUpperCase() : ''
  const second = tokens[1]?.text.toUpperCase() ?? ''
  switch (verb) {
    case 'SELECT': case 'DESCRIBE': case 'DESC': case 'LIST': return { verb, effect: 'read', dangers: [] }
    case 'INSERT': case 'UPDATE': case 'DELETE': return { verb, effect: 'write', dangers: [] }
    case 'BEGIN': return { verb: 'BATCH', effect: 'write', dangers: [] }
    case 'TRUNCATE': return { verb, effect: 'schema', dangers: ['It permanently empties a table.'] }
    case 'DROP': return { verb, effect: 'schema', dangers: [second === 'KEYSPACE' ? 'It permanently deletes a keyspace with every table in it.' : 'It permanently drops an object.'] }
    case 'ALTER': return { verb, effect: 'schema', dangers: tokens.some((t) => t.kind === 'word' && t.text.toUpperCase() === 'DROP') ? ['It drops part of an object.'] : [] }
    case 'CREATE': return { verb, effect: 'schema', dangers: [] }
    case 'USE': return { verb, effect: 'session', dangers: [] }
    default: return { verb, effect: 'unknown', dangers: [] }
  }
}

/** Why an AI tool may not run a statement that reads, or null when it may. */
export function cqlAiObjection(sql: string): string | null {
  const tokens = tokenize(sql, 'cassandra')
  if (/^LIST$/i.test(tokens.find((t) => t.kind !== 'comment')?.text ?? '')) return 'LIST shows the users of the server, which is not accepted here.'
  return tokens.some((t) => /^"?system_auth"?$/i.test(t.text)) ? 'system_auth holds the passwords of the server.' : null
}

/* Reading rows */

const PARTITION = 'Partition key'
const CLUSTERING = 'Clustering key'
const keyPart = (part: string, columns: string[]): TableDetail['indexes'][number] => ({ name: part, columns, unique: false, primary: true, method: '' })
/** The two parts of a key, as they stand among the indexes of a table. */
export const keyIndexes = (partition: string[], clustering: string[]): TableDetail['indexes'] => [keyPart(PARTITION, partition), ...(clustering.length ? [keyPart(CLUSTERING, clustering)] : [])]
const keyColumns = (detail: TableDetail, part: string): string[] => detail.indexes.find((i) => i.primary && i.name === part)?.columns.map((c) => c.replace(/ \(descending\)$/, '')) ?? []

function find(detail: Pick<TableDetail, 'columns' | 'name'>, column: string): TableColumn {
  const found = detail.columns.find((c) => c.name === column)
  if (!found) throw new Error(`Column ${column} is not in ${detail.name}.`)
  return found
}

function condition({ column, op, value }: ColumnFilter, detail: TableDetail): string {
  const { type } = find(detail, column)
  const read = readType(type)
  const quoted = name(column)
  switch (op) {
    case 'is null': case 'is not null': case '!=':
      throw new Error(`Cassandra cannot look for rows with “${op}”. It finds values with =, <, >, in and, in lists, contains.`)
    case 'in': {
      const values = value.split(',').map((v) => v.trim()).filter(Boolean)
      if (!values.length) throw new Error(`Enter at least one value for ${column}, separated by commas.`)
      return `${quoted} IN (${values.map((v) => cqlValue(v, type, column)).join(', ')})`
    }
    case 'contains':
      if (/^(?:list|set|map)$/.test(read.name)) {
        const inner = read.of.at(-1)!
        return `${quoted} CONTAINS ${inner.of.length ? cqlValue(value, 'other', column) : cqlValue(value, inner.name, column)}`
      }
      throw new Error(`Cassandra cannot search inside a text. Use = for the whole value, or “starts with”.`)
    case 'starts with':
      if (cqlKind(type) !== 'text') throw new Error(`Only a text can start with something, and ${column} is of type ${type}.`)
      return `${quoted} >= ${text(value)} AND ${quoted} < ${text(`${value}\u{10ffff}`)}`
    default: return `${quoted} ${op} ${cqlValue(value, type, column)}`
  }
}

function whereCql(request: BrowseRequest, detail: TableDetail): string {
  const own = request.rawWhere.trim().replace(/;$/, '')
  const allowed = /\ballow\s+filtering\s*$/i
  // The newline keeps a comment at the end from swallowing what follows.
  const parts = [...request.filters.map((f) => condition(f, detail)), ...(own ? [`${own.replace(allowed, '').trim()}\n`] : [])]
  return parts.length ? ` WHERE ${parts.join(' AND ')}`.trimEnd() + (own ? '\n' : '') : ''
}

/** What reads the rows of a table. Pages are left to the server, which has no OFFSET. */
export function browseCql(request: BrowseRequest, detail: TableDetail, paged = false): string {
  const where = whereCql(request, detail)
  let order = ''
  if (request.sort) {
    const { column, descending } = request.sort
    const partition = keyColumns(detail, PARTITION)
    const [sorted] = keyColumns(detail, CLUSTERING)
    if (column !== sorted) throw new Error(sorted ? `Cassandra keeps rows sorted by ${sorted} within a partition, and cannot sort by ${column}.` : 'Cassandra keeps the rows of this table in no order that it can sort by.')
    const missing = partition.filter((p) => !request.filters.some((f) => f.column === p && f.op === '='))
    if (missing.length && !request.rawWhere.trim()) throw new Error(`Cassandra sorts within one partition only. Filter first with ${missing.join(' and ')} = a value.`)
    order = ` ORDER BY ${name(column)} ${descending ? 'DESC' : 'ASC'}`
  }
  return `SELECT * FROM ${place(detail)}${where}${order}${paged ? ` LIMIT ${Math.trunc(request.offset) + Math.trunc(request.limit)}` : ''}${where ? ' ALLOW FILTERING' : ''}`
}
export const countCql = (request: BrowseRequest, detail: TableDetail): string => {
  const where = whereCql(request, detail)
  return `SELECT COUNT(*) FROM ${place(detail)}${where}${where ? ' ALLOW FILTERING' : ''}`
}

/* Changing rows */

/** The server makes these itself when a new row does not say them. */
const made = (column: TableColumn): string | null => (!column.primaryKey ? null : column.type === 'uuid' ? 'uuid()' : column.type === 'timeuuid' ? 'now()' : null)

function insert(values: [string, string | null][], detail: Pick<TableDetail, 'schema' | 'name' | 'columns'>): string {
  const given = new Set(values.map(([n]) => n))
  const all = [...values.map(([n, v]): [string, string] => [n, cqlValue(v, find(detail, n).type, n)]), ...detail.columns.flatMap((c): [string, string][] => { const v = made(c); return v && !given.has(c.name) ? [[c.name, v]] : [] })]
  return `INSERT INTO ${place(detail)} (${all.map(([n]) => name(n)).join(', ')}) VALUES (${all.map(([, v]) => v).join(', ')})`
}

const comparable = (column: TableColumn, value: Cell | undefined): value is string | null =>
  value !== undefined && !isClipped(value) && isScalar(column.type) && !/^(?:float|double|duration|blob|counter)$/.test(column.type) && (value === null || value.length <= 1000)

/** Each change only happens when the row is still as it was seen. Without that, an UPDATE of a row that is gone would make a new one. */
export function changeCql(change: RowChange, detail: TableDetail): string {
  if (change.type === 'insert') return `${insert(Object.entries(change.values), detail)} IF NOT EXISTS`
  if (!detail.rowKey.length) throw new Error(`The rows of ${detail.name} cannot be edited here.`)
  const where = detail.rowKey.map((key) => {
    const value = change.key[key]
    if (value === undefined) throw new Error(`The key column ${key} is missing.`)
    return `${name(key)} = ${cqlValue(value, find(detail, key).type, key)}`
  }).join(' AND ')
  if (change.type === 'delete') return `DELETE FROM ${place(detail)} WHERE ${where} IF EXISTS`
  const names = Object.keys(change.set)
  if (!names.length) throw new Error('There is nothing to update.')
  const key = names.find((n) => detail.rowKey.includes(n))
  if (key) throw new Error(`${key} is part of the key, which cannot change. Duplicate the row and delete this one.`)
  const were = names.flatMap((n): [string, string | null][] => { const value = change.before[n]; return comparable(find(detail, n), value) ? [[n, value]] : [] })
  // A row that does not exist has null everywhere, so something else has to show that this one does.
  const test = were.some(([, v]) => v !== null) ? were.map(([n, v]) => `${name(n)} = ${cqlValue(v, find(detail, n).type, n)}`).join(' AND ') : 'EXISTS'
  return `UPDATE ${place(detail)} SET ${names.map((n) => `${name(n)} = ${cqlValue(change.set[n]!, find(detail, n).type, n)}`).join(', ')} WHERE ${where} IF ${test}`
}

/** One row of a file. A gap is left out, because writing null leaves a mark that slows the table down. */
export const rowCql = (row: (string | null)[], columns: string[], detail: Pick<TableDetail, 'schema' | 'name' | 'columns'>): string =>
  insert(columns.flatMap((n, i): [string, string | null][] => (row[i] === null || row[i] === undefined ? [] : [[n, row[i]]])), detail)

export function createCql(schema: string, table: string, columns: { name: string; type: string; primaryKey: boolean }[]): string {
  const keys = columns.filter((c) => c.primaryKey).map((c) => name(c.name))
  return `CREATE TABLE ${name(schema)}.${name(table)} (\n${columns.map((c) => `  ${name(c.name)} ${c.type.trim()}`).join(',\n')},\n  PRIMARY KEY (${keys.join(', ')})\n)`
}
