import { expect, it } from 'vitest'
import type { ResultColumn } from '../../src/shared/types'
import { breakdownsFrom, byTelling, conclusion, percent, pointsOf, signed, weigh, type Weighed } from '../../src/shared/whyChange'

const col = (name: string, kind: ResultColumn['kind']): ResultColumn => ({ name, kind, type: kind }) as ResultColumn
const three = [col('part', 'text'), col('before', 'number'), col('after', 'number')]
const of = (by: string, rows: [string | null, string | null, string | null][], known: { before: number; after: number } | null = null, cut = false): Weighed => {
  const w = weigh(by, three, rows, known, cut)
  if (typeof w === 'string') throw new Error(w)
  return w
}

it('finds the points of a result', () => {
  const rows = [['2026-01', '7', '10'], ['2026-02', '8', '12.5'], ['2026-03', '9', null]]
  expect(pointsOf([col('month', 'text'), col('shop_id', 'number'), col('sales', 'number')], rows)).toEqual({ at: 0, value: 2, list: [{ label: '2026-01', value: 10 }, { label: '2026-02', value: 12.5 }] })
  expect(pointsOf([col('year', 'number'), col('sales', 'number')], [['2025', '1'], ['2026', '2']])).toMatchObject({ at: 0, value: 1 })
  expect(pointsOf([col('sales', 'number')], [['1'], ['2']])).toBeNull()
  expect(pointsOf([col('month', 'text'), col('sales', 'number')], [['a', '1'], ['a', '2']])).toBeNull()
})
it('reads only queries that read', () => {
  const answer = 'Here:\n```json\n[{"by":"city","sql":"SELECT 1, 2, 3;"},{"by":"x","sql":"DROP TABLE a"},{"by":"y","sql":"SELECT 1; SELECT 2"},{"by":4},null]\n```'
  expect(breakdownsFrom(answer, 'postgres')).toEqual([{ by: 'city', sql: 'SELECT 1, 2, 3' }])
  expect(breakdownsFrom('It cannot be split.', 'postgres')).toEqual([])
})
it('puts the split first that tells most, and says when the parts do not add up', () => {
  const total = { before: 100, after: 60 }
  const even = of('day', [['a', '50', '30'], ['b', '50', '30']], total)
  const city = of('city', [['Pune', '40', '2'], ['Kochi', '30', '29'], ['Goa', '30', '29']], total)
  const off = of('visits', [['Pune', '400', '2'], ['Goa', '1', '1']], total)
  expect([even, off, city].sort(byTelling).map((w) => w.by)).toEqual(['city', 'day', 'visits'])
  expect([even.whole, off.whole, of('city', [['Pune', '100', '60']], total, true).whole]).toEqual([true, false, false])
  expect(conclusion(total, city)).toBe('Most of it comes from “Pune”: −38 of −40, or 95%.')
  expect(conclusion(total, even)).toBe('Everything fell by about the same rate. No part of day stands out.')
  expect(conclusion(total, off)).toBe('')
})
it('handles parts that go against each other, and a number that stays', () => {
  const w = of('city', [['Pune', '10', '40'], ['Goa', '40', '20'], [null, null, '0']])
  expect(w.parts.at(-1)).toEqual({ name: 'NULL', before: 0, after: 0 })
  expect(conclusion({ before: 50, after: 60 }, w)).toBe('“Pune” changed by +30, which is more than the whole change of +10. Other parts of city went the other way.')
  expect(conclusion({ before: 50, after: 50 }, of('city', [['Pune', '10', '40'], ['Goa', '40', '10']]))).toMatch(/^The number is the same, but/)
  expect(weigh('x', three.slice(1), [], null)).toMatch(/name and two numbers/)
  expect(weigh('x', three, [['a', 'b', '1']], null)).toMatch(/name and two numbers/)
  expect([percent({ before: 0, after: 5 }), percent({ before: 3, after: 4 }), signed(-1234.5)]).toEqual([null, '+33.3%', '−1,235'])
})
