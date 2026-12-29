/**
 * Kafka has no language of its own, so it is asked here with a small one that reads like SQL:
 *   SELECT * FROM orders WHERE value.total > 100 AND time > '2026-01-31 10:00' LIMIT 20
 * Each topic is shown as a table, and each message as a row that can be added but never changed.
 */
import type { Judgement } from './sql'
import type { BrowseRequest, ColumnFilter, ColumnKind, FindRequest, RowChange, TableColumn, TableDetail } from './types'

export class KafkaSyntaxError extends Error { constructor(message: string, readonly position: number) { super(message) } }

/* Words */

interface Word { kind: 'word' | 'name' | 'text' | 'number' | 'sign' | 'end'; text: string; at: number }
const WORD = /\s+|--[^\n]*|\/\*[\s\S]*?\*\/|'((?:[^']|'')*)'|"((?:[^"]|"")*)"|(-?\d+(?:\.\d+)?)(?![\w.-])|([\w$][\w$.-]*)|(<=|>=|<>|!=|[<>=(),*;])/gy
function words(sql: string): Word[] {
  const out: Word[] = []
  WORD.lastIndex = 0
  while (WORD.lastIndex < sql.length) {
    const at = WORD.lastIndex
    const m = WORD.exec(sql)
    if (!m) throw new KafkaSyntaxError(`${/^['"]/.test(sql.slice(at)) ? 'This text has no end' : `"${sql.slice(at, at + 1)}" was not understood`}.`, at)
    if (m[1] !== undefined) out.push({ kind: 'text', text: m[1].replaceAll("''", "'"), at })
    else if (m[2] !== undefined) out.push({ kind: 'name', text: m[2].replaceAll('""', '"'), at })
    else if (m[3] !== undefined) out.push({ kind: 'number', text: m[3], at })
    else if (m[4] !== undefined) out.push({ kind: 'word', text: m[4], at })
    else if (m[5] !== undefined) out.push({ kind: 'sign', text: m[5], at })
  }
  out.push({ kind: 'end', text: '', at: sql.length })
  return out
}

/* Statements */

export type KafkaValue = string | number | boolean | null
export type KafkaOp = '=' | '!=' | '<' | '<=' | '>' | '>=' | 'like' | 'in' | 'null'
export type Condition = { type: 'and' | 'or'; all: Condition[] } | { type: 'not'; one: Condition } | { type: 'test'; field: string; op: KafkaOp; values: (string | null)[]; at: number }
export type KafkaCommand =
  | { type: 'select'; topic: string; columns: string[] | null; count: boolean; where: Condition | null; newest: boolean; sorted: boolean; limit: number | null; offset: number }
  | { type: 'insert'; topic: string; columns: string[]; rows: (string | null)[][] }
  | { type: 'delete'; topic: string; partition: number | null; before: string | null }
  | { type: 'create'; topic: string; partitions: number | null; copies: number | null; settings: [string, string][] }
  | { type: 'alter'; topic: string; partitions: number | null; settings: [string, string | null][] }
  | { type: 'drop'; topic: string }
  | { type: 'drop group'; group: string }
  | { type: 'move group'; group: string; topic: string; partition: number | null; to: string }
  | { type: 'show'; what: 'topics' | 'groups' | 'group' | 'partitions' | 'config' | 'brokers'; name: string | null }

export const KAFKA_COLUMNS = ['partition', 'offset', 'time', 'key', 'value', 'headers']
const START = 'Start with SELECT, SHOW, INSERT INTO, CREATE TOPIC, ALTER TOPIC, DROP TOPIC or DELETE FROM. For example: SELECT * FROM orders LIMIT 20'

