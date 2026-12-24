/**
 * DynamoDB is asked in PartiQL, which looks like SQL, or with one of its own operations and what it takes, in JSON:
 *   SELECT * FROM "orders" WHERE "customer" = 'Asha'
 *   Scan { "TableName": "orders", "Select": "COUNT" }
 */
import { isObject, isRaw, readJson, type Json } from './elastic'
import { quoteIdent, tokenize, type Judgement, type Statement, type Token } from './sql'
import { isClipped, type BrowseRequest, type Cell, type ColumnFilter, type ColumnKind, type RowChange, type TableColumn, type TableDetail } from './types'

/* Values */

/** A value as the server sends it: its type, and what it holds. */
export interface Attribute { S?: string; N?: string; B?: string; BOOL?: boolean; NULL?: boolean; L?: Attribute[]; M?: Item; SS?: string[]; NS?: string[]; BS?: string[] }
export type Item = Record<string, Attribute>

const TYPES: Record<string, string> = { S: 'string', N: 'number', B: 'binary', BOOL: 'boolean', NULL: 'null', L: 'list', M: 'map', SS: 'string set', NS: 'number set', BS: 'binary set' }
export const typeOf = (value: Attribute): string => TYPES[Object.keys(value)[0] ?? 'NULL'] ?? 'null'
/** One column can hold values of several types. Each is then shown in a way that says what it is. */
export const joinTypes = (a: string, b: string): string => (a === b || b === 'null' ? a : a === 'null' ? b : 'mixed')
export const dynamoKind = (type: string): ColumnKind => ({ string: 'text', number: 'number', binary: 'binary', boolean: 'boolean', list: 'json', map: 'json', 'string set': 'json', 'number set': 'json', 'binary set': 'json' } as Record<string, ColumnKind>)[type] ?? 'other'
export const dynamoColumn = (name: string, type: string, extra: Partial<TableColumn> = {}): TableColumn =>
  ({ name, type, kind: dynamoKind(type), nullable: true, default: null, primaryKey: false, generated: false, autoIncrement: false, comment: '', ...extra })

/** JSON knows neither sets nor bytes, so inside other values those are written as an object with one name. */
function json(value: Attribute): string {
  if (value.S !== undefined) return JSON.stringify(value.S)
  if (value.N !== undefined) return value.N
  if (value.BOOL !== undefined) return String(value.BOOL)
  if (value.B !== undefined) return `{"$binary": ${JSON.stringify(value.B)}}`
  if (value.L) return `[${value.L.map(json).join(', ')}]`
  if (value.M) return `{${Object.entries(value.M).map(([k, v]) => `${JSON.stringify(k)}: ${json(v)}`).join(', ')}}`
  const set = value.SS?.map((v) => JSON.stringify(v)) ?? value.NS ?? value.BS?.map((v) => json({ B: v }))
  return set ? `{"$set": [${set.join(', ')}]}` : 'null'
}

const hex = (base64: string): string => `0x${Array.from(atob(base64), (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('')}`
const base64 = (text: string): string => btoa((text.slice(2).match(/../g) ?? []).map((h) => String.fromCharCode(Number.parseInt(h, 16))).join(''))

export function cellText(value: Attribute | undefined, type: string): string | null {
  if (!value || value.NULL) return null
  if (type === 'mixed') return json(value)
  if (value.S !== undefined) return value.S
  if (value.B !== undefined) return hex(value.B)
  if (value.SS) return JSON.stringify(value.SS)
  if (value.NS) return `[${value.NS.join(', ')}]`
  if (value.BS) return JSON.stringify(value.BS.map(hex))
  return json(value)
}

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i
const refuse = (cell: string, what: string, column: string): never => { throw new Error(`"${cell.slice(0, 60)}" is not ${what}, which ${column || 'this column'} holds.`) }

function fromJson(value: Json): Attribute {
  if (value === null) return { NULL: true }
  if (typeof value === 'string') return { S: value }
  if (typeof value === 'boolean') return { BOOL: value }
  if (typeof value === 'number' || isRaw(value)) return { N: isRaw(value) ? value.rawJSON : String(value) }
  if (Array.isArray(value)) return { L: value.map(fromJson) }
  const [first, second] = Object.entries(value)
  if (first && !second && first[0] === '$binary' && typeof first[1] === 'string') return { B: first[1] }
  if (first && !second && first[0] === '$set' && Array.isArray(first[1])) return setOf(first[1])
  return { M: Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fromJson(v)])) }
}

