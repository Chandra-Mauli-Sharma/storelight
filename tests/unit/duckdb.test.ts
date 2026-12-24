import { expect, it } from 'vitest'
import { typeName } from '../../src/core/duckdb'
import { findParams } from '../../src/shared/params'
import { privacyObjection } from '../../src/shared/privacy'
import { aiReadObjection, judge, literal, quoteIdent, readOnlyObjection, splitStatements, tokenize } from '../../src/shared/sql'
import { parseConnectionUrl } from '../../src/shared/url'

const read = (sql: string): string | null => aiReadObjection(sql, 'duckdb')

it('splits a script where DuckDB does', () => {
  expect(splitStatements("SELECT ';\\'; /* a; /* b; */ c; */ SELECT $$x;y$$; SELECT $q$;$q$; SELECT e'\\';'; SELECT \"a;\"\"b\"", 'duckdb').map((s) => s.sql.replace(/^\/\*.*\*\/ /, ''))).toEqual(["SELECT ';\\'", 'SELECT $$x;y$$', 'SELECT $q$;$q$', "SELECT e'\\';'", 'SELECT "a;""b"'])
  expect(tokenize('SELECT 1 -- x', 'duckdb').at(-1)!.kind).toBe('comment')
})

it('knows reads from changes', () => {
  const effect = (sql: string): string => judge(sql, 'duckdb').effect
  for (const sql of ['FROM t', 'FROM t SELECT a', 'SUMMARIZE t', 'PIVOT t ON a USING sum(b)', 'WITH a AS (SELECT 1) FROM a', 'DESCRIBE t', 'SHOW TABLES', 'PRAGMA table_info(t)', 'EXPLAIN SELECT 1']) expect(effect(sql), sql).toBe('read')
  for (const sql of ['INSERT INTO t VALUES (1)', "COPY t TO 'x.csv'", 'CREATE TABLE t (a INT)', 'WITH a AS (SELECT 1) INSERT INTO t FROM a', "ATTACH 'x' AS y", 'INSTALL httpfs', "EXPORT DATABASE 'x'", 'EXPLAIN ANALYZE DELETE FROM t']) {
    expect(effect(sql), sql).not.toBe('read')
    expect(readOnlyObjection(sql, 'duckdb'), sql).not.toBeNull()
  }
  expect(judge('DELETE FROM t', 'duckdb').dangers).not.toEqual([])
})

it('keeps AI tools inside the database', () => {
  for (const sql of ['SELECT * FROM t', 'FROM t', 'SELECT * FROM "Odd name"', "SELECT a FROM t WHERE b IN ('x.csv', 'y')", "SELECT 'a.csv', b FROM t", "SELECT * FROM t WHERE a LIKE 'x%' ORDER BY 'z'", 'SELECT * FROM range(3)']) expect(read(sql), sql).toBeNull()
  for (const sql of ["SELECT * FROM 'a.csv'", 'SELECT * FROM "a.csv"', 'SELECT * FROM `a.csv`', "SELECT * FROM t, 'a.csv'", "FROM read_csv('a')", "SELECT * FROM t JOIN 'https://x/y.parquet' ON true", "SUMMARIZE 'a.csv'", "SELECT * FROM glob('*')", "SELECT getvariable('a'), current_setting('x')", 'SELECT * FROM duckdb_secrets()', "SELECT * FROM query('DROP TABLE t')", "COPY t TO 'x'"]) expect(read(sql), sql).not.toBeNull()
})

it('hides columns however a query gets at them', () => {
  const refused = (sql: string): boolean => privacyObjection(sql, 'duckdb', { tables: ['payroll'], columns: ['email'] }) !== null
  for (const sql of ['FROM customers', 'FROM payroll SELECT id', 'SELECT id FROM a UNION BY NAME FROM customers', "SELECT COLUMNS('ema') FROM customers", 'SELECT * EXCLUDE (id) FROM customers', 'SELECT `email` FROM customers', 'SELECT customers FROM customers', 'SELECT c FROM customers c', 'SELECT to_json(C) FROM customers c', 'SUMMARIZE customers', 'SELECT unnest(c) FROM customers c', 'PIVOT customers ON city']) expect(refused(sql), sql).toBe(true)
  for (const sql of ['SELECT name FROM customers', 'SELECT count(*) FROM customers', 'SELECT city, sum(total) FROM customers GROUP BY ALL']) expect(refused(sql), sql).toBe(false)
})

it('finds placeholders, but not the ends of a slice or the keys of a struct', () => {
  expect(findParams("SELECT :a, b[1:n], {'k':v}, x::INT FROM t WHERE c = :c", 'duckdb').map((p) => p.name)).toEqual(['a', 'c'])
})

it('writes values and names', () => {
  expect(quoteIdent('a"b', 'duckdb')).toBe('"a""b"')
  expect(literal("it's \\", 'text', 'duckdb')).toBe("'it''s \\'")
  expect(typeName("STRUCT(\"A B\" INTEGER, t ENUM('X', 'y'))")).toBe("struct(\"A B\" integer, t enum('X', 'y'))")
})

it('reads the address of a file', () => {
  const file = (url: string): string | undefined => { const p = parseConnectionUrl(url); return p?.engine === 'duckdb' ? p.file : undefined }
  expect(file('duckdb:///tmp/a%20b.duckdb')).toBe('/tmp/a b.duckdb')
  expect(file('jdbc:duckdb:/tmp/a.db')).toBe('/tmp/a.db')
  expect(file('~/data/shop.duckdb')).toBe('~/data/shop.duckdb')
  expect(file('C:\\data\\shop.ddb')).toBe('C:\\data\\shop.ddb')
  expect(file('/tmp/a.sqlite')).toBeUndefined()
})
