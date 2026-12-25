/** Groups the rows of a result by one or two columns, with the values of another as columns of their own. */
import type { Combine } from './chart'
import { isClipped, type Cell, type ResultColumn } from './types'

export type Period = 'exact' | 'day' | 'month' | 'year'
export interface PivotConfig {
  /** Columns by position, because a result may use one name twice. */
  rows: number[]
  across: number | null
  /** Counting rows needs none. */
  value: number | null
  combine: Combine
  /** What dates are cut to. */
  period: Period
}
export interface PivotTable {
  columns: ResultColumn[]
  rows: Cell[][]
  /** The last line, over everything above it. */
  total: Cell[]
  notes: string[]
}

export const MAX_ACROSS = 100
const LENGTH: Record<Period, number> = { exact: Infinity, year: 4, month: 7, day: 10 }

/** A number of any length, as a whole number and the count of its decimals, so that adding never rounds. */
interface Exact { units: bigint; scale: number }
function exact(text: string): Exact | null {
  const m = /^\s*([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d{1,3}))?\s*$/i.exec(text)
  if (!m || !(m[2] || m[3])) return null
  let digits = `${m[2]}${m[3] ?? ''}`
  let scale = (m[3]?.length ?? 0) - Number(m[4] ?? 0)
  if (scale < 0) { digits += '0'.repeat(-scale); scale = 0 }
  return { units: BigInt(`${m[1] === '-' ? '-' : ''}${digits}`), scale }
}
const lift = (n: Exact, scale: number): bigint => n.units * 10n ** BigInt(scale - n.scale)
const plus = (a: Exact, b: Exact): Exact => { const scale = Math.max(a.scale, b.scale); return { units: lift(a, scale) + lift(b, scale), scale } }
const less = (a: Exact, b: Exact): boolean => { const scale = Math.max(a.scale, b.scale); return lift(a, scale) < lift(b, scale) }
function written({ units, scale }: Exact): string {
  const sign = units < 0n ? '-' : ''
  const digits = (units < 0n ? -units : units).toString().padStart(scale + 1, '0')
  return scale ? `${sign}${digits.slice(0, -scale)}.${digits.slice(-scale)}` : sign + digits
}
/** Adding numbers that are only close to their value, such as 33.599999999999994, should not show that they are. */
function tidy(n: Exact): Exact {
  const digits = n.units.toString().replace('-', '').length
  const drop = Math.min(n.scale, digits - 15)
  if (drop <= 0) return n
  const step = 10n ** BigInt(drop)
  const half = n.units < 0n ? -step / 2n : step / 2n
  return { units: (n.units + half) / step, scale: n.scale - drop }
}
const trimmed = (text: string): string => (text.includes('.') ? text.replace(/\.?0+$/, '') : text)
/** Six more decimals than the values have, without the zeros at the end. */
function shared(sum: Exact, count: number): string {
  const units = sum.units * 10_000_000n / BigInt(count)
  const up = units < 0n ? -5n : 5n
  return written({ units: (units + up) / 10n, scale: sum.scale + 6 }).replace(/\.?0+$/, '')
}

interface Bucket { rows: number; numbers: number; sum: Exact; low: Exact | null; high: Exact | null }
const empty = (): Bucket => ({ rows: 0, numbers: 0, sum: { units: 0n, scale: 0 }, low: null, high: null })
const textOf = (cell: Cell | undefined): string | null => (cell === null || cell === undefined ? null : isClipped(cell) ? cell.preview : cell)

/** A first table that is likely to be useful: words along the side and across, and a number inside. */
export function suggestPivot(columns: ResultColumn[], rows: Cell[][]): PivotConfig {
  const some = rows.slice(0, 5000)
  const all = columns.map((c, i) => ({ ...c, i, different: new Set(some.map((r) => textOf(r[i]))).size }))
  const id = (name: string): boolean => /(?:^|_)(?:id|uuid|key)$/i.test(name) || /[a-z]Id$/.test(name)
  const groups = all.filter((c) => c.kind !== 'number' && c.kind !== 'json' && c.kind !== 'binary' && !id(c.name) && (c.kind === 'temporal' || c.different <= Math.max(20, some.length / 2)))
  const side = groups.find((c) => c.kind !== 'temporal') ?? groups[0] ?? all[0]!
  const across = groups.filter((c) => c.i !== side.i && c.kind !== 'temporal' && c.different > 1 && c.different <= 30).toSorted((a, b) => a.different - b.different)[0] ?? groups.find((c) => c.i !== side.i && c.kind === 'temporal')
  const value = all.find((c) => c.kind === 'number' && !id(c.name) && c.i !== side.i)
  return { rows: [side.i], across: across?.i ?? null, value: value?.i ?? null, combine: value ? 'sum' : 'count', period: 'month' }
}

