/** Turns the rows of a query result into what a chart draws. */
import { isClipped, type Cell, type ResultColumn } from './types'

export const COMBINES = ['sum', 'average', 'min', 'max', 'count'] as const
export type Combine = (typeof COMBINES)[number]
export interface ChartConfig {
  type: 'bar' | 'line'
  /** Columns by position, because a result may use one name twice. */
  x: number
  /** Up to two columns. Counting rows needs none. */
  values: number[]
  split: number | null
  combine: Combine
}
export interface ChartPoint {
  label: string
  /** The place on a time or number axis, or null for a plain category. */
  at: number | null
}
export interface ChartData {
  axis: 'time' | 'number' | 'category'
  points: ChartPoint[]
  series: { name: string; values: (number | null)[] }[]
  /** What the values are, in words. */
  title: string
  notes: string[]
}

export const MAX_SERIES = 8
export const MAX_BARS = 200
const text = (cell: Cell | undefined): string | null => (cell === null || cell === undefined ? null : isClipped(cell) ? cell.preview : cell)
const label = (cell: Cell | undefined): string => { const t = text(cell); return t === null ? 'NULL' : t === '' ? '(empty)' : t }

/** Milliseconds for a date as the server writes it, read as it stands so that nothing moves between time zones. */
export function timeOf(value: string): number | null {
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:[ T](\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,6}))?)?)?/.exec(value)
  if (!m || m[2] === '00' || m[3] === '00') return null
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0), m[7] ? Number(`0.${m[7]}`) * 1000 : 0)
}
const numberOf = (value: string | null): number | null => {
  if (value === null || !value.trim()) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}
const looksLikeId = (name: string): boolean => /(?:^|_)(?:id|uuid|key)$/i.test(name) || /[a-z]Id$/.test(name)

/** A first chart that is likely to be what the person wants. */
export function suggestChart(columns: ResultColumn[], rows: Cell[][]): ChartConfig {
  const all = columns.map((c, i) => ({ ...c, i }))
  const distinct = (i: number): number => new Set(rows.slice(0, 5000).map((r) => text(r[i]))).size
  const time = all.find((c) => c.kind === 'temporal' && rows.some((r) => timeOf(text(r[c.i]) ?? '') !== null))
  const words = all.filter((c) => c.kind === 'text' || c.kind === 'boolean')
  const numbers = all.filter((c) => c.kind === 'number')
  // A month or a week that a query wrote as text, such as 2026-03.
  const period = time ? undefined : words.find((c) => rows.length > 0 && rows.slice(0, 5000).every((r) => /^\d{4}-(?:\d\d(?:-\d\d)?|W\d\d|Q\d)$/.test(text(r[c.i]) ?? '')))
  const x = time ?? period ?? words[0] ?? numbers.find((c) => looksLikeId(c.name) || /year|month|week|day|hour/i.test(c.name)) ?? all[0]!
  const value = numbers.find((c) => c.i !== x.i && !looksLikeId(c.name))
  const repeats = distinct(x.i) < Math.min(rows.length, 5000)
  const split = (time || period) && repeats ? words.find((c) => { if (c.i === x.i) return false; const n = distinct(c.i); return n > 1 && n <= MAX_SERIES }) : undefined
  return { type: time || period ? 'line' : 'bar', x: x.i, values: value ? [value.i] : [], split: split?.i ?? null, combine: value ? 'sum' : 'count' }
}

const WORDS: Record<Combine, string> = { sum: 'Sum of', average: 'Average', min: 'Lowest', max: 'Highest', count: 'Rows' }

