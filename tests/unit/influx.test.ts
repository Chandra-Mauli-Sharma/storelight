import { describe, expect, it } from 'vitest'
import { browseInflux, changeInflux, influxColumn, influxFields, influxSql, isFlux, isInfluxQl, nanoseconds, pointLine } from '../../src/shared/influx'
import { TableGuess } from '../../src/shared/guess'
import { privacyObjection } from '../../src/shared/privacy'
import { aiReadObjection, judge, splitStatements } from '../../src/shared/sql'
import { parseConnectionUrl } from '../../src/shared/url'
import type { BrowseRequest, TableDetail } from '../../src/shared/types'

const detail: TableDetail = {
  schema: 'shop', name: 'my temp', kind: 'table', indexes: [], foreignKeys: [], referencedBy: [], rowKey: ['time', 'room'],
  columns: [influxColumn('time', 'time'), influxColumn('room', 'tag'), influxColumn('value', 'float'), influxColumn('n', 'integer'), influxColumn('ok', 'boolean'), influxColumn('note', 'string')],
}
const ask = (more: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema: 'shop', table: 'my temp', filters: [], rawWhere: '', sort: null, limit: 10, offset: 0, ...more })
const split = (text: string): string[] => splitStatements(text, 'influx').map((s) => s.sql)

