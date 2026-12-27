import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { readSnowflakeError, signedName } from '../../src/core/snowflake'
import { parseProfile } from '../../src/main/validate'
import { createTableSql, alterTableSql, draftFrom } from '../../src/shared/ddl'
import { accountOf, piecesOf, readSnowflake, shortType, snowflakeHost, snowflakeKind, snowflakeOptions, snowflakeType, typedName } from '../../src/shared/snowflake'
import { aiReadObjection, judge, literal, qualified, readOnlyObjection, splitStatements, tokenize } from '../../src/shared/sql'
import type { TableDetail } from '../../src/shared/types'
import { parseConnectionUrl } from '../../src/shared/url'

const split = (sql: string): string[] => splitStatements(sql, 'snowflake').map((s) => s.sql)
const effect = (sql: string): string => judge(sql, 'snowflake').effect

describe('Snowflake SQL', () => {
  it('reads every kind of text and comment', () => {
    const kinds = (sql: string): string[] => tokenize(sql, 'snowflake').map((t) => `${t.kind} ${t.text}`)
    expect(kinds(`'it''s; \\'x' $$a; 'b$$ "a""b" // rest ; of line`)).toEqual([`string 'it''s; \\'x'`, `string $$a; 'b$$`, 'ident "a""b"', 'comment // rest ; of line'])
    expect(split("SELECT 'a;b'; SELECT $$x;y$$")).toHaveLength(2)
  })

  it('keeps together what the server would forget between two requests', () => {
    expect(split('SELECT 1; SELECT CASE WHEN a THEN 1 END FROM t; -- end\n')).toEqual(['SELECT 1', 'SELECT CASE WHEN a THEN 1 END FROM t'])
    expect(split('SELECT 1; SET x = 1; SELECT $x')).toEqual(['SELECT 1', 'SET x = 1; SELECT $x'])
    expect(split('BEGIN; DELETE FROM a WHERE x = 1; COMMIT')).toHaveLength(1)
    expect(split('BEGIN TRANSACTION; DELETE FROM a WHERE x = 1; COMMIT')).toHaveLength(1)
    expect(piecesOf('BEGIN; DELETE FROM a WHERE x = 1; BEGIN LET y INT := 1; RETURN y; END; COMMIT')).toHaveLength(4)
    expect(split('CREATE OR REPLACE TEMPORARY TABLE a AS SELECT 1; SELECT * FROM a')).toHaveLength(1)
    expect(split('CREATE TABLE a (x INT); SELECT * FROM a')).toHaveLength(2)
    expect(split('BEGIN LET x INT := 1; RETURN x; END; SELECT 2')).toEqual(['BEGIN LET x INT := 1; RETURN x; END', 'SELECT 2'])
    expect(split('DECLARE x INT; BEGIN x := 1; RETURN x; END; SELECT 2')).toHaveLength(2)
    expect(split('CREATE PROCEDURE p() RETURNS INT LANGUAGE SQL AS BEGIN IF (TRUE) THEN RETURN 1; END IF; RETURN 2; END; SELECT 3')).toHaveLength(2)
    expect(split('CREATE PROCEDURE p() RETURNS INT LANGUAGE SQL AS $$ BEGIN RETURN 2; END $$; SELECT 3')).toHaveLength(2)
  })

  it('knows what a statement does, also inside a block and a chain', () => {
    expect(['SELECT 1', 'WITH a AS (SELECT 1) SELECT * FROM a', 'SHOW TABLES', 'DESCRIBE TABLE a', 'LIST @s', 'SHOW TABLES ->> SELECT * FROM $1'].map(effect)).toEqual(Array(6).fill('read'))
    expect(['COPY INTO a FROM @s', "COPY INTO @s FROM a", 'PUT file:///x @s', 'REMOVE @s', 'MERGE INTO a USING b ON a.x = b.x WHEN MATCHED THEN DELETE', 'SELECT 1 ->> INSERT INTO a SELECT * FROM $1'].map(effect)).toEqual(Array(6).fill('write'))
    expect(['UNDROP TABLE a', 'CREATE TABLE a CLONE b', 'BEGIN DROP TABLE a; END'].map(effect)).toEqual(Array(3).fill('schema'))
    expect(['CALL p()', "EXECUTE IMMEDIATE 'DROP TABLE a'", 'WITH p AS PROCEDURE () RETURNS INT LANGUAGE SQL AS $$ $$ CALL p()'].map(effect)).toEqual(Array(3).fill('unknown'))
    expect(judge('CREATE OR REPLACE TABLE a (x INT)', 'snowflake').dangers).toEqual(['A table of this name is replaced, with all of its rows.'])
    expect(judge('CREATE OR REPLACE VIEW a AS SELECT 1', 'snowflake').dangers).toEqual([])
    expect(judge('SET x = 1; DELETE FROM a', 'snowflake').dangers).toEqual(['It deletes every row, because it has no WHERE clause.'])
    expect(readOnlyObjection('BEGIN DELETE FROM a WHERE TRUE; END', 'snowflake')).toContain('read-only')
  })

  it('keeps AI from files, other services and what others asked', () => {
    expect(aiReadObjection('SELECT PARSE_JSON(a):b::STRING, SYSTEM$TYPEOF(a) FROM t', 'snowflake')).toBeNull()
    for (const sql of ["SELECT SYSTEM$CANCEL_QUERY('x')", "SELECT AI_COMPLETE('m', a) FROM t", "SELECT * FROM TABLE(RESULT_SCAN('x'))", 'SELECT $1 FROM @stage/file.csv', "SELECT SNOWFLAKE.CORTEX.COMPLETE('m', a) FROM t", "SELECT * FROM IDENTIFIER('a')", "SELECT * FROM TABLE('a')", 'SELECT "SYSTEM$CANCEL_QUERY"(\'x\')']) expect(aiReadObjection(sql, 'snowflake'), sql).not.toBeNull()
  })

  it('writes names and values', () => {
    expect(qualified('PUBLIC', 'a"b', 'snowflake')).toBe('"PUBLIC"."a""b"')
    expect(literal("it's \\ \n", 'text', 'snowflake')).toBe("'it''s \\\\ \n'")
    expect(literal('0x00ff', 'binary', 'snowflake')).toBe("TO_BINARY('00ff', 'HEX')")
    expect(literal('inf', 'number', 'snowflake')).toBe("'inf'::FLOAT")
    expect(() => literal('1; DROP TABLE a', 'number', 'snowflake')).toThrow('is not a number')
  })

  it('reads values as the server sends them', () => {
    expect([['date', '18262'], ['date', '-719162'], ['time', '82919.000000000'], ['timestamp_ntz', '-0.250000000'], ['timestamp_ltz', '1616173619.000000001'], ['timestamp_tz', '1616173619.000000000 1770'], ['timestamp_tz', '0.000000000 960'], ['binary', '00FF'], ['boolean', '1'], ['fixed', '99999999999999999999999999999999999999']].map(([t, v]) => readSnowflake(t!, v!)))
      .toEqual(['2020-01-01', '0001-01-01', '23:01:59', '1969-12-31 23:59:59.75', '2021-03-19 17:06:59.000000001 +00:00', '2021-03-19 22:36:59 +05:30', '1969-12-31 16:00:00 -08:00', '0x00ff', 'true', '99999999999999999999999999999999999999'])
    expect([{ type: 'fixed', precision: 12, scale: 2 }, { type: 'text', length: 20 }, { type: 'text', length: 16_777_216 }, { type: 'timestamp_ntz', scale: 3 }, { type: 'real' }].map(snowflakeType)).toEqual(['NUMBER(12,2)', 'VARCHAR(20)', 'VARCHAR', 'TIMESTAMP_NTZ(3)', 'FLOAT'])
    expect(['VARCHAR(16777216)', 'TIMESTAMP_LTZ(9)', 'NUMBER(38,0)'].map(shortType)).toEqual(['VARCHAR', 'TIMESTAMP_LTZ', 'NUMBER(38,0)'])
    expect(['NUMBER(38,0)', 'VARIANT', 'TIMESTAMP_TZ', 'GEOGRAPHY'].map(snowflakeKind)).toEqual(['number', 'json', 'temporal', 'other'])
  })

  it('finds the account in whatever is typed', () => {
    const host = (text: string) => snowflakeHost(text)
    expect(host('myorg-shop')).toEqual({ host: 'myorg-shop.snowflakecomputing.com' })
    expect(host('https://app.snowflake.com/myorg/my_shop/#/home')).toEqual({ host: 'myorg-my-shop.snowflakecomputing.com', account: 'MYORG-MY_SHOP' })
    expect(host('xy12345.eu-central-1.aws')).toEqual({ host: 'xy12345.eu-central-1.aws.snowflakecomputing.com' })
    expect(host('127.0.0.1')).toEqual({ host: '127.0.0.1' })
    expect(accountOf('xy12345.eu-central-1.aws.snowflakecomputing.com', {})).toBe('XY12345')
    expect(accountOf('myorg-my-shop.snowflakecomputing.com', { account: 'MYORG-MY_SHOP' })).toBe('MYORG-MY_SHOP')
    expect(['small_wh', '"small wh"', 'Small wh'].map(typedName)).toEqual(['SMALL_WH', 'small wh', 'Small wh'])
  })

  it('reads the settings and the address of a connection', () => {
    expect(() => snowflakeOptions('key=rsa_key.p8')).toThrow('full path')
    expect(() => snowflakeOptions('color=red')).toThrow('color is not a setting')
    expect(parseConnectionUrl('snowflake://asha:tok%40en@myorg-shop/SHOP/PUBLIC?warehouse=SMALL_WH&role=READER')).toMatchObject({ engine: 'snowflake', host: 'myorg-shop.snowflakecomputing.com', port: 443, database: 'SHOP', user: 'asha', password: 'tok@en', options: 'warehouse=SMALL_WH&role=READER&schema=PUBLIC' })
    expect(parseConnectionUrl('jdbc:snowflake://myorg-shop.snowflakecomputing.com/?db=SHOP&schema=S&user=asha&private_key_file=/k.p8')).toMatchObject({ database: 'SHOP', user: 'asha', options: 'key=%2Fk.p8&schema=S' })
    expect(parseProfile({ id: 'a', name: '', engine: 'snowflake', host: 'myorg-shop.snowflakecomputing.com', port: 443, user: 'asha', database: '', environment: 'development', options: 'warehouse=W', tls: { mode: 'verify' }, connectTimeoutMs: 10_000, statementTimeoutMs: 0 })).toMatchObject({ user: 'asha', options: 'warehouse=W' })
  })

  it('signs in with a private key', () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const [head, body, signature] = signedName(privateKey, 'MYORG-SHOP', 'asha', 1000).split('.')
    expect(JSON.parse(Buffer.from(body!, 'base64url').toString())).toMatchObject({ sub: 'MYORG-SHOP.ASHA', iss: expect.stringMatching(/^MYORG-SHOP\.ASHA\.SHA256:[\w+/]{43}=$/), iat: 1000, exp: 4540 })
    expect(verify('RSA-SHA256', Buffer.from(`${head}.${body}`), createPublicKey(privateKey), Buffer.from(signature!, 'base64url'))).toBe(true)
  })

  it('finds the place of a mistake', () => {
    const answer = (code: string, message: string): string => JSON.stringify({ code, message })
    expect(readSnowflakeError(422, answer('000904', "SQL compilation error: error line 2 at position 2\ninvalid identifier 'TOTL'"), 'SELECT\n  totl').info).toEqual({ message: "invalid identifier 'TOTL'", code: '000904', position: 9 })
    expect(readSnowflakeError(401, answer('390144', 'JWT token is invalid.')).info).toMatchObject({ code: 'AUTHENTICATION_FAILED' })
    expect(readSnowflakeError(422, answer('000606', 'No active warehouse')).message).toContain('No warehouse')
    expect(readSnowflakeError(502, '<html>').message).toContain('answered 502')
  })

  it('writes tables and their changes', () => {
    const column = { kind: 'text' as const, nullable: false, default: null, primaryKey: false, generated: false, autoIncrement: false, comment: '' }
    const detail: TableDetail = { schema: 'S', name: 'T', kind: 'table', columns: [{ ...column, name: 'A', type: 'NUMBER(38,0)' }, { ...column, name: 'B', type: 'VARCHAR' }], indexes: [], foreignKeys: [], referencedBy: [], rowKey: [] }
    const before = draftFrom(detail, 'snowflake', '')
    const after = structuredClone(before)
    expect(alterTableSql('S', before, after, 'snowflake')).toEqual([])
    Object.assign(after.columns[0]!, { nullable: true, comment: "it's" })
    after.columns.splice(1, 1, { ...after.columns[1]!, id: 'n', from: null, name: 'C', default: "'x'" })
    after.name = 'U'
    const all = alterTableSql('S', before, after, 'snowflake')
    expect(all).toContain('ALTER TABLE "S"."T" ALTER COLUMN "A" DROP NOT NULL')
    expect(all).toContain(`ALTER TABLE "S"."T" ALTER COLUMN "A" COMMENT 'it''s'`)
    expect(all.at(-1)).toBe('ALTER TABLE "S"."T" RENAME TO "S"."U"')
    expect(createTableSql('S', before, 'snowflake').join(';')).toContain('CREATE TABLE "S"."T" (\n  "A" NUMBER(38,0) NOT NULL')
  })
})
