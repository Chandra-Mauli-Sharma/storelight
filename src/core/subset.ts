import { literal, qualified, quoteIdent } from '../shared/sql'
import { isClipped, type Subset, type SubsetReport, type TableDetail } from '../shared/types'
import type { DbSession } from './driver'
import { DbError } from './errors'
import type { SqlEngine } from '../shared/rows'

/** More than this is not a small piece any more, and would fill the memory with keys. */
const MOST = 200_000
/** Which rows of a table to take: those whose values in these columns are one of these. */
export interface Picked { columns: string[]; keys: (string | null)[][] }
interface Link { columns: string[]; table: string; there: string[]; guessed?: true }
interface Row { [column: string]: string | null }

const chunks = <T,>(all: T[], size: number): T[][] => Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size))

/** Conditions that find the rows with these values, a few hundred of them at a time. */
export function conditionsFor({ columns, keys }: Picked, detail: TableDetail, engine: SqlEngine): string[] {
  const kinds = columns.map((c) => detail.columns.find((x) => x.name === c)!.kind)
  const names = columns.map((c) => quoteIdent(c, engine))
  if (columns.length === 1 && keys.every((k) => k[0] !== null)) return chunks(keys, 500).map((part) => `${names[0]} IN (${part.map((k) => literal(k[0]!, kinds[0]!, engine)).join(', ')})`)
  return chunks(keys, 150).map((part) => part.map((k) => `(${k.map((v, i) => (v === null ? `${names[i]} IS NULL` : `${names[i]} = ${literal(v, kinds[i]!, engine)}`)).join(' AND ')})`).join(' OR '))
}

/** The table that a column such as customer_id most likely means, for databases without foreign keys. */
export function linkByName(column: string, tables: string[]): string | null {
  const about = (/^(.+)_id$/i.exec(column) ?? /^(.*[a-z\d])(?:Id|ID)$/.exec(column))?.[1]?.toLowerCase()
  if (!about) return null
  const wanted = [about, `${about}s`, `${about}es`, about.replace(/y$/, 'ies')]
  return tables.find((t) => wanted.includes(t.toLowerCase())) ?? null
}

/**
 * Picks some rows of one table, with every row that they point at, so that no key leads nowhere.
 * With `children`, rows that point at the picked ones come along too, such as the items of an order.
 */
