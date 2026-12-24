/** What a look at the keys, indexes and sizes of a database says about it. */
import { qualified, quoteIdent } from './sql'
import type { Engine } from './types'

export interface CheckTable {
  name: string
  rows: number | null
  bytes: number | null
  hasKey: boolean
  /** Its rows are kept in partitions. */
  partitioned?: boolean
  /** A storage engine that loses changes in a crash. */
  storage?: string
  /** Old versions of rows that still take room. */
  dead?: number
}
export interface CheckIndex {
  table: string
  name: string
  columns: string[]
  primary: boolean
  unique: boolean
  /** A constraint or another table needs it. */
  needed: boolean
  /** Holds every row in the plain order of its columns, so that a longer one can take its place. */
  plain: boolean
  /** Can find rows by its first columns. */
  finds: boolean
  bytes: number | null
  /** How often the server read it, or null when that is not counted. */
  uses: number | null
  /** Was not finished, so that it only costs time. */
  broken?: boolean
}
export interface CheckKey { table: string; columns: string[]; refTable: string }
/** A column that counts up, with its last number. */
export interface CheckCounter { table: string; column: string; type: string; last: string }
export interface CheckReport {
  tables: CheckTable[]
  indexes: CheckIndex[]
  keys: CheckKey[]
  counters: CheckCounter[]
  /** Since when the server counts how often indexes are used, or null when it does not say. */
  since: string | null
}

export type FindingKind = 'counter' | 'broken' | 'no-key' | 'storage' | 'no-index' | 'dead' | 'double' | 'unused'
export interface Finding {
  kind: FindingKind
  table: string
  what: string
  /** What fixes it, or null when that needs a decision first. */
  sql: string | null
  bytes: number | null
}

const MAX_OF: Record<string, bigint> = { tinyint: 127n, smallint: 32767n, mediumint: 8388607n, int: 2147483647n, integer: 2147483647n, bigint: 9223372036854775807n }
/** How much of its numbers a counting column has used, from 0 to 1, or null for a type without such a limit. */
export function usedUp(counter: CheckCounter, engine: Engine): number | null {
  const name = /^[a-z]+/.exec(counter.type.toLowerCase())?.[0] ?? ''
  let max = MAX_OF[name]
  if (max === undefined || !/^\d+$/.test(counter.last)) return null
  if (engine === 'mssql' && name === 'tinyint') max = 255n
  if (/unsigned/i.test(counter.type)) max = max * 2n + 1n
  return Number((BigInt(counter.last) * 10_000n) / max) / 10_000
}

const starts = (long: string[], short: string[]): boolean => short.length <= long.length && short.every((c, i) => long[i] === c)
const list = (columns: string[]): string => columns.join(', ')

// The longest name that every server takes, with room for the ending.
export const indexNameOf = (table: string, columns: string[]): string => `${`${table}_${columns.join('_')}`.slice(0, 56)}_idx`

export function dropIndexSql(schema: string, index: Pick<CheckIndex, 'table' | 'name'>, engine: Engine, partitioned: boolean): string {
  const name = quoteIdent(index.name, engine)
  if (engine === 'postgres') return `DROP INDEX ${partitioned ? '' : 'CONCURRENTLY '}${qualified(schema, index.name, engine)};`
  if (engine === 'duckdb' || engine === 'oracle') return `DROP INDEX ${qualified(schema, index.name, engine)};`
  return engine === 'sqlite' ? `DROP INDEX ${name};` : `DROP INDEX ${name} ON ${qualified(schema, index.table, engine)};`
}
export function createIndexSql(schema: string, table: string, columns: string[], engine: Engine, partitioned: boolean): string {
  const name = quoteIdent(indexNameOf(table, columns), engine)
  return `CREATE INDEX ${engine === 'postgres' && !partitioned ? 'CONCURRENTLY ' : ''}${name} ON ${engine === 'sqlite' ? quoteIdent(table, engine) : qualified(schema, table, engine)} (${columns.map((c) => quoteIdent(c, engine)).join(', ')});`
}

