import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactElement } from 'react'
import { buildChart, niceTicks, timeTicks, type ChartConfig, type ChartData, type Combine } from '../../shared/chart'
import type { ResultSet } from '../../shared/types'
import { Icon } from './icons'
import { api } from './request'
import { attempt, toast } from './state'
import { useVeiledSet } from './veil'

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 })
const full = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 })
const tickText = (ticks: number[]): ((n: number) => string) => (ticks.some((t) => Math.abs(t) >= 10_000) ? (n) => compact.format(n) : (n) => full.format(n))
const colour = (i: number): string => `var(--series-${i + 1})`
/** A rough width is enough to leave room for a label. */
const widthOf = (text: string): number => text.length * 6.6
const cut = (text: string, chars: number): string => (text.length > chars ? `${text.slice(0, chars - 1)}…` : text)

export function ChartView({ set: whole, config, onChange, plain = false }: { /** Leaves out the options. */ plain?: boolean; set: ResultSet; config: ChartConfig; onChange: (config: ChartConfig) => void }): ReactElement {
  const set = useVeiledSet(whole)
  const data = useMemo(() => buildChart(set.columns, set.rows, config), [set, config])
  const box = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const read = (): void => setSize({ width: box.current!.clientWidth, height: box.current!.clientHeight })
    read()
    const watch = new ResizeObserver(read)
    watch.observe(box.current!)
    return () => watch.disconnect()
  }, [])

  const numbers = set.columns.flatMap((c, i) => (c.kind === 'number' ? [[i, c.name] as const] : []))
  const columns = set.columns.map((c, i) => [i, c.name] as const)
  const pick = (label: string, value: number | null, options: readonly (readonly [number, string])[], none: string | null, change: (v: number | null) => void): ReactElement => (
    <label className="chart-pick"><span className="muted">{label}</span>
      <select value={value ?? ''} onChange={(e) => change(e.target.value === '' ? null : Number(e.target.value))}>
        {none !== null && <option value="">{none}</option>}
        {options.map(([i, name]) => <option key={i} value={i}>{name}</option>)}
      </select>
    </label>
  )
  const [first, second] = config.values
  const counting = config.combine === 'count' || first === undefined

  const copy = async (): Promise<void> => {
    const svg = box.current?.querySelector('svg')
    if (!svg) return
    await attempt(async () => { await api.copyImage(await picture(svg, `${data.title} by ${set.columns[config.x]!.name}`, data.series.length > 1 ? data.series.map((s) => cut(s.name, 40)) : [])); toast('Copied the chart as an image', 'good') })
  }

  return (
    <div className="chart">
      {!plain && <div className="subbar">
        <div className="segments" role="group" aria-label="Chart type">
          {(['bar', 'line'] as const).map((type) => <button key={type} aria-pressed={config.type === type} onClick={() => onChange({ ...config, type })}>{type === 'bar' ? 'Bars' : 'Line'}</button>)}
        </div>
        {pick('Along', config.x, columns, null, (x) => onChange({ ...config, x: x! }))}
        {pick('Show', counting ? null : first, numbers, 'Number of rows', (v) => onChange(v === null ? { ...config, values: [], combine: 'count' } : { ...config, values: [v, ...(second !== undefined && second !== v ? [second] : [])], combine: config.combine === 'count' ? 'sum' : config.combine }))}
        {!counting && numbers.length > 1 && pick('and', second ?? null, numbers.filter(([i]) => i !== first), 'Nothing else', (v) => onChange({ ...config, values: v === null ? [first] : [first, v] }))}
        {!counting && (
          <label className="chart-pick" title="Used where several rows share one place on the axis"><span className="muted">Combine by</span>
            <select value={config.combine} onChange={(e) => onChange({ ...config, combine: e.target.value as Combine })}>
              <option value="sum">Sum</option><option value="average">Average</option><option value="min">Lowest</option><option value="max">Highest</option>
            </select>
          </label>
        )}
        {pick('Split by', config.split, columns.filter(([i]) => i !== config.x), 'Nothing', (split) => onChange({ ...config, split }))}
        <span className="grow" />
        <button className="quiet" title="Copy image" onClick={() => void copy()}><Icon name="copy" />Copy image</button>
      </div>}
      <div className="chart-head">
        <strong>{data.title}</strong> <span className="muted">by {set.columns[config.x]!.name}</span>
        {data.series.length > 1 && (
          <ul className="legend">{data.series.map((s, i) => <li key={s.name}><i data-type={config.type} style={{ background: colour(i) }} />{cut(s.name, 40)}</li>)}</ul>
        )}
        {data.notes.length > 0 && <span className="muted small">{data.notes.join('. ')}.</span>}
      </div>
      <div className="chart-box" ref={box}>
        {!data.series.length ? <p className="empty">There are no numbers to draw. Choose other columns.</p>
          : size.width > 0 && (config.type === 'bar' && data.axis === 'category' ? <Bars data={data} width={size.width} height={size.height} /> : <Plot key={config.type} data={data} type={config.type} width={size.width} height={size.height} />)}
      </div>
    </div>
  )
}