function setOf(items: Json[]): Attribute {
  const all = items.map(fromJson)
  if (!all.length) throw new Error('A set cannot be empty. Remove the value instead.')
  if (all.every((v) => v.S !== undefined)) return { SS: all.map((v) => v.S!) }
  if (all.every((v) => v.N !== undefined)) return { NS: all.map((v) => v.N!) }
  if (all.every((v) => v.B !== undefined)) return { BS: all.map((v) => v.B!) }
  throw new Error('A set holds either only texts or only numbers.')
}

const parsed = (cell: string): Json | undefined => { try { return readJson(cell) } catch { return undefined } }

/** The value that a cell stands for, in the type of its column. */
export function attributeOf(cell: string | null, type: string, column = ''): Attribute {
  if (cell === null) return { NULL: true }
  const t = cell.trim()
  switch (type) {
    case 'string': return { S: cell }
    case 'number': return NUMBER.test(t) ? { N: t.replace(/^\+/, '') } : refuse(cell, 'a number', column)
    case 'boolean': return /^(?:true|1)$/i.test(t) ? { BOOL: true } : /^(?:false|0)$/i.test(t) ? { BOOL: false } : refuse(cell, 'true or false', column)
    case 'binary': return /^0x(?:[\da-f]{2})*$/i.test(t) ? { B: base64(t) } : refuse(cell, 'a value in bytes such as 0x00ff', column)
    case 'string set': case 'number set': {
      const value = parsed(t)
      const set = Array.isArray(value) ? setOf(value) : refuse(cell, `a ${type} such as ${type === 'string set' ? '["a", "b"]' : '[1, 2]'}`, column)
      return (type === 'string set') === (set.SS !== undefined) ? set : refuse(cell, `a ${type}`, column)
    }
    case 'binary set': {
      const value = parsed(t)
      return Array.isArray(value) && value.length && value.every((v): v is string => typeof v === 'string' && /^0x(?:[\da-f]{2})*$/i.test(v)) ? { BS: value.map(base64) } : refuse(cell, 'a binary set such as ["0x00ff"]', column)
    }
    // Any item may hold a list where another has a map.
    case 'list': case 'map': { const value = parsed(t); return Array.isArray(value) || isObject(value) ? fromJson(value) : refuse(cell, type === 'list' ? 'a list such as [1, "a"]' : 'a map such as {"a": 1}', column) }
  }
  // Nothing says which type is meant, so what is no JSON is a text.
  const value = parsed(t)
  if (value !== undefined) return fromJson(value)
  if (type === 'mixed') throw new Error(`${column || 'This column'} holds values of several types, so write a text in double quotes, such as "Pune".`)
  return { S: cell }
}

const quote = (text: string): string => `'${text.replaceAll("'", "''")}'`
/** A value as it is written in PartiQL. DynamoDB takes no bytes in a statement, so those are sent beside it: see `lift`. */
export function partiql(value: Attribute): string {
  if (value.S !== undefined) return quote(value.S)
  if (value.N !== undefined) return value.N
  if (value.BOOL !== undefined) return String(value.BOOL)
  if (value.L) return `[${value.L.map(partiql).join(', ')}]`
  if (value.M) return `{${Object.entries(value.M).map(([k, v]) => `${quote(k)}: ${partiql(v)}`).join(', ')}}`
  if (value.SS) return `<<${value.SS.map(quote).join(', ')}>>`
  if (value.NS) return `<<${value.NS.join(', ')}>>`
  if (value.BS) return `<<${value.BS.map((b) => partiql({ B: b })).join(', ')}>>`
  if (value.B !== undefined) return `\`{{${value.B}}}\``
  return 'null'
}
/** For places that know the kind of a value and not its type. */
export const dynamoLiteral = (value: string | null, kind: ColumnKind): string =>
  partiql(attributeOf(value, ({ number: 'number', boolean: 'boolean', text: 'string', temporal: 'string' } as Record<string, string>)[kind] ?? 'null'))

