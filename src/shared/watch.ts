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

/** One row that is not what it was when the table was read the time before. */
export interface SeenChange {
  /** `left` is a row that the page no longer shows: deleted, or pushed off the page, or no longer what the filter asks for. */
  kind: 'new' | 'changed' | 'left'
  /** The values of the key, such as `id 7`. */
  key: string
  cells: { column: string; before: string; after: string }[]
}

/** How many changes a table keeps while it is watched. */
export const WATCH_LIMIT = 500

/**
 * What happened to the rows between two reads of the same page, told by their key. Nothing can be told without a key.
 * `hidden` says for which columns of a row of `after` the values must not be written out.
 */
export function rowChanges(columns: string[], keys: string[], before: Cell[][], after: Cell[][], hidden: (row: number, col: number) => boolean = () => false): SeenChange[] {
  const at = keys.map((k) => columns.indexOf(k))
  if (!at.length || at.includes(-1)) return []
  const text = (cell: Cell | undefined): string => (cell === null || cell === undefined ? 'NULL' : isClipped(cell) ? `${cell.preview}…` : cell.length > 80 ? `${cell.slice(0, 80)}…` : cell)
  const id = (row: Cell[]): string => JSON.stringify(at.map((i) => (isClipped(row[i]) ? row[i].preview : row[i])))
  const name = (row: Cell[], r: number | null): string => at.map((i) => `${columns[i]} ${r !== null && hidden(r, i) ? 'hidden' : text(row[i])}`).join(', ')
  const old = new Map(before.map((row) => [id(row), row]))
  const out: SeenChange[] = []
  const seen = new Set<string>()
  for (const [r, row] of after.entries()) {
    const key = id(row)
    seen.add(key)
    const was = old.get(key)
    if (!was) { out.push({ kind: 'new', key: name(row, r), cells: [] }); continue }
    const cells = row.flatMap((cell, c) => (same(was[c], cell) ? [] : [{ column: columns[c] ?? String(c + 1), ...(hidden(r, c) ? { before: 'hidden', after: 'hidden' } : { before: text(was[c]), after: text(cell) }) }]))
    if (cells.length) out.push({ kind: 'changed', key: name(row, r), cells })
  }
  // A row that left can no longer be asked whether it is covered, so its key is written only when no row hides that column.
  const covered = at.some((i) => after.some((_, r) => hidden(r, i)))
  for (const [key, row] of old) if (!seen.has(key)) out.push({ kind: 'left', key: covered ? at.map((i) => `${columns[i]} hidden`).join(', ') : name(row, null), cells: [] })
  return out
}
