import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as Press, type ReactElement } from 'react'
import { cypherText } from '../../shared/cypher'
import { joinGraphs, placeGraph, readGraph, type Graph, type GraphNode, type Spot } from '../../shared/graph'
import { formatCount } from './actions'
import { Icon } from './icons'
import { api } from './request'
import { attempt, toast } from './state'
import { coveredSet } from './veil'

interface View { x: number; y: number; zoom: number }
const RADIUS = 26
/** How many neighbours come with one step. */
const STEP = 50
const COLOURS = 8
const clamp = (zoom: number): number => Math.max(0.1, Math.min(3, zoom))
const cut = (text: string, chars: number): string => (text.length > chars ? `${text.slice(0, chars - 1)}…` : text)
const shown = (value: unknown): string => (typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value))

/** Draws the nodes of a result and how they are connected. A double-click brings the neighbours of a node. */
export function GraphView({ graph, connectionId, database }: { graph: Graph; connectionId: string | null; database: string }): ReactElement {
  const [all, setAll] = useState(graph)
  const [at, setAt] = useState(() => placeGraph(graph))
  const [view, setView] = useState<View>({ x: 0, y: 0, zoom: 1 })
  const [picked, setPicked] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const slot = useRef(`graph:${crypto.randomUUID()}`)
  const fit = (points = at): void => {
    const { width, height } = box.current!.getBoundingClientRect()
    const xs = [...points.values()].map((p) => p.x)
    const ys = [...points.values()].map((p) => p.y)
    const [left, right, top, bottom] = [Math.min(...xs) - 60, Math.max(...xs) + 60, Math.min(...ys) - 50, Math.max(...ys) + 50]
    const zoom = clamp(Math.min(1.2, width / (right - left), height / (bottom - top)))
    setView({ zoom, x: width / 2 - ((left + right) / 2) * zoom, y: height / 2 - ((top + bottom) / 2) * zoom })
  }
  useEffect(() => { const placed = placeGraph(graph); setAll(graph); setAt(placed); setPicked(null); fit(placed) }, [graph])
  useLayoutEffect(() => {
    const element = box.current!
    const wheel = (e: WheelEvent): void => {
      e.preventDefault()
      const r = element.getBoundingClientRect()
      zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002)), e.clientX - r.left, e.clientY - r.top)
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [])
  // Nothing of this is needed by the server once the picture is gone.
  useEffect(() => () => { if (connectionId) void api.closeTab(connectionId, slot.current).catch(() => {}) }, [connectionId])
  const zoomAt = (by: number, x: number, y: number): void => setView((v) => { const zoom = clamp(v.zoom * by); const scale = zoom / v.zoom; return { zoom, x: x - (x - v.x) * scale, y: y - (y - v.y) * scale } })
  const zoomBy = (by: number): void => { const { width, height } = box.current!.getBoundingClientRect(); zoomAt(by, width / 2, height / 2) }

  const labels = useMemo(() => {
    const counts = new Map<string, number>()
    for (const n of all.nodes) if (n.labels[0]) counts.set(n.labels[0], (counts.get(n.labels[0]) ?? 0) + 1)
    return [...counts].sort((a, b) => b[1] - a[1])
  }, [all])
  const colourOf = (label: string | undefined): string => { const i = labels.findIndex(([l]) => l === label); return i < 0 || i >= COLOURS ? 'var(--ink-soft)' : `var(--series-${i + 1})` }
  const near = useMemo(() => (picked ? new Set([picked, ...all.links.flatMap((l) => (l.from === picked ? [l.to] : l.to === picked ? [l.from] : l.id === picked ? [l.from, l.to] : []))]) : null), [picked, all])
  /** Several between the same two are bent away from each other. */
  const lines = useMemo(() => {
    const seen = new Map<string, number>()
    const sums = new Map<string, number>()
    const pair = (a: string, b: string): string => (a < b ? `${a} ${b}` : `${b} ${a}`)
    for (const l of all.links) sums.set(pair(l.from, l.to), (sums.get(pair(l.from, l.to)) ?? 0) + 1)
    return all.links.map((l) => { const key = pair(l.from, l.to); const n = seen.get(key) ?? 0; seen.set(key, n + 1); return { l, bend: (n - (sums.get(key)! - 1) / 2) * 44 * (l.from < l.to ? 1 : -1) } })
  }, [all])

  const drag = (e: Press, move: (dx: number, dy: number) => void): void => {
    if (e.button !== 0) return
    let { clientX, clientY } = e
    const step = (m: PointerEvent): void => { move(m.clientX - clientX, m.clientY - clientY); clientX = m.clientX; clientY = m.clientY }
    const up = (): void => { window.removeEventListener('pointermove', step); window.removeEventListener('pointerup', up) }
    window.addEventListener('pointermove', step)
    window.addEventListener('pointerup', up)
  }
  const expand = async (node: GraphNode): Promise<void> => {
    if (!connectionId || busy) return
    setBusy(true)
    await attempt(async () => {
      const report = await api.run(connectionId, { tab: slot.current, database, script: `MATCH (n)-[r]-(m)\nWHERE elementId(n) = ${cypherText(node.id)}\nRETURN n, r, m\nLIMIT ${STEP}`, maxRows: STEP, manualCommit: false })
      const [outcome] = report.outcomes
      if (outcome?.error) throw outcome.error
      const set = outcome?.results[0]
      const more = set && readGraph(set.columns, coveredSet(set).rows)
      const joined = more ? joinGraphs(all, more) : all
      const fresh = joined.nodes.length - all.nodes.length
      if (!fresh && joined.links.length === all.links.length) { toast(more ? 'Everything next to it is here already' : 'It is not connected to anything'); if (!more) return }
      setAll(joined)
      const placed = placeGraph(joined, at)
      setAt(placed)
      // What came is of no use outside the picture.
      const { width, height } = box.current!.getBoundingClientRect()
      const hidden = joined.nodes.some((n) => { const p = placed.get(n.id)!; const [x, y] = [p.x * view.zoom + view.x, p.y * view.zoom + view.y]; return !at.has(n.id) && (x < 20 || y < 20 || x > width - 60 || y > height - 30) })
      if (hidden) fit(placed)
      if (set && set.rows.length === STEP) toast(`Only the first ${STEP} of its neighbours came`)
    })
    setBusy(false)
  }

  const node = all.nodes.find((n) => n.id === picked)
  const link = all.links.find((l) => l.id === picked)
  const about = node ?? link
  return (
    <div className="graph-view">
      <div className="graph-box" ref={box} role="group" aria-label={`A graph of ${all.nodes.length} nodes`} onPointerDown={(e) => { if (e.target === e.currentTarget || (e.target as Element).tagName === 'svg') setPicked(null); drag(e, (dx, dy) => setView((v) => ({ ...v, x: v.x + dx, y: v.y + dy }))) }}>
        <svg>
          <defs><marker id="graph-end" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 1 L9 5 L0 9 z" /></marker></defs>
          <g transform={`translate(${view.x} ${view.y}) scale(${view.zoom})`}>
            {lines.map(({ l, bend }) => {
              const { path, x, y } = lineOf(at.get(l.from)!, at.get(l.to)!, bend, l.from === l.to)
              return (
                <g key={l.id} className="graph-link" data-on={picked === l.id ? '' : undefined} data-dim={near && picked !== l.id && l.from !== picked && l.to !== picked ? '' : undefined} onPointerDown={(e) => { e.stopPropagation(); setPicked(l.id) }}>
                  <path className="graph-catch" d={path} /><path className="graph-line" d={path} markerEnd="url(#graph-end)" />
                  {view.zoom > 0.45 && l.type && <text x={x} y={y}>{cut(l.type, 22)}</text>}
                </g>
              )
            })}
            {all.nodes.map((n) => {
              const p = at.get(n.id)!
              return (
                <g key={n.id} className="graph-node" data-id={n.id} data-on={picked === n.id ? '' : undefined} data-dim={near && !near.has(n.id) ? '' : undefined} data-bare={n.bare ? '' : undefined} transform={`translate(${p.x} ${p.y})`} style={{ color: colourOf(n.labels[0]) }}
                  onPointerDown={(e) => { e.stopPropagation(); setPicked(n.id); drag(e, (dx, dy) => setAt((m) => { const now = m.get(n.id)!; return new Map(m).set(n.id, { x: now.x + dx / view.zoom, y: now.y + dy / view.zoom }) })) }}
                  onDoubleClick={() => void expand(n)}>
                  <circle r={n.bare ? 10 : RADIUS} />
                  {view.zoom > 0.35 && !n.bare && <text y={RADIUS + 13} style={{ fontSize: Math.min(17, Math.max(11, 11 / view.zoom)) }}>{cut(n.caption, 20)}</text>}
                  {!n.bare && <text className="graph-letter">{(n.labels[0] ?? '?').slice(0, 2)}</text>}
                </g>
              )
            })}
          </g>
        </svg>
        <div className="map-zoom">
          <button aria-label="Zoom in" onClick={() => zoomBy(1.4)}>+</button><button aria-label="Zoom out" onClick={() => zoomBy(1 / 1.4)}>−</button><button onClick={() => fit()}>Fit</button>
        </div>
        <div className="graph-legend">
          {labels.slice(0, COLOURS).map(([label, n]) => <span key={label}><i style={{ background: colourOf(label) }} />{label} <span className="muted">{formatCount(n)}</span></span>)}
          {labels.length > COLOURS && <span className="muted">and {labels.length - COLOURS} more labels</span>}
          {all.left > 0 && <span className="warn">{formatCount(all.left)} more nodes not drawn</span>}
          {busy && <span className="spinner" />}
        </div>
      </div>
      {about && (
        <aside className="graph-about" aria-label="What was picked">
          <header><strong>{node ? node.caption || 'Node' : link!.type || 'Relationship'}</strong><button className="icon-button" aria-label="Close" onClick={() => setPicked(null)}><Icon name="close" /></button></header>
          {node && <p>{node.labels.map((l) => <span key={l} className="graph-label"><i style={{ background: colourOf(l) }} />{l}</span>)}</p>}
          {link && <p className="muted">{all.nodes.find((n) => n.id === link.from)?.caption || 'A node'} → {all.nodes.find((n) => n.id === link.to)?.caption || 'a node'}</p>}
          <dl>{Object.entries(about.properties).map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{cut(shown(value), 600)}</dd></div>)}</dl>
          {!Object.keys(about.properties).length && <p className="muted">{node?.bare ? 'Only its relationships were asked for.' : 'It has no properties.'}</p>}
          {node && connectionId && <button disabled={busy} onClick={() => void expand(node)}>Show what it is connected to</button>}
          <button className="link" onClick={() => { void api.copy(about.id); toast('Copied. Use it with elementId(n) = …') }}>Copy its id</button>
        </aside>
      )}
    </div>
  )
}

