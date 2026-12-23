/** Pages that show the results of several queries at once, from any of the connections. */
import { suggestChart, type ChartConfig } from './chart'
import { isClipped, type Cell, type ResultColumn } from './types'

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
}
export interface Dashboard {
  id: string
  name: string
  cards: DashboardCard[]
  /** Seconds between two runs, or null to run only when asked. */
  every: number | null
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
export function chartOf(card: DashboardCard, columns: ResultColumn[], rows: Cell[][]): ChartConfig {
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

/** Moves a card to the place of another. */
export function moveCard(cards: DashboardCard[], from: string, to: string): DashboardCard[] {
  const [a, b] = [cards.findIndex((c) => c.id === from), cards.findIndex((c) => c.id === to)]
  if (a < 0 || b < 0 || a === b) return cards
  const next = cards.toSpliced(a, 1)
  next.splice(b, 0, cards[a]!)
  return next
}