function Tip({ data, index, x, y, width }: { data: ChartData; index: number; x: number; y: number; width: number }): ReactElement {
  const rows = data.series.flatMap((s, i) => (s.values[index] === null ? [] : [{ name: s.name, value: s.values[index]!, i }]))
  return (
    <div className="chart-tip" style={{ top: Math.max(4, y), ...(x > width / 2 ? { right: width - x + 12 } : { left: x + 12 }) }}>
      <span className="muted">{cut(data.points[index]!.label, 60)}</span>
      {rows.map((r) => <div key={r.name}><i style={{ background: colour(r.i) }} /><strong>{full.format(r.value)}</strong> <span className="muted">{cut(r.name, 30)}</span></div>)}
    </div>
  )
}
/** Arrow keys move through the points, so the values can be read without a mouse. */
const stepKeys = (count: number, set: (change: (at: number | null) => number | null) => void) => (e: KeyboardEvent): void => {
  const step = ['ArrowRight', 'ArrowDown'].includes(e.key) ? 1 : ['ArrowLeft', 'ArrowUp'].includes(e.key) ? -1 : 0
  if (!step) return
  e.preventDefault()
  set((at) => (at === null ? (step > 0 ? 0 : count - 1) : Math.max(0, Math.min(count - 1, at + step))))
}
const describe = (data: ChartData): string => `${data.title}, ${data.points.length} points${data.series.length > 1 ? `, ${data.series.length} series` : ''}. Use the arrow keys to read the values.`

/** A bar with a rounded end, and a square one where it starts. */
function bar(x: number, y: number, w: number, h: number, end: 'right' | 'left' | 'top' | 'bottom'): string {
  const r = Math.min(4, w / 2, h / 2, end === 'right' || end === 'left' ? w : h)
  switch (end) {
    case 'right': return `M${x},${y}h${w - r}a${r},${r} 0 0 1 ${r},${r}v${h - 2 * r}a${r},${r} 0 0 1 ${-r},${r}h${r - w}z`
    case 'left': return `M${x + w},${y}h${r - w}a${r},${r} 0 0 0 ${-r},${r}v${h - 2 * r}a${r},${r} 0 0 0 ${r},${r}h${w - r}z`
    case 'top': return `M${x},${y + h}v${r - h}a${r},${r} 0 0 1 ${r},${-r}h${w - 2 * r}a${r},${r} 0 0 1 ${r},${r}v${h - r}z`
    case 'bottom': return `M${x},${y}v${h - r}a${r},${r} 0 0 0 ${r},${r}h${w - 2 * r}a${r},${r} 0 0 0 ${r},${-r}v${r - h}z`
  }
}

/** Categories down the side, where long names fit. The chart scrolls when there are many. */
function Bars({ data, width, height }: { data: ChartData; width: number; height: number }): ReactElement {
  const [at, setAt] = useState<number | null>(null)
  const { points, series } = data
  const thick = Math.max(9, Math.min(22, ((height - 30) / points.length - 8) / series.length - 2))
  const row = series.length * (thick + 2) + 8
  const left = Math.min(width * 0.35, Math.max(...points.map((p) => widthOf(p.label)), 20) + 12)
  const all = series.flatMap((s) => s.values).filter((v) => v !== null)
  const ticks = niceTicks(Math.min(0, ...all), Math.max(0, ...all), Math.max(2, Math.floor((width - left) / 130)))
  const text = tickText(ticks)
  const direct = series.length === 1
  const right = direct ? Math.max(...all.map((v) => widthOf(full.format(v)))) + 14 : 16
  const [low, high] = [ticks[0]!, ticks.at(-1)!]
  const px = (v: number): number => left + ((v - low) / (high - low)) * (width - left - right)
  const bottom = points.length * row
  return (
    <div className="chart-scroll" onPointerLeave={() => setAt(null)}>
      <svg width={width} height={bottom + 26} role="img" aria-label={describe(data)} tabIndex={0} onKeyDown={stepKeys(points.length, setAt)} onBlur={() => setAt(null)}>
        {ticks.map((t) => <g key={t}><line className={t === 0 ? 'base' : 'rule'} x1={px(t)} x2={px(t)} y1={0} y2={bottom} /><text className="tick" x={px(t)} y={bottom + 17} textAnchor="middle">{text(t)}</text></g>)}
        {points.map((p, i) => (
          <g key={i} onPointerEnter={() => setAt(i)}>
            <rect className="hit" x={0} y={i * row} width={width} height={row} data-on={at === i ? '' : undefined} />
            <text className="name" x={left - 8} y={i * row + row / 2} dy="0.35em" textAnchor="end">{cut(p.label, Math.floor((left - 10) / 6.4))}</text>
            {series.map((s, n) => {
              const v = s.values[i]
              if (v === null || v === undefined) return null
              const w = Math.abs(px(v) - px(0))
              const y = i * row + 4 + n * (thick + 2) + 1
              return (
                <g key={s.name}>
                  {w > 0 && <path className="bar" style={{ fill: colour(n) }} d={bar(Math.min(px(0), px(v)), y, w, thick, v < 0 ? 'left' : 'right')} />}
                  {direct && <text className="value" x={Math.max(px(v), px(0)) + 6} y={y + thick / 2} dy="0.35em">{full.format(v)}</text>}
                </g>
              )
            })}
          </g>
        ))}
      </svg>
      {at !== null && !direct && <Tip data={data} index={at} x={px(0) + (width - left) * 0.45} y={at * row} width={width} />}
    </div>
  )
}

