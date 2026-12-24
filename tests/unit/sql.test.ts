import { explainSql } from '../../src/shared/plan'
import { describe, expect, it } from 'vitest'
import { aiReadObjection, judge, literal, quoteIdent, readOnlyObjection, redact, splitStatements, asScript, statementAt } from '../../src/shared/sql'
import type { Engine } from '../../src/shared/types'

const split = (sql: string, engine: Engine = 'mysql'): string[] => splitStatements(sql, engine).map((s) => s.sql)

describe('splitStatements', () => {
  it('ignores semicolons inside strings, names and comments', () => {
    expect(split(`SELECT ';', "a;b", \`c;d\`; -- x;y\nSELECT 2 /* ; */; # z;\n`)).toEqual([
      `SELECT ';', "a;b", \`c;d\``, `-- x;y\nSELECT 2 /* ; */`,
    ])
  })
  it('handles escaped quotes per engine', () => {
    expect(split(`SELECT 'it\\'s; ok'; SELECT 1`)).toHaveLength(2)
    expect(split(`SELECT 'a\\'; SELECT 1`, 'postgres')).toEqual([`SELECT 'a\\'`, 'SELECT 1'])
    expect(split(`SELECT E'a\\'; b'; SELECT 1`, 'postgres')).toHaveLength(2)
    expect(split(`SELECT 'it''s; ok'; SELECT 1`)).toHaveLength(2)
  })
  it('keeps dollar-quoted bodies whole', () => {
    expect(split(`CREATE FUNCTION f() RETURNS int AS $body$ BEGIN; RETURN 1; END $body$ LANGUAGE plpgsql; SELECT $1`, 'postgres')).toHaveLength(2)
  })
  it('keeps BEGIN ATOMIC bodies whole', () => {
    const fn = `CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT CASE WHEN true THEN 1 END; SELECT 2; END`
    expect(split(`${fn}; SELECT 3`, 'postgres')).toEqual([fn, 'SELECT 3'])
  })
  it('supports nested comments in PostgreSQL only', () => {
    expect(split('/* a /* b */ ; */ SELECT 1', 'postgres')).toHaveLength(1)
  })
  it('treats -- without a space as minus in MySQL', () => {
    expect(split('SELECT 5--1; SELECT 2')).toEqual(['SELECT 5--1', 'SELECT 2'])
  })
  it('honours DELIMITER', () => {
    const script = `SELECT 1;\nDELIMITER $$\nCREATE PROCEDURE p()\nBEGIN\n  SELECT '$$';\n  SELECT 2;\nEND$$\nDELIMITER ;\nSELECT 3;`
    expect(split(script)).toEqual(['SELECT 1', `CREATE PROCEDURE p()\nBEGIN\n  SELECT '$$';\n  SELECT 2;\nEND`, 'SELECT 3'])
  })
  it('reports offsets into the original text', () => {
    const script = '  SELECT 1;\n\n  SELECT 2  ;'
    for (const s of splitStatements(script, 'mysql')) expect(script.slice(s.start, s.end)).toBe(s.sql)
  })
  it('survives unterminated input', () => {
    for (const bad of [`SELECT 'abc`, 'SELECT "', '/* x', 'SELECT `a', '$$ x', "E'\\"]) {
      expect(() => split(bad)).not.toThrow()
      expect(() => split(bad, 'postgres')).not.toThrow()
    }
  })
  it('stays fast on a large script', () => {
    const script = `INSERT INTO t VALUES (1, 'x''y');\n`.repeat(30_000)
    const start = performance.now()
    expect(split(script)).toHaveLength(30_000)
    expect(performance.now() - start).toBeLessThan(5000)
  })
})

describe('statementAt', () => {
  it('finds the statement under the cursor', () => {
    const script = 'SELECT 1;\nSELECT 2;\nSELECT 3'
    expect(statementAt(script, 'mysql', 12)?.sql).toBe('SELECT 2')
    expect(statementAt(script, 'mysql', script.length)?.sql).toBe('SELECT 3')
    expect(statementAt('  ', 'mysql', 0)).toBeNull()
  })
})

