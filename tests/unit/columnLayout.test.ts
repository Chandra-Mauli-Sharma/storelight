import { expect, it } from 'vitest'
import { arrange, arrangement, columnIds, MOST_LAYOUTS, moved, NO_LAYOUT, readLayouts, withLayout, type ColumnLayout } from '../../src/shared/columnLayout'

const ids = (...names: string[]) => columnIds(names.map((name) => ({ name })))

it('tells two columns of one name apart', () => {
  expect(new Set(ids('id', 'id', 'name', 'id')).size).toBe(4)
  expect(ids('id', 'name')).toEqual(['id', 'name'])
})

it('puts columns in the order that was chosen', () => {
  const from = arrangement(ids('a', 'b', 'c'), ['c', 'a', 'b'])
  expect(from).toEqual([2, 0, 1])
  expect(arrange(['1', '2', '3'], from)).toEqual(['3', '1', '2'])
  expect(arrangement(ids('a', 'b'), [])).toBeNull()
  expect(arrangement(ids('a', 'b'), ['a', 'b'])).toBeNull()
  const row = ['x']
  expect(arrange(row, null)).toBe(row)
})

it('keeps going when the table gains and loses columns', () => {
  // "b" is gone, "new" follows "a", and "first" is before everything.
  expect(arrange(['first', 'a', 'new', 'c'], arrangement(ids('first', 'a', 'new', 'c'), ['c', 'b', 'a']))).toEqual(['first', 'c', 'a', 'new'])
  expect(arrangement(ids('x', 'y'), ['a', 'a', 'b'])).toBeNull()
})

it('moves one to the place of another', () => {
  expect(moved(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a'])
  expect(moved(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b'])
})

it('keeps the newest layouts, and none for a table in its own order', () => {
  const one: ColumnLayout = { ...NO_LAYOUT, hidden: ['x'] }
  let all: [string, ColumnLayout][] = []
  for (let i = 0; i < MOST_LAYOUTS + 5; i++) all = withLayout(all, `t${i}`, one)
  expect(all).toHaveLength(MOST_LAYOUTS)
  expect(all[0]![0]).toBe(`t${MOST_LAYOUTS + 4}`)
  expect(withLayout(all, `t${MOST_LAYOUTS + 4}`, NO_LAYOUT)).toHaveLength(MOST_LAYOUTS - 1)
  expect(readLayouts(JSON.stringify(all))).toEqual(all)
  for (const bad of [null, '', '{', '{}', '[1,["a"],[2,{}]]']) expect(readLayouts(bad).every(([p, l]) => typeof p === 'string' && Array.isArray(l.order))).toBe(true)
})
