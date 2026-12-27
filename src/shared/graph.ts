/** Nodes and relationships in a result of Neo4j, and where to draw them. */
import { FROM, ID, LABELS, TO, TYPE } from './cypher'
import { isClipped, type Cell, type ResultColumn } from './types'

export interface GraphNode { id: string; labels: string[]; caption: string; properties: Record<string, unknown>; /** Only known as the end of a relationship. */ bare?: true }
export interface GraphLink { id: string; type: string; from: string; to: string; properties: Record<string, unknown> }
export interface Graph { nodes: GraphNode[]; links: GraphLink[]; /** How many were left out, because they would only be a cloud. */ left: number }
export interface Spot { x: number; y: number }

export const MOST_NODES = 500
const NAMES = ['name', 'title', 'label', 'fullName', 'username', 'login', 'email', 'code', 'id', 'key']

/** What a person would call this node. */
export function captionOf(properties: Record<string, unknown>, labels: string[]): string {
  const keys = Object.keys(properties)
  const key = NAMES.map((n) => keys.find((k) => k.toLowerCase() === n.toLowerCase())).find((k) => k !== undefined && properties[k] !== null)
    ?? keys.find((k) => /name|title/i.test(k) && typeof properties[k] === 'string') ?? keys.find((k) => typeof properties[k] === 'string')
  const value = key === undefined ? undefined : properties[key]
  return value === undefined || value === null || typeof value === 'object' ? labels[0] ?? '' : String(value)
}

