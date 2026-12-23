import { writeFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { readWorkbook } from '../../src/core/xlsx'
import { excelDate, SHEET_ROWS, SheetWriter } from '../../src/core/xlsxWrite'
import { formatter } from '../../src/shared/export'
import type { ResultColumn } from '../../src/shared/types'

const columns: ResultColumn[] = [
  { name: 'id', type: 'bigint', kind: 'number' }, { name: 'a & <b>', type: 'text', kind: 'text' }, { name: 'at', type: 'datetime', kind: 'temporal' }, { name: 'ok', type: 'bool', kind: 'boolean' },
]
const rows = [
  ['1', 'plain', '2026-01-02', 'true'], ['-2.50', ' <tag> & "q" \n _x0041_ \u0001 😀 ', '2026-01-02 03:04:05', 'false'],
  ['9223372036854775807', '', '2026-01-02 03:04:05+05:30', null], [null, '=1+1', '0000-00-00', 'true'],
]

it('writes an Excel file that reads back the same', () => {
  const sheet = new SheetWriter()
  const file = Buffer.concat([sheet.open(columns), sheet.rows(rows.slice(0, 1)), sheet.rows([]), sheet.rows(rows.slice(1)), sheet.close()])
  if (process.env['SHEET']) writeFileSync(process.env['SHEET'], file)
  const back = readWorkbook(file)
  expect(back.sheets).toEqual(['Data'])
  expect(back.rows(0)).toEqual([
    columns.map((c) => c.name), ['1', 'plain', '2026-01-02', '1'], ['-2.5', ' <tag> & "q" \n _x0041_ \u0001 😀 ', '2026-01-02 03:04:05', '0'],
    ['9223372036854775807', '', '2026-01-02 03:04:05+05:30'], [null, '=1+1', '0000-00-00', '1'],
  ])
  expect(sheet.shortened).toBe(0)
})

it('says what does not fit in Excel', () => {
  const sheet = new SheetWriter()
  sheet.open(columns.slice(1, 2))
  sheet.rows([['x'.repeat(40_000)], [{ preview: 'y', bytes: 9_000_000 }]])
  expect(sheet.shortened).toBe(2)
  expect(() => sheet.rows(Array.from({ length: SHEET_ROWS }, () => ['a']))).toThrow('CSV')
})

it('makes a date only of what Excel can hold', () => {
  expect(excelDate('1900-03-01')).toEqual({ days: 61, time: false })
  expect(excelDate('2026-01-02 12:00:00.000000')).toEqual({ days: 46024.5, time: true })
  for (const odd of ['1900-01-01', '2026-02-30', '2026-01-02 03:04:05.123456', '03:04', '2026-01-02T03:04:05Z']) expect(excelDate(odd)).toBeNull()
})

it('writes a Markdown table', () => {
  const out = formatter('markdown', 'mysql', null)
  expect(out.open(columns.slice(0, 2)) + out.rows([['1', 'a|b\\\nc'], [null, '']]) + out.close()).toBe('| id | a & <b> |\n| ---: | --- |\n| 1 | a\\|b\\\\<br>c |\n| NULL |  |\n')
})
