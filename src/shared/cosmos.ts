/**
 * Azure Cosmos DB is asked in its own SQL, which only reads. A container is named after FROM, and stands in for a table:
 *   SELECT * FROM orders c WHERE c.total > 100
 * For what its SQL has no words for, there are a few here, which Storelight carries out with the other requests of the server:
 *   INSERT INTO orders {"id": "1", "customer": "Asha"}         also UPSERT INTO, and several items in [ ]
 *   UPDATE orders c SET c.total = 5, c.note = "x" REMOVE c.old WHERE c.id = "1"
 *   DELETE FROM orders c WHERE c.total = 0
 *   CREATE CONTAINER orders PARTITION KEY ("/customer") THROUGHPUT 400
 */
import { tokenize, type Judgement, type Token } from './sql'
import { isClipped, type BrowseRequest, type ColumnFilter, type ColumnKind, type RowChange, type TableColumn, type TableDetail } from './types'

/* Values */

export type CosmosValue = string | number | boolean | null | CosmosValue[] | CosmosItem
export interface CosmosItem { [name: string]: CosmosValue }
export const ETAG = '_etag'
/** What the server keeps with each item and nobody asks for. */
export const COSMOS_INNER = new Set(['_rid', '_self', '_attachments'])
export const COSMOS_TYPES = ['string', 'number', 'boolean', 'object', 'array']

export const cosmosType = (value: CosmosValue | undefined): string => (value === undefined || value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value)
export const cosmosKind = (type: string): ColumnKind => ({ string: 'text', number: 'number', boolean: 'boolean', object: 'json', array: 'json' } as Record<string, ColumnKind>)[type] ?? 'other'
export const cosmosColumn = (name: string, type: string, extra: Partial<TableColumn> = {}): TableColumn =>
  ({ name, type, kind: cosmosKind(type), nullable: true, default: null, primaryKey: false, generated: false, autoIncrement: false, comment: '', ...extra })
export const cosmosCell = (value: CosmosValue | undefined, type: string): string | null =>
  value === undefined || value === null ? null : typeof value === 'string' && type !== 'mixed' ? value : JSON.stringify(value)

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i
const refuse = (cell: string, what: string, column: string): never => { throw new Error(`"${cell.slice(0, 60)}" is not ${what}, which ${column || 'this column'} holds.`) }
/** The value that a cell stands for, in the type of its column. */
export function cosmosValue(cell: string | null, type: string, column = ''): CosmosValue {
  if (cell === null) return null
  const t = cell.trim()
  if (type === 'string') return cell
  if (type === 'number') return NUMBER.test(t) ? Number(t) : refuse(cell, 'a number', column)
  if (type === 'boolean') return /^(?:true|1)$/i.test(t) ? true : /^(?:false|0)$/i.test(t) ? false : refuse(cell, 'true or false', column)
  let value: CosmosValue | undefined
  try { value = JSON.parse(t) as CosmosValue } catch { /* Said below. */ }
  // Any item may hold a list where another has an object.
  if (type === 'array' || type === 'object') return typeof value === 'object' && value !== null ? value : refuse(cell, type === 'array' ? 'a list such as [1, "a"]' : 'an object such as {"a": 1}', column)
  if (value !== undefined) return value
  if (type === 'mixed') throw new Error(`${column || 'This column'} holds values of several types, so write a text in double quotes, such as "Pune".`)
  return cell
}
export const cosmosLiteral = (value: string | null, kind: ColumnKind): string =>
  JSON.stringify(cosmosValue(value, ({ number: 'number', boolean: 'boolean', text: 'string', temporal: 'string' } as Record<string, string>)[kind] ?? 'null'))

/* Names */

const RESERVED = /^(?:and|array|as|asc|between|by|case|cast|convert|cross|desc|distinct|else|end|escape|exists|false|for|from|group|having|in|inner|insert|into|is|join|left|like|limit|not|null|offset|on|or|order|outer|over|remove|right|select|set|then|top|true|udf|undefined|update|value|when|where|with)$/i
const isPlain = (name: string): boolean => /^[A-Za-z_]\w*$/.test(name) && !RESERVED.test(name)
/** A container as it is written after FROM. The server itself takes no quotes there, so they are taken away before it is asked. */
export const cosmosName = (name: string): string => (isPlain(name) ? name : JSON.stringify(name))
/** A field of an item, with what stands for the item before it. */
export const cosmosField = (path: string[]): string => `c${path.map((p) => (isPlain(p) ? `.${p}` : `[${JSON.stringify(p)}]`)).join('')}`