export function buildChart(columns: ResultColumn[], rows: Cell[][], config: ChartConfig): ChartData {
  const notes: string[] = []
  const { x, split, combine } = config
  const counting = combine === 'count' || !config.values.length
  const values = counting ? [] : config.values
  const raw = rows.map((r) => text(r[x]))
  const some = raw.some((v) => v !== null)
  const kind = columns[x]!.kind
  let axis: ChartData['axis'] = 'category'
  if (some && kind === 'temporal' && raw.every((v) => v === null || timeOf(v) !== null)) axis = 'time'
  else if (some && kind === 'number' && config.type === 'line' && raw.every((v) => v === null || numberOf(v) !== null)) axis = 'number'

  interface Bucket { count: number; sum: number; min: number; max: number }
  const points = new Map<string, ChartPoint & { buckets: Map<string, Bucket> }>()
  const names = new Map<string, number>()
  let empty = 0
  let unread = 0
  let repeated = false
  const add = (point: { buckets: Map<string, Bucket> }, series: string, value: number): void => {
    const b = point.buckets.get(series)
    if (b) {
      repeated = true
      b.count++
      b.sum += value
      b.min = Math.min(b.min, value)
      b.max = Math.max(b.max, value)
    } else point.buckets.set(series, { count: 1, sum: value, min: value, max: value })
    names.set(series, (names.get(series) ?? 0) + Math.abs(value))
  }
  for (const [i, row] of rows.entries()) {
    const value = raw[i]!
    if (axis !== 'category' && value === null) { empty++; continue }
    const at = axis === 'time' ? timeOf(value!) : axis === 'number' ? numberOf(value) : null
    // One moment can be written in two ways, such as with and without a fraction.
    const key = at === null ? JSON.stringify(value) : String(at)
    let point = points.get(key)
    if (!point) points.set(key, (point = { label: label(row[x]), at, buckets: new Map() }))
    const group = split === null ? null : label(row[split])
    if (counting) add(point, group ?? 'Rows', 1)
    for (const v of values) {
      const cell = text(row[v])
      const n = numberOf(cell)
      if (n === null) { if (cell !== null) unread++; continue }
      add(point, group === null ? columns[v]!.name : values.length > 1 ? `${group}, ${columns[v]!.name}` : group, n)
    }
  }
  if (empty) notes.push(`${empty} ${empty === 1 ? 'row has' : 'rows have'} no ${columns[x]!.name}`)
  if (unread) notes.push(`${unread} ${unread === 1 ? 'value is not a number' : 'values are not numbers'}`)

  let shown = [...points.values()]
  if (axis !== 'category') shown.sort((a, b) => a.at! - b.at!)
  if (config.type === 'bar' && shown.length > MAX_BARS) {
    notes.push(`The first ${MAX_BARS} of ${shown.length} bars are shown`)
    shown = shown.slice(0, MAX_BARS)
  }

  // Too many colours cannot be told apart, so the smallest share one.
  let kept = [...names.keys()]
  let rest: string[] = []
  if (kept.length > MAX_SERIES) {
    const largest = new Set([...names].sort((a, b) => b[1] - a[1]).slice(0, MAX_SERIES - 1).map(([name]) => name))
    rest = kept.filter((name) => !largest.has(name))
    kept = kept.filter((name) => largest.has(name))
    if (counting || combine === 'sum') notes.push(`${rest.length} smaller groups are added up as Other`)
    else { notes.push(`${rest.length} smaller groups are left out`); rest = [] }
  }
  const result = (b: Bucket | undefined): number | null =>
    b === undefined ? null : counting ? b.count : combine === 'average' ? b.sum / b.count : combine === 'min' ? b.min : combine === 'max' ? b.max : b.sum
  const series = kept.map((name) => ({ name, values: shown.map((p) => result(p.buckets.get(name))) }))
  if (rest.length) {
    series.push({
      name: 'Other',
      values: shown.map((p) => { const found = rest.flatMap((name) => result(p.buckets.get(name)) ?? []); return found.length ? found.reduce((a, b) => a + b, 0) : null }),
    })
  }
  const what = values.map((v) => columns[v]!.name).join(' and ')
  return { axis, points: shown.map(({ label: l, at }) => ({ label: l, at })), series, title: counting ? 'Rows' : repeated ? `${WORDS[combine]} ${what}` : what, notes }
}

/** Round numbers that cover the range. */
export function niceTicks(min: number, max: number, count: number): number[] {
  if (min === max) [min, max] = min === 0 ? [0, 1] : [Math.min(0, min), Math.max(0, max)]
  const rough = (max - min) / Math.max(1, count)
  const power = 10 ** Math.floor(Math.log10(rough))
  const step = [1, 2, 2.5, 5, 10].map((n) => n * power).find((s) => s >= rough * 0.999)!
  const out: number[] = []
  const first = Math.floor(min / step + 1e-9)
  for (let i = first; ; i++) {
    out.push(Number((i * step).toPrecision(12)))
    if (i * step >= max - step * 1e-9) return out
  }
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const EVEN = [1000, 5000, 15_000, 30_000, MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY]
const MONTHS = [1, 3, 6, 12, 24, 60, 120, 240, 600, 1200]
const month = (at: number): string => new Date(at).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })

/** Moments that fall on whole hours, days, months or years. */
export function timeTicks(min: number, max: number, count: number): { at: number; label: string }[] {
  const rough = (max - min) / Math.max(1, count)
  const even = EVEN.find((s) => s >= rough)
  const out: { at: number; label: string }[] = []
  if (even) {
    for (let at = Math.ceil(min / even) * even; at <= max; at += even) {
      const d = new Date(at)
      const clock = d.toISOString().slice(11, even < MINUTE ? 19 : 16)
      const day = `${d.getUTCDate()} ${month(at)}`
      out.push({ at, label: even >= DAY || clock.startsWith('00:00') ? day : clock })
    }
    return out
  }
  const step = MONTHS.find((m) => m * 30 * DAY >= rough) ?? 1200
  const start = new Date(min)
  for (let m = Math.ceil((start.getUTCFullYear() * 12 + start.getUTCMonth()) / step) * step; ; m += step) {
    const at = Date.UTC(Math.floor(m / 12), m % 12, 1)
    if (at > max) return out
    if (at >= min) out.push({ at, label: step >= 12 || m % 12 === 0 ? String(Math.floor(m / 12)) : month(at) })
  }
}
