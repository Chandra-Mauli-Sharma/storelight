import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { CARD, cardHeight, layout, mermaid, shownColumns, type Diagram, type Point } from '../../shared/diagram'
import type { DbErrorInfo } from '../../shared/types'
import { formatCount } from './actions'
import { useCommands } from './commands'
import { Icon } from './icons'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { catalogDatabase, openTable, toast, type DiagramTab as Tab } from './state'

interface View { x: number; y: number; zoom: number }
const clamp = (zoom: number): number => Math.max(0.15, Math.min(2, zoom))

export function DiagramTab({ tab, active }: { tab: Tab; active: boolean }): ReactElement {
  const [diagram, setDiagram] = useState<Diagram | null>(null)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const [at, setAt] = useState<Map<string, Point>>(new Map())
  const [view, setView] = useState<View>({ x: 30, y: 30, zoom: 1 })
  const [focus, setFocus] = useState<string | null>(null)
  const [find, setFind] = useState('')
  const pane = useRef<HTMLDivElement>(null)

  const fit = (points = at, d = diagram): void => {
    if (!pane.current || !d?.tables.length) return
    const { width, height } = pane.current.getBoundingClientRect()
    const right = Math.max(...d.tables.map((t) => points.get(t.name)!.x + CARD.width))
    const bottom = Math.max(...d.tables.map((t) => points.get(t.name)!.y + cardHeight(t, d.keys)))
    const left = Math.min(...[...points.values()].map((p) => p.x))
    const top = Math.min(...[...points.values()].map((p) => p.y))
    const zoom = Math.min(1, clamp(Math.min((width - 110) / (right - left), (height - 60) / (bottom - top))))
    setView({ zoom, x: (width - (right - left) * zoom) / 2 - left * zoom, y: Math.max(30, (height - (bottom - top) * zoom) / 2) - top * zoom })
  }
  const load = (): void => {
    api.diagram(tab.connectionId, catalogDatabase(tab.connectionId, tab.database), tab.schema).then((d) => {
      const placed = layout(d)
      setError(null)
      setDiagram(d)
      setAt(placed)
    }, (e: unknown) => setError(errorInfo(e)))
  }
  useEffect(load, [tab.id])
  useLayoutEffect(() => fit(), [diagram])
  useCommands({ refresh: load }, active)

  // React listens to wheel events passively, so the page zoom could not be stopped there.
  useEffect(() => {
    const box = pane.current
    if (!box) return
    const wheel = (e: WheelEvent): void => {
      e.preventDefault()
      if (!e.ctrlKey && !e.metaKey) return setView((v) => ({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY }))
      const { left, top } = box.getBoundingClientRect()
      setView((v) => zoomAt(v, clamp(v.zoom * Math.exp(-e.deltaY / 200)), e.clientX - left, e.clientY - top))
    }
    box.addEventListener('wheel', wheel, { passive: false })
    return () => box.removeEventListener('wheel', wheel)
  }, [diagram !== null])

  const drag = (e: React.PointerEvent, move: (dx: number, dy: number) => void): void => {
    if (e.button !== 0) return
    let { clientX, clientY } = e
    const step = (m: PointerEvent): void => { move(m.clientX - clientX, m.clientY - clientY); clientX = m.clientX; clientY = m.clientY }
    const up = (): void => { window.removeEventListener('pointermove', step); window.removeEventListener('pointerup', up) }
    window.addEventListener('pointermove', step)
    window.addEventListener('pointerup', up)
  }
  const zoomBy = (factor: number): void => {
    const { width, height } = pane.current!.getBoundingClientRect()
    setView((v) => zoomAt(v, clamp(v.zoom * factor), width / 2, height / 2))
  }

  const cards = useMemo(() => new Map(diagram?.tables.map((t) => [t.name, shownColumns(t, diagram.keys)])), [diagram])
  const lines = useMemo(() => (diagram?.keys ?? []).flatMap((k, i) => {
    const from = at.get(k.table)
    const to = at.get(k.refTable)
    if (!from || !to) return []
    const rowY = (table: string, column: string): number => CARD.head + (Math.max(0, cards.get(table)!.columns.findIndex((c) => c.name === column)) + 0.5) * CARD.row
    const y1 = from.y + rowY(k.table, k.columns[0]!)
    const y2 = to.y + rowY(k.refTable, k.refColumns[0]!)
    // Leave from the side that faces the other table. A table above or below, or itself, is reached around one side.
    const gap = to.x + CARD.width <= from.x ? -1 : to.x >= from.x + CARD.width ? 1 : 0
    const x1 = gap > 0 ? from.x + CARD.width : from.x
    const x2 = gap < 0 ? to.x + CARD.width : to.x
    const bend = gap ? Math.max(40, Math.abs(x2 - x1) / 2) : 60
    const path = `M${x1} ${y1} C${x1 + (gap > 0 ? bend : -bend)} ${y1} ${x2 + (gap < 0 ? bend : -bend)} ${y2} ${x2} ${y2}`
    return [{ id: i, path, table: k.table, refTable: k.refTable, x1, y1, x2, y2 }]
  }), [diagram, at, cards])
  const linked = useMemo(() => {
    if (!focus) return null
    return new Set([focus, ...lines.flatMap((l) => (l.table === focus ? [l.refTable] : l.refTable === focus ? [l.table] : []))])
  }, [focus, lines])
  const needle = find.trim().toLowerCase()
  const dim = (name: string): boolean => (linked ? !linked.has(name) : needle !== '' && !name.toLowerCase().includes(needle))

  if (error) return <div className="tab-body"><ErrorPanel error={error} /></div>
  if (!diagram) return <div className="tab-body"><p className="empty">Loading</p></div>
  if (!diagram.tables.length) return <div className="tab-body"><p className="empty">There are no tables here yet.</p></div>
  return (
    <div className="tab-body">
      <div className="toolbar">
        <div className="search"><Icon name="search" size={14} /><input aria-label="Find a table" placeholder="Find a table" value={find} onChange={(e) => setFind(e.target.value)} /></div>
        <span className="muted">{formatCount(diagram.tables.length)} {diagram.tables.length === 1 ? 'table' : 'tables'}, {formatCount(diagram.keys.length)} {diagram.keys.length === 1 ? 'foreign key' : 'foreign keys'}</span>
        <span className="grow" />
        <button className="quiet" onClick={() => { void api.copy(mermaid(diagram)); toast('Copied. Paste it into a Markdown file or a wiki that draws Mermaid.') }}><Icon name="copy" />Copy as Mermaid</button>
        <button className="quiet" onClick={() => zoomBy(1 / 1.25)} aria-label="Zoom out">−</button>
        <span className="zoom">{Math.round(view.zoom * 100)}%</span>
        <button className="quiet" onClick={() => zoomBy(1.25)} aria-label="Zoom in">+</button>
        <button className="quiet" onClick={() => fit()}>Fit</button>
      </div>
      <div className="diagram" ref={pane} onPointerDown={(e) => drag(e, (dx, dy) => setView((v) => ({ ...v, x: v.x + dx, y: v.y + dy })))}>
        <div className="canvas" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}>
          <svg aria-hidden="true">
            {lines.map((l) => (
              <g key={l.id} data-on={focus && (l.table === focus || l.refTable === focus) ? '' : undefined} data-dim={dim(l.table) || dim(l.refTable) ? '' : undefined}>
                <path d={l.path} />
                <circle cx={l.x1} cy={l.y1} r={3} />
                <circle className="end" cx={l.x2} cy={l.y2} r={4} />
              </g>
            ))}
          </svg>
          {diagram.tables.map((t) => {
            const { columns, hidden } = cards.get(t.name)!
            const p = at.get(t.name)!
            return (
              <div key={t.name} className="table-card" data-dim={dim(t.name) ? '' : undefined} style={{ width: CARD.width, transform: `translate(${p.x}px, ${p.y}px)` }}
                onPointerEnter={() => setFocus(t.name)} onPointerLeave={() => setFocus(null)}
                onPointerDown={(e) => {
                  e.stopPropagation()
                  drag(e, (dx, dy) => setAt((m) => { const now = m.get(t.name)!; return new Map(m).set(t.name, { x: now.x + dx / view.zoom, y: now.y + dy / view.zoom }) }))
                }}
                onDoubleClick={() => openTable(tab.connectionId, tab.database, tab.schema, t.name)}>
                <header title="Double-click to open"><Icon name="table" size={14} /><strong>{t.name}</strong></header>
                {columns.map((c) => <div key={c.name}><span>{c.primaryKey && <Icon name="key" size={11} />}{c.name}</span><span className="muted">{c.type}</span></div>)}
                {hidden > 0 && <div className="muted">{hidden} more</div>}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

function zoomAt(v: View, zoom: number, x: number, y: number): View {
  const scale = zoom / v.zoom
  return { zoom, x: x - (x - v.x) * scale, y: y - (y - v.y) * scale }
}
