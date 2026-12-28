import { expect, it } from 'vitest'
import { translate, type Dialect } from '../../src/shared/translate'

const to = (sql: string, a: Dialect, b: Dialect): string => translate(sql, a, b).sql

it('keeps the layout, the comments and the other statements of a script', () => {
  expect(to("-- first\nSELECT `a`, -- the name\n  IFNULL(b, 'x')\nFROM t;\n\nSELECT 2;\n", 'mysql', 'postgres')).toBe("-- first\nSELECT \"a\", -- the name\n  COALESCE(b, 'x')\nFROM t;\n\nSELECT 2;\n")
  expect(to('SELECT 1 # one\n', 'mysql', 'sqlite')).toBe('SELECT 1 -- one\n')
})

it('does not touch what only looks like something to translate', () => {
  expect(to("SELECT 'NOW()', \"IFNULL(a, b) LIMIT 3\" FROM t -- LIMIT 5", 'postgres', 'mysql')).toBe("SELECT 'NOW()', `IFNULL(a, b) LIMIT 3` FROM t -- LIMIT 5")
  expect(to('SELECT o.date, o.left FROM orders o', 'postgres', 'mysql')).toBe('SELECT o.date, o.left FROM orders o')
  expect(to('INSERT INTO log (day, year) VALUES (1, 2)', 'postgres', 'sqlite')).toBe('INSERT INTO log (day, year) VALUES (1, 2)')
})

it('puts the number of rows where each database wants it', () => {
  expect(to('SELECT a FROM t ORDER BY a LIMIT 5', 'mysql', 'mssql')).toBe('SELECT TOP (5) a FROM t ORDER BY a')
  expect(to('SELECT a FROM t ORDER BY a LIMIT 10, 5', 'mysql', 'mssql')).toBe('SELECT a FROM t ORDER BY a OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY')
  expect(to('SELECT a FROM t LIMIT 5', 'mysql', 'oracle')).toBe('SELECT a FROM t FETCH FIRST 5 ROWS ONLY')
  expect(to('SELECT TOP 5 a FROM (SELECT TOP (2) a FROM t) x;', 'mssql', 'postgres')).toBe('SELECT a FROM (SELECT a FROM t\nLIMIT 2) x\nLIMIT 5;')
})

it('says what it has no rule for, and what means something else', () => {
  const notes = (sql: string, a: Dialect, b: Dialect): string => translate(sql, a, b).notes.join('\n')
  expect(notes('SELECT SOUNDEX(a) FROM t', 'mysql', 'postgres')).toContain('Check SOUNDEX in PostgreSQL.')
  expect(notes("SELECT a FROM t WHERE a = 'pune'", 'mysql', 'postgres')).toContain('tells capitals from small letters')
  expect(notes('SELECT customerId FROM t', 'mysql', 'postgres')).toContain('customerId')
  expect(notes('INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = 2', 'mysql', 'postgres')).toContain('by hand')
  expect(notes("SELECT data->>'a' FROM t", 'postgres', 'mssql')).toContain('JSON')
  expect(notes('CREATE TABLE t (a int)', 'mysql', 'postgres')).toContain('Move to another database')
  expect(notes('SELECT COUNT(*), MAX(a) FROM t', 'mysql', 'postgres')).toBe('')
})

it('takes unfinished text without failing', () => {
  for (const sql of ['', '(', ')', 'SELECT', "SELECT 'a", 'SELECT a ||', 'SELECT a::', 'LIMIT', 'SELECT a LIMIT', 'WHERE a LIKE', 'a + INTERVAL', 'SELECT CASE', 'GROUP_CONCAT(', 'SELECT EXTRACT(FROM a)', 'SELECT TOP', '<=>', 'x IS DISTINCT', 'DATE_ADD(a, INTERVAL)']) {
    for (const a of ['mysql', 'postgres', 'mssql', 'oracle', 'sqlite', 'duckdb'] as const) for (const b of ['mysql', 'postgres', 'mssql', 'oracle', 'sqlite', 'duckdb'] as const) expect(() => translate(sql, a, b), `${a} ${b} ${sql}`).not.toThrow()
  }
})
