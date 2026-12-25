/** Finds what is different between two results, such as those of two runs or of two servers. */
import { isClipped, type Cell, type ResultColumn } from './types'

export interface Results { columns: ResultColumn[]; rows: Cell[][] }
export type RowChangeKind = 'new' | 'gone' | 'different' | 'same'
export interface ResultDifference {
  /** Columns that both have, named as in the newer one. */
  columns: ResultColumn[]
  /** Rows of the newer result in its order, then those that only the older one has. */
  rows: { kind: RowChangeKind; now: Cell[] | null; before: Cell[] | null; changed: number[] }[]
  counts: Record<RowChangeKind, number>
  /** Names of columns that only one of them has. */
  onlyNow: string[]
  onlyBefore: string[]
}

/** One number can be written with more zeros by another server. */
const plain = (cell: Cell, column: ResultColumn): string | null => {
  if (cell === null) return null
  if (isClipped(cell)) return `${cell.bytes}\0${cell.preview}`
  return column.kind === 'number' && /^-?\d+\.\d+$/.test(cell) ? cell.replace(/\.?0+$/, '').replace(/^-0$/, '0') : cell
}

/** The places in both results of the columns that they share. A name used twice pairs up in order. */
function pairs(now: Results, before: Results): { now: number; before: number }[] {
  const free = before.columns.map((c) => c.name.toLowerCase()) as (string | null)[]
  return now.columns.flatMap((c, i) => {
    const at = free.indexOf(c.name.toLowerCase())
    if (at < 0) return []
    free[at] = null
    return [{ now: i, before: at }]
  })
}

const unique = (rows: Cell[][], at: number[], columns: ResultColumn[]): boolean => {
  const seen = new Set<string>()
  for (const row of rows) {
    const parts = at.map((i) => plain(row[i] ?? null, columns[i]!))
    if (parts.includes(null)) return false
    const key = JSON.stringify(parts)
    if (seen.has(key)) return false
    seen.add(key)
  }
  return true
}

/** The columns that tell the rows apart in both results: one, or else two. They are positions among the shared columns. */
export function suggestKey(now: Results, before: Results): number[] {
  const shared = pairs(now, before)
  const works = (at: number[]): boolean => unique(now.rows, at.map((i) => shared[i]!.now), now.columns) && unique(before.rows, at.map((i) => shared[i]!.before), before.columns)
  // Long texts and numbers with decimals rarely say which row it is.
  const likely = shared.map((_, i) => i).filter((i) => { const c = now.columns[shared[i]!.now]!; return c.kind !== 'json' && c.kind !== 'binary' && !/float|double|real|decimal|numeric/i.test(c.type) })
  for (const i of likely) if (works([i])) return [i]
  const few = likely.slice(0, 6)
  for (const [n, a] of few.entries()) for (const b of few.slice(n + 1)) if (works([a, b])) return [a, b]
  return []
}

/** Rows are matched by the key. Without one, only rows that are the same in every column are. */
export function compareResults(now: Results, before: Results, key: number[]): ResultDifference {
  const shared = pairs(now, before)
  const columns = shared.map((p) => now.columns[p.now]!)
  const pick = (rows: Cell[][], side: 'now' | 'before'): { row: Cell[]; plain: (string | null)[]; id: string }[] => rows.map((r) => {
    const row = shared.map((p) => r[p[side]] ?? null)
    const flat = row.map((c, i) => plain(c, columns[i]!))
    return { row, plain: flat, id: JSON.stringify(key.length ? key.map((i) => flat[i]) : flat) }
  })
  const old = new Map<string, ReturnType<typeof pick>>()
  const older = pick(before.rows, 'before')
  for (const o of older) { const list = old.get(o.id); if (list) list.push(o); else old.set(o.id, [o]) }
  for (const list of old.values()) list.reverse()
  const counts = { new: 0, gone: 0, different: 0, same: 0 }
  const matched = new Set<unknown>()
  const rows: ResultDifference['rows'] = pick(now.rows, 'now').map((n) => {
    const was = old.get(n.id)?.pop()
    if (!was) { counts.new++; return { kind: 'new', now: n.row, before: null, changed: [] } }
    matched.add(was)
    const changed = n.plain.flatMap((v, i) => (v === was.plain[i] ? [] : [i]))
    const kind = changed.length ? 'different' : 'same'
    counts[kind]++
    return { kind, now: n.row, before: was.row, changed }
  })
  for (const o of older) if (!matched.has(o)) { counts.gone++; rows.push({ kind: 'gone', now: null, before: o.row, changed: [] }) }
  return {
    columns, rows, counts,
    onlyNow: now.columns.filter((_, i) => !shared.some((p) => p.now === i)).map((c) => c.name), onlyBefore: before.columns.filter((_, i) => !shared.some((p) => p.before === i)).map((c) => c.name),
  }
}
