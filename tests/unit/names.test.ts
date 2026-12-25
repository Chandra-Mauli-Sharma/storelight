import { expect, it } from 'vitest'
import type { Catalog } from '../../src/shared/entities'
import { closest, distance, nameAt, unknownNames } from '../../src/shared/names'
import type { Engine } from '../../src/shared/types'

const columns = (text: string) => text.split(' ').map((name) => ({ name, type: 'text' }))
const catalog: Catalog = {
  main: 'public', schemas: ['public', 'audit', 'pg_catalog'],
  tables: [
    { schema: 'public', name: 'customers', columns: columns('id name email city createdAt data buffer_size') },
    { schema: 'public', name: 'orders', columns: columns('id customer_id status total created_at tags') },
    { schema: 'public', name: 'Invoices', columns: columns('id total') },
    { schema: 'public', name: 'paid', view: true, columns: columns('id total') },
    { schema: 'audit', name: 'log', columns: columns('at what') },
  ],
  routines: [],
}
const found = (sql: string, engine: Engine = 'postgres', cursor?: number, known = catalog) => unknownNames(sql, engine, known, cursor).map((u) => `${sql.slice(u.from, u.to)}${u.instead === undefined ? '' : ` > ${u.instead}`}`)

it('finds tables that are not there', () => {
  expect(found('SELECT * FROM ordrs')).toEqual(['ordrs > orders'])
  expect(found('SELECT * FROM orders o JOIN custmers c ON c.id = o.customer_id')).toEqual(['custmers > customers'])
  expect(found('UPDATE order_s SET total = 1')).toEqual(['order_s > orders'])
  expect(found('INSERT INTO zebra (a) VALUES (1)')).toEqual(['zebra'])
  expect(found('SELECT * FROM audit.logs')).toEqual(['logs > log'])
  expect(found('SELECT * FROM orders; DELETE FROM nothing_like_it')).toEqual(['nothing_like_it'])
  expect(unknownNames('SELECT * FROM ordrs', 'postgres', catalog)[0]!.message).toBe('There is no table ordrs.')
})

it('finds columns that are not there', () => {
  expect(found('SELECT o.totl, c.nme FROM orders o, customers c')).toEqual(['totl > total', 'nme > name'])
  expect(found('SELECT stauts FROM orders')).toEqual(['stauts > status'])
  expect(found("SELECT id FROM orders WHERE zzz = 'x' AND total > 3")).toEqual(['zzz'])
  expect(found('SELECT id FROM orders GROUP BY id, statu ORDER BY totals DESC')).toEqual(['statu > status', 'totals > total'])
  expect(found('INSERT INTO orders (id, custommer_id) VALUES (1, 2)')).toEqual(['custommer_id > customer_id'])
  expect(found('UPDATE orders SET stats = 1 WHERE id = 2')).toEqual(['stats > status'])
  expect(found('WITH x AS (SELECT o.idd FROM orders o) SELECT y FROM x')).toEqual(['idd > id'])
  expect(found('SELECT (SELECT max(totl) FROM orders o WHERE o.customer_id = c.id) FROM customers c')).toEqual(['totl > total'])
})

it('explains capitals', () => {
  expect(unknownNames('SELECT createdAt FROM customers', 'postgres', catalog)).toEqual([{ from: 7, to: 16, message: 'PostgreSQL looks for createdat here, and the name is createdAt.', instead: '"createdAt"' }])
  expect(found('SELECT "createdAt", c."createdAt", ID FROM customers c')).toEqual([])
  expect(found('SELECT * FROM invoices')).toEqual(['invoices > "Invoices"'])
  expect(found('SELECT createdat FROM CUSTOMERS', 'mysql')).toEqual([])
  const oracle: Catalog = { main: 'SHOP', schemas: ['SHOP'], tables: [{ schema: 'SHOP', name: 'ORDERS', columns: columns('ID TOTAL') }], routines: [] }
  expect(found('select id, o.total from orders o where rownum < 3', 'oracle', undefined, oracle)).toEqual([])
  expect(found('select "total" from orders', 'oracle', undefined, oracle)).toEqual(['"total" > TOTAL'])
  expect(found('select sysdate from dual', 'oracle', undefined, oracle)).toEqual([])
})

it('leaves the word at the cursor alone', () => {
  expect(found('SELECT * FROM ord', 'postgres', 17)).toEqual([])
  expect(found('SELECT * FROM ord WHERE id = 1', 'postgres', 30)).toEqual(['ord'])
})