/** Reads the value that starts at a token, and tells which token comes after it. */
function valueAt(text: string, tokens: Token[], at: number): { value: Attribute; next: number } | null {
  const t = tokens[at]
  if (!t) return null
  if (t.kind === 'string') return { value: { S: t.text.slice(1, -1).replaceAll("''", "'") }, next: at + 1 }
  const bytes = /^`\{\{\s*([\w+/=]*)\s*\}\}`$/.exec(t.text)
  if (bytes) return { value: { B: bytes[1]! }, next: at + 1 }
  if (t.kind === 'word' && /^(?:true|false|null)$/i.test(t.text)) return { value: /^null$/i.test(t.text) ? { NULL: true } : { BOOL: /^true$/i.test(t.text) }, next: at + 1 }
  // A number can be several tokens, such as -1e-5.
  const number = /^[+-]?\s*(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(text.slice(t.start, t.start + 300))?.[0]
  if (number) {
    let next = at
    while (tokens[next] && tokens[next]!.start < t.start + number.length) next++
    return { value: { N: number.replace(/^\+|\s/g, '') }, next }
  }
  const set = t.text === '<' && tokens[at + 1]?.text === '<'
  if (t.text !== '[' && t.text !== '{' && !set) return null
  const close = t.text === '[' ? ']' : t.text === '{' ? '}' : '>'
  const list: Attribute[] = []
  const map: Item = {}
  let i = at + (set ? 2 : 1)
  while (tokens[i] && tokens[i]!.text !== close) {
    let key = ''
    if (close === '}') {
      const named = tokens[i]!
      if (named.kind !== 'string' || tokens[i + 1]?.text !== ':') return null
      key = named.text.slice(1, -1).replaceAll("''", "'")
      i += 2
    }
    const inner = valueAt(text, tokens, i)
    if (!inner) return null
    if (close === '}') map[key] = inner.value
    else list.push(inner.value)
    i = inner.next
    if (tokens[i]?.text === ',') i++
    else if (tokens[i]?.text !== close) return null
  }
  if (!tokens[i]) return null
  if (!set) return { value: close === ']' ? { L: list } : { M: map }, next: i + 1 }
  if (tokens[i + 1]?.text !== '>') return null
  if (list.every((v) => v.S !== undefined)) return { value: { SS: list.map((v) => v.S!) }, next: i + 2 }
  if (list.every((v) => v.N !== undefined)) return { value: { NS: list.map((v) => v.N!) }, next: i + 2 }
  return list.every((v) => v.B !== undefined) ? { value: { BS: list.map((v) => v.B!) }, next: i + 2 } : null
}

const LONGEST = 8192
/**
 * A statement can have 8192 characters and no bytes, while an item can be much larger. So long values and those
 * with bytes are taken out of the statement and sent beside it.
 */
export function lift(sql: string): { statement: string; parameters: Attribute[] } {
  const statement = sql.trim().replace(/;$/, '')
  if (statement.length <= LONGEST && !/`\{\{/.test(statement)) return { statement, parameters: [] }
  const tokens = tokenize(statement, 'dynamo').filter((t) => t.kind !== 'comment')
  const parameters: Attribute[] = []
  let out = ''
  let copied = 0
  for (let i = 0; i < tokens.length;) {
    const before = tokens[i - 1]?.text.toUpperCase()
    // The outermost braces of an INSERT, and the list after IN, are not values themselves.
    const found = tokens[i]!.kind === 'string' && tokens[i + 1]?.text === ':' ? null : before === 'VALUE' || before === 'IN' ? null : valueAt(statement, tokens, i)
    if (!found) { i++; continue }
    const from = tokens[i]!.start
    const to = tokens[found.next - 1]!.end
    const written = statement.slice(from, to)
    if (written.length > 64 || written.includes('`')) {
      out += `${statement.slice(copied, from)}?`
      copied = to
      parameters.push(found.value)
    }
    i = found.next
  }
  return { statement: out + statement.slice(copied), parameters }
}

/* Reading scripts */

const OPERATION = /^([A-Z][a-z]+(?:[A-Z][a-z]+)+|Query|Scan)(?=\s*(?:\{|;|$))/
export class DynamoSyntaxError extends Error { constructor(message: string, readonly position: number) { super(message) } }

/** Where a JSON object ends, or the end of the text when it is not closed. */
function objectEnd(text: string, from: number): number {
  let depth = 0
  for (let i = from; i < text.length; i++) {
    if (text[i] === '"') { for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++ }
    else if (text[i] === '{') depth++
    else if (text[i] === '}' && !--depth) return i + 1
  }
  return text.length
}

const GAP = /^(?:\s+|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))*/
/** Skips spaces and comments. */
const after = (text: string, from: number): number => from + GAP.exec(text.slice(from))![0].length