class Parser {
  private i = 0
  private readonly all: Word[]
  constructor(sql: string) { this.all = words(sql) }
  get now(): Word { return this.all[this.i]! }
  fail(message: string, at = this.now.at): never { throw new KafkaSyntaxError(message, at) }
  is(...wanted: string[]): boolean { return wanted.every((w, n) => { const x = this.all[this.i + n]; return x !== undefined && (x.kind === 'word' || x.kind === 'sign') && x.text.toUpperCase() === w }) }
  eat(...wanted: string[]): boolean { if (!this.is(...wanted)) return false; this.i += wanted.length; return true }
  need(...wanted: string[]): void { if (!this.eat(...wanted)) this.fail(`${wanted.join(' ')} is missing${this.now.kind === 'end' ? ' at the end' : ` before "${this.now.text.slice(0, 40)}"`}.`) }
  name(what: string): string {
    const w = this.now
    if (w.kind !== 'word' && w.kind !== 'name' && w.kind !== 'number') this.fail(`The name of ${what} is missing.`)
    this.i++
    return w.text
  }
  whole(what: string): number {
    const w = this.now
    if (w.kind !== 'number' || !/^\d{1,15}$/.test(w.text)) this.fail(`${what} is a whole number.`)
    this.i++
    return Number(w.text)
  }
  value(): string | null {
    const w = this.now
    if (w.kind === 'text' || w.kind === 'number') { this.i++; return w.text }
    if (this.eat('NULL')) return null
    if (this.eat('TRUE')) return 'true'
    if (this.eat('FALSE')) return 'false'
    return this.fail(w.kind === 'name' ? `Text is written in single quotes: '${w.text}'.` : 'A value is missing, such as 10 or \'paid\'.')
  }
  list<T>(one: () => T): T[] { this.need('('); const out = [one()]; while (this.eat(',')) out.push(one()); this.need(')'); return out }
  end(): void { while (this.eat(';')) { /* At most the end of the statement. */ } if (this.now.kind !== 'end') this.fail(`"${this.now.text.slice(0, 40)}" was not expected here.`) }

  field(): string {
    const { at } = this.now
    const name = this.name('a column')
    const [head = '', ...rest] = name.split('.')
    const known = KAFKA_COLUMNS.find((c) => c === head.toLowerCase())
    if (!known || (rest.length && !/^(?:key|value|headers)$/.test(known))) this.fail(`There is no column ${name}. A message has ${KAFKA_COLUMNS.join(', ')}, and what is inside is written as value.total.`, at)
    return [known, ...rest].join('.')
  }
  condition(): Condition { const all = [this.both()]; while (this.eat('OR')) all.push(this.both()); return all.length > 1 ? { type: 'or', all } : all[0]! }
  private both(): Condition { const all = [this.one()]; while (this.eat('AND')) all.push(this.one()); return all.length > 1 ? { type: 'and', all } : all[0]! }
  private one(): Condition {
    if (this.eat('NOT')) return { type: 'not', one: this.one() }
    if (this.eat('(')) { const c = this.condition(); this.need(')'); return c }
    const { at } = this.now
    const field = this.field()
    const test = (op: KafkaOp, values: (string | null)[]): Condition => ({ type: 'test', field, op, values, at })
    if (this.eat('IS')) { const not = this.eat('NOT'); this.need('NULL'); return not ? { type: 'not', one: test('null', []) } : test('null', []) }
    const not = this.eat('NOT')
    const turned = (c: Condition): Condition => (not ? { type: 'not', one: c } : c)
    if (this.eat('IN')) return turned(test('in', this.list(() => this.value())))
    if (this.eat('LIKE')) return turned(test('like', [this.value()]))
    if (this.eat('BETWEEN')) { const from = this.value(); this.need('AND'); return turned({ type: 'and', all: [test('>=', [from]), test('<=', [this.value()])] }) }
    if (not) this.fail('After NOT comes IN, LIKE or BETWEEN here.')
    for (const op of ['<=', '>=', '!=', '<>', '=', '<', '>'] as const) if (this.eat(op)) return test(op === '<>' ? '!=' : op, [this.value()])
    return this.fail('A comparison is missing, such as = or LIKE.')
  }
  settings<T>(value: () => T): [string, T][] { return this.list(() => { const name = this.name('a setting'); this.need('='); return [name, value()] }) }
  setting(): string { const w = this.now; if (w.kind === 'end' || w.kind === 'sign') this.fail('The value of this setting is missing.'); this.i++; return w.text }
}

