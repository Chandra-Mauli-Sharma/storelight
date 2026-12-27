import { describe, expect, it } from 'vitest'
import type { Catalog } from '../../src/shared/entities'
import { reviewSql, withoutIndex, type Finding } from '../../src/shared/review'
import type { Engine, TableDetail } from '../../src/shared/types'

const catalog: Catalog = {
  main: 'public', schemas: ['public'], routines: [],
  tables: [
    { schema: 'public', name: 'orders', columns: [{ name: 'id', type: 'int' }, { name: 'customer_id', type: 'int' }, { name: 'status', type: 'varchar(20)' }, { name: 'made', type: 'timestamp' }, { name: 'total', type: 'decimal(9,2)' }] },
    { schema: 'public', name: 'customers', columns: [{ name: 'id', type: 'int' }, { name: 'email', type: 'varchar(80)' }, { name: 'deleted_at', type: 'timestamp' }] },
  ],
}
const look = (sql: string, engine: Engine = 'mysql'): Finding[] => reviewSql(sql, engine, catalog)
const titles = (sql: string, engine?: Engine): string[] => look(sql, engine).map((f) => `${f.level}: ${f.title}`)
const fixed = (sql: string, engine?: Engine): string => { const { fix } = look(sql, engine).find((f) => f.fix)!; return sql.slice(0, fix!.from) + fix!.text + sql.slice(fix!.to) }

