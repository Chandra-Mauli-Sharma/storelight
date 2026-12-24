import { expect, it } from 'vitest'
import { buildSql, EMPTY_BUILD, linkedTables, nameFor, withoutTable, type Built } from '../../src/shared/build'
import type { ColumnKind } from '../../src/shared/types'

const KINDS: Record<string, ColumnKind> = { id: 'number', total: 'number', customer_id: 'number', created: 'temporal', city: 'text', name: 'text' }
const kind = (_: string, column: string): ColumnKind => KINDS[column] ?? 'text'
const orders = { as: 'orders', schema: 'public', name: 'orders' }
const customers = { as: 'customers', schema: 'public', name: 'customers', join: { all: false, with: 'orders', on: [{ own: 'id', other: 'customer_id' }] } }
const sql = (part: Partial<Built>, engine: Parameters<typeof buildSql>[1] = 'postgres') => buildSql({ ...EMPTY_BUILD, ...part }, engine, 'public', kind)

it('writes nothing without a table, and every column when none is chosen', () => {
  expect(sql({})).toBeNull()
  expect(sql({ tables: [orders] })).toBe('SELECT *\nFROM orders\nLIMIT 100')
  expect(sql({ tables: [{ as: 'Order', schema: 'Old', name: 'Order' }], limit: null })).toBe('SELECT *\nFROM "Old"."Order"')
  expect(sql({ tables: [orders], different: true, limit: 5 }, 'mssql')).toBe('SELECT DISTINCT TOP (5) *\nFROM orders')
})

it('sums up by what is not summed, and tells the same names apart', () => {
  expect(sql({
    tables: [orders, customers],
    columns: [
      { id: 'a', table: 'customers', column: 'city', how: 'value' }, { id: 'b', table: 'orders', column: 'created', how: 'month', sort: 'up' }, { id: 'c', table: 'orders', column: 'total', how: 'sum', sort: 'down' }, { id: 'd', table: 'orders', column: '', how: 'count' },
    ],
    filters: [
      { id: '1', on: { table: 'customers', column: 'name' }, op: 'starts with', value: "O'" }, { id: '2', on: { table: 'orders', column: 'total' }, op: '>', value: '10' },
      { id: '3', on: { pick: 'c' }, op: '>=', value: '100' }, { id: '4', on: { table: 'orders', column: 'id' }, op: '=', value: ' ' },
    ],
  })).toBe(`SELECT
  customers.city,
  to_char(orders.created, 'YYYY-MM') AS month_created,
  SUM(orders.total) AS sum_total,
  COUNT(*) AS rows_count
FROM orders
JOIN customers ON customers.id = orders.customer_id
WHERE customers.name ILIKE 'O''%' ESCAPE '!'
  AND orders.total > 10
GROUP BY customers.city, to_char(orders.created, 'YYYY-MM')
HAVING SUM(orders.total) >= 100
ORDER BY month_created, sum_total DESC
LIMIT 100`)
  expect(sql({ tables: [orders, { ...customers, join: { ...customers.join, all: true } }], columns: [{ id: 'a', table: 'orders', column: 'id', how: 'value' }, { id: 'b', table: 'customers', column: 'id', how: 'value' }], limit: null })).toBe('SELECT\n  orders.id,\n  customers.id AS customers_id\nFROM orders\nLEFT JOIN customers ON customers.id = orders.customer_id')
  expect(() => sql({ tables: [orders], filters: [{ id: '1', on: { table: 'orders', column: 'total' }, op: '=', value: 'many' }] })).toThrow(/not a number/)
})

it('follows foreign keys, also twice to the same table', () => {
  const keys = [{ table: 'orders', columns: ['customer_id'], refTable: 'customers', refColumns: ['id'] }, { table: 'orders', columns: ['agent_id'], refTable: 'customers', refColumns: ['id'] }]
  const built = { ...EMPTY_BUILD, tables: [orders, customers] }
  expect(linkedTables({ ...EMPTY_BUILD, tables: [orders] }, keys, 'public').map((l) => l.label)).toEqual(['customers, by id = orders.customer_id', 'customers, by id = orders.agent_id'])
  const left = linkedTables(built, keys, 'public')
  expect(left.map((l) => [l.label, l.table.as])).toEqual([['customers, by id = orders.agent_id', 'customers_2'], ['orders, by agent_id = customers.id', 'orders_2']])
  expect(nameFor('orders', built.tables)).toBe('orders_2')
  // What hangs on a table goes with it.
  const more: Built = { ...built, columns: [{ id: 'a', table: 'customers', column: 'city', how: 'count' }], filters: [{ id: '1', on: { pick: 'a' }, op: '>', value: '1' }, { id: '2', on: { table: 'orders', column: 'id' }, op: '>', value: '1' }] }
  expect(withoutTable(more, 'customers')).toMatchObject({ tables: [orders], columns: [], filters: [{ id: '2' }] })
  expect(withoutTable(more, 'orders')).toMatchObject({ tables: [], columns: [], filters: [] })
})