export async function pickSubset(session: DbSession, engine: SqlEngine, schema: string, subset: Subset, signal: AbortSignal): Promise<{ picked: Map<string, Picked>; report: SubsetReport }> {
  if (!Number.isInteger(subset.count) || subset.count < 1 || subset.count > 50_000) throw new DbError('Choose from 1 to 50,000 rows to start with.')
  const where = subset.where?.trim() ?? ''
  if (/;|--|\/\*|(?:^|\s)#/.test(where.replace(/'(?:[^']|'')*'/g, ''))) throw new DbError('Enter one condition, without a semicolon or a comment.')
  const details = new Map<string, TableDetail>()
  const tables = (await session.listObjects(schema)).filter((o) => o.kind === 'table').map((o) => o.name)
  const describe = async (table: string): Promise<TableDetail> => {
    const known = details.get(table) ?? (await session.describeTable(schema, table))
    details.set(table, known)
    return known
  }
  // Names are only followed when the database says nothing itself.
  const names = await session.columnNames(schema)
  const links = async (table: string): Promise<Link[]> => {
    const { foreignKeys, columns } = await describe(table)
    const keys = foreignKeys.filter((k) => k.refSchema === schema && tables.includes(k.refTable)).map((k): Link => ({ columns: k.columns, table: k.refTable, there: k.refColumns }))
    for (const c of columns) {
      const other = keys.some((k) => k.columns.includes(c.name)) ? null : linkByName(c.name, tables)
      if (!other || other === table) continue
      const { rowKey, columns: theirs } = await describe(other)
      if (rowKey.length === 1 && theirs.find((x) => x.name === rowKey[0])?.kind === c.kind) keys.push({ columns: [c.name], table: other, there: rowKey, guessed: true })
    }
    return keys
  }
  const incoming = async (table: string): Promise<(Link & { from: string })[]> => {
    const out: (Link & { from: string })[] = []
    for (const [name, columns] of Object.entries(names)) {
      if (name === table || !tables.includes(name)) continue
      const { referencedBy } = await describe(table)
      if (!referencedBy.some((r) => r.table === name) && !columns.some((c) => linkByName(c, [table]))) continue
      for (const link of await links(name)) if (link.table === table) out.push({ ...link, from: name })
    }
    return out
  }

  const rows = new Map<string, Map<string, Row>>()
  const guessed = new Set<string>()
  const wanted = new Map<string, string[]>()
  let total = 0
  /** The columns that name a row, and those that lead to others. */
  const needed = async (table: string): Promise<string[]> => {
    let known = wanted.get(table)
    if (!known) {
      const detail = await describe(table)
      known = [...new Set([...detail.rowKey, ...(await links(table)).flatMap((l) => l.columns), ...(await incoming(table)).flatMap((l) => l.there)])]
      wanted.set(table, known)
    }
    return known
  }
  const fetch = async (table: string, condition: string, limit: number | null): Promise<Row[]> => {
    signal.throwIfAborted()
    const detail = await describe(table)
    const columns = await needed(table)
    if (!columns.length) throw new DbError(`${table} has no key, so single rows of it cannot be picked.`)
    const order = limit !== null && detail.rowKey.length ? ` ORDER BY ${detail.rowKey.map((k) => `${quoteIdent(k, engine)} DESC`).join(', ')}` : ''
    const top = limit !== null && engine === 'mssql' ? `TOP ${limit} ` : ''
    const end = limit === null || engine === 'mssql' ? '' : engine === 'oracle' ? ` FETCH FIRST ${limit} ROWS ONLY` : ` LIMIT ${limit}`
    const [set] = await session.execute(`SELECT ${top}${columns.map((c) => quoteIdent(c, engine)).join(', ')} FROM ${qualified(schema, table, engine)}${condition ? ` WHERE ${condition}` : ''}${order}${end}`, { maxRows: MOST + 1 })
    const have = rows.get(table) ?? new Map<string, Row>()
    rows.set(table, have)
    const names = detail.rowKey.length ? detail.rowKey : columns
    const fresh: Row[] = []
    for (const r of set!.rows) {
      if (r.some((v) => v !== null && isClipped(v))) throw new DbError(`A key of ${table} is too long.`)
      const row = Object.fromEntries(columns.map((c, i) => [c, r[i] as string | null]))
      const key = JSON.stringify(names.map((n) => row[n]))
      if (have.has(key)) continue
      have.set(key, row)
      fresh.push(row)
    }
    total += fresh.length
    if (total > MOST) throw new DbError(`This would take more than ${MOST.toLocaleString('en-US')} rows. Start with fewer.`)
    return fresh
  }
  const values = (from: Row[], columns: string[]): (string | null)[][] => [...new Map(from.map((r) => columns.map((c) => r[c] ?? null)).filter((k) => k.every((v) => v !== null)).map((k) => [JSON.stringify(k), k])).values()]

  await describe(subset.table)
  const queue: { table: string; fresh: Row[]; down: boolean }[] = [{ table: subset.table, fresh: await fetch(subset.table, where, subset.count), down: subset.children }]
  while (queue.length) {
    const { table, fresh, down } = queue.shift()!
    if (!fresh.length) continue
    for (const link of await links(table)) {
      const have = new Set([...(rows.get(link.table)?.values() ?? [])].map((r) => JSON.stringify(link.there.map((c) => r[c] ?? null))))
      await needed(link.table)
      const keys = values(fresh, link.columns).filter((k) => !have.has(JSON.stringify(k)))
      if (!keys.length) continue
      if (link.guessed) guessed.add(link.table)
      const found: Row[] = []
      for (const condition of conditionsFor({ columns: link.there, keys }, await describe(link.table), engine)) found.push(...(await fetch(link.table, condition, null)))
      queue.push({ table: link.table, fresh: found, down: false })
    }
    if (!down) continue
    for (const link of await incoming(table)) {
      const keys = values(fresh, link.there)
      const found: Row[] = []
      for (const condition of conditionsFor({ columns: link.columns, keys }, await describe(link.from), engine)) found.push(...(await fetch(link.from, condition, null)))
      if (link.guessed && found.length) guessed.add(link.from)
      queue.push({ table: link.from, fresh: found, down: true })
    }
  }

  // Tables that others point at go first, for places where the keys are there already.
  const order: string[] = []
  const visit = async (table: string, above: string[]): Promise<void> => {
    if (order.includes(table) || above.includes(table)) return
    for (const link of await links(table)) if (rows.get(link.table)?.size) await visit(link.table, [...above, table])
    order.push(table)
  }
  for (const [table, all] of rows) if (all.size) await visit(table, [])
  const picked = new Map<string, Picked>()
  for (const table of order) {
    const { rowKey } = await describe(table)
    const columns = rowKey.length ? rowKey : await needed(table)
    picked.set(table, { columns, keys: [...rows.get(table)!.values()].map((r) => columns.map((c) => r[c] ?? null)) })
  }
  return { picked, report: { tables: order.map((name) => ({ name, rows: rows.get(name)!.size, ...(guessed.has(name) ? { guessed: true as const } : {}) })) } }
}