interface Found { id?: unknown; labels?: unknown; type?: unknown; from?: unknown; to?: unknown; properties?: unknown }
/** The graph that a result holds, or null when it holds none. */
export function readGraph(columns: Pick<ResultColumn, 'name' | 'type'>[], rows: Cell[][]): Graph | null {
  const nodes = new Map<string, GraphNode>()
  const links = new Map<string, GraphLink>()
  const node = (id: string, labels: string[], properties: Record<string, unknown>): void => { nodes.set(id, { id, labels, properties, caption: captionOf(properties, labels) }) }
  const take = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(take); return }
    if (typeof value !== 'object' || value === null) return
    const v = value as Found
    if (typeof v.id === 'string' && typeof v.properties === 'object' && v.properties !== null) {
      const properties = v.properties as Record<string, unknown>
      if (Array.isArray(v.labels)) return node(v.id, v.labels as string[], properties)
      if (typeof v.from === 'string' && typeof v.to === 'string') { links.set(v.id, { id: v.id, type: String(v.type), from: v.from, to: v.to, properties }); return }
    }
    Object.values(value).forEach(take)
  }
  const at = (name: string): number => columns.findIndex((c) => c.name === name)
  if (columns[0]?.name === ID && (at(LABELS) === 1 || at(FROM) === 1)) {
    const own = columns.flatMap((c, i) => (/^<\w+>$/.test(c.name) ? [] : [i]))
    for (const row of rows) {
      const text = (i: number): string => { const cell = row[i] ?? null; return isClipped(cell) ? `${cell.preview}…` : cell ?? '' }
      const properties = Object.fromEntries(own.flatMap((i) => (row[i] === null || row[i] === undefined ? [] : [[columns[i]!.name, text(i)]])))
      if (at(LABELS) === 1) node(text(0), JSON.parse(text(1)) as string[], properties)
      else links.set(text(0), { id: text(0), type: at(TYPE) < 0 ? '' : text(at(TYPE)), from: text(at(FROM)), to: text(at(TO)), properties })
    }
  } else {
    const held = columns.flatMap((c, i) => (/^(?:node|relationship|path|list|map|mixed)$/.test(c.type) ? [i] : []))
    for (const row of rows) for (const i of held) {
      const cell = row[i]
      if (typeof cell !== 'string' || !/^[[{]/.test(cell)) continue
      try { take(JSON.parse(cell)) } catch { /* It only looked like it. */ }
    }
  }
  for (const l of links.values()) for (const end of [l.from, l.to]) if (!nodes.has(end)) nodes.set(end, { id: end, labels: [], caption: '', properties: {}, bare: true })
  if (!nodes.size) return null
  return cut([...nodes.values()], [...links.values()])
}
function cut(nodes: GraphNode[], links: GraphLink[]): Graph {
  const kept = nodes.slice(0, MOST_NODES)
  const ids = new Set(kept.map((n) => n.id))
  return { nodes: kept, links: links.filter((l) => ids.has(l.from) && ids.has(l.to)), left: nodes.length - kept.length }
}
export function joinGraphs(a: Graph, b: Graph): Graph {
  const nodes = new Map(a.nodes.map((n) => [n.id, n]))
  for (const n of b.nodes) if (!nodes.has(n.id) || (nodes.get(n.id)!.bare && !n.bare)) nodes.set(n.id, n)
  const joined = cut([...nodes.values()], [...new Map([...a.links, ...b.links].map((l) => [l.id, l])).values()])
  return { ...joined, left: joined.left + a.left }
}

const APART = 110
/** Pushes nodes away from each other and pulls those that are connected together. Nodes in `fixed` stay where they are. */
export function placeGraph(graph: Pick<Graph, 'nodes' | 'links'>, fixed: ReadonlyMap<string, Spot> = new Map()): Map<string, Spot> {
  return fixed.size ? settle(graph, fixed) : pack(groupsOf(graph).map((group) => settle(group, fixed)))
}

/** The parts of a graph that are not connected to each other. */
function groupsOf({ nodes, links }: Pick<Graph, 'nodes' | 'links'>): Pick<Graph, 'nodes' | 'links'>[] {
  const parent = new Map(nodes.map((n) => [n.id, n.id]))
  const root = (id: string): string => {
    let at = id
    while (parent.get(at) !== at) { parent.set(at, parent.get(parent.get(at)!)!); at = parent.get(at)! }
    return at
  }
  const drawn = links.filter((l) => parent.has(l.from) && parent.has(l.to))
  for (const l of drawn) parent.set(root(l.from), root(l.to))
  const groups = new Map<string, { nodes: GraphNode[]; links: Graph['links'] }>()
  for (const n of nodes) { const key = root(n.id); if (!groups.has(key)) groups.set(key, { nodes: [], links: [] }); groups.get(key)!.nodes.push(n) }
  for (const l of drawn) groups.get(root(l.from))!.links.push(l)
  return [...groups.values()]
}

/** Puts parts next to each other in rows, the tallest first, in about the shape of a window. */
function pack(parts: Map<string, Spot>[]): Map<string, Spot> {
  const [wide, tall] = [APART * 1.1, APART * 0.9]
  const boxes = parts.map((spots) => {
    const xs = [...spots.values()].map((p) => p.x)
    const ys = [...spots.values()].map((p) => p.y)
    const [left, top] = [Math.min(...xs), Math.min(...ys)]
    return { spots, left, top, width: Math.max(...xs) - left + wide, height: Math.max(...ys) - top + tall }
  }).sort((a, b) => b.height - a.height)
  const row = Math.max(...boxes.map((b) => b.width), Math.sqrt(boxes.reduce((sum, b) => sum + b.width * b.height, 0) * 2.4))
  const out = new Map<string, Spot>()
  let [x, y, height] = [0, 0, 0]
  for (const box of boxes) {
    if (x && x + box.width > row) { x = 0; y += height; height = 0 }
    for (const [id, p] of box.spots) out.set(id, { x: p.x - box.left + x, y: p.y - box.top + y })
    x += box.width
    height = Math.max(height, box.height)
  }
  return out
}

function settle({ nodes, links }: Pick<Graph, 'nodes' | 'links'>, fixed: ReadonlyMap<string, Spot>): Map<string, Spot> {
  const count = nodes.length
  const index = new Map(nodes.map((n, i) => [n.id, i]))
  const pairs = links.flatMap((l) => { const [a, b] = [index.get(l.from), index.get(l.to)]; return a === undefined || b === undefined || a === b ? [] : [[a, b] as const] })
  const x = new Float64Array(count)
  const y = new Float64Array(count)
  const free = nodes.map((n) => !fixed.has(n.id))
  nodes.forEach((n, i) => {
    const known = fixed.get(n.id)
    // New ones start next to the one that they are connected to.
    const near = known ? undefined : pairs.flatMap(([a, b]) => (a === i ? [b] : b === i ? [a] : [])).map((j) => fixed.get(nodes[j]!.id)).find(Boolean)
    const angle = i * 2.399963
    const away = near ? APART * 0.8 : APART * 0.6 * Math.sqrt(i + 0.5)
    x[i] = known?.x ?? (near?.x ?? 0) + Math.cos(angle) * away
    y[i] = known?.y ?? (near?.y ?? 0) + Math.sin(angle) * away
  })
  const rounds = count > 250 ? 160 : 300
  for (let round = 0; round < rounds; round++) {
    const heat = APART * 0.5 * (1 - round / rounds) + 0.5
    const dx = new Float64Array(count)
    const dy = new Float64Array(count)
    for (let i = 0; i < count; i++) for (let j = i + 1; j < count; j++) {
      const [ax, ay] = [x[i]! - x[j]!, y[i]! - y[j]!]
      const square = ax * ax + ay * ay + 0.01
      // Those far away do not matter, so groups without a connection do not drift apart for ever.
      if (square > (APART * 5) ** 2) continue
      const push = (APART * APART) / square
      dx[i]! += ax * push; dy[i]! += ay * push; dx[j]! -= ax * push; dy[j]! -= ay * push
    }
    for (const [a, b] of pairs) {
      const [ax, ay] = [x[a]! - x[b]!, y[a]! - y[b]!]
      const pull = Math.sqrt(ax * ax + ay * ay) / APART
      dx[a]! -= ax * pull; dy[a]! -= ay * pull; dx[b]! += ax * pull; dy[b]! += ay * pull
    }
    for (let i = 0; i < count; i++) {
      if (!free[i]) continue
      dx[i]! -= x[i]! * 0.03; dy[i]! -= y[i]! * 0.03
      const length = Math.hypot(dx[i]!, dy[i]!) || 1
      const step = Math.min(length, heat) / length
      x[i]! += dx[i]! * step; y[i]! += dy[i]! * step
    }
  }
  return new Map(nodes.map((n, i) => [n.id, { x: x[i]!, y: y[i]! }]))
}
