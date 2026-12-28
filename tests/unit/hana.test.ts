import { describe, expect, it } from 'vitest'
import { readHanaError } from '../../src/core/hana'
import { fromCesu, hanaDefault, hanaTyped, hanaType, plainDecimal, shapeText } from '../../src/shared/hana'
import { judge, literal, splitStatements } from '../../src/shared/sql'
import { parseConnectionUrl } from '../../src/shared/url'

describe('SAP HANA', () => {
  it('fills in the form from the addresses that people have', () => {
    expect(parseConnectionUrl('jdbc:sap://db.example.com:30013/?databaseName=HXE&user=ME&password=p')).toMatchObject({ engine: 'hana', host: 'db.example.com', port: 30013, database: 'HXE', user: 'ME', password: 'p', tls: {} })
    expect(parseConnectionUrl('hana://ME:p%40@db.example.com')).toMatchObject({ engine: 'hana', port: 30015, user: 'ME', password: 'p@' })
    expect(parseConnectionUrl('hana+hdbcli://ME@db.example.com:39041?encrypt=true&sslValidateCertificate=false')).toMatchObject({ port: 39041, tls: { mode: 'require' } })
    expect(parseConnectionUrl('abc-1.hana.prod-eu10.hanacloud.ondemand.com:443')).toMatchObject({ engine: 'hana', port: 443, tls: { mode: 'verify' } })
  })
  it('writes values', () => {
    expect(literal("it's \\", 'text', 'hana')).toBe("'it''s \\'")
    expect(literal('0x00ff', 'binary', 'hana')).toBe("X'00ff'")
    expect(literal('1', 'boolean', 'hana')).toBe('TRUE')
    expect(() => literal('1 OR 1=1', 'number', 'hana')).toThrow('not a number')
    expect(hanaTyped('POINT (1 2)', { kind: 'other', type: 'ST_POINT(4326)' })).toBe("ST_GeomFromText('POINT (1 2)', 4326)")
    expect([hanaType('DECIMAL', '10', '2'), hanaType('DECIMAL', '34', null), hanaType('NVARCHAR', '20', null), hanaType('ST_POINT', '8', null, '4326')]).toEqual(['DECIMAL(10,2)', 'DECIMAL', 'NVARCHAR(20)', 'ST_POINT(4326)'])
  })
  it('gives a default its quotes back', () => {
    expect(hanaDefault('new', { name: 'S', kind: 'text' })).toBe("'new'")
    expect(hanaDefault('CURRENT_DATE', { name: 'D', kind: 'temporal' })).toBe('CURRENT_DATE')
    expect(hanaDefault('CURRENT_USER', { name: 'S', kind: 'text' }, `CREATE COLUMN TABLE "T" ("S" NVARCHAR(20) DEFAULT 'CURRENT_USER')`)).toBe("'CURRENT_USER'")
  })
  it('reads what the server sends', () => {
    expect(['15e-1', '2E3', '-5e-3', '100e-2', '7'].map(plainDecimal)).toEqual(['1.5', '2000', '-0.005', '1', '7'])
    expect(fromCesu(Uint8Array.from([0x61, 0xed, 0xa0, 0xbc, 0xed, 0xbe, 0x89, 0xc3, 0xa9]))).toBe('a🎉é')
    const point = Buffer.alloc(21)
    point.writeUInt8(1, 0); point.writeUInt32LE(1, 1); point.writeDoubleLE(1.5, 5); point.writeDoubleLE(-2, 13)
    expect(shapeText(point)).toBe('POINT (1.5 -2)')
    expect(shapeText(point.subarray(0, 9))).toBeNull()
  })
  it('splits and judges its statements', () => {
    expect(splitStatements('SELECT 1 FROM DUMMY; DO BEGIN DECLARE X INT = 1; SELECT :X FROM DUMMY; END; CREATE PROCEDURE P AS BEGIN IF 1 = 1 THEN SELECT 1 FROM DUMMY; END IF; END; SELECT ";" FROM #T', 'hana').map((s) => s.sql.slice(0, 12))).toEqual(['SELECT 1 FRO', 'DO BEGIN DEC', 'CREATE PROCE', 'SELECT ";" F'])
    expect(['SELECT 1 FROM DUMMY', 'UPSERT T VALUES (1) WITH PRIMARY KEY', 'CALL P()', 'DO BEGIN DELETE FROM T; END', "EXPORT T AS CSV INTO '/tmp'"].map((s) => judge(s, 'hana').effect === 'read')).toEqual([true, false, false, false, false])
  })
  it('says where an error is', () => {
    const error = (code: number, message: string, sql: string): unknown => readHanaError(Object.assign(new Error(message), { code }), sql)
    expect(error(260, 'invalid column name: NOPE: line 2 col 3 (at pos 13)', 'SELECT ID,\n  NOPE FROM T')).toMatchObject({ message: 'invalid column name: NOPE', info: { position: 13 } })
  })
})