/** An operation ends with its body, and everything else with a semicolon. */
export function splitDynamo(script: string): Statement[] {
  const out: Statement[] = []
  let at = 0
  while (at < script.length) {
    const own = after(script, at)
    if (own >= script.length) break
    if (script[own] === ';') { at = own + 1; continue }
    // A comment right before a statement belongs to it.
    const start = at + /^\s*/.exec(script.slice(at))![0].length
    const name = OPERATION.exec(script.slice(own))?.[0]
    let end: number
    if (name) {
      const body = own + name.length + /^\s*/.exec(script.slice(own + name.length))![0].length
      end = script[body] === '{' ? objectEnd(script, body) : own + name.length
      at = end
    } else {
      const tokens = tokenize(script, 'dynamo', own)
      const stop = tokens.findIndex((t) => t.kind === 'semicolon')
      const mine = (stop < 0 ? tokens : tokens.slice(0, stop)).filter((t) => t.kind !== 'comment')
      end = mine.at(-1)!.end
      at = stop < 0 ? script.length : tokens[stop]!.end
    }
    out.push({ sql: script.slice(start, end), start, end })
  }
  return out
}

/** The operation in a statement and what it takes, or null when it is PartiQL. */
export function parseOperation(sql: string): { name: string; body: string } | null {
  const own = after(sql, 0)
  const name = OPERATION.exec(sql.slice(own))?.[0]
  if (!name) return null
  const body = sql.slice(own + name.length).trim() || '{}'
  try { readJson(body) } catch (error) { throw new DynamoSyntaxError(`What comes after ${name} is not JSON. ${(error as Error).message}`, own + name.length + 1) }
  return { name, body }
}

const isRead = (name: string): boolean => /^(?:Get|BatchGet|TransactGet|Query$|Scan$|Describe|List)/.test(name)
export function judgeDynamo(sql: string): Judgement {
  const name = OPERATION.exec(sql.slice(after(sql, 0)))?.[0]
  if (name) {
    const effect = isRead(name) ? 'read' : /^(?:Put|Update|Delete|BatchWrite|TransactWrite)Items?$/.test(name) ? 'write' : /^(?:Create|Update|Delete|Restore|Tag|Untag)/.test(name) ? 'schema' : 'unknown'
    return { verb: name, effect, dangers: name === 'DeleteTable' ? ['It permanently deletes a table with every item in it.'] : name === 'DeleteBackup' ? ['It permanently deletes a backup.'] : [] }
  }
  const verb = tokenize(sql, 'dynamo').find((t) => t.kind !== 'comment')
  const word = verb?.kind === 'word' ? verb.text.toUpperCase() : ''
  return { verb: word, effect: word === 'SELECT' || word === 'EXISTS' ? 'read' : word === 'INSERT' || word === 'UPDATE' || word === 'DELETE' ? 'write' : /^(?:BEGIN|COMMIT|ROLLBACK)$/.test(word) ? 'transaction' : 'unknown', dangers: [] }
}

/** With something private, only what names its columns can be checked. */
export function dynamoPrivacyObjection(sql: string): string | null {
  const name = OPERATION.exec(sql.slice(after(sql, 0)))?.[0]
  return name && !/^(?:Describe|List)/.test(name) ? `Use SELECT with the names of the columns you need instead of ${name}, because the user keeps some of them private.` : null
}

/* Reading items */

const keysOf = (detail: TableDetail): string[] => detail.columns.filter((c) => c.primaryKey).map((c) => c.name)
const name = (text: string): string => quoteIdent(text, 'dynamo')
function find(detail: Pick<TableDetail, 'columns' | 'name'>, column: string): TableColumn {
  const found = detail.columns.find((c) => c.name === column)
  if (!found) throw new Error(`Column ${column} is not in ${detail.name}.`)
  return found
}

function condition({ column, op, value }: ColumnFilter, detail: TableDetail): string {
  const { type } = find(detail, column)
  const quoted = name(column)
  // A text that is typed into a column of several types is looked for as a text, unless it is a value of another type.
  const write = (text: string, as = type): string => partiql(attributeOf(text, as === 'mixed' ? 'null' : as, column))
  switch (op) {
    case 'is null': return `(${quoted} IS MISSING OR ${quoted} IS NULL)`
    case 'is not null': return `(${quoted} IS NOT MISSING AND ${quoted} IS NOT NULL)`
    case '!=': return `${quoted} <> ${write(value)}`
    case 'in': {
      const values = value.split(',').map((v) => v.trim()).filter(Boolean)
      if (!values.length) throw new Error(`Enter at least one value for ${column}, separated by commas.`)
      return `${quoted} IN [${values.map((v) => write(v)).join(', ')}]`
    }
    case 'contains': return `contains(${quoted}, ${write(value, type === 'number set' ? 'number' : type === 'list' || type === 'mixed' ? 'null' : 'string')})`
    case 'starts with': return `begins_with(${quoted}, ${quote(value)})`
    default: return `${quoted} ${op} ${write(value)}`
  }
}

