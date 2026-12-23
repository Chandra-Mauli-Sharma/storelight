/** Writes a MySQL or MariaDB database as a SQL script that builds it again. */
import { literal, quoteIdent } from '../shared/sql'
import type { Cell } from '../shared/types'
import type { DbSession } from './driver'
import { DbError } from './errors'

export interface BackupSink {
  write(text: string): Promise<void>
  progress(rows: number, table: string): void
}

const q = (name: string): string => quoteIdent(name, 'mysql')
const MAX_INSERT = 1_000_000

/** The account that made a view or trigger may not exist where the backup is restored. */
const withoutDefiner = (sql: string): string => sql.replace(/^(CREATE\s+(?:(?:OR\s+REPLACE|ALGORITHM\s*=\s*\w+)\s+)*)DEFINER\s*=\s*(?:`(?:[^`]|``)*`@`(?:[^`]|``)*`|`(?:[^`]|``)*`)\s*/i, '$1')

export async function backupMysql(session: DbSession, database: string, sink: BackupSink, signal: AbortSignal): Promise<number> {
  const run = async (sql: string): Promise<{ columns: string[]; rows: Cell[][] }> => {
    signal.throwIfAborted()
    const [set] = await session.execute(sql, { maxRows: 1_000_000 })
    if (set?.truncated) throw new DbError('This database has too many objects to back up here.')
    return { columns: set?.columns.map((c) => c.name.toLowerCase()) ?? [], rows: set?.rows ?? [] }
  }
  const show = async (what: string, name: string, column: string): Promise<{ sql: string; mode: string }> => {
    const { columns, rows } = await run(`SHOW CREATE ${what} ${q(name)}`)
    const sql = rows[0]?.[columns.indexOf(column)]
    // A missing or shortened definition would make a backup that only looks complete.
    if (typeof sql !== 'string') throw new DbError(`Your account may not read the definition of ${name}, so this backup would be incomplete. Nothing was saved.`)
    const mode = rows[0]?.[columns.indexOf('sql_mode')]
    return { sql: withoutDefiner(sql), mode: typeof mode === 'string' ? mode : '' }
  }
  const s = literal(database, 'text', 'mysql')
  const names = async (sql: string): Promise<string[]> => (await run(sql)).rows.map((r) => r[0] as string)

  await session.useDatabase(database)
  await run("SET SESSION sql_mode = '', time_zone = '+00:00', sql_quote_show_create = 1")
  await run('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ')
  // Every table is read as it was at this moment, while others go on writing.
  await run('START TRANSACTION WITH CONSISTENT SNAPSHOT')

  const tables = (await run(`SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${s} ORDER BY TABLE_NAME`)).rows as [string, string][]
  const views = tables.filter(([, type]) => type.includes('VIEW')).map(([name]) => name)
  const sequences = tables.filter(([, type]) => type === 'SEQUENCE').map(([name]) => name)
  const real = tables.filter(([, type]) => !type.includes('VIEW') && type !== 'SEQUENCE').map(([name]) => name)
  const w = (text: string): Promise<void> => sink.write(`${text}\n`)

  await w(`-- Storelight backup of ${database.replace(/\s+/g, ' ')}, ${new Date().toISOString()}
-- Restore it into an empty database.
SET NAMES utf8mb4;
SET time_zone = '+00:00';
SET sql_mode = 'NO_AUTO_VALUE_ON_ZERO';
SET foreign_key_checks = 0;
SET unique_checks = 0;
SET autocommit = 0;
`)
  for (const name of sequences) {
    await w(`${(await show('SEQUENCE', name, 'create table')).sql};`)
    const next = (await run(`SELECT next_not_cached_value FROM ${q(name)}`)).rows[0]?.[0]
    await w(`DO SETVAL(${q(name)}, ${String(next)}, 0);\n`)
  }

  let total = 0
  for (const table of real) {
    await w(`${(await show('TABLE', table, 'create table')).sql};\n`)
    const detail = await session.describeTable(database, table)
    const columns = detail.columns.filter((c) => !c.generated)
    if (!columns.length) continue
    // Geometry comes as bytes too, and goes back in the same way.
    const kinds = columns.map((c) => (c.kind === 'other' ? 'binary' : c.kind))
    const head = `INSERT INTO ${q(table)} (${columns.map((c) => q(c.name)).join(', ')}) VALUES\n`
    let batch: string[] = []
    let size = 0
    const flush = async (): Promise<void> => {
      if (batch.length) await w(`${head}${batch.join(',\n')};`)
      batch = []
      size = 0
    }
    await session.stream(`SELECT ${columns.map((c) => q(c.name)).join(', ')} FROM ${q(table)}`, {
      columns: () => {},
      rows: async (rows) => {
        for (const row of rows) {
          const text = `(${row.map((v, i) => literal(v as string | null, kinds[i]!, 'mysql')).join(',')})`
          batch.push(text)
          size += text.length
          if (size > MAX_INSERT) await flush()
        }
        total += rows.length
        sink.progress(total, table)
      },
    }, signal)
    await flush()
    await w('COMMIT;\n')
  }

  for (const [kind, column] of [['FUNCTION', 'create function'], ['PROCEDURE', 'create procedure']] as const) {
    for (const name of await names(`SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ${s} AND ROUTINE_TYPE = '${kind}' ORDER BY ROUTINE_NAME`)) await body(kind, name, column)
  }
  // Views can use each other in any order, so each one first gets a stand-in with the right columns.
  const shapes = await session.columnNames(database)
  for (const view of views) await w(`CREATE VIEW ${q(view)} AS SELECT ${(shapes[view] ?? ['1']).map((c) => `1 AS ${q(c)}`).join(', ')};`)
  for (const view of views) await w(`${(await show('VIEW', view, 'create view')).sql.replace(/^CREATE\s+/i, 'CREATE OR REPLACE ')};\n`)
  // Last, so that filling the tables does not set them off.
  for (const name of await names(`SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ${s} ORDER BY EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION, ACTION_ORDER`)) await body('TRIGGER', name, 'sql original statement')
  for (const name of await names(`SELECT EVENT_NAME FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ${s} ORDER BY EVENT_NAME`)) await body('EVENT', name, 'create event')
  await w('COMMIT;\n-- End of backup')
  await run('ROLLBACK')
  return total

  async function body(kind: string, name: string, column: string): Promise<void> {
    const { sql, mode } = await show(kind, name, column)
    let end = ';;'
    while (sql.includes(end)) end += ';'
    await w(`SET sql_mode = ${literal(mode, 'text', 'mysql')};\nDELIMITER ${end}\n${sql}${end}\nDELIMITER ;\nSET sql_mode = 'NO_AUTO_VALUE_ON_ZERO';\n`)
  }
}
