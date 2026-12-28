import { describe, expect, it } from 'vitest'
import { db2Cell, db2Position, readDb2Error } from '../../src/core/db2'
import { db2Kind, db2Plan, db2Type, db2Typed } from '../../src/shared/db2'
import { judge, literal, splitStatements } from '../../src/shared/sql'
import { parseConnectionUrl } from '../../src/shared/url'

describe('Db2', () => {
  it('fills in the form from the addresses that people have', () => {
    expect(parseConnectionUrl('jdbc:db2://db.example.com:50000/SAMPLE:user=me;password=p%1;')).toMatchObject({ engine: 'db2', host: 'db.example.com', port: 50000, database: 'SAMPLE', user: 'me', password: 'p%1', tls: {} })
    expect(parseConnectionUrl('jdbc:db2://db.example.com:50001/SAMPLE:sslConnection=true;')).toMatchObject({ port: 50001, database: 'SAMPLE', tls: { mode: 'verify' } })
    expect(parseConnectionUrl('ibm_db://me:p%40@db.example.com/SAMPLE')).toMatchObject({ engine: 'db2', port: 50000, user: 'me', password: 'p@' })
    expect(parseConnectionUrl('db2+ibm_db://me:p@db.example.com:50000/SAMPLE')).toMatchObject({ engine: 'db2', database: 'SAMPLE' })
    expect(parseConnectionUrl('DATABASE=SAMPLE;HOSTNAME=db.example.com;PORT=50001;PROTOCOL=TCPIP;UID=me;PWD=a=b;Security=SSL')).toMatchObject({ engine: 'db2', host: 'db.example.com', port: 50001, database: 'SAMPLE', user: 'me', password: 'a=b', tls: { mode: 'verify' } })
  })
  it('writes values', () => {
    expect(literal("it's \\", 'text', 'db2')).toBe("'it''s \\'")
    expect(literal('2026-01-02T03:04:05', 'temporal', 'db2')).toBe("'2026-01-02 03:04:05'")
    expect(() => literal('1 OR 1=1', 'number', 'db2')).toThrow('not a number')
    expect(db2Typed('1.5E+100', { kind: 'number', type: 'DECFLOAT(34)' })).toBe("DECFLOAT('1.5E+100')")
    expect(db2Typed('0x00ff', { kind: 'binary', type: 'BLOB(1048576)' })).toBe("BLOB(X'00ff')")
    expect(db2Typed('0x00ff', { kind: 'binary', type: 'CHAR(2) FOR BIT DATA' })).toBe("X'00ff'")
    expect(() => db2Typed("00'", { kind: 'binary', type: 'CHAR(2) FOR BIT DATA' })).toThrow('hex')
    // No piece may be cut in the middle of a sign.
    const long = literal(`${'a'.repeat(9999)}🎉b`, 'text', 'db2')
    expect(long).toBe(`(CLOB('${'a'.repeat(9999)}') || CLOB('🎉b'))`)
  })
  it('reads types and values', () => {
    const type = (name: string, length: string, scale = '0', more = {}): string => db2Type({ name, length, scale, ...more })
    expect([type('CHARACTER', '5'), type('VARCHAR', '10', '0', { page: '0' }), type('VARCHAR', '80', '0', { units: 'CODEUNITS32', size: '20', page: '1208' }), type('DECFLOAT', '8'), type('DECFLOAT', '16'), type('TIMESTAMP', '10', '6'), type('TIMESTAMP', '13', '12')])
      .toEqual(['CHAR(5)', 'VARCHAR(10) FOR BIT DATA', 'VARCHAR(20 CODEUNITS32)', 'DECFLOAT(16)', 'DECFLOAT(34)', 'TIMESTAMP', 'TIMESTAMP(12)'])
    expect(['CHAR(2) FOR BIT DATA', 'TIMESTAMP(12)', 'XML', 'VARCHAR(20 CODEUNITS32)'].map(db2Kind)).toEqual(['binary', 'temporal', 'other', 'text'])
    const cell = (value: unknown, sqlType: number, length = 0n): string | null => db2Cell(value, { sqlType, length })
    expect([cell('2026-01-02-03.04.05.120000', 393), cell('2026-01-02-00.00.00.000000', 392), cell('03.04.05', 389), cell(1.100000023841858, 481, 4n), cell(true, 2437), cell(Uint8Array.of(0, 255), 909)]).toEqual(['2026-01-02 03:04:05.12', '2026-01-02 00:00:00', '03:04:05', '1.1', 'true', '0x00ff'])
  })
  it('splits and judges its statements', () => {
    expect(splitStatements('VALUES 1; BEGIN DECLARE X INT; SET X = 1; END; CREATE PROCEDURE P () BEGIN IF 1 = 1 THEN SET X = 1; END IF; END; BEGIN; COMMIT', 'db2').map((s) => s.sql.slice(0, 12))).toEqual(['VALUES 1', 'BEGIN DECLAR', 'CREATE PROCE', 'BEGIN', 'COMMIT'])
    const script = "CREATE PROCEDURE P ()\nBEGIN\n  SET X = 'a@b';\nEND@\n-- the end\nVALUES 1@\n"
    const parts = splitStatements(script, 'db2')
    expect(parts.map((s) => s.sql.slice(-8))).toEqual(["@b';\nEND", 'VALUES 1'])
    for (const s of parts) expect(script.slice(s.start, s.end)).toBe(s.sql)
    const changes = ['SELECT 1 FROM T', 'VALUES 1', 'WITH A AS (SELECT 1 FROM T) SELECT * FROM A', 'SELECT ID FROM FINAL TABLE (INSERT INTO T VALUES (1))', 'WITH A AS (SELECT ID FROM OLD TABLE (DELETE FROM T)) SELECT * FROM A', 'CALL P()', 'BEGIN DELETE FROM T; END', 'MERGE INTO T USING S ON 1 = 1 WHEN MATCHED THEN DELETE']
    expect(changes.map((s) => judge(s, 'db2').effect === 'read')).toEqual([true, true, true, false, false, false, false, false])
  })
  it('says what is wrong, and where', () => {
    expect(db2Position('SELECT ID,\n  nope FROM T', -206, ['NOPE'])).toBe(13)
    expect(db2Position('SELECT * FROM  A  WHER  B', -104, ['WHER', 'ROM  A ', '<x>'])).toBe(18)
    expect(db2Position('  SELEC 1', -104, ['SELEC', 'BEGIN-OF-STATEMENT'])).toBe(2)
    expect(db2Position('SELECT 1', -104, ['END-OF-STATEMENT', 'SELECT 1'])).toBe(8)
    expect(readDb2Error(Object.assign(new Error('DB2 authentication failed (SECCHKCD=15)'), { category: 'authentication' }))).toMatchObject({ message: 'The user name or password is wrong.' })
  })
  it('draws the steps of a plan', () => {
    const plan = db2Plan(['STEP', 'PARENT', 'OPERATION', 'OBJECT', 'ROWS', 'COST', 'TABLE_ROWS', 'CONDITION'], [['1', null, 'RETURN', null, null, '9.5', null, null], ['2', '1', 'TBSCAN', 'PENS', '3', '9.4', '100', 'Q1.A = 1']])
    expect(plan).toMatchObject([{ title: 'Result', children: [{ title: 'Read table on PENS', fullScan: true, estimatedRows: 3, detail: 'Q1.A = 1' }] }])
  })
})
