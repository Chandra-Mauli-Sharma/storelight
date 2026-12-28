/** Rules that the rows of a table should keep, and the queries that find the rows which do not. */
import { conditionSql, type SqlEngine } from './rows'
import { literal, qualified, quoteIdent } from './sql'
import { isClipped, isRelational, type Cell, type Engine, type TableColumn, type TableDetail } from './types'

export const CHECKS = {
  filled: 'is filled in', unique: 'has no value twice', oneOf: 'is one of', between: 'is between', email: 'is an email address', exists: 'exists in another table',
  recent: 'has something new', rows: 'has at least this many rows', rule: 'keeps this rule',
} as const
export type CheckKind = keyof typeof CHECKS
export interface DataCheck {
  id: string
  kind: CheckKind
  /** Empty for a check of the whole table. */
  column: string
  /** The values of a list. */
  values?: string[]
  min?: string
  max?: string
  /** For a value that must exist elsewhere. */
  table?: string
  /** The column there. */
  other?: string
  /** For something new: at most this many hours old. For rows: how many. */
  count?: number
  /** A condition in SQL that is true for every good row. */
  sql?: string
}
export interface TableChecks { connectionId: string; database: string; schema: string; table: string; checks: DataCheck[] }
export const sameTable = (a: Omit<TableChecks, 'checks'>, b: Omit<TableChecks, 'checks'>): boolean => a.connectionId === b.connectionId && a.database === b.database && a.schema === b.schema && a.table === b.table
export const canCheck = (engine: Engine | undefined): engine is SqlEngine => engine !== undefined && (isRelational(engine) || engine === 'clickhouse' || engine === 'bigquery' || engine === 'snowflake' || engine === 'trino' || engine === 'spanner' || engine === 'redshift' || engine === 'databricks' || engine === 'hana' || engine === 'db2')
export const wholeTable = (kind: CheckKind): boolean => kind === 'rows' || kind === 'rule'
export const MAX_CHECKS = 100

const short = (text: string): string => (text.length > 60 ? `${text.slice(0, 59)}…` : text)
/** What a check says, in words. */
export function checkText(c: DataCheck): string {
  switch (c.kind) {
    case 'filled': return `${c.column} is filled in`
    case 'unique': return `${c.column} has no value twice`
    case 'oneOf': return short(`${c.column} is ${(c.values ?? []).join(', ').replace(/, ([^,]*)$/, ' or $1')}`)
    case 'between': return c.min && c.max ? `${c.column} is between ${c.min} and ${c.max}` : c.min ? `${c.column} is at least ${c.min}` : `${c.column} is at most ${c.max ?? ''}`
    case 'email': return `${c.column} is an email address`
    case 'exists': return `${c.column} exists in ${c.table ?? ''}`
    case 'recent': return `${c.column} has something of the last ${c.count === 1 ? 'hour' : `${c.count ?? 24} hours`}`
    case 'rows': return `There ${c.count === 1 ? 'is at least 1 row' : `are at least ${(c.count ?? 1).toLocaleString('en-US')} rows`}`
    case 'rule': return short((c.sql ?? '').replace(/\s+/g, ' '))
  }
}