export function parseKafka(sql: string): KafkaCommand {
  const p = new Parser(sql)
  const done = (command: KafkaCommand): KafkaCommand => { p.end(); return command }
  if (p.eat('SELECT')) {
    let columns: string[] | null = null
    let count = false
    if (p.eat('COUNT', '(', '*', ')')) count = true
    else if (!p.eat('*')) { columns = [p.field()]; while (p.eat(',')) columns.push(p.field()) }
    p.need('FROM')
    const topic = p.name('the topic')
    const where = p.eat('WHERE') ? p.condition() : null
    let newest = true
    let sorted = false
    if (p.eat('ORDER', 'BY')) {
      const { at } = p.now
      const by = p.field()
      if (by !== 'time' && by !== 'offset') p.fail('Messages can be sorted by time or by offset, which is the order that they came in.', at)
      sorted = true
      newest = p.eat('DESC') || (p.eat('ASC'), false)
    }
    const limit = p.eat('LIMIT') ? p.whole('The limit') : null
    const offset = p.eat('OFFSET') ? p.whole('How many to pass over') : 0
    return done({ type: 'select', topic, columns, count, where, newest, sorted, limit, offset })
  }
  if (p.eat('SHOW')) {
    if (p.eat('TOPICS')) return done({ type: 'show', what: 'topics', name: null })
    if (p.eat('BROKERS')) return done({ type: 'show', what: 'brokers', name: null })
    if (p.eat('GROUPS')) return done({ type: 'show', what: 'groups', name: p.eat('FROM') ? p.name('the topic') : null })
    if (p.eat('GROUP')) return done({ type: 'show', what: 'group', name: p.name('the group') })
    if (p.eat('PARTITIONS')) { p.need('FROM'); return done({ type: 'show', what: 'partitions', name: p.name('the topic') }) }
    if (p.eat('CONFIG')) { p.need('FROM'); return done({ type: 'show', what: 'config', name: p.name('the topic') }) }
    p.fail('SHOW takes TOPICS, PARTITIONS FROM a topic, CONFIG FROM a topic, GROUPS, GROUPS FROM a topic, GROUP a name, or BROKERS.')
  }
  if (p.eat('INSERT', 'INTO')) {
    const topic = p.name('the topic')
    const { at } = p.now
    const columns = p.is('(') ? p.list(() => p.field()) : ['key', 'value']
    const wrong = columns.find((c) => c === 'offset' || c.includes('.'))
    if (wrong) p.fail(wrong === 'offset' ? 'Kafka gives each message its offset by itself.' : `Write the whole ${wrong.split('.')[0]} as one text.`, at)
    if (new Set(columns).size < columns.length) p.fail('A column is there twice.', at)
    p.need('VALUES')
    const rows: (string | null)[][] = []
    do {
      const from = p.now.at
      const row = p.list(() => p.value())
      if (row.length !== columns.length) p.fail(`This message has ${row.length} values for ${columns.length} columns.`, from)
      rows.push(row)
    } while (p.eat(','))
    return done({ type: 'insert', topic, columns, rows })
  }
  if (p.eat('DELETE', 'FROM')) {
    const topic = p.name('the topic')
    let partition: number | null = null
    let before: string | null = null
    if (p.eat('WHERE')) {
      const said = 'Kafka can only remove the oldest messages: WHERE partition = 0 AND offset < 100'
      do {
        const { at } = p.now
        const field = p.field()
        if (field === 'partition' && p.eat('=')) partition = p.whole('A partition')
        else if (field === 'offset' && p.eat('<')) before = String(p.whole('An offset'))
        else p.fail(`${said}.`, at)
      } while (p.eat('AND'))
      if (partition === null) p.fail(`Offsets count for each partition on its own, so say which. ${said}.`)
    }
    return done({ type: 'delete', topic, partition, before })
  }
  if (p.eat('CREATE', 'TOPIC')) {
    const topic = p.name('the topic')
    let partitions: number | null = null
    let copies: number | null = null
    let settings: [string, string][] = []
    for (;;) {
      if (p.eat('PARTITIONS')) partitions = p.whole('The number of partitions')
      else if (p.eat('REPLICATION')) copies = p.whole('The number of copies')
      else if (p.eat('WITH')) settings = p.settings(() => p.setting())
      else break
    }
    return done({ type: 'create', topic, partitions, copies, settings })
  }
  if (p.eat('ALTER', 'TOPIC')) {
    const topic = p.name('the topic')
    if (p.eat('PARTITIONS')) return done({ type: 'alter', topic, partitions: p.whole('The number of partitions'), settings: [] })
    if (p.eat('SET')) return done({ type: 'alter', topic, partitions: null, settings: p.settings(() => p.setting()) })
    if (p.eat('RESET')) return done({ type: 'alter', topic, partitions: null, settings: p.list(() => p.name('a setting')).map((n): [string, null] => [n, null]) })
    p.fail('ALTER TOPIC takes PARTITIONS 6, SET (retention.ms = 86400000) or RESET (retention.ms).')
  }
  if (p.eat('ALTER', 'GROUP')) {
    const group = p.name('the group')
    p.need('MOVE', 'TO')
    const { at } = p.now
    const word = p.setting()
    const to = /^(?:earliest|latest)$/i.test(word) ? word.toLowerCase() : word
    if (!/^(?:earliest|latest|\d{1,18})$/.test(to) && Number.isNaN(timeOf(to))) p.fail('A group moves to EARLIEST, to LATEST, to an offset, or to a time such as \'2026-01-31 10:00\'.', at)
    p.need('IN')
    const topic = p.name('the topic')
    const partition = p.eat('PARTITION') ? p.whole('A partition') : null
    if (/^\d+$/.test(to) && partition === null) p.fail('Offsets count for each partition on its own, so add PARTITION and its number.')
    return done({ type: 'move group', group, topic, partition, to })
  }
  if (p.eat('DROP', 'TOPIC')) return done({ type: 'drop', topic: p.name('the topic') })
  if (p.eat('DROP', 'GROUP')) return done({ type: 'drop group', group: p.name('the group') })
  return p.fail(START, 0)
}
const parseOrNull = (sql: string): KafkaCommand | null => { try { return parseKafka(sql) } catch { return null } }