/** Reads the items of a table. The server has no OFFSET, so pages are left to who runs it. */
export function browseDynamo(request: BrowseRequest, detail: TableDetail): string {
  const own = request.rawWhere.trim().replace(/;$/, '')
  // The newline keeps a comment at the end from swallowing what follows.
  const parts = [...request.filters.map((f) => condition(f, detail)), ...(own ? [`(${own}\n)`] : [])]
  let order = ''
  if (request.sort) {
    const { column, descending } = request.sort
    const [partition, sorted] = keysOf(detail)
    if (column !== sorted) throw new Error(sorted ? `DynamoDB keeps items sorted by ${sorted} for each ${partition!}, and cannot sort by ${column}.` : 'DynamoDB keeps the items of this table in no order that it can sort by.')
    if (!own && !request.filters.some((f) => f.column === partition && f.op === '=')) throw new Error(`DynamoDB sorts the items of one ${partition!} only. Filter first with ${partition!} = a value.`)
    order = ` ORDER BY ${name(column)} ${descending ? 'DESC' : 'ASC'}`
  }
  return `SELECT * FROM ${name(detail.name)}${parts.length ? ` WHERE ${parts.join(' AND ')}` : ''}${order}`
}
/** There is no count in PartiQL. Without a condition the table itself can count, and with one the keys are read. */
export const countDynamo = (request: BrowseRequest, detail: TableDetail): string =>
  !request.filters.length && !request.rawWhere.trim()
    ? `Scan { "TableName": ${JSON.stringify(detail.name)}, "Select": "COUNT" }`
    : browseDynamo({ ...request, sort: null }, detail).replace('SELECT *', () => `SELECT ${keysOf(detail).map(name).join(', ')}`)

/* Changing items */

const comparable = (column: TableColumn, value: Cell | undefined): value is string | null =>
  value !== undefined && !isClipped(value) && (value === null || (/^(?:string|number|boolean|mixed)$/.test(column.type) && value.length <= 1000))

const itemText = (values: [string, string | null][], detail: Pick<TableDetail, 'columns' | 'name'>): string =>
  `{${values.flatMap(([n, v]) => (v === null ? [] : [`${quote(n)}: ${partiql(attributeOf(v, find(detail, n).type, n))}`])).join(', ')}}`

/** An item that changed or went away in the meantime does not meet the condition. */
export function changeDynamo(change: RowChange, detail: TableDetail): string {
  const table = name(detail.name)
  if (change.type === 'insert') return `INSERT INTO ${table} VALUE ${itemText(Object.entries(change.values), detail)}`
  if (!detail.rowKey.length) throw new Error(`The items of ${detail.name} cannot be edited here.`)
  const where = detail.rowKey.map((key) => {
    const value = change.key[key]
    if (value === undefined) throw new Error(`The key column ${key} is missing.`)
    return `${name(key)} = ${partiql(attributeOf(value, find(detail, key).type, key))}`
  })
  if (change.type === 'delete') return `DELETE FROM ${table} WHERE ${where.join(' AND ')}`
  const names = Object.keys(change.set)
  if (!names.length) throw new Error('There is nothing to update.')
  const key = names.find((n) => detail.rowKey.includes(n))
  if (key) throw new Error(`${key} is part of the key, which cannot change. Duplicate the item and delete this one.`)
  for (const n of names) {
    const was = change.before[n]
    if (!comparable(find(detail, n), was)) continue
    where.push(was === null ? `(${name(n)} IS MISSING OR ${name(n)} IS NULL)` : `${name(n)} = ${partiql(attributeOf(was, find(detail, n).type, n))}`)
  }
  const steps = names.map((n) => (change.set[n] === null ? `REMOVE ${name(n)}` : `SET ${name(n)} = ${partiql(attributeOf(change.set[n]!, find(detail, n).type, n))}`))
  return `UPDATE ${table} ${steps.join(' ')} WHERE ${where.join(' AND ')}`
}

