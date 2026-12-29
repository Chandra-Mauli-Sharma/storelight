/**
 * MongoDB commands in the notation of its own shell, such as db.orders.find({ total: { $gt: 5 } }).
 * They are read by the small parser here and never run as JavaScript.
 */
import type { Statement, StatementEffect } from './sql'
import { isClipped, type BrowseRequest, type Cell, type ColumnFilter, type ColumnKind, type FindRequest, type RowChange, type TableColumn, type TableDetail } from './types'

export type MongoValue =
  | { t: 'object'; entries: [string, MongoValue][] }
  | { t: 'array'; items: MongoValue[] }
  | { t: 'string'; value: string }
  /** As it was written. A number with a point or an exponent is a double, even when it is whole. */
  | { t: 'number'; text: string }
  | { t: 'boolean'; value: boolean }
  | { t: 'null' }
  | { t: 'regex'; source: string; flags: string }
  | { t: 'call'; name: string; args: MongoValue[]; at: number }

export interface MongoCall { name: string; args: MongoValue[]; at: number }
export type MongoCommand =
  | { type: 'show'; what: string }
  | { type: 'use'; database: string }
  /** `collection` is null for the methods of a database. */
  | { type: 'call'; database: string | null; collection: string | null; calls: MongoCall[] }

export class MongoSyntaxError extends Error {
  constructor(message: string, readonly position: number) { super(message) }
}

const NAME = /[\p{L}\p{N}_$]/u
const VALUES = new Set([
  'ObjectId', 'ISODate', 'Date', 'NumberInt', 'NumberLong', 'NumberDecimal', 'Int32', 'Long', 'Double', 'Decimal128', 'UUID', 'BinData', 'Timestamp', 'MinKey', 'MaxKey', 'String', 'Boolean', 'Object', 'Array', 'RegExp', 'Code', 'EJSON',
])

export class Reader {
  at = 0
  constructor(readonly text: string) {}

  /** What a name in the place of a value stands for, in a language that knows more than the shell of MongoDB. */
  protected known(_name: string, _at: number, _depth: number): MongoValue | null { return null }

  fail(message: string, at = this.at): never { throw new MongoSyntaxError(message, Math.min(at, this.text.length)) }

  space(): void {
    for (;;) {
      const c = this.text[this.at]
      if (c !== undefined && /\s/.test(c)) this.at++
      else if (c === '/' && this.text[this.at + 1] === '/') {
        const end = this.text.indexOf('\n', this.at)
        this.at = end < 0 ? this.text.length : end
      } else if (c === '/' && this.text[this.at + 1] === '*') {
        const end = this.text.indexOf('*/', this.at + 2)
        this.at = end < 0 ? this.text.length : end + 2
      } else return
    }
  }
  peek(): string { this.space(); return this.text[this.at] ?? '' }
  take(c: string): boolean {
    if (this.peek() !== c) return false
    this.at++
    return true
  }
  need(c: string, where: string): void { if (!this.take(c)) this.fail(`Expected ${c} ${where}.`) }
  word(): string {
    this.space()
    const start = this.at
    while (this.at < this.text.length && NAME.test(this.text[this.at]!)) this.at++
    return this.text.slice(start, this.at)
  }

  string(): string {
    const start = this.at
    const quote = this.text[this.at++]!
    let out = ''
    for (;;) {
      const c = this.text[this.at++]
      if (c === undefined || (c === '\n' && quote !== '`')) this.fail('This text has no closing quote.', start)
      if (c === quote) return out
      if (quote === '`' && c === '$' && this.text[this.at] === '{') this.fail('${…} is not supported here.', this.at - 1)
      if (c !== '\\') { out += c; continue }
      const e = this.text[this.at++] ?? ''
      const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0', '\n': '' }
      if (e === 'u' || e === 'x') {
        const hex = (e === 'u' ? /^(?:[0-9a-f]{4}|\{[0-9a-f]{1,6}\})/i : /^[0-9a-f]{2}/i).exec(this.text.slice(this.at, this.at + 10))?.[0]
        const code = hex ? Number.parseInt(hex.replace(/[{}]/g, ''), 16) : Number.NaN
        if (!hex || code > 0x10ffff) this.fail('This is not a valid escape.', this.at - 2)
        out += hex.length === 4 || hex.length === 2 ? String.fromCharCode(code) : String.fromCodePoint(code)
        this.at += hex.length
      } else out += simple[e] ?? e
    }
  }

