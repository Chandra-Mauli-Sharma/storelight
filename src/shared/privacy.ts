/**
 * Keeps tables and columns that a person marked as private away from AI tools.
 *
 * It goes by names: a statement may not mention a private name, and may not ask for columns without
 * naming them. That is stricter than it has to be, so that a rename or a subquery cannot get around it.
 */
import { kafkaPrivacyObjection } from './kafka'
import { dynamoPrivacyObjection } from './dynamo'
import { couchPrivacyObjection } from './couch'
import { qdrantPrivacyObjection } from './qdrant'
import { cypherPrivacyObjection } from './cypher'
import { influxPrivacyObjection } from './influx'
import { decoded, elasticPrivacyObjection } from './elastic'
import { coverCell, personalColumns } from './personal'
import type { CheckReport } from './checkup'
import type { Diagram } from './diagram'
import { plainName } from './affected'
import { HISTORY_TABLE } from './tableHistory'
import { quoteIdent, splitStatements, tokenize } from './sql'
import { isClipped, isSql, type Cell, type Engine, type Hidden, type ResultSet, type TableDetail } from './types'

export const NOTHING_HIDDEN: Hidden = { tables: [], columns: [] }
export const hidesAnything = (h: Hidden): boolean => h.tables.length + h.columns.length > 0
const same = (list: string[], name: string): boolean => list.some((n) => n.toLowerCase() === name.toLowerCase())
/** The history of tables holds whole rows, so it is private as soon as anything is. */
export const isHiddenTable = (h: Hidden, name: string): boolean => same(h.tables, name) || (hidesAnything(h) && name.toLowerCase() === HISTORY_TABLE)
export const isHiddenColumn = (h: Hidden, name: string): boolean => same(h.columns, name)

/** Names that a person typed, separated by commas or lines. */
export const readNames = (text: string): string[] => [...new Map(text.split(/[,\n]/).map((n) => n.trim()).filter(Boolean).map((n) => [n.toLowerCase(), n])).values()].slice(0, 500)

