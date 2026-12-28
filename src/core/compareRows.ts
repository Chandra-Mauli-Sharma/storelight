import { createHash } from 'node:crypto'
import type { RowDiff, RowsReport } from '../shared/compareRows'
import { qualified, quoteIdent } from '../shared/sql'
import type { Engine, TableDetail } from '../shared/types'
import type { DbSession } from './driver'
import { DbError } from './errors'
import type { Workspace } from './workspace'

export interface TablePlace {
  workspace: Workspace
  database: string
  schema: string
  table: string
}
type Row = (string | null)[]

/** One entry per row is kept in memory while the tables are read. */
const MAX_ROWS = 5_000_000
/** More than this is better done by copying the table again. */
const MAX_LISTED = 20_000
const MAX_CHARS = 16_000_000

/** Cannot be mixed up, whatever the values hold. */
const digest = (row: Row): string => createHash('sha1').update(JSON.stringify(row)).digest('latin1').slice(0, 16)

/** Reads each table as it was at one moment, with times written alike on every server. */
async function begin(session: DbSession, engine: Engine): Promise<void> {
  const run = async (sql: string): Promise<void> => void (await session.execute(sql, { maxRows: 1, readOnly: true }))
  if (engine === 'postgres') await run("SET TIME ZONE 'UTC'")
  if (engine === 'mysql') await run("SET time_zone = '+00:00'")
  if (engine === 'mssql') {
    const [set] = await session.execute('SELECT snapshot_isolation_state FROM sys.databases WHERE database_id = DB_ID()', { maxRows: 1 })
    if (set!.rows[0]?.[0] === '1') await run('SET TRANSACTION ISOLATION LEVEL SNAPSHOT')
  }
  await run(engine === 'oracle' ? 'START TRANSACTION READ ONLY' : engine === 'mysql' ? 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY' : engine === 'postgres' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN')
}

/** Finds the rows of `target` that are not as in `source`. Servers sort text in ways of their own, so the order of rows is never relied on. */
export async function compareRows(source: TablePlace, target: TablePlace, ignore: string[], signal: AbortSignal, progress: (note: string, rows: number) => void): Promise<RowsReport> {
  const engine = source.workspace.profile.engine
  if (engine !== target.workspace.profile.engine) throw new DbError('Rows can only be compared between two databases of the same kind.')
  return source.workspace.apart(source.database, signal, (from) => target.workspace.apart(target.database, signal, async (to) => {
    const [a, b] = await Promise.all([from.describeTable(source.schema, source.table), to.describeTable(target.schema, target.table)])
    const { pairs, notes } = matchColumns(a, b, ignore)
    const columns = pairs.map((p) => p.to)
    const keys = b.rowKey.length
    const read = (session: DbSession, detail: TableDetail, names: string[], note: string, each: (row: Row, key: string) => void): Promise<void> => {
      let count = 0
      return session.stream(`SELECT ${names.map((n) => quoteIdent(n, engine)).join(', ')} FROM ${qualified(detail.schema, detail.name, engine)}`, {
        columns: () => {},
        rows: async (rows) => {
          for (const row of rows as Row[]) each(row, digest(row.slice(0, keys)))
          progress(note, count += rows.length)
        },
      }, signal)
    }
    await Promise.all([begin(from, engine), begin(to, engine)])

    const wanted = new Map<string, string>()
    await read(from, a, pairs.map((p) => p.from), `Reading ${source.table}`, (row, key) => {
      if (wanted.size >= MAX_ROWS) throw new DbError(`${source.table} has more than ${MAX_ROWS.toLocaleString('en')} rows, which is too many to compare.`)
      wanted.set(key, digest(row))
    })
    const counts = { same: 0, missing: 0, different: 0, extra: 0 }
    const total = wanted.size
    const changed = new Map<string, Row>()
    const extra: Row[] = []
    let chars = 0
    let listed = true
    const keep = (row: Row, put: () => void): void => {
      chars += row.reduce((sum, v) => sum + (v?.length ?? 4), 0)
      if (listed && chars <= MAX_CHARS && changed.size + extra.length < MAX_LISTED) put()
      else listed = false
    }
    await read(to, b, columns, `Reading ${target.table}`, (row, key) => {
      const want = wanted.get(key)
      if (want === undefined) {
        counts.extra++
        keep(row, () => extra.push(row))
        return
      }
      wanted.delete(key)
      if (want === digest(row)) counts.same++
      else {
        counts.different++
        keep(row, () => changed.set(key, row))
      }
    })
    counts.missing = total - counts.same - counts.different
    if (counts.missing + counts.different + counts.extra > MAX_LISTED) listed = false

    const rows: RowDiff[] = []
    if (listed && counts.missing + counts.different) {
      const missing: RowDiff[] = []
      await read(from, a, pairs.map((p) => p.from), 'Reading what differs', (row, key) => {
        const have = changed.get(key)
        if (!have && !wanted.has(key)) return
        keep(row, () => { if (have) rows.push({ status: 'different', want: row, have }); else missing.push({ status: 'missing', want: row, have: null }) })
      })
      rows.push(...missing)
    }
    rows.push(...extra.map((have): RowDiff => ({ status: 'extra', want: null, have })))
    return { detail: b, columns, counts, rows: listed ? rows : null, notes }
  }))
}

function matchColumns(a: TableDetail, b: TableDetail, ignore: string[]): { pairs: { from: string; to: string }[]; notes: string[] } {
  for (const t of [a, b]) if (!t.rowKey.length) throw new DbError(`${t.name} has no primary key, so its rows cannot be matched.`)
  const same = (x: string, y: string): boolean => x.toLowerCase() === y.toLowerCase()
  const partner = (name: string, list: TableDetail): string | undefined => (list.columns.find((c) => c.name === name) ?? list.columns.find((c) => same(c.name, name)))?.name
  if (a.rowKey.length !== b.rowKey.length || !b.rowKey.every((k) => a.rowKey.some((x) => same(x, k)))) throw new DbError(`The key is ${a.rowKey.join(', ')} in one table and ${b.rowKey.join(', ')} in the other, so the rows cannot be matched.`)
  const notes: string[] = []
  const pairs = b.rowKey.map((k) => ({ from: a.rowKey.includes(k) ? k : a.rowKey.find((x) => same(x, k))!, to: k }))
  for (const c of b.columns) {
    if (b.rowKey.includes(c.name)) continue
    const from = partner(c.name, a)
    if (!from) notes.push(`${c.name} is only in the table that will change, so it was not compared`)
    else if (!c.generated && !ignore.includes(c.name)) {
      // Its number cannot be changed in a row that exists.
      if (c.autoIncrement) notes.push(`${c.name} is numbered by the server, so it was not compared`)
      else pairs.push({ from, to: c.name })
    }
  }
  for (const c of a.columns) if (!partner(c.name, b)) notes.push(`${c.name} is missing from the table that will change, so it was not compared`)
  return { pairs, notes }
}
