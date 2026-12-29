/** Queries that the app runs by itself at set times. */
import { grouped } from './dashboard'
import { sheetProblem, type SheetPlace } from './sheets'
import { judge, splitStatements } from './sql'
import { isClipped, type Cell, type Engine, type TextFormat } from './types'

export type Repeat = { minutes: number } | { /** HH:MM, by the clock of this computer. */ time: string; /** 0 is Sunday. */ days: number[] }
export type Tell = 'always' | 'rows' | 'empty' | 'above' | 'below' | 'never'
export type SaveFormat = Extract<TextFormat, 'csv' | 'json'> | 'xlsx' | 'parquet'
export interface ScheduleRun { at: number; ms: number; rows: number; value: number | null; file?: string; /** The address of the tab that was written to. */ sheet?: string; error?: string; /** For data checks: what was wrong, in words. */ wrong?: string }
export interface Schedule {
  id: string
  name: string
  connectionId: string
  database: string
  /** One statement that reads. */
  sql: string
  repeat: Repeat
  tell: Tell
  /** The places that hear it too, by their ids. */
  send?: string[]
  /** Whether an email brings the saved file along. */
  attach?: boolean
  /** For above and below. */
  limit?: string
  save: { folder: string; format: SaveFormat; /** One file that is always the newest, or a file for each run. */ replace: boolean } | null
  /** The tab of a Google spreadsheet that always holds the newest rows. */
  sheet?: SheetPlace
  /** The table whose checks this runs. */
  checks?: { schema: string; table: string }
  on: boolean
  /** When it was made, changed or turned on, from which the first run is counted. */
  since: number
  last?: ScheduleRun
  /** When a notification was last shown for the condition that still holds. */
  told?: number
}

export const MINUTES = [1, 5, 15, 30, 60, 180, 360, 720]
export const MAX_SCHEDULES = 100
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
export const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6]
export const WEEKDAYS = [1, 2, 3, 4, 5]
const DAY_MS = 86_400_000

const isTime = (time: string): boolean => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)

/** The first time after `after` that it should run. */
export function nextRun(repeat: Repeat, after: number): number {
  if ('minutes' in repeat) return after + repeat.minutes * 60_000
  const [hours, minutes] = repeat.time.split(':').map(Number) as [number, number]
  const day = new Date(after)
  // By the calendar and not by 24 hours, because a day can be longer or shorter when the clocks change.
  for (let ahead = 0; ahead <= 8; ahead++) {
    const at = new Date(day.getFullYear(), day.getMonth(), day.getDate() + ahead, hours, minutes)
    if (at.getTime() > after && repeat.days.includes(at.getDay())) return at.getTime()
  }
  return Infinity
}
export const dueAt = (s: Schedule): number => (s.on ? nextRun(s.repeat, Math.max(s.since, s.last?.at ?? 0)) : Infinity)

export function repeatText(repeat: Repeat): string {
  if ('minutes' in repeat) {
    const { minutes } = repeat
    if (minutes % 60) return minutes === 1 ? 'Every minute' : `Every ${minutes} minutes`
    return minutes === 60 ? 'Every hour' : `Every ${minutes / 60} hours`
  }
  const { days, time } = repeat
  if (days.length === 7) return `Every day at ${time}`
  // Sunday ends the week here, so that Monday to Sunday reads in order.
  const week = days.map((d) => d || 7).sort()
  if (week.length > 2 && week.at(-1)! - week[0]! === week.length - 1) return `${DAYS[week[0]!]} to ${DAYS[week.at(-1)! % 7]} at ${time}`
  return `Every ${week.map((d) => d % 7).map((d) => DAYS[d]).join(', ').replace(/, ([^,]*)$/, ' and $1')} at ${time}`
}
export function tellText({ tell, limit }: Pick<Schedule, 'tell' | 'limit'>): string {
  return tell === 'always' ? 'notifies each time' : tell === 'rows' ? 'notifies when there are rows' : tell === 'empty' ? 'notifies when there are no rows'
    : tell === 'never' ? '' : `notifies when ${tell} ${grouped(limit ?? '0')}`
}

