import { describe, expect, it } from 'vitest'
import { databricksTyped, databricksOptions, isDatabricks, readDatabricks } from '../../src/shared/databricks'
import { judge, literal, outsideObjection, splitStatements } from '../../src/shared/sql'
import { parseConnectionUrl } from '../../src/shared/url'

describe('Databricks', () => {
  const host = 'adb-1234567890123456.7.azuredatabricks.net'
  it('fills in the form from the addresses that people have', () => {
    expect(parseConnectionUrl(`jdbc:databricks://${host}:443;httpPath=/sql/1.0/warehouses/abc123def456;AuthMech=3;UID=token;PWD=dapi1;ConnCatalog=main;ConnSchema=sales`)).toMatchObject({ engine: 'databricks', host, port: 443, user: '', password: 'dapi1', database: 'main', options: 'warehouse=abc123def456&schema=sales' })
    expect(parseConnectionUrl(`jdbc:databricks://${host}:443/default;transportMode=http;ssl=1;httpPath=/sql/1.0/endpoints/abc123;AuthMech=11;Auth_Flow=1;OAuth2ClientId=me;OAuth2Secret=s=1`)).toMatchObject({ user: 'me', password: 's=1', options: 'warehouse=abc123' })
    expect(parseConnectionUrl(`databricks://token:dapi2@${host}?http_path=/sql/1.0/warehouses/abc123&catalog=main&schema=x`)).toMatchObject({ user: '', password: 'dapi2', database: 'main', options: 'warehouse=abc123&schema=x' })
    expect(isDatabricks(host) && isDatabricks('dbc-1.cloud.databricks.com') && !isDatabricks('databricks.com.evil.net')).toBe(true)
    expect(() => databricksOptions('warehouse=a b')).toThrow('HTTP path')
  })
  it('writes and reads values', () => {
    expect(literal("it's \\ \n", 'text', 'databricks')).toBe("'it\\'s \\\\ \n'")
    expect(databricksTyped('["a"]', 'array<string>')).toBe(`FROM_JSON('["a"]', 'array<string>')`)
    expect(databricksTyped('{"a": 1}', 'variant')).toBe(`PARSE_JSON('{"a": 1}')`)
    expect(databricksTyped('0x00ff', 'binary')).toBe("X'00ff'")
    expect(['2026-01-02T03:04:05.000Z', '2026-01-02T03:04:05.120Z', '2026-01-02T03:04:05'].map((v) => readDatabricks('timestamp', v))).toEqual(['2026-01-02 03:04:05+00:00', '2026-01-02 03:04:05.12+00:00', '2026-01-02 03:04:05'])
  })
  it('splits and judges its statements', () => {
    expect(splitStatements('SELECT "a;b"; SELECT `c;d`; BEGIN DECLARE x INT; SELECT x; END; SELECT 2', 'databricks').map((s) => s.sql)).toEqual(['SELECT "a;b"', 'SELECT `c;d`', 'BEGIN DECLARE x INT; SELECT x; END', 'SELECT 2'])
    expect(['SELECT 1', 'SHOW TABLES', 'DESCRIBE HISTORY pens', 'OPTIMIZE pens', 'VACUUM pens', "COPY INTO pens FROM 's3://a'", 'BEGIN DELETE FROM pens; END', 'MERGE INTO a USING b ON a.x = b.x WHEN MATCHED THEN DELETE'].map((s) => judge(s, 'databricks').effect === 'read')).toEqual([true, true, true, false, false, false, false, false])
    for (const sql of ["SELECT ai_query('x', 'y')", "SELECT * FROM read_files('s3://a')", 'SELECT * FROM parquet.`s3://a/b`', "SELECT java_method('java.lang.System', 'exit')"]) expect(outsideObjection(sql, 'databricks'), sql).toBeTruthy()
    expect(outsideObjection('SELECT text.`a` FROM text', 'databricks')).toBeNull()
  })
})