export function judgeKafka(sql: string): Judgement {
  const command = parseOrNull(sql)
  if (!command) return { verb: /^\s*(\w+)/.exec(sql)?.[1]?.toUpperCase() ?? '', effect: 'unknown', dangers: [] }
  const is = (verb: string, effect: Judgement['effect'], ...dangers: string[]): Judgement => ({ verb, effect, dangers })
  switch (command.type) {
    case 'select': return is('SELECT', 'read')
    case 'show': return is('SHOW', 'read')
    case 'insert': return is('INSERT', 'write')
    case 'delete': return is('DELETE', 'write', command.before === null ? `It permanently removes every message of ${command.topic}${command.partition === null ? '' : ` in partition ${command.partition}`}.` : `It permanently removes the messages of ${command.topic} before offset ${command.before} in partition ${command.partition}.`)
    case 'create': return is('CREATE', 'schema')
    case 'alter': return is('ALTER', 'schema', ...(command.partitions === null ? [] : [`${command.topic} keeps its new partitions for good, and new messages with a key can land in another partition than the ones before them.`]))
    case 'drop': return is('DROP', 'schema', `It permanently deletes the topic ${command.topic} and every message in it.`)
    case 'drop group': return is('DROP', 'schema', `The group ${command.group} forgets how far it has read.`)
    case 'move group': return is('ALTER', 'write', `Those who read with ${command.group} get messages again, or pass over some.`)
  }
}
/** Why an AI tool may not send a statement as a plain read, or null when it may. */
export function kafkaAiObjection(sql: string): string | null {
  const command = parseOrNull(sql)
  if (!command) return 'This is not a statement that can be read. Use SELECT or SHOW.'
  return command.type === 'select' || command.type === 'show' ? null : 'Only SELECT and SHOW are accepted here.'
}

/* Values */

