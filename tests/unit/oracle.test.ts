import { expect, it } from 'vitest'
import { convertTable } from '../../src/shared/convert'
import { alterTableSql, createTableSql, draftFrom } from '../../src/shared/ddl'
import { lineCommand, oracleLiteral, oracleOutside, oracleValue, oracleWord, plainColumns, unitOf } from '../../src/shared/oracle'
import { findParams } from '../../src/shared/params'
import { privacyObjection } from '../../src/shared/privacy'
import { aiReadObjection, judge, readOnlyObjection, splitStatements } from '../../src/shared/sql'
import type { TableColumn, TableDetail } from '../../src/shared/types'
import { parseConnectionUrl } from '../../src/shared/url'

const split = (sql: string): string[] => splitStatements(sql, 'oracle').map((s) => s.sql.trim())
const column = (name: string, type: string, extra: Partial<TableColumn> = {}): TableColumn => ({ name, type, kind: /char|clob/.test(type) ? 'text' : /number/.test(type) ? 'number' : 'temporal', nullable: true, defaultValue: null, primaryKey: false, autoIncrement: false, generated: false, comment: '', ...extra }) as TableColumn
const orders: TableDetail = {
  schema: 'SHOP', name: 'ORDERS', kind: 'table', foreignKeys: [], referencedBy: [], rowKey: ['ID'],
  columns: [column('ID', 'number(19)', { primaryKey: true, nullable: false, autoIncrement: true }), column('NOTE', 'varchar2(40 char)'), column('MADE', 'date')],
  indexes: [{ name: 'PK_ORDERS', columns: ['ID'], unique: true, primary: true, method: 'normal' }],
} as TableDetail

it('splits scripts as SQL*Plus does', () => {
  expect(split('SELECT 1 FROM dual; SELECT 2 FROM dual\n/\n')).toEqual(['SELECT 1 FROM dual', 'SELECT 2 FROM dual'])
  expect(split('SELECT 4 / 2 FROM dual;')).toEqual(['SELECT 4 / 2 FROM dual'])
  const block = 'DECLARE\n  x NUMBER;\nBEGIN\n  IF x > 1 THEN x := 2; END IF;\n  BEGIN NULL; END;\nEND;'
  expect(split(`${block}\n/\nSELECT 1 FROM dual;`)).toEqual([block, 'SELECT 1 FROM dual'])
  expect(split(`${block} SELECT 1 FROM dual;`)).toEqual([block, 'SELECT 1 FROM dual'])
  const pack = 'CREATE OR REPLACE PACKAGE BODY p IS\n  PROCEDURE a IS BEGIN NULL; END;\n  FUNCTION b RETURN NUMBER IS BEGIN RETURN 1; END;\nEND;'
  expect(split(`${pack}\n/\nDROP PACKAGE p;`)).toEqual([pack, 'DROP PACKAGE p'])
  expect(split(`SELECT q'[it's; here]' FROM dual; SELECT nq'{a}' FROM dual`)).toEqual([`SELECT q'[it's; here]' FROM dual`, `SELECT nq'{a}' FROM dual`])
  expect(split(`CREATE TRIGGER t BEFORE INSERT ON o FOR EACH ROW BEGIN :NEW.id := 1; END;\n/\nSELECT 1 FROM dual`)).toHaveLength(2)
})

it('understands the lines that end by themselves', () => {
  expect(split(`SET SERVEROUTPUT ON\nSET LINESIZE 200;\nEXEC p('a;b')\nDESC orders\nPROMPT done\nSELECT 1 FROM dual;`)).toEqual(['SET SERVEROUTPUT ON', 'SET LINESIZE 200', `EXEC p('a;b')`, 'DESC orders', 'PROMPT done', 'SELECT 1 FROM dual'])
  expect(split('UPDATE t\nSET feedback = 1;')).toEqual(['UPDATE t\nSET feedback = 1'])
  expect(split('SET TRANSACTION READ ONLY;')).toEqual(['SET TRANSACTION READ ONLY'])
  expect(lineCommand('exec p(1)')).toEqual({ run: 'BEGIN p(1); END;' })
  expect(lineCommand('desc shop."Mixed"')).toEqual({ describe: { schema: 'SHOP', name: 'Mixed' } })
  expect(lineCommand('set echo off')).toEqual({ ignored: true })
  expect(lineCommand('-- a note\n/* and one */ SET DEFINE OFF')).toEqual({ ignored: true })
  expect(lineCommand('SET ROLE admin')).toBeNull()
  expect(lineCommand('SELECT 1 FROM dual')).toBeNull()
  expect(judge('EXEC p(1)', 'oracle').effect).toBe('write')
  expect(judge('DESC orders', 'oracle').effect).toBe('read')
})

it('judges what a statement does', () => {
  const effect = (sql: string) => judge(sql, 'oracle').effect
  expect(effect('SELECT * FROM t')).toBe('read')
  expect(effect('BEGIN p; END;')).toBe('write')
  expect(effect("BEGIN EXECUTE IMMEDIATE 'DROP TABLE t'; END;")).toBe('unknown')
  expect(effect('CREATE OR REPLACE FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END;')).toBe('schema')
  expect(effect('WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END; SELECT f FROM dual')).toBe('unknown')
  expect(effect('MERGE INTO t USING s ON (t.id = s.id) WHEN MATCHED THEN UPDATE SET a = 1')).toBe('write')
  expect(judge('BEGIN DELETE FROM t; UPDATE t SET a = 1 WHERE id = 1; END;', 'oracle').dangers).toEqual(['It deletes every row of a table, because it has no WHERE clause.'])
  expect(judge('DROP TABLE t', 'oracle').dangers).toHaveLength(1)
  for (const sql of ['BEGIN p; END;', 'DELETE FROM t', 'EXEC p']) expect(readOnlyObjection(sql, 'oracle'), sql).toBeTruthy()
  for (const sql of ["SELECT utl_http.request('http://x') FROM dual", 'SELECT * FROM t@far', "SELECT dbms_pipe.receive_message('a', 9) FROM dual"]) expect(oracleOutside(sql), sql).toBeTruthy()
  expect(aiReadObjection('SELECT dbms_random.value FROM dual', 'oracle')).toBeNull()
  for (const sql of ['SELECT note FROM orders', 'SELECT * FROM orders', 'SELECT id FROM payroll']) expect(privacyObjection(sql, 'oracle', { tables: ['PAYROLL'], columns: ['NOTE'] }), sql).toBeTruthy()
})

