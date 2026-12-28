import { expect, it } from 'vitest'
import { isHiddenTable, plainStar, privacyObjection, readNames, withoutHidden } from '../../src/shared/privacy'
import type { Engine, ResultSet } from '../../src/shared/types'

const hidden = { tables: ['payroll'], columns: ['email', 'Phone Number'] }
const ENGINES: Engine[] = ['mysql', 'postgres', 'sqlite', 'mssql', 'clickhouse', 'duckdb']
const refused = (sql: string, engine: Engine = 'postgres'): boolean => privacyObjection(sql, engine, hidden) !== null

it('lets ordinary reads through', () => {
  for (const engine of ENGINES) {
    for (const sql of [
      'SELECT id, name FROM customers', 'SELECT COUNT(*) FROM customers c WHERE c.city = \'x\'', 'SELECT price * 2, a * b AS n FROM items ORDER BY 1',
      'SELECT c.id, count(o.id) AS orders_made FROM customers c JOIN orders o ON o.customer_id = c.id GROUP BY c.id',
      "SELECT id FROM customers WHERE note = 'write an email to them' -- email", 'SELECT emails_sent FROM stats',
    ]) expect(privacyObjection(sql, engine, hidden), `${engine}: ${sql}`).toBeNull()
  }
  for (const sql of ['SELECT extract(month FROM created_at) AS m, count(*) FROM orders GROUP BY created_at', 'SELECT id FROM orders, customers c WHERE c.id = orders.customer_id', 'WITH x AS (SELECT id FROM customers) SELECT x.id FROM x', 'SELECT s.n FROM (SELECT count(id) AS n FROM customers) s', 'SELECT a.id FROM a WHERE a.b IS DISTINCT FROM a.c']) expect(privacyObjection(sql, 'postgres', hidden), sql).toBeNull()
  expect(privacyObjection('SELECT * FROM payroll', 'mysql', { tables: [], columns: [] })).toBeNull()
  expect(privacyObjection('SELECT * FROM customers', 'mysql', { tables: ['payroll'], columns: [] })).toBeNull()
})

it('keeps the history of tables private as soon as anything is', () => {
  expect(refused('SELECT id, what FROM storelight_history')).toBe(true)
  expect(isHiddenTable(hidden, 'Storelight_History')).toBe(true)
  expect(privacyObjection('SELECT id, what FROM storelight_history', 'postgres', { tables: [], columns: [] })).toBeNull()
  expect(isHiddenTable({ tables: [], columns: [] }, 'storelight_history')).toBe(false)
})

it('refuses private names, however they are written', () => {
  for (const engine of ENGINES) for (const sql of ['SELECT email FROM customers', 'SELECT c.EMAIL AS x FROM customers c', 'SELECT id FROM customers WHERE email LIKE \'a%\'', 'SELECT id FROM payroll', 'SELECT id FROM hr.Payroll', "SELECT json_extract(doc, 'email') FROM t"]) expect(refused(sql, engine), `${engine}: ${sql}`).toBe(true)
  expect(refused('SELECT "email" FROM customers')).toBe(true)
  expect(refused('SELECT [Phone Number] FROM customers', 'mssql')).toBe(true)
  expect(refused('SELECT `phone number` FROM customers', 'mysql')).toBe(true)
  expect(refused('SELECT /*!50000 email */ FROM customers', 'mysql')).toBe(true)
  expect(refused('SELECT "email" FROM customers', 'mysql')).toBe(true)
})

it('refuses to show columns that are not named', () => {
  for (const engine of ENGINES) for (const sql of ['SELECT * FROM customers', 'SELECT DISTINCT * FROM v', 'SELECT id, c.* FROM customers c', 'SELECT x.a FROM (SELECT * FROM customers) x', 'SELECT 1 UNION ALL SELECT * FROM t', 'TABLE customers', 'SELECT id, *, 1 FROM t']) expect(refused(sql, engine), `${engine}: ${sql}`).toBe(true)
  for (const sql of ['SELECT TOP 5 * FROM customers', 'SELECT CHECKSUM(*) FROM customers']) expect(refused(sql, 'mssql')).toBe(true)
  for (const sql of ["SELECT COLUMNS('ema') FROM customers", 'SELECT * EXCEPT (id) FROM customers', 'SELECT * APPLY(toString) FROM t']) expect(refused(sql, 'clickhouse')).toBe(true)
})

