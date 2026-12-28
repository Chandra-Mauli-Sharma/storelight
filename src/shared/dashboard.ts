/** Pages that show the results of several queries at once, from any of the connections. */
import { suggestChart, type ChartConfig } from './chart'
import { fillParams, findParams, type ParamValue } from './params'
import { isClipped, type Cell, type Engine, type ResultColumn } from './types'

export type CardShow = 'number' | 'chart' | 'table'
export type CardWidth = 'narrow' | 'half' | 'full'
export interface DashboardCard {
  id: string
  title: string
  connectionId: string
  database: string
  /** One statement that reads. */
  sql: string
  show: CardShow
  width: CardWidth
  /** With the names of the columns it was made for, because it knows them only by position. */
  chart?: { config: ChartConfig; columns: string[] }
  /** When the number of the card should be noticed. */
  alert?: Alert
}
export interface Alert { when: 'above' | 'below'; limit: string; /** The places that hear it too, by their ids. */ send?: string[] }
/** The value of a :name that the queries of the cards share. */
export interface Filter {
  kind: 'text' | 'number' | 'date'
  text: string
  /** Without a value, the queries get NULL instead of waiting for one. */
  empty?: true
}
export interface Dashboard {
  id: string
  name: string
  cards: DashboardCard[]
  /** Seconds between two runs, or null to run only when asked. */
  every: number | null
  /** By the name that the queries use. */
  filters?: Record<string, Filter>
  /** It is a file in the shared folder. This tells which version of the file it was read from. */
  shared?: string
}

/** The most rows that one card reads. */
export const CARD_ROWS = 5000
export const MAX_CARDS = 50

/** How a result is best shown at first. */
export function suggestShow(columns: ResultColumn[], rows: Cell[][]): CardShow {
  if (rows.length === 1 && columns.length <= 2 && columns.some((c) => c.kind === 'number')) return 'number'
  // Numbers that only name a row draw nothing worth seeing.
  const measured = columns.some((c) => c.kind === 'number' && !/^(id|ID)$|_(id|ID)$|[a-z](Id|ID)$/.test(c.name))
  return rows.length > 1 && columns.length > 1 && measured ? 'chart' : 'table'
}
export const widthFor = (show: CardShow): CardWidth => (show === 'number' ? 'narrow' : 'half')

/** The chart of a card, or a new one when its query no longer returns the same columns. */
export function chartOf(card: Pick<DashboardCard, 'chart'>, columns: ResultColumn[], rows: Cell[][]): ChartConfig {
  const same = card.chart && JSON.stringify(card.chart.columns) === JSON.stringify(columns.map((c) => c.name))
  return same ? card.chart!.config : suggestChart(columns, rows)
}

/** The value for a card that shows one, which is the first number in the first row, or else its first value. */
export function mainValue(columns: ResultColumn[], rows: Cell[][]): { name: string; text: string | null } | null {
  const row = rows[0]
  if (!row || !columns.length) return null
  const at = Math.max(0, columns.findIndex((c) => c.kind === 'number'))
  const cell = row[at] ?? null
  return { name: columns[at]!.name, text: cell === null ? null : columns[at]!.kind === 'number' ? grouped(isClipped(cell) ? cell.preview : cell) : isClipped(cell) ? cell.preview : cell }
}
/** Puts commas in a number without reading it as one, so that no digit is lost. Long fractions are cut. */
export function grouped(value: string): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value)
  if (!m) return value
  const fraction = m[3]?.replace(/0+$/, '').slice(0, 4) ?? ''
  return `${m[1]}${m[2]!.replace(/\B(?=(?:\d{3})+$)/g, ',')}${fraction && `.${m[3]!.length <= 2 ? m[3] : fraction}`}`
}