/* Reading statements */

export class CosmosSyntaxError extends Error { constructor(message: string, readonly position: number) { super(message) } }
export interface NewContainer { name: string; paths: string[]; throughput?: number; autoscale?: number; ttl?: number; unique?: string[][]; indexing?: object }
export type CosmosCommand =
  | { type: 'query'; container: string | null; sql: string; moved: { from: number; by: number } }
  | { type: 'insert'; container: string; upsert: boolean; items: CosmosItem[] }
  | { type: 'change'; container: string; alias: string; where: string; whereAt: number; set: { path: string[]; value: CosmosValue }[]; remove: string[][]; deletes: boolean }
  | { type: 'create'; container: NewContainer } | { type: 'drop'; name: string } | { type: 'createDatabase'; name: string } | { type: 'dropDatabase'; name: string }

const textOf = (t: Token): string => {
  if (t.kind !== 'string') return t.text
  if (t.text.startsWith('"')) try { return JSON.parse(t.text) as string } catch { /* Read as below. */ }
  return t.text.slice(1, -1).replace(/\\(.)/g, '$1')
}

class Words {
  readonly tokens: Token[]
  /** How many brackets of any kind are open before each token. */
  readonly depths: number[] = []
  at = 0
  constructor(readonly sql: string) {
    this.tokens = tokenize(sql, 'cosmos').filter((t) => t.kind !== 'comment' && t.kind !== 'semicolon')
    let depth = 0
    for (const t of this.tokens) {
      if (/^[)\]}]$/.test(t.text)) depth--
      this.depths.push(depth)
      if (/^[([{]$/.test(t.text)) depth++
    }
  }
  is(word: string, i = this.at): boolean { const t = this.tokens[i]; return t?.kind === 'word' && t.text.toUpperCase() === word }
  take(word: string): boolean { const found = this.is(word); if (found) this.at++; return found }
  fail(what: string): never { throw new CosmosSyntaxError(what, this.tokens[this.at]?.start ?? this.sql.length) }
  name(what: string): string {
    const t = this.tokens[this.at]
    if (t?.kind !== 'word' && t?.kind !== 'string') this.fail(`Write the name of ${what} here.`)
    this.at++
    return textOf(t!)
  }
  number(): number { const n = Number(this.tokens[this.at]?.text); if (!Number.isInteger(n)) this.fail('Write a whole number here.'); this.at++; return n }
  /** The next place outside of any bracket with one of these words or signs, or the end. */
  until(stop: RegExp): number {
    const { depths, tokens } = this
    let i = this.at
    while (i < tokens.length && !(depths[i] === 0 && tokens[i]!.kind !== 'string' && stop.test(tokens[i]!.text))) i++
    return i
  }
  json(stop: RegExp): CosmosValue {
    const end = this.until(stop)
    const from = this.tokens[this.at]
    if (!from || end === this.at) this.fail('Write a value here.')
    const only = end === this.at + 1 && from!.text.startsWith("'") ? textOf(from!) : undefined
    try {
      const value = only ?? (JSON.parse(this.sql.slice(from!.start, this.tokens[end - 1]!.end)) as CosmosValue)
      this.at = end
      return value
    } catch (error) { return this.fail(`This has to be JSON. ${(error as Error).message}`) }
  }
  /** c.address.city, c["address"].city or address.city, with `alias` left out. */
  path(alias: string): string[] {
    const path = [this.name('a field')]
    for (;;) {
      const sign = this.tokens[this.at]?.text
      if (sign === '.') { this.at++; path.push(this.name('a field')) } else if (sign === '[') {
        const inner = this.tokens[this.at + 1]
        if (!inner || this.tokens[this.at + 2]?.text !== ']') this.fail('Write the name of a field or a number in the brackets.')
        path.push(textOf(inner!))
        this.at += 3
      } else break
    }
    if (path.length > 1 && path[0] === alias) path.shift()
    return path
  }
  done(): void { if (this.at < this.tokens.length) this.fail(`"${this.tokens[this.at]!.text.slice(0, 40)}" does not belong here.`) }
}

