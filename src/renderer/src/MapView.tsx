import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactElement } from 'react'
import type { Topology } from './topology'
import { buildMap, type MapConfig, type Spot } from '../../shared/geo'
import type { ResultSet } from '../../shared/types'
import { cellText, formatCount } from './actions'
import { Icon } from './icons'
import { api } from './request'
import { attempt, toast, useApp } from './state'
import { useVeiledSet } from './veil'

const SHOWN_VALUES = 8
/** How near the pointer has to be to a point, in pixels. */
const NEAR = 14
const cut = (text: string, chars: number): string => (text.length > chars ? `${text.slice(0, chars - 1)}…` : text)
/** The world is one unit wide and high, as on the maps of the web. The top and the bottom of the Earth are left out. */
const project = (plane: boolean) => ([x, y]: Spot): Spot => {
  if (plane) return [x, -y]
  const sin = Math.sin((Math.max(-85, Math.min(85, y)) * Math.PI) / 180)
  return [x / 360 + 0.5, 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)]
}
const back = (plane: boolean) => ([x, y]: Spot): Spot => (plane ? [x, -y] : [(x - 0.5) * 360, (Math.atan(Math.exp((0.5 - y) * 2 * Math.PI)) * 360) / Math.PI - 90])

let coast: Promise<Path2D> | undefined
/** The outline of the land. It comes with the app, so nothing about a result leaves the computer. */
const readCoast = (): Promise<Path2D> => (coast ??= import('world-atlas/land-50m.json').then((m) => {
  const { arcs, transform: { scale, translate }, objects } = m.default as unknown as Topology
  const to = project(false)
  const lines = arcs.map((arc) => { let [x, y] = [0, 0]; return arc.map((d) => { x += d[0]!; y += d[1]!; return to([x * scale[0]! + translate[0]!, y * scale[1]! + translate[1]!]) }) })
  const path = new Path2D()
  for (const g of objects.land.geometries) for (const polygon of g.arcs) for (const ring of polygon) {
    let first = true
    for (const n of ring) {
      const line = n < 0 ? lines[~n]!.toReversed() : lines[n]!
      for (const [x, y] of line) { if (first) path.moveTo(x, y); else path.lineTo(x, y); first = false }
    }
    path.closePath()
  }
  return path
}))

interface View { x: number; y: number; scale: number }

