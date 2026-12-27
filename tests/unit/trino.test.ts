import { describe, expect, it } from 'vitest'
import { readTrinoError } from '../../src/core/trino'
import { parseProfile } from '../../src/main/validate'
import { alterTableSql, blankTable, createTableSql, draftFrom } from '../../src/shared/ddl'
import { readPlan } from '../../src/shared/plan'
import { callScript, dropSql, editScript, newScript } from '../../src/shared/routines'
import { aiReadObjection, judge, literal, outsideObjection, readOnlyObjection, splitStatements, tokenize, typedLiteral } from '../../src/shared/sql'
import { trinoKind, trinoValue } from '../../src/shared/trino'
import type { TableDetail } from '../../src/shared/types'
import { parseConnectionUrl } from '../../src/shared/url'

const split = (sql: string): string[] => splitStatements(sql, 'trino').map((s) => s.sql)
const effect = (sql: string): string => judge(sql, 'trino').effect

describe('Trino SQL', () => {
  it('reads texts and names, where a backslash means nothing', () => {
    expect(tokenize(`'a\\' "b""c" -- x`, 'trino').map((t) => `${t.kind} ${t.text}`)).toEqual([`string 'a\\'`, 'ident "b""c"', 'comment -- x'])
    expect(split("SELECT ';'; SELECT CASE WHEN a THEN 1 END; -- end\n")).toEqual(["SELECT ';'", 'SELECT CASE WHEN a THEN 1 END'])
  })
  it('keeps the body of a function in one piece', () => {
    const body = 'FUNCTION f(a bigint) RETURNS bigint BEGIN DECLARE x bigint; IF a > 1 THEN SET x = 1; ELSE SET x = CASE WHEN a = 0 THEN 1 ELSE 2 END; END IF; WHILE x < 5 DO SET x = x + 1; END WHILE; RETURN x; END'
    expect(split(`CREATE ${body}; SELECT 1`)).toEqual([`CREATE ${body}`, 'SELECT 1'])
    expect(split(`WITH ${body} SELECT f(1); SELECT 1`)).toEqual([`WITH ${body} SELECT f(1)`, 'SELECT 1'])
    expect(split('SELECT if(a, 1, 2) FROM t; START TRANSACTION; COMMIT')).toHaveLength(3)
  })
  it('knows what a statement does', () => {
    for (const sql of ['SELECT 1', 'SHOW CATALOGS', 'DESCRIBE a', 'TABLE a', 'VALUES 1', 'EXPLAIN DELETE FROM a', 'EXPLAIN ANALYZE SELECT 1', 'WITH x AS (SELECT 1) SELECT * FROM x']) expect([sql, effect(sql)]).toEqual([sql, 'read'])
    for (const sql of ['CALL a.b.c()', 'EXECUTE q', 'EXECUTE IMMEDIATE \'DROP TABLE a\'', 'DENY SELECT ON a TO b']) expect([sql, effect(sql)]).toEqual([sql, 'unknown'])
    expect(['INSERT INTO a SELECT 1', 'EXPLAIN ANALYZE DELETE FROM a WHERE b = 1', 'MERGE INTO a USING b ON 1 = 1 WHEN MATCHED THEN DELETE'].map(effect)).toEqual(['write', 'write', 'write'])
    expect(['REFRESH MATERIALIZED VIEW a', 'ALTER TABLE a EXECUTE optimize'].map(effect)).toEqual(['schema', 'schema'])
    expect(judge('DELETE FROM a', 'trino').dangers).toHaveLength(1)
    expect(readOnlyObjection('USE a.b', 'trino')).toBeNull()
    expect(readOnlyObjection('SET ROLE admin IN a', 'trino')).toContain('read-only')
    expect(readOnlyObjection('CALL a.b.c()', 'trino')).toContain('read-only')
  })
  it('does not let an AI tool reach other servers with a query', () => {
    expect(aiReadObjection('SELECT count(*) FROM a.b.c', 'trino')).toBeNull()
    for (const sql of ["SELECT * FROM TABLE(pg.system.query(query => 'DELETE FROM a RETURNING 1'))", `SELECT * FROM TABLE(pg.system."query"(query => 'x'))`, "SELECT * FROM TABLE(es.system.raw_query(schema => 'a', index => 'b', query => 'c'))", 'SELECT * FROM U&"\\0061"']) expect([sql, typeof aiReadObjection(sql, 'trino')]).toEqual([sql, 'string'])
    expect(outsideObjection('SELECT query FROM system.runtime.queries', 'trino')).toBeNull()
  })
  it('writes values with their types', () => {
    const typed = (value: string | null, type: string): string => typedLiteral(value, { kind: trinoKind(type), type }, 'trino')
    expect(literal("a'\\b", 'text', 'trino')).toBe("'a''\\b'")
    expect([typed('5', 'bigint'), typed('NaN', 'double'), typed('-Infinity', 'real'), typed('0xAB', 'varbinary'), typed('1', 'boolean'), typed(null, 'json')]).toEqual(['5', 'nan()', '-infinity()', "X'AB'", 'TRUE', 'NULL'])
    expect(typed('2026-01-31', 'date')).toBe("CAST('2026-01-31' AS date)")
    expect(typed('[1]', 'array(integer)')).toBe("CAST(json_parse('[1]') AS array(integer))")
    expect(typed('{"a":1}', 'json')).toBe(`json_parse('{"a":1}')`)
    expect(() => typed('1; DROP', 'bigint')).toThrow('not a number')
    expect(() => typed('hello', 'varbinary')).toThrow('hex')
  })
  it('puts back the names of the parts of a row', () => {
    const type = { rawType: 'row', arguments: [{ kind: 'NAMED_TYPE', value: { fieldName: { name: 'a' }, typeSignature: { rawType: 'bigint' } } }, { kind: 'NAMED_TYPE', value: { fieldName: null, typeSignature: { rawType: 'bigint' } } }] }
    expect(trinoValue([1, 2], type)).toEqual([1, 2])
    expect(trinoValue([1], { rawType: 'row', arguments: [type.arguments[0]!] })).toEqual({ a: 1 })
    expect(trinoValue({ k: [1] }, { rawType: 'map', arguments: [{ kind: 'TYPE', value: { rawType: 'varchar' } }, { kind: 'TYPE', value: { rawType: 'row', arguments: [type.arguments[0]!] } }] })).toEqual({ k: { a: 1 } })
  })
})

