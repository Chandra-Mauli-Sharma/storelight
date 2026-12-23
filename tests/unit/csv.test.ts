import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fileRows, previewFile } from '../../src/main/importFile'
import { CsvReader, guessSeparator, matchColumns, readCsv } from '../../src/shared/csv'
import { chunkRows } from '../../src/shared/rows'

const TEXT = 'id,name,note\r\n1,"Rao, ""Asha""",\r\n2,,""\r\n\r\n3,"two\nlines",x'
const ROWS = [['id', 'name', 'note'], ['1', 'Rao, "Asha"', null], ['2', null, ''], ['3', 'two\nlines', 'x']]

describe('CSV', () => {
  it('reads quotes, line breaks, NULL and empty text', () => expect(readCsv(TEXT, ',')).toEqual(ROWS))

  it('gives the same rows however the text is cut', () => {
    for (let size = 1; size < 12; size++) {
      const reader = new CsvReader(',')
      const rows = []
      for (let i = 0; i < TEXT.length; i += size) rows.push(...reader.push(TEXT.slice(i, i + size)))
      expect([...rows, ...reader.end()]).toEqual(ROWS)
    }
  })

  it('keeps a quote inside plain text and refuses an open one', () => {
    expect(readCsv('5" nail,x', ',')).toEqual([['5" nail', 'x']])
    expect(() => readCsv('"open', ',')).toThrow(/closing quote/)
  })

  it('guesses the separator', () => {
    expect(guessSeparator('a;b;c\n1,5;2;3\n')).toBe(';')
    expect(guessSeparator('a\tb\n1\t2\n')).toBe('\t')
    expect(guessSeparator('only\none\n')).toBe(',')
  })

  it('matches names loosely and uses each column once', () => {
    expect(matchColumns(['Customer ID', 'name', 'NAME', 'other'], ['id', 'customer_id', 'name'])).toEqual(['customer_id', 'name', null, null])
  })

  it('splits large batches', () => {
    expect([...chunkRows([['aaaa'], ['bbbb'], ['c']], 2, 100)].map((c) => c.length)).toEqual([2, 1])
    expect([...chunkRows([['aaaa'], ['bbbb'], ['c']], 9, 5)].map((c) => c.length)).toEqual([1, 2])
  })

  it('streams a file, skips the header and byte order mark, and refuses other encodings', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'csv-'))
    const all = async (path: string, header: boolean) => {
      const rows = []
      for await (const batch of fileRows({ path, separator: ',', sheet: 0, header }, new AbortController().signal)()) rows.push(...batch)
      return rows
    }
    try {
      const good = join(folder, 'good.csv')
      // Long enough for a two-byte character to fall across pieces.
      const names = Array.from({ length: 60_000 }, (_, i) => `${i},é${i}`)
      await writeFile(good, `\uFEFFid,name\n${names.join('\n')}`)
      const rows = await all(good, true)
      expect(rows).toHaveLength(60_000)
      expect(rows.every((r, i) => r[0] === String(i) && r[1] === `é${i}`)).toBe(true)
      expect((await previewFile(good)).rows[0]).toEqual(['id', 'name'])
      const small = join(folder, 'small.csv')
      await writeFile(small, 'a,b\n1,2')
      expect((await previewFile(small)).rows).toEqual([['a', 'b'], ['1', '2']])
      const bad = join(folder, 'latin.csv')
      await writeFile(bad, Buffer.from('id,name\n1,Jos\xe9\n', 'latin1'))
      await expect(all(bad, true)).rejects.toThrow(/UTF-8/)
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })
})
