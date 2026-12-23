import { describe, expect, it } from 'vitest'
import { buildChart, niceTicks, suggestChart, timeTicks, type ChartConfig } from '../../src/shared/chart'
import type { ColumnKind, ResultColumn } from '../../src/shared/types'

const col = (name: string, kind: ColumnKind): ResultColumn => ({ name, kind, type: kind })
const config = (change: Partial<ChartConfig>): ChartConfig => ({ type: 'bar', x: 0, values: [1], split: null, combine: 'sum', ...change })

describe('charts', () => {
  const sales = [col('day', 'temporal'), col('order_id', 'number'), col('city', 'text'), col('total', 'number')]
  const rows = [['2026-01-02', '7', 'Lagos', '5'], ['2026-01-01', '8', 'Mumbai', '10.5'], ['2026-01-01', '9', 'Lagos', null], ['2026-01-01', '10', 'Mumbai', '2']]

  it('starts with a chart that fits the columns', () => {
    expect(suggestChart(sales, rows)).toEqual({ type: 'line', x: 0, values: [3], split: 2, combine: 'sum' })
    expect(suggestChart([col('city', 'text'), col('n', 'number')], [['a', '1'], ['b', '2']])).toEqual({ type: 'bar', x: 0, values: [1], split: null, combine: 'sum' })
    expect(suggestChart([col('month', 'text'), col('kind', 'text'), col('n', 'number')], [['2026-01', 'a', '1'], ['2026-01', 'b', '2'], ['2026-02', 'a', '3']])).toEqual({ type: 'line', x: 0, values: [2], split: 1, combine: 'sum' })
    expect(suggestChart([col('city', 'text')], [['a'], ['a']])).toMatchObject({ values: [], combine: 'count' })
    expect(suggestChart([col('id', 'number')], [])).toMatchObject({ x: 0 })
  })

  it('puts moments in order, adds up what shares one, and leaves gaps empty', () => {
    const data = buildChart(sales, rows, config({ type: 'line', values: [3], split: 2 }))
    expect(data).toMatchObject({ axis: 'time', title: 'Sum of total', points: [{ label: '2026-01-01' }, { label: '2026-01-02' }] })
    expect(data.series).toEqual([{ name: 'Lagos', values: [null, 5] }, { name: 'Mumbai', values: [12.5, null] }])
    expect(buildChart(sales, rows, config({ values: [3], split: 2, combine: 'average' })).series[1]).toEqual({ name: 'Mumbai', values: [6.25, null] })
    expect(buildChart(sales, rows, config({ values: [], combine: 'count' })).series).toEqual([{ name: 'Rows', values: [3, 1] }])
  })

  it('keeps the order of categories and names an empty one', () => {
    const data = buildChart([col('c', 'text'), col('n', 'number')], [['b', '-1'], [null, '2'], ['a', 'NaN']], config({}))
    expect(data.points.map((p) => p.label)).toEqual(['b', 'NULL', 'a'])
    expect(data.series).toEqual([{ name: 'n', values: [-1, 2, null] }])
    expect(data.title).toBe('n')
    expect(data.notes).toEqual(['1 value is not a number'])
  })

  it('never draws more colours than can be told apart', () => {
    const many = Array.from({ length: 12 }, (_, i) => ['x', String(i + 1), `g${i}`])
    const columns = [col('c', 'text'), col('n', 'number'), col('g', 'text')]
    const data = buildChart(columns, many, config({ split: 2 }))
    expect(data.series).toHaveLength(8)
    expect(data.series.at(-1)).toEqual({ name: 'Other', values: [1 + 2 + 3 + 4 + 5] })
    expect(buildChart(columns, many, config({ split: 2, combine: 'max' })).series).toHaveLength(7)
  })

  it('makes round ticks that cover the range', () => {
    expect(niceTicks(0, 97, 5)).toEqual([0, 20, 40, 60, 80, 100])
    expect(niceTicks(-0.3, 0.3, 3)).toEqual([-0.4, -0.2, 0, 0.2, 0.4])
    expect(niceTicks(5, 5, 4)).toEqual([0, 2, 4, 6])
    expect(niceTicks(0, 0, 4)[0]).toBe(0)
    expect(niceTicks(1e15, 1e15 + 3, 3).length).toBeLessThan(10)
    expect(timeTicks(Date.UTC(2026, 0, 1), Date.UTC(2026, 11, 1), 4).map((t) => t.label)).toEqual(['2026', 'Apr', 'Jul', 'Oct'])
    expect(timeTicks(Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 2), 4).map((t) => t.label)).toEqual(['1 Jan', '06:00', '12:00', '18:00', '2 Jan'])
  })
})