export function MapView({ set: whole, config, onChange }: { set: ResultSet; config: MapConfig; onChange: (config: MapConfig) => void }): ReactElement {
  const set = useVeiledSet(whole)
  const data = useMemo(() => buildMap(set.columns, set.rows, config), [set, config])
  const theme = useApp((s) => s.settings.theme)
  const box = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [land, setLand] = useState<Path2D | null>(null)
  const [view, setView] = useState<View | null>(null)
  const [at, setAt] = useState<{ item: number; x: number; y: number } | null>(null)
  const [pointer, setPointer] = useState<Spot | null>(null)
  const [scheme, setScheme] = useState(0)
  const drag = useRef<{ x: number; y: number; view: View } | null>(null)
  useLayoutEffect(() => {
    const read = (): void => setSize({ width: box.current!.clientWidth, height: box.current!.clientHeight })
    read()
    const watch = new ResizeObserver(read)
    watch.observe(box.current!)
    const dark = matchMedia('(prefers-color-scheme: dark)')
    const change = (): void => setScheme((n) => n + 1)
    dark.addEventListener('change', change)
    return () => { watch.disconnect(); dark.removeEventListener('change', change) }
  }, [])
  useEffect(() => { let current = true; void readCoast().then((p) => { if (current) setLand(p) }, () => {}); return () => { current = false } }, [])

  /** Points on their own, and a path for each line and area. */
  const drawn = useMemo(() => {
    const to = project(data.plane)
    const bounds = { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity }
    const see = (s: Spot): Spot => {
      const [x, y] = to(s)
      bounds.left = Math.min(bounds.left, x); bounds.right = Math.max(bounds.right, x); bounds.top = Math.min(bounds.top, y); bounds.bottom = Math.max(bounds.bottom, y)
      return [x, y]
    }
    const points: { item: number; group: number; x: number; y: number }[] = []
    const paths: { item: number; group: number; path: Path2D; area: boolean }[] = []
    data.items.forEach((i, item) => {
      for (const s of i.shapes) {
        if (s.kind === 'point') { const [x, y] = see(s.parts[0]![0]!); points.push({ item, group: i.group, x, y }); continue }
        const path = new Path2D()
        for (const part of s.parts) { part.forEach((p, n) => { const [x, y] = see(p); if (n) path.lineTo(x, y); else path.moveTo(x, y) }); if (s.kind === 'area') path.closePath() }
        paths.push({ item, group: i.group, path, area: s.kind === 'area' })
      }
    })
    return { points, paths, bounds }
  }, [data])

  const fitted = useMemo((): View => {
    const { left, right, top, bottom } = drawn.bounds
    if (!size.width || left > right) return { x: 0.5, y: 0.5, scale: Math.max(1, size.width) }
    const room = Math.min((size.width - 80) / Math.max(right - left, 1e-12), (size.height - 80) / Math.max(bottom - top, 1e-12))
    // One place alone is shown with the land around it.
    return { x: (left + right) / 2, y: (top + bottom) / 2, scale: data.plane ? Math.min(room, 1e12) : Math.min(room, size.width * (right - left < 1e-9 ? 20 : 200_000)) }
  }, [drawn, size, data.plane])
  const now = view ?? fitted
  useEffect(() => setView(null), [config.shape, config.latitude, config.longitude, config.swap])

  const zoom = (by: number, x = size.width / 2, y = size.height / 2): void => setView((v) => {
    const old = v ?? fitted
    const scale = Math.max(fitted.scale / 1000, data.plane ? 0 : size.width / 4, Math.min(old.scale * by, data.plane ? Infinity : 4e8))
    // What is under the pointer stays there.
    return { scale, x: old.x + (x - size.width / 2) * (1 / old.scale - 1 / scale), y: old.y + (y - size.height / 2) * (1 / old.scale - 1 / scale) }
  })
  const zoomer = useRef(zoom)
  zoomer.current = zoom
  useEffect(() => {
    const element = canvas.current!
    // React listens to the wheel in a way that cannot stop the page from scrolling too.
    const wheel = (e: WheelEvent): void => { e.preventDefault(); const r = element.getBoundingClientRect(); zoomer.current(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002)), e.clientX - r.left, e.clientY - r.top) }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [])

  const paint = (pen: CanvasRenderingContext2D, ratio: number, top: number, active: number | null): void => {
    const element = canvas.current!
    // A canvas cannot read the colours of the page by their names.
    const colour = (name: string): string => { element.style.color = `var(${name})`; const c = getComputedStyle(element).color; element.style.color = ''; return c }
    const { width, height } = size
    const world = (): void => pen.setTransform(ratio * now.scale, 0, 0, ratio * now.scale, ratio * (width / 2 - now.x * now.scale), ratio * (top + height / 2 - now.y * now.scale))
    pen.save()
    pen.setTransform(ratio, 0, 0, ratio, 0, 0)
    pen.beginPath(); pen.rect(0, top, width, height); pen.clip()
    if (land && !data.plane) {
      world()
      pen.fillStyle = colour('--ground'); pen.fill(land, 'evenodd')
      pen.strokeStyle = colour('--line'); pen.lineWidth = 1 / now.scale; pen.stroke(land)
    }
    const colours = Array.from({ length: Math.max(1, data.groups.length) }, (_, i) => colour(`--series-${i + 1}`))
    world()
    for (const p of drawn.paths) {
      pen.strokeStyle = pen.fillStyle = colours[p.group]!
      if (p.area) { pen.globalAlpha = p.item === active ? 0.5 : 0.22; pen.fill(p.path, 'evenodd') }
      pen.globalAlpha = 1; pen.lineWidth = (p.item === active ? 3.5 : 2) / now.scale; pen.stroke(p.path)
    }
    pen.setTransform(ratio, 0, 0, ratio, 0, 0)
    const many = drawn.points.length > 2000
    const radius = many ? 3 : 5
    pen.globalAlpha = many ? 0.65 : 1
    pen.lineWidth = 1.5; pen.strokeStyle = colour('--panel')
    const dot = (p: { x: number; y: number; group: number }, r: number, ring: boolean): void => {
      const [x, y] = [(p.x - now.x) * now.scale + width / 2, (p.y - now.y) * now.scale + top + height / 2]
      if (x < -r || y < top - r || x > width + r || y > top + height + r) return
      pen.fillStyle = colours[p.group]!
      pen.beginPath(); pen.arc(x, y, r, 0, Math.PI * 2); pen.fill()
      if (ring) pen.stroke()
    }
    for (const p of drawn.points) if (p.item !== active) dot(p, radius, !many)
    pen.globalAlpha = 1
    for (const p of drawn.points) if (p.item === active) dot(p, radius + 3, true)
    pen.restore()
  }
  useLayoutEffect(() => {
    const element = canvas.current!
    const ratio = devicePixelRatio || 1
    element.width = Math.round(size.width * ratio)
    element.height = Math.round(size.height * ratio)
    if (size.width) paint(element.getContext('2d')!, ratio, 0, at?.item ?? null)
  }, [size, now, drawn, data, land, at?.item, theme, scheme])

  /** The row at a place on the screen. Points are on top, so they come first. */
  const find = (x: number, y: number): number | null => {
    let [best, nearest] = [null as number | null, NEAR ** 2]
    for (const p of drawn.points) {
      const d = ((p.x - now.x) * now.scale + size.width / 2 - x) ** 2 + ((p.y - now.y) * now.scale + size.height / 2 - y) ** 2
      if (d < nearest) [best, nearest] = [p.item, d]
    }
    if (best !== null) return best
    const pen = canvas.current!.getContext('2d')!
    pen.save()
    pen.setTransform(now.scale, 0, 0, now.scale, size.width / 2 - now.x * now.scale, size.height / 2 - now.y * now.scale)
    pen.lineWidth = 10 / now.scale
    const hit = drawn.paths.findLast((p) => pen.isPointInStroke(p.path, x, y) || (p.area && pen.isPointInPath(p.path, x, y, 'evenodd')))
    pen.restore()
    return hit?.item ?? null
  }
  const move = (e: PointerEvent<HTMLCanvasElement>): void => {
    const r = e.currentTarget.getBoundingClientRect()
    const [x, y] = [e.clientX - r.left, e.clientY - r.top]
    const from = drag.current
    if (from) { setAt(null); return setView({ ...from.view, x: from.view.x - (e.clientX - from.x) / from.view.scale, y: from.view.y - (e.clientY - from.y) / from.view.scale }) }
    setPointer(back(data.plane)([now.x + (x - size.width / 2) / now.scale, now.y + (y - size.height / 2) / now.scale]))
    const item = find(x, y)
    setAt(item === null ? null : { item, x, y })
  }
  const keys = (e: KeyboardEvent): void => {
    const step = 60 / now.scale
    const by = ({ ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] } as Record<string, Spot>)[e.key]
    if (by) setView({ ...now, x: now.x + by[0], y: now.y + by[1] })
    else if (e.key === '+' || e.key === '=') zoom(1.6)
    else if (e.key === '-') zoom(1 / 1.6)
    else if (e.key === '0') setView(null)
    else return
    e.preventDefault()
  }

  const title = `${formatCount(data.items.length)} ${data.items.length === 1 ? 'place' : 'places'}`
  const copy = async (): Promise<void> => {
    await attempt(async () => {
      const picture = document.createElement('canvas')
      const head = data.groups.length ? 34 : 0
      picture.width = size.width * 2
      picture.height = (size.height + head) * 2
      const pen = picture.getContext('2d')!
      const page = getComputedStyle(box.current!.closest('.chart')!)
      pen.fillStyle = page.backgroundColor
      pen.fillRect(0, 0, picture.width, picture.height)
      paint(pen, 2, head, null)
      pen.setTransform(2, 0, 0, 2, 0, 0)
      pen.font = '12px system-ui, sans-serif'
      let x = 16
      box.current!.closest('.chart')!.querySelectorAll('.legend i').forEach((mark, i) => {
        pen.fillStyle = getComputedStyle(mark).backgroundColor
        pen.fillRect(x, 13, 9, 9)
        pen.fillStyle = page.color
        const name = cut(data.groups[i]!, 40)
        pen.fillText(name, x + 14, 22)
        x += 34 + pen.measureText(name).width
      })
      await api.copyImage(picture.toDataURL('image/png'))
      toast('Copied the map as an image', 'good')
    })
  }

  const columns = set.columns.map((c, i) => [i, c.name] as const)
  const pick = (label: string, value: number | null, none: string | null, change: (v: number | null) => void): ReactElement => (
    <label className="chart-pick"><span className="muted">{label}</span>
      <select value={value ?? ''} onChange={(e) => change(e.target.value === '' ? null : Number(e.target.value))}>
        {none !== null && <option value="">{none}</option>}
        {columns.map(([i, name]) => <option key={i} value={i}>{name}</option>)}
      </select>
    </label>
  )
  const row = at && set.rows[data.items[at.item]!.row]
  const told = row ? set.columns.flatMap((c, i) => (i === config.shape || row[i] === null || row[i] === undefined ? [] : [[c.name, cellText(row[i])] as const])) : []
  return (
    <div className="chart">
      <div className="subbar">
        {pick('Shapes in', config.shape, 'Two columns', (shape) => onChange({ ...config, shape, ...(shape === null && config.latitude === null ? { latitude: 0, longitude: Math.min(1, columns.length - 1) } : {}) }))}
        {config.shape === null && pick('Latitude', config.latitude, null, (latitude) => onChange({ ...config, latitude }))}
        {config.shape === null && pick('Longitude', config.longitude, null, (longitude) => onChange({ ...config, longitude }))}
        {config.shape !== null && <label className="check" title="For shapes that have the latitude first"><input type="checkbox" checked={config.swap ?? false} onChange={(e) => onChange({ ...config, swap: e.target.checked })} />Swap x and y</label>}
        {pick('Colour by', config.colour, 'Nothing', (colour) => onChange({ ...config, colour }))}
        <span className="grow" />
        <button className="quiet" onClick={() => void copy()}><Icon name="copy" />Copy image</button>
      </div>
      <div className="chart-head">
        <strong>{title}</strong>
        {data.groups.length > 0 && <ul className="legend">{data.groups.map((g, i) => <li key={g}><i data-type="bar" style={{ background: `var(--series-${i + 1})` }} />{cut(g, 40)}</li>)}</ul>}
        {data.missing > 0 && <span className="muted small">{formatCount(data.missing)} {data.missing === 1 ? 'row has' : 'rows have'} no place that can be read.</span>}
        {data.plane && <span className="muted small">These numbers are not degrees, so there is no land behind them.</span>}
      </div>
      <div className="map-box" ref={box}>
        <canvas ref={canvas} tabIndex={0} role="img" aria-label={`A map of ${title}. Use the arrow keys to move, and plus and minus to zoom.`} onKeyDown={keys}
          onPointerDown={(e) => { if (e.button !== 0) return; e.currentTarget.setPointerCapture(e.pointerId); drag.current = { x: e.clientX, y: e.clientY, view: now } }}
          onPointerUp={() => { drag.current = null }} onPointerCancel={() => { drag.current = null }} onPointerMove={move} onPointerLeave={() => { setAt(null); setPointer(null) }} />
        {!data.items.length && <p className="empty">There are no places here. Choose other columns.</p>}
        <div className="map-zoom">
          <button aria-label="Zoom in" title="Zoom in" onClick={() => zoom(1.8)}>+</button>
          <button aria-label="Zoom out" title="Zoom out" onClick={() => zoom(1 / 1.8)}>−</button>
          <button disabled={!view} title="Show every place" onClick={() => setView(null)}>Fit</button>
        </div>
        {pointer && !data.plane && Math.abs(pointer[0]) <= 180 && <span className="map-at muted small">{pointer[1].toFixed(4)}, {pointer[0].toFixed(4)}</span>}
        {at && told.length > 0 && (
          <div className="chart-tip map-tip" style={{ ...(at.y > size.height / 2 ? { bottom: size.height - at.y + 10 } : { top: at.y + 10 }), ...(at.x > size.width / 2 ? { right: size.width - at.x + 12 } : { left: at.x + 12 }) }}>
            {told.slice(0, SHOWN_VALUES).map(([name, value], i) => <div key={i}><span className="muted">{cut(name, 30)}</span> {cut(value.replace(/\s+/g, ' '), 60)}</div>)}
            {told.length > SHOWN_VALUES && <span className="muted">and {told.length - SHOWN_VALUES} more columns</span>}
          </div>
        )}
      </div>
    </div>
  )
}