describe('what is most likely wrong', () => {
  it('comparisons with NULL', () => {
    expect(fixed('SELECT * FROM orders WHERE status = NULL')).toBe('SELECT * FROM orders WHERE status IS NULL')
    expect(fixed('SELECT * FROM orders WHERE status<>NULL AND id = 1')).toBe('SELECT * FROM orders WHERE status IS NOT NULL AND id = 1')
    expect(look('SELECT * FROM orders WHERE status <=> NULL')).toEqual([])
    expect(look('UPDATE orders SET status = NULL WHERE id = 1')).toEqual([])
  })
  it('AND between new values', () => {
    expect(fixed("UPDATE orders SET status = 'x' AND total = 5 WHERE id = 1")).toBe("UPDATE orders SET status = 'x', total = 5 WHERE id = 1")
    expect(look("UPDATE orders SET status = 'x', total = 5 WHERE id = 1 AND total = 2")).toEqual([])
  })
  it('every row changed', () => expect(titles('DELETE FROM orders')).toEqual(['wrong: There is no WHERE']))
  it('a value after OR', () => {
    expect(titles("SELECT * FROM orders WHERE status = 'new' OR 'paid'")).toEqual(['wrong: This value is not compared with anything'])
    expect(look("SELECT * FROM orders WHERE status = 'new' OR 5 < total")).toEqual([])
  })
  it('a LEFT JOIN that WHERE undoes', () => {
    const sql = (where: string): string => `SELECT * FROM orders o LEFT JOIN customers c ON c.id = o.customer_id WHERE ${where}`
    expect(titles(sql("c.email = 'a'"))).toEqual(['wrong: This undoes the LEFT JOIN'])
    for (const fine of ['c.id IS NULL', "(c.id IS NULL OR c.email = 'a')", "c.email = 'a' OR o.id = 1", 'o.id = 1', 'NOT c.id = 1']) expect(titles(sql(fine))).toEqual([])
    expect(titles("SELECT * FROM orders o JOIN customers c ON c.id = o.customer_id WHERE c.email = 'a'")).toEqual([])
  })
  it('the last day of a range', () => {
    expect(titles("SELECT * FROM orders WHERE made BETWEEN '2026-01-01' AND '2026-01-31'")).toEqual(['wrong: This leaves out most of the last day'])
    expect(fixed("SELECT * FROM orders o WHERE o.made <= '2026-12-31'")).toBe("SELECT * FROM orders o WHERE o.made < '2027-01-01'")
    expect(look("SELECT * FROM orders WHERE made < '2026-12-31' AND total BETWEEN '1' AND '2'")).toEqual([])
    expect(look("SELECT * FROM orders WHERE made <= '2026-12-31 23:59:59'")).toEqual([])
  })
  it('text compared with a number', () => {
    expect(fixed('SELECT * FROM orders WHERE status = 5 AND id = 5')).toBe("SELECT * FROM orders WHERE status = '5' AND id = 5")
    expect(look('SELECT * FROM orders WHERE status = 5', 'postgres')).toEqual([])
  })
  it('tables with nothing between them', () => {
    expect(titles('SELECT * FROM orders o, customers c')).toEqual(['wrong: Nothing says how customers belongs to orders'])
    expect(titles('SELECT * FROM orders JOIN customers')).toHaveLength(1)
    for (const fine of ['SELECT * FROM orders o, customers c WHERE c.id = o.customer_id', 'SELECT * FROM orders CROSS JOIN customers', 'SELECT * FROM orders o JOIN customers c ON c.id = o.id', 'SELECT * FROM orders UNION ALL SELECT * FROM customers', 'SELECT * FROM orders WHERE id IN (SELECT id FROM customers)', 'SELECT (SELECT count(*) FROM customers) FROM orders']) expect(titles(fine)).toEqual([])
  })
})
it('what is slow, and what is good to know', () => {
  expect(titles("SELECT * FROM orders WHERE status LIKE '%x' AND YEAR(made) = 2026")).toEqual(['slow: The text can start with anything', 'slow: made is hidden inside YEAR()'])
  expect(look("SELECT YEAR(made), lower('x') FROM orders WHERE made > date('2026-01-01') AND status LIKE 'x%'")).toEqual([])
  expect(titles('SELECT * FROM orders WHERE id NOT IN (SELECT id FROM customers)')).toEqual(['note: NOT IN finds nothing when the list holds a NULL'])
  expect(look('SELECT * FROM orders WHERE id NOT IN (SELECT id FROM customers WHERE id IS NOT NULL)')).toEqual([])
  expect(titles('SELECT * FROM orders WHERE id = 1 AND total = 2 OR total = 3')).toEqual(['note: AND goes before OR'])
  expect(look('SELECT * FROM orders WHERE id BETWEEN 1 AND 2 OR total = 3')).toEqual([])
  expect(look('SELECT * FROM orders WHERE id = 1 AND (total = 2 OR total = 3)')).toEqual([])
  expect(titles('SELECT id FROM orders UNION SELECT id FROM customers')).toEqual(['note: UNION takes out rows that are the same'])
  expect(titles('SELECT * FROM orders LIMIT 5')).toEqual(['note: Which rows come first can change'])
  expect(look('SELECT count(*) FROM orders LIMIT 5; SELECT * FROM orders ORDER BY id LIMIT 5; CREATE TABLE x (a int)')).toEqual([])
  expect(reviewSql('db.x.find()', 'mongodb', catalog)).toEqual([])
})
it('a large table without a fitting index', () => {
  const detail = { schema: 'public', name: 'orders', columns: [], rowKey: ['id'], indexes: [{ name: 'i', columns: ['customer_id', 'status'], unique: false }], foreignKeys: [] } as unknown as TableDetail
  const slow = (sql: string, rows = 90_000): string[] => withoutIndex(sql, 'mysql', catalog, [{ detail, rows }]).map((f) => f.why)
  expect(slow("SELECT * FROM orders WHERE status = 'x' AND total > 5")).toEqual(['The server reads all of its 90,000 rows or so, because no index begins with status or total.'])
  expect(slow("SELECT * FROM orders WHERE status = 'x'", 50)).toEqual([])
  expect(slow("SELECT * FROM orders WHERE status = 'x' AND customer_id = 4")).toEqual([])
  expect(slow("SELECT * FROM customers c JOIN orders o ON c.id = o.customer_id WHERE o.status = 'x'")).toEqual([])
  expect(slow('SELECT * FROM orders')).toEqual([])
})
