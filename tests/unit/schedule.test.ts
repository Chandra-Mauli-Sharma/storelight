import { describe, expect, it } from 'vitest'
import { announce, dueAt, fileNameFor, nextRun, repeatText, scheduleProblem, type Schedule, type ScheduleRun } from '../../src/shared/schedule'

const at = (text: string): number => new Date(text).getTime()
const base: Schedule = { id: 's', name: 'Daily: sales/EU', connectionId: 'c', database: '', sql: 'SELECT count(*) FROM sales', repeat: { time: '09:00', days: [1, 2, 3, 4, 5] }, tell: 'always', save: null, on: true, since: at('2026-12-24T08:00') }
const run = (more: Partial<ScheduleRun> = {}): ScheduleRun => ({ at: at('2026-12-24T09:00'), ms: 5, rows: 1, value: 12000, ...more })

describe('when a query runs next', () => {
  it('goes by the clock and the day', () => {
    // 24 December 2026 is a Thursday.
    expect(nextRun(base.repeat, at('2026-12-24T08:59'))).toBe(at('2026-12-24T09:00'))
    expect(nextRun(base.repeat, at('2026-12-24T09:00'))).toBe(at('2026-12-25T09:00'))
    expect(nextRun(base.repeat, at('2026-12-25T10:00'))).toBe(at('2026-12-28T09:00'))
    expect(nextRun({ time: '09:00', days: [4] }, at('2026-12-24T09:00'))).toBe(at('2026-12-31T09:00'))
    expect(nextRun({ minutes: 15 }, at('2026-12-24T09:00'))).toBe(at('2026-12-24T09:15'))
  })
  it('counts from the last run, so a missed one is due at once and only once', () => {
    const missed = { ...base, last: run({ at: at('2026-12-21T09:00') }) }
    expect(dueAt({ ...missed, since: 0 })).toBe(at('2026-12-22T09:00'))
    expect(dueAt({ ...missed, last: run({ at: at('2026-12-24T14:00') }) })).toBe(at('2026-12-25T09:00'))
    // Turned on or changed after that, so nothing was missed.
    expect(dueAt(missed)).toBe(at('2026-12-24T09:00'))
    expect(dueAt({ ...base, on: false })).toBe(Infinity)
  })
  it('says it in words', () => {
    expect([{ minutes: 1 }, { minutes: 15 }, { minutes: 60 }, { minutes: 180 }, base.repeat, { time: '08:30', days: [0, 1, 2, 3, 4, 5, 6] }, { time: '08:30', days: [1, 3, 5] }, { time: '08:30', days: [0, 5, 6] }, { time: '08:30', days: [0, 6] }].map(repeatText))
      .toEqual(['Every minute', 'Every 15 minutes', 'Every hour', 'Every 3 hours', 'Monday to Friday at 09:00', 'Every day at 08:30', 'Every Monday, Wednesday and Friday at 08:30', 'Friday to Sunday at 08:30', 'Every Saturday and Sunday at 08:30'])
  })
})

it('refuses what cannot run', () => {
  const problem = (more: Partial<Schedule>) => scheduleProblem({ ...base, ...more }, 'postgres')
  expect(problem({})).toBeNull()
  for (const sql of ['DELETE FROM sales', 'SELECT 1; SELECT 2', '', 'WITH x AS (DELETE FROM a RETURNING *) SELECT * FROM x']) expect(problem({ sql })).toMatch(/one statement that reads/)
  expect(problem({ name: ' ' })).toMatch(/name/)
  expect(problem({ repeat: { time: '25:00', days: [1] } })).toMatch(/when/)
  expect(problem({ repeat: { time: '09:00', days: [] } })).toMatch(/day/)
  expect(problem({ repeat: { minutes: 0 } })).toMatch(/when/)
  expect(problem({ tell: 'above' })).toMatch(/number/)
  expect(problem({ tell: 'never' })).toMatch(/file/)
  expect(scheduleProblem({ ...base, sql: 'GET a' }, 'redis')).toBeNull()
})

it('notifies when something starts, and not again and again', () => {
  expect(announce(base, run()).body).toBe('12,000')
  expect(announce(base, run({ rows: 3, value: 1, file: '/home/me/Reports/a.csv' })).body).toBe('3 rows, saved to a.csv')
  const above: Schedule = { ...base, tell: 'above', limit: '10000' }
  const first = announce(above, run())
  expect(first).toEqual({ body: '12,000 is above 10,000', told: run().at })
  const told = { ...above, told: first.told! }
  expect(announce(told, run({ at: run().at + 60_000 })).body).toBeNull()
  expect(announce(told, run({ at: run().at + 86_400_000 })).body).toMatch(/above/)
  expect(announce(told, run({ value: 9 }))).toEqual({ body: null, told: undefined })
  expect(announce({ ...base, tell: 'empty' }, run({ rows: 0, value: null })).body).toBe('No rows')
  expect(announce({ ...base, tell: 'rows' }, run({ rows: 0, value: null })).body).toBeNull()
  // Without a number there is nothing to compare.
  expect(announce({ ...above, tell: 'below' }, run({ value: null })).body).toBeNull()
  expect(announce(told, run({ error: 'Refused' }))).toEqual({ body: 'Did not run. Refused', told: told.told })
  expect(announce({ ...told, last: run({ error: 'Refused' }) }, run({ error: 'Refused' })).body).toBeNull()
})

it('names files so that every system takes them', () => {
  const save = { folder: '/x', format: 'xlsx' as const, replace: false }
  expect(fileNameFor({ ...base, save }, at('2026-12-24T09:05'))).toBe('Daily_ sales_EU 2026-12-24 0905.xlsx')
  expect(fileNameFor({ name: '../..', save: { ...save, format: 'csv', replace: true } }, 0)).toBe('_...csv'.replace('...', '.'))
})
