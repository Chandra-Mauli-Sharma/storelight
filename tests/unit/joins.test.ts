import { expect, it } from 'vitest'
import { joinHints } from '../../src/shared/joins'

const keys = [
  { table: 'orders', columns: ['customer_id'], refTable: 'customers', refColumns: ['id'] },
  { table: 'items', columns: ['order_id'], refTable: 'orders', refColumns: ['id'] },
  { table: 'staff', columns: ['boss_id'], refTable: 'staff', refColumns: ['id'] },
  { table: 'Notes', columns: ['a', 'b'], refTable: 'orders', refColumns: ['x', 'y'] },
]
const texts = (sql: string) => joinHints(sql, 'postgres', keys).map((h) => h.text)

it('completes a whole join from the foreign keys, both ways', () => {
  expect(texts('SELECT * FROM orders o JOIN ')).toEqual(['customers ON customers.id = o.customer_id', 'items ON o.id = items.order_id', '"Notes" ON o.x = "Notes".a AND o.y = "Notes".b'])
  const [hint] = joinHints('SELECT 1; SELECT * FROM orders JOIN cus', 'postgres', keys)
  expect(hint).toEqual({ text: 'customers ON customers.id = orders.customer_id', from: 36 })
})

it('completes what comes after ON, with the names given to tables', () => {
  expect(texts('SELECT * FROM shop.orders AS o LEFT JOIN customers c ON ')).toEqual(['c.id = o.customer_id'])
  expect(texts('SELECT * FROM customers c JOIN orders o ON o')).toEqual(['c.id = o.customer_id'])
  expect(texts('SELECT * FROM staff s JOIN staff b ON ')).toEqual(['s.id = b.boss_id', 'b.id = s.boss_id'])
})

it('does not offer a table twice, and stays quiet elsewhere', () => {
  expect(texts('SELECT * FROM orders JOIN customers ON customers.id = orders.customer_id JOIN ').some((t) => t.startsWith('customers'))).toBe(false)
  expect(texts('SELECT * FROM orders o JOIN items i ON i.order_id = o.id JOIN ')).toEqual(['customers ON customers.id = o.customer_id', '"Notes" ON o.x = "Notes".a AND o.y = "Notes".b'])
  for (const sql of ['', 'SELECT * FROM orders ', 'SELECT * FROM orders JOIN customers ', "SELECT 'x JOIN ", 'SELECT * FROM orders JOIN customers ON true WHERE ', 'SELECT * FROM nowhere JOIN ']) expect(texts(sql), sql).toEqual([])
})