it('says nothing about what it cannot know', () => {
  for (const sql of [
    "SELECT extract(year FROM created_at), date_trunc('day', created_at) AS dya FROM orders ORDER BY dya",
    'SELECT count(*) totall FROM orders ORDER BY totall',
    'SELECT x.anything FROM (SELECT id AS anything FROM orders) x',
    'SELECT statu FROM (SELECT status AS statu FROM orders) x',
    'WITH recent AS (SELECT id AS totla FROM orders) SELECT totla, recent.totla FROM recent',
    'WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t WHERE n < 9) SELECT n FROM t',
    'WITH orders AS (SELECT 1 AS q) SELECT orders.q, q FROM orders',
    'SELECT * FROM generate_series(1, 3) g WHERE g > 1',
    'SELECT t.* FROM orders o, unnest(o.tags) t',
    'SELECT * FROM orders o CROSS JOIN LATERAL (SELECT o.id AS zz) l WHERE l.zz = 1 AND zz = 1',
    'CREATE TABLE fresh (a int); INSERT INTO fresh (a) VALUES (1); SELECT a, f.b FROM fresh f',
    'SELECT id INTO copied FROM orders; SELECT * FROM copied',
    'ALTER TABLE orders ADD COLUMN stats int; UPDATE orders SET stats = 1',
    'SELECT * FROM pg_stat_activity; SELECT * FROM information_schema.tables; SELECT * FROM pg_catalog.pg_class c WHERE c.relname = 1',
    'SELECT * FROM other.things',
    'SELECT * FROM a.b.c',
    "INSERT INTO orders (id, total) VALUES (1, 2) ON CONFLICT (id) DO UPDATE SET total = excluded.total, status = 'x' RETURNING id",
    'SELECT id FROM orders WHERE status IS DISTINCT FROM total',
    'SELECT row_number() OVER (PARTITION BY customer_id ORDER BY total ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) rn FROM orders',
    'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT id FROM customers',
    'DELETE FROM orders USING customers WHERE customer_id = customers.id AND city = 1',
    'SELECT id FROM orders WHERE created_at > now() - interval \'1 day\' AND id = :idd AND total = $1',
    'SELECT id::text, cast(total AS numeric) FROM orders FOR UPDATE SKIP LOCKED',
    "SELECT data->>'x', c.data FROM customers c WHERE CURRENT_USER = 'x' LIMIT 3",
    'SELECT CASE WHEN total > 1 THEN status ELSE NULL END FROM orders',
    'GRANT SELECT ON nothing TO nobody; DROP TABLE nothing',
    'UPDATE orders o SET total = c.id FROM customers c WHERE c.id = o.customer_id',
    'SELECT * FROM orders -- FROM nowhere\n',
  ]) expect(found(sql), sql).toEqual([])
  for (const sql of [
    'SELECT DATE_ADD(created_at, INTERVAL 1 DAY), "totl" FROM orders FORCE INDEX (statuss) WHERE id = @idd',
    'UPDATE orders o, customers c SET total = 1, city = 2 WHERE c.id = o.customer_id',
    'INSERT INTO orders (id) VALUES (1) ON DUPLICATE KEY UPDATE total = VALUES(total)',
    'SELECT GROUP_CONCAT(status ORDER BY id SEPARATOR ", ") FROM orders',
    'DELETE o FROM orders o JOIN customers c ON c.id = o.customer_id',
  ]) expect(found(sql, 'mysql'), sql).toEqual([])
  for (const sql of [
    'SELECT TOP 5 id, DATEDIFF(day, created_at, GETDATE()) FROM orders WITH (NOLOCK) OPTION (RECOMPILE)',
    'SELECT * FROM #temp t WHERE t.x = 1', 'SELECT a.id FROM orders a CROSS APPLY string_split(a.tags, 1) b WHERE b.value = 1',
    'DECLARE @t TABLE (q int); SELECT q FROM @t',
  ]) expect(found(sql, 'mssql'), sql).toEqual([])
  expect(found("SELECT * FROM 'a.csv' WHERE totl = 1; SELECT stats FROM read_csv('x')", 'duckdb')).toEqual([])
  expect(found('SELECT "totl" FROM orders', 'sqlite')).toEqual([])
  expect(found('db.ordrs.find()', 'mongodb')).toEqual([])
  expect(found('SELECT * FROM far_away', 'postgres', undefined, { ...catalog, schemas: [...catalog.schemas, 'unread'] })).toEqual([])
})

it('knows what a name stands for', () => {
  const at = (text: string) => { const n = nameAt(text.replace('|', ''), text.indexOf('|'), 'postgres', catalog); return n && [n.table.name, n.column?.name] }
  expect(at('SELECT * FROM or|ders')).toEqual(['orders', undefined])
  expect(at('SELECT o|.id FROM orders o')).toEqual(['orders', undefined])
  expect(at('SELECT o.to|tal FROM orders o')).toEqual(['orders', 'total'])
  expect(at('SELECT ci|ty FROM orders o, customers')).toEqual(['customers', 'city'])
  expect(at('SELECT * FROM audit.l|og')).toEqual(['log', undefined])
  expect(at('SEL|ECT 1 FROM orders')).toBeNull()
  expect(at('SELECT 1; SELECT * FROM pa|id')).toEqual(['paid', undefined])
})

it('measures how close words are', () => {
  expect(distance('stauts', 'status')).toBe(1)
  expect(distance('', 'abc')).toBe(3)
  expect(closest('customerid', ['customer_id', 'customers'])).toBe('customer_id')
  expect(closest('xy', ['ab', 'id'])).toBeNull()
})
