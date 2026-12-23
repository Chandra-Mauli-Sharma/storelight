import { expect, it } from 'vitest'
import { summarise } from '../../src/shared/summary'
import type { ResultColumn } from '../../src/shared/types'

const number = { name: 'n', kind: 'number' } as ResultColumn
const text = { name: 't', kind: 'text' } as ResultColumn

it('adds up the numbers that are selected, and counts the rest', () => {
  expect(summarise([number], [['1.5'], ['2'], [null], ['4']])).toBe('3 values, sum 7.5, average 2.5, 1.5 to 4')
  expect(summarise([number, text], [['1', 'a'], ['1200', null]])).toBe('3 values, sum 1,201, average 600.5, 1 to 1,200')
  expect(summarise([text], [['1'], ['2']])).toBe('2 values')
  expect(summarise([number], [['0.1'], ['0.2']])).toBe('2 values, sum 0.3, average 0.15, 0.1 to 0.2')
})
it('leaves the sum out when it could not be exact', () => {
  expect(summarise([number], [['9007199254740993'], ['1']])).toBe('2 values')
  expect(summarise([number], [['9007199254740000'], ['9007199254740000']])).toBe('2 values')
  expect(summarise([number], [['NaN'], ['1'], [undefined as never]])).toBe('2 values')
})