it('refuses whole rows in PostgreSQL', () => {
  for (const sql of [
    'SELECT c FROM customers c', 'SELECT row_to_json(customers) FROM customers', 'SELECT customers::text FROM public.customers', 'SELECT to_jsonb(c) FROM orders o JOIN customers AS c ON true',
    'SELECT x.a FROM customers AS x(a, b, c)', 'SELECT array_agg(c) FROM orders o, customers c', 'SELECT (SELECT c FROM customers c LIMIT 1)', 'WITH x AS (SELECT c AS r FROM customers c) SELECT r FROM x',
    'SELECT c FROM (orders o CROSS JOIN customers c)', 'SELECT C FROM ONLY customers c', 'SELECT most_common_vals FROM pg_stats', "SELECT table_to_xml('customers', true, true, '')", "SELECT ts_stat('SELECT 1')",
    'SELECT o.id FROM orders o WHERE EXISTS (SELECT 1 FROM customers c WHERE c::text LIKE \'%a%\')',
  ]) expect(refused(sql), sql).toBe(true)
})

it('guards MongoDB commands and what comes back', () => {
  for (const sql of ['db.customers.find({ email: /a/ })', 'db.customers.aggregate([{ $project: { x: "$email" } }])', 'db.payroll.find({})', 'db.c.aggregate([{ $group: { _id: null, all: { $push: "$$ROOT" } } }])', 'db.c.find({ "em\\u0061il": 1 })']) expect(refused(sql, 'mongodb'), sql).toBe(true)
  expect(refused('db.customers.find({ city: "x" })', 'mongodb')).toBe(false)
  const column = (name: string) => ({ name, type: 'x', kind: 'text' as const })
  const set = { columns: [column('id'), column('Email'), column('contact')], rows: [['1', 'a@b.c', '{"email": "a@b.c"}'], ['2', null, '{"city": "x"}']] } as unknown as ResultSet
  expect(withoutHidden(set, hidden)).toMatchObject({ columns: [{ name: 'id' }, { name: 'contact' }], rows: [['1', '(kept private by the user)'], ['2', '{"city": "x"}']] })
})

it('reads names as people type them', () => {
  expect(readNames('email, Email\n phone ,,\n')).toEqual(['Email', 'phone'])
})

it('names the columns of a plain star', () => {
  const named = (sql: string, engine: 'postgres' | 'mysql' | 'mssql' = 'postgres'): string | undefined => plainStar(sql, engine)?.naming(['id', 'City'])
  expect(named('SELECT * FROM shop.users u WHERE id IN (SELECT 1, 2) ORDER BY id, "City" LIMIT 5;')).toBe('SELECT "id", "City" FROM shop.users u WHERE id IN (SELECT 1, 2) ORDER BY id, "City" LIMIT 5')
  expect(plainStar('select * from `a b`', 'mysql')).toMatchObject({ table: ['a b'] })
  for (const sql of ['SELECT * FROM a, b', 'SELECT * FROM a x, b', 'SELECT * FROM a JOIN b USING (id)', 'SELECT * FROM a UNION SELECT * FROM b', 'SELECT *, 1 FROM a', 'SELECT DISTINCT * FROM a', 'SELECT * FROM (SELECT * FROM a) b', 'SELECT * FROM f(1)', 'SELECT u.* FROM users u', 'SELECT * FROM a; SELECT * FROM b', 'WITH a AS (SELECT 1) SELECT * FROM a']) expect(plainStar(sql, 'postgres'), sql).toBeNull()
  // What comes out is still checked, so a private name or a star further on is refused.
  const hidden = { tables: [], columns: ['email'] }
  expect(privacyObjection(named('SELECT * FROM users')!, 'postgres', hidden)).toBeNull()
  for (const sql of ["SELECT * FROM users WHERE email = 'a'", 'SELECT * FROM users ORDER BY email', 'SELECT * FROM users u(a, b)', 'SELECT * FROM users WHERE id IN (SELECT * FROM x)', 'SELECT * FROM users u ORDER BY u']) expect(privacyObjection(named(sql) ?? sql, 'postgres', hidden), sql).not.toBeNull()
})

it('covers personal data in what AI tools read', () => {
  const set = { columns: [{ name: 'id', type: '', kind: 'number' }, { name: 'email', type: '', kind: 'text' }, { name: 'who', type: '', kind: 'text' }, { name: 'salary', type: '', kind: 'number' }], rows: [['1', 'asha@example.com', 'b@example.com', '900']], affected: null, truncated: false, durationMs: 1, notices: [] } as unknown as ResultSet
  expect(withoutHidden(set, { tables: [], columns: ['salary'], cover: true }).rows).toEqual([['1', 'a•••@e•••', 'b•••@e•••']])
  expect(withoutHidden(set, { tables: [], columns: [] }).rows).toBe(set.rows)
})
