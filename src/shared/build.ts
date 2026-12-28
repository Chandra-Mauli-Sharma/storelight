/** Writes a SELECT from choices, for people who would rather click than type. */
import type { DiagramKey } from './diagram'
import { sqlName } from './entities'
import { conditionSql, type SqlEngine } from './rows'
import { firstRows } from './sql'
import { inCapitals, type ColumnFilter, type ColumnKind } from './types'

export type How = 'value' | 'count' | 'different' | 'sum' | 'avg' | 'min' | 'max' | 'day' | 'month' | 'year'
export const HOWS: Record<How, string> = { value: 'As it is', count: 'Count', different: 'Count different', sum: 'Sum', avg: 'Average', min: 'Lowest', max: 'Highest', day: 'By day', month: 'By month', year: 'By year' }
const SUMMING = new Set<How>(['count', 'different', 'sum', 'avg', 'min', 'max'])
export const sums = (how: How): boolean => SUMMING.has(how)
/** What can be done with a column of this kind. */
export const howsFor = (kind: ColumnKind): How[] => ['value', ...(kind === 'number' ? (['sum', 'avg', 'min', 'max'] as const) : kind === 'temporal' ? (['day', 'month', 'year', 'min', 'max'] as const) : []), 'count', 'different']

export interface BuiltTable {
  /** How the rest of the query calls it. */
  as: string
  schema: string
  name: string
  /** The first table has none. `with` is the name of a table above it. */
  join?: { all: boolean; with: string; on: { own: string; other: string }[] }
}
export interface BuiltColumn {
  id: string
  table: string
  /** Empty for the number of rows. */
  column: string
  how: How
  sort?: 'up' | 'down'
}
export interface BuiltFilter extends Omit<ColumnFilter, 'column'> {
  id: string
  /** A column of a table, or the outcome of a column above that sums up. */
  on: { table: string; column: string } | { pick: string }
}
export interface Built {
  tables: BuiltTable[]
  columns: BuiltColumn[]
  filters: BuiltFilter[]
  /** One of the filters is enough. */
  any: boolean
  different: boolean
  limit: number | null
}
export const EMPTY_BUILD: Built = { tables: [], columns: [], filters: [], any: false, different: false, limit: 100 }

/** A name for a table that no other one in the query has. */
export function nameFor(table: string, tables: BuiltTable[]): string {
  const taken = new Set(tables.map((t) => t.as.toLowerCase()))
  let as = table
  for (let n = 2; taken.has(as.toLowerCase()); n++) as = `${table}_${n}`
  return as
}

/** The tables that a foreign key links to those that are there. */
export function linkedTables(built: Built, keys: DiagramKey[], schema: string): { table: BuiltTable; label: string }[] {
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
  const seen = new Set<string>()
  return built.tables.filter((t) => t.schema === schema).flatMap((t) => keys.flatMap((k) => {
    if (!k.refColumns.length) return []
    const out: { name: string; on: { own: string; other: string }[] }[] = []
    if (same(k.table, t.name)) out.push({ name: k.refTable, on: k.columns.map((c, i) => ({ own: k.refColumns[i]!, other: c })) })
    if (same(k.refTable, t.name)) out.push({ name: k.table, on: k.columns.map((c, i) => ({ own: c, other: k.refColumns[i]! })) })
    return out.flatMap(({ name, on }) => {
      const there = built.tables.some((x) => same(x.name, name) && x.join?.with === t.as && JSON.stringify(x.join.on) === JSON.stringify(on))
        // The link that brought this table here is there already, seen from its other end.
        || (t.join !== undefined && same(built.tables.find((x) => x.as === t.join!.with)?.name ?? '', name) && JSON.stringify(t.join.on.map((o) => ({ own: o.other, other: o.own }))) === JSON.stringify(on))
      const id = JSON.stringify([t.as, name, on])
      if (there || seen.has(id)) return []
      seen.add(id)
      return [{ table: { as: nameFor(name, built.tables), schema, name, join: { all: false, with: t.as, on } }, label: `${name}, by ${on.map((o) => o.other === o.own ? o.own : `${o.own} = ${t.as}.${o.other}`).join(' and ')}` }]
    })
  }))
}