export const quoteTopic = (name: string): string => (/^[A-Za-z_][\w.-]*$/.test(name) && !/^(?:where|order|limit|offset|partitions|replication|with|partition)$/i.test(name) ? name : `"${name.replaceAll('"', '""')}"`)
export const kafkaText = (text: string): string => `'${text.replaceAll("'", "''")}'`
export function kafkaLiteral(value: string | null, kind: ColumnKind): string {
  if (value === null) return 'NULL'
  return kind === 'number' && /^-?\d+(?:\.\d+)?$/.test(value.trim()) ? value.trim() : kafkaText(value)
}
/** A time as milliseconds since 1970. Without a zone it is one of UTC, as they are shown. */
export function timeOf(text: string): number {
  const t = text.trim()
  if (/^\d{12,15}$/.test(t)) return Number(t)
  const m = /^(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d)(?::(\d\d)(?:\.(\d{1,3})\d*)?)?)?\s*(Z|UTC|[+-]\d\d:?\d\d)?$/i.exec(t)
  if (!m) return Number.NaN
  const zone = m[5] && !/^(?:z|utc)$/i.test(m[5]) ? m[5].replace(/^(...):?(..)$/, '$1:$2') : 'Z'
  return Date.parse(`${m[1]}T${m[2] ?? '00:00'}:${m[3] ?? '00'}.${(m[4] ?? '').padEnd(3, '0')}${zone}`)
}
export const showTime = (ms: number): string => (Number.isFinite(ms) && ms >= 0 && ms < 253402300800000 ? new Date(ms).toISOString().replace('T', ' ').slice(0, 23) : String(ms))

const column = (name: string, type: string, kind: ColumnKind, comment: string, more: Partial<TableColumn> = {}): TableColumn => ({ name, type, kind, nullable: true, default: null, primaryKey: false, generated: false, autoIncrement: false, comment, ...more })
/** `json` says whether the messages that were looked at hold JSON. */
export const kafkaColumns = (json: { key: boolean; value: boolean }): TableColumn[] => [
  column('partition', 'integer', 'number', 'Chosen by the key when it is empty', { nullable: false, autoIncrement: true }),
  column('offset', 'bigint', 'number', 'The place in the partition', { nullable: false, generated: true }),
  column('time', 'timestamp', 'temporal', 'UTC', { nullable: false, autoIncrement: true }),
  column('key', json.key ? 'json' : 'text', json.key ? 'json' : 'text', 'Messages with the same key stay in order'),
  column('value', json.value ? 'json' : 'text', json.value ? 'json' : 'text', ''),
  column('headers', 'json', 'json', ''),
]

/* What the tab of a topic asks */