export function parseCosmos(sql: string): CosmosCommand {
  const w = new Words(sql)
  if (w.is('INSERT') || w.is('UPSERT')) {
    const upsert = w.is('UPSERT')
    w.at++
    if (!w.take('INTO')) w.fail('Write INTO and the name of a container here.')
    const container = w.name('a container')
    w.take('VALUE')
    const value = w.json(/^$/)
    const items = Array.isArray(value) ? value : [value]
    if (!items.length || items.some((i) => cosmosType(i) !== 'object')) throw new CosmosSyntaxError('An item is an object, such as {"id": "1"}.', 0)
    return { type: 'insert', container, upsert, items: items as CosmosItem[] }
  }
  if (w.is('UPDATE') || w.is('DELETE')) {
    const deletes = w.is('DELETE')
    w.at++
    if (deletes && !w.take('FROM')) w.fail('Write FROM and the name of a container here.')
    const container = w.name('a container')
    w.take('AS')
    const named = w.tokens[w.at]
    const alias = named?.kind === 'word' && !/^(?:SET|REMOVE|WHERE)$/i.test(named.text) ? w.name('the item') : isPlain(container) ? container : 'c'
    const set: { path: string[]; value: CosmosValue }[] = []
    const remove: string[][] = []
    while (!deletes && (w.is('SET') || w.is('REMOVE'))) {
      const sets = w.is('SET')
      do {
        w.at++
        const path = w.path(alias)
        if (sets) {
          if (w.tokens[w.at]?.text !== '=') w.fail('Write = and a value here.')
          w.at++
          set.push({ path, value: w.json(/^(?:,|SET|REMOVE|WHERE)$/i) })
        } else remove.push(path)
      } while (w.tokens[w.at]?.text === ',')
    }
    if (!deletes && !set.length && !remove.length) w.fail('Write SET or REMOVE and the fields to change here.')
    let where = ''
    let whereAt = 0
    if (w.take('WHERE')) {
      if (!w.tokens[w.at]) w.fail('Write a condition here.')
      whereAt = w.tokens[w.at]!.start
      where = sql.slice(whereAt, w.tokens.at(-1)!.end)
      w.at = w.tokens.length
    }
    w.done()
    return { type: 'change', container, alias, where, whereAt, set, remove, deletes }
  }
  if (w.is('DROP')) {
    w.at++
    const database = w.is('DATABASE')
    if (!database && !w.is('CONTAINER')) w.fail('Write CONTAINER or DATABASE here.')
    w.at++
    const name = w.name(database ? 'a database' : 'a container')
    w.done()
    return { type: database ? 'dropDatabase' : 'drop', name }
  }
  if (w.is('CREATE')) {
    w.at++
    if (w.take('DATABASE')) { const name = w.name('a database'); w.done(); return { type: 'createDatabase', name } }
    if (!w.take('CONTAINER')) w.fail('Write CONTAINER or DATABASE here.')
    return { type: 'create', container: newContainer(w) }
  }
  if (!w.is('SELECT')) throw new CosmosSyntaxError('Write SELECT, INSERT INTO, UPSERT INTO, UPDATE, DELETE FROM, or CREATE or DROP with CONTAINER or DATABASE.', w.tokens[0]?.start ?? 0)
  return query(sql, w)
}

function newContainer(w: Words): NewContainer {
  const out: NewContainer = { name: w.name('a container'), paths: [] }
  while (w.at < w.tokens.length) {
    if (w.take('PARTITION')) {
      if (!w.take('KEY') || w.tokens[w.at]?.text !== '(') w.fail('Write KEY and the paths in brackets here, such as ("/customer").')
      do { w.at++; out.paths.push(w.name('a path').replace(/^(?!\/)/, '/')) } while (w.tokens[w.at]?.text === ',')
      if (w.tokens[w.at]?.text !== ')') w.fail('Close the bracket here.')
      w.at++
    } else if (w.take('THROUGHPUT')) out.throughput = w.number()
    else if (w.take('AUTOSCALE')) out.autoscale = w.number()
    else if (w.take('TTL')) { const minus = w.tokens[w.at]?.text === '-'; if (minus) w.at++; out.ttl = w.number() * (minus ? -1 : 1) }
    else if (w.take('UNIQUE')) out.unique = w.json(/^(?:PARTITION|THROUGHPUT|AUTOSCALE|TTL|INDEXING)$/i) as string[][]
    else if (w.take('INDEXING')) out.indexing = w.json(/^(?:PARTITION|THROUGHPUT|AUTOSCALE|TTL|UNIQUE)$/i) as object
    else w.done()
  }
  if (!out.paths.length) w.fail('Write PARTITION KEY and its path here, such as PARTITION KEY ("/customer").')
  if (out.paths.length > 3) throw new CosmosSyntaxError('A partition key has at most 3 parts.', 0)
  return out
}