/** Takes a table out, with everything that hangs on it. */
export function withoutTable(built: Built, as: string): Built {
  const gone = new Set([as])
  // A table can only be joined to one above it.
  for (const t of built.tables) if (t.join && gone.has(t.join.with)) gone.add(t.as)
  return withoutColumns({ ...built, tables: built.tables.filter((t) => !gone.has(t.as)), filters: built.filters.filter((f) => !('table' in f.on) || !gone.has(f.on.table)) }, (c) => gone.has(c.table))
}
export function withoutColumns(built: Built, gone: (column: BuiltColumn) => boolean): Built {
  const columns = built.columns.filter((c) => !gone(c))
  return { ...built, columns, filters: built.filters.filter((f) => !('pick' in f.on) || columns.some((c) => c.id === (f.on as { pick: string }).pick && sums(c.how))) }
}

const PERIODS: Record<SqlEngine, Record<'day' | 'month' | 'year', (x: string) => string>> = {
  mysql: { day: (x) => `DATE(${x})`, month: (x) => `DATE_FORMAT(${x}, '%Y-%m')`, year: (x) => `YEAR(${x})` },
  postgres: { day: (x) => `${x}::date`, month: (x) => `to_char(${x}, 'YYYY-MM')`, year: (x) => `EXTRACT(YEAR FROM ${x})` },
  sqlite: { day: (x) => `date(${x})`, month: (x) => `strftime('%Y-%m', ${x})`, year: (x) => `strftime('%Y', ${x})` },
  mssql: { day: (x) => `CAST(${x} AS date)`, month: (x) => `FORMAT(${x}, 'yyyy-MM')`, year: (x) => `YEAR(${x})` },
  clickhouse: { day: (x) => `toDate(${x})`, month: (x) => `formatDateTime(${x}, '%Y-%m')`, year: (x) => `toYear(${x})` },
  oracle: { day: (x) => `TO_CHAR(${x}, 'YYYY-MM-DD')`, month: (x) => `TO_CHAR(${x}, 'YYYY-MM')`, year: (x) => `EXTRACT(YEAR FROM ${x})` },
  bigquery: { day: (x) => `DATE(${x})`, month: (x) => `FORMAT_DATE('%Y-%m', DATE(${x}))`, year: (x) => `EXTRACT(YEAR FROM ${x})` },
  spanner: { day: (x) => `DATE(${x})`, month: (x) => `FORMAT_DATE('%Y-%m', DATE(${x}))`, year: (x) => `EXTRACT(YEAR FROM ${x})` },
  db2: { day: (x) => `DATE(${x})`, month: (x) => `VARCHAR_FORMAT(${x}, 'YYYY-MM')`, year: (x) => `YEAR(${x})` },
  hana: { day: (x) => `TO_DATE(${x})`, month: (x) => `TO_VARCHAR(${x}, 'YYYY-MM')`, year: (x) => `YEAR(${x})` },
  databricks: { day: (x) => `TO_DATE(${x})`, month: (x) => `DATE_FORMAT(${x}, 'yyyy-MM')`, year: (x) => `YEAR(${x})` },
  redshift: { day: (x) => `CAST(${x} AS date)`, month: (x) => `TO_CHAR(${x}, 'YYYY-MM')`, year: (x) => `EXTRACT(YEAR FROM ${x})` },
  snowflake: { day: (x) => `TO_DATE(${x})`, month: (x) => `TO_CHAR(${x}, 'YYYY-MM')`, year: (x) => `YEAR(${x})` },
  trino: { day: (x) => `CAST(${x} AS date)`, month: (x) => `date_format(${x}, '%Y-%m')`, year: (x) => `year(${x})` },
  duckdb: { day: (x) => `CAST(${x} AS DATE)`, month: (x) => `strftime(${x}, '%Y-%m')`, year: (x) => `year(${x})` },
}
/** Numbers are written without quotes, because people read this and go on from it. */
function condition(name: string, col: { name: string; kind: ColumnKind }, f: BuiltFilter, engine: SqlEngine): string {
  if (col.kind !== 'number' || engine === 'sqlite' || !/^[<>=!]/.test(f.op)) return conditionSql(name, col, f, engine)
  const value = f.value.trim()
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) throw new Error(`"${value}" is not a number.`)
  return `${name} ${f.op === '!=' ? '<>' : f.op} ${value}`
}
const NEEDS_NOTHING: ReadonlySet<ColumnFilter['op']> = new Set(['is null', 'is not null'])