describe('judge', () => {
  it.each<[string, Engine, string]>([
    ['SELECT 1', 'mysql', 'read'],
    ['(SELECT 1) UNION (SELECT 2)', 'mysql', 'read'],
    ['WITH a AS (SELECT 1) SELECT * FROM a', 'postgres', 'read'],
    ['WITH a AS (DELETE FROM t RETURNING *) SELECT * FROM a', 'postgres', 'write'],
    ['WITH a AS (SELECT 1) DELETE FROM t WHERE id IN (SELECT * FROM a)', 'postgres', 'write'],
    ['EXPLAIN DELETE FROM t', 'mysql', 'read'],
    ['EXPLAIN ANALYZE DELETE FROM t WHERE id=1', 'postgres', 'write'],
    ['EXPLAIN (ANALYZE, BUFFERS) SELECT 1', 'postgres', 'read'],
    [`SELECT * FROM t INTO OUTFILE '/tmp/x'`, 'mysql', 'write'],
    ['SELECT * INTO x FROM t', 'postgres', 'write'],
    ['/*!50000 DROP TABLE t */', 'mysql', 'unknown'],
    ['DROP TABLE t', 'mysql', 'schema'],
    ['BEGIN', 'mysql', 'transaction'],
    ['-- hello\nUPDATE t SET a=1 WHERE b=2', 'mysql', 'write'],
  ])('%s (%s) is %s', (sql, engine, effect) => expect(judge(sql, engine).effect).toBe(effect))

  it('warns about changes to every row', () => {
    expect(judge('DELETE FROM t', 'mysql').dangers).toHaveLength(1)
    expect(judge('UPDATE t SET a = (SELECT 1 FROM b WHERE c)', 'mysql').dangers).toHaveLength(1)
    expect(judge('UPDATE t SET a = 1 -- WHERE id = 1', 'mysql').dangers).toHaveLength(1)
    expect(judge('UPDATE t SET a = 1 WHERE id = 1', 'mysql').dangers).toHaveLength(0)
    expect(judge('ALTER TABLE t DROP COLUMN a', 'mysql').dangers).toHaveLength(1)
  })
})

describe('readOnlyObjection', () => {
  it.each([
    'INSERT INTO t VALUES (1)', 'DROP TABLE t', 'CALL p()', 'SET SESSION TRANSACTION READ WRITE', 'START TRANSACTION READ WRITE',
    'SET default_transaction_read_only = off', 'SET GLOBAL x = 1', '/*! DELETE FROM t */', 'WITH x AS (INSERT INTO t VALUES (1) RETURNING 1) SELECT 1',
    'PREPARE a FROM "DELETE FROM t"', 'NONSENSE',
  ])('blocks %s', (sql) => expect(readOnlyObjection(sql, 'postgres') && readOnlyObjection(sql, 'mysql')).toBeTruthy())
  it.each(['SELECT 1', 'SHOW TABLES', 'EXPLAIN SELECT 1', 'BEGIN', 'COMMIT', 'USE shop', 'SET search_path = x'])('allows %s', (sql) =>
    expect(readOnlyObjection(sql, 'mysql')).toBeNull())
})

describe('aiReadObjection', () => {
  it.each<[string, Engine]>([
    ['SELECT * FROM t; DROP TABLE t', 'mysql'], ['DELETE FROM t', 'mysql'], ['SET x = 1', 'mysql'], ['BEGIN', 'postgres'], ['', 'mysql'],
    ['SELECT pg_terminate_backend(1)', 'postgres'], ['SELECT "pg_read_file"(\'/etc/passwd\')', 'postgres'], ['SELECT pg_catalog.lo_export /* x */ (1, 2)', 'postgres'],
    [`SELECT U&"pg_\\0072ead_file"('x')`, 'postgres'], [`SELECT LOAD_FILE('/etc/passwd')`, 'mysql'], [`SELECT 1 UNION (SELECT 2 INTO OUTFILE '/tmp/x')`, 'mysql'],
    ['/*!50000 SELECT 1 */', 'mysql'], ['EXPLAIN ANALYZE DELETE FROM t', 'postgres'], [`SELECT set_config('a', 'b', false)`, 'postgres'],
  ])('refuses %s', (sql, engine) => expect(aiReadObjection(sql, engine)).toBeTruthy())
  it.each<[string, Engine]>([['SELECT sleep, get_lock FROM health', 'mysql'], ['WITH a AS (SELECT 1) SELECT * FROM a;', 'postgres'], ['SHOW TABLES', 'mysql'], ['EXPLAIN SELECT 1', 'mysql']])(
    'allows %s', (sql, engine) => expect(aiReadObjection(sql, engine)).toBeNull())
})

