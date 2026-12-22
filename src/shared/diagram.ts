/** Places the tables of a schema so that the lines between them are short and mostly run one way. */
export interface DiagramTable {
  name: string
  columns: { name: string; type: string; primaryKey: boolean }[]
}
export interface DiagramKey {
  table: string
  columns: string[]
  refTable: string
  refColumns: string[]
}
export interface Diagram {
  tables: DiagramTable[]
  keys: DiagramKey[]
}
export interface Point { x: number; y: number }

export const CARD = { width: 230, head: 32, row: 22, foot: 6, gapX: 110, gapY: 28 }
const MOST_ROWS = 16

/** Wide tables show their key columns first and count the rest. */
export function shownColumns(table: DiagramTable, keys: DiagramKey[]): { columns: DiagramTable['columns']; hidden: number } {
  if (table.columns.length <= MOST_ROWS) return { columns: table.columns, hidden: 0 }
  const linked = new Set(keys.flatMap((k) => [...(k.table === table.name ? k.columns : []), ...(k.refTable === table.name ? k.refColumns : [])]))
  const important = table.columns.filter((c) => c.primaryKey || linked.has(c.name))
  const chosen = new Set([...important, ...table.columns.filter((c) => !important.includes(c))].slice(0, Math.max(MOST_ROWS - 1, important.length)))
  return { columns: table.columns.filter((c) => chosen.has(c)), hidden: table.columns.length - chosen.size }
}

export function cardHeight(table: DiagramTable, keys: DiagramKey[]): number {
  const { columns, hidden } = shownColumns(table, keys)
  return CARD.head + (columns.length + (hidden ? 1 : 0)) * CARD.row + CARD.foot
}

export function layout({ tables, keys }: Diagram): Map<string, Point> {
  const at = new Map<string, Point>()
  const byName = new Map(tables.map((t) => [t.name, t]))
  const links = keys.filter((k) => k.table !== k.refTable && byName.has(k.table) && byName.has(k.refTable))
  const parents = new Map<string, Set<string>>()
  const near = new Map<string, Set<string>>()
  const add = (map: Map<string, Set<string>>, a: string, b: string): void => void (map.get(a) ?? map.set(a, new Set()).get(a)!).add(b)
  for (const k of links) {
    add(parents, k.table, k.refTable)
    add(near, k.table, k.refTable)
    add(near, k.refTable, k.table)
  }
  const height = (name: string): number => cardHeight(byName.get(name)!, keys)

  // Tables that point at others go to the right of them. A cycle is cut where it is met again.
  const ranks = new Map<string, number>()
  const rank = (name: string, path: Set<string>): number => {
    const known = ranks.get(name)
    if (known !== undefined) return known
    path.add(name)
    let value = 0
    for (const parent of parents.get(name) ?? []) if (!path.has(parent)) value = Math.max(value, rank(parent, path) + 1)
    path.delete(name)
    ranks.set(name, value)
    return value
  }

  let top = 0
  const seen = new Set<string>()
  const groups: string[][] = []
  for (const t of tables) {
    if (seen.has(t.name) || !near.has(t.name)) continue
    const group = [t.name]
    seen.add(t.name)
    for (const name of group) for (const other of near.get(name)!) if (!seen.has(other)) { seen.add(other); group.push(other) }
    groups.push(group)
  }
  for (const group of groups.sort((a, b) => b.length - a.length)) {
    const layers: string[][] = []
    for (const name of group) (layers[rank(name, new Set())] ??= []).push(name)
    const columns = layers.filter(Boolean)
    // Each pass moves a table towards the middle of the ones it is linked to.
    for (let pass = 0; pass < 6; pass++) {
      const order = new Map(columns.flatMap((c) => c.map((name, i): [string, number] => [name, (i + 0.5) / c.length])))
      for (const c of columns) {
        const pull = new Map(c.map((name) => {
          const others = [...near.get(name)!].map((o) => order.get(o)!)
          return [name, others.reduce((sum, v) => sum + v, 0) / others.length] as const
        }))
        c.sort((a, b) => pull.get(a)! - pull.get(b)! || a.localeCompare(b))
      }
    }
    // A tall layer is folded, so that one popular table does not make the page endless.
    const total = group.reduce((sum, name) => sum + height(name) + CARD.gapY, 0)
    const limit = Math.max(700, Math.sqrt(total * (CARD.width + CARD.gapX)))
    const folded = columns.flatMap((c) => {
      const parts: string[][] = [[]]
      let used = 0
      for (const name of c) {
        if (used > 0 && used + height(name) > limit) { parts.push([]); used = 0 }
        parts.at(-1)!.push(name)
        used += height(name) + CARD.gapY
      }
      return parts
    })
    const tallest = Math.max(...folded.map((c) => c.reduce((sum, name) => sum + height(name) + CARD.gapY, -CARD.gapY)))
    folded.forEach((c, i) => {
      let y = top + (tallest - c.reduce((sum, name) => sum + height(name) + CARD.gapY, -CARD.gapY)) / 2
      for (const name of c) {
        at.set(name, { x: i * (CARD.width + CARD.gapX), y: Math.round(y) })
        y += height(name) + CARD.gapY
      }
    })
    top += tallest + 70
  }

  // Tables with no links fill a grid below, each in the shortest column.
  const alone = tables.filter((t) => !at.has(t.name))
  const bottoms = Array.from({ length: Math.min(5, Math.max(1, Math.ceil(Math.sqrt(alone.length)))) }, () => top)
  for (const t of alone) {
    const i = bottoms.indexOf(Math.min(...bottoms))
    at.set(t.name, { x: i * (CARD.width + 40), y: bottoms[i]! })
    bottoms[i]! += height(t.name) + CARD.gapY
  }
  return at
}

export function mermaid({ tables, keys }: Diagram): string {
  const safe = (text: string): string => text.replace(/[^\p{L}\p{N}_]+/gu, '_') || '_'
  const lines = ['erDiagram']
  for (const t of tables) {
    lines.push(`  ${safe(t.name)} {`)
    for (const c of t.columns) {
      const marks = [c.primaryKey && 'PK', keys.some((k) => k.table === t.name && k.columns.includes(c.name)) && 'FK'].filter(Boolean).join(', ')
      lines.push(`    ${safe(c.type.replace(/\(.*\)/, ''))} ${safe(c.name)}${marks ? ` ${marks}` : ''}`)
    }
    lines.push('  }')
  }
  const names = new Set(tables.map((t) => t.name))
  for (const k of keys) if (names.has(k.table) && names.has(k.refTable)) lines.push(`  ${safe(k.refTable)} ||--o{ ${safe(k.table)} : "${safe(k.columns.join('_'))}"`)
  return lines.join('\n')
}
