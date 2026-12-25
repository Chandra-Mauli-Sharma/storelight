import { expect, it } from 'vitest'
import { asNews } from '../../src/shared/compare'
import { codeLines } from '../../src/shared/routines'

it('finds the lines of some SQL that hold the words', () => {
  const sql = 'CREATE VIEW v AS\nSELECT order_id, o.total\nFROM orders o -- (Total)'
  expect(codeLines(sql, 'TOTAL', false)).toEqual([{ line: 2, text: 'SELECT order_id, o.total' }, { line: 3, text: 'FROM orders o -- (Total)' }])
  expect(codeLines(sql, 'order', false).map((l) => l.line)).toEqual([2, 3])
  expect(codeLines(sql, 'order', true)).toEqual([])
  expect(codeLines(sql, '(total)', true).map((l) => l.line)).toEqual([3])
  expect(codeLines(sql, ' ', false)).toEqual([])
  expect(codeLines(`${'a, '.repeat(200)}needle${', b'.repeat(200)}`, 'needle', true)[0]!.text).toMatch(/^…a?,? .*needle/)
})

it('reads the notes of a comparison as news', () => {
  expect(['Column a is missing', 'Value x is extra, and PostgreSQL cannot remove it', 'Index is missing differs'].map(asNews)).toEqual(['Column a is new', 'Value x is gone, and PostgreSQL cannot remove it', 'Index is missing differs'])
})
