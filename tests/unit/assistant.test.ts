import { expect, it } from 'vitest'
import { describeRows, describeSchema, filterFrom, firstQuestions, instructionsTogether, joinReads, likelyTables, namesApart, question, readAnswer, sameService, urlProblem } from '../../src/shared/assistant'
import type { ResultSet, TableDetail } from '../../src/shared/types'

it('reads an answer while it is still being written', () => {
  expect(readAnswer('```sql\nSELECT 1;\n```\n\nOne row.')).toEqual([{ type: 'code', text: 'SELECT 1;' }, { type: 'text', text: 'One row.' }])
  expect(readAnswer('Here:\n```sql\nSELECT')).toEqual([{ type: 'text', text: 'Here:' }, { type: 'code', text: 'SELECT' }])
  expect(readAnswer('')).toEqual([])
})
it('keeps a key off networks where others can read it', () => {
  expect(urlProblem('https://ai.example.com/v1', true)).toBeNull()
  expect(urlProblem('http://127.0.0.1:11434/v1', true)).toBeNull()
  expect(urlProblem('http://ai.example.com/v1', true)).toContain('https')
  expect(urlProblem('http://127.0.0.1.example.com/v1', true)).toContain('https')
  expect(urlProblem('http://192.168.1.4:8000/v1', false)).toBeNull()
  expect(urlProblem('file:///etc/passwd', false)).toContain('https')
  expect(urlProblem('', false)).toContain('address')
  const other = { service: 'other', url: 'https://a.example/v1', model: 'x' } as const
  expect(sameService(other, { ...other, url: 'https://a.example/v1/', model: 'y' })).toBe(true)
  expect(sameService(other, { ...other, url: 'https://b.example/v1' })).toBe(false)
})
it('finds the tables that a question is about', () => {
  const all: Record<string, string[]> = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`misc${i}`, ['id']]))
  Object.assign(all, { customers: ['id', 'city'], orderItems: ['order_id', 'sku'], audit: ['id', 'customer_id'] })
  expect(likelyTables('Which customer ordered most items?', '', all)[0]).toBe('customers')
  expect(likelyTables('faster', 'select * from audit', all)).toEqual(['audit'])
  expect(likelyTables('order items', '', all)[0]).toBe('orderItems')
})
it('describes tables without any rows, and says what is left out', () => {
  const column = { type: 'int', kind: 'number', nullable: false, primaryKey: true, generated: false, comment: 'Made\nby the shop' }
  const detail = { schema: 'shop', name: 'orders', kind: 'table', columns: [{ ...column, name: 'id' }], indexes: [], foreignKeys: [{ name: 'fk', columns: ['customer'], refSchema: 'shop', refTable: 'customers', refColumns: ['id'] }], rowKey: ['id'] } as unknown as TableDetail
  const text = describeSchema({ orders: ['id'], customers: ['id', 'name'] }, [detail], 'mysql')
  expect(text).toContain('id int, key, never empty (Made by the shop)')
  expect(text).toContain('customer points at shop.customers (id)')
  expect(text).toContain('customers (id, name)')
  expect(text.match(/^orders/gm)).toBeNull()
  const many = Object.fromEntries(Array.from({ length: 9000 }, (_, i) => [`table_number_${i}`, ['id', 'name', 'created_at']]))
  expect(describeSchema(many, [], 'mysql')).toMatch(/\d+ more tables do not fit/)
})
it('leaves passwords out of the query it sends', () => {
  const text = question('Explain', "CREATE USER a IDENTIFIED BY 'hunter2'", 'Access denied', '', 'mysql')
  expect(text).not.toContain('hunter2')
  expect(text).toContain('Access denied')
})
it('takes the condition out of an answer', () => {
  expect(filterFrom("```sql\nWHERE total > 5\n  AND city = 'Pune';\n```")).toBe("total > 5 AND city = 'Pune'")
  expect(filterFrom('There is no such column.')).toBeNull()
})
it('sends the first rows only, and says that there are more', () => {
  const set = { columns: [{ name: 'n' }], rows: Array.from({ length: 150 }, (_, i) => [String(i)]), truncated: true } as unknown as ResultSet
  const text = describeRows(set)
  expect(text).toMatch(/^The first 100 rows of its result, which has more than 150/)
  expect(text).toContain('["99"]')
  expect(text).not.toContain('["100"]')
  expect(describeRows({ ...set, rows: [['1'], [null]], truncated: false })).toMatch(/^All 2 rows of its result:/)
})

it('makes up first questions from the tables there are', () => {
  const tables = [
    { name: 'log', columns: [{ name: 'line' }] },
    { name: 'orders', columns: [{ name: 'id' }, { name: 'status', type: 'text' }, { name: 'total', type: 'numeric' }, { name: 'placed_at', type: 'timestamp' }] },
    { name: 'shop_customers', columns: [{ name: 'id' }, { name: 'city' }] },
  ]
  expect(firstQuestions(tables, [{ table: 'orders', refTable: 'shop_customers' }])).toEqual(['How many orders were there each month?', 'Which 10 orders have the highest total?', 'Which shop customers have no orders?'])
  expect(firstQuestions(tables.slice(0, 1), [])).toEqual([])
})
it('tells several databases apart in one question', () => {
  expect(namesApart(['Shop', 'Shop', 'Leads', 'Shop'])).toEqual(['Shop', 'Shop (2)', 'Leads', 'Shop (3)'])
  const places = [
    { name: 'Shop', engine: 'postgres' as const, version: 'PostgreSQL 18', database: 'shop', schema: 'table orders' },
    { name: 'Visits', engine: 'mongodb' as const, version: 'MongoDB 8', database: 'web', schema: 'collection visits' },
    { name: 'Old shop', engine: 'postgres' as const, version: 'PostgreSQL 12', database: 'old', schema: 'table old_orders' },
  ]
  const text = instructionsTogether(places, false)
  expect(text).toContain('2. "Visits", MongoDB 8, in the database "web"')
  expect(text).toContain('For "Shop" and "Old shop": Write PostgreSQL SQL.')
  expect(text).toContain('<database name="Visits">\ncollection visits\n</database>')
  expect(text).not.toContain('other servers')
  expect(joinReads(places).input.properties.reads.items.properties.database.enum).toEqual(['Shop', 'Visits', 'Old shop'])
  expect(readAnswer('Here:\n```js database=2\ndb.visits.find()\n```\n```sql\nSELECT 1\n```')).toEqual([{ type: 'text', text: 'Here:' }, { type: 'code', text: 'db.visits.find()', place: 2 }, { type: 'code', text: 'SELECT 1' }])
})
