/** Carries tables and their values from one kind of database to another. */
import { draftId, newColumn, referenceActions, type KeyDraft, type TableDraft } from './ddl'
import { qualified, quoteIdent } from './sql'
import { oracleWord } from './oracle'
import { inCapitals, type CopyResult, type Engine, type TableColumn, type TableDetail } from './types'

/** What a type can hold, apart from how each server names it. */
type Portable =
  | { is: 'integer'; bits: 16 | 32 | 64 } | { is: 'decimal'; digits: number | null; scale: number } | { is: 'float'; single: boolean }
  | { is: 'text'; length: number | null; fixed: boolean } | { is: 'binary' } | { is: 'boolean' } | { is: 'json' } | { is: 'date' }
  | { is: 'time' } | { is: 'moment'; fraction: number } | { is: 'uuid' }

const LONG: Portable = { is: 'text', length: null, fixed: false }

function readType(type: string, from: Engine): Portable {
  const t = type.toLowerCase().trim()
  const sizes = (/\(([\d\s,]+)\)/.exec(t)?.[1] ?? '').split(',').filter((s) => s.trim()).map(Number)
  const [size, scale] = sizes
  if (from === 'mysql') {
    const unsigned = t.includes('unsigned')
    if (/^(?:bool|tinyint|smallint)/.test(t)) return { is: 'integer', bits: t.startsWith('smallint') && unsigned ? 32 : 16 }
    if (/^mediumint/.test(t)) return { is: 'integer', bits: 32 }
    if (/^int/.test(t)) return { is: 'integer', bits: unsigned ? 64 : 32 }
    if (/^bigint/.test(t)) return unsigned ? { is: 'decimal', digits: 20, scale: 0 } : { is: 'integer', bits: 64 }
    if (/^(?:decimal|numeric)/.test(t)) return { is: 'decimal', digits: size ?? 10, scale: scale ?? 0 }
    if (/^(?:float|double|real)/.test(t)) return { is: 'float', single: t.startsWith('float') }
    if (/^bit/.test(t)) return (size ?? 1) === 1 ? { is: 'boolean' } : { is: 'decimal', digits: 20, scale: 0 }
    if (/^year/.test(t)) return { is: 'integer', bits: 16 }
    if (/^date$/.test(t)) return { is: 'date' }
    if (/^(?:datetime|timestamp)/.test(t)) return { is: 'moment', fraction: size ?? 0 }
    if (/^time/.test(t)) return { is: 'time' }
    if (/^(?:var)?char/.test(t)) return { is: 'text', length: size ?? 1, fixed: t.startsWith('char') }
    if (t === 'json') return { is: 'json' }
    if (t === 'uuid') return { is: 'uuid' }
    if (/blob|binary|^(?:geometry|point|linestring|polygon|multi|geomcollection|vector)/.test(t)) return { is: 'binary' }
    return LONG
  }
  if (from === 'postgres') {
    if (t.endsWith('[]')) return LONG
    if (t === 'smallint') return { is: 'integer', bits: 16 }
    if (t === 'integer') return { is: 'integer', bits: 32 }
    if (t === 'bigint' || t === 'oid') return { is: 'integer', bits: 64 }
    if (/^numeric/.test(t)) return { is: 'decimal', digits: size ?? null, scale: scale ?? 0 }
    if (t === 'real' || t === 'double precision') return { is: 'float', single: t === 'real' }
    if (t === 'boolean') return { is: 'boolean' }
    if (/^character varying/.test(t)) return { is: 'text', length: size ?? null, fixed: false }
    if (/^character/.test(t)) return { is: 'text', length: size ?? 1, fixed: true }
    if (t === 'bytea') return { is: 'binary' }
    if (/^jsonb?$/.test(t)) return { is: 'json' }
    if (t === 'date') return { is: 'date' }
    if (/^timestamp/.test(t)) return { is: 'moment', fraction: size ?? 6 }
    if (/^time/.test(t)) return { is: 'time' }
    if (t === 'uuid') return { is: 'uuid' }
    return LONG
  }
  if (from === 'mssql') {
    if (/^(?:tinyint|smallint)$/.test(t)) return { is: 'integer', bits: 16 }
    if (t === 'int') return { is: 'integer', bits: 32 }
    if (t === 'bigint') return { is: 'integer', bits: 64 }
    if (/^(?:decimal|numeric)/.test(t)) return { is: 'decimal', digits: size ?? 18, scale: scale ?? 0 }
    if (t === 'money' || t === 'smallmoney') return { is: 'decimal', digits: t === 'money' ? 19 : 10, scale: 4 }
    if (t === 'float' || t === 'real') return { is: 'float', single: t === 'real' }
    if (t === 'bit') return { is: 'boolean' }
    if (/^n?(?:var)?char/.test(t)) return { is: 'text', length: size ?? null, fixed: /^n?char/.test(t) }
    if (/binary|^(?:image|timestamp|rowversion|geography|geometry|hierarchyid)$/.test(t)) return { is: 'binary' }
    if (t === 'json') return { is: 'json' }
    if (t === 'date') return { is: 'date' }
    if (/^(?:datetime|smalldatetime)/.test(t)) return { is: 'moment', fraction: t === 'datetime' ? 3 : t === 'smalldatetime' ? 0 : (size ?? 7) }
    if (/^time/.test(t)) return { is: 'time' }
    if (t === 'uniqueidentifier') return { is: 'uuid' }
    return LONG
  }
  if (from === 'duckdb') {
    if (/\]$|^(?:struct|map|union|enum|variant|geometry|interval|bit|time with)/.test(t)) return LONG
    if (/^(?:u?tinyint|smallint)$/.test(t)) return { is: 'integer', bits: 16 }
    if (/^(?:usmallint|integer)$/.test(t)) return { is: 'integer', bits: 32 }
    if (/^(?:uinteger|bigint)$/.test(t)) return { is: 'integer', bits: 64 }
    if (t === 'ubigint') return { is: 'decimal', digits: 20, scale: 0 }
    if (/^u?hugeint$/.test(t)) return { is: 'decimal', digits: 39, scale: 0 }
    if (/^decimal/.test(t)) return { is: 'decimal', digits: size ?? 18, scale: scale ?? 3 }
    if (t === 'float' || t === 'double') return { is: 'float', single: t === 'float' }
    if (t === 'boolean') return { is: 'boolean' }
    if (t === 'blob') return { is: 'binary' }
    if (t === 'json') return { is: 'json' }
    if (t === 'date') return { is: 'date' }
    if (/^timestamp/.test(t)) return { is: 'moment', fraction: t === 'timestamp_s' ? 0 : t === 'timestamp_ms' ? 3 : 6 }
    if (/^time/.test(t)) return { is: 'time' }
    if (t === 'uuid') return { is: 'uuid' }
    return LONG
  }
  if (from === 'oracle') {
    if (/^number\(/.test(t)) return !scale && size! <= 18 ? { is: 'integer', bits: size! <= 4 ? 16 : size! <= 9 ? 32 : 64 } : { is: 'decimal', digits: size!, scale: scale ?? 0 }
    if (t === 'integer') return { is: 'decimal', digits: 38, scale: 0 }
    if (t === 'number') return { is: 'decimal', digits: null, scale: 0 }
    if (/^(?:binary_|float)/.test(t)) return { is: 'float', single: t === 'binary_float' }
    if (/^n?(?:var)?char2?\(/.test(t)) return { is: 'text', length: size ?? null, fixed: /^n?char/.test(t) }
    if (/^(?:raw|blob|long raw)/.test(t)) return { is: 'binary' }
    if (t === 'boolean') return { is: 'boolean' }
    if (t === 'json') return { is: 'json' }
    // It always has a time.
    if (t === 'date') return { is: 'moment', fraction: 0 }
    if (/^timestamp/.test(t)) return { is: 'moment', fraction: size ?? 6 }
    return LONG
  }
  // SQLite does not hold a value to its type, so lengths and small sizes are not promises.
  if (t.includes('int')) return { is: 'integer', bits: 64 }
  if (/char|clob|text|uuid|json/.test(t)) return LONG
  if (/blob|binary/.test(t)) return { is: 'binary' }
  if (/real|floa|doub/.test(t)) return { is: 'float', single: false }
  if (/bool/.test(t)) return { is: 'integer', bits: 64 }
  if (/num|dec|money/.test(t)) return { is: 'decimal', digits: null, scale: 0 }
  if (/^date$/.test(t)) return { is: 'date' }
  if (/date|timestamp/.test(t)) return { is: 'moment', fraction: 6 }
  return LONG
}

/** `keyed` columns are part of a key or an index, for which MySQL needs a limited length. */
function writeType(p: Portable, to: Engine, keyed: boolean): string {
  if (to === 'postgres') {
    switch (p.is) {
      case 'integer': return { 16: 'smallint', 32: 'integer', 64: 'bigint' }[p.bits]
      case 'decimal': return p.digits === null ? 'numeric' : `numeric(${p.digits},${p.scale})`
      case 'float': return p.single ? 'real' : 'double precision'
      case 'text': return p.length === null ? 'text' : `${p.fixed ? 'char' : 'varchar'}(${p.length})`
      case 'binary': return 'bytea'
      case 'boolean': return 'boolean'
      case 'json': return 'jsonb'
      case 'date': return 'date'
      case 'time': return 'time'
      case 'moment': return `timestamp(${Math.min(6, p.fraction)})`
      case 'uuid': return 'uuid'
    }
  }
  if (to === 'duckdb') {
    switch (p.is) {
      case 'integer': return { 16: 'smallint', 32: 'integer', 64: 'bigint' }[p.bits]
      // Its decimals hold up to 38 digits, and longer ones stay exact only as text.
      case 'decimal': return p.digits === null || p.digits > 38 || p.scale < 0 || p.scale > p.digits ? 'varchar' : `decimal(${p.digits},${p.scale})`
      case 'float': return p.single ? 'float' : 'double'
      case 'text': return 'varchar'
      case 'binary': return 'blob'
      case 'boolean': return 'boolean'
      case 'json': return 'json'
      case 'date': return 'date'
      case 'time': return 'time'
      case 'moment': return 'timestamp'
      case 'uuid': return 'uuid'
    }
  }
  if (to === 'mysql') {
    switch (p.is) {
      case 'integer': return { 16: 'smallint', 32: 'int', 64: 'bigint' }[p.bits]
      case 'decimal': return p.digits === null || p.digits > 65 || p.scale > 30 || p.scale < 0 ? 'decimal(65,30)' : `decimal(${p.digits},${p.scale})`
      case 'float': return 'double'
      case 'text': return p.length !== null && p.length <= (p.fixed ? 255 : 4000) ? `${p.fixed ? 'char' : 'varchar'}(${p.length})` : keyed ? 'varchar(255)' : 'longtext'
      case 'binary': return keyed ? 'varbinary(255)' : 'longblob'
      case 'boolean': return 'tinyint(1)'
      case 'json': return 'json'
      case 'date': return 'date'
      case 'time': return 'time(6)'
      case 'moment': return `datetime(${Math.min(6, p.fraction)})`
      case 'uuid': return 'char(36)'
    }
  }
  if (to === 'oracle') {
    switch (p.is) {
      case 'integer': return { 16: 'number(5)', 32: 'number(10)', 64: 'number(19)' }[p.bits]
      case 'decimal': return p.digits === null || p.digits > 38 || p.scale > p.digits || p.scale < 0 ? 'number' : `number(${p.digits},${p.scale})`
      case 'float': return p.single ? 'binary_float' : 'binary_double'
      // A character can take four of the 4000 bytes that such a column has.
      case 'text': return p.length !== null && p.length <= 1000 ? `${p.fixed && p.length <= 500 ? 'char' : 'varchar2'}(${p.length} char)` : keyed ? 'varchar2(1000 char)' : 'clob'
      case 'binary': return keyed ? 'raw(1000)' : 'blob'
      case 'boolean': return 'number(1)'
      case 'json': return 'clob'
      case 'date': return 'date'
      case 'time': return 'varchar2(20)'
      case 'moment': return `timestamp(${Math.min(9, p.fraction)})`
      case 'uuid': return 'varchar2(36)'
    }
  }
  if (to === 'mssql') {
    switch (p.is) {
      case 'integer': return { 16: 'smallint', 32: 'int', 64: 'bigint' }[p.bits]
      case 'decimal': return p.digits === null || p.digits > 38 || p.scale > p.digits || p.scale < 0 ? 'decimal(38,18)' : `decimal(${p.digits},${p.scale})`
      case 'float': return p.single ? 'real' : 'float'
      case 'text': return p.length !== null && p.length <= 4000 ? `${p.fixed ? 'nchar' : 'nvarchar'}(${p.length})` : keyed ? 'nvarchar(450)' : 'nvarchar(max)'
      case 'binary': return keyed ? 'varbinary(900)' : 'varbinary(max)'
      case 'boolean': return 'bit'
      case 'json': return 'nvarchar(max)'
      case 'date': return 'date'
      case 'time': return 'time(6)'
      case 'moment': return `datetime2(${Math.min(7, p.fraction)})`
      case 'uuid': return 'uniqueidentifier'
    }
  }
  switch (p.is) {
    case 'integer': return 'integer'
    // SQLite counts in binary, so a long decimal stays exact only as text.
    case 'decimal': return p.digits !== null && p.digits <= 15 ? `decimal(${p.digits},${p.scale})` : 'text'
    case 'float': return 'real'
    case 'text': return p.length === null ? 'text' : `varchar(${p.length})`
    case 'binary': return 'blob'
    case 'boolean': return 'boolean'
    case 'json': return 'json'
    case 'date': return 'date'
    case 'time': return 'time'
    case 'moment': return 'datetime'
    case 'uuid': return 'text'
  }
}

/** SQL Server keeps every default in brackets, and marks text with an N. */
function bare(value: string): string {
  let v = value.trim()
  while (/^\((?:[^()']|'(?:[^']|'')*'|\([^()]*\))*\)$/.test(v)) v = v.slice(1, -1).trim()
  return v.replace(/^N(?=')/, '')
}

/** A default that means the same everywhere, or null. */
function writeDefault(value: string, p: Portable, type: string, to: Engine): string | null {
  const v = bare(value).replace(/::[\w\s"[\]().]+$/, '').trim()
  if (/^(?:current_timestamp(?:\(\d*\))?|now\(\)|localtimestamp|(?:getdate|sysdatetime|getutcdate|sysutcdatetime)\(\)|sysdate|systimestamp)$/i.test(v)) {
    if (p.is !== 'moment') return null
    return to === 'mysql' ? `CURRENT_TIMESTAMP${p.fraction ? `(${Math.min(6, p.fraction)})` : ''}` : 'CURRENT_TIMESTAMP'
  }
  if (to === 'mysql' && /^(?:longtext|longblob|json)/.test(type)) return null
  if (p.is === 'boolean') {
    const on = /^(?:true|'t(?:rue)?'|'?1'?|b'1')$/i.test(v) ? true : /^(?:false|'f(?:alse)?'|'?0'?|b'0')$/i.test(v) ? false : null
    return on === null ? null : to === 'postgres' || to === 'duckdb' ? String(on) : on ? '1' : '0'
  }
  const plain = /^'((?:[^'\\]|'')*)'$/.exec(v)
  if (['integer', 'decimal', 'float'].includes(p.is)) return /^[+-]?\d+(?:\.\d+)?$/.test(plain ? plain[1]! : v) ? (plain ? plain[1]! : v) : null
  return p.is === 'text' && plain ? (to === 'mssql' ? `N${v}` : v) : null
}

/** A name as people write it on the other server. Oracle has its plain names in capitals, where others have small letters. */
export const carryName = (name: string, from: Engine, to: Engine): string =>
  from === to ? name : inCapitals(to) ? oracleWord(name) : inCapitals(from) && /^[A-Z][A-Z0-9_$#]*$/.test(name) ? name.toLowerCase() : name

/**
 * The same table for another kind of database, with what had to be left out.
 * `counted` columns point at a number that another table gives out itself, and get the type of that one.
 */
export function convertTable(detail: TableDetail, draft: TableDraft, from: Engine, to: Engine, special: string[] = [], counted: string[] = []): { draft: TableDraft; notes: string[] } {
  const notes: string[] = []
  const alike = from === to
  const primary = detail.columns.filter((c) => c.primaryKey)
  // An index on an expression has no plain list of columns. `special` ones are known to be unlike others.
  const names = new Set(detail.columns.map((c) => c.name))
  const plain = draft.indexes.filter((i) => !special.includes(i.name) && i.columns.length > 0 && i.columns.every((c) => names.has(c)))
  const odd = draft.indexes.filter((i) => !plain.includes(i)).map((i) => i.name)
  const keyed = new Set([...primary.map((c) => c.name), ...plain.flatMap((i) => i.columns)])
  const lost: string[] = []
  const loose: string[] = []
  const carry = (name: string): string => carryName(name, from, to)
  const columns = detail.columns.map((c, n) => {
    const old = draft.columns[n]!
    const portable = readType(old.type || c.type, from)
    // MySQL and MariaDB share all types but these, and a copy inside SQLite needs no other ones.
    const type = alike && old.type && !/^(?:uuid|inet\d)/i.test(old.type) ? old.type : writeType(portable, to, keyed.has(c.name))
    const autoIncrement = c.autoIncrement && c.primaryKey && primary.length === 1
    let value = ''
    const before = old.default.trim()
    if (before && !c.autoIncrement && !/^null$/i.test(before)) {
      const next = alike ? before : writeDefault(before, portable, type, to)
      if (next === null) lost.push(c.name)
      else value = next
    }
    // Oracle keeps an empty text as no value, which such a column would refuse.
    const free = to === 'oracle' && !alike && !c.nullable && !c.primaryKey && portable.is === 'text'
    if (free) loose.push(carry(c.name))
    return { ...newColumn(to), name: carry(c.name), type: (autoIncrement || (counted.includes(c.name) && !alike)) && to !== 'sqlite' && portable.is === 'decimal' ? (to === 'oracle' ? 'number(19)' : 'bigint') : type, nullable: c.nullable || free, primaryKey: c.primaryKey, autoIncrement, default: value, comment: old.comment }
  })
  const computed = detail.columns.filter((c) => c.generated && !c.autoIncrement).map((c) => c.name)
  if (loose.length) notes.push(`${loose.join(', ')}: can be empty there, because Oracle keeps an empty text as NULL`)
  if (computed.length) notes.push(`${computed.join(', ')}: computed columns become plain ones`)
  if (lost.length) notes.push(`${lost.join(', ')}: the default is left out`)
  if (odd.length) notes.push(`${odd.join(', ')}: this kind of index is left out`)
  // Index names are shared by a whole schema everywhere but in MySQL.
  const indexes = plain.map((i) => ({ ...i, from: null, columns: i.columns.map(carry), name: to === 'mysql' ? i.name.slice(0, 64) : `${carry(detail.name)}_${carry(i.name)}`.slice(0, 63) }))
  return { draft: { name: carry(detail.name), columns, indexes, keys: [] }, notes }
}

/** Which kinds of database take a foreign key after the rows are in, and SQLite with a new table. */
export const carriesKeys = (to: Engine): boolean => to === 'mysql' || to === 'postgres' || to === 'mssql' || to === 'oracle' || to === 'sqlite'

/** The foreign keys of a table for another kind of database. `has` says which tables will be there. */
export function convertKeys(table: string, keys: KeyDraft[], from: Engine, to: Engine, schemas: { from: string; to: string }, has: (table: string) => boolean): { keys: KeyDraft[]; notes: string[] } {
  if (!keys.length) return { keys: [], notes: [] }
  if (!carriesKeys(to)) return { keys: [], notes: ['Foreign keys are left out'] }
  const notes: string[] = []
  const actions = referenceActions(to)
  const out = keys.flatMap((k) => {
    const elsewhere = k.refSchema && k.refSchema !== schemas.from && from !== 'sqlite'
    if (elsewhere || !has(k.refTable)) {
      notes.push(`Foreign key ${k.name || k.columns.join(', ')} is left out, because ${elsewhere ? `${k.refSchema}.` : ''}${k.refTable} is not copied`)
      return []
    }
    const wanted = k.onDelete.toUpperCase()
    const onDelete = actions.includes(wanted) ? wanted : 'NO ACTION'
    if (wanted && onDelete !== wanted && wanted !== 'RESTRICT') notes.push(`Foreign key ${k.name || k.columns.join(', ')}: ON DELETE ${wanted} becomes NO ACTION`)
    // Names of keys are shared by a whole schema nearly everywhere.
    const own = carryName(k.name || k.columns.join('_'), from, to)
    const name = (own.toLowerCase().startsWith(table.toLowerCase()) ? own : `${carryName(table, from, to)}_${own}`).slice(0, to === 'oracle' ? 30 : 63)
    return [{ ...k, id: draftId(), from: null, name, columns: k.columns.map((c) => carryName(c, from, to)), refSchema: schemas.to, refTable: carryName(k.refTable, from, to), refColumns: k.refColumns.map((c) => carryName(c, from, to)), onDelete }]
  })
  return { keys: out, notes }
}

/** Rewrites one value of a column. Throws when the other database cannot hold it. */
export function convertValue(value: string | null, source: TableColumn, target: TableColumn, from: Engine, to: Engine): string | null {
  if (value === null || from === to) return value
  if (source.kind === 'binary' || (from === 'mysql' && source.kind === 'other')) {
    const hex = /^(?:0x|\\x)([0-9a-f]*)$/i.exec(value)?.[1]
    if (hex !== undefined) return to === 'postgres' ? `\\x${hex}` : `0x${hex}`
    // Text that SQLite holds in a blob column.
    if (from !== 'sqlite' || target.kind !== 'binary') return value
    const bytes = Array.from(new TextEncoder().encode(value), (b) => b.toString(16).padStart(2, '0')).join('')
    return to === 'postgres' ? `\\x${bytes}` : `0x${bytes}`
  }
  if (to === 'oracle' && target.kind === 'number' && target.type.startsWith('number') && /^[+-]?[\d.]+$/.test(value) && value.replace(/^[+-]?0*|\./g, '').length > 38) throw new Error(`${source.name}: ${value} has more digits than Oracle can hold.`)
  if (to === 'mssql' || to === 'oracle') {
    // It would round quietly.
    const scale = /^(?:decimal|number)\(\d+,(\d+)\)$/.exec(target.type)?.[1]
    const decimals = /\.(\d*?)0*$/.exec(value)?.[1]?.length ?? 0
    if (scale !== undefined && decimals > Number(scale)) throw new Error(`${source.name}: ${value} has more decimals than ${target.type} can hold.`)
  }
  if (((from === 'mssql' && source.type.startsWith('datetimeoffset')) || (from === 'oracle' && /with (?:local )?time zone$/.test(source.type))) && target.kind === 'temporal') {
    const [, moment, part = '', sign, hours, minutes] = /^(\S+ \d\d:\d\d:\d\d)(\.\d+)? ([+-])(\d\d):(\d\d)$/.exec(value)!
    const at = Date.parse(`${moment!.replace(' ', 'T')}Z`) - Number(`${sign}1`) * (Number(hours) * 60 + Number(minutes)) * 60_000
    return new Date(at).toISOString().slice(0, 19).replace('T', ' ') + part
  }
  if (from === 'duckdb' && source.type === 'timestamp with time zone' && target.kind === 'temporal') return value.replace(/\+00$/, '')
  if (source.kind === 'boolean') return target.kind === 'boolean' ? value : value === 'true' ? '1' : value === 'false' ? '0' : value
  if (from === 'postgres' && source.kind === 'temporal') return value.replace(/^(.*\d)[+-]\d\d(?::\d\d){0,2}$/, (all, rest: string) => (/with time zone|tz/.test(source.type) ? rest : all))
  return value
}

/** The query behind a view, out of the statement that makes it. */
export function viewBody(definition: string): string | null {
  const found = /\bVIEW\b[\s\S]*?\bAS\b\s*(?=\(?\s*(?:SELECT|WITH|VALUES|TABLE)\b)/i.exec(definition)
  return found ? definition.slice(found.index + found[0].length).replace(/;\s*$/, '').replace(/\s+WITH\s+(?:(?:CASCADED|LOCAL)\s+)?CHECK\s+OPTION\s*$/i, '').trim() : null
}

/**
 * A view for another kind of database: names are quoted as that one wants them, and the old schema is taken off.
 * Functions and other words stay as they are, so the server there has the last word.
 */
export function carryView(name: string, definition: string, from: Engine, to: Engine, schemas: { from: string; to: string }): string | null {
  const body = viewBody(definition)
  if (body === null) return null
  let out = ''
  let i = 0
  const closing: Record<string, string> = { '`': '`', '"': '"', '[': ']' }
  while (i < body.length) {
    const c = body[i]!
    // Text stays as it is.
    if (c === "'") {
      let j = i + 1
      while (j < body.length) {
        if (body[j] === '\\' && from === 'mysql') j += 2
        else if (body[j] === c && body[j + 1] === c) j += 2
        else if (body[j] === c) break
        else j++
      }
      // MySQL writes a quote inside a text with a backslash, which nobody else reads.
      const text = body.slice(i + 1, j)
      out += from === 'mysql' && to !== 'mysql' ? `'${text.replace(/\\(.)|''/g, (_all, c: string | undefined) => (c === undefined ? "'" : ({ n: '\n', t: '\t', r: '\r', 0: '\0' } as Record<string, string>)[c] ?? c)).replaceAll("'", "''")}'` : body.slice(i, j + 1)
      i = j + 1
    } else if ((c === '`' && from === 'mysql') || (c === '"' && from !== 'mysql') || (c === '[' && from === 'mssql')) {
      const end = closing[c]!
      let j = i + 1
      let word = ''
      while (j < body.length && !(body[j] === end && body[j + 1] !== end)) { word += body[j]; if (body[j] === end) j++; j++ }
      i = j + 1
      // MySQL and SQL Server put the schema before every table and column.
      if (word === schemas.from && body[i] === '.' && from !== to) i++
      else if (word === schemas.from && body[i] === '.') { out += quoteIdent(schemas.to, to) }
      else out += quoteIdent(carryName(word, from, to), to)
    } else if (c === ':' && body[i + 1] === ':' && from === 'postgres' && to !== 'postgres') {
      // PostgreSQL says of every text that it is one, which the others do not read.
      const plain = /^::(?:text|character varying|varchar|bpchar|name)(?:\(\d+\))?(?![\w[])/.exec(body.slice(i, i + 40))
      out += plain ? '' : c
      i += plain ? plain[0].length : 1
    } else if (/[A-Za-z_]/.test(c)) {
      const word = /^[\w$]+/.exec(body.slice(i, i + 200))![0]
      i += word.length
      // The schema can stand there without quotes too.
      if (word.toLowerCase() === schemas.from.toLowerCase() && body[i] === '.' && out.at(-1) !== '.') { if (from === to) out += quoteIdent(schemas.to, to); else i++ } else out += word
    } else {
      out += c
      i++
    }
  }
  return `CREATE VIEW ${qualified(schemas.to, carryName(name, from, to), to)} AS\n${out}`
}

/** What a copy did, to keep or to pass on. */
export function copyReport(results: CopyResult[], from: string, to: string, at: Date): string {
  const rows = (n: number): string => `${n.toLocaleString('en-US')} ${n === 1 ? 'row' : 'rows'}`
  const tables = results.filter((r) => !r.kind)
  const views = results.filter((r) => r.kind === 'view')
  const word = (r: CopyResult): string => (r.status === 'failed' ? 'Not copied' : r.status === 'skipped' ? 'Left alone' : r.kind ? 'Made' : `${rows(r.rows)}${r.differs ? (r.differs.length ? ', not the same on both sides' : ', the same on both sides') : ''}`)
  const one = (r: CopyResult): string => [`- **${r.table}**: ${word(r)}`, ...[...(r.error ? [r.error] : []), ...(r.differs ?? []), ...r.notes].map((n) => `  - ${n}`)].join('\n')
  const again = views.filter((r) => r.status === 'failed' && r.sql)
  return [
    `# ${from} to ${to}`, '', `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC. ${tables.filter((r) => r.status === 'copied').length} of ${tables.length} tables copied, ${rows(tables.reduce((n, r) => n + r.rows, 0))}.`, '',
    '## Tables', '', ...tables.map(one),
    ...(views.length ? ['', '## Views', '', ...views.map(one)] : []),
    ...(again.length ? ['', '## Views to write again', '', ...again.flatMap((r) => [`### ${r.table}`, '', r.error ?? '', '', '```sql', r.sql!.trim(), '```', ''])] : []),
    '',
  ].join('\n')
}
