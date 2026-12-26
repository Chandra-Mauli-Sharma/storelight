import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { extensionOf, formatter } from '../../src/shared/export'
import type { Cell, ResultColumn, TextFormat } from '../../src/shared/types'

const columns: ResultColumn[] = [{ name: 'id', type: 'int', kind: 'number' }, { name: 'a "b" <c>', type: 'text', kind: 'text' }, { name: 'more', type: 'json', kind: 'json' }]
const rows: Cell[][] = [['1', '<script>alert(1)</script> & "x"\r\n\u0001 é 😀', '{\n  "a": 1\n}'], ['2', null, null], ['12345678901234567890', '', '']]
const make = (format: TextFormat, table: { schema: string; name: string } | null = null): string => {
  const f = formatter(format, 'postgres', table)
  return f.open(columns) + f.rows(rows.slice(0, 1)) + f.rows(rows.slice(1)) + f.close()
}

it('writes one JSON object on each line', () => {
  const lines = make('jsonl').trimEnd().split('\n').map((l) => JSON.parse(l) as unknown)
  expect(lines).toEqual([
    { id: 1, 'a "b" <c>': '<script>alert(1)</script> & "x"\r\n\u0001 é 😀', more: { a: 1 } }, { id: 2, 'a "b" <c>': null, more: null }, { id: '12345678901234567890', 'a "b" <c>': '', more: '' },
  ])
  expect(extensionOf('jsonl')).toBe('jsonl')
})

it('writes a page in which nothing of the data can run', () => {
  const page = make('html', { schema: 'public', name: 'a<b' })
  expect(page).toContain('<title>a&lt;b</title>')
  expect(page).toContain('<th scope="col">a &quot;b&quot; &lt;c&gt;</th>')
  expect(page).toContain('<td>&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;x&quot;')
  expect(page).toContain('<td class="n">2</td><td><i>NULL</i></td>')
  expect(page).not.toContain('<script')
})

it.skipIf(process.platform === 'win32')('writes XML that another program reads back', () => {
  const read = 'import sys, json, xml.etree.ElementTree as t\nr = t.parse(sys.stdin.buffer).getroot()\nprint(json.dumps([r.get("table"), [[[f.get("name"), None if f.get("null") else (f.text or "")] for f in row] for row in r]]))'
  const [table, found] = JSON.parse(execFileSync('python3', ['-c', read], { input: make('xml', { schema: 's', name: 'R&D' }) }).toString()) as [string, [string, string | null][][]]
  expect(table).toBe('R&D')
  expect(found.map((r) => r.map((f) => f[0]))[0]).toEqual(columns.map((c) => c.name))
  // The one character that XML cannot hold is replaced.
  expect(found.map((r) => r.map((f) => f[1]))).toEqual(rows.map((r) => r.map((v) => (v as string | null)?.replace('\u0001', '\ufffd') ?? null)))
})
