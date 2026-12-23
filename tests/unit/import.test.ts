import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { excelDate, isDateFormat, readWorkbook } from '../../src/core/xlsx'
import { fileRows, previewFile } from '../../src/main/importFile'
import { createTableSql } from '../../src/shared/ddl'
import { columnNames, TableGuess, hasHeader } from '../../src/shared/guess'
import { jsonRows } from '../../src/shared/jsonRows'
import type { Engine } from '../../src/shared/types'

const prices = join(import.meta.dirname, '../fixtures/prices.xlsx')

describe('Excel files', () => {
  // One file has its text in the cells, the other in a shared list, as Excel and LibreOffice write it.
  it.each([['prices.xlsx', null], ['prices-office.xlsx', '2']])('reads what the cells of %s show', async (file, sum) => {
    const book = readWorkbook(await readFile(join(import.meta.dirname, '../fixtures', file)))
    expect(book.sheets).toEqual(['Notes', 'Price list & more'])
    expect(book.rows(0)).toEqual([])
    const [head, first, second, third] = book.rows(1)
    expect(head).toEqual(['Code', 'Name', 'Price', 'Qty', 'Added', 'Seen at', 'Open', 'Active', 'Note', null, null])
    expect(first).toEqual(['007', 'Café "A" <1>', '0.3', '12345678901', '2026-02-28', '2026-02-28 13:45:30', '09:30:00', '1', 'two parts'])
    expect(second).toEqual(['008', null, '-3', '2', '1999-12-31', '2000-01-01 00:00:01', null, '0', 'line\nbreak', null, 'far'])
    expect(third).toEqual(['009', sum, '1e+21'])
  })

  it('knows dates from numbers', () => {
    expect([excelDate(1, false), excelDate(59, false), excelDate(61, false), excelDate(0, true), excelDate(0.5, false), excelDate(45000.25, false)])
      .toEqual(['1900-01-01', '1900-02-28', '1900-03-01', '00:00:00', '12:00:00', '2023-03-15 06:00:00'])
    expect([isDateFormat(14, undefined), isDateFormat(2, undefined), isDateFormat(164, '[$-409]d-mmm-yy;@'), isDateFormat(165, '[h]:mm'), isDateFormat(166, '#,##0.00 "USD"'), isDateFormat(167, '[Red]0.00'), isDateFormat(168, 'General')])
      .toEqual([true, false, true, true, false, false, false])
  })

  it('opens on the first sheet with rows, and refuses what it cannot read', async () => {
    expect(await previewFile(prices)).toMatchObject({ format: 'excel', sheet: 1, sheets: ['Notes', 'Price list & more'] })
    expect((await previewFile(prices, { sheet: 0 })).rows).toEqual([])
    const folder = await mkdtemp(join(tmpdir(), 'storelight-import-'))
    try {
      const old = join(folder, 'old.xls')
      await writeFile(old, Buffer.from('d0cf11e0a1b11ae1', 'hex'))
      await expect(previewFile(old)).rejects.toThrow(/old \.xls/)
      const cut = join(folder, 'cut.xlsx')
      await writeFile(cut, (await readFile(prices)).subarray(0, 3000))
      await expect(previewFile(cut)).rejects.toThrow(/damaged/)
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('gives the same rows twice', async () => {
    const read = fileRows({ path: prices, separator: ',', sheet: 1, header: true }, new AbortController().signal)
    for (let i = 0; i < 2; i++) {
      const rows = []
      for await (const batch of read()) rows.push(...batch)
      expect(rows.map((r) => r[0])).toEqual(['007', '008', '009'])
    }
  })
})

describe('JSON files', () => {
  it('keeps long numbers and nested values, and finds every column', () => {
    expect(jsonRows('[{"id": 12345678901234567890, "a": 1.10}, {"b": {"n": 12345678901234567891, "x": [1.50]}, "id": 2, "c": true, "a": null}]')).toEqual([
      ['id', 'a', 'b', 'c'], ['12345678901234567890', '1.10', null, null], ['2', null, '{"n":12345678901234567891,"x":[1.50]}', 'true'],
    ])
  })
  it('reads one object on each line, and a list inside an object', () => {
    expect(jsonRows('{"a":1}\n\n{"a":2}\n')).toEqual([['a'], ['1'], ['2']])
    expect(jsonRows('{"total": 1, "data": [{"a": "x"}]}')).toEqual([['a'], ['x']])
    expect(jsonRows('{"a": "only"}')).toEqual([['a'], ['only']])
  })
  it('explains what is wrong', () => {
    expect(() => jsonRows('[1, 2]')).toThrow(/list of objects/)
    expect(() => jsonRows('[]')).toThrow(/list of objects/)
    expect(() => jsonRows('{"a": ')).toThrow(/not valid JSON/)
  })
})

describe('a new table for a file', () => {
  const types = (engine: Engine, columns: Record<string, (string | null)[]>): string => {
    const names = Object.keys(columns)
    const guess = new TableGuess(names, engine)
    guess.add(Object.values(columns)[0]!.map((_, i) => names.map((n) => columns[n]![i] ?? null)))
    return createTableSql('s', guess.draft('t'), engine).join('\n').replace(/\s+/g, ' ')
  }
  it('chooses types from every value', () => {
    const sql = types('postgres', {
      whole: ['1', '-2'], zip: ['012', '34'], price: ['1.5', '20'], day: ['2026-01-31', null], notday: ['2026-02-31', '2026-01-01'], at: ['2026-01-31 10:00:00', '2026-01-31'],
      zoned: ['2026-01-31T10:00:00Z', null], ok: ['true', 'false'], doc: ['{"a":1}', '[]'], mixed: ['1', 'x'], none: [null, null],
    })
    for (const part of ['"whole" bigint', '"zip" text', '"price" numeric', '"day" date', '"notday" text', '"at" timestamp', '"zoned" timestamptz', '"ok" boolean', '"doc" jsonb', '"mixed" text', '"none" text']) expect(sql).toContain(part)
  })
  it('uses an id column as the key only when it can be one', () => {
    expect(types('mysql', { id: ['1', '2'], n: ['a', 'b'] })).toMatch(/`id` bigint NOT NULL.*PRIMARY KEY \(`id`\)/)
    expect(types('mysql', { id: ['1', '1'], n: ['a', 'b'] })).toMatch(/`row_id` bigint NOT NULL AUTO_INCREMENT.*`id` bigint/)
    expect(types('sqlite', { n: ['a', 'b'] })).toMatch(/"id" integer.*PRIMARY KEY/)
  })
  it('gives every column a usable name', () => {
    expect(columnNames(['A', 'a', null, ' x\n y ', ''])).toEqual(['A', 'a_2', 'column_3', 'x y', 'column_5'])
  })
})

describe('the first row of a file', () => {
  it.each([
    [[['name', 'price'], ['a', '1']], true],
    [[['region', '2024', '2025'], ['north', '4', '5']], true],
    [[['a', '1'], ['b', '2']], false],
    [[['2026-01-01', 'x'], ['2026-01-02', 'y']], false],
    [[['x', 'x'], ['1', '2']], false],
    [[['name', null, 'city'], ['a', 'b', 'c']], true],
    [[['email'], ['a@example.com'], ['bob@example.com']], true],
  ])('%j has names: %s', (rows, names) => { expect(hasHeader(rows)).toBe(names) })
})