/** Finds the container after FROM, and takes the quotes away that the server does not know. */
function query(sql: string, w: Words): CosmosCommand {
  const own = sql.replace(/[;\s]+$/, '')
  const from = w.tokens.findIndex((_t, i) => w.depths[i] === 0 && w.is('FROM', i))
  // FROM t IN orders.tags
  const at = from < 0 ? -1 : w.is('IN', from + 2) ? from + 3 : from + 1
  const name = w.tokens[at]
  if (!name || (name.kind !== 'word' && name.kind !== 'string')) return { type: 'query', container: null, sql: own, moved: { from: own.length, by: 0 } }
  const container = textOf(name)
  if (name.kind === 'word') return { type: 'query', container, sql: own, moved: { from: own.length, by: 0 } }
  const after = w.tokens[at + 1]
  const alias = at === from + 1 && after?.kind === 'word' && !RESERVED.test(after.text) ? '' : w.is('AS', at + 1) ? null : 'c'
  // With a name of its own for the item, the name of the container is not needed at all.
  const until = alias === null ? w.tokens[at + 2]?.start ?? name.end : alias === '' ? after!.start : name.end
  const put = alias || ''
  return { type: 'query', container, sql: own.slice(0, name.start) + put + own.slice(until), moved: { from: name.start + put.length, by: until - name.start - put.length } }
}

export function judgeCosmos(sql: string): Judgement {
  const words = tokenize(sql, 'cosmos').filter((t) => t.kind !== 'comment')
  const verb = words[0]?.kind === 'word' ? words[0].text.toUpperCase() : ''
  if (verb === 'SELECT') return { verb, effect: 'read', dangers: [] }
  if (/^(?:INSERT|UPSERT|UPDATE|DELETE)$/.test(verb)) {
    const all = (verb === 'UPDATE' || verb === 'DELETE') && !words.some((t) => t.kind === 'word' && /^WHERE$/i.test(t.text))
    return { verb, effect: 'write', dangers: all ? [verb === 'DELETE' ? 'It has no WHERE, so it deletes every item.' : 'It has no WHERE, so it changes every item.'] : [] }
  }
  if (verb === 'CREATE' || verb === 'DROP') return { verb, effect: 'schema', dangers: verb === 'DROP' ? [/^DATABASE$/i.test(words[1]?.text ?? '') ? 'It permanently deletes a database with every container in it.' : 'It permanently deletes a container with every item in it.'] : [] }
  return { verb, effect: 'unknown', dangers: [] }
}

/* Reading and changing items */

const find = (detail: Pick<TableDetail, 'columns' | 'name'>, column: string): TableColumn => {
  const found = detail.columns.find((c) => c.name === column)
  if (!found) throw new Error(`Column ${column} is not in ${detail.name}.`)
  return found
}
/** A partition key inside another field has a column of its own, whose name is its path. */
export const cosmosPath = (column: TableColumn): string[] => (column.generated && column.primaryKey ? column.name.split('.') : [column.name])

function condition({ column, op, value }: ColumnFilter, detail: TableDetail): string {
  const col = find(detail, column)
  const field = cosmosField(cosmosPath(col))
  const write = (text: string): string => JSON.stringify(cosmosValue(text, col.type === 'mixed' ? 'null' : col.type, column))
  switch (op) {
    case 'is null': return `(NOT IS_DEFINED(${field}) OR IS_NULL(${field}))`
    case 'is not null': return `(IS_DEFINED(${field}) AND NOT IS_NULL(${field}))`
    case 'in': {
      const values = value.split(',').map((v) => v.trim()).filter(Boolean)
      if (!values.length) throw new Error(`Enter at least one value for ${column}, separated by commas.`)
      return `${field} IN (${values.map(write).join(', ')})`
    }
    case 'contains': return col.type === 'array' ? `ARRAY_CONTAINS(${field}, ${JSON.stringify(cosmosValue(value, 'null'))})` : `CONTAINS(${col.type === 'string' ? field : `ToString(${field})`}, ${JSON.stringify(value)}, true)`
    case 'starts with': return `STARTSWITH(${col.type === 'string' ? field : `ToString(${field})`}, ${JSON.stringify(value)}, true)`
    default: return `${field} ${op} ${write(value)}`
  }
}
function whereCosmos(request: BrowseRequest, detail: TableDetail): string {
  const own = request.rawWhere.trim().replace(/;$/, '')
  // The newline keeps a comment at the end from swallowing what follows.
  const parts = [...request.filters.map((f) => condition(f, detail)), ...(own ? [`(${own}\n)`] : [])]
  return parts.length ? ` WHERE ${parts.join(' AND ')}` : ''
}
const from = (detail: Pick<TableDetail, 'name'>): string => `FROM ${cosmosName(detail.name)} c`

