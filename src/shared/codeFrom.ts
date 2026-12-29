/** Writes the tables of a database as code: TypeScript types, a model for Prisma or Drizzle, or DBML. */
import { optionsOf } from './options'
import { isRelational, mainSchema, type Engine, type ForeignKey, type TableColumn, type TableDetail } from './types'

export interface CodeTables { tables: TableDetail[]; enums: { name: string; values: string[] }[]; /** More tables than are read. */ more: number }
export const MOST_CODE_TABLES = 300

export const CODE_KINDS = { typescript: 'TypeScript', prisma: 'Prisma', drizzle: 'Drizzle', dbml: 'DBML' } as const
export type CodeKind = keyof typeof CODE_KINDS
export const CODE_FILES: Record<CodeKind, string> = { typescript: 'types.ts', prisma: 'models.prisma', drizzle: 'schema.ts', dbml: 'schema.dbml' }
export const codeKinds = (engine: Engine): CodeKind[] => (engine === 'redis' ? [] : [
  'typescript', ...(['postgres', 'mysql', 'sqlite', 'mssql'].includes(engine) ? ['prisma' as const] : []), ...(['postgres', 'mysql', 'sqlite'].includes(engine) ? ['drizzle' as const] : []), ...(isRelational(engine) ? ['dbml' as const] : []),
])
export interface CodeOptions {
  /** What a whole number too large for JavaScript comes as. */
  big: 'string' | 'number' | 'bigint'
  dates: 'Date' | 'string'
  /** customerId in place of customer_id. */
  camel: boolean
  /** Order in place of Orders. */
  singular: boolean
  /** TypeScript: a second type for a row that is not saved yet. */
  fresh: boolean
}
export const codeOptions = (kind: CodeKind, engine: Engine): CodeOptions => ({ big: engine === 'postgres' ? 'string' : 'number', dates: engine === 'sqlite' || engine === 'mongodb' && kind !== 'typescript' ? 'string' : 'Date', camel: kind === 'prisma' || kind === 'drizzle', singular: kind === 'typescript' || kind === 'prisma', fresh: false })

const ODD: Record<string, string> = { movies: 'movie', cookies: 'cookie', caches: 'cache', people: 'person', children: 'child', men: 'man', women: 'woman', indices: 'index', analyses: 'analysis', series: 'series', species: 'species', news: 'news', data: 'data', media: 'media' }
/** One of what a table holds, from the usual rules of English. */
export function singularOf(name: string): string {
  const [, before, word] = /^(.*?)([A-Za-z][a-z]*|[A-Z]+)$/.exec(name) ?? []
  if (word === undefined) return name
  const low = word.toLowerCase()
  const odd = ODD[low]
  if (odd) return before + (word[0] === low[0] ? odd : word === word.toUpperCase() ? odd.toUpperCase() : odd[0]!.toUpperCase() + odd.slice(1))
  if (/[^aeiou]ies$/i.test(word)) return `${before}${word.slice(0, -3)}${word.endsWith('S') ? 'Y' : 'y'}`
  if (/(?:ss|sh|ch|x|zz|tus|rus|bus|nus|pus)es$/i.test(word)) return before + word.slice(0, -2)
  return /[^sui]s$/i.test(word) && word.length > 3 ? before + word.slice(0, -1) : name
}
const words = (name: string): string[] => name.replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2').replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, '$1 $2').split(/[^\p{L}\p{N}]+/u).filter(Boolean)
const capital = (w: string): string => w[0]!.toUpperCase() + (w === w.toUpperCase() ? w.slice(1).toLowerCase() : w.slice(1))
const startsRight = (name: string): string => (/^[\p{L}_$]/u.test(name) ? name : `_${name}`)
export const pascal = (name: string): string => startsRight(words(name).map(capital).join('') || 'Table')
export const camel = (name: string): string => { const p = pascal(name); return p[0]!.toLowerCase() + p.slice(1) }
const isName = (name: string): boolean => /^[A-Za-z_$][\w$]*$/.test(name)
const quoted = (text: string): string => { const q = text.includes("'") && !text.includes('"') ? '"' : "'"; return `${q}${text.replaceAll('\\', '\\\\').replaceAll(q, `\\${q}`).replaceAll('\n', '\\n').replaceAll('\r', '\\r')}${q}` }
const key = (name: string): string => (isName(name) ? name : quoted(name))

