import { describe, expect, it } from 'vitest'
import { formatBlock, htmlTable, packBlock, plainText, unpackBlock, updateStatements, valueList } from '../../src/shared/copy'
import type { ResultColumn } from '../../src/shared/types'

const id: ResultColumn = { name: 'id', type: 'int', kind: 'number' }
const name: ResultColumn = { name: 'name', type: 'varchar', kind: 'text' }
const day: ResultColumn = { name: 'day', type: 'date', kind: 'temporal' }

describe('text', () => {
  it('gives one value as it is, and quotes a block as spreadsheets do', () => {
    expect(plainText({ columns: [name], rows: [['a\t"b"\nc']] }, false)).toBe('a\t"b"\nc')
    expect(plainText({ columns: [id, name], rows: [['1', 'a\t"b"'], ['2', null]] }, true)).toBe('id\tname\n1\t"a\t""b"""\n2\t')
    expect(plainText({ columns: [name], rows: [['x']] }, true)).toBe('name\nx')
  })
})

describe('table', () => {
  it('is left out for one value, and cannot be broken by one', () => {
    expect(htmlTable({ columns: [name], rows: [['x']] }, false)).toBeNull()
    const html = htmlTable({ columns: [name, id], rows: [['<b>&"\nz', '1'], [null, null]] }, true)!
    expect(html).toContain('<td>&lt;b&gt;&amp;&quot;<br style="mso-data-placement:same-cell">z</td>')
    expect(html).toContain('<th style="text-align:left">name</th>')
    expect(html).toContain('<td style="text-align:right">1</td>')
    expect(html).toContain('<tr><td></td>')
  })

  it('keeps a spreadsheet from changing what looks like something else', () => {
    const marked = (value: string, column: ResultColumn): boolean => htmlTable({ columns: [column], rows: [[value], [value]] }, false)!.includes('mso-number-format')
    for (const v of ['007', '+4915112345678', '1-2', '=1+1', '12345678901234567890', 'true', 'MARCH1', '1e5']) expect(marked(v, name), v).toBe(true)
    for (const v of ['Asha Rao', '', 'x'.repeat(300)]) expect(marked(v, name), v).toBe(false)
    expect(marked('9007199254740993', id)).toBe(true)
    for (const v of ['42', '-1.5', '0.00001', '1.5e10', '123456789012345']) expect(marked(v, id), v).toBe(false)
    expect(marked('2026-01-02', day)).toBe(false)
  })
})

it('keeps NULL apart from an empty text in its own format', () => {
  expect(unpackBlock(packBlock({ columns: [id, name], rows: [['1', null], ['2', '']] }))).toEqual([['1', null], ['2', '']])
  for (const bad of ['', '{}', '[]', '[[1]]', '[[]]', '["a"]']) expect(unpackBlock(bad), bad).toBeNull()
})

it('writes an update for each row, by its key', () => {
  const block = { columns: [id, name, day], rows: [['1', "O'Hara", null], ['2', 'Mei', '2026-01-02']] }
  const keys = [{ column: id, cells: ['1', '2'] }]
  expect(updateStatements(block, keys, { schema: 'public', name: 'people' }, 'postgres')).toBe(`UPDATE "public"."people" SET "name" = 'O''Hara', "day" = NULL WHERE "id" = 1;\nUPDATE "public"."people" SET "name" = 'Mei', "day" = '2026-01-02' WHERE "id" = 2;`)
  expect(updateStatements({ columns: [id], rows: [['1']] }, keys, { schema: '', name: 'people' }, 'sqlite')).toBe('')
})

it('lists the different values of a column in the language of the database', () => {
  expect(valueList(['b', null, "a'", 'b', undefined], name, 'postgres')).toEqual({ text: "('b', 'a''')", count: 2 })
  expect(valueList(['3', '1', '3'], id, 'mysql').text).toBe('(3, 1)')
  expect(valueList(['3', 'x'], id, 'elastic').text).toBe('[3, "x"]')
  expect(valueList(['a'], name, 'mongodb').text).toBe('["a"]')
  expect(valueList([null], name, 'mysql')).toEqual({ text: '()', count: 0 })
})

it('gives other formats without a table', () => {
  expect(formatBlock({ columns: [id], rows: [['1']] }, 'json', 'mysql', null)).toEqual({ text: '[\n  {"id": 1}\n]', html: null })
})