/** A line from the edge of one circle to that of another, and where its name goes. */
function lineOf(a: Spot, b: Spot, bend: number, self: boolean): { path: string; x: number; y: number } {
  if (self) { const r = RADIUS; const lift = 46 + Math.abs(bend); return { path: `M${a.x - r * 0.6} ${a.y - r * 0.8} C${a.x - lift} ${a.y - r - lift} ${a.x + lift} ${a.y - r - lift} ${a.x + r * 0.7} ${a.y - r * 0.85}`, x: a.x, y: a.y - r - lift * 0.8 } }
  const [dx, dy] = [b.x - a.x, b.y - a.y]
  const long = Math.hypot(dx, dy) || 1
  const [nx, ny] = [-dy / long, dx / long]
  const middle = { x: (a.x + b.x) / 2 + nx * bend, y: (a.y + b.y) / 2 + ny * bend }
  const edge = (from: Spot, more: number): Spot => { const [ex, ey] = [middle.x - from.x, middle.y - from.y]; const l = Math.hypot(ex, ey) || 1; return { x: from.x + (ex / l) * (RADIUS + more), y: from.y + (ey / l) * (RADIUS + more) } }
  const [start, end] = [edge(a, 0), edge(b, 2)]
  return { path: `M${start.x} ${start.y} Q${middle.x} ${middle.y} ${end.x} ${end.y}`, x: (start.x + 2 * middle.x + end.x) / 4, y: (start.y + 2 * middle.y + end.y) / 4 }
}
