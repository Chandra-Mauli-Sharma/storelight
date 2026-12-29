/** Finds how the tables of two databases differ, and writes the SQL that makes the second like the first. */
import { compareCode, type CodeKind, type CodeShape } from './compareCode'
import { duckdbDiff, type SequenceShape } from './compareDuckdb'
import { oracleDiff } from './compareOracle'
import { clickhouseDiff } from './compareClickhouse'
import { mongoDiff } from './compareMongo'
import { sqliteDiff, sqliteScript } from './compareSqlite'
import { unitOf } from './oracle'
import { literal, quoteIdent } from './sql'
import type { ServerInfo } from './types'

export interface ColumnShape {
  name: string
  /** Everything that follows the name, exactly as the server would write it. */
  sql: string
  /** DuckDB: what is said about it. */
  comment?: string
  /** SQL Server keeps the default as a thing of its own, with a name. */
  ms?: { type: string; notNull: boolean; default: string; defaultName: string; defaultAuto: boolean; identity: string; computed: string; guid: boolean; comment: string }
  /** PostgreSQL changes each of these on its own. */
  pg?: { type: string; notNull: boolean; default: string; identity: '' | 'ALWAYS' | 'BY DEFAULT'; generated: boolean; comment: string; serial: boolean }
  /** Oracle changes each of these on its own too. The default comes with its word in front. */
  ora?: { type: string; notNull: boolean; default: string; identity: string; computed: string; comment: string }
}
export interface PartShape {
  kind: 'primary' | 'index' | 'foreign' | 'constraint'
  name: string
  /** MySQL: the line inside CREATE TABLE. PostgreSQL: the constraint, or the whole CREATE INDEX. */
  sql: string
  /** SQL Server: the name was made up by the server, so it says nothing. */
  auto?: boolean
  /** SQL Server: the SQL, cut where the name of the schema belongs. */
  local?: [string, string]
  /** SQL Server: the table in the same schema that a foreign key points at. */
  to?: string
  /** Oracle: the words before INDEX. */
  options?: string
}
export interface TableShape {
  name: string
  columns: ColumnShape[]
  parts: PartShape[]
  options: string
  partition: string
  /** MongoDB: each option on its own, as the shell writes it. */
  mongo?: Record<string, string>
  /** ClickHouse: what comes after the columns, by its word. */
  click?: Record<string, string>
}
export interface SchemaShape {
  flavor: ServerInfo['flavor']
  tables: TableShape[]
  /** PostgreSQL enums. */
  enums: { name: string; values: string[] }[]
  /** DuckDB: columns count with these. */
  sequences?: SequenceShape[]
  /** SQL Server has no path to look names up in, so statements name the schema. */
  schema?: string
  /** SQL Server: `ID` and `id` are the same name. */
  caseless?: boolean
  /** Views, routines and triggers, when they were asked for. */
  code?: CodeShape[]
}

/** What a schema looked like at some moment, kept on this computer to compare with later. */
export interface KeptShape { id: string; connectionId: string; database: string; schema: string; name: string; at: number; tables: number }
export const MAX_KEPT = 500

/** Notes are written from the side of the older version, and are read as news. */
export const asNews = (note: string): string => note.replace(/ is missing$/, ' is new').replace(/ is extra(?=$|,)/, ' is gone')

export interface TableDiff {
  name: string
  kind: 'table' | 'type' | 'sequence' | CodeKind
  /** Seen from the database that will change. */
  status: 'missing' | 'different' | 'extra'
  notes: string[]
  /** Applying it deletes a table or a column with what is in it. */
  loses: boolean
  /** Foreign keys go first and come back last, so that the order of the tables does not matter. */
  first: string[]
  main: string[]
  last: string[]
  /** Views and triggers that go before anything else, the last one first. */
  drops?: string[]
  /** What is written in SQL comes after the tables. */
  code?: string[]
  /** Routines that nothing uses any more go at the end. */
  after?: string[]
  /** How another difference would make this again. When this is dropped, it must not. */
  remade?: string
}

const my = (name: string): string => quoteIdent(name, 'mysql')
const pg = (name: string): string => quoteIdent(name, 'postgres')
const unquote = (name: string): string => name.replaceAll('``', '`')
const NAME = '`((?:[^`]|``)+)`'

