/** Find and replace: in the rows that are loaded, and as one statement for a whole table. */
import { conditionSql, whereSql } from './rows'
import { literal, qualified, quoteIdent } from './sql'
import { isClipped, type BrowseRequest, type Cell, type Engine, type TableColumn, type TableDetail } from './types'

export interface Replacing {
  find: string
  replace: string
  /** Capitals count. */
  exact: boolean
  /** Only values that are the text from start to end. */
  whole: boolean
  /** None for every column with text. */
  column: string | null
}
/** Those that can take back a change after showing what it does. */
type Safe = 'mysql' | 'postgres' | 'mssql' | 'oracle' | 'sqlite' | 'duckdb'
const SAFE = new Set<Engine>(['mysql', 'postgres', 'mssql', 'oracle', 'sqlite', 'duckdb'])
export const replacesAll = (engine: Engine | undefined): engine is Safe => engine !== undefined && SAFE.has(engine)

const forRegex = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')

/** The columns that it looks in: text that people write, and not dates, ids or JSON that only show as text. */
export const textColumns = (detail: TableDetail, engine: Engine): TableColumn[] =>
  detail.columns.filter((c) => c.kind === 'text' && !c.generated && (!replacesAll(engine) || (engine === 'mssql' ? /char|sysname/i : /char|text|clob|string|^$/i).test(c.type)))

export function replaceIn(cell: Cell | undefined, r: Replacing): string | null {
  if (typeof cell !== 'string' || isClipped(cell) || !r.find) return null
  const pattern = new RegExp(r.whole ? `^${forRegex(r.find)}$` : forRegex(r.find), r.exact ? 'gu' : 'giu')
  const next = cell.replace(pattern, () => r.replace)
  return next === cell ? null : next
}

/** What is wrong with it, or null. */
export function replaceProblem(r: Replacing, engine: Engine, everywhere: boolean): string | null {
  if (!r.find) return 'Enter what to look for.'
  if (r.find === r.replace) return 'Both texts are the same.'
  if (everywhere && !r.exact && !r.whole && engine === 'sqlite') return 'SQLite replaces only text with the same capitals. Turn on Match capitals, or replace on this page.'
  return null
}

const text = (value: string, engine: Safe): string => literal(value, 'text', engine)
/** MySQL and SQL Server take A for a, unless they are told how to compare. */
const compared = (name: string, engine: Safe, exact: boolean): string =>
  engine === 'mysql' ? `CONVERT(${name} USING utf8mb4) COLLATE utf8mb4_${exact ? 'bin' : 'unicode_ci'}`
  : engine === 'mssql' ? `${name} COLLATE Latin1_General_100_${exact ? 'BIN2' : 'CI_AS'}` : name

function has(name: string, col: TableColumn, r: Replacing, engine: Safe): string {
  if (r.whole) {
    if (engine === 'oracle' && /clob$/i.test(col.type)) return r.exact ? conditionSql(name, col, { op: '=', value: r.find }, engine) : `DBMS_LOB.COMPARE(LOWER(${name}), LOWER(${text(r.find, engine)})) = 0`
    if (!r.exact && engine !== 'mysql' && engine !== 'mssql') return `LOWER(${name}) = LOWER(${text(r.find, engine)})`
    return `${compared(name, engine, r.exact)} = ${text(r.find, engine)}`
  }
  if (!r.exact && engine !== 'mysql' && engine !== 'mssql') return conditionSql(name, col, { op: 'contains', value: r.find }, engine)
  if (engine === 'mssql') return `CHARINDEX(${text(r.find, engine)}, ${compared(name, engine, r.exact)}) > 0`
  return `${engine === 'postgres' || engine === 'duckdb' ? 'strpos' : 'INSTR'}(${compared(name, engine, r.exact)}, ${text(r.find, engine)}) > 0`
}

function changed(name: string, col: TableColumn, r: Replacing, engine: Safe): string {
  const to = text(r.replace, engine)
  if (r.whole) return `CASE WHEN ${has(name, col, r, engine)} THEN ${engine === 'oracle' && /clob$/i.test(col.type) ? `TO_CLOB(${to})` : to} ELSE ${name} END`
  if (engine === 'mssql') return `REPLACE(${compared(name, engine, r.exact)}, ${text(r.find, engine)}, ${to})`
  if (r.exact || engine === 'sqlite') return `REPLACE(${name}, ${text(r.find, engine)}, ${to})`
  const pattern = forRegex(r.find)
  if (engine === 'oracle') return `REGEXP_REPLACE(${name}, ${text(pattern, engine)}, ${text(r.replace.replaceAll('\\', '\\\\'), engine)}, 1, 0, 'i')`
  // Both MySQL and MariaDB read the mark at the start of the pattern. Only MySQL gives a dollar sign a meaning, and both take one behind a backslash.
  if (engine === 'mysql') return `REGEXP_REPLACE(${name}, ${text(`(?i)${pattern}`, engine)}, ${text(r.replace.replace(/[\\$]/g, '\\$&'), engine)})`
  return `regexp_replace(${name}, ${text(pattern, engine)}, ${text(r.replace.replaceAll('\\', '\\\\'), engine)}, 'gi')`
}

/** One statement that changes every row that passes the filters, and leaves the others alone. */
export function replaceSql(r: Replacing, detail: TableDetail, request: Pick<BrowseRequest, 'filters' | 'rawWhere'>, engine: Safe): string {
  const columns = textColumns(detail, engine).filter((c) => r.column === null || c.name === r.column)
  if (!columns.length) throw new Error('There is no column with text to look in.')
  const named = columns.map((c) => [quoteIdent(c.name, engine), c] as const)
  const found = named.map(([name, c]) => has(name, c, r, engine))
  const only = whereSql({ schema: detail.schema, table: detail.name, sort: null, limit: 0, offset: 0, ...request }, detail, engine)
  return `UPDATE ${qualified(detail.schema, detail.name, engine)}\nSET ${named.map(([name, c]) => `${name} = ${changed(name, c, r, engine)}`).join(',\n    ')}\n${only ? `${only.trim()}\n  AND` : 'WHERE'} ${found.length > 1 ? `(${found.join('\n    OR ')})` : found[0]}`
}