/** What the server itself keeps about the values in columns, and functions that run a query given as text. */
const SAMPLES = /^(?:pg_stats\w*|pg_statistic\w*|column_statistics|innodb_\w*|dm_db_stats_histogram|sqlite_stat\d|sqlite_dbpage|\w+_to_xml\w*|ts_stat|xpath_table|crosstab\w*|connectby|columns_updated|pragma_storage_info|storage_info|duckdb_table_sample|(?:low|high|endpoint|endpoint_actual|raw_bucket)_value|g?v\$sql_(?:bind|monitor|plan_monitor)\w*|dba_hist_sqlbind)$/i
const ALL_COLUMNS_NEXT = /^(?:from|except|exclude|replace|rename|apply|into|union|intersect|minus|where|order|limit|group|having|fetch|offset|for|window|qualify|settings|format|option)$/i
const unquote = (text: string): string => (/^["`]/.test(text) ? text.slice(1, -1).replaceAll(text[0]!.repeat(2), text[0]!) : text.startsWith('[') ? text.slice(1, -1).replaceAll(']]', ']') : text)
const stringText = (text: string): string => /^[eE]?(['"])([\s\S]*)\1$/.exec(text)?.[2] ?? /^\$\w*\$([\s\S]*)\$\w*\$$/.exec(text)?.[1] ?? text

/** Why this statement may not be sent for an AI tool, or null when it shows nothing private. */
export function privacyObjection(sql: string, engine: Engine, hidden: Hidden): string | null {
  if (!hidesAnything(hidden)) return null
  const no = (name: string): string => `The user keeps ${name} private. Leave it out, and do not try another way to reach it.`
  const names = [...[...hidden.tables, HISTORY_TABLE].map((t) => (engine === 'firestore' ? t.replace(/^\*\//, '') : t)), ...hidden.columns.map((c) => (engine === 'qdrant' ? c.replace(/^payload\./, '') : c))]
  if (engine === 'redis') return null
  if (engine === 'mongodb' || engine === 'elastic' || engine === 'couch' || engine === 'qdrant' || engine === 'firestore') {
    const plain = engine === 'elastic' || engine === 'couch' || engine === 'qdrant' ? `${sql}\n${decoded(sql)}` : sql
    const found = names.find((n) => new RegExp(`(?<![\\p{L}\\p{N}_])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_])`, 'iu').test(plain))
    if (found) return no(found)
    if (engine === 'couch') return couchPrivacyObjection(sql)
    if (engine === 'qdrant') return qdrantPrivacyObjection(sql)
    if (engine === 'elastic') return elasticPrivacyObjection(sql, hidden)
    if (engine === 'firestore') return sql.includes('\\') ? 'A backslash is not accepted, because the user keeps some names private.' : null
    if (/\\[ux]/i.test(sql)) return 'Escapes in names are not accepted, because the user keeps some names private.'
    const whole = /\$\$(?:ROOT|CURRENT)|\$objectToArray|\$getField|\$function|\$accumulator|\$where/i.exec(sql)?.[0]
    return hidden.columns.length && whole ? `${whole} is not accepted, because the user keeps some fields private. Name the fields you need.` : null
  }
  if (engine === 'dynamo') {
    const objection = dynamoPrivacyObjection(sql)
    if (objection) return objection
  }
  if (engine === 'neo4j') {
    const objection = cypherPrivacyObjection(sql, hidden)
    if (objection) return objection
  }
  if (engine === 'influx') {
    const objection = influxPrivacyObjection(sql)
    if (objection) return objection
  }
  if (engine === 'kafka') {
    const objection = kafkaPrivacyObjection(sql, hidden.columns)
    if (objection) return objection
  }
  const tokens = tokenize(splitStatements(sql, engine)[0]?.sql ?? sql, engine).filter((t) => t.kind !== 'comment')
  const isName = (i: number): boolean => tokens[i]?.kind === 'word' || tokens[i]?.kind === 'ident'
  const word = (i: number): string => (tokens[i]?.kind === 'word' ? tokens[i].text.toUpperCase() : '')
  for (const [i, t] of tokens.entries()) {
    if (t.kind === 'hint') return 'Comments that run as SQL are not accepted, because the user keeps some names private.'
    const text = isName(i) ? unquote(t.text) : t.kind === 'string' ? stringText(t.text) : null
    if (text !== null && same(names, text)) return no(text)
    if (text !== null && SAMPLES.test(text)) return `${text} is not accepted, because it could show values that the user keeps private.`
  }
  // Whole nodes can be asked for, because what is private is taken out of them.
  if (!hidden.columns.length || engine === 'neo4j') return null

  /** Whether a FROM has its SELECT before it, which it need not have in DuckDB. */
  const selected = (from: number): boolean => {
    const { depth } = tokens[from]!
    for (let i = from - 1; i >= 0 && tokens[i]!.depth >= depth; i--) if (tokens[i]!.depth === depth && word(i) === 'SELECT') return true
    return false
  }
  const stars = 'Name the columns you need instead of asking for all of them, because the user keeps some columns private. describe_table shows the others.'
  for (const [i, t] of tokens.entries()) {
    if (word(i) === 'TABLE' && word(i - 1) !== 'CREATE') return stars
    if (engine === 'clickhouse' && /^(?:COLUMNS|UNTUPLE)$/.test(word(i)) && tokens[i + 1]?.text === '(') return stars
    if (engine === 'duckdb') {
      // These give every column without a star, or a column by its place.
      if (/^(?:COLUMNS|UNPACK)$/.test(word(i)) && tokens[i + 1]?.text === '(') return stars
      if (/^(?:SUMMARIZE|PIVOT|UNPIVOT|POSITIONAL)$/.test(word(i)) || t.text === '#') return stars
      if (word(i) === 'FROM' && (i === 0 || tokens[i - 1]!.text === '(' || (tokens[i - 1]!.text === ')' && !selected(i)) || /^(?:UNION|ALL|EXCEPT|INTERSECT|EXPLAIN|ANALYZE|AS)$/.test(word(i - 1)) || (word(i - 1) === 'NAME' && word(i - 2) === 'BY'))) return stars
    }
    if (t.text !== '*' || t.kind !== 'symbol') continue
    const next = tokens[i + 1]
    const counted = next?.text === ')' && tokens[i - 1]?.text === '(' && /^COUNT(?:_BIG)?$/.test(word(i - 2))
    if (counted) continue
    if (!next || /^[,);]$/.test(next.text) || ALL_COLUMNS_NEXT.test(next.text) || /^(?:SELECT|DISTINCT|ALL)$/.test(word(i - 1)) || /^[.,(]$/.test(tokens[i - 1]?.text ?? '')) return stars
  }
  return engine === 'postgres' || engine === 'duckdb' ? wholeRow(tokens, word, isName, engine === 'duckdb') : null
}

/** A query that starts with SELECT * FROM one table, and how it reads with the columns named. Null for anything else. */
export function plainStar(sql: string, engine: Engine): { table: string[]; naming: (columns: string[]) => string } | null {
  if (!isSql(engine)) return null
  const statements = splitStatements(sql, engine)
  if (statements.length !== 1) return null
  const text = statements[0]!.sql
  const tokens = tokenize(text, engine).filter((t) => t.kind !== 'comment')
  const word = (i: number): string => (tokens[i]?.kind === 'word' ? tokens[i].text.toUpperCase() : '')
  if (word(0) !== 'SELECT' || tokens[1]?.text !== '*' || word(2) !== 'FROM') return null
  const name = (i: number): boolean => tokens[i]?.kind === 'word' || tokens[i]?.kind === 'ident'
  let end = 3
  if (!name(end)) return null
  while (tokens[end + 1]?.text === '.' && name(end + 2)) end += 2
  // With a second table it would no longer say whose columns are meant.
  const more = tokens.slice(end + 1)
  if (more[0]?.text === '(' || more.some((t) => t.depth === 0 && t.kind === 'word' && /^(?:JOIN|APPLY|UNION|INTERSECT|EXCEPT|MINUS)$/i.test(t.text))) return null
  const from = more.findIndex((t) => t.depth === 0 && t.kind === 'word' && /^(?:WHERE|GROUP|ORDER|HAVING|LIMIT|OFFSET|FETCH|FOR)$/i.test(t.text))
  if (more.slice(0, from < 0 ? undefined : from).some((t) => t.text === ',')) return null
  return {
    table: tokens.slice(3, end + 1).filter((t) => t.text !== '.').map((t) => plainName(t.text, t.kind === 'ident', engine)),
    naming: (columns) => `${text.slice(0, tokens[1]!.start)}${columns.map((c) => quoteIdent(c, engine)).join(', ')}${text.slice(tokens[1]!.end)}`,
  }
}

/** In PostgreSQL and DuckDB the name of a table also stands for a whole row, and an alias can give its columns other names. */
function wholeRow(tokens: ReturnType<typeof tokenize>, word: (i: number) => string, isName: (i: number) => boolean, anyCase: boolean): string | null {
  const rows = new Set<string>()
  const places = new Set<number>()
  const selects = new Map<number, 'list' | 'from'>()
  const fold = (i: number): string => (tokens[i]!.kind === 'word' ? tokens[i]!.text.toLowerCase() : anyCase ? unquote(tokens[i]!.text).toLowerCase() : unquote(tokens[i]!.text))
  let renamed = false
  const item = (from: number): void => {
    let i = from
    while (/^(?:ONLY|LATERAL)$/.test(word(i))) i++
    if (tokens[i]?.text === '(') {
      // Joined tables can stand in brackets.
      if (!/^(?:SELECT|WITH|VALUES)$/.test(word(i + 1)) && tokens[i + 1]?.text !== '(') { selects.set(tokens[i]!.depth + 1, 'from'); item(i + 1) }
      return
    }
    if (!isName(i)) return
    while (tokens[i + 1]?.text === '.' && isName(i + 2)) { places.add(i); i += 2 }
    if (tokens[i + 1]?.text === '(') return // A function.
    places.add(i)
    rows.add(fold(i))
    let alias = i + 1
    if (word(alias) === 'AS') alias++
    else if (/^(?:JOIN|LEFT|RIGHT|FULL|INNER|CROSS|NATURAL|ON|USING|WHERE|GROUP|ORDER|HAVING|LIMIT|OFFSET|FETCH|FOR|UNION|EXCEPT|INTERSECT|WINDOW|TABLESAMPLE)$/.test(word(alias))) return
    if (!isName(alias)) return
    places.add(alias)
    rows.add(fold(alias))
    if (tokens[alias + 1]?.text === '(') renamed = true
  }
  for (const [i, t] of tokens.entries()) {
    const w = word(i)
    if (t.text === '(' && t.kind === 'symbol') { if (!/^(?:FROM|JOIN)$/.test(word(i - 1)) && !(tokens[i - 1]?.text === ',' && selects.get(t.depth) === 'from')) selects.delete(t.depth + 1); continue }
    if (w === 'SELECT') selects.set(t.depth, 'list')
    else if (w === 'FROM' && selects.get(t.depth) === 'list' && word(i - 1) !== 'DISTINCT') { selects.set(t.depth, 'from'); item(i + 1) }
    else if (/^(?:WHERE|GROUP|ORDER|HAVING|LIMIT|WINDOW)$/.test(w) && selects.get(t.depth) === 'from') selects.delete(t.depth)
    else if (selects.get(t.depth) === 'from' && (w === 'JOIN' || t.text === ',')) item(i + 1)
  }
  if (renamed) return 'Do not give the columns of a table other names after its alias, because the user keeps some columns private.'
  for (const [i] of tokens.entries()) {
    if (!isName(i) || places.has(i) || !rows.has(fold(i)) || tokens[i + 1]?.text === '.' || tokens[i - 1]?.text === '.' || word(i - 1) === 'AS') continue
    // The name of a WITH query, where it is defined.
    if (word(i + 1) === 'AS' && (tokens[i + 2]?.text === '(' || /^(?:NOT|MATERIALIZED)$/.test(word(i + 2)))) continue
    return `${tokens[i]!.text} stands for whole rows here, and the user keeps some columns private. Name the columns you need, with their table before them.`
  }
  return null
}

/** Takes private columns out of a result, in case a view or a document still brought them along. */
/** Covers what looks like personal data, by the names and the values of columns. */
export function covered(set: ResultSet): ResultSet {
  const kinds = personalColumns(set.columns, set.rows)
  return { ...set, rows: set.rows.map((row) => row.map((cell, c) => coverCell(cell, kinds[c] ?? null, undefined, set.columns[c]?.kind === 'json'))) }
}

export function withoutHidden(set: ResultSet, hidden: Hidden): ResultSet {
  if (hidden.cover) return withoutHidden(covered(set), { tables: hidden.tables, columns: hidden.columns })
  if (!hidden.columns.length) return set
  const keep = set.columns.flatMap((c, i) => (isHiddenColumn(hidden, c.name) ? [] : [i]))
  const inside = new RegExp(`"(?:${hidden.columns.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})"\\s*:`, 'i')
  const clean = (cell: Cell): Cell => (cell !== null && inside.test(isClipped(cell) ? cell.preview : cell) ? '(kept private by the user)' : cell)
  return { ...set, columns: keep.map((i) => set.columns[i]!), rows: set.rows.map((row) => keep.map((i) => clean(row[i] ?? null))) }
}

export const detailWithoutHidden = (d: TableDetail, hidden: Hidden): TableDetail => ({
  ...d,
  columns: d.columns.filter((c) => !isHiddenColumn(hidden, c.name)),
  indexes: d.indexes.filter((i) => !i.columns.some((c) => isHiddenColumn(hidden, c))),
  ...(d.checks ? { checks: d.checks.filter((c) => !hidden.columns.some((n) => c.sql.toLowerCase().includes(n.toLowerCase()))) } : {}),
  foreignKeys: d.foreignKeys.filter((f) => !isHiddenTable(hidden, f.refTable) && !f.columns.some((c) => isHiddenColumn(hidden, c))),
})

export function diagramWithoutHidden({ tables, keys }: Diagram, hidden: Hidden): Diagram {
  const seen = (table: string, columns: string[]): boolean => !isHiddenTable(hidden, table) && !columns.some((c) => isHiddenColumn(hidden, c))
  return {
    tables: tables.filter((t) => seen(t.name, [])).map((t) => ({ ...t, columns: t.columns.filter((c) => !isHiddenColumn(hidden, c.name)) })),
    keys: keys.filter((k) => seen(k.table, k.columns) && seen(k.refTable, k.refColumns)),
  }
}
export function reportWithoutHidden(report: CheckReport, hidden: Hidden): CheckReport {
  const seen = (table: string): boolean => !isHiddenTable(hidden, table)
  return { ...report, tables: report.tables.filter((t) => seen(t.name)), indexes: report.indexes.filter((i) => seen(i.table)), keys: report.keys.filter((k) => seen(k.table) && seen(k.refTable)), counters: report.counters.filter((c) => seen(c.table)) }
}
