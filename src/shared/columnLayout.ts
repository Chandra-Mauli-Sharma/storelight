/** How the columns of a table are laid out: in which order, which are out of sight, and which stay at the left. */
export interface ColumnLayout { order: string[]; hidden: string[]; kept: string[] }
export const NO_LAYOUT: ColumnLayout = { order: [], hidden: [], kept: [] }

/** A name for each column that stays the same when columns move. A result can use one name twice. */
export function columnIds(columns: readonly { name: string }[]): string[] {
  const seen = new Map<string, number>()
  return columns.map(({ name }) => {
    const n = (seen.get(name) ?? 0) + 1
    seen.set(name, n)
    return n === 1 ? name : `${name}\0${n}`
  })
}

/** The places to take the columns from, or null when they stay as they are. A column that came later stands behind the one it follows in the table. */
export function arrangement(ids: readonly string[], order: readonly string[]): number[] | null {
  if (!order.length) return null
  const at = new Map(ids.map((id, i) => [id, i]))
  const out = [...new Set(order)].flatMap((id) => at.get(id) ?? [])
  const known = new Set(out)
  for (const i of ids.keys()) if (!known.has(i)) {
    out.splice(i === 0 ? 0 : out.indexOf(i - 1) + 1, 0, i)
    known.add(i)
  }
  return out.every((from, i) => from === i) ? null : out
}
export const arrange = <T>(row: readonly T[], from: readonly number[] | null): T[] => (from ? from.map((i) => row[i]!) : (row as T[]))

/** Moves one entry to the place of another. */
export function moved<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list]
  next.splice(to, 0, ...next.splice(from, 1))
  return next
}

/** Reads what was kept before, which another version may have written. */
export function readLayouts(text: string | null): [string, ColumnLayout][] {
  try {
    const all: unknown = JSON.parse(text ?? '[]')
    if (!Array.isArray(all)) return []
    const texts = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
    return all.flatMap((entry: unknown): [string, ColumnLayout][] => {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string') return []
      const l = (entry[1] ?? {}) as Partial<Record<keyof ColumnLayout, unknown>>
      return [[entry[0], { order: texts(l.order), hidden: texts(l.hidden), kept: texts(l.kept) }]]
    })
  } catch {
    return []
  }
}
export const MOST_LAYOUTS = 300
/** The newest come first, and the oldest are let go. A table in its own order needs no entry. */
export function withLayout(all: [string, ColumnLayout][], place: string, layout: ColumnLayout): [string, ColumnLayout][] {
  const others = all.filter(([p]) => p !== place)
  return layout.order.length || layout.hidden.length || layout.kept.length ? [[place, layout] as [string, ColumnLayout], ...others].slice(0, MOST_LAYOUTS) : others
}
