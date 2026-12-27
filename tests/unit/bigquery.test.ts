import { describe, expect, it } from 'vitest'
import { readBigqueryError, tableSql } from '../../src/core/bigquery'
import { parseProfile } from '../../src/main/validate'
import { bigqueryOptions, bigqueryTyped, readMoment, readSize } from '../../src/shared/bigquery'
import { alterTableSql, draftFrom } from '../../src/shared/ddl'
import { aiReadObjection, judge, literal, qualified, readOnlyObjection, splitStatements, tokenize } from '../../src/shared/sql'
import type { TableDetail } from '../../src/shared/types'
import { parseConnectionUrl } from '../../src/shared/url'

const split = (sql: string): string[] => splitStatements(sql, 'bigquery').map((s) => s.sql)
const effect = (sql: string): string => judge(sql, 'bigquery').effect

describe('BigQuery SQL', () => {
  it('reads every kind of text and comment', () => {
    const kinds = (sql: string): string[] => tokenize(sql, 'bigquery').map((t) => `${t.kind} ${t.text}`)
    expect(kinds(`"a;'b" '''it's; "x"''' 'c\\'d' # rest ; of line`)).toEqual([`string "a;'b"`, `string '''it's; "x"'''`, `string 'c\\'d'`, 'comment # rest ; of line'])
    expect(kinds('`my-shop.x`.y')).toEqual(['ident `my-shop.x`', 'symbol .', 'word y'])
    expect(split(`SELECT '' AS a; SELECT "" AS b`)).toHaveLength(2)
  })

  it('splits plain statements, and keeps together what belongs together', () => {
    expect(split('SELECT 1; SELECT CASE WHEN a THEN IF(b, 1, 2) END FROM t; -- end\n')).toEqual(['SELECT 1', 'SELECT CASE WHEN a THEN IF(b, 1, 2) END FROM t'])
    expect(split('SELECT 1; DECLARE x INT64; SET x = 1; SELECT x;')).toEqual(['SELECT 1', 'DECLARE x INT64; SET x = 1; SELECT x'])
    expect(split('CREATE TEMP TABLE a AS SELECT 1; SELECT * FROM a')).toHaveLength(1)
    expect(split('CREATE OR REPLACE TEMP FUNCTION f(x INT64) AS (x); SELECT f(1)')).toHaveLength(1)
    expect(split('BEGIN TRANSACTION; DELETE FROM a WHERE x = 1; COMMIT')).toHaveLength(1)
    expect(split('IF a > 1 THEN SELECT 1; ELSE SELECT 2; END IF; SELECT 3')).toEqual(['IF a > 1 THEN SELECT 1; ELSE SELECT 2; END IF', 'SELECT 3'])
    expect(split('CREATE PROCEDURE s.p() BEGIN IF TRUE THEN SELECT 1; END IF; SELECT 2; END; SELECT 3')).toHaveLength(2)
    expect(split('LOOP SELECT 1; WHILE TRUE DO SELECT 2; END WHILE; END LOOP; SELECT 3')).toHaveLength(2)
    expect(split('MERGE a USING b ON a.x = b.x WHEN MATCHED THEN UPDATE SET y = 1; SELECT 1')).toHaveLength(2)
  })

  it('knows what a statement does, also inside a script', () => {
    expect(effect('SELECT 1')).toBe('read')
    expect(effect('WITH a AS (SELECT 1) SELECT * FROM a')).toBe('read')
    expect(effect('FROM shop.orders |> WHERE paid |> DROP total')).toBe('read')
    expect(effect('FROM shop.orders |> INSERT INTO shop.copy')).toBe('write')
    expect(effect('SELECT * FROM a |> CREATE TABLE b')).toBe('schema')
    expect(effect("EXPORT DATA OPTIONS (uri = 'gs://x/*.csv') AS SELECT 1")).toBe('write')
    expect(effect('DECLARE x INT64; SELECT x')).toBe('read')
    expect(effect('DECLARE x INT64; INSERT INTO a VALUES (x)')).toBe('write')
    expect(effect('BEGIN DROP TABLE a; END')).toBe('schema')
    expect(effect("DECLARE x STRING; EXECUTE IMMEDIATE x")).toBe('unknown')
    expect(judge('DECLARE x INT64; DELETE FROM a', 'bigquery').dangers).toEqual(['It deletes every row, because it has no WHERE clause.'])
    expect(readOnlyObjection('BEGIN DELETE FROM a WHERE TRUE; END', 'bigquery')).toContain('read-only')
  })

  it('keeps AI from asking other services', () => {
    expect(aiReadObjection('SELECT GENERATE_UUID(), IF(a, 1, 2) FROM t', 'bigquery')).toBeNull()
    expect(aiReadObjection("SELECT * FROM EXTERNAL_QUERY('c', 'SELECT 1')", 'bigquery')).toContain('EXTERNAL_QUERY')
    expect(aiReadObjection("SELECT AI.IF('x') FROM t", 'bigquery')).toContain('AI.IF')
    expect(aiReadObjection('SELECT * FROM ML.GENERATE_TEXT(MODEL m, TABLE t)', 'bigquery')).toContain('GENERATE_TEXT')
  })

  it('writes names and values', () => {
    expect(qualified('my-shop-1.sales', 'a`b', 'bigquery')).toBe('`my-shop-1`.`sales`.`a\\`b`')
    expect(literal("it's \\ \n", 'text', 'bigquery')).toBe("'it\\'s \\\\ \\n'")
    expect(literal('0x00ff', 'binary', 'bigquery')).toBe("FROM_HEX('00ff')")
    expect(() => literal('1; DROP TABLE a', 'number', 'bigquery')).toThrow('is not a number')
    expect(bigqueryTyped('["a", null]', 'ARRAY<STRING>')).toBe("ARRAY<STRING>['a', NULL]")
    expect(bigqueryTyped('[{"n": 9007199254740993, "sku": "x"}]', 'ARRAY<STRUCT<sku STRING, n INT64>>')).toBe("ARRAY<STRUCT<sku STRING, n INT64>>[STRUCT<sku STRING, n INT64>('x', 9007199254740993)]")
    expect(() => bigqueryTyped('nope', 'ARRAY<STRING>')).toThrow('is not JSON')
    expect(bigqueryTyped('POINT(1 2)', 'GEOGRAPHY')).toBe("ST_GEOGFROMTEXT('POINT(1 2)')")
  })

  it('reads sizes and moments', () => {
    expect([0, 1023, 1024, 10 * 1024 ** 2, 1.234 * 1024 ** 4].map(readSize)).toEqual(['0 bytes', '1,023 bytes', '1 KB', '10 MB', '1.23 TB'])
    expect(['0', '1500000', '-1', '1767323045678901'].map(readMoment)).toEqual(['1970-01-01 00:00:00+00', '1970-01-01 00:00:01.5+00', '1969-12-31 23:59:59.999999+00', '2026-01-02 03:04:05.678901+00'])
  })

  it('reads the settings of a connection, and refuses what makes no sense', () => {
    expect(bigqueryOptions('project=my-shop-1234&limit=2.5&also=a-project-1%2C%20b-project-2')).toEqual({ project: 'my-shop-1234', limit: '2.5', also: 'a-project-1, b-project-2' })
    expect(() => bigqueryOptions('project=My%20Shop')).toThrow('is not the ID')
    expect(() => bigqueryOptions('limit=lots')).toThrow('number of GB')
    expect(() => bigqueryOptions('color=red')).toThrow('color is not a setting')
    expect(parseConnectionUrl('bigquery://my-shop-1234/sales?credentials_path=/home/me/key.json&location=EU')).toMatchObject({ engine: 'bigquery', host: 'bigquery.googleapis.com', port: 443, database: 'sales', options: 'project=my-shop-1234&key=%2Fhome%2Fme%2Fkey.json&location=EU' })
    expect(parseConnectionUrl('jdbc:bigquery://https://www.googleapis.com/bigquery/v2:443;ProjectId=my-shop-1234;OAuthType=0;OAuthPvtKeyPath=/k.json;DefaultDataset=sales')).toMatchObject({ database: 'sales', options: 'project=my-shop-1234&key=%2Fk.json' })
    const profile = parseProfile({ id: 'a', name: '', engine: 'bigquery', host: 'bigquery.googleapis.com', port: 443, user: 'x', database: '', environment: 'development', options: 'project=my-shop-1234', startSql: 'SELECT 1', tls: { mode: 'prefer' }, connectTimeoutMs: 10_000, statementTimeoutMs: 0 })
    expect(profile).toMatchObject({ name: 'my-shop-1234', user: '', options: 'project=my-shop-1234' })
    expect(profile.startSql).toBeUndefined()
  })

  it('finds the place of a mistake, and explains the limit', () => {
    const answer = (reason: string, message: string): string => JSON.stringify({ error: { message, errors: [{ reason, message }] } })
    expect(readBigqueryError(400, answer('invalidQuery', 'Unrecognized name: totl at [2:3]'), 'SELECT\n  totl').info).toEqual({ message: 'Unrecognized name: totl', code: 'invalidQuery', position: 9 })
    expect(readBigqueryError(400, answer('bytesBilledLimitExceeded', 'Query exceeded limit for bytes billed: 1. 53687091200 or higher required.')).message).toContain('it would read 50 GB')
    expect(readBigqueryError(502, '<html>').message).toContain('answered 502')
  })

  it('writes tables and their changes', () => {
    expect(tableSql('s', 'log', { schema: { fields: [{ name: 'a', type: 'STRING' }] }, timePartitioning: { type: 'DAY', expirationMs: '86400000' }, requirePartitionFilter: true })).toBe('CREATE TABLE `s`.`log` (\n  `a` STRING\n)\nPARTITION BY DATE(_PARTITIONTIME)\nOPTIONS (partition_expiration_days = 1, require_partition_filter = TRUE)')
    const column = { kind: 'text' as const, nullable: false, default: null, primaryKey: false, generated: false, autoIncrement: false, comment: '' }
    const detail: TableDetail = { schema: 's', name: 't', kind: 'table', columns: [{ ...column, name: 'a', type: 'INT64' }, { ...column, name: 'b', type: 'STRING' }], indexes: [{ name: 'partitions', columns: ['a'], unique: false, primary: false, method: 'x' }], foreignKeys: [], referencedBy: [], rowKey: [] }
    const before = draftFrom(detail, 'bigquery', '')
    const after = structuredClone(before)
    expect(alterTableSql('s', before, after, 'bigquery')).toEqual([])
    Object.assign(after.columns[0]!, { type: 'NUMERIC', nullable: true, comment: "it's" })
    after.columns.splice(1, 1, { ...after.columns[1]!, id: 'n', from: null, name: 'c', default: "'x'" })
    after.name = 'u'
    expect(alterTableSql('s', before, after, 'bigquery')).toEqual([
      'ALTER TABLE `s`.`t` DROP COLUMN `b`', 'ALTER TABLE `s`.`t` ALTER COLUMN `a` SET DATA TYPE NUMERIC', 'ALTER TABLE `s`.`t` ALTER COLUMN `a` DROP NOT NULL', "ALTER TABLE `s`.`t` ALTER COLUMN `a` SET OPTIONS (description = 'it\\'s')",
      'ALTER TABLE `s`.`t` ADD COLUMN `c` STRING', "ALTER TABLE `s`.`t` ALTER COLUMN `c` SET DEFAULT 'x'", 'ALTER TABLE `s`.`t` RENAME TO `u`',
    ])
  })
})
