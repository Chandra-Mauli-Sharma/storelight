import { literal, quoteIdent } from '../shared/sql'
import type { BackupSink } from './backup'
import type { DbSession } from './driver'

const q = (name: string): string => quoteIdent(name, 'sqlite')
const AT_ONCE = 1000
/** Cloudflare D1 takes no longer statement than 100 KB, so what is written can go back there too. */
const MOST = 45_000

/**
 * Writes a script that builds a SQLite database again. Only needed for one on the web, which cannot be copied as a file.
 * Rows are asked for in parts, one after the other, so changes that others make meanwhile can be in it for one table and not for another.
 */
export async function backupRemote(session: DbSession, sink: BackupSink, signal: AbortSignal): Promise<number> {
  const read = async (sql: string): Promise<(string | null)[][]> => {
    signal.throwIfAborted()
    return (await session.execute(sql, { maxRows: 200_000 }))[0]!.rows as (string | null)[][]
  }
  const kept = await read(`SELECT s.type, s.name, s.sql, (SELECT l.type || l.wr FROM pragma_table_list l WHERE l.schema = 'main' AND l.name = s.name) FROM sqlite_schema s
    WHERE s.sql IS NOT NULL AND s.name NOT LIKE 'sqlite!_%' ESCAPE '!' AND s.tbl_name NOT LIKE '!_cf!_%' ESCAPE '!' AND s.tbl_name NOT LIKE 'libsql!_%' ESCAPE '!' ORDER BY s.rowid`)
  // Tables that belong to a virtual one are made with it, and are filled again with its rows.
  const made = kept.filter(([type, , , how]) => type === 'table' && !how?.startsWith('shadow'))
  // The rows that others point at come first, because Cloudflare D1 always checks foreign keys.
  const links = await read(`SELECT DISTINCT lower(s.name), lower(f."table") FROM sqlite_schema s JOIN pragma_foreign_key_list(s.name) f WHERE s.type = 'table' AND s.name NOT LIKE '!_cf!_%' ESCAPE '!'`)
  const tables: typeof made = []
  const seen = new Set<string>()
  const add = (name: string): void => {
    if (seen.has(name)) return
    seen.add(name)
    for (const [from, to] of links) if (from === name) add(to!)
    tables.push(...made.filter((t) => t[1]!.toLowerCase() === name))
  }
  for (const [, name] of made) add(name!.toLowerCase())
  await sink.write('-- A backup of a SQLite database, made by Storelight\nPRAGMA foreign_keys = OFF;\nPRAGMA defer_foreign_keys = ON;\n\n')
  for (const [, , sql] of tables) await sink.write(`${sql};\n`)
  let total = 0
  for (const [, name, , how] of tables) {
    const columns = (await read(`SELECT name FROM pragma_table_xinfo(${literal(name!, 'text', 'sqlite')}) WHERE hidden = 0 ORDER BY cid`)).map((r) => r[0]!)
    if (!columns.length) continue
    const byRow = !how?.endsWith('1') && !columns.some((c) => /^rowid$/i.test(c))
    const head = `INSERT INTO ${q(name!)} (${columns.map(q).join(', ')}) VALUES\n`
    const values = columns.map((c) => `quote(${q(c)})`).join(', ')
    let after: string | null = null
    let at = 0
    for (;;) {
      const rows: (string | null)[][] = byRow
        ? await read(`SELECT ${values}, rowid FROM ${q(name!)}${after === null ? '' : ` WHERE rowid > ${after}`} ORDER BY rowid LIMIT ${AT_ONCE}`)
        : await read(`SELECT ${values} FROM ${q(name!)} LIMIT ${AT_ONCE} OFFSET ${at}`)
      let part = ''
      for (const row of rows) {
        const one = `(${row.slice(0, columns.length).join(', ')})`
        if (part && part.length + one.length > MOST) { await sink.write(`${head}${part};\n`); part = '' }
        part += `${part ? ',\n' : ''}${one}`
      }
      if (part) await sink.write(`${head}${part};\n`)
      total += rows.length
      at += rows.length
      sink.progress(total, name!)
      if (rows.length < AT_ONCE) break
      after = rows.at(-1)!.at(-1)!
    }
  }
  await sink.write('\n')
  // Triggers come last, so that they do not run for rows that are put back.
  for (const kind of ['index', 'view', 'trigger']) for (const [type, , sql] of kept) if (type === kind) await sink.write(`${sql};\n`)
  return total
}