/** Lines, or columns along a time axis. */
function Plot({ data, type, width, height }: { data: ChartData; type: 'bar' | 'line'; width: number; height: number }): ReactElement {
  const [at, setAt] = useState<number | null>(null)
  const { points, series, axis } = data
  const all = series.flatMap((s) => s.values).filter((v) => v !== null)
  let low = all.reduce((a, b) => Math.min(a, b), Infinity)
  let high = all.reduce((a, b) => Math.max(a, b), -Infinity)
  // Bars must start at zero. A line may leave it out when that would flatten it.
  if (type === 'bar' || (low > 0 && low < high * 0.6)) low = Math.min(0, low)
  if (type === 'bar' || (high < 0 && high > low * 0.6)) high = Math.max(0, high)
  const ticks = niceTicks(low, high, Math.max(2, Math.floor(height / 55)))
  const text = tickText(ticks)
  const left = Math.max(...ticks.map((t) => widthOf(text(t)))) + 16
  const [right, top, foot] = [22, 10, 28]
  const [y0, y1] = [ticks[0]!, ticks.at(-1)!]
  const py = (v: number): number => top + (1 - (v - y0) / (y1 - y0)) * Math.max(40, height - top - foot)
  const slot = (width - left - right) / points.length
  const ordinal = type === 'bar' || axis === 'category' || points.length === 1
  const [t0, t1] = [points[0]!.at ?? 0, points.at(-1)!.at ?? 1]
  const px = (i: number): number => (ordinal ? left + slot * (i + 0.5) : left + ((points[i]!.at! - t0) / (t1 - t0)) * (width - left - right))
  const room = Math.max(2, Math.floor((width - left - right) / 90))
  const every = Math.ceil(points.length / Math.min(room, Math.max(1, Math.floor((width - left - right) / (Math.max(...points.slice(0, 500).map((p) => widthOf(cut(p.label, 18)))) + 14)))))
  const bottomTicks = ordinal ? points.flatMap((p, i) => (i % every ? [] : [{ x: px(i), label: cut(p.label, 18) }]))
    : axis === 'time' ? timeTicks(t0, t1, room).map((t) => ({ x: left + ((t.at - t0) / (t1 - t0)) * (width - left - right), label: t.label }))
    : niceTicks(t0, t1, room).filter((t) => t >= t0 && t <= t1).map((t) => ({ x: left + ((t - t0) / (t1 - t0)) * (width - left - right), label: full.format(t) }))
  const thick = Math.max(1, Math.min(24, (slot * 0.8) / series.length - 2))

  const move = (e: PointerEvent<SVGSVGElement>): void => {
    const x = e.clientX - e.currentTarget.getBoundingClientRect().left
    if (ordinal) return setAt(Math.max(0, Math.min(points.length - 1, Math.floor((x - left) / slot))))
    // The points are in order, so the nearest is found by halving.
    let [a, b] = [0, points.length - 1]
    while (b - a > 1) { const m = (a + b) >> 1; if (px(m) < x) a = m; else b = m }
    setAt(x - px(a) < px(b) - x ? a : b)
  }
  const lines = useMemo(() => (type === 'bar' ? [] : series.map((s) => {
    let d = ''
    let open = false
    s.values.forEach((v, i) => {
      // Split series often miss a moment that another one has. The line goes on to its next value.
      if (v === null) return
      d += `${open ? 'L' : 'M'}${px(i).toFixed(1)},${py(v).toFixed(1)}`
      open = true
    })
    return d
  })), [data, type, width, height])
  const highest = at === null ? 0 : Math.min(...series.map((s) => (s.values[at] === null || s.values[at] === undefined ? Infinity : py(s.values[at]))), height - 60)

  return (
    <div className="chart-scroll" onPointerLeave={() => setAt(null)}>
      <svg width={width} height={Math.max(height, 90)} role="img" aria-label={describe(data)} tabIndex={0} onPointerMove={move} onKeyDown={stepKeys(points.length, setAt)} onBlur={() => setAt(null)}>
        {ticks.map((t) => <g key={t}><line className={t === 0 || t === y0 ? 'base' : 'rule'} x1={left} x2={width - right} y1={py(t)} y2={py(t)} /><text className="tick" x={left - 8} y={py(t)} dy="0.35em" textAnchor="end">{text(t)}</text></g>)}
        {bottomTicks.map((t, i) => <text key={i} className="tick" x={t.x} y={py(y0) + 18} textAnchor="middle">{t.label}</text>)}
        {type === 'bar' ? points.map((_, i) => (
          <g key={i} opacity={at === null || at === i ? 1 : 0.55}>
            {series.map((s, n) => {
              const v = s.values[i]
              if (!v) return null
              return <path key={s.name} className="bar" style={{ fill: colour(n) }} d={bar(px(i) + (n - series.length / 2) * (thick + 2) + 1, Math.min(py(0), py(v)), thick, Math.abs(py(v) - py(0)), v < 0 ? 'bottom' : 'top')} />
            })}
          </g>
        )) : (
          <>
            {at !== null && <line className="cross" x1={px(at)} x2={px(at)} y1={top} y2={py(y0)} />}
            {lines.map((d, n) => <path key={series[n]!.name} className="line" style={{ stroke: colour(n) }} d={d} />)}
            {series.map((s, n) => s.values.map((v, i) => {
              if (v === null) return null
              const alone = s.values.length === 1 || ((s.values[i - 1] ?? null) === null && (s.values[i + 1] ?? null) === null && points.length < 200)
              return i === at || alone ? <circle key={`${n}/${i}`} className={alone ? 'mark' : 'mark hovered'} style={{ fill: colour(n) }} cx={px(i)} cy={py(v)} r={4.5} /> : null
            }))}
          </>
        )}
      </svg>
      {at !== null && <Tip data={data} index={at} x={px(at)} y={highest - 20} width={width} />}
    </div>
  )
}