export function scheduleProblem(s: Schedule, engine: Engine): string | null {
  if (!s.name.trim()) return 'Enter a name.'
  const statements = splitStatements(s.sql, engine)
  if (statements.length !== 1 || judge(statements[0]!.sql, engine).effect !== 'read') return 'Only one statement that reads can run on a schedule.'
  if ('minutes' in s.repeat ? !Number.isInteger(s.repeat.minutes) || s.repeat.minutes < 1 || s.repeat.minutes > 1440 : !isTime(s.repeat.time)) return 'Choose when it should run.'
  if ('days' in s.repeat && (!s.repeat.days.length || s.repeat.days.some((d) => !EVERY_DAY.includes(d)))) return 'Choose at least one day.'
  if ((s.tell === 'above' || s.tell === 'below') && (!s.limit?.trim() || !Number.isFinite(Number(s.limit)))) return 'Enter the number to compare with.'
  if (s.sheet) { const wrong = sheetProblem(s.sheet); if (wrong) return wrong }
  if (s.tell === 'never' && !s.save && !s.sheet) return 'Choose a notification, a file, or both.'
  return null
}

function holds({ tell, limit }: Schedule, run: ScheduleRun): boolean {
  if (tell === 'rows') return run.rows > 0
  if (tell === 'empty') return run.rows === 0
  if (run.value === null) return false
  return tell === 'above' ? run.value > Number(limit) : tell === 'below' ? run.value < Number(limit) : false
}

/**
 * What to say about a run, or null to stay quiet. A condition is told when it starts to hold, and once
 * a day while it lasts. A failure is told once, until a run works again.
 */
/** What the rows of data checks say, such as "email is filled in: 3 are not". */
export function wrongText(rows: Cell[][]): string {
  const text = (cell: Cell | undefined): string => (cell === null || cell === undefined ? '' : isClipped(cell) ? cell.preview : cell)
  const more = rows.length - 3
  return `Not true: ${rows.slice(0, 3).map((r) => `${text(r[0])} (${grouped(text(r[1]))})`).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

export function announce(s: Schedule, run: ScheduleRun): { body: string | null; told: number | undefined } {
  if (run.error) return { body: s.last?.error ? null : `Did not run. ${run.error}`, told: s.told }
  const rows = s.checks ? (run.wrong ?? (run.rows ? `${run.rows} ${run.rows === 1 ? 'check fails' : 'checks fail'}` : 'All checks pass')) : `${grouped(String(run.rows))} ${run.rows === 1 ? 'row' : 'rows'}`
  const saved = run.file ? `, saved to ${run.file.split(/[\\/]/).at(-1)}` : ''
  if (s.tell === 'always') return { body: `${!s.checks && run.rows === 1 && run.value !== null ? grouped(String(run.value)) : rows}${saved}`, told: run.at }
  if (s.tell === 'never' || !holds(s, run)) return { body: null, told: undefined }
  if (s.told !== undefined && run.at - s.told < DAY_MS - 60_000) return { body: null, told: s.told }
  const what = s.tell === 'rows' ? rows : s.tell === 'empty' ? 'No rows' : `${grouped(String(run.value))} is ${s.tell} ${grouped(s.limit!)}`
  return { body: `${what}${saved}`, told: run.at }
}

/** The name of the file of a run, safe on every system. */
export function fileNameFor(s: Pick<Schedule, 'name' | 'save'>, at: number): string {
  const name = s.name.replace(/[/\\:*?"<>|\0-\x1f]/g, '_').replace(/^\.+|[. ]+$/g, '').slice(0, 100) || 'Query'
  const two = (n: number): string => String(n).padStart(2, '0')
  const d = new Date(at)
  const stamp = s.save!.replace ? '' : ` ${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}${two(d.getMinutes())}`
  return `${name}${stamp}.${s.save!.format}`
}