/** With `close`, numbers with decimals are only close to their value, as in SQLite. */
export function buildPivot(columns: ResultColumn[], rows: Cell[][], config: PivotConfig, close = false): PivotTable {
  const { across, combine } = config
  const value = combine === 'count' ? null : config.value
  const counting = value === null
  const notes: string[] = []
  const loose = value !== null && (close || /float|double|real/i.test(columns[value]!.type))
  const cut = (cell: Cell | undefined, column: number): string | null => {
    const text = textOf(cell)
    return text === null || columns[column]!.kind !== 'temporal' || !/^\d{4}-\d\d/.test(text) ? text : text.slice(0, LENGTH[config.period])
  }
  const lines = new Map<string, { labels: (string | null)[]; cells: Map<string | null, Bucket>; all: Bucket }>()
  const heads = new Map<string | null, Bucket>()
  const whole = empty()
  let unread = 0
  for (const row of rows) {
    const labels = config.rows.map((c) => cut(row[c], c))
    const key = JSON.stringify(labels)
    let line = lines.get(key)
    if (!line) lines.set(key, (line = { labels, cells: new Map(), all: empty() }))
    const buckets = [line.all, whole]
    if (across !== null) {
      const head = cut(row[across], across)
      for (const map of [line.cells, heads]) {
        let bucket = map.get(head)
        if (!bucket) map.set(head, (bucket = empty()))
        buckets.push(bucket)
      }
    }
    const text = counting ? null : textOf(row[value])
    const number = text === null ? null : exact(text)
    if (text !== null && !number) unread++
    for (const b of buckets) {
      b.rows++
      if (!number) continue
      b.numbers++
      b.sum = plus(b.sum, number)
      if (!b.low || less(number, b.low)) b.low = number
      if (!b.high || less(b.high, number)) b.high = number
    }
  }
  const result = (b: Bucket | undefined): string | null => {
    if (!b) return null
    if (counting) return String(b.rows)
    if (!b.numbers) return null
    const n = combine === 'min' ? b.low! : combine === 'max' ? b.high! : b.sum
    if (combine === 'average') return shared(loose ? tidy(n) : n, b.numbers)
    return loose ? trimmed(written(tidy(n))) : written(n)
  }
  const order = (column: number) => (a: string | null, b: string | null): number =>
    a === b ? 0 : a === null ? 1 : b === null ? -1 : columns[column]!.kind === 'number' ? Number(a) - Number(b) : a.localeCompare(b, 'en', { numeric: true })
  let names = across === null ? [] : [...heads.keys()].sort(order(across))
  if (names.length > MAX_ACROSS) {
    notes.push(`The first ${MAX_ACROSS} of ${names.length} columns are shown, and the total counts all of them`)
    names = names.slice(0, MAX_ACROSS)
  }
  if (unread) notes.push(`${unread} ${unread === 1 ? 'value is not a number' : 'values are not numbers'}`)
  const sorted = [...lines.values()].sort((a, b) => { for (const [i, c] of config.rows.entries()) { const d = order(c)(a.labels[i]!, b.labels[i]!); if (d) return d } return 0 })
  const number = (name: string): ResultColumn => ({ name, type: '', kind: 'number' })
  const word = counting ? 'Rows' : { sum: 'Sum of', average: 'Average', min: 'Lowest', max: 'Highest', count: '' }[combine] + ` ${columns[value]!.name}`
  const cells = [...sorted.map((l) => [...names.map((n) => result(l.cells.get(n))), result(l.all)]), [...names.map((n) => result(heads.get(n))), result(whole)]]
  // The same number of decimals everywhere is easier to read.
  const decimals = (text: string | null): number => (text?.includes('.') ? text.length - text.indexOf('.') - 1 : 0)
  const most = combine === 'average' ? 0 : cells.reduce((high, line) => line.reduce((h, c) => Math.max(h, decimals(c)), high), 0)
  const even = (text: string | null): string | null => (text === null || !most || most > 6 ? text : `${text}${text.includes('.') ? '' : '.'}${'0'.repeat(most - decimals(text))}`)
  const values = cells.map((line) => line.map(even))
  return {
    columns: [...config.rows.map((c) => ({ ...columns[c]!, ...(columns[c]!.kind === 'temporal' && config.period !== 'exact' ? { type: '', kind: 'text' as const } : {}) })), ...names.map((n) => number(n === null ? 'NULL' : n === '' ? '(empty)' : n)), number(across === null ? word : 'Total')],
    rows: sorted.map((l, i) => [...l.labels, ...values[i]!]),
    total: [...config.rows.map((_, i) => (i ? '' : 'Total')), ...values.at(-1)!],
    notes,
  }
}
