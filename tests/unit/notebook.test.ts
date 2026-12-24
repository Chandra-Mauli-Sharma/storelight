import { expect, it } from 'vitest'
import { blocksOf, fromMarkdown, toMarkdown, type Notebook } from '../../src/shared/notebook'
import type { ResultSet } from '../../src/shared/types'

const cells = (text: string, engine: Parameters<typeof fromMarkdown>[1] = 'postgres') => { const r = fromMarkdown(text, engine); return { name: r.name, cells: r.cells.map((c) => [c.kind, c.text]) } }

it('reads Markdown as text and queries', () => {
  expect(cells('# Sales\n\nLook at **months**.\n\n```sql\nSELECT 1;\n\nSELECT 2\n```\nThen:\r\n```PostgreSQL\nSELECT 3\n```\n')).toEqual({
    name: 'Sales', cells: [['text', 'Look at **months**.'], ['query', 'SELECT 1;\n\nSELECT 2'], ['text', 'Then:'], ['query', 'SELECT 3']],
  })
  // Other code stays part of the text, also when it shows a query.
  expect(cells('Run:\n```bash\npsql\n```\n````\n```sql\nSELECT 1\n```\n````')).toEqual({ name: null, cells: [['text', 'Run:\n```bash\npsql\n```\n````\n```sql\nSELECT 1\n```\n````']] })
  expect(cells('```js\ndb.a.find({})\n```')).toEqual({ name: null, cells: [['text', '```js\ndb.a.find({})\n```']] })
  expect(cells('```js\ndb.a.find({})\n```', 'mongodb').cells).toEqual([['query', 'db.a.find({})']])
  // An answer that was cut off.
  expect(cells('```sql\nSELECT 1').cells).toEqual([['query', 'SELECT 1']])
  expect(cells('')).toEqual({ name: null, cells: [] })
})

it('writes Markdown that reads back as the same notebook', () => {
  const book: Notebook = { id: 'n', name: 'Sales | 2026', connectionId: 'c', database: '', cells: [
    { id: 'a', kind: 'text', text: '## Why\n\n- one\n- two' }, { id: 'b', kind: 'query', text: "SELECT '```' AS a" }, { id: 'c', kind: 'query', text: '  ' }, { id: 'd', kind: 'text', text: 'End' },
  ] }
  const text = toMarkdown(book, 'mysql', new Map())
  expect(cells(text)).toEqual({ name: 'Sales | 2026', cells: [['text', '## Why\n\n- one\n- two'], ['query', "SELECT '```' AS a"], ['text', 'End']] })
  const set = { columns: [{ name: 'n', type: 'int', kind: 'number' }, { name: 'who', type: 'text', kind: 'text' }], rows: [['1', 'a|b'], ['2', null]], truncated: true } as unknown as ResultSet
  expect(toMarkdown(book, 'mysql', new Map([['b', [set]]]))).toContain('| n | who |\n| ---: | --- |\n| 1 | a\\|b |\n| 2 | NULL |\n\n*Only the first 2 rows*')
})

it('shows the Markdown that notes use', () => {
  expect(blocksOf('# A\ntext\nmore\n\n- one\n  goes on\n- two\n\n1. first\n2) second\n\n> said\n> twice\n---\n```\nx\n\ny\n```\n#### deep ##')).toEqual([
    { type: 'heading', level: 1, text: 'A' }, { type: 'text', text: 'text\nmore' }, { type: 'list', ordered: false, items: ['one\ngoes on', 'two'] }, { type: 'list', ordered: true, items: ['first', 'second'] },
    { type: 'quote', text: 'said\ntwice' }, { type: 'line' }, { type: 'code', text: 'x\n\ny' }, { type: 'heading', level: 3, text: 'deep' },
  ])
})