export function checkProblem(c: DataCheck, detail: Pick<TableDetail, 'columns'>): string | null {
  const column = detail.columns.find((x) => x.name === c.column)
  if (!wholeTable(c.kind) && !column) return c.column ? `The table has no column ${c.column}.` : 'Choose a column.'
  if (c.kind === 'oneOf' && !c.values?.length) return 'Enter the values that are allowed.'
  if (c.kind === 'between') {
    if (!c.min?.trim() && !c.max?.trim()) return 'Enter the lowest value, the highest, or both.'
    if (column!.kind === 'number' && [c.min, c.max].some((v) => v?.trim() && !Number.isFinite(Number(v)))) return 'Enter numbers.'
  }
  if (c.kind === 'exists' && !(c.table && c.other)) return 'Choose the table and the column there.'
  if (c.kind === 'recent') {
    if (column!.kind !== 'temporal') return 'This needs a column of dates.'
    if (!Number.isInteger(c.count) || c.count! < 1 || c.count! > 100_000) return 'Enter a number of hours.'
  }
  if (c.kind === 'rows' && (!Number.isInteger(c.count) || c.count! < 1)) return 'Enter a number of rows.'
  if (c.kind === 'rule') {
    if (!c.sql?.trim()) return 'Enter a condition.'
    if (/;|--|\/\*|(?:^|\s)#/.test(c.sql.replace(/'(?:[^']|'')*'/g, ''))) return 'Enter one condition, without a semicolon or a comment.'
  }
  return null
}

/** A moment this many hours ago, by the clock of the server. */
function ago(hours: number, engine: SqlEngine, type: string): string {
  switch (engine) {
    case 'mysql': return `NOW() - INTERVAL ${hours} HOUR`
    case 'mssql': return `DATEADD(hour, -${hours}, ${/offset/i.test(type) ? 'SYSDATETIMEOFFSET()' : 'SYSDATETIME()'})`
    case 'oracle': return `SYSTIMESTAMP - NUMTODSINTERVAL(${hours}, 'HOUR')`
    case 'sqlite': return `datetime('now', '-${hours} hours')`
    case 'spanner':
    case 'bigquery': return engine === 'spanner' || /^timestamp/i.test(type) ? `TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL ${hours} HOUR)` : `DATETIME_SUB(CURRENT_DATETIME(), INTERVAL ${hours} HOUR)`
    case 'db2': return `CURRENT TIMESTAMP - ${hours} HOURS`
    case 'hana': return `ADD_SECONDS(CURRENT_TIMESTAMP, -${hours * 3600})`
    case 'databricks': return `CURRENT_TIMESTAMP() - INTERVAL ${hours} HOURS`
    case 'redshift': return /with time zone|timestamptz/i.test(type) ? `DATEADD(hour, -${hours}, SYSDATE)::timestamptz` : `DATEADD(hour, -${hours}, SYSDATE)`
    case 'snowflake': return `DATEADD(hour, -${hours}, CURRENT_TIMESTAMP())`
    case 'trino': return `current_timestamp - INTERVAL '${hours}' HOUR`
    case 'clickhouse': return `now() - INTERVAL ${hours} HOUR`
    default: return /with(?: local)? time zone|timestamptz/i.test(type) ? `now() - INTERVAL '${hours} hours'` : `now()::timestamp - INTERVAL '${hours} hours'`
  }
}

/** The condition that is true for a row which breaks the rule, or null when the rule is about the whole table. */
function badRows(c: DataCheck, detail: TableDetail, engine: SqlEngine): string | null {
  const column = detail.columns.find((x) => x.name === c.column) as TableColumn
  const name = column && quoteIdent(column.name, engine)
  switch (c.kind) {
    case 'filled': return column.kind === 'text' && engine !== 'oracle' ? `(${name} IS NULL OR ${name} = '')` : `${name} IS NULL`
    // An empty value belongs to no list, and is a question for "is filled in".
    case 'oneOf': return `${name} NOT IN (${c.values!.map((v) => literal(v, column.kind, engine)).join(', ')})`
    case 'between': {
      const parts = [...(c.min?.trim() ? [conditionSql(name, column, { op: '<', value: c.min.trim() }, engine)] : []), ...(c.max?.trim() ? [conditionSql(name, column, { op: '>', value: c.max.trim() }, engine)] : [])]
      return parts.length > 1 ? `(${parts.join(' OR ')})` : parts[0]!
    }
    case 'email': return `(${name} NOT LIKE '%_@_%._%' OR ${name} LIKE '% %')`
    // Not every version of ClickHouse can look at the row outside from within.
    case 'exists': return engine === 'clickhouse' ? `${name} IS NOT NULL AND ${name} NOT IN (SELECT ${quoteIdent(c.other!, engine)} FROM ${qualified(detail.schema, c.table!, engine)} WHERE ${quoteIdent(c.other!, engine)} IS NOT NULL)`
      : `${name} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${qualified(detail.schema, c.table!, engine)} o WHERE o.${quoteIdent(c.other!, engine)} = t.${name})`
    // A condition that is neither true nor false, because of a missing value, is no mistake either.
    case 'rule': return `NOT (${c.sql!.trim()})`
    default: return null
  }
}

/** Counts what is wrong for one check. The answer is one number. */
function countWrong(c: DataCheck, detail: TableDetail, engine: SqlEngine): string {
  const from = `${qualified(detail.schema, detail.name, engine)} t`
  const column = detail.columns.find((x) => x.name === c.column)
  const name = column && quoteIdent(column.name, engine)
  if (c.kind === 'rows') return `SELECT CASE WHEN count(*) < ${c.count} THEN ${c.count} - count(*) ELSE 0 END AS wrong FROM ${from}`
  if (c.kind === 'unique') return `SELECT count(*) AS wrong FROM (SELECT ${name} AS v FROM ${from} WHERE ${name} IS NOT NULL GROUP BY ${name} HAVING count(*) > 1) d`
  if (c.kind === 'recent') {
    const latest = engine === 'sqlite' ? `datetime(max(${name}))` : `max(${name})`
    return `SELECT CASE WHEN ${latest} >= ${ago(c.count!, engine, column!.type)} THEN 0 ELSE 1 END AS wrong FROM ${from}`
  }
  return `SELECT count(*) AS wrong FROM ${from} WHERE ${badRows(c, detail, engine)}`
}

/** One row for each check that finds something wrong. No rows means that everything is fine. */
export function checksSql(checks: DataCheck[], detail: TableDetail, engine: SqlEngine, all = false): string {
  // Oracle and SQL Server want the columns named in the first of the parts.
  const parts = checks.map((c, i) => `  SELECT ${i + 1} AS nr, ${literal(checkText(c), 'text', engine)} AS problem, ${engine === 'clickhouse' ? 'toInt64(ifNull(' : ''}(${countWrong(c, detail, engine)})${engine === 'clickhouse' ? ', 0))' : ''} AS wrong${engine === 'oracle' ? ' FROM dual' : engine === 'db2' ? ' FROM SYSIBM.SYSDUMMY1' : engine === 'hana' ? ' FROM DUMMY' : ''}`)
  const wrong = all ? '' : '\nWHERE wrong > 0'
  return `SELECT ${all ? 'nr, ' : ''}problem, wrong FROM (\n${parts.join('\n  UNION ALL\n')}\n) checks${wrong}\nORDER BY ${all ? 'nr' : 'wrong DESC'}`
}
/** The rows that break one check, or null when there are none to show. */
export function wrongRowsSql(c: DataCheck, detail: TableDetail, engine: SqlEngine): string | null {
  const from = `${qualified(detail.schema, detail.name, engine)} t`
  if (c.kind === 'unique') {
    const name = quoteIdent(c.column, engine)
    return `SELECT * FROM ${from}\nWHERE ${name} IN (SELECT ${name} FROM ${qualified(detail.schema, detail.name, engine)} WHERE ${name} IS NOT NULL GROUP BY ${name} HAVING count(*) > 1)\nORDER BY ${name}`
  }
  const bad = badRows(c, detail, engine)
  return bad && `SELECT * FROM ${from}\nWHERE ${bad}`
}

/** Checks that the first rows of a table already keep, so they are likely to be meant. */
export function suggestChecks(detail: TableDetail, rows: Cell[][], tables: { name: string; key: string | null }[] = []): Omit<DataCheck, 'id'>[] {
  const out: Omit<DataCheck, 'id'>[] = []
  const keys = new Set(detail.foreignKeys.flatMap((k) => k.columns))
  const alone = new Set(detail.indexes.filter((i) => i.unique && i.columns.length === 1).map((i) => i.columns[0]!))
  for (const [i, column] of detail.columns.entries()) {
    const values = rows.map((r) => r[i]).map((v) => (v === undefined || v === null ? null : isClipped(v) ? v.preview : v))
    const full = values.filter((v): v is string => v !== null && v !== '')
    if (rows.length < 5 || !full.length) continue
    const different = new Set(full)
    if (column.nullable && full.length === rows.length) out.push({ kind: 'filled', column: column.name })
    if (column.kind === 'text' && full.every((v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v))) out.push({ kind: 'email', column: column.name })
    if (/(?:^|_)(?:code|sku|email|slug|reference|number|uuid)$/i.test(column.name) && !alone.has(column.name) && detail.rowKey[0] !== column.name && different.size === full.length && full.length >= 20) out.push({ kind: 'unique', column: column.name })
    if (column.kind === 'text' && !/^enum/i.test(column.type) && different.size >= 2 && different.size <= 8 && full.length >= different.size * 5 && full.every((v) => v.length <= 40)) out.push({ kind: 'oneOf', column: column.name, values: [...different].sort() })
    if (column.kind === 'number' && !keys.has(column.name) && /(?:amount|price|total|quantity|qty|count|cost|age|stock|weight|rating|percent)/i.test(column.name) && full.every((v) => Number(v) >= 0)) out.push({ kind: 'between', column: column.name, min: '0', max: '' })
    if (!keys.has(column.name) && !detail.rowKey.includes(column.name)) {
      const about = /^(.+?)_?id$/i.exec(column.name)?.[1]?.toLowerCase()
      const other = about && tables.find((t) => t.key && t.name !== detail.name && [about, `${about}s`, `${about}es`, about.replace(/y$/, 'ies')].includes(t.name.toLowerCase()))
      if (other) out.push({ kind: 'exists', column: column.name, table: other.name, other: other.key! })
    }
  }
  return out
}
