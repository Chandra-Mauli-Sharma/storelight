import { expect, it } from 'vitest'
import { commentAt, queryFrom } from '../../src/shared/assistant'
import { summariseRows } from '../../src/shared/columnSummary'
import { changedCells } from '../../src/shared/watch'

it('marks what changed, and is not misled by a new row at the top', () => {
  expect([...changedCells([['1', 'a'], ['2', 'b']], [['1', 'a'], ['2', 'c']])]).toEqual(['1:1'])
  expect([...changedCells([['1', 'a'], ['2', 'b']], [['3', 'x'], ['1', 'a'], ['2', 'b']])]).toEqual(['0:0', '0:1'])
  // A single number, such as a count, is another value and not another row.
  expect([...changedCells([['950']], [['951']])]).toEqual(['0:0'])
  expect([...changedCells([['a', '1'], ['a', '2']], [['a', '1'], ['a', '3']])]).toEqual(['1:1'])
  expect(changedCells([['1', null]], [['1', null]]).size).toBe(0)
})

it('summarizes rows that are here already', () => {
  const rows = [['10', 'b'], ['9', 'b'], [null, 'a'], ['9', null]]
  expect(summariseRows(rows, 0, { name: 'n', type: 'int', kind: 'number' })).toMatchObject({ total: 4, empty: 1, different: 2, low: '9', high: '10', average: String(28 / 3), top: [{ value: '9', count: 2 }, { value: '10', count: 1 }] })
  expect(summariseRows(rows, 1, { name: 's', type: 'text', kind: 'text' })).toMatchObject({ low: null, average: null, different: 2 })
})

it('finds the comment that says what to write', () => {
  const text = 'SELECT 1;\n\n-- unpaid orders\n--   by customer\n\nSELECT 2'
  expect(commentAt(text, 'postgres', text.indexOf('by'))).toEqual({ from: 11, to: 44, words: 'unpaid orders by customer', old: '' })
  expect(commentAt(text, 'postgres', 3)).toBeNull()
  expect(commentAt('-- only paid ones\nSELECT *\nFROM t;\nSELECT 2', 'mysql', 5)).toMatchObject({ words: 'only paid ones', old: 'SELECT *\nFROM t' })
  expect(commentAt('SELECT 1;\n-- paid ones only\nSELECT 2', 'mysql', 12)).toMatchObject({ old: 'SELECT 2' })
  expect(commentAt('// people from Pune\n', 'mongodb', 4)).toMatchObject({ words: 'people from Pune', old: '' })
  expect(commentAt('-- ', 'mysql', 1)).toBeNull()
  expect(commentAt('# keys', 'redis', 1)).toBeNull()
  expect(queryFrom('Here:\n```sql\nSELECT 1;\n```')).toBe('SELECT 1')
  expect(queryFrom('No idea.')).toBeNull()
})

it('tells which rows came, changed and left, by their key', async () => {
  const { rowChanges } = await import('../../src/shared/watch')
  const columns = ['id', 'name', 'state']
  const before = [['1', 'Ada', 'new'], ['2', 'Lin', 'new'], ['3', 'Sam', null]]
  const after = [['4', 'Kim', 'new'], ['1', 'Ada', 'paid'], ['3', 'Sam', null]]
  expect(rowChanges(columns, ['id'], before, after)).toEqual([
    { kind: 'new', key: 'id 4', cells: [] },
    { kind: 'changed', key: 'id 1', cells: [{ column: 'state', before: 'new', after: 'paid' }] },
    { kind: 'left', key: 'id 2', cells: [] },
  ])
  expect(rowChanges(columns, ['id'], before, before)).toEqual([])
  // Without a key nothing can be told, and a hidden value is never written out.
  expect(rowChanges(columns, [], before, after)).toEqual([])
  expect(rowChanges(columns, ['id'], before, after, (_r, c) => c === 2)[1]!.cells).toEqual([{ column: 'state', before: 'hidden', after: 'hidden' }])
  expect(rowChanges(columns, ['id', 'name'], [['1', 'Ada', 'x']], [['1', 'Ada', 'y']])[0]!.key).toBe('id 1, name Ada')
})