export function browseCosmos(request: BrowseRequest, detail: TableDetail, paged: boolean): string {
  const order = request.sort ? ` ORDER BY ${cosmosField(cosmosPath(find(detail, request.sort.column)))}${request.sort.descending ? ' DESC' : ''}` : ''
  return `SELECT * ${from(detail)}${whereCosmos(request, detail)}${order}${paged ? ` OFFSET ${Math.trunc(request.offset)} LIMIT ${Math.trunc(request.limit)}` : ''}`
}
export const countCosmos = (request: BrowseRequest, detail: TableDetail): string => `SELECT VALUE COUNT(1) ${from(detail)}${whereCosmos(request, detail)}`

function itemText(values: [string, string | null][], detail: Pick<TableDetail, 'columns' | 'name'>): string {
  const item: CosmosItem = {}
  for (const [name, cell] of values) {
    const column = find(detail, name)
    if (column.generated || cell === null) continue
    item[name] = name === 'id' ? cell : cosmosValue(cell, column.type, name)
  }
  return JSON.stringify(item)
}

/** An item that was changed in the meantime has another mark, and is then not found. */
export function changeCosmos(change: RowChange, detail: TableDetail): string {
  const name = cosmosName(detail.name)
  if (change.type === 'insert') return `INSERT INTO ${name} ${itemText(Object.entries(change.values), detail)}`
  if (!detail.rowKey.length) throw new Error(`The items of ${detail.name} cannot be edited here.`)
  const where = detail.rowKey.map((key) => {
    const value = change.key[key]
    if (value === undefined) throw new Error(`The key column ${key} is missing.`)
    const column = find(detail, key)
    const field = cosmosField(cosmosPath(column))
    return value === null ? `(NOT IS_DEFINED(${field}) OR IS_NULL(${field}))` : `${field} = ${JSON.stringify(cosmosValue(value, column.type, key))}`
  }).join(' AND ')
  if (change.type === 'delete') return `DELETE ${from(detail)} WHERE ${where}`
  const names = Object.keys(change.set)
  if (!names.length) throw new Error('There is nothing to update.')
  const key = names.find((n) => detail.rowKey.includes(n))
  if (key) throw new Error(`${key} says where the item is kept, which cannot change. Duplicate the item and delete this one.`)
  return `UPDATE ${name} c SET ${names.map((n) => {
    const cell = change.set[n]!
    if (isClipped(cell)) throw new Error(`${n} is too long to be edited here.`)
    return `${cosmosField([n])} = ${JSON.stringify(cosmosValue(cell, find(detail, n).type, n))}`
  }).join(', ')} WHERE ${where}`
}

/** One row of a file. A gap is left out, and an id that the file does not have is made up. */
export const rowCosmos = (row: (string | null)[], columns: string[], detail: Pick<TableDetail, 'columns' | 'name'>): string => itemText(columns.map((n, i): [string, string | null] => [n, row[i] ?? null]), detail)
export const insertCosmos = (items: string[], detail: Pick<TableDetail, 'name'>): string => `INSERT INTO ${cosmosName(detail.name)} ${items.length === 1 ? items[0]! : `[\n${items.join(',\n')}\n]`}`

export function createCosmos({ name, paths, throughput, autoscale, ttl, unique, indexing }: NewContainer): string {
  const more = [
    ...(throughput ? [`THROUGHPUT ${throughput}`] : []), ...(autoscale ? [`AUTOSCALE ${autoscale}`] : []), ...(ttl === undefined ? [] : [`TTL ${ttl}`]),
    ...(unique?.length ? [`UNIQUE ${JSON.stringify(unique)}`] : []), ...(indexing ? [`INDEXING ${JSON.stringify(indexing, null, 2)}`] : []),
  ]
  return [`CREATE CONTAINER ${cosmosName(name)} PARTITION KEY (${paths.map((p) => JSON.stringify(p.replace(/^(?!\/)/, '/'))).join(', ')})`, ...more].join('\n')
}
export const dropCosmos = (name: string): string => `DROP CONTAINER ${cosmosName(name)}`

/* Connecting */

export const isCosmos = (host: string): boolean => /\.documents\.azure\.(?:com|cn|us)$/i.test(host.trim())
/** The key of the emulator, which Microsoft publishes and is the same everywhere. */
export const EMULATOR_KEY = 'C2y6yDjf5/R+ob0N8A7Cgv30VRDJIWEHLM+4QDU5DE2nQ9nDuVTqobD4b8mGGyPMbIZnqyMsEcaGQy67XIw/Jw=='