describe('InfluxDB', () => {
  it('reads times to the nanosecond', () => {
    expect(nanoseconds('2026-01-01T00:00:00.000000001Z')).toBe('1767225600000000001')
    expect(nanoseconds('2026-01-01 05:30:00+05:30')).toBe('1767225600000000000')
    expect(nanoseconds('2026-01-01')).toBe('1767225600000000000')
    expect(nanoseconds('1767225600000000001')).toBe('1767225600000000001')
    expect(() => nanoseconds('soon')).toThrow('not a time')
  })

  it('writes points', () => {
    expect(pointLine({ time: '2026-01-01', room: 'big, room=1', value: '1.5', n: '9007199254740993', ok: 'true', note: 'a "b" \\ c' }, detail))
      .toBe('my\\ temp,room=big\\,\\ room\\=1 value=1.5,n=9007199254740993i,ok=true,note="a \\"b\\" \\\\ c" 1767225600000000000')
    expect(() => pointLine({ room: 'x' }, detail)).toThrow('at least one field')
    expect(() => pointLine({ n: '1.5' }, detail)).toThrow('whole number')
    // Points of one moment would replace each other.
    const times = [1, 2, 3].map(() => pointLine({ value: '1' }, detail).split(' ').at(-1))
    expect(new Set(times).size).toBe(3)
  })

  it('splits scripts, where points hold what would end a statement', () => {
    expect(split('SELECT 1; SELECT 2 -- x;y\n;')).toEqual(['SELECT 1', 'SELECT 2'])
    expect(split('INSERT temp,room=a note="x;y" 1\ntemp,room=b value=2\nSELECT * FROM temp;\n-- c\nINSERT temp value=1;')).toEqual(['INSERT temp,room=a note="x;y" 1\ntemp,room=b value=2', 'SELECT * FROM temp', 'INSERT temp value=1'])
    expect(split('INSERT a,t="x v="one\n\nSELECT 2" 1\nb v=2\nSELECT 1')).toEqual(['INSERT a,t="x v="one\n\nSELECT 2" 1\nb v=2', 'SELECT 1'])
    expect(split(`SELECT * FROM t WHERE a =~ /'/; DROP MEASUREMENT t --'`)).toEqual([`SELECT * FROM t WHERE a =~ /'/`, 'DROP MEASUREMENT t'])
    expect(split(`SELECT * FROM t WHERE a = 'x\\'; y'; SHOW DATABASES`)).toHaveLength(2)
    expect(split('from(bucket: "shop")\n  |> range(start: -1h); x')).toHaveLength(1)
    for (const s of splitStatements('  SELECT 1;\n\n INSERT a b=1;\nSELECT 2', 'influx')) expect('  SELECT 1;\n\n INSERT a b=1;\nSELECT 2'.slice(s.start, s.end)).toBe(s.sql)
  })

  it('knows what a statement does', () => {
    const effect = (sql: string): string => judge(sql, 'influx').effect
    expect(['SELECT * FROM t', 'SHOW TAG KEYS', 'EXPLAIN SELECT * FROM t', 'from(bucket: "a") |> range(start: -1h)'].map(effect)).toEqual(['read', 'read', 'read', 'read'])
    expect(['SELECT * INTO b FROM t', 'EXPLAIN ANALYZE SELECT * INTO b FROM t', 'INSERT a b=1', 'DELETE FROM t', 'DROP SERIES FROM t'].map(effect)).toEqual(['write', 'write', 'write', 'write', 'write'])
    expect(['DROP DATABASE x', 'CREATE USER x', 'GRANT ALL TO x'].map(effect)).toEqual(['schema', 'schema', 'schema'])
    expect(['from(bucket: "a") |> to(bucket: "b")', 'import "http"\nhttp.post(url: "x")', 'import "influxdata/influxdb/secrets"\nfrom(bucket: "a")', 'KILL QUERY 1', 'x'].map(effect)).toEqual(['unknown', 'unknown', 'unknown', 'unknown', 'unknown'])
    expect(judge('DELETE FROM t', 'influx').dangers).toHaveLength(1)
    expect(aiReadObjection('SELECT * FROM t WHERE a =~ /\'/; DROP MEASUREMENT t --\'', 'influx')).toContain('one statement')
    expect(aiReadObjection('SHOW USERS', 'influx')).toContain('server')
    expect(aiReadObjection('SELECT * FROM "_internal".."queryExecutor"', 'influx')).not.toBeNull()
  })

  it('tells the languages apart', () => {
    expect(['SELECT mean(a) FROM t GROUP BY time(5m)', 'SHOW MEASUREMENTS', 'SELECT * FROM t WHERE a =~ /x/', 'SELECT a::field FROM t'].map(isInfluxQl)).toEqual([true, true, true, true])
    expect(['SELECT * FROM t WHERE time > now() - 1h', 'SHOW TABLES', "SELECT date_bin(INTERVAL '5 minutes', time) FROM t", 'SELECT a / b FROM t', 'SELECT CAST(a AS int) FROM t'].map(isInfluxQl)).toEqual([false, false, false, false, false])
    expect(isFlux('import "math"\nfrom(bucket: "x")')).toBe(true)
    expect(isFlux('SELECT x FROM y')).toBe(false)
  })

  it('browses, newest first', () => {
    expect(browseInflux(ask(), detail)).toBe('SELECT * FROM "my temp" ORDER BY time DESC LIMIT 10')
    expect(browseInflux(ask({ offset: 20, sort: { column: 'time', descending: false }, rawWhere: 'value > 1', filters: [{ column: 'room', op: 'contains', value: 'a.b/c' }, { column: 'note', op: 'in', value: "x, it's" }] }), detail))
      .toBe(`SELECT * FROM "my temp" WHERE "room" =~ /(?i)a\\.b\\/c/ AND ("note" = 'x' OR "note" = 'it\\'s') AND (value > 1) ORDER BY time ASC LIMIT 10 OFFSET 20`)
    expect(() => browseInflux(ask({ sort: { column: 'value', descending: true } }), detail)).toThrow('order of their time')
  })

  it('says the same in SQL', () => {
    expect(influxSql(`SELECT * FROM t WHERE a =~ /(?i)it's\\/x/ AND b !~ /^y/ AND "c" = '' AND "d" != '' AND e = 'it\\'s' AND time > now() - 90m -- 1h`))
      .toBe(`SELECT * FROM t WHERE a ~* 'it''s/x' AND b !~ '^y' AND "c" IS NULL AND "d" IS NOT NULL AND e = 'it''s' AND time > now() - INTERVAL '90 minutes' -- 1h`)
    expect(browseInflux(ask({ filters: [{ column: 'time', op: '>', value: '1767225600000000001' }] }), detail)).toContain(`time > '2026-01-01T00:00:00.000000001Z'`)
  })

  it('changes a point by writing it again', () => {
    const key = { time: '2026-01-01T00:00:00Z', room: 'a' }
    expect(changeInflux({ type: 'update', key, set: { value: '2' }, before: { value: '1' } }, detail)).toBe('INSERT my\\ temp,room=a value=2 1767225600000000000')
    expect(changeInflux({ type: 'delete', key }, detail)).toBe(`DELETE FROM "my temp" WHERE time = '2026-01-01T00:00:00Z' AND "room" = 'a'`)
    expect(() => changeInflux({ type: 'update', key, set: { value: null }, before: { value: '1' } }, detail)).toThrow('cannot empty')
    expect(() => changeInflux({ type: 'update', key, set: { room: 'b' }, before: { room: 'a' } }, detail)).toThrow('cannot change')
  })

  it('makes tags, fields and the time from a file', () => {
    const guess = new TableGuess(['at', 'room', 'value', 'n'], 'influx')
    guess.add([['2026-01-01 10:00:00', 'a', '1.5', '2']])
    expect(influxFields(guess.draft('t')).map((c) => `${c.name} ${c.type}`)).toEqual(['at time', 'room tag', 'value float', 'n integer'])
    const words = new TableGuess(['a', 'b'], 'influx')
    words.add([['x', 'y']])
    expect(influxFields(words.draft('t')).map((c) => c.type)).toEqual(['tag', 'string'])
  })

  it('reads addresses', () => {
    expect(parseConnectionUrl('influxdb://root:p%40w@db.example.com:8087/shop')).toMatchObject({ engine: 'influx', host: 'db.example.com', port: 8087, database: 'shop', user: 'root', password: 'p@w', tls: { mode: 'prefer' } })
    expect(parseConnectionUrl('influxdb+https://:tok@x.influxdata.com?bucket=b')).toMatchObject({ port: 443, database: 'b', user: '', password: 'tok', tls: { mode: 'verify' } })
  })

  it('keeps private names private', () => {
    const hidden = { tables: [], columns: ['secret'] }
    for (const sql of ['SELECT secret FROM t', 'SELECT "secr\\et" FROM t', 'SELECT /s/ FROM t', 'SELECT * FROM t', 'SELECT mean(*) FROM t', 'SELECT mean(a) FROM t GROUP BY *', 'SHOW SERIES', 'SHOW TAG VALUES WITH KEY != "a"', 'from(bucket: "a")']) expect(privacyObjection(sql, 'influx', hidden), sql).not.toBeNull()
    for (const sql of ['SELECT a FROM t', 'SHOW TAG VALUES WITH KEY = "a"', 'SELECT count(a) FROM t GROUP BY time(1h)']) expect(privacyObjection(sql, 'influx', hidden), sql).toBeNull()
  })
})