  regex(): MongoValue {
    const start = this.at++
    let inClass = false
    for (;;) {
      const c = this.text[this.at++]
      if (c === undefined || c === '\n') this.fail('This pattern has no closing slash.', start)
      if (c === '\\') this.at++
      else if (c === '[') inClass = true
      else if (c === ']') inClass = false
      else if (c === '/' && !inClass) break
    }
    const source = this.text.slice(start + 1, this.at - 1)
    const flags = /^[a-z]*/i.exec(this.text.slice(this.at))![0]
    this.at += flags.length
    return { t: 'regex', source, flags }
  }

  value(depth = 0): MongoValue {
    if (depth > 250) this.fail('This is nested too deeply.')
    const c = this.peek()
    const at = this.at
    if (c === '{') {
      this.at++
      const entries: [string, MongoValue][] = []
      const seen = new Set<string>()
      while (!this.take('}')) {
        const start = this.at
        const next = this.peek()
        const quoted = next === '"' || next === "'" || next === '`'
        const key = quoted ? this.string() : this.word()
        if (!key && !quoted) this.fail(next ? `Expected a field name, not ${next}` : 'This { has no closing }.', next ? this.at : at)
        if (seen.has(key)) this.fail(`The field ${key} is here twice.`, start)
        seen.add(key)
        this.need(':', `after the field ${key}`)
        entries.push([key, this.value(depth + 1)])
        if (!this.take(',') && this.peek() !== '}') this.fail(this.peek() ? 'Expected a comma or } here.' : 'This { has no closing }.', this.peek() ? this.at : at)
      }
      return { t: 'object', entries }
    }
    if (c === '[') {
      this.at++
      const items: MongoValue[] = []
      while (!this.take(']')) {
        items.push(this.value(depth + 1))
        if (!this.take(',') && this.peek() !== ']') this.fail(this.peek() ? 'Expected a comma or ] here.' : 'This [ has no closing ].', this.peek() ? this.at : at)
      }
      return { t: 'array', items }
    }
    if (c === '"' || c === "'" || c === '`') return { t: 'string', value: this.string() }
    if (c === '/') return this.regex()
    const number = /^[+-]?(?:\d+\.?\d*(?:e[+-]?\d+)?|\.\d+(?:e[+-]?\d+)?|Infinity\b|NaN\b)/i.exec(this.text.slice(this.at, this.at + 400))
    if (number && !(/^[a-z]/i.test(number[0]) && !/^(?:Infinity|NaN)$/.test(number[0]))) {
      this.at += number[0].length
      if (NAME.test(this.text[this.at] ?? '')) this.fail('This is not a valid number.', at)
      return { t: 'number', text: number[0].replace(/^\+/, '') }
    }
    let name = this.word()
    if (name === 'true' || name === 'false') return { t: 'boolean', value: name === 'true' }
    if (name === 'null' || name === 'undefined') return { t: 'null' }
    if (name === 'new') name = this.word()
    if (!name) this.fail(c ? `${c} does not belong here.` : 'Something is missing here.', at)
    const own = this.known(name, at, depth)
    if (own) return own
    if (!VALUES.has(name)) this.fail(`${name} is not known here. Put text in quotes. Variables and functions are not supported.`, at)
    if (name === 'EJSON' && this.take('.')) {
      if (this.word() !== 'parse') this.fail('Only EJSON.parse("…") is supported here.', at)
      const [text] = this.args('EJSON.parse', depth)
      if (text?.t !== 'string') this.fail('EJSON.parse needs a text in quotes.', at)
      return { t: 'call', name, args: [parseMongoValue(text.value)], at }
    }
    // MinKey and MaxKey can be written without brackets.
    if (this.peek() !== '(' && (name === 'MinKey' || name === 'MaxKey')) return { t: 'call', name, args: [], at }
    return { t: 'call', name, args: this.args(name, depth), at }
  }