/** One row of a file. A gap is left out, and a key that the file does not have is made up. */
export const rowDynamo = (row: (string | null)[], columns: string[], detail: Pick<TableDetail, 'columns' | 'name'>): string =>
  `INSERT INTO ${name(detail.name)} VALUE ${itemText([...detail.columns.filter((c) => c.autoIncrement && !columns.includes(c.name)).map((c): [string, string] => [c.name, crypto.randomUUID()]), ...columns.map((n, i): [string, string | null] => [n, row[i] ?? null])], detail)}`

const KEY_TYPE: Record<string, string> = { string: 'S', number: 'N', binary: 'B' }
/** Only the key of a table is declared. Every item brings its own other columns. */
export function createDynamo(table: string, keys: { name: string; type: string }[]): string {
  return `CreateTable ${JSON.stringify({
    TableName: table, BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: keys.map((k) => ({ AttributeName: k.name, AttributeType: KEY_TYPE[k.type] ?? 'S' })),
    KeySchema: keys.map((k, i) => ({ AttributeName: k.name, KeyType: i ? 'RANGE' : 'HASH' })),
  }, null, 2)}`
}
export const dropDynamo = (table: string): string => `DeleteTable { "TableName": ${JSON.stringify(table)} }`

/* Connecting */

/** The names in the order they were asked for, or null for all. */
export function selectedNames(sql: string): string[] | null {
  const tokens = tokenize(sql, 'dynamo').filter((t) => t.kind !== 'comment')
  const from = tokens.findIndex((t) => t.kind === 'word' && /^FROM$/i.test(t.text))
  const names: string[] = []
  const list = tokens.slice(1, Math.max(from, 1))
  if (list.some((t) => t.text === '*')) return null
  for (const [i, t] of list.entries()) {
    if ((t.kind !== 'word' && t.kind !== 'ident') || list[i + 1]?.text === '.') continue
    // The server calls a part of a list "l[1]".
    const part = list[i + 1]?.text === '[' ? list.slice(i + 1).findIndex((x) => x.text === ']') : -1
    if (part < 0 || list[i + part + 2]?.text !== '.') names.push(plain(t.text) + (part < 0 ? '' : list.slice(i + 1, i + part + 2).map((x) => x.text).join('')))
  }
  return names
}
const plain = (text: string): string => (text.startsWith('"') ? text.slice(1, -1).replaceAll('""', '"') : text)
/** The table that a statement is about. */
export function tableIn(sql: string): string | null {
  const tokens = tokenize(sql, 'dynamo').filter((t) => t.kind !== 'comment')
  const at = tokens.findIndex((t) => t.kind === 'word' && /^(?:FROM|INTO|UPDATE)$/i.test(t.text))
  const found = tokens[at + 1]
  return at >= 0 && found && (found.kind === 'word' || found.kind === 'ident') ? plain(found.text) : null
}

export interface DynamoOptions { profile?: string; region?: string }
/** What else a connection needs, written as profile=name&region=ap-south-1. */
export function dynamoOptions(text: string): DynamoOptions {
  const out: DynamoOptions = {}
  for (const [key, value] of new URLSearchParams(text)) {
    if (key !== 'profile' && key !== 'region') throw new Error(`${key} is not a setting of a DynamoDB connection. There are profile and region.`)
    // Both end up in the arguments of a program, or in a signature.
    if (value.trim() && !(key === 'region' ? /^[a-z\d-]{1,40}$/i : /^[^-\s\p{Cc}][^\p{Cc}]{0,100}$/u).test(value.trim())) throw new Error(`"${value}" is not the name of a ${key}.`)
    if (value.trim()) out[key] = value.trim()
  }
  return out
}
export const writeDynamoOptions = ({ profile, region }: DynamoOptions): string => new URLSearchParams({ ...(profile ? { profile } : {}), ...(region ? { region } : {}) }).toString()

/** The name of a region of AWS, such as ap-south-1, or null when it is the address of a server. */
export const regionOf = (host: string): string | null => /^(?:dynamodb\.)?((?:[a-z]{2,3})(?:-[a-z]+)+-\d+)(?:\.amazonaws\.com(?:\.cn)?)?$/i.exec(host.trim())?.[1]?.toLowerCase() ?? null
/** What the one place of tables is called, as DynamoDB has no databases. */
export const dynamoPlace = (host: string): string => regionOf(host) ?? 'tables'
