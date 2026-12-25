import { expect, it } from 'vitest'
import { affectedSql } from '../../src/shared/affected'

it('finds the rows of simple changes', () => {
  const count = (sql: string, engine: 'mysql' | 'postgres' | 'mssql' | 'sqlite' = 'postgres'): string | undefined => affectedSql(sql, engine)?.count
  expect(count("DELETE FROM shop.orders WHERE id = 5 OR note = 'where';")).toBe(`SELECT COUNT(*) AS "rows" FROM shop.orders WHERE id = 5 OR note = 'where'`)
  expect(count('UPDATE orders AS o SET a = (SELECT max(b) FROM c WHERE c.id = 1), d = 2 WHERE o.id IN (SELECT id FROM x ORDER BY 1 LIMIT 3) RETURNING *')).toBe('SELECT COUNT(*) AS "rows" FROM orders AS o WHERE o.id IN (SELECT id FROM x ORDER BY 1 LIMIT 3)')
  expect(count('UPDATE `a b` SET x = 1', 'mysql')).toBe('SELECT COUNT(*) AS `rows` FROM `a b`')
  expect(affectedSql('DELETE FROM t', 'mssql')?.rows).toBe('SELECT TOP (5) * FROM t')
  expect(affectedSql('DELETE FROM t WHERE a = 1 -- note', 'sqlite')?.rows).toBe('SELECT * FROM t WHERE a = 1 LIMIT 5')
})

it('says nothing when it cannot be sure', () => {
  for (const sql of ['INSERT INTO t VALUES (1)', 'DELETE FROM a USING b WHERE a.id = b.id', 'UPDATE a SET x = b.x FROM b WHERE a.id = b.id', 'DELETE FROM t ORDER BY id LIMIT 1', 'DELETE FROM t WHERE a = 1 LIMIT 1', 'UPDATE a, b SET a.x = 1 WHERE a.id = b.id',
    'UPDATE a JOIN b ON a.id = b.id SET a.x = 1', 'DELETE a FROM a JOIN b ON 1 = 1', 'WITH x AS (SELECT 1) DELETE FROM t', 'DELETE FROM t WHERE CURRENT OF c', 'TRUNCATE t', 'DELETE TOP (5) FROM t', 'UPDATE t SET x = 1 LIMIT 3', 'DELETE FROM t PARTITION (p0) WHERE a = 1']) expect(affectedSql(sql, 'mysql'), sql).toBeNull()
})

const columns = [{ name: 'id', type: 'int', kind: 'number' as const }, { name: 'total', type: 'decimal(9,2)', kind: 'number' as const }, { name: 'Note', type: 'varchar(20)', kind: 'text' as const }]
it('works out what an UPDATE would write', () => {
  const after = (sql: string, engine: 'mysql' | 'postgres' | 'mssql' | 'sqlite' | 'oracle' = 'postgres') => affectedSql(sql, engine)?.after(columns)
  expect(after(`UPDATE t SET total = total * 1.1, "Note" = coalesce("Note", 'a, b = c') WHERE id < 9`)).toEqual({
    set: [1, 2], sql: `SELECT "id", "total", "Note", CAST((total * 1.1) AS decimal(9,2)) AS "new_1", CAST((coalesce("Note", 'a, b = c')) AS varchar(20)) AS "new_2" FROM t WHERE id < 9 LIMIT 5`,
  })
  expect(after('UPDATE t x SET x.total = 1', 'mysql')?.sql).toBe('SELECT `id`, `total`, `Note`, CAST((1) AS DECIMAL(9,2)) AS `new_1` FROM t x LIMIT 5')
  expect(after("UPDATE t SET note = 'x'", 'mssql')?.sql).toContain('SELECT TOP (5) [id], [total], [Note], CAST((')
  expect(after('UPDATE t SET total = 1, id = total', 'postgres')?.set).toEqual([0, 1])
})
it('leaves that out when only running it would tell', () => {
  const after = (sql: string, engine: 'mysql' | 'postgres' = 'postgres') => affectedSql(sql, engine)?.after(columns)
  for (const sql of ['DELETE FROM t', 'UPDATE t SET total = DEFAULT', 'UPDATE t SET (id, total) = (1, 2)', 'UPDATE t SET total[1] = 2', 'UPDATE t SET nowhere = 2', "UPDATE t SET id = nextval('s')"]) expect(after(sql), sql).toBeNull()
  // MySQL would use the new total here.
  expect(after('UPDATE t SET total = 1, id = total', 'mysql')).toBeNull()
})
