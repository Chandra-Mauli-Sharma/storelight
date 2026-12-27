import { expect, it } from 'vitest'
import type { Catalog } from '../../src/shared/entities'
import { columnsRead, traceQuery, type Definition, type Made } from '../../src/shared/lineage'
import type { Engine } from '../../src/shared/types'

const table = (name: string, columns: string, view = false): Catalog['tables'][number] => ({ schema: 'public', name, ...(view ? { view } : {}), columns: columns.split(' ').map((c) => ({ name: c, type: 'int' })) })
const catalog: Catalog = { main: 'public', schemas: ['public'], routines: [], tables: [table('orders', 'id customer_id total status made'), table('customers', 'id name city'), table('sales', 'customer amount', true), table('best', 'who amount', true)] }
const views: Definition[] = [
  { schema: 'public', name: 'sales', kind: 'view', sql: 'CREATE OR REPLACE VIEW public.sales AS\n SELECT c.name AS customer, sum(o.total) AS amount FROM orders o JOIN customers c ON c.id = o.customer_id GROUP BY c.name;' },
  { schema: 'public', name: 'best', kind: 'view', sql: 'CREATE VIEW best (who, amount) AS SELECT customer, amount FROM sales WHERE amount > 100' },
]
const say = (m: Made): string => `${m.how ?? '='}${m.unsure ? '?' : ''}[${m.from.map((o) => `${o.table}.${o.column}${o.through ? `<${say(o.through)}>` : ''}`).join(' ')}]`
const trace = (sql: string, engine: Engine = 'postgres'): Record<string, string> | null => { const all = traceQuery(sql, engine, catalog, views); return all && Object.fromEntries(all.map((c) => [c.name, say(c)])) }

it('follows columns through a query', () => {
  expect(trace('SELECT o.id, total * 2 AS twice, c.name customer, count(*), now() AT TIME ZONE \'x\' t FROM public.orders AS o LEFT JOIN customers c ON (c.id = o.customer_id) WHERE o.id > 5')).toEqual({ id: '=[orders.id]', twice: 'total * 2[orders.total]', customer: '=[customers.name]', 'count(*)': 'count(*)[]', t: "now() AT TIME ZONE 'x'[]" })
  expect(trace('SELECT * FROM customers')).toEqual({ id: '=[customers.id]', name: '=[customers.name]', city: '=[customers.city]' })
  expect(trace('SELECT DISTINCT o.*, 1 AS one FROM orders o, customers c')).toMatchObject({ status: '=[orders.status]', one: '1[]' })
})
it('follows inner queries, WITH, UNION and columns that only an inner query has', () => {
  expect(trace("WITH big AS (SELECT id, total + 1 AS more FROM orders), named (a, b) AS (SELECT name, id FROM customers) SELECT b.more, n.a FROM big b JOIN named n ON n.b = b.id")).toEqual({ more: 'total + 1[orders.total]', a: '=[customers.name]' })
  expect(trace('SELECT x.s / 2 AS half FROM (SELECT sum(total) AS s FROM orders) x')).toEqual({ half: 'x.s / 2[orders.total]' })
  expect(trace('SELECT name AS n FROM customers UNION ALL SELECT status FROM orders ORDER BY 1')).toEqual({ n: '=[customers.name orders.status]' })
  expect(trace('SELECT name, (SELECT max(total) FROM orders o WHERE o.customer_id = c.id) AS top FROM customers c')).toMatchObject({ top: '(SELECT max(total) FROM orders o WHERE o.customer_id = c.id)[orders.total]' })
  expect(trace("SELECT CASE WHEN status = 'x' THEN total ELSE 0 END FROM orders")).toEqual({ "CASE WHEN status = 'x' THEN total ELSE 0 END": "CASE WHEN status = 'x' THEN total ELSE 0 END[orders.status orders.total]" })
  expect(trace('SELECT TOP 5 [name] FROM customers', 'mssql')).toEqual({ name: '=[customers.name]' })
})
it('goes through views to the tables behind them', () => {
  expect(trace('SELECT who, amount FROM best')).toEqual({ who: '=[best.who<=[sales.customer<=[customers.name]>]>]', amount: '=[best.amount<=[sales.amount<sum(o.total)[orders.total]>]>]' })
})
it('says when it cannot tell', () => {
  expect(trace('SELECT * FROM unknown_table')).toBeNull()
  expect(trace('SELECT u.x FROM unknown_table u')).toEqual({ x: 'u.x?[]' })
  expect(trace('DELETE FROM orders')).toBeNull()
})
it('finds what a text reads', () => {
  const reads = (sql: string, name = 'orders') => columnsRead(sql, 'postgres', catalog, { schema: 'public', name })
  expect(reads(views[0]!.sql)).toEqual({ columns: ['customer_id', 'total'], every: false })
  expect(reads(views[0]!.sql, 'customers')).toEqual({ columns: ['id', 'name'], every: false })
  expect(reads(views[1]!.sql)).toBeNull()
  expect(reads('SELECT * FROM orders; SELECT 1')).toEqual({ columns: [], every: true })
  expect(reads("CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'x'")).toBeNull()
  expect(reads('CREATE PROCEDURE p() BEGIN DECLARE n int; UPDATE orders SET status = 1 WHERE id = n; END')).toEqual({ columns: ['id', 'status'], every: false })
  expect(reads('CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $x$ BEGIN IF a THEN UPDATE orders SET status = 2; END IF; END $x$')).toEqual({ columns: ['status'], every: false })
  expect(reads('CREATE TRIGGER t BEFORE UPDATE ON orders FOR EACH ROW SET NEW.made = OLD.made')).toEqual({ columns: ['made'], every: false })
})
