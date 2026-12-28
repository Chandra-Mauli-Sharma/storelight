/** Reads rows from any database into a table of a SQLite database on this computer. */
import { once } from 'node:events'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { StreamSink } from '../core/driver'
import { DbError } from '../core/errors'
import { Workspace } from '../core/workspace'
import { MOST_COMBINED } from '../shared/combine'
import { createTableSql } from '../shared/ddl'
import { columnNames, TableGuess } from '../shared/guess'
import { aiReadObjection } from '../shared/sql'
import { isClipped, type ResultColumn, type ResultSet } from '../shared/types'
import { newDatabase } from './openFiles'

const JOIN_MS = 30_000

class Enough extends Error {}

/**
 * Makes the table and fills it. The rows are kept in a file first, because the type of a column
 * depends on every value in it.
 */
export async function fillFrom(target: Workspace, table: string, spool: string, signal: AbortSignal, read: (sink: StreamSink) => Promise<void>, progress: (rows: number) => void): Promise<{ rows: number; cut: boolean }> {
  const file = createWriteStream(spool, { mode: 0o600, flags: 'wx' })
  let problem: Error | null = null
  file.on('error', (error) => { problem = error })
  let columns: ResultColumn[] = []
  let names: string[] = []
  let guess: TableGuess | null = null
  let rows = 0
  let cut = false
  try {
    try {
      await read({
        columns: (found) => { columns = found; names = columnNames(found.map((c) => c.name)); guess = new TableGuess(names, 'sqlite') },
        rows: async (batch) => {
          if (problem) throw problem
          const room = MOST_COMBINED - rows
          const some = batch.slice(0, room).map((row) => row.map((v) => (isClipped(v) ? v.preview : v)))
          guess!.add(some)
          if (some.length && !file.write(some.map((r) => `${JSON.stringify(r)}\n`).join(''))) await once(file, 'drain', { signal })
          rows += some.length
          progress(rows)
          if (batch.length > room) { cut = true; throw new Enough() }
        },
      })
    } catch (error) {
      if (!cut) throw error
    }
    signal.throwIfAborted()
    await new Promise<void>((resolve, reject) => { if (problem) reject(problem); else file.end((error?: Error | null) => (error ? reject(error) : resolve())) })
    if (!columns.length) throw new DbError('This gives no rows that could be combined.')
    const draft = guess!.draft(table)
    // The copy needs no key of its own, and what was text stays as it was written.
    draft.columns = names.map((name, i) => ({ ...draft.columns.find((c) => c.name === name)!, ...(columns[i]!.kind === 'text' ? { type: 'text' } : {}) }))
    const booleans = guess!.booleans.map((yes, i) => yes && columns[i]!.kind !== 'text')
    const lines = async function* () {
      let batch: (string | null)[][] = []
      for await (const line of createInterface({ input: createReadStream(spool, 'utf8'), crlfDelay: Infinity })) {
        batch.push((JSON.parse(line) as (string | null)[]).map((v, i) => (booleans[i] && v !== null ? (/^true$/i.test(v) ? '1' : '0') : v)))
        if (batch.length === 1000) { yield batch; batch = [] }
      }
      if (batch.length) yield batch
    }
    await target.applySchema('', createTableSql('main', draft, 'sqlite'))
    try {
      if (rows) await target.importRows('', await target.describe('', 'main', table), names, lines(), signal, () => {})
    } catch (error) {
      await target.applySchema('', [`DROP TABLE "${table.replaceAll('"', '""')}"`]).catch(() => {})
      throw error
    }
    return { rows, cut }
  } finally {
    file.destroy()
    await rm(spool, { force: true })
  }
}

/** Runs one read over results of several databases, in a database that is gone afterwards. */
export async function joinOnce(tables: { name: string; set: ResultSet }[], sql: string, maxRows: number, signal: AbortSignal): Promise<ResultSet> {
  const objection = aiReadObjection(sql, 'sqlite')
  if (objection) throw new DbError(`${objection} The query that joins can only read.`, { code: 'NOT_A_READ' })
  const folder = await mkdtemp(join(tmpdir(), 'storelight-join-'))
  const workspace = new Workspace(await newDatabase(folder, 'Joined'), {})
  try {
    await workspace.connect()
    for (const { name, set } of tables) {
      await fillFrom(workspace, name, join(folder, `${crypto.randomUUID()}.rows`), signal, async (sink) => { await sink.columns(set.columns); if (set.rows.length) await sink.rows(set.rows) }, () => {})
    }
    const late = AbortSignal.timeout(JOIN_MS)
    try {
      return await workspace.readOnce('join', '', sql, maxRows, AbortSignal.any([signal, late]))
    } catch (error) {
      if (late.aborted && !signal.aborted) throw new DbError(`The query that joins took longer than ${JOIN_MS / 1000} seconds. Join on columns that tell rows apart, or read less.`, { code: 'TOO_SLOW' })
      throw error
    }
  } finally {
    await workspace.close().catch(() => {})
    await rm(folder, { recursive: true, force: true })
  }
}