export function findingsOf(report: CheckReport, schema: string, engine: Engine): Finding[] {
  const out: Finding[] = []
  const tables = new Map(report.tables.map((t) => [t.name, t]))
  const split = (table: string): boolean => tables.get(table)?.partitioned === true
  const byTable = Map.groupBy(report.indexes, (i) => i.table)

  for (const c of report.counters) {
    const used = usedUp(c, engine)
    if (used !== null && used >= 0.7) out.push({ kind: 'counter', table: c.table, what: `${c.column} (${c.type}) has used ${Math.floor(used * 100)}% of its numbers. The last one is ${c.last}.`, sql: null, bytes: null })
  }
  for (const t of report.tables) {
    if (!t.hasKey) out.push({ kind: 'no-key', table: t.name, what: t.rows === null ? '' : t.rows === 0 ? 'No rows yet' : `About ${t.rows.toLocaleString('en')} ${t.rows === 1 ? 'row' : 'rows'}`, sql: null, bytes: t.bytes })
    if (t.storage) out.push({ kind: 'storage', table: t.name, what: `Stored as ${t.storage}`, sql: `ALTER TABLE ${qualified(schema, t.name, engine)} ENGINE = InnoDB;`, bytes: t.bytes })
    if (t.dead !== undefined && t.dead >= 10_000 && t.dead > (t.rows ?? 0) * 0.2) out.push({ kind: 'dead', table: t.name, what: `${t.dead.toLocaleString('en')} old rows beside ${(t.rows ?? 0).toLocaleString('en')} current ones`, sql: `VACUUM (ANALYZE) ${qualified(schema, t.name, engine)};`, bytes: t.bytes })
  }
  const told = new Set<CheckIndex>()
  for (const i of report.indexes) if (i.broken) { told.add(i); out.push({ kind: 'broken', table: i.table, what: `${i.name} on ${list(i.columns)}`, sql: dropIndexSql(schema, i, engine, split(i.table)), bytes: i.bytes }) }

  for (const k of report.keys) {
    const same = (columns: string[]): boolean => k.columns.every((c) => columns.slice(0, k.columns.length).includes(c))
    if (byTable.get(k.table)?.some((i) => i.finds && !i.broken && same(i.columns))) continue
    // Two keys on the same column need only one index.
    if (out.some((f) => f.kind === 'no-index' && f.table === k.table && f.what.startsWith(`${list(k.columns)} points at `))) continue
    out.push({ kind: 'no-index', table: k.table, what: `${list(k.columns)} points at ${k.refTable}`, sql: createIndexSql(schema, k.table, k.columns, engine, split(k.table)), bytes: tables.get(k.table)?.bytes ?? null })
  }

  // An index that makes another one needless has to stay, so it is never called unused as well.
  const stays = new Set<CheckIndex>()
  for (const all of byTable.values()) {
    const plain = all.filter((i) => i.plain && !i.broken)
    for (const a of plain) {
      if (a.primary || a.needed) continue
      const better = plain.find((b) => {
        if (b === a || (a.unique && (!b.unique || b.columns.length !== a.columns.length)) || !starts(b.columns, a.columns)) return false
        // Of two that are the same, the one that is needed for more stays, and otherwise the first by name.
        const equal = b.columns.length === a.columns.length && b.unique === a.unique && !b.primary && !b.needed
        return !equal || b.name < a.name
      })
      if (!better) continue
      told.add(a)
      stays.add(better)
      out.push({ kind: 'double', table: a.table, what: `${a.name} on ${list(a.columns)}. ${better.name} on ${list(better.columns)} does the same work.`, sql: dropIndexSql(schema, a, engine, split(a.table)), bytes: a.bytes })
    }
  }
  for (const i of report.indexes) {
    if (i.uses !== 0 || i.primary || i.unique || i.needed || told.has(i) || stays.has(i)) continue
    if (report.keys.some((k) => k.table === i.table && k.columns.every((c) => i.columns.slice(0, k.columns.length).includes(c)))) continue
    // An empty table has nothing to look for yet.
    if (tables.get(i.table)?.rows === 0) continue
    out.push({ kind: 'unused', table: i.table, what: `${i.name} on ${list(i.columns)}`, sql: dropIndexSql(schema, i, engine, split(i.table)), bytes: i.bytes })
  }
  const order: FindingKind[] = ['counter', 'broken', 'no-key', 'storage', 'no-index', 'dead', 'double', 'unused']
  return out.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || (b.bytes ?? 0) - (a.bytes ?? 0) || a.table.localeCompare(b.table))
}

/** The findings as a model reads them, without any SQL, because the app has that already. */
export function findingsText(report: CheckReport, findings: Finding[]): string {
  const size = new Map(report.tables.map((t) => [t.name, t]))
  const lines = findings.slice(0, 200).map((f) => {
    const t = size.get(f.table)
    return JSON.stringify({ finding: f.kind, table: f.table, about: f.what, ...(f.bytes ? { size: sizeText(f.bytes) } : {}), ...(t?.rows != null ? { rows: t.rows } : {}) })
  })
  return `What a check-up of this database found${findings.length > lines.length ? `, the first ${lines.length} of ${findings.length}` : ''}. ${report.since ? `The server has counted the use of indexes since ${report.since}.` : 'It is not known since when the use of indexes is counted.'}\n${lines.join('\n')}`
}
export const CHECKUP_QUESTION = 'Which of these findings should I deal with first, and why? Go by what they mean for this database: the size of the tables, what they seem to be for, and how they are linked. Name at most five, the most important first, with what to do and what to look out for. Say which ones can be left alone. The app already has the SQL, so do not write any. Suggest a primary key only from columns in the list of tables.'

export function sizeText(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let n = bytes
  let u = 0
  while (n >= 1024 && u < units.length - 1) { n /= 1024; u++ }
  return `${u === 0 || n >= 100 ? Math.round(n) : Number(n.toFixed(1))} ${units[u]}`
}
