import { expect, it } from 'vitest'
import { compareResults, suggestKey } from '../../src/shared/compareResults'
import { buildPivot, suggestPivot } from '../../src/shared/pivot'
import type { Cell, ColumnKind, ResultColumn } from '../../src/shared/types'

const col = (name: string, kind: ColumnKind = 'text', type = ''): ResultColumn => ({ name, kind, type })
const columns = [col('id', 'number'), col('city'), col('status'), col('at', 'temporal'), col('total', 'number')]
const rows: Cell[][] = [
  ['1', 'Pune', 'paid', '2026-01-05 10:00:00', '0.10'], ['2', 'Pune', 'new', '2026-01-09 10:00:00', '0.20'], ['3', 'Lagos', 'paid', '2026-02-01 00:00:00', '12345678901234567890.05'],
  ['4', 'Lagos', 'paid', '2026-02-02 00:00:00', '-1'], ['5', null, 'paid', '2026-02-02 00:00:00', null], ['6', 'Pune', 'paid', '2026-01-05 10:00:00', '0.20'],
]

it('groups rows and adds them up without rounding', () => {
  const t = buildPivot(columns, rows, { rows: [1], across: 2, value: 4, combine: 'sum', period: 'month' })
  expect(t.columns.map((c) => c.name)).toEqual(['city', 'new', 'paid', 'Total'])
  expect(t.rows).toEqual([['Lagos', null, '12345678901234567889.05', '12345678901234567889.05'], ['Pune', '0.20', '0.30', '0.50'], [null, null, null, null]])
  expect(t.total).toEqual(['Total', '0.20', '12345678901234567889.35', '12345678901234567889.55'])
})
it('counts, averages and cuts dates', () => {
  expect(buildPivot(columns, rows, { rows: [3], across: null, value: null, combine: 'count', period: 'month' })).toMatchObject({ rows: [['2026-01', '3'], ['2026-02', '3']], total: ['Total', '6'] })
  expect(buildPivot(columns, rows.slice(0, 2).concat([rows[5]!]), { rows: [1], across: null, value: 4, combine: 'average', period: 'month' }).rows).toEqual([['Pune', '0.16666667']])
  expect(buildPivot(columns, rows, { rows: [1, 2], across: null, value: 4, combine: 'min', period: 'year' }).rows).toEqual([['Lagos', 'paid', '-1.00'], ['Pune', 'new', '0.20'], ['Pune', 'paid', '0.10'], [null, 'paid', null]])
  expect(buildPivot([col('a'), col('b')], [['x', 'one'], ['x', '2']], { rows: [0], across: null, value: 1, combine: 'max', period: 'year' })).toMatchObject({ rows: [['x', '2']], notes: ['1 value is not a number'] })
  expect(buildPivot([col('a', 'number'), col('b', 'number')], [['1', '1.5e3'], ['1', '100']], { rows: [0], across: null, value: 1, combine: 'average', period: 'year' }).rows).toEqual([['1', '800']])
})
it('hides that floating point numbers are only close', () => {
  const some: Cell[][] = [['a', '33.599999999999994'], ['a', '11.2'], ['b', '6'], ['b', '-0.1'], ['c', '100000000000000000000']]
  const c = [col('k'), col('v', 'number')]
  const config = { rows: [0], across: null, value: 1, combine: 'sum' as const, period: 'exact' as const }
  expect(buildPivot(c, some.slice(0, 4), config, true)).toMatchObject({ rows: [['a', '44.8'], ['b', '5.9']], total: ['Total', '50.7'] })
  expect(buildPivot(c, some.slice(0, 4), config).rows[0]).toEqual(['a', '44.799999999999994'])
  expect(buildPivot([c[0]!, col('v', 'number', 'double precision')], some.slice(0, 3), config).rows).toEqual([['a', '44.8'], ['b', '6.0']])
  expect(buildPivot(c, some, config, true).rows[2]).toEqual(['c', '100000000000000000000.0'])
})
it('limits what goes across and suggests a start', () => {
  const many = Array.from({ length: 150 }, (_, i): Cell[] => ['a', String(i), '1'])
  const t = buildPivot([col('a'), col('b', 'number'), col('n', 'number')], many, { rows: [0], across: 1, value: 2, combine: 'sum', period: 'exact' })
  expect([t.columns.length, t.rows[0]!.at(-1), t.columns[11]!.name, t.notes.length]).toEqual([102, '150', '10', 1])
  expect(suggestPivot(columns, rows)).toEqual({ rows: [1], across: 2, value: 4, combine: 'sum', period: 'month' })
  expect(suggestPivot([col('id', 'number')], [['1']])).toMatchObject({ rows: [0], across: null, value: null, combine: 'count' })
})

const kinds = (d: ReturnType<typeof compareResults>): unknown[] => d.rows.map((r) => [r.kind, (r.now ?? r.before)![0], r.changed])
it('compares two results by a key', () => {
  const now = { columns: [col('ID', 'number'), col('name'), col('price', 'number'), col('extra')], rows: [['1', 'a', '1.50', 'x'], ['3', 'c', '2', 'x'], ['4', 'new', null, 'x']] as Cell[][] }
  const before = { columns: [col('price', 'number'), col('id', 'number'), col('name'), col('old')], rows: [['1.5', '1', 'a', ''], ['9', '2', 'b', ''], ['3', '3', 'c', '']] as Cell[][] }
  expect(suggestKey(now, before)).toEqual([0])
  const d = compareResults(now, before, [0])
  expect(kinds(d)).toEqual([['same', '1', []], ['different', '3', [2]], ['new', '4', []], ['gone', '2', []]])
  expect(d.counts).toEqual({ new: 1, gone: 1, different: 1, same: 1 })
  expect([d.onlyNow, d.onlyBefore]).toEqual([['extra'], ['old']])
})
it('compares without a key, and with repeated rows', () => {
  const c = [col('a'), col('b')]
  const now = { columns: c, rows: [['x', '1'], ['x', '1'], ['y', '1']] as Cell[][] }
  const before = { columns: c, rows: [['x', '1'], ['y', '2']] as Cell[][] }
  expect(suggestKey(now, before)).toEqual([])
  expect(compareResults(now, before, []).counts).toEqual({ same: 1, new: 2, gone: 1, different: 0 })
  expect(suggestKey({ columns: c, rows: [['x', '1'], ['x', '2']] }, { columns: c, rows: [['x', '1'], ['y', '1']] })).toEqual([0, 1])
})