describe('literal and quoteIdent', () => {
  it('cannot be broken out of', () => {
    expect(literal(`'; DROP TABLE x; --`, 'text', 'mysql')).toBe(`'''; DROP TABLE x; --'`)
    expect(literal(`\\'`, 'text', 'mysql')).toBe('_utf8mb4 0x5c27')
    expect(literal(`\\'`, 'text', 'mysql', true)).toBe(`'\\\\'''`)
    expect(literal(`\\'`, 'text', 'postgres')).toBe(`E'\\\\'''`)
    expect(() => literal('1 OR 1=1', 'number', 'mysql')).toThrow()
    expect(() => literal('0x41 OR 1', 'binary', 'mysql')).toThrow()
    expect(quoteIdent('a`b', 'mysql')).toBe('`a``b`')
    expect(quoteIdent('a"b', 'postgres')).toBe('"a""b"')
  })
  it('keeps big numbers exact', () => expect(literal('9223372036854775807', 'number', 'mysql')).toBe('9223372036854775807'))
})

describe('redact', () => {
  it('hides passwords', () => {
    for (const sql of [`CREATE USER a IDENTIFIED BY 'hunter2'`, `ALTER USER a IDENTIFIED WITH x BY "hunter2"`, `ALTER ROLE a PASSWORD 'hunter2'`, `SET PASSWORD = 'hunter2'`]) {
      expect(redact(sql)).not.toContain('hunter2')
    }
  })
})

describe('asScript', () => {
  it('sees DELIMITER after a comment', () => {
    expect(split('-- about this\nDELIMITER //\nCREATE EVENT e DO BEGIN a; b; END//\nDELIMITER ;\nSELECT 1')).toEqual(['CREATE EVENT e DO BEGIN a; b; END', 'SELECT 1'])
  })

  it('keeps the body of a routine in one piece', () => {
    const body = "CREATE PROCEDURE p()\nBEGIN\n  SELECT 'a//b';\n  SELECT 2;\nEND"
    const { text, lead } = asScript(body, 'mysql')
    expect(splitStatements(text, 'mysql').map((s) => s.sql)).toEqual([body])
    expect(text.slice(lead)).toBe(body)
    expect(asScript('SELECT 1', 'mysql')).toEqual({ text: 'SELECT 1', lead: 0 })
  })
})