it('writes values', () => {
  expect(oracleLiteral("it's", 'text')).toBe("'it''s'")
  expect(oracleLiteral('2024-05-06', 'temporal')).toBe("DATE '2024-05-06'")
  expect(oracleLiteral('2024-05-06 07:08', 'temporal')).toBe("TO_DATE('2024-05-06 07:08:00', 'YYYY-MM-DD HH24:MI:SS')")
  expect(oracleLiteral('2024-05-06T07:08:09.5+0530', 'temporal')).toBe("TIMESTAMP '2024-05-06 07:08:09.5 +05:30'")
  expect(oracleLiteral('1e300', 'number')).toBe('1e300d')
  expect(oracleLiteral('0x00ff', 'binary')).toBe("HEXTORAW('00ff')")
  expect(() => oracleLiteral('1; DROP', 'number')).toThrow('is not a number')
  expect(() => oracleLiteral(`0x${'00'.repeat(3000)}`, 'binary')).toThrow('2000 bytes')
  const long = oracleLiteral('😀'.repeat(3000), 'text')
  expect(long.startsWith("TO_CLOB('😀")).toBe(true)
  expect([...long.matchAll(/TO_CLOB\('([^']*)'\)/g)].map((m) => m[1]).join('')).toBe('😀'.repeat(3000))
  expect(oracleValue('"A"', 'number(5,2)', false)).toContain('TM9')
  expect([oracleWord('orders'), oracleWord('Orders'), oracleWord('my table')]).toEqual(['ORDERS', 'Orders', 'my table'])
})

it('finds names', () => {
  expect(unitOf('CREATE OR REPLACE PACKAGE BODY shop."p" IS END;')).toEqual({ schema: 'SHOP', name: 'p', type: 'PACKAGE BODY' })
  expect(unitOf('CREATE TABLE t (a NUMBER)')).toBeNull()
  expect(plainColumns('SELECT id, o.note AS x, UPPER(note), rownum FROM orders o', ['ID', 'NOTE'])).toEqual(['ID', 'NOTE', null, null])
  expect(plainColumns('SELECT DISTINCT id FROM orders', ['ID'])).toBeNull()
  expect(findParams('SELECT * FROM t WHERE a = :who', 'oracle').map((p) => p.name)).toEqual(['who'])
  expect(findParams('CREATE TRIGGER t BEFORE INSERT ON o FOR EACH ROW BEGIN :NEW.id := 1; END;', 'oracle')).toEqual([])
})

it('makes and changes tables', () => {
  const draft = draftFrom(orders, 'oracle', '')
  const made = createTableSql('SHOP', draft, 'oracle').join('\n')
  expect(made).toContain('CREATE TABLE "SHOP"."ORDERS"')
  expect(made).toMatch(/"ID" number\(19\) GENERATED BY DEFAULT ON NULL AS IDENTITY NOT NULL/)
  const after = { ...draft, columns: draft.columns.map((c) => (c.name === 'NOTE' ? { ...c, name: 'remark', type: 'varchar2(80 char)' } : c)) }
  const changes = alterTableSql('SHOP', draft, after, 'oracle').join('\n')
  expect(changes).toContain('RENAME COLUMN "NOTE" TO "REMARK"')
  expect(changes).toContain('varchar2(80 char)')
  expect(changes.match(/ALTER TABLE/g)).toHaveLength(2)
  const moved = convertTable(orders, draft, 'oracle', 'postgres')
  expect(moved.draft.columns.map((c) => `${c.name} ${c.type}`)).toEqual(['id bigint', 'note text', 'made timestamp(0)'])
})

it('reads addresses', () => {
  const same = { engine: 'oracle', host: 'db.example.com', port: 1522, database: 'SALES', user: 'scott', password: 'ti/ger' }
  expect(parseConnectionUrl('jdbc:oracle:thin:scott/ti/ger@//db.example.com:1522/SALES')).toMatchObject(same)
  expect(parseConnectionUrl('oracle://scott:ti%2Fger@db.example.com:1522/SALES')).toMatchObject(same)
  expect(parseConnectionUrl('oracle+oracledb://scott:ti%2Fger@db.example.com:1522/?service_name=SALES')).toMatchObject(same)
  expect(parseConnectionUrl('jdbc:oracle:thin:@db.example.com:1521:ORCL')).toMatchObject({ engine: 'oracle', database: 'ORCL', user: '' })
  expect(parseConnectionUrl('scott/ti/ger@db.example.com:1522/SALES')).toMatchObject(same)
  expect(parseConnectionUrl('jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS=(PROTOCOL=TCPS)(HOST=db.example.com)(PORT=2484))(CONNECT_DATA=(SERVICE_NAME=SALES)))')).toMatchObject({ host: 'db.example.com', port: 2484, database: 'SALES', tls: { mode: 'verify' } })
  expect(parseConnectionUrl('jdbc:oracle:thin:@tcps://db.example.com:2484/SALES?ssl_server_dn_match=no')).toMatchObject({ port: 2484, tls: { mode: 'require' } })
})
