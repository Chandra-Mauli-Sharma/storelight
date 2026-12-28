/** Explaining why a number changed between two points: what the assistant is asked for, and the sums that the app does itself. */
import { judge, splitStatements } from './sql'
import { isClipped, type Cell, type Engine, type ResultColumn } from './types'

export interface Points { /** The columns that hold the points and the number. */ at: number; value: number; list: { label: string; value: number }[] }
export interface Change { before: number; after: number }
export interface Part extends Change { name: string }
export interface Breakdown { by: string; sql: string }
export interface Weighed {
  by: string
  /** The largest changes first. */
  parts: Part[]
  /** The parts make up both numbers. They do not for an average, or when the query counts something else. */
  whole: boolean
  /** From 0, when every part changed at the same rate, to 1 and more, when a few parts did all of it. */
  tells: number
}

const numberIn = (cell: Cell | undefined): number | null => {
  const text = cell === undefined || cell === null ? '' : isClipped(cell) ? '' : cell.trim()
  const n = text ? Number(text) : NaN
  return Number.isFinite(n) ? n : null
}
const textIn = (cell: Cell | undefined): string => (cell === null || cell === undefined ? 'NULL' : isClipped(cell) ? cell.preview : cell)

/** The columns with numbers that can be explained. A name such as customer_id only names a row. */
export const measures = (columns: ResultColumn[]): number[] => columns.flatMap((c, i) => (c.kind === 'number' && !/^id$|_id$|[a-z]Id$/i.test(c.name) ? [i] : []))

/** The points of a result such as sales by month, or null when it has none to compare. */
export function pointsOf(columns: ResultColumn[], rows: Cell[][], measure?: number): Points | null {
  const numbers = measures(columns)
  const time = columns.findIndex((c) => c.kind === 'temporal')
  // A year or a month is often a number too, and then comes first.
  const first = columns.findIndex((c, i) => c.kind !== 'number' || (i === 0 && /year|month|week|day|quarter|date/i.test(c.name)))
  const at = time >= 0 ? time : first
  const value = measure ?? numbers.find((i) => i !== at)
  if (at < 0 || value === undefined || value === at) return null
  const list = rows.flatMap((r) => { const n = numberIn(r[value]); return n === null ? [] : [{ label: textIn(r[at]), value: n }] })
  // With a second column that splits each point, one label stands for several rows.
  if (list.length < 2 || new Set(list.map((p) => p.label)).size < list.length) return null
  return { at, value, list }
}

export const MOST_BREAKDOWNS = 5
export function changeQuestion(about: { name: string; point: string; before: string; after: string; change: Change | null }): string {
  const { name, point, before, after, change } = about
  return `The number ${JSON.stringify(name)} of the query below ${change ? `was ${change.before} for ${point} ${JSON.stringify(before)} and ${change.after} for ${point} ${JSON.stringify(after)}` : `is to be compared: before is ${JSON.stringify(before)}, and after is ${JSON.stringify(after)}`}. Find out which parts of the data made the change. Answer with only a JSON array in one code block, with 2 to ${MOST_BREAKDOWNS} objects, the most telling first. Each object splits the number by another thing, such as the region, the product or the kind of customer, and has these keys:
- "by": what it is split by, in one to three words.
- "sql": one statement that only reads, with exactly three columns: the name of the part as text, the number before, and the number after. One row for each part.

Count the number in exactly the same way as the query does, with the same filters and joins, so that the parts add up to the two numbers. Use 0 for a part that has nothing on one side, and never leave such a part out. Join tables when a readable name is better than an id. Sort by the size of the change, largest first, and return up to 200 rows. Do not split by the ${point} itself, or by something with a new value in nearly every row. If the number cannot be split, say why in one sentence instead of the JSON.`
}

export function breakdownsFrom(answer: string, engine: Engine): Breakdown[] {
  const code = /```[^\n]*\n([\s\S]*?)```/.exec(answer)?.[1] ?? answer
  const start = code.indexOf('[')
  if (start < 0) return []
  let raw: unknown
  try { raw = JSON.parse(code.slice(start, code.lastIndexOf(']') + 1)) } catch { return [] }
  if (!Array.isArray(raw)) return []
  return raw.flatMap((item: { by?: unknown; sql?: unknown } | null): Breakdown[] => {
    if (typeof item?.by !== 'string' || typeof item.sql !== 'string' || !item.by.trim()) return []
    const found = splitStatements(item.sql, engine)
    return found.length === 1 && judge(found[0]!.sql, engine).effect === 'read' ? [{ by: item.by.trim().slice(0, 60), sql: found[0]!.sql }] : []
  }).slice(0, MOST_BREAKDOWNS)
}