/** Draws the chart as it looks now into a PNG. The styles are written into a copy, because a picture cannot use the page's. */
async function picture(svg: SVGSVGElement, title: string, legend: string[]): Promise<string> {
  const copy = svg.cloneNode(true) as SVGSVGElement
  const from = [svg, ...svg.querySelectorAll('*')]
  const to = [copy, ...copy.querySelectorAll('*')]
  for (const [i, element] of from.entries()) {
    const style = getComputedStyle(element)
    const target = to[i] as SVGElement
    target.setAttribute('style', ['fill', 'stroke', 'stroke-width', 'font-size', 'opacity', 'stroke-linejoin'].map((p) => `${p}:${style.getPropertyValue(p)}`).join(';') + ';font-family:system-ui,sans-serif')
  }
  for (const cross of copy.querySelectorAll('.cross, .hovered, [data-on]')) cross.remove()
  copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  const [width, height] = [svg.width.baseVal.value, svg.height.baseVal.value]
  const image = new Image()
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(copy))}`
  await image.decode()
  const canvas = document.createElement('canvas')
  canvas.width = width * 2
  const head = 40
  canvas.height = (height + head) * 2
  const pen = canvas.getContext('2d')!
  pen.fillStyle = getComputedStyle(svg.closest('.chart')!).backgroundColor
  pen.fillRect(0, 0, canvas.width, canvas.height)
  pen.drawImage(image, 0, head * 2, width * 2, height * 2)
  pen.scale(2, 2)
  const ink = getComputedStyle(svg.closest('.chart')!)
  pen.fillStyle = ink.color
  pen.font = '600 14px system-ui, sans-serif'
  pen.fillText(title, 16, 24)
  let x = 16 + pen.measureText(title).width + 20
  pen.font = '12px system-ui, sans-serif'
  const swatches = [...svg.closest('.chart')!.querySelectorAll('.legend i')]
  for (const [i, name] of legend.entries()) {
    pen.fillStyle = getComputedStyle(swatches[i]!).backgroundColor
    pen.fillRect(x, 14, 10, 10)
    pen.fillStyle = ink.color
    pen.fillText(name, x + 15, 23.5)
    x += 15 + pen.measureText(name).width + 14
  }
  return canvas.toDataURL('image/png')
}
