import { describe, expect, it } from 'vitest'
import { compareRows, compareTimes, fasterIdeas, fasterQuestion, type Timing, raceOf, winnerOf } from '../../src/shared/speedup'

const say = (...ideas: unknown[]): string => `Here:\n\`\`\`json\n${JSON.stringify(ideas)}\n\`\`\``
const timing = (more: Partial<Timing> = {}): Timing => ({ ms: 10, rows: 2, truncated: false, digest: 'a', ...more })

describe('faster ways', () => {
  it('writes the SQL of an index itself', () => {
    const index = { kind: 'index', title: 'Index', why: 'w', table: 'sales.orders', columns: ['a`b; DROP', 'c'], sql: 'DROP TABLE x' }
    expect(fasterIdeas(say(index), 'mysql', 'shop', true)).toEqual([{ kind: 'index', title: 'Index', why: 'w', sql: 'CREATE INDEX `orders_a``b; DROP_c_idx` ON `sales`.`orders` (`a``b; DROP`, `c`);', undo: 'DROP INDEX `orders_a``b; DROP_c_idx` ON `sales`.`orders`;' }])
    expect(fasterIdeas(say({ ...index, table: 'orders', columns: ['a'] }), 'postgres', 'public', true)[0]).toMatchObject({ sql: 'CREATE INDEX CONCURRENTLY "orders_a_idx" ON "public"."orders" ("a");', undo: 'DROP INDEX CONCURRENTLY "public"."orders_a_idx";' })
    expect(fasterIdeas(say({ ...index, schema: 'app', table: 'app.orders', columns: ['a'] }), 'mssql', 'dbo', true)[0]!.sql).toBe('CREATE INDEX [orders_a_idx] ON [app].[orders] ([a]);')
    expect(fasterIdeas(say(index), 'clickhouse', 'web', false)).toEqual([])
  })
  it('keeps only rewrites that read', () => {
    const rewrite = (sql: unknown) => ({ kind: 'rewrite', title: 't', why: '', sql })
    expect(fasterIdeas(say(rewrite('SELECT 1;'), rewrite('SELECT 1; SELECT 2'), rewrite('DELETE FROM t'), rewrite(5), null, 'x', { kind: 'magic', title: 't', sql: 'SELECT 1' }), 'mysql', 'shop', true).map((i) => i.sql)).toEqual(['SELECT 1'])
    expect(fasterIdeas('It is fast [really].', 'mysql', 'shop', true)).toEqual([])
    expect(fasterQuestion(false, 12.3)).not.toContain('index')
    expect(fasterQuestion(true, null)).toContain('longer than')
  })
  it('compares times and rows', () => {
    expect(compareTimes(1000, 10)).toEqual({ speed: 'faster', text: '100 times faster' })
    expect(compareTimes(100, 250)).toEqual({ speed: 'slower', text: '2.5 times slower' })
    expect(compareTimes(0.9, 0.1).speed).toBe('same')
    expect(compareTimes(100, 110).speed).toBe('same')
    expect(compareTimes(null, 5).speed).toBe('faster')
    expect(compareRows(timing(), timing()).good).toBe(true)
    expect(compareRows(timing(), timing({ digest: 'b' })).good).toBe(false)
    expect(compareRows(timing({ truncated: true }), timing({ truncated: true })).good).toBeNull()
    expect(compareRows(timing({ truncated: true }), timing()).good).toBe(false)
    expect(compareRows(null, timing()).good).toBeNull()
  })
})

it('takes the middle run after the first one, and says when a difference may be chance', () => {
  expect(raceOf([])).toBeNull()
  expect(raceOf([90, 10, 12, 11])).toEqual({ ms: 11, low: 10, high: 12, first: 90 })
  expect(raceOf([4, 6])).toMatchObject({ ms: 5 })
  const race = (ms: number, low: number, high: number) => ({ ms, low, high, first: ms })
  expect(winnerOf(race(100, 90, 110), race(10, 9, 11))).toEqual({ winner: 'b', text: '10 times faster', sure: true })
  expect(winnerOf(race(10, 9, 60), race(50, 20, 90))).toEqual({ winner: 'a', text: '5.0 times faster', sure: false })
  expect(winnerOf(race(10, 9, 11), race(10.4, 9, 11)).winner).toBeNull()
})
