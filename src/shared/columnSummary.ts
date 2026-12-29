/** What a column holds, counted by the server or from the rows of a result. */
import { summaryCypher } from './cypher'
import { summaryElastic } from './elastic'
import { mongoCollection, whereText } from './mongo'
import { asText, whereSql, type SqlEngine } from './rows'
import { firstRows, qualified, quoteIdent } from './sql'
import { isClipped, type BrowseRequest, type Cell, type ColumnKind, type Engine, type ResultColumn, type TableDetail } from './types'

export interface ColumnSummary {
  total: number
  empty: number
  different: number
  low: string | null
  high: string | null
  average: string | null
  /** The most common values, the most common first. */
  top: { value: string; count: number }[]
  /** Whether a value of `top` is the whole value as it is stored, so that rows can be filtered by it. */
  exact: boolean
}
export const TOP_VALUES = 10

export const canSummarise = (kind: ColumnKind, engine: Engine): boolean => engine !== 'redis' && engine !== 'cassandra' && engine !== 'dynamo' && engine !== 'cosmos' && engine !== 'influx' && engine !== 'couch' && engine !== 'qdrant' && engine !== 'kafka' && engine !== 'firestore' && kind !== 'binary' && !((engine === 'elastic' || engine === 'neo4j') && kind === 'json') && !((engine === 'mysql' || engine === 'oracle') && kind === 'other')
/** Some types cannot be compared or sorted, so their text is. */
const plainKind = (kind: ColumnKind, type: string, engine: Engine): boolean => (kind === 'number' || kind === 'temporal' || kind === 'boolean' || kind === 'text') && !(engine === 'mssql' ? /^(?:n?text|xml)$/ : engine === 'oracle' ? /^(?:n?clob|long|xmltype)$/ : engine === 'db2' ? /^(?:(?:DB)?CLOB|XML)/ : engine === 'hana' ? /^(?:N?CLOB|(?:BIN)?TEXT)$/ : /^xml$/).test(type)
const ranged = (kind: ColumnKind, type: string): boolean => (kind === 'number' && type !== 'bit') || kind === 'temporal'

