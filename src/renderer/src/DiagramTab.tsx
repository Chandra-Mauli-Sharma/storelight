import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { CARD, cardHeight, layout, mermaid, shownColumns, type Diagram, type Point } from '../../shared/diagram'
import type { DbErrorInfo } from '../../shared/types'
import { formatCount } from './actions'
import { useCommands } from './commands'
import { Icon } from './icons'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { attempt, catalogDatabase, openTable, toast, useApp, type DiagramTab as Tab } from './state'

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
  const graph = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId)?.engine === 'neo4j')
  const plural = (n: number, word: string): string => `${formatCount(n)} ${word}${n === 1 ? '' : 's'}`
  const place = `diagram/${JSON.stringify([tab.connectionId, tab.database, tab.schema])}`
  const [moved, setMoved] = useState(() => localStorage.getItem(place) !== null)
  const load = (): void => {
    api.diagram(tab.connectionId, catalogDatabase(tab.connectionId, tab.database), tab.schema).then((d) => {
      const placed = layout(d)
      const kept = JSON.parse(localStorage.getItem(place) ?? '{}') as Record<string, Point>
      for (const name of placed.keys()) if (kept[name]) placed.set(name, kept[name])
      setError(null)
      setDiagram(d)
      setAt(placed)
    }, (e: unknown) => setError(errorInfo(e)))
  }
  useEffect(load, [tab.id])
  useLayoutEffect(() => fit(), [diagram])
  useCommands({ refresh: load }, active)
  // Where the tables were put is kept for the next time.
  useEffect(() => {
    if (!moved || !at.size) return
    const timer = setTimeout(() => localStorage.setItem(place, JSON.stringify(Object.fromEntries(at))), 300)
    return () => clearTimeout(timer)
  }, [at, moved])
  const tidy = (): void => {
    localStorage.removeItem(place)
    setMoved(false)
    const placed = layout(diagram!)
    setAt(placed)
    fit(placed)
  }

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
        <span className="muted">{plural(diagram.tables.length, graph ? 'label' : 'table')}, {plural(diagram.keys.length, graph ? 'connection' : 'foreign key')}</span>
        <span className="grow" />
        {moved && <button className="quiet" title="Put every table back in its first place" onClick={tidy}>Tidy up</button>}
        <button className="quiet" onClick={() => void attempt(async () => { await api.copyImage(picture(pane.current!, diagram, at, lines)); toast('Copied the diagram as an image', 'good') })}><Icon name="copy" />Copy image</button>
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
                  drag(e, (dx, dy) => { setMoved(true); setAt((m) => { const now = m.get(t.name)!; return new Map(m).set(t.name, { x: now.x + dx / view.zoom, y: now.y + dy / view.zoom }) }) })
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

/** Draws the whole diagram, also what is out of sight, in the colours that are on the screen. */
function picture(pane: HTMLElement, diagram: Diagram, at: Map<string, Point>, lines: { path: string; x1: number; y1: number; x2: number; y2: number }[]): string {
  const EDGE = 40
  const points = diagram.tables.map((t) => ({ t, ...at.get(t.name)!, height: cardHeight(t, diagram.keys) }))
  const left = Math.min(...points.map((p) => p.x)) - EDGE
  const top = Math.min(...points.map((p) => p.y)) - EDGE
  const width = Math.max(...points.map((p) => p.x + CARD.width)) + EDGE - left
  const height = Math.max(...points.map((p) => p.y + p.height)) + EDGE - top
  // A canvas has a largest size, so a huge diagram comes out smaller.
  const scale = Math.min(2, 12_000 / Math.max(width, height), Math.sqrt(100_000_000 / (width * height)))
  const canvas = document.createElement('canvas')
  canvas.width = Math.ceil(width * scale)
  canvas.height = Math.ceil(height * scale)
  const pen = canvas.getContext('2d')!
  const of = (selector: string): CSSStyleDeclaration => getComputedStyle(pane.querySelector(selector) ?? pane)
  const card = of('.table-card')
  const soft = of('.table-card .muted')
  const line = of('svg path')
  const end = of('svg circle.end')
  const cut = (text: string, room: number): string => {
    if (pen.measureText(text).width <= room) return text
    let n = text.length
    while (n > 1 && pen.measureText(`${text.slice(0, n)}…`).width > room) n--
    return `${text.slice(0, n)}…`
  }
  pen.fillStyle = getComputedStyle(pane).backgroundColor
  pen.fillRect(0, 0, canvas.width, canvas.height)
  pen.scale(scale, scale)
  pen.translate(-left, -top)
  pen.textBaseline = 'middle'
  for (const l of lines) {
    pen.strokeStyle = line.stroke
    pen.lineWidth = 1.5
    pen.stroke(new Path2D(l.path))
    for (const [x, y, r, color] of [[l.x1, l.y1, 3, line.stroke], [l.x2, l.y2, 4, end.fill]] as const) {
      pen.fillStyle = color
      pen.beginPath()
      pen.arc(x, y, r, 0, 7)
      pen.fill()
    }
  }
  for (const { t, x, y, height: tall } of points) {
    const { columns, hidden } = shownColumns(t, diagram.keys)
    pen.beginPath()
    pen.roundRect(x, y, CARD.width, tall, 9)
    pen.fillStyle = card.backgroundColor
    pen.fill()
    pen.strokeStyle = card.borderColor
    pen.lineWidth = 1
    pen.stroke()
    pen.beginPath()
    pen.moveTo(x, y + CARD.head)
    pen.lineTo(x + CARD.width, y + CARD.head)
    pen.stroke()
    pen.fillStyle = card.color
    pen.font = `600 13px ${card.fontFamily}`
    pen.fillText(cut(t.name, CARD.width - 20), x + 10, y + CARD.head / 2)
    for (const [i, c] of columns.entries()) {
      const middle = y + CARD.head + (i + 0.5) * CARD.row
      pen.font = `11px ${soft.fontFamily}`
      const type = cut(c.type, CARD.width * 0.42)
      const wide = pen.measureText(type).width
      pen.fillStyle = soft.color
      pen.fillText(type, x + CARD.width - 10 - wide, middle)
      pen.fillStyle = c.primaryKey ? end.fill : card.color
      pen.font = `${c.primaryKey ? '600 ' : ''}12px ${card.fontFamily}`
      pen.fillText(cut(c.name, CARD.width - 30 - wide), x + 10, middle)
    }
    if (hidden) {
      pen.fillStyle = soft.color
      pen.font = `12px ${card.fontFamily}`
      pen.fillText(`${hidden} more`, x + 10, y + CARD.head + (columns.length + 0.5) * CARD.row)
    }
  }
  return canvas.toDataURL('image/png')
}