type Named = Pick<TableDetail, 'name' | 'columns'>
const like = (text: string): string => text.replace(/[\\%_]/g, '\\$&')
function condition({ column: name, op, value }: ColumnFilter): string {
  if (op === 'is null') return `${name} IS NULL`
  if (op === 'is not null') return `${name} IS NOT NULL`
  const number = name === 'partition' || name === 'offset'
  const one = (v: string): string => {
    if (number && !/^\d{1,18}$/.test(v.trim())) throw new Error(`"${v.slice(0, 60)}" is not a whole number, which ${name} holds.`)
    if (name === 'time' && Number.isNaN(timeOf(v))) throw new Error(`"${v.slice(0, 60)}" is not a time. Write it as 2026-01-31 10:00:00.`)
    return number ? v.trim() : kafkaText(v)
  }
  if (op === 'contains' || op === 'starts with') {
    if (number) throw new Error(`Compare ${name} with =, < or >.`)
    return `${name} LIKE ${kafkaText(`${op === 'contains' ? '%' : ''}${like(value)}%`)}`
  }
  if (op !== 'in') return `${name} ${op} ${one(value)}`
  const values = value.split(',').map((v) => v.trim()).filter(Boolean)
  if (!values.length) throw new Error(`Enter at least one value for ${name}, separated by commas.`)
  return `${name} IN (${values.map(one).join(', ')})`
}
function where(asked: Pick<BrowseRequest, 'filters' | 'rawWhere'>): string {
  const own = asked.rawWhere.trim().replace(/;$/, '')
  const parts = [...asked.filters.map(condition), ...(own ? [`(${own})`] : [])]
  return parts.length ? ` WHERE ${parts.join(' AND ')}` : ''
}
/** The newest messages are what people look for. */
export function browseKafka(asked: BrowseRequest, detail: Named, paged = true): string {
  const { sort } = asked
  if (sort && sort.column !== 'time' && sort.column !== 'offset') throw new Error('Kafka keeps messages in the order that they came in, and cannot sort them by anything else.')
  return `SELECT * FROM ${quoteTopic(detail.name)}${where(asked)} ORDER BY ${sort?.column ?? 'time'} ${sort && !sort.descending ? 'ASC' : 'DESC'}${paged ? ` LIMIT ${Math.trunc(asked.limit)}${asked.offset ? ` OFFSET ${Math.trunc(asked.offset)}` : ''}` : ''}`
}
export const countKafka = (asked: BrowseRequest, detail: Named): string => `SELECT count(*) FROM ${quoteTopic(detail.name)}${where(asked)}`
export function findKafka(detail: Named, { text, exact }: FindRequest, limit: number): { sql: string; columns: string[] } {
  const columns = ['key', 'value', 'headers']
  const test = exact ? (c: string): string => `${c} = ${kafkaText(text)}` : (c: string): string => `${c} LIKE ${kafkaText(`%${like(text)}%`)}`
  return { sql: `SELECT * FROM ${quoteTopic(detail.name)} WHERE ${columns.map(test).join(' OR ')} LIMIT ${limit}`, columns }
}
export function changeKafka(change: RowChange, detail: Named): string {
  if (change.type !== 'insert') throw new Error('A message in Kafka stays as it is. Send a new one with the same key instead.')
  const given = Object.entries(change.values).filter(([name, value]) => name !== 'offset' && value !== null && !(value === '' && (name === 'partition' || name === 'time' || name === 'headers')))
  if (!given.length) throw new Error('A message needs a value or a key.')
  return insertKafka([`(${given.map(([, v]) => kafkaText(v!)).join(', ')})`], given.map(([n]) => n), detail)
}
/** What a file or another table becomes: a column with one of the names of a message goes there, and all others together are the value. */
export function kafkaParts(columns: string[]): { own: string[]; rest: string[] } {
  const own = columns.filter((c) => ['partition', 'time', 'key', 'value', 'headers'].includes(c))
  // A column called value beside many others is one of the data.
  return columns.includes('value') && columns.every((c) => KAFKA_COLUMNS.includes(c)) ? { own, rest: [] } : { own: own.filter((c) => c === 'key'), rest: columns.filter((c) => c !== 'key') }
}
export function kafkaLine(row: (string | null)[], columns: string[], kinds: (name: string) => ColumnKind): string {
  const { own, rest } = kafkaParts(columns)
  const at = (name: string): string | null => row[columns.indexOf(name)] ?? null
  const json = (name: string): string => {
    const [value, kind] = [at(name), kinds(name)]
    if (value === null) return 'null'
    if (kind === 'number' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return value
    if (kind === 'boolean' && /^(?:true|false)$/i.test(value)) return value.toLowerCase()
    if (kind === 'json') { try { JSON.parse(value); return value } catch { /* Written as text. */ } }
    return JSON.stringify(value)
  }
  return `(${[...own.map((c) => kafkaLiteral(at(c), 'text')), ...(rest.length ? [kafkaText(`{${rest.map((c) => `${JSON.stringify(c)}:${json(c)}`).join(',')}}`)] : [])].join(', ')})`
}
export const insertKafka = (rows: string[], columns: string[], detail: Pick<TableDetail, 'name'>): string => {
  const { own, rest } = kafkaParts(columns)
  return `INSERT INTO ${quoteTopic(detail.name)} (${[...own, ...(rest.length ? ['value'] : [])].join(', ')}) VALUES\n${rows.join(',\n')}`
}
export const NEW_TOPIC = `CREATE TOPIC orders PARTITIONS 3 REPLICATION 1
WITH (retention.ms = 604800000)`

/** The value of a message holds everything at once, also what is kept private. */
export function kafkaPrivacyObjection(sql: string, hidden: string[]): string | null {
  const command = parseOrNull(sql)
  if (!command || command.type !== 'select' || !hidden.length) return null
  const asked: string[] = [...(command.columns ?? (command.count ? [] : KAFKA_COLUMNS))]
  const look = (c: Condition): void => { if (c.type === 'test') asked.push(c.field); else if (c.type === 'not') look(c.one); else c.all.forEach(look) }
  if (command.where) look(command.where)
  const whole = asked.find((f) => /^(?:key|value|headers)$/.test(f))
  return whole ? `${whole} is not accepted as a whole, because the user keeps some columns private. Name the fields you need, such as value.status.` : null
}