/** Two statements, whose names start with s_ because ClickHouse would mistake a name for a column. The first gives total, filled, different, low, high and average, and the second gives each common value with its count. */
export function columnSummarySql(request: BrowseRequest, detail: TableDetail, name: string, engine: Engine): [string, string] {
  const column = detail.columns.find((c) => c.name === name)
  if (!column) throw new Error(`Column ${name} is not in ${detail.name}.`)
  if (!canSummarise(column.kind, engine)) throw new Error('A column of this type cannot be summarized.')
  if (engine === 'mongodb') {
    const start = `${mongoCollection(detail.name)}.aggregate([{ $match: ${whereText(request, detail)} }, { $group: { _id: { $ifNull: [{ $getField: { $literal: ${JSON.stringify(name)} } }, null] }, n: { $sum: 1 } } }`
    const filled = '{ $ne: ["$_id", null] }'
    const only = (then: string): string => `{ $cond: [${filled}, ${then}, null] }`
    return [
      `${start}, { $group: { _id: null, s_total: { $sum: "$n" }, s_filled: { $sum: { $cond: [${filled}, "$n", 0] } }, s_different: { $sum: { $cond: [${filled}, 1, 0] } }, ${ranged(column.kind, column.type) ? `s_low: { $min: ${only('"$_id"')} }, s_high: { $max: ${only('"$_id"')} }` : 's_low: { $min: null }, s_high: { $max: null }'}, ${column.kind === 'number' ? 'sum: { $sum: { $multiply: [{ $cond: [{ $isNumber: "$_id" }, "$_id", 0] }, "$n"] } }' : 'sum: { $sum: 0 }'} } }, { $project: { _id: 0, s_total: 1, s_filled: 1, s_different: 1, s_low: 1, s_high: 1, s_average: ${column.kind === 'number' ? '{ $cond: [{ $gt: ["$s_filled", 0] }, { $divide: ["$sum", "$s_filled"] }, null] }' : 'null'} } }])`,
      `${start}, { $match: { _id: { $ne: null } } }, { $sort: { n: -1, _id: 1 } }, { $limit: ${TOP_VALUES} }, { $project: { _id: 0, s_value: "$_id", s_n: "$n" } }])`,
    ]
  }
  if (engine === 'neo4j') return summaryCypher(request, detail, column, ranged(column.kind, column.type), TOP_VALUES)
  if (engine === 'elastic') return summaryElastic(request, detail, column, ranged(column.kind, column.type), TOP_VALUES)
  const sql = engine as SqlEngine
  const raw = quoteIdent(name, engine)
  const value = plainKind(column.kind, column.type, engine) ? raw : engine === 'db2' ? `CAST(${asText(raw, sql, column.type)} AS VARCHAR(1000))` : asText(raw, sql, column.type)
  const count = engine === 'mssql' ? 'COUNT_BIG' : 'COUNT'
  const from = `FROM ${qualified(detail.schema, detail.name, engine)}`
  const where = whereSql(request, detail, sql)
  const number = engine === 'mssql' ? `CAST(${raw} AS float)` : column.type === 'money' ? `${raw}::numeric` : raw
  return [
    `SELECT ${count}(*) AS s_total, ${count}(${value}) AS s_filled, ${engine === 'clickhouse' ? 'uniqExact(' : `${count}(DISTINCT `}${value}) AS s_different, ${ranged(column.kind, column.type) ? `MIN(${raw}) AS s_low, MAX(${raw}) AS s_high` : 'NULL AS s_low, NULL AS s_high'}, ${column.kind === 'number' && column.type !== 'bit' ? `AVG(${number})` : 'NULL'} AS s_average ${from}${where}`,
    `SELECT ${engine === 'mssql' ? `TOP (${TOP_VALUES}) ` : ''}${value} AS s_value, ${count}(*) AS s_n ${from}${where}${where ? ' AND' : ' WHERE'} ${raw} IS NOT NULL GROUP BY ${value} ORDER BY 2 DESC${engine === 'mssql' ? '' : firstRows(TOP_VALUES, engine)}`,
  ]
}

const textOf = (cell: Cell | undefined): string | null => (isClipped(cell) ? cell.preview : (cell ?? null))

export function readColumnSummary(totals: { columns: ResultColumn[]; rows: Cell[][] }, top: { columns: ResultColumn[]; rows: Cell[][] }, { kind, type }: Pick<ResultColumn, 'kind' | 'type'>, engine: Engine): ColumnSummary {
  // MongoDB returns no row for no documents, and names its columns in an order of its own. Oracle writes the names in capitals.
  const get = (name: string): string | null => textOf(totals.rows[0]?.[totals.columns.findIndex((c) => c.name.toLowerCase() === `s_${name}`)])
  // Elasticsearch counts under a name of its own.
  const [value, n] = ['s_value', engine === 'elastic' ? 'count' : 's_n'].map((name) => top.columns.findIndex((c) => c.name.toLowerCase() === name)) as [number, number]
  const total = Number(get('total') ?? 0)
  const filled = Number(get('filled') ?? 0)
  return {
    total, empty: total - filled, different: Number(get('different') ?? 0), low: filled ? get('low') : null, high: filled ? get('high') : null, average: filled ? get('average') : null,
    top: top.rows.map((r) => ({ value: textOf(r[value]) ?? '', count: Number(textOf(r[n])) })), exact: plainKind(kind, type, engine) && !top.rows.some((r) => isClipped(r[value])),
  }
}

/** The same for rows that are here already. */
export function summariseRows(rows: Cell[][], index: number, column: ResultColumn): ColumnSummary {
  const counts = new Map<string, number>()
  let empty = 0
  let sum = 0
  let numbers = 0
  let low: string | null = null
  let high: string | null = null
  const before = (a: string, b: string): boolean => (column.kind === 'number' ? Number(a) < Number(b) : a < b)
  for (const row of rows) {
    const value = textOf(row[index])
    if (value === null) { empty++; continue }
    counts.set(value, (counts.get(value) ?? 0) + 1)
    if (!ranged(column.kind, column.type) || (column.kind === 'number' && !Number.isFinite(Number(value)))) continue
    if (low === null || before(value, low)) low = value
    if (high === null || before(high, value)) high = value
    if (column.kind === 'number') { sum += Number(value); numbers++ }
  }
  return {
    total: rows.length, empty, different: counts.size, low, high, average: numbers ? String(sum / numbers) : null,
    top: [...counts].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count).slice(0, TOP_VALUES), exact: false,
  }
}