export const sumOf = (parts: Change[]): Change => ({ before: parts.reduce((s, p) => s + p.before, 0), after: parts.reduce((s, p) => s + p.after, 0) })
const close = (a: number, b: number): boolean => Math.abs(a - b) <= Math.max(1e-6, Math.max(Math.abs(a), Math.abs(b)) * 0.001)

/** Reads the rows of a breakdown, checks them against the two numbers, and sees how much they tell. */
export function weigh(by: string, columns: ResultColumn[], rows: Cell[][], known: Change | null, cut = false): Weighed | string {
  if (columns.length !== 3) return 'It did not give a name and two numbers.'
  const parts = new Map<string, Part>()
  for (const r of rows) {
    const name = textIn(r[0])
    const [before, after] = [r[1] === null ? 0 : numberIn(r[1]), r[2] === null ? 0 : numberIn(r[2])]
    if (before === null || after === null) return 'It did not give a name and two numbers.'
    const same = parts.get(name)
    parts.set(name, { name, before: before + (same?.before ?? 0), after: after + (same?.after ?? 0) })
  }
  const list = [...parts.values()].sort((a, b) => Math.abs(b.after - b.before) - Math.abs(a.after - a.before))
  if (!list.length) return 'It had no rows.'
  const sum = sumOf(list)
  const total = known ?? sum
  const whole = !cut && close(sum.before, total.before) && close(sum.after, total.after)
  const rate = sum.before ? sum.after / sum.before : 0
  // What each part did beyond changing like all the others.
  const beyond = list.reduce((s, p) => s + Math.abs(p.after - p.before * rate), 0) / 2
  const size = Math.max(Math.abs(sum.after - sum.before), (Math.abs(sum.before) + Math.abs(sum.after)) * 0.005)
  return { by, parts: list, whole, tells: list.length < 2 || !size ? 0 : beyond / size }
}

/** The breakdowns that add up come first, and of those the one that tells most. */
export const byTelling = (a: Weighed, b: Weighed): number => Number(b.whole) - Number(a.whole) || Math.min(b.tells, 1.5) - Math.min(a.tells, 1.5) || a.parts.length - b.parts.length

const digits = (n: number): string => new Intl.NumberFormat('en', { maximumFractionDigits: Math.abs(n) < 10 ? 2 : Math.abs(n) < 1000 ? 1 : 0 }).format(n)
export const amount = digits
export const signed = (n: number): string => (n > 0 ? '+' : n < 0 ? '−' : '') + digits(Math.abs(n))
export const percent = ({ before, after }: Change): string | null => (before > 0 ? `${signed(Math.round(((after - before) / before) * 1000) / 10)}%` : null)

/** The answer in one or two sentences, from the numbers alone. */
export function conclusion(change: Change, best: Weighed | undefined): string {
  if (!best?.whole) return ''
  const total = change.after - change.before
  const top = best.parts[0]!
  const own = top.after - top.before
  if (!total) return own ? `The number is the same, but its parts are not: “${top.name}” went from ${digits(top.before)} to ${digits(top.after)}.` : 'Nothing changed.'
  if (best.parts.length < 2) return ''
  if (best.tells < 0.15) return `Everything ${total < 0 ? 'fell' : 'rose'} by about the same rate. No part of ${best.by} stands out.`
  // Those that pull the same way as the whole.
  const pulling = best.parts.filter((p) => Math.sign(p.after - p.before) === Math.sign(total))
  let [sum, n] = [0, 0]
  while (n < Math.min(3, pulling.length) && sum / total < 0.7) sum += pulling[n]!.after - pulling[n++]!.before
  const share = sum / total
  const names = pulling.slice(0, n).map((p) => `“${p.name}”`)
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]!
  if (share > 1.05) return `${list} changed by ${signed(sum)}, which is more than the whole change of ${signed(total)}. Other parts of ${best.by} went the other way.`
  return `${share >= 0.7 ? 'Most of it comes from' : 'The largest part comes from'} ${list}: ${signed(sum)} of ${signed(total)}, or ${Math.round(share * 100)}%.`
}

/** What is sent when the person wants it in words. Only what they see. */
export const wordsQuestion = (name: string, before: string, after: string, change: Change, all: Weighed[]): string => `Say in three or four short, plain sentences why ${JSON.stringify(name)} went from ${digits(change.before)} (${before}) to ${digits(change.after)} (${after}). Use only these numbers. Say what the numbers show, and never guess at a cause that is not in them. Answer without headings, lists, code or queries.
${all.map((w) => `By ${w.by}${w.whole ? '' : ' (these do not add up to the whole)'}: ${JSON.stringify(w.parts.slice(0, MOST_PARTS).map((p) => [p.name.slice(0, 80), p.before, p.after]))}`).join('\n')}`
export const MOST_PARTS = 8