  args(name: string, depth = 0): MongoValue[] {
    const start = this.at
    this.need('(', `after ${name}`)
    const args: MongoValue[] = []
    while (!this.take(')')) {
      args.push(this.value(depth + 1))
      if (!this.take(',') && this.peek() !== ')') this.fail(this.peek() ? 'Expected a comma or ) here.' : 'This ( has no closing ).', this.peek() ? this.at : start)
    }
    return args
  }
}

export function parseMongoValue(text: string): MongoValue {
  const r: Reader = new Reader(text)
  const value = r.value()
  if (r.peek()) r.fail(`${r.peek()} does not belong here.`)
  return value
}

export function parseMongo(text: string): MongoCommand {
  const r: Reader = new Reader(text)
  const first = r.word()
  const rest = (): string => {
    r.space()
    const word = /^[^\s;]*/.exec(r.text.slice(r.at))![0]
    r.at += word.length
    return word
  }
  const end = (): void => {
    r.take(';')
    if (r.peek()) r.fail(`${r.peek()} does not belong here.`)
  }
  if (first === 'show' || first === 'use') {
    const at = r.at
    const name = rest().replace(/^(['"])(.*)\1$/, '$2')
    if (!name) r.fail(first === 'show' ? 'Say what to show: dbs or collections.' : 'Say which database to use.', at)
    end()
    if (first === 'use') return { type: 'use', database: name }
    if (!/^(?:dbs|databases|collections|tables)$/.test(name)) r.fail(`show ${name} is not supported. Use show dbs or show collections.`, at + 1)
    return { type: 'show', what: name === 'tables' ? 'collections' : name === 'databases' ? 'dbs' : name }
  }
  if (first !== 'db') r.fail('A command starts with db, such as db.orders.find({}).', 0)

  let database: string | null = null
  const path: string[] = []
  const calls: MongoCall[] = []
  const nameIn = (call: MongoCall): string => {
    const [name] = call.args
    if (call.args.length !== 1 || name?.t !== 'string' || !name.value) r.fail(`${call.name} takes a name in quotes.`, call.at)
    return name.value
  }
  for (;;) {
    if (r.take('[')) {
      if (calls.length) r.fail('[ does not belong here.', r.at - 1)
      const at = r.at
      const key = r.value()
      if (key.t !== 'string') r.fail('Expected a name in quotes.', at)
      r.need(']', 'after the name')
      path.push(key.value)
      continue
    }
    if (!r.take('.')) break
    r.space()
    const at = r.at
    const name = r.word()
    if (!name) r.fail('Expected a name after the point.')
    if (r.peek() !== '(') {
      if (calls.length) r.fail(`Expected ( after ${name}.`)
      path.push(name)
      continue
    }
    const call: MongoCall = { name, args: r.args(name), at }
    if (!calls.length && name === 'getSiblingDB' && !path.length) database = nameIn(call)
    else if (!calls.length && name === 'getCollection' && !path.length) path.push(nameIn(call))
    else calls.push(call)
  }
  end()
  if (!calls.length) r.fail(path.length ? `Say what to do with ${path.join('.')}, such as db.${path.join('.')}.find({}).` : 'Say what to do, such as db.orders.find({}).', r.text.length)
  return { type: 'call', database, collection: path.length ? path.join('.') : null, calls }
}

/** Splits at semicolons, and at a new line that starts with db, use or show. Works while a command is still being written. */
export function splitMongo(script: string): Statement[] {
  const out: Statement[] = []
  let start = 0
  let depth = 0
  let last = '' // The last character that is not space or a comment.
  const add = (end: number): void => {
    let from = start
    // Comments before a command are not part of it.
    for (;;) {
      const skip = /^(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))/.exec(script.slice(from, end))
      if (!skip) break
      from += skip[0].length
    }
    const sql = script.slice(from, end).trimEnd()
    if (sql) out.push({ sql, start: from, end: from + sql.length })
    last = ''
  }
  let i = 0
  while (i < script.length) {
    const c = script[i]!
    if (c === '/' && (script[i + 1] === '/' || script[i + 1] === '*')) {
      const end = script[i + 1] === '/' ? script.indexOf('\n', i) : script.indexOf('*/', i + 2) + 2
      i = end < (script[i + 1] === '/' ? 0 : 2) ? script.length : end
      continue
    }
    if (c === '"' || c === "'" || c === '`' || (c === '/' && /[(,:[]/.test(last))) {
      const from = i++
      let inClass = false
      while (i < script.length && (script[i] !== c || inClass) && (script[i] !== '\n' || c === '`')) {
        if (c === '/' && script[i] === '[') inClass = true
        if (c === '/' && script[i] === ']') inClass = false
        i += script[i] === '\\' ? 2 : 1
      }
      i = Math.max(i + 1, from + 1)
      last = c
      continue
    }
    if ('([{'.includes(c)) depth++
    else if (')]}'.includes(c)) depth = Math.max(0, depth - 1)
    // A line that starts with db. cannot be the inside of another command, so one that is not finished ends here.
    const begins = c === '\n' && last !== '' && (depth === 0 ? /^\s*(?:db\s*[.[]|use\s+\S|show\s+\S)/ : /^db\s*[.[]/).test(script.slice(i + 1, i + 200))
    if ((c === ';' && depth === 0) || begins) {
      add(i)
      start = i + 1
      depth = 0
    } else if (!/\s/.test(c)) last = c
    i++
  }
  add(script.length)
  return out
}

const READS = new Set(['find', 'findOne', 'countDocuments', 'estimatedDocumentCount', 'count', 'distinct', 'getIndexes', 'stats', 'getCollectionNames', 'getCollectionInfos', 'version', 'serverStatus', 'hello', 'currentOp', 'getName', 'listCommands'])
const WRITES = new Set(['insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete', 'bulkWrite'])
const SCHEMA = new Set(['createIndex', 'dropIndex', 'dropIndexes', 'drop', 'renameCollection', 'createCollection', 'createView', 'dropDatabase'])
const READ_COMMANDS = new Set(['find', 'count', 'distinct', 'ping', 'buildinfo', 'collstats', 'dbstats', 'listcollections', 'listindexes', 'listdatabases', 'serverstatus', 'hello', 'ismaster', 'connectionstatus', 'hostinfo', 'currentop', 'getparameter', 'listcommands', 'usersinfo', 'rolesinfo', 'replsetgetstatus', 'explain', 'datasize', 'top'])

/** Every field name in a value, at any depth. */
function* keysOf(value: MongoValue | undefined): Generator<string> {
  if (value?.t === 'object') for (const [key, inner] of value.entries) { yield key; yield* keysOf(inner) }
  else if (value?.t === 'array') for (const item of value.items) yield* keysOf(item)
  else if (value?.t === 'call') for (const item of value.args) yield* keysOf(item)
}

export function judgeMongo(sql: string): { verb: string; effect: StatementEffect; dangers: string[] } {
  let command: MongoCommand
  try { command = parseMongo(sql) } catch { return { verb: '', effect: 'unknown', dangers: [] } }
  if (command.type !== 'call') return { verb: command.type, effect: command.type === 'use' ? 'session' : 'read', dangers: [] }
  const [call] = command.calls
  const { name, args } = call!
  const is = (effect: StatementEffect, ...dangers: string[]) => ({ verb: name, effect, dangers })
  const nothing = (value: MongoValue | undefined): boolean => !value || (value.t === 'object' && !value.entries.length)
  if (name === 'aggregate') return is([...keysOf({ t: 'array', items: args })].some((k) => k === '$out' || k === '$merge') ? 'write' : 'read')
  if (name === 'runCommand' || name === 'adminCommand') {
    const verb = args[0]?.t === 'string' ? args[0].value : args[0]?.t === 'object' ? (args[0].entries[0]?.[0] ?? '') : ''
    if (verb.toLowerCase() === 'aggregate') return is([...keysOf(args[0])].some((k) => k === '$out' || k === '$merge') ? 'write' : 'read')
    return READ_COMMANDS.has(verb.toLowerCase()) ? is('read') : is('unknown', ...(/^drop/i.test(verb) ? ['It permanently drops something.'] : []))
  }
  if (READS.has(name)) return is('read')
  if (WRITES.has(name)) {
    if (name === 'updateMany' && nothing(args[0])) return is('write', 'It updates every document, because its filter is empty.')
    if (name === 'deleteMany' && nothing(args[0])) return is('write', 'It deletes every document, because its filter is empty.')
    return is('write')
  }
  if (SCHEMA.has(name)) {
    return is('schema', ...(name === 'drop' ? ['It permanently drops a collection.'] : name === 'dropDatabase' ? ['It permanently drops the whole database.'] : name.startsWith('dropIndex') ? ['It drops an index.'] : []))
  }
  return is('unknown')
}

/** Why an AI tool may not run a command as a plain read, or null when it may. */
export function mongoAiObjection(sql: string): string | null {
  const command = parseOrNull(sql)
  if (!command) return 'This is not a command that can be read.'
  if (command.type !== 'call') return null
  const scripts = command.calls.flatMap((c) => [...keysOf({ t: 'array', items: c.args })]).find((k) => ['$where', '$function', '$accumulator'].includes(k))
  return scripts ? `${scripts} runs code on the server.` : null
}
function parseOrNull(sql: string): MongoCommand | null { try { return parseMongo(sql) } catch { return null } }

/* Writing commands */

const quote = (text: string): string => JSON.stringify(text).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')
export const mongoKey = (name: string): string => (/^[A-Za-z_$][\w$]*$/.test(name) && name !== '__proto__' ? name : quote(name))
/** `db.name`, or another way to write it when the name is not a plain one. */
export const mongoCollection = (name: string): string => (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(name) ? `db.${name}` : `db.getCollection(${quote(name)})`)

export function mongoKind(type: string): ColumnKind {
  if (['int', 'long', 'double', 'decimal'].includes(type)) return 'number'
  if (type === 'string') return 'text'
  if (type === 'date') return 'temporal'
  if (type === 'bool') return 'boolean'
  if (type === 'object' || type === 'array') return 'json'
  if (type === 'binary') return 'binary'
  return 'other'
}

/** A value of another type than the rest of its column is shown the way the shell writes it, such as NumberInt(5) among texts. */
export const WRAPPED = /^(?:ObjectId|ISODate|NumberInt|NumberLong|NumberDecimal|Double|UUID|BinData|Timestamp|MinKey|MaxKey|String|Boolean|Object|Array|RegExp|Code|EJSON)\([\s\S]*\)$/

/** Writes what is in a cell as a value of the type that its column has. */
export function mongoLiteral(value: string | null, type: string): string {
  if (value === null) return 'null'
  const text = value.trim()
  if (WRAPPED.test(text)) {
    try { parseMongoValue(text); return text } catch { if (type !== 'string') throw new Error(`${text.slice(0, 60)} is not written correctly.`) }
  }
  const wrong = (what: string): never => { throw new Error(`"${text.slice(0, 60)}" is not ${what}. To store text here, write String("${text.slice(0, 20)}").`) }
  const number = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text) || /^-?Infinity$|^NaN$/.test(text)
  const double = (): string => (/^[+-]?\d+$/.test(text) ? `${text}.0` : text)
  switch (type) {
    case 'string': return quote(value)
    case 'int': return number ? (/^[+-]?\d+$/.test(text) ? text : double()) : wrong('a number')
    case 'long': return /^[+-]?\d+$/.test(text) ? `NumberLong(${quote(text)})` : number ? double() : wrong('a number')
    case 'double': return number ? double() : wrong('a number')
    case 'decimal': return number ? `NumberDecimal(${quote(text)})` : wrong('a number')
    case 'bool': return /^(?:true|1)$/i.test(text) ? 'true' : /^(?:false|0)$/i.test(text) ? 'false' : wrong('true or false')
    case 'objectId': return /^[0-9a-f]{24}$/i.test(text) ? `ObjectId(${quote(text)})` : wrong('an ObjectId, which has 24 digits from 0 to f')
    case 'uuid': return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(text) ? `UUID(${quote(text)})` : wrong('a UUID')
    case 'date': {
      const found = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d(?:\.\d+)?)?)\s*(Z|[+-]\d\d:?\d\d)?)?$/i.exec(text)
      const iso = found ? `${found[1]}T${found[2] ?? '00:00'}${found[3] ?? 'Z'}` : text
      const time = new Date(iso)
      return (found || /^[+-]\d{6}-/.test(text)) && !Number.isNaN(time.getTime()) ? `ISODate(${quote(time.toISOString())})` : wrong('a date such as 2026-01-31 or 2026-01-31T09:30:00Z')
    }
    case 'binary': return /^0x(?:[0-9a-f]{2})*$/i.test(text) ? `BinData(0, ${quote(btoa(text.slice(2).replace(/../g, (h) => String.fromCharCode(Number.parseInt(h, 16)))))})` : wrong('binary. Write 0x followed by pairs of hex digits')
    case 'object':
    case 'array':
      try { parseMongoValue(text); return text } catch (error) { throw new Error(`This is not valid JSON. ${(error as Error).message}`, { cause: error }) }
    default:
      // Nothing is known about the field yet, so what looks like a number, a list or an object is one.
      if (number || /^(?:true|false)$/.test(text)) return text
      if (/^[[{"]/.test(text)) { try { parseMongoValue(text); return text } catch { /* Plain text. */ } }
      return quote(value)
  }
}

function field(detail: TableDetail, name: string): TableColumn {
  const found = detail.columns.find((c) => c.name === name)
  // Any field can be added to a document.
  return found ?? { name, type: '', kind: 'other', nullable: true, default: null, primaryKey: false, generated: false, autoIncrement: false, comment: '' }
}
const literalFor = (detail: TableDetail, name: string, value: string | null): string => mongoLiteral(value, field(detail, name).type)

function filterText({ column, op, value }: ColumnFilter, detail: TableDetail): string {
  const { kind } = field(detail, column)
  const key = mongoKey(column)
  const like = (start: string): string => {
    const regex = quote(start + value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'))
    // A pattern only looks at text, and at the texts in a list. Everything else is turned into text first.
    return kind === 'text' || kind === 'json' ? `{ ${key}: { $regex: ${regex}, $options: "i" } }`
      : `{ $expr: { $regexMatch: { input: { $convert: { input: { $getField: ${quote(column)} }, to: "string", onError: "", onNull: "" } }, regex: ${regex}, options: "i" } } }`
  }
  switch (op) {
    case 'is null': return `{ ${key}: null }`
    case 'is not null': return `{ ${key}: { $ne: null } }`
    case 'contains': return like('')
    case 'starts with': return like('^')
    case 'in': {
      const values = value.split(',').map((v) => v.trim()).filter(Boolean)
      if (!values.length) throw new Error(`Enter at least one value for ${column}, separated by commas.`)
      return `{ ${key}: { $in: [${values.map((v) => literalFor(detail, column, v)).join(', ')}] } }`
    }
    default: return `{ ${key}: { ${{ '=': '$eq', '!=': '$ne', '<': '$lt', '<=': '$lte', '>': '$gt', '>=': '$gte' }[op]}: ${literalFor(detail, column, value)} } }`
  }
}

export function whereText(request: BrowseRequest, detail: TableDetail): string {
  const parts = request.filters.map((f) => filterText(f, detail))
  const raw = request.rawWhere.trim()
  if (raw) {
    let value: MongoValue
    try { value = parseMongoValue(raw) } catch (error) { throw new Error(`The condition is not valid. ${(error as Error).message}`, { cause: error }) }
    if (value.t !== 'object') throw new Error('Write the condition as a filter, such as { total: { $gt: 100 } }.')
    parts.push(raw)
  }
  return parts.length === 0 ? '{}' : parts.length === 1 ? parts[0]! : `{ $and: [${parts.join(', ')}] }`
}

export function browseMongo(request: BrowseRequest, detail: TableDetail, paged = true): string {
  const order = request.sort ? [`${mongoKey(request.sort.column)}: ${request.sort.descending ? -1 : 1}`] : []
  // Without a unique tail, documents could repeat or go missing between pages.
  if (detail.kind !== 'view' && request.sort?.column !== '_id' && (request.sort || detail.rowKey.length)) order.push('_id: 1')
  let out = `${mongoCollection(detail.name)}.find(${whereText(request, detail)})`
  if (order.length) out += `.sort({ ${order.join(', ')} })`
  if (paged) out += `${request.offset ? `.skip(${Math.trunc(request.offset)})` : ''}.limit(${Math.trunc(request.limit)})`
  return out
}
export const countMongo = (request: BrowseRequest, detail: TableDetail): string => `${mongoCollection(detail.name)}.countDocuments(${whereText(request, detail)})`

/** Finds the documents that hold a value in one of these fields. Which field it was is seen in the documents. */
export function findMongo(detail: TableDetail, { text, exact }: FindRequest, limit: number): { sql: string; columns: string[] } | null {
  const tests = detail.columns.flatMap((c): { name: string; test: string }[] => {
    if (c.generated || c.kind === 'binary' || (exact && c.kind === 'json')) return []
    try {
      return [{ name: c.name, test: filterText({ column: c.name, op: exact ? '=' : 'contains', value: text }, detail) }]
    } catch {
      return [] // The field cannot hold this value.
    }
  })
  if (!tests.length) return null
  return { sql: `${mongoCollection(detail.name)}.find({ $or: [${tests.map((t) => t.test).join(', ')}] }).limit(${limit})`, columns: tests.map((t) => t.name) }
}

const document = (values: Record<string, string | null>, detail: TableDetail): string => {
  const names = Object.keys(values)
  return names.length ? `{ ${names.map((n) => `${mongoKey(n)}: ${literalFor(detail, n, values[n]!)}`).join(', ')} }` : '{}'
}

/** `gone` are fields that are taken out of the document, rather than set to null. */
export function changeMongo(change: RowChange, detail: TableDetail, gone: string[] = []): string {
  const to = mongoCollection(detail.name)
  if (change.type === 'insert') return `${to}.insertOne(${document(change.values, detail)})`
  const id = change.key['_id']
  if (id === undefined) throw new Error('The _id of a document is missing.')
  const where = [`_id: ${literalFor(detail, '_id', id)}`]
  if (change.type === 'delete') return `${to}.deleteOne({ ${where.join(', ')} })`
  const names = [...Object.keys(change.set), ...gone]
  if (!names.length) throw new Error('There is nothing to update.')
  if (names.includes('_id')) throw new Error('MongoDB does not let the _id of a document change. Duplicate the document and delete this one.')
  for (const name of names) {
    const before: Cell | undefined = change.before[name]
    if (before === undefined || isClipped(before)) continue
    where.push(`${mongoKey(name)}: ${before === null ? 'null' : `{ $eq: ${literalFor(detail, name, before)} }`}`)
  }
  return `${to}.updateOne({ ${where.join(', ')} }, { ${[...(Object.keys(change.set).length ? [`$set: ${document(change.set, detail)}`] : []), ...(gone.length ? [`$unset: { ${gone.map((n) => `${mongoKey(n)}: ""`).join(', ')} }`] : [])].join(', ')} })`
}

/** One document of an insert. A gap in the file leaves the field out. */
export const documentText = (row: (string | null)[], columns: string[], detail: TableDetail): string =>
  document(Object.fromEntries(columns.flatMap((name, i) => (row[i] === null || row[i] === undefined ? [] : [[name, row[i]]]))), detail)
export const insertMongo = (documents: string[], detail: Pick<TableDetail, 'name'>): string => `${mongoCollection(detail.name)}.insertMany([\n${documents.join(',\n')}\n])`
