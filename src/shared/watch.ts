import { isClipped, type Cell } from './types'

/** How often a query can run again by itself, in seconds. */
export const INTERVALS = [2, 5, 10, 30, 60, 300]
export const intervalName = (seconds: number): string => (seconds < 60 ? `${seconds} s` : `${seconds / 60} min`)

const same = (a: Cell | undefined, b: Cell | undefined): boolean => (isClipped(a) && isClipped(b) ? a.preview === b.preview && a.bytes === b.bytes : a === b)

/**
 * The cells that are not what they were, as `row:column`. Rows are matched by their first value when no two
 * rows share one, so that a new row at the top does not make everything below it look different.
 */
export function changedCells(before: Cell[][], after: Cell[][]): Set<string> {
  const out = new Set<string>()
  const byFirst = (rows: Cell[][]): Map<Cell, Cell[]> | null => {
    const map = new Map(rows.map((r) => [r[0] ?? null, r]))
    return map.size === rows.length && !map.has(null) ? map : null
  }
  const old = byFirst(before)
  const keyed = old !== null && byFirst(after) !== null && (after.length < 2 || after.some((r) => old.has(r[0]!)))
  for (const [i, row] of after.entries()) {
    const was = keyed && after.length > 1 ? old.get(row[0]!) : before[i]
    for (const [c, cell] of row.entries()) if (!was || !same(was[c], cell)) out.add(`${i}:${c}`)
  }
  return out
}