/** Gives each its own name, with a number behind the ones that would be the same. */
function distinct<T>(items: readonly T[], nameOf: (item: T) => string, taken: Iterable<string> = []): Map<T, string> {
  const used = new Set([...taken].map((t) => t.toLowerCase()))
  return new Map(items.map((item) => {
    const first = nameOf(item)
    let name = first
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${first}${n}`
    used.add(name.toLowerCase())
    return [item, name]
  }))
}

interface Type { base: string; args: string[]; list: boolean; unsigned: boolean; enum: string[] | null; /** The type of PostgreSQL that it is. */ named?: string }
function typeOf(column: TableColumn, enums: CodeTables['enums']): Type {
  const options = /^enum\(/i.test(column.type) ? optionsOf(column.type) : null
  if (options) return { base: 'enum', args: [], list: false, unsigned: false, enum: options }
  const list = /\[\]$/.test(column.type)
  const text = column.type.replace(/(?:\[\])+$/, '')
  const plain = (/^"(.*)"$/.exec(text)?.[1] ?? text.split('.').at(-1)!).replaceAll('""', '"').replaceAll('"', '')
  const known = enums.find((e) => e.name === plain)
  if (known) return { base: 'enum', args: [], list, unsigned: false, enum: known.values, named: known.name }
  const args = /\(([^)]*)\)/.exec(text)?.[1]?.split(',').map((a) => a.trim()) ?? []
  const base = text.toLowerCase().replace(/\([^)]*\)/, '').replace(/\b(?:unsigned|zerofill)\b/g, '').replace(/ +/g, ' ').trim()
  return { base, args, list, unsigned: /\bunsigned\b/i.test(text), enum: null }
}
const refersTo = (fk: ForeignKey, table: TableDetail): boolean => fk.refTable === table.name && (fk.refSchema === table.schema || !fk.refSchema)
const uniqueSets = (t: TableDetail): string[][] => [t.columns.filter((c) => c.primaryKey).map((c) => c.name), ...t.indexes.filter((i) => i.unique).map((i) => i.columns)].filter((s) => s.length)
const sameSet = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x) => b.includes(x))
const primaryOf = (t: TableDetail): string[] => { const own = t.indexes.find((i) => i.primary)?.columns; return own?.length ? own : t.columns.filter((c) => c.primaryKey).map((c) => c.name) }
/** Without those that only stand for the key, and those on an expression, which need its text. */
const plainIndexes = (t: TableDetail): TableDetail['indexes'] => t.indexes.filter((i) => !i.primary && i.columns.length > 0 && i.columns.every((c) => t.columns.some((x) => x.name === c)))
const comment = (text: string): string => text.replaceAll('*/', '* /').replace(/\s+/g, ' ').trim()

/** What a default says, without the casts and brackets of the server. */
function readDefault(column: TableColumn, type: Type, engine: Engine): { now: true } | { uuid: true } | { value: string | number | boolean } | { sql: string } | null {
  if (column.default === null || column.autoIncrement || column.generated) return null
  let sql = column.default.trim()
  if (engine === 'mssql') while (/^\(.*\)$/s.test(sql) && balanced(sql.slice(1, -1))) sql = sql.slice(1, -1)
  const bare = sql.replace(/::[\w ."[\]]+(?:\(\d+(?:,\d+)?\))?(?:\[\])*$/, '')
  if (/^null$/i.test(bare)) return null
  if (/^(?:now\(\)|current_timestamp(?:\(\d*\))?|getdate\(\)|sysdatetime\(\))$/i.test(bare)) return { now: true }
  if (/^(?:gen_random_uuid\(\)|uuid_generate_v4\(\)|newid\(\)|uuid\(\))$/i.test(bare)) return { uuid: true }
  if (column.kind === 'boolean' || (engine === 'mssql' && type.base === 'bit')) { const yes = /^'?(?:true|t|1|b'1')'?$/i.test(bare); if (yes || /^'?(?:false|f|0|b'0')'?$/i.test(bare)) return { value: yes } }
  if (column.kind === 'number' && /^'?-?\d{1,15}(?:\.\d{1,10})?'?$/.test(bare)) return { value: Number(bare.replaceAll("'", '')) }
  const [, text] = /^N?'((?:[^']|'')*)'$/s.exec(bare) ?? []
  if (!type.list && text !== undefined && (column.kind === 'text' || type.enum || engine === 'sqlite')) return { value: text.replaceAll("''", "'") }
  // MySQL gives a text without its quotes.
  if (engine === 'mysql' && (column.kind === 'text' || type.enum) && !/\(/.test(bare)) return { value: bare }
  return { sql: bare === sql || type.list || column.kind === 'json' ? sql : bare }
}
function balanced(text: string): boolean { let n = 0; for (const c of text) { if (c === '(') n++; else if (c === ')' && --n < 0) return false } return n === 0 }

// TypeScript

function scriptType(column: TableColumn, enums: CodeTables['enums'], engine: Engine, o: CodeOptions, enumNames: Map<string, string>): string {
  const type = typeOf(column, enums)
  const { base } = type
  let out: string
  if (type.enum) out = type.named ? enumNames.get(type.named)! : type.enum.map(quoted).join(' | ') || 'string'
  else if (engine === 'mongodb' && base === 'objectid') out = 'ObjectId'
  else if (column.kind === 'boolean') out = 'boolean'
  else if (column.kind === 'number') out = engine !== 'sqlite' && engine !== 'mongodb' && /^(?:decimal|numeric|number|money|dec\b)/.test(base) && !(engine === 'oracle') ? 'string' : /^(?:bigint|int8|bigserial|hugeint|ubigint|int64|uint64|long|u?int(?:128|256))$/.test(base) ? o.big : 'number'
  else if (column.kind === 'temporal') out = /^(?:time|timetz)\b/.test(base) && !base.startsWith('timestamp') ? 'string' : o.dates
  else if (column.kind === 'json') out = /^(?:array|object)$/.test(base) ? (base === 'array' ? 'unknown[]' : 'Record<string, unknown>') : 'unknown'
  else if (column.kind === 'binary') out = 'Uint8Array'
  else out = 'string'
  return type.list ? (/[ |]/.test(out) ? `(${out})[]` : `${out}[]`) : out
}
function writeTypes({ tables, enums }: CodeTables, engine: Engine, o: CodeOptions): string {
  const used = enums.filter((e) => tables.some((t) => t.columns.some((c) => typeOf(c, enums).named === e.name)))
  const enumNames = new Map([...distinct(used, (e) => pascal(e.name))].map(([e, name]) => [e.name, name]))
  const names = distinct(tables, (t) => pascal(o.singular ? singularOf(t.name) : t.name), enumNames.values())
  const parts: string[] = []
  if (engine === 'mongodb' && tables.some((t) => t.columns.some((c) => c.type.toLowerCase() === 'objectid'))) parts.push("import type { ObjectId } from 'mongodb'")
  for (const e of used) parts.push(`export type ${enumNames.get(e.name)} = ${e.values.map(quoted).join(' | ')}`)
  for (const [t, name] of names) {
    const lines = t.columns.map((c) => {
      const type = scriptType(c, enums, engine, o, enumNames)
      const about = comment(c.comment)
      return `${about ? `  /** ${about} */\n` : ''}  ${key(o.camel ? camel(c.name) : c.name)}: ${type}${c.nullable && !c.primaryKey && type !== 'unknown' ? ' | null' : ''}`
    })
    parts.push(`/** A row of ${comment(t.name)}. */\nexport interface ${name} {\n${lines.join('\n')}\n}`)
    if (o.fresh && t.kind === 'table') {
      const free = t.columns.filter((c) => !c.generated && (c.nullable || c.default !== null || c.autoIncrement)).map((c) => quoted(o.camel ? camel(c.name) : c.name)).join(' | ')
      const made = t.columns.filter((c) => c.generated).map((c) => quoted(o.camel ? camel(c.name) : c.name)).join(' | ')
      const all = [...t.columns.filter((c) => c.generated).map((c) => c.name)].length ? `Omit<${name}, ${[made, free].filter(Boolean).join(' | ')}>` : free ? `Omit<${name}, ${free}>` : name
      parts.push(`/** A row of ${comment(t.name)} that is not saved yet. */\nexport type New${name} = ${all}${free ? ` & Partial<Pick<${name}, ${free}>>` : ''}`)
    }
  }
  return `${parts.join('\n\n')}\n`
}

// Prisma

const PRISMA_PG: Record<string, [string, string?]> = {
  smallint: ['Int', 'SmallInt'], integer: ['Int'], bigint: ['BigInt'], real: ['Float', 'Real'], 'double precision': ['Float'], money: ['Decimal', 'Money'], boolean: ['Boolean'], text: ['String'], uuid: ['String', 'Uuid'], date: ['DateTime', 'Date'],
  json: ['Json', 'Json'], jsonb: ['Json'], bytea: ['Bytes'], inet: ['String', 'Inet'], xml: ['String', 'Xml'], citext: ['String', 'Citext'], oid: ['Int', 'Oid'], numeric: ['Decimal', 'Decimal'], 'character varying': ['String', 'VarChar'], character: ['String', 'Char'],
  'timestamp without time zone': ['DateTime', 'Timestamp'], 'timestamp with time zone': ['DateTime', 'Timestamptz'], 'time without time zone': ['DateTime', 'Time'], 'time with time zone': ['DateTime', 'Timetz'], bit: ['String', 'Bit'], 'bit varying': ['String', 'VarBit'],
}
const PRISMA_MY: Record<string, [string, string?]> = {
  tinyint: ['Int', 'TinyInt'], smallint: ['Int', 'SmallInt'], mediumint: ['Int', 'MediumInt'], int: ['Int'], bigint: ['BigInt'], float: ['Float', 'Float'], double: ['Float'], decimal: ['Decimal', 'Decimal'], varchar: ['String', 'VarChar'], char: ['String', 'Char'],
  tinytext: ['String', 'TinyText'], text: ['String', 'Text'], mediumtext: ['String', 'MediumText'], longtext: ['String', 'LongText'], datetime: ['DateTime', 'DateTime'], timestamp: ['DateTime', 'Timestamp'], date: ['DateTime', 'Date'], time: ['DateTime', 'Time'], year: ['Int', 'Year'], json: ['Json'],
  binary: ['Bytes', 'Binary'], varbinary: ['Bytes', 'VarBinary'], tinyblob: ['Bytes', 'TinyBlob'], blob: ['Bytes', 'Blob'], mediumblob: ['Bytes', 'MediumBlob'], longblob: ['Bytes'], bit: ['Bytes', 'Bit'],
}
const PRISMA_MS: Record<string, [string, string?]> = {
  int: ['Int'], bigint: ['BigInt'], smallint: ['Int', 'SmallInt'], tinyint: ['Int', 'TinyInt'], bit: ['Boolean'], decimal: ['Decimal', 'Decimal'], numeric: ['Decimal', 'Decimal'], money: ['Decimal', 'Money'], smallmoney: ['Decimal', 'SmallMoney'], float: ['Float'], real: ['Float', 'Real'],
  varchar: ['String', 'VarChar'], nvarchar: ['String', 'NVarChar'], char: ['String', 'Char'], nchar: ['String', 'NChar'], text: ['String', 'Text'], ntext: ['String', 'NText'], uniqueidentifier: ['String', 'UniqueIdentifier'], xml: ['String', 'Xml'],
  datetime2: ['DateTime'], datetime: ['DateTime', 'DateTime'], smalldatetime: ['DateTime', 'SmallDateTime'], datetimeoffset: ['DateTime', 'DateTimeOffset'], date: ['DateTime', 'Date'], time: ['DateTime', 'Time'], varbinary: ['Bytes', 'VarBinary'], binary: ['Bytes', 'Binary'], image: ['Bytes', 'Image'],
}
/** What Prisma takes when nothing is said, which then need not be said. */
const PLAIN_ARGS: Partial<Record<Engine, Record<string, string>>> = { postgres: { Decimal: '65,30' }, mysql: { VarChar: '191', DateTime: '3', Decimal: '65,30' }, mssql: { NVarChar: '1000', Decimal: '32,16' } }
const TAKES_ARGS = /^(?:Decimal|VarChar|NVarChar|Char|NChar|Timestamp|Timestamptz|Time|Timetz|DateTime|Bit|VarBit|Binary|VarBinary)$/

function prismaType(type: Type, engine: Engine): { type: string; native: string } | null {
  if (engine === 'sqlite') {
    const b = type.base
    return { type: /bigint|int8/.test(b) ? 'BigInt' : /bool/.test(b) ? 'Boolean' : /int/.test(b) ? 'Int' : /char|clob|text/.test(b) ? 'String' : /blob/.test(b) || !b ? 'Bytes' : /real|floa|doub/.test(b) ? 'Float' : /date|time/.test(b) ? 'DateTime' : /json/.test(b) ? 'Json' : 'Decimal', native: '' }
  }
  if (engine === 'mysql' && ((type.base === 'tinyint' && type.args[0] === '1') || (type.base === 'bit' && type.args[0] === '1'))) return { type: 'Boolean', native: type.base === 'bit' ? '@db.Bit(1)' : '' }
  const found = (engine === 'postgres' ? PRISMA_PG : engine === 'mysql' ? PRISMA_MY : PRISMA_MS)[type.base]
  if (!found) return null
  let [out, native] = found
  if (engine === 'mysql' && type.unsigned && /int$/.test(type.base)) native = `Unsigned${{ tinyint: 'TinyInt', smallint: 'SmallInt', mediumint: 'MediumInt', int: 'Int', bigint: 'BigInt' }[type.base]}`
  if (!native) return { type: out, native: '' }
  let args = TAKES_ARGS.test(native) ? type.args.map((a) => (/^max$/i.test(a) ? 'Max' : a)) : []
  if (!args.length && engine === 'postgres' && /^Time/.test(native)) args = ['6']
  if (!args.length && engine === 'mysql' && /^(?:DateTime|Timestamp|Time)$/.test(native)) args = ['0']
  if (native === 'Decimal' && args.length === 1) args.push('0')
  if (args.join(',') === PLAIN_ARGS[engine]?.[native]) return { type: out, native: '' }
  return { type: out, native: `@db.${native}${args.length ? `(${args.join(', ')})` : ''}` }
}
const ACTIONS: Record<string, string> = { CASCADE: 'Cascade', RESTRICT: 'Restrict', 'NO ACTION': 'NoAction', 'SET NULL': 'SetNull', 'SET DEFAULT': 'SetDefault' }
const PRISMA_WORDS = new Set(['String', 'Int', 'BigInt', 'Float', 'Decimal', 'Boolean', 'DateTime', 'Json', 'Bytes', 'Unsupported', 'PrismaClient', 'Prisma', 'model', 'enum', 'type', 'view'])

function writePrisma({ tables: all, enums }: CodeTables, engine: Engine, o: CodeOptions): string {
  const tables = all.filter((t) => t.kind === 'table')
  const text = (s: string): string => JSON.stringify(s)
  const right = (s: string): string => (/^[A-Za-z]\w*$/.test(s) ? s : s.replace(/[^\w]+/g, '_').replace(/^[^A-Za-z]+/, '') || 'x')
  const fieldName = (s: string): string => right(o.camel ? camel(s) : s)
  // MySQL has no names for the values of a column, so one is made.
  const lists: { name: string; db: string; values: string[]; at?: string }[] = enums.filter((e) => tables.some((t) => t.columns.some((c) => typeOf(c, enums).named === e.name))).map((e) => ({ name: '', db: e.name, values: e.values }))
  if (engine === 'mysql') for (const t of tables) for (const c of t.columns) { const type = typeOf(c, enums); if (type.enum) lists.push({ name: '', db: '', values: type.enum, at: `${t.name}\n${c.name}` }) }
  const names = distinct(tables, (t) => right(pascal(o.singular ? singularOf(t.name) : t.name)), PRISMA_WORDS)
  for (const [l, name] of distinct(lists, (l) => right(pascal(l.db || `${l.at!.split('\n')[0]!}_${l.at!.split('\n')[1]!}`)), [...PRISMA_WORDS, ...names.values()])) l.name = name
  const enumNames = lists.map((l) => ({ ...l, words: distinct(l.values, (v) => right(v)) }))
  const fields = new Map(tables.map((t) => [t, new Map([...distinct(t.columns, (c) => fieldName(c.name))].map(([c, f]) => [c.name, f]))]))
  const links = tables.flatMap((t) => t.foreignKeys.flatMap((fk) => { const to = tables.find((x) => refersTo(fk, x)); return to && fk.refColumns.length === fk.columns.length ? [{ t, fk, to }] : [] }))
  const back = new Map(tables.map((t) => [t, [] as { field: string; type: string; rest: string }[]]))
  const own = new Map(tables.map((t) => [t, [] as { field: string; type: string; rest: string }[]]))
  const taken = new Map(tables.map((t) => [t, new Set([...fields.get(t)!.values()].map((f) => f.toLowerCase()))]))
  const free = (t: TableDetail, first: string): string => { const used = taken.get(t)!; let name = first; for (let n = 2; used.has(name.toLowerCase()); n++) name = `${first}${n}`; used.add(name.toLowerCase()); return name }
  for (const { t, fk, to } of links) {
    const f = fields.get(t)!
    const several = t === to || links.filter((l) => (l.t === t && l.to === to) || (l.t === to && l.to === t)).length > 1
    const optional = fk.columns.some((c) => t.columns.find((x) => x.name === c)?.nullable)
    // customer_id leads to a field with the name customer.
    const stem = fk.columns.length === 1 ? fk.columns[0]!.replace(/_?(?:id|uuid|key|fk)$/i, '') : ''
    const field = free(t, fieldName(stem && stem !== fk.columns[0] ? stem : several && fk.columns.length === 1 ? `${fk.columns[0]}_${singularOf(to.name)}` : singularOf(to.name)))
    const name = right(fk.name || `${t.name}_${fk.columns.join('_')}`)
    const usual = { delete: optional ? 'SET NULL' : engine === 'mssql' ? 'NO ACTION' : 'RESTRICT', update: 'CASCADE' }
    const act = (what: 'onDelete' | 'onUpdate', value: string, plain: string): string => (value && value !== plain && ACTIONS[value] ? `, ${what}: ${ACTIONS[value]}` : '')
    own.get(t)!.push({ field, type: `${names.get(to)}${optional ? '?' : ''}`, rest: `@relation(${several ? `${text(name)}, ` : ''}fields: [${fk.columns.map((c) => f.get(c)).join(', ')}], references: [${fk.refColumns.map((c) => fields.get(to)!.get(c)).join(', ')}]${act('onDelete', fk.onDelete || 'NO ACTION', usual.delete)}${act('onUpdate', fk.onUpdate || 'NO ACTION', usual.update)})` })
    const one = uniqueSets(t).some((s) => sameSet(s, fk.columns))
    back.get(to)!.push({ field: free(to, several ? fieldName(`${t.name}_by_${stem || fk.columns.join('_')}`) : fieldName(one ? singularOf(t.name) : t.name)), type: `${names.get(t)}${one ? '?' : '[]'}`, rest: several ? `@relation(${text(name)})` : '' })
  }
  const parts = tables.map((t) => {
    const f = fields.get(t)!
    const primary = primaryOf(t)
    const rows = t.columns.map((c) => {
      const type = typeOf(c, enums)
      const list = type.enum && enumNames.find((l) => (type.named ? l.db === type.named : l.at === `${t.name}\n${c.name}`))
      const found = list ? { type: list.name, native: '' } : prismaType(type, engine)
      const d = readDefault(c, type, engine)
      const made = found?.type ?? ''
      const generated = (sql: string): string => `@default(dbgenerated(${text(sql)}))`
      const start = c.autoIncrement && /^(?:Int|BigInt)$/.test(made) ? '@default(autoincrement())' : !d || !found ? (c.default !== null && !found ? generated(c.default) : '') : 'now' in d ? (made === 'DateTime' ? '@default(now())' : generated(c.default!)) : 'uuid' in d ? generated(c.default!)
        : 'sql' in d ? generated(c.default!) : list ? `@default(${list.words.get(String(d.value)) ?? ''})` : made === 'Boolean' ? `@default(${d.value === true || d.value === 1})` : /^(?:Int|BigInt|Float|Decimal)$/.test(made) ? `@default(${d.value})` : made === 'String' ? `@default(${text(String(d.value))})` : generated(c.default!)
      const single = t.indexes.find((i) => i.unique && !i.primary && sameSet(i.columns, [c.name]))
      return {
        field: f.get(c.name)!, type: `${found?.type ?? `Unsupported(${text(c.type)})`}${type.list && found ? '[]' : c.nullable && !primary.includes(c.name) ? '?' : ''}`,
        rest: [primary.length === 1 && primary[0] === c.name && '@id', single && '@unique', start, f.get(c.name) !== c.name && `@map(${text(c.name)})`, found?.native].filter(Boolean).join(' '), about: comment(c.comment),
      }
    })
    const all: { field: string; type: string; rest: string; about?: string }[] = [...rows, ...own.get(t)!, ...back.get(t)!]
    const [a, b] = [Math.max(...all.map((r) => r.field.length)), Math.max(...all.map((r) => r.type.length))]
    const more = [
      ...(primary.length > 1 ? [`@@id([${primary.map((c) => f.get(c)).join(', ')}])`] : []),
      ...plainIndexes(t).filter((i) => !(i.unique && i.columns.length === 1)).map((i) => `@@${i.unique ? 'unique' : 'index'}([${i.columns.map((c) => f.get(c)).join(', ')}]${i.name ? `, map: ${text(i.name)}` : ''})`),
      ...(names.get(t) !== t.name ? [`@@map(${text(t.name)})`] : []),
      ...(uniqueSets(t).some((s) => s.every((c) => t.columns.some((x) => x.name === c && !x.nullable))) ? [] : ['@@ignore']),
    ]
    return `${more.includes('@@ignore') ? '/// Prisma cannot use this table, because nothing tells its rows apart.\n' : ''}model ${names.get(t)} {\n${all.map((r) => `${r.about ? `  /// ${r.about}\n` : ''}  ${r.field.padEnd(a)} ${r.rest ? `${r.type.padEnd(b)} ${r.rest}` : r.type}`).join('\n')}${more.length ? `\n\n${more.map((m) => `  ${m}`).join('\n')}` : ''}\n}`
  })
  for (const l of enumNames) parts.push(`enum ${l.name} {\n${[...l.words].map(([value, word]) => `  ${word}${word === value ? '' : ` @map(${text(value)})`}`).join('\n')}${l.db && l.db !== l.name ? `\n\n  @@map(${text(l.db)})` : ''}\n}`)
  return `${parts.join('\n\n')}\n`
}

// Drizzle

interface Built { call: string; /** Whether a default can be the value itself. */ as?: 'number' | 'text' | 'boolean' | 'bigint'; uuid?: true; moment?: true; json?: true }
function drizzleType(type: Type, engine: Engine, o: CodeOptions, name: string, use: (what: string) => string, enumNames: Map<string, string>): Built {
  const n = quoted(name)
  const { base, args } = type
  const size = args[0] && /^\d+$/.test(args[0]) ? `length: ${args[0]}` : ''
  const make = (fn: string, options: string[] = [], as?: Built['as']): Built => { const list = options.filter(Boolean); return { call: `${use(fn)}(${n}${list.length ? `, { ${list.join(', ')} }` : ''})`, ...(as ? { as } : {}) } }
  const money = (fn: string): Built => make(fn, [args[0] ? `precision: ${args[0]}` : '', args[1] ? `scale: ${args[1]}` : ''], 'text')
  const big = o.big === 'number' ? "mode: 'number'" : o.big === 'bigint' ? "mode: 'bigint'" : "mode: 'number'"
  const mode = `mode: ${o.dates === 'Date' ? "'date'" : "'string'"}`
  const own = (): Built => ({ call: `${use('own')}(${n}, { type: ${quoted(`${base}${args.length ? `(${args.join(', ')})` : ''}`)} })` })
  if (type.enum) return { call: type.named ? `${enumNames.get(type.named)}(${n})` : `${use('mysqlEnum')}(${n}, [${type.enum.map(quoted).join(', ')}])`, as: 'text' }
  if (engine === 'sqlite') {
    return /int/.test(base) ? make('integer', [], 'number') : /bool/.test(base) ? make('integer', ["mode: 'boolean'"], 'boolean') : /char|clob|text|date|time|json/.test(base) ? make('text', [], 'text') : /blob/.test(base) || !base ? make('blob') : /real|floa|doub/.test(base) ? make('real', [], 'number') : make('numeric', [], 'text')
  }
  if (engine === 'postgres') {
    switch (base) {
      case 'smallint': case 'integer': return make(base, [], 'number')
      case 'bigint': return make('bigint', [big], o.big === 'bigint' ? 'bigint' : 'number')
      case 'real': return make('real', [], 'number')
      case 'double precision': return make('doublePrecision', [], 'number')
      case 'numeric': return money('numeric')
      case 'boolean': return make('boolean', [], 'boolean')
      case 'text': return make('text', [], 'text')
      case 'character varying': return make('varchar', [size], 'text')
      case 'character': return make('char', [size], 'text')
      case 'uuid': return { ...make('uuid', [], 'text'), uuid: true }
      case 'json': case 'jsonb': return { ...make(base), json: true }
      case 'inet': case 'cidr': case 'macaddr': return make(base, [], 'text')
      case 'date': return { ...make('date', [mode]) }
      case 'interval': return make('interval')
      case 'time without time zone': case 'time with time zone': return make('time', [args[0] ? `precision: ${args[0]}` : '', base.includes('with time') ? 'withTimezone: true' : ''])
      case 'timestamp without time zone': case 'timestamp with time zone': return { ...make('timestamp', [args[0] ? `precision: ${args[0]}` : '', base.includes('with time') ? 'withTimezone: true' : '', mode]), moment: true }
      case 'vector': return args[0] ? make('vector', [`dimensions: ${args[0]}`]) : own()
      default: return own()
    }
  }
  const sign = type.unsigned ? 'unsigned: true' : ''
  switch (base) {
    case 'tinyint': return args[0] === '1' ? make('boolean', [], 'boolean') : make('tinyint', [sign], 'number')
    case 'smallint': case 'mediumint': case 'int': return make(base, [sign], 'number')
    case 'bigint': return make('bigint', [big, sign], o.big === 'bigint' ? 'bigint' : 'number')
    case 'float': case 'double': return make(base, [], 'number')
    case 'decimal': return money('decimal')
    case 'varchar': case 'char': case 'binary': case 'varbinary': return size || base === 'char' || base === 'binary' ? make(base, [size], 'text') : own()
    case 'tinytext': case 'text': case 'mediumtext': case 'longtext': return make(base, [], 'text')
    case 'json': return { ...make('json'), json: true }
    case 'date': return make('date', [mode])
    case 'time': return make('time', [args[0] ? `fsp: ${args[0]}` : ''])
    case 'year': return make('year')
    case 'datetime': case 'timestamp': return { ...make(base, [mode, args[0] && args[0] !== '0' ? `fsp: ${args[0]}` : '']), ...(base === 'timestamp' ? { moment: true as const } : {}) }
    default: return own()
  }
}
const DRIZZLE = { postgres: ['pg', 'pgTable'], mysql: ['mysql', 'mysqlTable'], sqlite: ['sqlite', 'sqliteTable'] } as const

function writeDrizzle({ tables: all, enums }: CodeTables, engine: 'postgres' | 'mysql' | 'sqlite', o: CodeOptions): string {
  const tables = all.filter((t) => t.kind === 'table')
  const [core, maker] = DRIZZLE[engine]
  const imports = new Set<string>()
  const use = (what: string): string => { imports.add(what); return what }
  const name = (s: string): string => (o.camel || !isName(s) ? camel(s) : s)
  const used = enums.filter((e) => tables.some((t) => t.columns.some((c) => typeOf(c, enums).named === e.name)))
  const words = ['sql', 'own', 'index', 'uniqueIndex', 'primaryKey', 'foreignKey', maker, 'pgSchema', 'pgEnum', 'mysqlEnum', 'text', 'integer', 'boolean', 'date', 'time', 'timestamp', 'json', 'uuid', 'real', 'numeric', 'blob', 'bigint', 'int', 'char', 'varchar', 'year', 'interval', 'vector', 'decimal', 'double', 'float', 'binary', 'default', 'delete', 'new', 'class', 'function', 'return', 'import', 'export', 'case', 'package', 'static', 'public', 'private', 'enum', 'in', 'if', 'do', 'for', 'with', 'void', 'var', 'let', 'const']
  const names = distinct(tables, (t) => name(o.singular ? singularOf(t.name) : t.name), words)
  const enumNames = new Map([...distinct(used, (e) => name(e.name), [...words, ...names.values()])].map(([e, n]) => [e.name, n]))
  const fields = new Map(tables.map((t) => [t, new Map([...distinct(t.columns, (c) => name(c.name))].map(([c, f]) => [c.name, f]))]))
  const place = engine === 'postgres' && tables[0] && tables[0].schema !== mainSchema(engine, []) ? tables[0].schema : ''
  const holder = place ? `${camel(place)}Schema` : ''
  let needsSql = false
  const sql = (text: string): string => { needsSql = true; return `sql\`${text.replaceAll('\\', '\\\\').replaceAll('`', '\\`').replaceAll('${', '\\${')}\`` }
  const at = (t: string, f: string): string => (isName(f) ? `${t}.${f}` : `${t}[${quoted(f)}]`)
  const acts = (fk: ForeignKey): string => [['onDelete', fk.onDelete], ['onUpdate', fk.onUpdate]].filter(([, v]) => v && v !== 'NO ACTION').map(([k, v]) => `${k}: ${quoted(v!.toLowerCase())}`).join(', ')
  const body = tables.map((t) => {
    const f = fields.get(t)!
    const primary = primaryOf(t)
    const extra: string[] = []
    const lines = t.columns.map((c) => {
      const type = typeOf(c, enums)
      const single = primary.length === 1 && primary[0] === c.name
      const counted = engine === 'postgres' && c.autoIncrement && /^nextval\(/.test(c.default ?? '') && /^(?:smallint|integer|bigint)$/.test(type.base)
      const built = counted ? (type.base === 'bigint' ? { call: `${use('bigserial')}(${quoted(c.name)}, { mode: ${o.big === 'bigint' ? "'bigint'" : "'number'"} })` } : { call: `${use(type.base === 'integer' ? 'serial' : 'smallserial')}(${quoted(c.name)})` }) as Built : drizzleType(type, engine, o, c.name, use, enumNames)
      let line = built.call
      if (type.list) line += '.array()'
      if (engine === 'mysql' && c.autoIncrement) line += '.autoincrement()'
      if (engine === 'postgres' && c.autoIncrement && !counted) line += c.generated ? '.generatedAlwaysAsIdentity()' : '.generatedByDefaultAsIdentity()'
      const d = readDefault(c, type, engine)
      if (d) {
        const as = built.as
        if ('now' in d) line += built.moment ? '.defaultNow()' : `.default(${sql(engine === 'sqlite' || engine === 'mysql' ? `(${c.default!})` : c.default!)})`
        else if ('uuid' in d) line += built.uuid && /gen_random_uuid/i.test(c.default!) ? '.defaultRandom()' : `.default(${sql(c.default!)})`
        else if ('value' in d && as === 'text') line += `.default(${quoted(String(d.value))})`
        else if ('value' in d && as === 'number' && typeof d.value === 'number') line += `.default(${d.value})`
        else if ('value' in d && as === 'bigint' && typeof d.value === 'number') line += `.default(${d.value}n)`
        else if ('value' in d && as === 'boolean') line += `.default(${d.value === true || d.value === 1})`
        else line += `.default(${sql(c.default!)})`
      }
      if (!c.nullable && !single) line += '.notNull()'
      if (single) line += '.primaryKey()'
      const alone = plainIndexes(t).find((i) => i.unique && sameSet(i.columns, [c.name]) && i.constraint !== false)
      if (alone && !single) line += `.unique(${alone.name && engine !== 'sqlite' ? quoted(alone.name) : ''})`
      const fk = t.foreignKeys.find((k) => k.columns.length === 1 && k.columns[0] === c.name)
      const to = fk && tables.find((x) => refersTo(fk, x))
      const there = to && fk.refColumns[0] && fields.get(to)!.get(fk.refColumns[0])
      if (to && there) line += `.references((${to === t ? `): ${use({ postgres: 'type AnyPgColumn', mysql: 'type AnyMySqlColumn', sqlite: 'type AnySQLiteColumn' }[engine]).slice(5)}` : ')'} => ${at(names.get(to)!, there)}${acts(fk) ? `, { ${acts(fk)} }` : ''})`
      return `${c.comment ? `  /** ${comment(c.comment)} */\n` : ''}  ${key(f.get(c.name)!)}: ${line},`
    })
    const cols = (list: string[]): string => list.map((c) => at('t', f.get(c)!)).join(', ')
    if (primary.length > 1) extra.push(`${use('primaryKey')}({ columns: [${cols(primary)}] })`)
    for (const i of plainIndexes(t)) if (!(i.unique && i.columns.length === 1)) extra.push(`${use(i.unique ? 'uniqueIndex' : 'index')}(${quoted(i.name)}).on(${cols(i.columns)})`)
    for (const fk of t.foreignKeys) {
      const to = tables.find((x) => refersTo(fk, x))
      if (to && fk.columns.length > 1 && fk.refColumns.length === fk.columns.length) extra.push(`${use('foreignKey')}({ columns: [${cols(fk.columns)}], foreignColumns: [${fk.refColumns.map((c) => at(names.get(to)!, fields.get(to)!.get(c)!)).join(', ')}] })${[['onDelete', fk.onDelete], ['onUpdate', fk.onUpdate]].filter(([, v]) => v && v !== 'NO ACTION').map(([k, v]) => `.${k}(${quoted(v!.toLowerCase())})`).join('')}`)
    }
    return `export const ${names.get(t)} = ${holder ? `${holder}.table` : use(maker)}(${quoted(t.name)}, {\n${lines.join('\n')}\n}${extra.length ? `, (t) => [\n${extra.map((e) => `  ${e},`).join('\n')}\n]` : ''})`
  })
  const heads: string[] = []
  if (holder) heads.push(`export const ${holder} = ${use('pgSchema')}(${quoted(place)})`)
  for (const e of used) heads.push(`export const ${enumNames.get(e.name)} = ${holder ? `${holder}.enum` : use('pgEnum')}(${quoted(e.name)}, [${e.values.map(quoted).join(', ')}])`)
  if (imports.delete('own')) {
    imports.add('customType')
    heads.push('/** For the types that Drizzle has no function for. */\nconst own = customType<{ data: string; config: { type: string }; configRequired: true }>({ dataType: (c) => c.type })')
  }
  return `${needsSql ? "import { sql } from 'drizzle-orm'\n" : ''}import { ${[...imports].toSorted((a, b) => a.replace('type ', '').localeCompare(b.replace('type ', ''), 'en')).join(', ')} } from 'drizzle-orm/${core}-core'\n\n${[...heads, ...body].join('\n\n')}\n`
}

// DBML

/** PostgreSQL gives some types their long names, which nobody writes. */
const shortType = (type: string): string => type.replace(/^character varying/, 'varchar').replace(/^character\b/, 'char').replace(/^timestamp(\(\d\))? with time zone/, 'timestamptz$1').replace(/^timestamp(\(\d\))? without time zone/, 'timestamp$1').replace(/^time(\(\d\))? with time zone/, 'timetz$1').replace(/^time(\(\d\))? without time zone/, 'time$1').replace(/^double precision/, 'float8')

function writeDbml({ tables: all, enums }: CodeTables, engine: Engine): string {
  const tables = all.filter((t) => t.kind === 'table')
  const q = (s: string): string => `"${s.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
  const say = (s: string): string => `'${s.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replace(/\s+/g, ' ').trim()}'`
  const main = mainSchema(engine, tables.map((t) => t.schema))
  const place = (t: { schema: string; name: string }): string => (engine === 'postgres' && t.schema && t.schema !== main ? `${q(t.schema)}.${q(t.name)}` : q(t.name))
  const lists: { name: string; schema: string; values: string[] }[] = []
  const parts = tables.map((t) => {
    const primary = primaryOf(t)
    const lines = t.columns.map((c) => {
      const type = typeOf(c, enums)
      let written = shortType(c.type).replace(/\s*,\s*/g, ',')
      if (type.enum) {
        const name = type.named ?? `${t.name}_${c.name}`
        if (!lists.some((l) => l.name === name)) lists.push({ name, schema: type.named ? t.schema : '', values: type.enum })
        written = type.named ? place({ schema: t.schema, name }) : q(name)
      } else if (!/^\w+(?:\([\w, ]*\))?$/.test(written)) written = q(written)
      const d = readDefault(c, type, engine)
      const start = !d ? '' : 'value' in d ? (typeof d.value === 'string' ? say(d.value) : String(d.value)) : `\`${c.default!.replaceAll('`', "'").replace(/\s+/g, ' ')}\``
      const marks = [primary.length === 1 && primary[0] === c.name && 'pk', c.autoIncrement && 'increment', !c.nullable && !(primary.length === 1 && primary[0] === c.name) && 'not null', t.indexes.some((i) => i.unique && !i.primary && sameSet(i.columns, [c.name])) && 'unique', start && `default: ${start}`, c.comment && `note: ${say(c.comment)}`].filter(Boolean)
      return `  ${q(c.name)} ${written}${marks.length ? ` [${marks.join(', ')}]` : ''}`
    })
    const indexes = [
      ...(primary.length > 1 ? [`(${primary.map(q).join(', ')}) [pk]`] : []),
      ...plainIndexes(t).filter((i) => !(i.unique && i.columns.length === 1)).map((i) => `(${i.columns.map(q).join(', ')}) [${i.unique ? 'unique, ' : ''}name: ${say(i.name)}]`),
    ]
    return `Table ${place(t)} {\n${lines.join('\n')}${indexes.length ? `\n\n  indexes {\n${indexes.map((i) => `    ${i}`).join('\n')}\n  }` : ''}\n}`
  })
  const ends = (list: string[]): string => (list.length === 1 ? q(list[0]!) : `(${list.map(q).join(', ')})`)
  const refs = tables.flatMap((t) => t.foreignKeys.flatMap((fk) => {
    const to = tables.find((x) => refersTo(fk, x))
    if (!to || fk.refColumns.length !== fk.columns.length) return []
    const acts = [['delete', fk.onDelete], ['update', fk.onUpdate]].filter(([, v]) => v && v !== 'NO ACTION').map(([k, v]) => `${k}: ${v!.toLowerCase()}`)
    return [`Ref: ${place(t)}.${ends(fk.columns)} ${uniqueSets(t).some((s) => sameSet(s, fk.columns)) ? '-' : '>'} ${place(to)}.${ends(fk.refColumns)}${acts.length ? ` [${acts.join(', ')}]` : ''}`]
  }))
  return `${[...lists.map((l) => `Enum ${place(l)} {\n${l.values.map((v) => `  ${q(v)}`).join('\n')}\n}`), ...parts, ...(refs.length ? [refs.join('\n')] : [])].join('\n\n')}\n`
}

export function writeCode(kind: CodeKind, given: CodeTables, engine: Engine, options: CodeOptions): string {
  switch (kind) {
    case 'typescript': return writeTypes(given, engine, options)
    case 'prisma': return writePrisma(given, engine, options)
    case 'drizzle': return writeDrizzle(given, engine as 'postgres', options)
    case 'dbml': return writeDbml(given, engine)
  }
}
