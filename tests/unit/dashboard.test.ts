import { expect, it } from 'vitest'
import { chartOf, crossed, filled, filtersOf, grouped, ideasFrom, mainValue, moveCard, numberOf, suggestShow, type Dashboard, type DashboardCard } from '../../src/shared/dashboard'
import { judge, splitStatements } from '../../src/shared/sql'
import type { ResultColumn } from '../../src/shared/types'

const text: ResultColumn = { name: 'city', type: 'varchar', kind: 'text' }
const number: ResultColumn = { name: 'total', type: 'int', kind: 'number' }
const card = (id: string): DashboardCard => ({ id, title: id, connectionId: 'c', database: '', sql: 'SELECT 1', show: 'chart', width: 'half' })

it('groups the digits of a number and loses none of them', () => {
  expect(['950', '3320000', '-1234.50', '12345678901234567890123', '0.333333333', '1000.0000', '1e30', 'NaN'].map(grouped))
    .toEqual(['950', '3,320,000', '-1,234.50', '12,345,678,901,234,567,890,123', '0.3333', '1,000', '1e30', 'NaN'])
})

it('finds the value to show large', () => {
  expect(mainValue([text, number], [['Pune', '1200']])).toEqual({ name: 'total', text: '1,200' })
  expect(mainValue([text], [['Pune']])).toEqual({ name: 'city', text: 'Pune' })
  expect(mainValue([number], [[null]])).toEqual({ name: 'total', text: null })
  expect(mainValue([number], [])).toBeNull()
})

it('suggests how to show a result', () => {
  expect(suggestShow([number], [['1']])).toBe('number')
  expect(suggestShow([text, number], [['a', '1'], ['b', '2']])).toBe('chart')
  expect(suggestShow([text], [['a'], ['b']])).toBe('table')
  expect(suggestShow([{ ...number, name: 'customer_id' }, text], [['1', 'a'], ['2', 'b']])).toBe('table')
  expect(suggestShow([{ ...number, name: 'paid' }, text], [['1', 'a'], ['2', 'b']])).toBe('chart')
})

it('makes a new chart when the query returns other columns than before', () => {
  const rows = [['a', '1'], ['b', '2']]
  const config = { ...chartOf(card('x'), [text, number], rows), type: 'line' as const }
  const kept = { ...card('x'), chart: { config, columns: ['city', 'total'] } }
  expect(chartOf(kept, [text, number], rows)).toBe(config)
  expect(chartOf(kept, [text, { ...number, name: 'other' }], rows)).not.toBe(config)
})

it('moves a card to the place of another', () => {
  const ids = (from: string, to: string): string => moveCard(['a', 'b', 'c'].map(card), from, to).map((c) => c.id).join('')
  expect([ids('a', 'c'), ids('c', 'a'), ids('b', 'b'), ids('b', '')]).toEqual(['bca', 'cab', 'abc', 'abc'])
})

it('knows what a card may run in every kind of database', () => {
  const allowed = (sql: string, engine: Parameters<typeof judge>[1]): boolean => splitStatements(sql, engine).length === 1 && judge(sql, engine).effect === 'read'
  expect(allowed('SELECT count(*) FROM orders', 'postgres')).toBe(true)
  expect(allowed('db.orders.find({ total: 1 })', 'mongodb')).toBe(true)
  expect(allowed('HGETALL user:1', 'redis')).toBe(true)
  expect(allowed('SELECT 1; DROP TABLE orders', 'mysql')).toBe(false)
  expect(allowed('DELETE FROM orders', 'mysql')).toBe(false)
  expect(allowed('db.orders.deleteMany({})', 'mongodb')).toBe(false)
  expect(allowed('DEL user:1', 'redis')).toBe(false)
})

it('reads the cards in an answer, and leaves out what is not one', () => {
  const list = [{ title: ' Orders ', show: 'number', sql: 'SELECT count(*) FROM orders;\n' }, { title: 'No query', show: 'chart' }, { title: 'Newest', show: 'map', sql: 'SELECT 1' }, null, 'x']
  const cards = [{ title: 'Orders', show: 'number', sql: 'SELECT count(*) FROM orders' }, { title: 'Newest', show: 'table', sql: 'SELECT 1' }]
  expect(ideasFrom(`Here they are:\n\`\`\`json\n${JSON.stringify(list, null, 2)}\n\`\`\`\nEnjoy.`)).toEqual(cards)
  expect(ideasFrom(JSON.stringify(list))).toEqual(cards)
  // Some models wrap the list in an object.
  expect(ideasFrom(JSON.stringify({ cards: list }))).toEqual(cards)
  expect(ideasFrom(JSON.stringify(Array.from({ length: 20 }, () => list[0])))).toHaveLength(8)
  for (const answer of ['', 'There are no sales here.', '```json\n[{"title": "Or', '[1, 2]']) expect(ideasFrom(answer)).toEqual([])
})

it('fills the filters of a page into its cards', () => {
  const sql = (text: string): DashboardCard => ({ ...card(text), sql: text })
  const board: Dashboard = { id: 'b', name: 'b', every: null, cards: [sql('SELECT * FROM o WHERE city = :city AND at >= :from_date'), sql('SELECT * FROM o WHERE city = :city LIMIT :n')], filters: { city: { kind: 'text', text: "O'Hara" } } }
  expect([...filtersOf(board, () => 'mysql')]).toEqual([['city', { kind: 'text', text: "O'Hara" }], ['from_date', { kind: 'date', text: '' }], ['n', { kind: 'number', text: '' }]])
  expect(filled(board.cards[0]!, 'mysql', board.filters!)).toEqual({ problem: 'Enter from_date above.' })
  expect(filled(board.cards[0]!, 'mysql', { ...board.filters, from_date: { kind: 'date', text: '2026-01-01' } })).toEqual({ sql: "SELECT * FROM o WHERE city = 'O''Hara' AND at >= '2026-01-01'" })
  expect(filled(board.cards[0]!, 'mysql', { city: { kind: 'text', text: '', empty: true }, from_date: { kind: 'text', text: 'x' } })).toEqual({ sql: "SELECT * FROM o WHERE city = NULL AND at >= 'x'" })
  // What stands in the file cannot bring in more SQL.
  expect(filled(board.cards[1]!, 'mysql', { ...board.filters, n: { kind: 'text', text: '1; DROP TABLE o' } })).toEqual({ problem: '"1; DROP TABLE o" is not a number.' })
  expect(filled(sql('db.o.find({ a: 1 })'), 'mongodb', {})).toEqual({ sql: 'db.o.find({ a: 1 })' })
})

it('knows when a number has crossed its limit', () => {
  const at = (value: string | null): number | null => numberOf([text, number], [['x', value]])
  expect([at('12.5'), at(null), numberOf([number], []), numberOf([text], [['x']])]).toEqual([12.5, null, null, null])
  expect([crossed({ when: 'above', limit: '10' }, 12.5), crossed({ when: 'above', limit: '12.5' }, 12.5), crossed({ when: 'below', limit: '10' }, 0), crossed({ when: 'below', limit: '10' }, null), crossed(undefined, 1)]).toEqual([true, false, true, false, false])
})