/** A value that a person typed after running a query, as a filter. */
export const filterFrom = (name: string, value: ParamValue): Filter => (value.kind === 'null' ? { ...newFilter(name), empty: true } : { ...newFilter(name, value.kind === 'number'), text: value.text })
export function newFilter(name: string, number = false): Filter {
  return { kind: number ? 'number' : /(?:^|_)(?:date|day|from|since|until|till|start|end|after|before)(?:$|_)/i.test(name) ? 'date' : 'text', text: '' }
}
/** The filters that the cards ask for, in the order that they come up. */
export function filtersOf(board: Dashboard, engineOf: (connection: string) => Engine | undefined): Map<string, Filter> {
  const out = new Map<string, Filter>()
  for (const card of board.cards) {
    const engine = engineOf(card.connectionId)
    if (engine) for (const p of findParams(card.sql, engine)) if (!out.has(p.name) || p.kind === 'number') out.set(p.name, board.filters?.[p.name] ?? newFilter(p.name, p.kind === 'number'))
  }
  return out
}
/** The query of a card with its filters filled in, or the names that still need a value. */
export function filled(card: DashboardCard, engine: Engine, filters: Record<string, Filter>): { sql: string } | { problem: string } {
  const names = findParams(card.sql, engine).map((p) => ({ ...p, filter: filters[p.name] ?? newFilter(p.name, p.kind === 'number') }))
  const missing = names.filter((n) => !n.filter.text.trim() && !n.filter.empty).map((n) => n.name)
  if (missing.length) return { problem: `Enter ${missing.join(' and ')} above.` }
  const values = Object.fromEntries(names.map(({ name, kind, filter }): [string, ParamValue] => [name, !filter.text.trim() ? { kind: 'null', text: '' } : { kind: kind === 'number' || filter.kind === 'number' ? 'number' : 'text', text: filter.text.trim() }]))
  try { return { sql: fillParams(card.sql, engine, values) } } catch (error) { return { problem: (error as Error).message } }
}

/** The number that a card shows, for comparing it, or null when there is none. */
export function numberOf(columns: ResultColumn[], rows: Cell[][]): number | null {
  const at = Math.max(0, columns.findIndex((c) => c.kind === 'number'))
  const cell = rows[0]?.[at]
  const value = typeof cell === 'string' && cell.trim() ? Number(cell) : NaN
  return Number.isFinite(value) ? value : null
}
export const crossed = (alert: Alert | undefined, value: number | null): boolean => alert !== undefined && value !== null && (alert.when === 'above' ? value > Number(alert.limit) : value < Number(alert.limit))
export const alertText = (alert: Alert): string => `${alert.when} ${grouped(alert.limit)}`

/** Moves a card to the place of another. */
export function moveCard(cards: DashboardCard[], from: string, to: string): DashboardCard[] {
  const [a, b] = [cards.findIndex((c) => c.id === from), cards.findIndex((c) => c.id === to)]
  if (a < 0 || b < 0 || a === b) return cards
  const next = cards.toSpliced(a, 1)
  next.splice(b, 0, cards[a]!)
  return next
}

/** A card as the assistant describes it. */
export interface CardIdea { title: string; show: CardShow; sql: string }
export const MAX_IDEAS = 8

export const boardQuestion = (words: string, present: string[]): string => `Make cards for a dashboard that is run again and again. Answer with only a JSON array in one code block, with 1 to ${MAX_IDEAS} objects. Each object has these keys:
- "title": a few words, in the language of the request.
- "show": "number", "chart" or "table".
- "sql": one statement that only reads.

A number card needs one row with one number, in a column whose name says what it counts, such as "orders this month". A chart card needs a date or a name in the first column and one number in the second, and may have a text column with up to 6 values in the third to draw one line for each. Sort dates from old to new and names by their number, and return at most 60 points for each line. A table card needs at most 100 rows and only the columns that matter.
Put the numbers first. Use the current date of the server for words like today or this month, and never a fixed date. Leave out what the database has no data for. If nothing can be made, say why in one sentence instead of the JSON.
${present.length ? `These cards are there already, so do not repeat them: ${JSON.stringify(present)}\n` : ''}The request: ${words}`

export const repairQuestion = (failed: { title: string; error: string }[]): string => `These queries failed:\n${failed.map((f) => `- ${JSON.stringify(f.title)}: ${f.error.replace(/\s+/g, ' ').slice(0, 600)}`).join('\n')}\nAnswer in the same form with only these cards, in this order and with these titles, and with corrected queries.`

/** The cards in an answer, without the ones that lack a part. */
export function ideasFrom(answer: string): CardIdea[] {
  const code = /```[^\n]*\n([\s\S]*?)```/.exec(answer)?.[1] ?? answer
  const start = code.indexOf('[')
  if (start < 0) return []
  let raw: unknown
  try { raw = JSON.parse(code.slice(start, code.lastIndexOf(']') + 1)) } catch { return [] }
  if (!Array.isArray(raw)) return []
  return raw.flatMap((item: Partial<Record<keyof CardIdea, unknown>> | null): CardIdea[] => {
    if (!item || typeof item.sql !== 'string' || typeof item.title !== 'string') return []
    const sql = item.sql.replace(/\s*;\s*$/, '').trim()
    const title = item.title.trim().slice(0, 200)
    const show = item.show === 'number' || item.show === 'chart' ? item.show : 'table'
    return sql && title ? [{ title, show, sql }] : []
  }).slice(0, MAX_IDEAS)
}
