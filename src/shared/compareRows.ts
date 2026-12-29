/** Writes the SQL that makes the rows of one table like those of another. */
import { changeSql, chunkRows, insertSql, rowValues } from './rows'
import { changeMongo } from './mongo'
import { literal, qualified, quoteIdent, typedLiteral } from './sql'
import type { Engine, RowChange, TableDetail } from './types'

export type RowStatus = 'missing' | 'different' | 'extra'
export interface RowDiff {
  status: RowStatus
  /** The row as it should be, in the order of `columns`. Null when the row is extra. */
  want: (string | null)[] | null
  /** The row as it is in the table that will change. Null when the row is missing. */
  have: (string | null)[] | null
}
export interface RowsRequest {
  jobId: string
  /** The table that will change. */
  target: { connectionId: string; database: string; schema: string; table: string }
  /** Columns that may differ, such as the time of the last change. */
  ignore: string[]
}
export interface RowsReport {
  /** The table that will change. */
  detail: TableDetail
  /** What was compared, the key first. Named as in the table that will change. */
  columns: string[]
  counts: Record<RowStatus | 'same', number>
  /** Null when there are too many to list. */
  rows: RowDiff[] | null
  notes: string[]
}

export function rowsScript(report: RowsReport, statuses: Set<RowStatus>, engine: Engine): string {
  const { columns } = report
  const rows = (report.rows ?? []).filter((r) => statuses.has(r.status))
  if (!rows.length) return ''
  // Shapes come as bytes, and go back in the same way.
  const shapes = new Set(columns.filter((_, i) => rows.some((r) => /^0x[0-9a-f]*$/i.test((r.want ?? r.have)![i] ?? ''))))
  const detail: TableDetail = engine === 'mysql' || engine === 'mssql'
    ? { ...report.detail, columns: report.detail.columns.map((c) => (c.kind === 'other' && shapes.has(c.name) ? { ...c, kind: 'binary' } : c)) } : report.detail
  const kept = new Set(report.detail.columns.filter((c, i) => c.kind === detail.columns[i]!.kind).map((c) => c.name))
  const key = (row: (string | null)[]): Record<string, string> => Object.fromEntries(detail.rowKey.map((name) => [name, row[columns.indexOf(name)]!]))
  if (engine === 'clickhouse') {
    // A change of a row is a heavy thing here, so it is taken out and put in again.
    const gone = rows.filter((r) => r.have).map((r) => `(${detail.rowKey.map((name) => {
      const c = detail.columns.find((x) => x.name === name)!
      const [col, value] = [quoteIdent(name, engine), r.have![columns.indexOf(name)]!]
      return value === null ? `isNull(${col})` : /^[+-]?nan$/i.test(value) && c.kind === 'number' ? `isNaN(${col})` : /^JSON|^Object/.test(c.type) ? `toString(${col}) = ${literal(value, 'text', engine)}` : `${col} = ${typedLiteral(value, c, engine)}`
    }).join(' AND ')})`)
    const table = qualified(detail.schema, detail.name, engine)
    const out: string[] = []
    for (let i = 0; i < gone.length; i += 200) out.push(`DELETE FROM ${table} WHERE ${gone.slice(i, i + 200).join('\n  OR ')}`)
    for (const part of chunkRows(rows.filter((r) => r.want).map((r) => r.want!))) out.push(insertSql(columns, part.map((r) => rowValues(r, columns, detail, engine)), detail, engine))
    return `${out.join(';\n')};\n`
  }
  const change = (c: RowChange): string => changeSql(c, detail, engine)
  const of = (status: RowStatus): RowDiff[] => rows.filter((r) => r.status === status)
  const time = engine === 'mysql' && detail.columns.some((c) => c.type.startsWith('timestamp'))

  const statements = [
    // Rows go first, so that values that must be unique are free again.
    ...of('extra').map((r) => change({ type: 'delete', key: key(r.have!) })),
    ...of('different').map((r) => {
      const changed = columns.flatMap((name, i) => (r.want![i] === r.have![i] ? [] : [[name, i] as const]))
      const update = (all: typeof changed): RowChange & { type: 'update' } => ({ type: 'update', key: key(r.have!), before: Object.fromEntries(changed.filter(([name]) => kept.has(name)).map(([name, i]) => [name, r.have![i]!])), set: Object.fromEntries(all.map(([name, i]) => [name, r.want![i]!])) })
      // A field that is not there is not the same as an empty one.
      return engine === 'mongodb' ? changeMongo(update(changed.filter(([, i]) => r.want![i] !== null)), detail, changed.filter(([, i]) => r.want![i] === null).map(([name]) => name)) : change(update(changed))
    }),
    ...[...chunkRows(of('missing').map((r) => r.want!), engine === 'oracle' ? 100 : undefined)].map((part) => insertSql(columns, part.map((r) => rowValues(r, columns, detail, engine)), detail, engine, true)),
  ]
  const counter = detail.columns.find((c) => c.autoIncrement && columns.includes(c.name))
  if (engine === 'postgres' && counter && of('missing').length) {
    const table = qualified(detail.schema, detail.name, engine)
    // New rows must go on after the highest number.
    statements.push(`SELECT pg_catalog.setval(s, greatest((SELECT max(${quoteIdent(counter.name, engine)}) FROM ${table}), 1)) FROM pg_catalog.pg_get_serial_sequence(${literal(table, 'text', engine)}, ${literal(counter.name, 'text', engine)}) AS s WHERE s IS NOT NULL`)
  }
  // A server on its own has no transactions, and commands of the shell cannot begin one.
  if (engine === 'mongodb') return `${statements.join(';\n')};\n`
  const begin = engine === 'mysql' ? 'START TRANSACTION' : engine === 'mssql' ? 'BEGIN TRANSACTION' : engine === 'oracle' ? 'SET TRANSACTION READ WRITE' : 'BEGIN'
  return `${[...(time ? ["SET time_zone = '+00:00'"] : []), begin, ...statements, 'COMMIT', ...(time ? ['SET time_zone = DEFAULT'] : [])].join(';\n')};\n`
}