/** The query, or null while there is no table. `kindOf` tells what a column holds. Fails when a value does not fit its column. */
export function buildSql(built: Built, engine: SqlEngine, main: string, kindOf: (as: string, column: string) => ColumnKind): string | null {
  const first = built.tables[0]
  if (!first) return null
  const id = (name: string): string => sqlName(name, engine)
  const several = built.tables.length > 1
  const place = (as: string, column: string): string => (several ? `${id(as)}.${id(column)}` : id(column))
  const source = (t: BuiltTable): string => `${t.schema && t.schema !== main ? `${id(t.schema)}.` : ''}${id(t.name)}${t.as === t.name ? '' : `${engine === 'oracle' ? '' : ' AS'} ${id(t.as)}`}`
  const value = (c: BuiltColumn): string => {
    if (!c.column) return 'COUNT(*)'
    const x = place(c.table, c.column)
    switch (c.how) {
      case 'value': return x
      case 'different': return `COUNT(DISTINCT ${x})`
      case 'day': case 'month': case 'year': return PERIODS[engine][c.how](x)
      default: return `${c.how.toUpperCase()}(${x})`
    }
  }
  // Names of results are different from each other, so that a file or a chart can tell them apart.
  const taken = new Set<string>()
  const named = built.columns.map((c) => {
    const plain = c.how === 'value' && c.column !== ''
    const own = !c.column ? 'rows_count' : plain ? c.column : `${c.how === 'different' ? 'different' : c.how}_${c.column}`
    // Without quotes, Oracle and Snowflake write every name in capitals.
    const wish = inCapitals(engine) && !plain ? own.toUpperCase() : own
    let name = wish
    if (taken.has(name.toLowerCase())) name = `${c.table}_${wish}`
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${wish}_${n}`
    taken.add(name.toLowerCase())
    return { c, sql: value(c), name: plain && name === c.column ? null : id(name) }
  })
  const picked = named.length ? named.map((n) => `${n.sql}${n.name ? ` AS ${n.name}` : ''}`) : [several ? `${id(first.as)}.*` : '*']
  const top = built.limit !== null && engine === 'mssql' ? ` TOP (${Math.trunc(built.limit)})` : ''
  const lines = [`SELECT${built.different ? ' DISTINCT' : ''}${top}${picked.length > 1 ? `\n  ${picked.join(',\n  ')}` : ` ${picked[0]}`}`, `FROM ${source(first)}`]
  for (const t of built.tables.slice(1)) lines.push(`${t.join!.all ? 'LEFT JOIN' : 'JOIN'} ${source(t)} ON ${t.join!.on.map((o) => `${place(t.as, o.own)} = ${place(t.join!.with, o.other)}`).join(' AND ')}`)

  const conditions = (having: boolean): string[] => built.filters.flatMap((f) => {
    if ('pick' in f.on !== having || (!f.value.trim() && !NEEDS_NOTHING.has(f.op))) return []
    if ('pick' in f.on) {
      const { pick } = f.on
      const n = named.find((x) => x.c.id === pick)
      if (!n) return []
      const kind = n.c.how === 'min' || n.c.how === 'max' ? kindOf(n.c.table, n.c.column) : 'number'
      return [condition(n.sql, { name: n.c.column || 'the number of rows', kind }, f, engine)]
    }
    return [condition(place(f.on.table, f.on.column), { name: f.on.column, kind: kindOf(f.on.table, f.on.column) }, f, engine)]
  })
  const joined = (all: string[]): string => all.join(built.any ? '\n  OR ' : '\n  AND ')
  const where = conditions(false)
  if (where.length) lines.push(`WHERE ${joined(where)}`)
  const summed = named.some((n) => sums(n.c.how) || !n.c.column)
  const groups = summed ? named.filter((n) => !sums(n.c.how) && n.c.column).map((n) => n.sql) : []
  if (groups.length) lines.push(`GROUP BY ${[...new Set(groups)].join(', ')}`)
  const having = conditions(true)
  if (having.length) lines.push(`HAVING ${joined(having)}`)
  const order = named.filter((n) => n.c.sort).map((n) => `${n.name ?? n.sql}${n.c.sort === 'down' ? ' DESC' : ''}`)
  if (order.length) lines.push(`ORDER BY ${order.join(', ')}`)
  if (built.limit !== null && engine !== 'mssql') lines.push(firstRows(Math.trunc(built.limit), engine).trim())
  return lines.join('\n')
}
