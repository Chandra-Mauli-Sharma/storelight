import { firstRows, literal, qualified, quoteIdent } from '../shared/sql'
import { rowMaker, type ColumnPlan, type TestDataContext } from '../shared/testData'
import type { Engine, TableDetail } from '../shared/types'
import type { DbSession } from './driver'

const SAMPLE = 1000
const MAX_TAKEN = 200_000

/** Reads what the made-up rows have to fit in with. Without `all`, only enough to suggest something and show examples. */
export async function testDataContext(session: DbSession, engine: Engine, detail: TableDetail, all: boolean): Promise<TestDataContext> {
  const q = (name: string): string => quoteIdent(name, engine)
  const read = async (sql: string, maxRows: number): Promise<(string | null)[][]> => {
    const [set] = await session.execute(sql, { maxRows })
    // A value that is too long to compare cannot be in an index either.
    return set!.rows.map((r) => r.map((v) => (v === null || typeof v === 'string' ? v : v.preview)))
  }
  const some = (columns: string[], schema: string, table: string, where: string, limit: number): string =>
    `SELECT ${engine === 'mssql' ? `TOP (${limit}) ` : ''}${columns.map(q).join(', ')} FROM ${qualified(schema, table, engine)}${where}${engine === 'mssql' ? '' : firstRows(limit, engine)}`

  const links: string[][][] = []
  for (const key of detail.foreignKeys) {
    const where = ` WHERE ${key.refColumns.map((c) => `${q(c)} IS NOT NULL`).join(' AND ')}`
    links.push(await read(some(key.refColumns, key.refSchema || detail.schema, key.refTable, where, all ? SAMPLE : 50), SAMPLE) as string[][])
  }
  const taken: TestDataContext['taken'] = []
  const highest: Record<string, string> = {}
  const known = new Map(detail.columns.map((c) => [c.name, c]))
  for (const index of detail.indexes) {
    // An index on an expression has no columns to compare. The server still checks it.
    if (!index.unique || !index.columns.length || index.columns.some((c) => !known.has(c))) continue
    const numbered = index.columns.length === 1 && known.get(index.columns[0]!)!.kind === 'number'
    if (numbered) highest[index.columns[0]!] = (await read(`SELECT MAX(${q(index.columns[0]!)}) FROM ${qualified(detail.schema, detail.name, engine)}`, 1))[0]?.[0]?.replace(/\..*$/, '') ?? '0'
    taken.push({ columns: index.columns, rows: all ? await read(some(index.columns, detail.schema, detail.name, '', MAX_TAKEN), MAX_TAKEN) : [] })
  }
  const enums: Record<string, string[]> = {}
  if (engine === 'postgres') {
    for (const [column, value] of await read(
      `SELECT a.attname, e.enumlabel FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_enum e ON e.enumtypid = a.atttypid JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = ${literal(detail.schema, 'text', engine)} AND c.relname = ${literal(detail.name, 'text', engine)} AND a.attnum > 0 ORDER BY a.attnum, e.enumsortorder`, 10_000,
    )) (enums[column!] ??= []).push(value!)
  }
  const json = engine === 'mysql' && (await session.serverInfo()).flavor === 'MariaDB'
    ? (await read(`SELECT CHECK_CLAUSE FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = ${literal(detail.schema, 'text', engine)} AND TABLE_NAME = ${literal(detail.name, 'text', engine)}`, 10_000)).flatMap(([sql]) => { const name = /^json_valid\(`((?:[^`]|``)+)`\)$/.exec(sql!)?.[1]; return name ? [name.replaceAll('``', '`')] : [] }) : []
  return { detail, enums, links, taken, highest, json }
}

/** Rows in batches. The maker stops with an error when no more can be made, and then none are kept. */
export function testRows(context: TestDataContext, plan: ColumnPlan[], engine: Engine, count: number, next: () => number): { columns: string[]; batches: AsyncIterable<(string | null)[][]> } {
  const maker = rowMaker(context, plan, engine, next)
  return {
    columns: maker.columns,
    batches: (async function* () {
      for (let done = 0; done < count; done += 500) yield Array.from({ length: Math.min(500, count - done) }, maker.row)
    })(),
  }
}