describe('Trino tables and routines', () => {
  const detail: TableDetail = {
    schema: 's', name: 't', kind: 'table', indexes: [], foreignKeys: [], referencedBy: [], rowKey: [],
    columns: [{ name: 'a', type: 'integer', kind: 'number', nullable: false, default: null, primaryKey: false, generated: false, autoIncrement: false, comment: '' }],
  }
  it('makes and changes tables', () => {
    expect(createTableSql('s', { ...blankTable('trino'), name: 't', columns: [{ ...blankTable('trino').columns[1]!, name: 'a', comment: "it's", nullable: false, default: "'x'" }] }, 'trino')).toEqual([`CREATE TABLE "s"."t" (\n  "a" varchar DEFAULT 'x' NOT NULL COMMENT 'it''s'\n)`])
    const before = draftFrom(detail, 'trino', '')
    const after = { ...before, name: 'u', columns: [{ ...before.columns[0]!, name: 'b', type: 'bigint', nullable: true, comment: 'c' }, { ...blankTable('trino').columns[1]!, name: 'n' }] }
    expect(alterTableSql('s', before, after, 'trino')).toEqual([
      'ALTER TABLE "s"."t" RENAME COLUMN "a" TO "b"', 'ALTER TABLE "s"."t" ALTER COLUMN "b" SET DATA TYPE bigint', 'ALTER TABLE "s"."t" ALTER COLUMN "b" DROP NOT NULL',
      `COMMENT ON COLUMN "s"."t"."b" IS 'c'`, 'ALTER TABLE "s"."t" ADD COLUMN "n" varchar', 'ALTER TABLE "s"."t" RENAME TO "s"."u"',
    ])
  })
  it('names a function with its catalog', () => {
    const twice = { name: 'twice', kind: 'function', signature: 'bigint, varchar(5)', catalog: 'memory' } as const
    expect(dropSql('trino', 's', twice)).toBe('DROP FUNCTION "memory"."s"."twice"(bigint, varchar(5))')
    expect(callScript('trino', 's', twice)).toBe('SELECT "memory"."s"."twice"(:arg1, :arg2) AS result;\n')
    expect(newScript('trino', 's', 'function', 'memory')).toContain('CREATE FUNCTION "memory"."s"."new_function"(')
    expect(editScript('trino', 's', twice, 'CREATE FUNCTION memory.s.twice(x bigint) RETURNS bigint RETURN x')).toMatch(/^CREATE OR REPLACE FUNCTION/)
  })
  it('joins the parts of a plan that ran on different servers', () => {
    const plan = { 0: { name: 'Output', children: [{ name: 'RemoteSource', descriptor: { sourceFragmentIds: '[1]' }, children: [] }] }, 1: { name: 'TableScan', descriptor: { table: 'tpch:tiny:nation' }, estimates: [{ outputRowCount: 25 }], children: [] } }
    expect(readPlan(['Query Plan'], [[JSON.stringify(plan)]], 'trino')).toMatchObject([{ title: 'Output', children: [{ title: 'Table scan of tiny.nation', estimatedRows: 25, fullScan: true }] }])
  })
  it('says where a mistake is', () => {
    expect(readTrinoError({ message: "line 2:3: Column 'b' cannot be resolved", errorName: 'COLUMN_NOT_FOUND', errorLocation: { lineNumber: 2, columnNumber: 3 } }, 'SELECT a,\n  b').info).toEqual({ message: "Column 'b' cannot be resolved", code: 'COLUMN_NOT_FOUND', position: 12 })
  })
})

describe('Trino addresses', () => {
  it('reads the usual ways to write one', () => {
    expect(parseConnectionUrl('trino://asha@query.example/hive/sales')).toMatchObject({ engine: 'trino', host: 'query.example', port: 8080, user: 'asha', database: 'hive', options: 'schema=sales', tls: { mode: 'prefer' } })
    expect(parseConnectionUrl('jdbc:trino://query.example:8443/hive?user=asha&password=a%26b&SSL=true&SSLVerification=NONE')).toMatchObject({ port: 8443, user: 'asha', password: 'a&b', tls: { mode: 'require' } })
    expect(parseConnectionUrl('jdbc:trino://query.example/?SSL=true&accessToken=x.y.z')).toMatchObject({ port: 443, user: '', password: 'x.y.z', tls: { mode: 'verify' } })
    expect(parseConnectionUrl('trino://a b/')).toBeNull()
  })
  it('keeps only the settings that it knows', () => {
    const base = { id: 'a', name: '', engine: 'trino', host: 'h', port: 8080, user: 'u', database: '', environment: 'development', readOnly: false, tls: { mode: 'prefer' }, ssh: {}, connectTimeoutMs: 5000, statementTimeoutMs: 0 }
    expect(parseProfile({ ...base, options: 'schema=a%20b&x=1' }).options).toBe('schema=a+b')
    expect(parseProfile({ ...base, options: '' }).options).toBeUndefined()
  })
})