/** Reads the output of SHOW CREATE TABLE. Lines are kept as they are, so nothing the server knows is lost. */
export function parseMysqlTable(name: string, createSql: string): TableShape {
  const lines: string[] = []
  let options = ''
  let inside = true
  for (const line of createSql.split('\n').slice(1)) {
    if (inside && /^\)/.test(line)) {
      inside = false
      options = line.slice(1).trim()
    } else if (!inside) options += `\n${line}`
    else if (/^ {2}(?:`|[A-Z])/.test(line)) lines.push(line.trim())
    else if (lines.length) lines[lines.length - 1] += `\n${line}` // The rest of an expression that has line breaks.
  }
  const shape: TableShape = { name, columns: [], parts: [], options: '', partition: '' }
  for (const raw of lines) {
    const line = raw.replace(/,$/, '')
    const column = new RegExp(`^${NAME} ([^]*)$`).exec(line)
    const constraint = new RegExp(`^CONSTRAINT ${NAME} (FOREIGN KEY)?`).exec(line)
    const index = new RegExp(`^(?:[A-Z]+ )?KEY ${NAME}`).exec(line)
    if (column) shape.columns.push({ name: unquote(column[1]!), sql: column[2]! })
    else if (constraint) shape.parts.push({ kind: constraint[2] ? 'foreign' : 'constraint', name: unquote(constraint[1]!), sql: line })
    else if (index) shape.parts.push({ kind: 'index', name: unquote(index[1]!), sql: line })
    else if (/^PRIMARY KEY/.test(line)) shape.parts.push({ kind: 'primary', name: 'PRIMARY', sql: line })
    else shape.parts.push({ kind: 'constraint', name: line, sql: line })
  }
  const split = /^([^]*?)\s*((?:\/\*!\d+\s*)?\bPARTITION BY\b[^]*)?$/.exec(options)!
  shape.options = split[1]!.replace(/\s*\bAUTO_INCREMENT=\d+/, '').trim()
  shape.partition = split[2] ?? ''
  return shape
}

/** MySQL 8 no longer writes the display width of whole numbers, which never meant anything. */
const plain = (sql: string): string => sql.replace(/^(tinyint|smallint|mediumint|int|bigint)\((\d+)\)/i, (all, type: string, width: string) => (type.toLowerCase() === 'tinyint' && width === '1' ? all : type))
/** The definition without a character set that only repeats what the collation or the table already says. */
function meaning(c: ColumnShape, options: string): string {
  const [set, collation] = charset(options)
  return plain(c.sql).replace(/^(\w+(?:\((?:'(?:[^']|'')*'|[^')])*\))?)((?: CHARACTER SET (\w+))?(?: COLLATE (\w+))?)/, (_all, type: string, _both: string, own?: string, order?: string) => {
    if (order) return order === collation ? type : `${type} COLLATE ${order}`
    return own && own !== set ? `${type} CHARACTER SET ${own}` : type
  })
}
const short = (sql: string): string => { const one = sql.replace(/\s+/g, ' '); return one.length > 90 ? `${one.slice(0, 90)}…` : one }
const byName = <T extends { name: string }>(list: T[]): Map<string, T> => new Map(list.map((x) => [x.name, x]))
const LABEL = { primary: 'Primary key', index: 'Index', foreign: 'Foreign key', constraint: 'Constraint' }
const partLabel = (p: PartShape): string => (p.kind === 'primary' ? LABEL.primary : `${LABEL[p.kind]} ${p.name}`)

/** The parts that differ, by whether they go, come, or both. */
function changedParts(want: TableShape, have: TableShape, notes: string[]): { drop: PartShape[]; add: PartShape[] } {
  const id = (p: PartShape): string => `${p.kind === 'index' ? 'index' : p.kind}/${p.name}`
  const wanted = new Map(want.parts.map((p) => [id(p), p]))
  const there = new Map(have.parts.map((p) => [id(p), p]))
  const drop: PartShape[] = []
  const add: PartShape[] = []
  for (const [key, p] of wanted) {
    const now = there.get(key)
    if (now?.sql === p.sql) continue
    notes.push(now ? `${partLabel(p)} differs` : `${partLabel(p)} is missing`)
    if (now) drop.push(now)
    add.push(p)
  }
  for (const [key, p] of there) {
    if (wanted.has(key)) continue
    notes.push(`${partLabel(p)} is extra`)
    drop.push(p)
  }
  return { drop, add }
}

const isText = (c: ColumnShape): boolean => /^(?:\w*char|\w*text|enum|set)\b/i.test(c.sql)
const charset = (options: string): [string, string] => [/\bCHARSET=(\w+)/.exec(options)?.[1] ?? '', /\bCOLLATE=(\w+)/.exec(options)?.[1] ?? '']
const otherOptions = (options: string): string => options.replace(/\s*(?:DEFAULT )?CHARSET=\w+/, '').replace(/\s*COLLATE=\w+/, '').trim()

function mysqlDiff(source: SchemaShape, target: SchemaShape): TableDiff[] {
  const targets = byName(target.tables)
  const sources = byName(source.tables)
  const dropPart = (p: PartShape): string => (p.kind === 'primary' ? 'DROP PRIMARY KEY' : p.kind === 'index' ? `DROP INDEX ${my(p.name)}` : p.kind === 'foreign' ? `DROP FOREIGN KEY ${my(p.name)}` : `DROP CONSTRAINT ${my(p.name)}`)
  const dropKey = (table: string, p: PartShape): string => `ALTER TABLE ${my(table)} ${dropPart(p)}`
  const addKey = (table: string, p: PartShape): string => `ALTER TABLE ${my(table)} ADD ${p.sql}`
  const out: TableDiff[] = []

  for (const want of source.tables) {
    const have = targets.get(want.name)
    const keys = want.parts.filter((p) => p.kind === 'foreign')
    if (!have) {
      const lines = [...want.columns.map((c) => `${my(c.name)} ${c.sql}`), ...want.parts.filter((p) => p.kind !== 'foreign').map((p) => p.sql)]
      out.push({
        name: want.name, kind: 'table', status: 'missing', notes: [], loses: false, first: [],
        main: [`CREATE TABLE ${my(want.name)} (\n  ${lines.join(',\n  ')}\n) ${want.options}${want.partition ? `\n${want.partition}` : ''}`.trimEnd()],
        last: keys.map((k) => addKey(want.name, k)),
      })
      continue
    }
    const notes: string[] = []
    const main: string[] = []
    const alter: string[] = []
    const changed = new Set<string>()
    const now = byName(have.columns)

    const [set, collation] = charset(want.options)
    const [oldSet, oldCollation] = charset(have.options)
    const convert = set !== oldSet || (collation !== oldCollation && collation !== '' && oldCollation !== '')
    if (convert) {
      notes.push(`Character set is ${oldCollation || oldSet}, not ${collation || set}`)
      main.push(`ALTER TABLE ${my(want.name)} CONVERT TO CHARACTER SET ${set}${collation ? ` COLLATE ${collation}` : ''}`)
      for (const c of have.columns) if (isText(c)) changed.add(c.name)
    }
    const wanted = byName(want.columns)
    let loses = false
    for (const c of have.columns) {
      if (wanted.has(c.name)) continue
      notes.push(`Column ${c.name} is extra`)
      alter.push(`DROP COLUMN ${my(c.name)}`)
      changed.add(c.name)
      loses = true
    }
    for (const [i, c] of want.columns.entries()) {
      const old = now.get(c.name)
      if (!old) {
        notes.push(`Column ${c.name} is missing`)
        alter.push(`ADD COLUMN ${my(c.name)} ${c.sql} ${i ? `AFTER ${my(want.columns[i - 1]!.name)}` : 'FIRST'}`)
      } else if (meaning(old, have.options) !== meaning(c, want.options)) {
        notes.push(`Column ${c.name} is ${short(old.sql)}, not ${short(c.sql)}`)
        alter.push(`MODIFY COLUMN ${my(c.name)} ${c.sql}`)
        changed.add(c.name)
      } else if (convert && isText(c)) alter.push(`MODIFY COLUMN ${my(c.name)} ${c.sql}`) // Converting can widen a text column.
    }
    const { drop, add } = changedParts(want, have, notes)
    alter.unshift(...drop.filter((p) => p.kind !== 'foreign').map(dropPart))
    alter.push(...add.filter((p) => p.kind !== 'foreign').map((p) => `ADD ${p.sql}`))
    if (otherOptions(want.options) !== otherOptions(have.options)) {
      notes.push(`Table options are ${otherOptions(have.options) || 'the defaults'}, not ${otherOptions(want.options) || 'the defaults'}`)
      const options = `${otherOptions(want.options)}${/\bCOMMENT=/.test(have.options) && !/\bCOMMENT=/.test(want.options) ? " COMMENT=''" : ''}`.trim()
      if (options) alter.push(options)
    }
    if (want.partition !== have.partition) notes.push('Partitions differ, which is left for you to change')

    const first = drop.filter((p) => p.kind === 'foreign').map((p) => dropKey(want.name, p))
    const last = add.filter((p) => p.kind === 'foreign').map((p) => addKey(want.name, p))
    // MySQL refuses to change a column while a foreign key uses it, on either side.
    if (changed.size) {
      const uses = (list: string | undefined): boolean => [...(list ?? '').matchAll(new RegExp(NAME, 'g'))].some((m) => changed.has(unquote(m[1]!)))
      for (const t of target.tables) {
        for (const k of t.parts) {
          if (k.kind !== 'foreign') continue
          const m = new RegExp(`FOREIGN KEY \\(([^)]*)\\) REFERENCES ${NAME} \\(([^)]*)\\)`).exec(k.sql)
          if (!m || !((t.name === want.name && uses(m[1])) || (unquote(m[2]!) === want.name && uses(m[3])))) continue
          const back = sources.get(t.name)?.parts.find((p) => p.kind === 'foreign' && p.name === k.name)
          first.push(dropKey(t.name, k))
          if (back) last.push(addKey(t.name, back))
        }
      }
    }
    if (alter.length) main.push(`ALTER TABLE ${my(want.name)}\n  ${alter.join(',\n  ')}`)
    if (notes.length) out.push({ name: want.name, kind: 'table', status: 'different', notes, loses, first, main, last })
  }
  for (const have of target.tables) {
    if (sources.has(have.name)) continue
    out.push({
      name: have.name, kind: 'table', status: 'extra', notes: [], loses: true, last: [], main: [`DROP TABLE ${my(have.name)}`],
      first: have.parts.filter((p) => p.kind === 'foreign').map((p) => dropKey(have.name, p)),
    })
  }
  return out
}

function postgresDiff(source: SchemaShape, target: SchemaShape): TableDiff[] {
  const targets = byName(target.tables)
  const sources = byName(source.tables)
  const add = (table: string, p: PartShape): string => (p.kind === 'index' ? p.sql : `ALTER TABLE ${pg(table)} ADD CONSTRAINT ${pg(p.name)} ${p.sql}`)
  const drop = (table: string, p: PartShape): string => (p.kind === 'index' ? `DROP INDEX ${pg(p.name)}` : `ALTER TABLE ${pg(table)} DROP CONSTRAINT ${pg(p.name)}`)
  const comment = (table: string, c: ColumnShape): string => `COMMENT ON COLUMN ${pg(table)}.${pg(c.name)} IS ${c.pg!.comment ? literal(c.pg!.comment, 'text', 'postgres') : 'NULL'}`
  // A new serial column brings its sequence along.
  const SERIAL: Record<string, string> = { smallint: 'smallserial', integer: 'serial', bigint: 'bigserial' }
  const define = (c: ColumnShape): string => `${pg(c.name)} ${c.pg!.serial && SERIAL[c.pg!.type] ? `${SERIAL[c.pg!.type]}${c.pg!.notNull ? ' NOT NULL' : ''}` : c.sql}`
  const out: TableDiff[] = []

  const enums = byName(target.enums)
  for (const want of source.enums) {
    const have = enums.get(want.name)
    const value = (v: string): string => literal(v, 'text', 'postgres')
    if (!have) {
      out.push({ name: want.name, kind: 'type', status: 'missing', notes: [], loses: false, first: [`CREATE TYPE ${pg(want.name)} AS ENUM (${want.values.map(value).join(', ')})`], main: [], last: [] })
      continue
    }
    const missing = want.values.filter((v) => !have.values.includes(v))
    const extra = have.values.filter((v) => !want.values.includes(v))
    if (!missing.length && !extra.length) continue
    out.push({
      name: want.name, kind: 'type', status: 'different', loses: false, main: [], last: [],
      notes: [...missing.map((v) => `Value ${v} is missing`), ...extra.map((v) => `Value ${v} is extra, and PostgreSQL cannot remove it`)],
      first: missing.map((v) => { const i = want.values.indexOf(v); return `ALTER TYPE ${pg(want.name)} ADD VALUE ${value(v)}${i ? ` AFTER ${value(want.values[i - 1]!)}` : have.values.length ? ` BEFORE ${value(have.values[0]!)}` : ''}` }),
    })
  }

  for (const want of source.tables) {
    const have = targets.get(want.name)
    const table = pg(want.name)
    if (!have) {
      const rest = want.parts.filter((p) => p.kind !== 'foreign')
      const inner = [...want.columns.map(define), ...rest.filter((p) => p.kind !== 'index').map((p) => `CONSTRAINT ${pg(p.name)} ${p.sql}`)]
      out.push({
        name: want.name, kind: 'table', status: 'missing', loses: false, first: [],
        notes: want.partition ? ['Its partitions are not created'] : [],
        main: [
          `CREATE TABLE ${table} (\n  ${inner.join(',\n  ')}\n)${want.partition ? ` PARTITION BY ${want.partition}` : ''}`,
          ...rest.filter((p) => p.kind === 'index').map((p) => p.sql), ...want.columns.filter((c) => c.pg!.comment).map((c) => comment(want.name, c)),
        ],
        last: want.parts.filter((p) => p.kind === 'foreign').map((p) => add(want.name, p)),
      })
      continue
    }
    const notes: string[] = []
    const main: string[] = []
    let loses = false
    const wanted = byName(want.columns)
    const now = byName(have.columns)
    for (const c of have.columns) {
      if (wanted.has(c.name)) continue
      notes.push(`Column ${c.name} is extra`)
      main.push(`ALTER TABLE ${table} DROP COLUMN ${pg(c.name)}`)
      loses = true
    }
    for (const c of want.columns) {
      const old = now.get(c.name)
      const fresh = `ALTER TABLE ${table} ADD COLUMN ${define(c)}`
      if (!old) {
        notes.push(`Column ${c.name} is missing`)
        main.push(fresh, ...(c.pg!.comment ? [comment(want.name, c)] : []))
        continue
      }
      const [a, b] = [old.pg!, c.pg!]
      if (old.sql !== c.sql) {
        notes.push(`Column ${c.name} is ${short(old.sql)}, not ${short(c.sql)}`)
        const column = `ALTER TABLE ${table} ALTER COLUMN ${pg(c.name)}`
        if (a.generated || b.generated) {
          // A computed column holds nothing of its own, so it can be made again.
          if (a.generated) main.push(`ALTER TABLE ${table} DROP COLUMN ${pg(c.name)}`, fresh)
          else notes.push(`Column ${c.name} should be computed, which is left for you to change`)
          continue
        }
        const type = a.type !== b.type
        const serial = (x: string): boolean => /^nextval\(/.test(x)
        if (a.identity && a.identity !== b.identity && !b.identity) main.push(`${column} DROP IDENTITY`)
        if (a.default && (type || a.default !== b.default)) main.push(`${column} DROP DEFAULT`)
        if (type) main.push(`${column} TYPE ${b.type} USING ${pg(c.name)}::${b.type.replace(/ COLLATE .*$/, '')}`)
        if (b.default && (type || a.default !== b.default)) {
          if (serial(b.default) && !serial(a.default)) notes.push(`Column ${c.name} takes its default from a sequence, which must exist`)
          main.push(`${column} SET DEFAULT ${b.default}`)
        }
        if (a.notNull !== b.notNull) main.push(`${column} ${b.notNull ? 'SET' : 'DROP'} NOT NULL`)
        if (b.identity && a.identity !== b.identity) main.push(a.identity ? `${column} SET GENERATED ${b.identity}` : `${column} ADD GENERATED ${b.identity} AS IDENTITY`)
      }
      if (a.comment !== b.comment) {
        notes.push(`The comment on ${c.name} differs`)
        main.push(comment(want.name, c))
      }
    }
    const parts = changedParts(want, have, notes)
    if (want.partition !== have.partition) notes.push('Partitioning differs, which is left for you to change')
    if (notes.length) {
      out.push({
        name: want.name, kind: 'table', status: 'different', notes, loses,
        first: parts.drop.filter((p) => p.kind === 'foreign').map((p) => drop(want.name, p)),
        main: [...parts.drop.filter((p) => p.kind !== 'foreign').map((p) => drop(want.name, p)), ...main, ...parts.add.filter((p) => p.kind !== 'foreign').map((p) => add(want.name, p))],
        last: parts.add.filter((p) => p.kind === 'foreign').map((p) => add(want.name, p)),
      })
    }
  }
  for (const have of target.tables) {
    if (sources.has(have.name)) continue
    out.push({
      name: have.name, kind: 'table', status: 'extra', notes: [], loses: true, last: [], main: [`DROP TABLE ${pg(have.name)}`],
      first: have.parts.filter((p) => p.kind === 'foreign').map((p) => drop(have.name, p)),
    })
  }
  return out
}

function mssqlDiff(source: SchemaShape, target: SchemaShape): TableDiff[] {
  const ms = (name: string): string => quoteIdent(name, 'mssql')
  const text = (value: string): string => literal(value, 'text', 'mssql')
  const schema = target.schema!
  const fold = (name: string): string => (target.caseless ? name.toLowerCase() : name)
  const on = (table: string): string => `${ms(schema)}.${ms(table)}`
  const mapped = <T extends { name: string }>(list: T[]): Map<string, T> => new Map(list.map((x) => [fold(x.name), x]))
  const targets = mapped(target.tables)
  const sources = mapped(source.tables)
  const full = (p: PartShape): string => (p.local ? p.local.join(`${ms(schema)}.`) : p.sql)
  const add = (table: string, p: PartShape): string => (p.kind === 'index' ? full(p) : `ALTER TABLE ${on(table)} ADD ${p.auto ? '' : `CONSTRAINT ${ms(p.name)} `}${full(p)}`)
  const drop = (table: string, p: PartShape): string => (p.kind === 'index' ? `DROP INDEX ${ms(p.name)} ON ${on(table)}` : `ALTER TABLE ${on(table)} DROP CONSTRAINT ${ms(p.name)}`)
  const label = (p: PartShape): string => (p.auto && p.kind !== 'primary' ? short(p.sql) : partLabel(p))
  const mentions = (sql: string, columns: Set<string>): boolean => { const all = fold(sql); return [...columns].some((c) => all.includes(ms(c))) }
  const defaults = (c: ColumnShape): string => (c.ms!.default ? `${c.ms!.defaultAuto ? '' : `CONSTRAINT ${ms(c.ms!.defaultName)} `}DEFAULT ${c.ms!.default}` : '')
  const define = (c: ColumnShape): string => {
    const x = c.ms!
    if (x.computed) return `${ms(c.name)} AS ${x.computed}`
    return [ms(c.name), x.type, x.identity && `IDENTITY(${x.identity})`, x.guid && 'ROWGUIDCOL', x.notNull ? 'NOT NULL' : 'NULL', defaults(c)].filter(Boolean).join(' ')
  }
  const comment = (table: string, column: string, old: string, value: string): string[] => {
    if (old === value) return []
    const place = `N'SCHEMA', ${text(schema)}, N'TABLE', ${text(table)}${column ? `, N'COLUMN', ${text(column)}` : ''}`
    return [`EXEC sys.${!value ? 'sp_dropextendedproperty' : old ? 'sp_updateextendedproperty' : 'sp_addextendedproperty'} N'MS_Description', ${value ? `${text(value)}, ` : ''}${place}`]
  }
  /** Finds the same key, index or constraint on the other side. Names that the server made up are not compared. */
  const twin = (p: PartShape, list: PartShape[]): PartShape | undefined => list.find((o) => o.kind === p.kind && (p.kind === 'primary' || (p.auto || o.auto ? o.sql === p.sql : fold(o.name) === fold(p.name))))
  const out: TableDiff[] = []

  for (const want of source.tables) {
    const have = targets.get(fold(want.name))
    const table = on(want.name)
    if (!have) {
      const rest = want.parts.filter((p) => p.kind !== 'foreign')
      const lines = [...want.columns.map(define), ...rest.filter((p) => p.kind !== 'index').map((p) => `${p.auto ? '' : `CONSTRAINT ${ms(p.name)} `}${p.sql}`)]
      const special = want.partition !== ''
      out.push({
        name: want.name, kind: 'table', status: 'missing', loses: false, first: [],
        notes: special ? [`It is ${want.partition}, which is left for you to create`] : [],
        main: special ? [] : [
          `CREATE TABLE ${table} (\n  ${lines.join(',\n  ')}\n)`, ...rest.filter((p) => p.kind === 'index').map(full),
          ...comment(want.name, '', '', want.options), ...want.columns.flatMap((c) => comment(want.name, c.name, '', c.ms!.comment)),
        ],
        last: special ? [] : want.parts.filter((p) => p.kind === 'foreign').map((p) => add(want.name, p)),
      })
      continue
    }
    const notes: string[] = []
    const renames: string[] = []
    let loses = false
    const wanted = mapped(want.columns)
    const now = mapped(have.columns)
    if (want.name !== have.name) {
      notes.push(`It is written ${have.name} there`)
      renames.push(`EXEC sys.sp_rename ${text(`${ms(schema)}.${ms(have.name)}`)}, ${text(want.name)}, N'OBJECT'`)
    }

    const dropColumns = new Set<string>()
    const alter: string[] = []
    const added: ColumnShape[] = []
    /** Columns that change, so nothing may use them meanwhile. */
    const touched = new Set<string>()
    const newDefault = new Set<string>()
    const comments = comment(want.name, '', have.options, want.options)
    if (comments.length) notes.push('The comment on the table differs')
    for (const c of have.columns) {
      if (wanted.has(fold(c.name))) continue
      notes.push(`Column ${c.name} is extra`)
      dropColumns.add(fold(c.name))
      touched.add(fold(c.name))
      if (!c.ms!.computed) loses = true
    }
    for (const c of want.columns) {
      const old = now.get(fold(c.name))
      if (!old) {
        notes.push(`Column ${c.name} is missing`)
        added.push(c)
        comments.push(...comment(want.name, c.name, '', c.ms!.comment))
        continue
      }
      const [a, b] = [old.ms!, c.ms!]
      if (old.name !== c.name) {
        notes.push(`Column ${c.name} is written ${old.name} there`)
        renames.push(`EXEC sys.sp_rename ${text(`${table}.${ms(old.name)}`)}, ${text(c.name)}, N'COLUMN'`)
      }
      if (a.comment !== b.comment) {
        notes.push(`The comment on ${c.name} differs`)
        // Making a computed column again loses its comment. That is put right further down.
        if (!a.computed) comments.push(...comment(want.name, c.name, a.comment, b.comment))
      }
      if (old.sql === c.sql) continue
      notes.push(`Column ${c.name} is ${short(old.sql)}, not ${short(c.sql)}`)
      if (a.computed) {
        dropColumns.add(fold(c.name))
        touched.add(fold(c.name))
        added.push(c)
        continue
      }
      if (b.computed || a.identity !== b.identity || (a.type === 'timestamp') !== (b.type === 'timestamp')) {
        notes.push(`SQL Server cannot change ${c.name} into that, so it is left for you`)
        continue
      }
      if (a.type !== b.type || a.notNull !== b.notNull) {
        touched.add(fold(c.name))
        alter.push(`ALTER TABLE ${table} ALTER COLUMN ${ms(c.name)} ${b.type} ${b.notNull ? 'NOT NULL' : 'NULL'}`)
      }
      if (a.guid !== b.guid) alter.push(`ALTER TABLE ${table} ALTER COLUMN ${ms(c.name)} ${b.guid ? 'ADD' : 'DROP'} ROWGUIDCOL`)
      if (a.default !== b.default) newDefault.add(fold(c.name))
    }
    // A computed column that uses one of these has to go too. It holds nothing of its own, so it can come back.
    for (let before = -1; before !== touched.size;) {
      before = touched.size
      for (const c of have.columns) {
        if (!c.ms!.computed || touched.has(fold(c.name)) || !mentions(c.ms!.computed, touched)) continue
        touched.add(fold(c.name))
        dropColumns.add(fold(c.name))
        added.push(wanted.get(fold(c.name))!)
      }
    }
    for (const c of added) {
      const old = now.get(fold(c.name))
      if (old) comments.push(...comment(want.name, c.name, '', c.ms!.comment))
    }
    const dropDefaults = have.columns.filter((c) => c.ms!.default && (touched.has(fold(c.name)) || newDefault.has(fold(c.name))))
    const addDefaults = want.columns.filter((c) => now.has(fold(c.name)) && c.ms!.default && (touched.has(fold(c.name)) || newDefault.has(fold(c.name))) && !added.includes(c) && !now.get(fold(c.name))!.ms!.identity)

    const dropped = new Set<PartShape>()
    const back = new Set<PartShape>()
    for (const p of want.parts) {
      const old = twin(p, have.parts)
      if (old?.sql === p.sql) continue
      notes.push(old ? `${label(p)} differs` : `${label(p)} is missing`)
      if (old) dropped.add(old)
      back.add(p)
    }
    for (const p of have.parts) {
      const goal = twin(p, want.parts)
      if (!goal) notes.push(`${label(p)} is extra`)
      if (goal && !mentions(p.sql, touched)) continue
      dropped.add(p)
      if (goal) back.add(goal)
    }

    const first = [...dropped].filter((p) => p.kind === 'foreign').map((p) => drop(have.name, p))
    const last = [...back].filter((p) => p.kind === 'foreign').map((p) => add(want.name, p))
    // Foreign keys elsewhere hold on to the columns and the key they point at.
    const keyGoes = [...dropped].some((p) => p.kind !== 'foreign' && /^(?:PRIMARY|UNIQUE|CREATE UNIQUE)/.test(p.sql))
    if (keyGoes || touched.size) {
      for (const t of target.tables) {
        for (const k of t.parts) {
          if (k.kind !== 'foreign' || k.to === undefined || fold(k.to) !== fold(have.name) || (t === have && dropped.has(k))) continue
          const other = sources.get(fold(t.name))
          const goal = other && twin(k, other.parts)
          first.push(drop(t.name, k))
          if (goal) last.push(add(other.name, goal))
        }
      }
    }
    const computedLast = (list: ColumnShape[]): ColumnShape[] => [...list.filter((c) => !c.ms!.computed), ...list.filter((c) => c.ms!.computed)]
    // Computed columns go before the ones they are made from.
    const going = [...dropColumns].map((c) => now.get(c)!).sort((x, y) => Number(Boolean(y.ms!.computed)) - Number(Boolean(x.ms!.computed)))
    const main = [
      ...renames, ...[...dropped].filter((p) => p.kind !== 'foreign').map((p) => drop(want.name, p)),
      ...dropDefaults.map((c) => `ALTER TABLE ${table} DROP CONSTRAINT ${ms(c.ms!.defaultName)}`),
      ...going.map((c) => `ALTER TABLE ${table} DROP COLUMN ${ms(c.name)}`), ...alter,
      ...computedLast(added).map((c) => `ALTER TABLE ${table} ADD ${define(c)}`),
      ...addDefaults.map((c) => `ALTER TABLE ${table} ADD ${defaults(c)} FOR ${ms(c.name)}`),
      ...[...back].filter((p) => p.kind !== 'foreign').map((p) => add(want.name, p)), ...comments,
    ]
    const special = want.partition !== have.partition || want.partition !== ''
    if (want.partition !== have.partition) notes.push(`It is ${have.partition || 'an ordinary table'}, not ${want.partition || 'an ordinary table'}`)
    if (special && notes.length) notes.push('Changes to such a table are left for you')
    if (notes.length) out.push({ name: want.name, kind: 'table', status: 'different', notes, loses: loses && !special, ...(special ? { first: [], main: [], last: [] } : { first, main, last }) })
  }
  for (const have of target.tables) {
    if (sources.has(fold(have.name))) continue
    const special = have.partition !== '' && have.partition !== 'partitioned'
    out.push({
      name: have.name, kind: 'table', status: 'extra', notes: special ? [`It is ${have.partition}, which is left for you to drop`] : [], loses: !special, last: [],
      main: special ? [] : [`DROP TABLE ${on(have.name)}`], first: special ? [] : have.parts.filter((p) => p.kind === 'foreign').map((p) => drop(have.name, p)),
    })
  }
  return out
}

/** What has to change in `target` to make it like `source`. */
export function compareSchemas(source: SchemaShape, target: SchemaShape): TableDiff[] {
  if (source.flavor === 'SQLite') return sqliteDiff(source, target)
  if (source.flavor === 'ClickHouse') return clickhouseDiff(source, target)
  if (source.flavor === 'MongoDB') return mongoDiff(source, target)
  const tables = source.flavor === 'DuckDB' ? duckdbDiff(source, target) : source.flavor === 'Oracle' ? oracleDiff(source, target) : source.flavor === 'SQL Server' ? mssqlDiff(source, target) : source.flavor === 'PostgreSQL' ? postgresDiff(source, target) : mysqlDiff(source, target)
  return [...tables, ...compareCode(source, target, tables)]
}

/** One script for the chosen differences, in an order that works whatever they point at. */
export function migrationScript(diffs: TableDiff[], schema: string, flavor: ServerInfo['flavor']): string {
  const postgres = flavor === 'PostgreSQL'
  const back = [...diffs].reverse()
  const drops = back.flatMap((d) => d.drops ?? [])
  const types = diffs.filter((d) => d.kind === 'type')
  const gone = new Set(diffs.map((d) => d.remade))
  // Something can be made again for several reasons. The last time is when all that it needs is there.
  const code = [...new Set(back.flatMap((d) => [...(d.code ?? [])].reverse()))].reverse().filter((sql) => !gone.has(sql))
  // Whatever is dropped to be made again must come back when a later part fails. New values of a type cannot be used in the same transaction.
  const whole = postgres && drops.length > 0
  const statements = [...new Set([
    ...(postgres ? [`SET search_path TO ${pg(schema)}`] : []),
    ...(postgres && diffs.some((d) => d.kind === 'function' || d.kind === 'procedure') ? ['SET check_function_bodies = off'] : []),
    ...types.flatMap((d) => d.first), ...(whole ? ['BEGIN'] : []), ...drops,
    ...diffs.flatMap((d) => d.first), ...diffs.flatMap((d) => d.main), ...diffs.flatMap((d) => d.last),
    ...code, ...back.flatMap((d) => d.after ?? []), ...(whole ? ['COMMIT'] : []),
  ])]
  if (flavor === 'SQLite') return sqliteScript(statements)
  // Names without a schema mean the one that is in use. Everything happens or nothing does.
  if (flavor === 'DuckDB') return statements.length ? [...(schema && schema !== 'main' ? [`USE ${quoteIdent(schema, 'duckdb')}`] : []), 'BEGIN TRANSACTION', ...statements, 'COMMIT'].map((s) => `${s};\n`).join('\n') : ''
  // A view or routine must be alone in its batch, and keeps every character of it.
  if (flavor === 'SQL Server') return statements.map((s) => `${s}\nGO\n`).join('\n')
  // Only a slash ends what has PL/SQL inside.
  if (flavor === 'Oracle') return statements.map((s) => (unitOf(s) ? `${s}\n/\n` : `${s};\n`)).join('\n')
  return statements.map((s) => (/^DELIMITER ;$/m.test(s.slice(-12)) ? `${s}\n` : `${s};\n`)).join('\n')
}