describe('T-SQL', () => {
  const parts = (sql: string): string[] => split(sql, 'mssql')
  it('splits at GO and semicolons, but keeps what belongs together', () => {
    expect(parts('SELECT 1; SELECT 2\nGO\nSELECT 3 -- go\n  go -- next\nSELECT 4')).toEqual(['SELECT 1', 'SELECT 2', 'SELECT 3 -- go', 'SELECT 4'])
    expect(parts('DECLARE @a int = 1; SELECT @a; SELECT 2\nGO\nSELECT 3; SELECT 4')).toEqual(['DECLARE @a int = 1; SELECT @a; SELECT 2', 'SELECT 3', 'SELECT 4'])
    expect(parts('SELECT 1; BEGIN TRY SELECT 1; END TRY BEGIN CATCH THROW; END CATCH')).toHaveLength(2)
    expect(parts('BEGIN TRAN; UPDATE t SET a = 1; COMMIT')).toHaveLength(3)
    expect(parts('DROP TABLE IF EXISTS a; DROP VIEW IF EXISTS b')).toHaveLength(2)
    expect(parts('CREATE OR ALTER PROC p AS SELECT 1; SELECT 2;\nGO\nEXEC p')).toEqual(['CREATE OR ALTER PROC p AS SELECT 1; SELECT 2;', 'EXEC p'])
    expect(parts("SELECT [a;]]b], 'c''; d', \"e;f\" /* ; /* ; */ ; */; SELECT 2")).toHaveLength(2)
  })
  it.each([
    ['SELECT * FROM t', 'read'], ['WITH a AS (SELECT 1 x) SELECT * FROM a', 'read'], ['SELECT 1 DELETE FROM t', 'write'], ['WITH a AS (SELECT 1 x) UPDATE a SET x = 2', 'write'], ['SELECT * INTO b FROM a', 'write'],
    ['SELECT 1 EXEC p', 'unknown'], ['sp_who', 'unknown'], ['DECLARE @a int DROP TABLE t', 'schema'], ['SELECT * FROM OPENROWSET(BULK N\'x\', SINGLE_BLOB) a', 'unknown'], ['SELECT 1 COMMIT', 'transaction'],
    ['SELECT [delete], "drop", \'update\' FROM t -- exec', 'read'], ['SELECT * FROM a INNER MERGE JOIN b ON a.x = b.x OPTION (MERGE JOIN, USE HINT (\'x\'))', 'read'], ['SELECT * FROM t WITH (UPDLOCK)', 'read'], ['SET NOCOUNT ON', 'session'], ['CREATE PROC p AS DELETE FROM t', 'schema'],
    ['SHUTDOWN', 'unknown'], ['MERGE a USING b ON a.x = b.x WHEN MATCHED THEN DELETE;', 'write'], ['DENY SELECT ON t TO u', 'schema'], ['SELECT 1 KILL 50', 'unknown'],
  ])('judges %s', (sql, effect) => expect(judge(sql, 'mssql').effect).toBe(effect))
  it('warns before every row changes', () => {
    expect(judge('SELECT 1 DELETE FROM t', 'mssql').dangers).toHaveLength(1)
    expect(judge('UPDATE t SET a = 1 DELETE FROM t WHERE a = 1', 'mssql').dangers).toHaveLength(1)
    expect(judge('UPDATE t SET a = 1 WHERE b = 2', 'mssql').dangers).toEqual([])
    expect(judge('CREATE TABLE a (b int REFERENCES c (d) ON DELETE CASCADE)', 'mssql').dangers).toEqual([])
    expect(judge('MERGE a USING b ON a.x = b.x WHEN MATCHED THEN DELETE;', 'mssql').dangers).toEqual([])
    expect(judge('DROP TABLE t', 'mssql').dangers).toHaveLength(1)
  })
  it('refuses what an AI tool may not read', () => {
    expect(aiReadObjection('SELECT * FROM t', 'mssql')).toBeNull()
    for (const sql of ['SELECT 1 SELECT 2 DELETE FROM t', "SELECT * FROM sys.fn_get_audit_file('x', NULL, NULL)", "SELECT * FROM [sys].[fn_trace_gettable]('x', 1)", 'SELECT 1; SELECT 2']) expect(aiReadObjection(sql, 'mssql'), sql).not.toBeNull()
  })
  it('writes names and values', () => {
    expect(quoteIdent('a]b', 'mssql')).toBe('[a]]b]')
    expect(literal("it's \\ ñ", 'text', 'mssql')).toBe("N'it''s \\ ñ'")
    expect(literal('a\\\nb', 'text', 'mssql')).toBe('CONVERT(nvarchar(max), 0x61005c000a006200)')
    expect(() => literal('1; DROP TABLE t', 'number', 'mssql')).toThrow()
    expect(() => literal('0x0', 'binary', 'mssql')).toThrow()
  })
  it('hides passwords', () => {
    expect(redact("CREATE LOGIN a WITH PASSWORD = N'topsecret'")).not.toContain('topsecret')
    expect(redact("CREATE LOGIN a WITH PASSWORD = 'topsecret\\'")).not.toContain('topsecret')
    expect(redact("CREATE CREDENTIAL a WITH IDENTITY = 'x', SECRET = 'topsecret'")).not.toContain('topsecret')
    expect(redact("ALTER LOGIN a WITH PASSWORD = 'topsecret' OLD_PASSWORD = 'older'")).not.toMatch(/topsecret|older/)
  })
})

it('lets AI tools explain a plain read on every SQL database', () => {
  for (const [engine, style] of [['mysql', 'mysql'], ['mysql', 'mariadb'], ['mysql', 'table'], ['postgres', 'postgres'], ['sqlite', 'sqlite'], ['mssql', 'mssql'], ['clickhouse', 'clickhouse'], ['duckdb', 'duckdb']] as const) {
    expect(aiReadObjection(explainSql('WITH a AS (SELECT 1 AS n) SELECT n FROM a', style, false), engine), style).toBeNull()
  }
})
