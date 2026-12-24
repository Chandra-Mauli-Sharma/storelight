import { expect, it } from 'vitest'
import { cqlValue, keyIndexes, readType } from '../../src/shared/cassandra'
import { createTableSql } from '../../src/shared/ddl'
import { formatter } from '../../src/shared/export'
import { TableGuess } from '../../src/shared/guess'
import { findParams } from '../../src/shared/params'
import { privacyObjection } from '../../src/shared/privacy'
import { dropSql } from '../../src/shared/routines'
import { browseSql, changeSql, countSql } from '../../src/shared/rows'
import { aiReadObjection, judge, readOnlyObjection, splitStatements } from '../../src/shared/sql'
import type { BrowseRequest, TableColumn, TableDetail } from '../../src/shared/types'
import { parseConnectionUrl } from '../../src/shared/url'

const column = (name: string, type: string, extra: Partial<TableColumn> = {}): TableColumn => ({ name, type, kind: type === 'text' ? 'text' : 'other', nullable: true, default: null, primaryKey: false, generated: false, autoIncrement: false, comment: '', ...extra })
const detail: TableDetail = {
  schema: 'shop', name: 'orders', kind: 'table', foreignKeys: [], referencedBy: [], rowKey: ['customer', 'placed'],
  columns: [column('customer', 'uuid', { primaryKey: true, autoIncrement: true }), column('placed', 'timestamp', { primaryKey: true }), column('Status', 'text'), column('total', 'decimal'), column('weight', 'float'), column('tags', 'set<text>'), column('more', 'map<text, frozen<list<int>>>')],
  indexes: keyIndexes(['customer'], ['placed (descending)']),
}
const ID = '15e7afa0-ff83-11f1-81fa-e73b7d258ec2'
const request = (extra: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema: 'shop', table: 'orders', filters: [], rawWhere: '', sort: null, limit: 50, offset: 0, ...extra })
const browse = (extra: Partial<BrowseRequest>): string => browseSql(request(extra), detail, 'cassandra')

it('splits scripts, and keeps a batch and the body of a function whole', () => {
  const split = (sql: string): string[] => splitStatements(sql, 'cassandra').map((s) => s.sql)
  expect(split(`SELECT 1; // it's; fine\nBEGIN UNLOGGED BATCH INSERT INTO a (b) VALUES (1); DELETE FROM a WHERE b = 2; APPLY BATCH; -- end;\nSELECT 'a;b'`)).toEqual([
    'SELECT 1', '// it\'s; fine\nBEGIN UNLOGGED BATCH INSERT INTO a (b) VALUES (1); DELETE FROM a WHERE b = 2; APPLY BATCH', "-- end;\nSELECT 'a;b'",
  ])
  expect(split('CREATE FUNCTION f (a int) CALLED ON NULL INPUT RETURNS int LANGUAGE java AS $$ int b = 1; return b; $$; USE a')).toHaveLength(2)
  expect(split('CREATE TABLE a (batch int PRIMARY KEY)')).toHaveLength(1)
  expect(split(' ; -- only words\n')).toEqual([])
})

it('knows what a statement does', () => {
  const effect = (sql: string): string => judge(sql, 'cassandra').effect
  expect(['SELECT * FROM a', 'DESCRIBE TABLE a', 'LIST ROLES', 'INSERT INTO a (b) VALUES (1)', 'BEGIN BATCH DELETE FROM a WHERE b = 1; APPLY BATCH', 'TRUNCATE a', 'CREATE ROLE a', 'GRANT ALL ON KEYSPACE a TO b', 'USE a'].map(effect))
    .toEqual(['read', 'read', 'read', 'write', 'write', 'schema', 'schema', 'unknown', 'session'])
  expect(judge('DROP KEYSPACE shop', 'cassandra').dangers).toHaveLength(1)
  expect(judge('ALTER TABLE a DROP b', 'cassandra').dangers).toHaveLength(1)
  expect(readOnlyObjection('BEGIN BATCH DELETE FROM a WHERE b = 1; APPLY BATCH', 'cassandra')).not.toBeNull()
  expect(readOnlyObjection('SELECT * FROM a', 'cassandra')).toBeNull()
  const ai = (sql: string): string | null => aiReadObjection(sql, 'cassandra')
  expect(ai('SELECT a FROM b')).toBeNull()
  for (const sql of ['LIST ROLES', 'SELECT * FROM system_auth.roles', 'SELECT * FROM "system_auth".roles', 'SELECT a FROM b; TRUNCATE b', 'TRUNCATE b']) expect(ai(sql), sql).not.toBeNull()
})

it('keeps private columns private', () => {
  const no = (sql: string): string | null => privacyObjection(sql, 'cassandra', { tables: ['salaries'], columns: ['phone'] })
  expect(no('SELECT name FROM people WHERE id = 1')).toBeNull()
  for (const sql of ['SELECT * FROM people', 'SELECT JSON * FROM people', 'SELECT "phone" FROM people', 'SELECT name FROM people WHERE phone = 1 ALLOW FILTERING', 'SELECT a FROM salaries']) expect(no(sql), sql).not.toBeNull()
})

it('writes the filters that Cassandra has', () => {
  expect(browse({})).toBe('SELECT * FROM "shop"."orders" LIMIT 50')
  expect(browse({ filters: [{ column: 'Status', op: '=', value: "it's" }, { column: 'total', op: '>', value: '5' }] })).toBe(`SELECT * FROM "shop"."orders" WHERE "Status" = 'it''s' AND "total" > 5 LIMIT 50 ALLOW FILTERING`)
  expect(browse({ filters: [{ column: 'tags', op: 'contains', value: 'a' }, { column: 'total', op: 'in', value: '1, 2' }] })).toContain(`"tags" CONTAINS 'a' AND "total" IN (1, 2)`)
  expect(browse({ filters: [{ column: 'Status', op: 'starts with', value: 'pa' }] })).toContain(`"Status" >= 'pa' AND "Status" < 'pa\u{10ffff}'`)
  expect(browse({ rawWhere: 'total > 5 ALLOW FILTERING;' })).toMatch(/WHERE total > 5\n LIMIT 50 ALLOW FILTERING$/)
  expect(countSql(request({ rawWhere: 'total > 5 -- big' }), detail, 'cassandra')).toMatch(/big\n ALLOW FILTERING$/)
  expect(browse({ sort: { column: 'placed', descending: true }, filters: [{ column: 'customer', op: '=', value: ID }] })).toContain(`WHERE "customer" = ${ID} ORDER BY "placed" DESC LIMIT 50`)
  expect(() => browse({ sort: { column: 'placed', descending: true } })).toThrow('Filter first with customer = a value')
  expect(() => browse({ sort: { column: 'total', descending: true } })).toThrow('cannot sort by total')
  expect(() => browse({ filters: [{ column: 'Status', op: 'contains', value: 'a' }] })).toThrow('cannot search inside a text')
  expect(() => browse({ filters: [{ column: 'total', op: '=', value: '5 OR 1' }] })).toThrow('not a number')
})

it('changes a row only while it is as it was seen', () => {
  const key = { customer: ID, placed: '2024-02-29 10:00:00.000+0000' }
  const where = `WHERE "customer" = ${ID} AND "placed" = '2024-02-29 10:00:00.000+0000'`
  const update = (set: Record<string, string | null>, before: Record<string, string | null>): string => changeSql({ type: 'update', key, set, before }, detail, 'cassandra')
  expect(update({ total: '5' }, { total: '4' })).toBe(`UPDATE "shop"."orders" SET "total" = 5 ${where} IF "total" = 4`)
  expect(update({ total: '5', Status: null }, { total: '4', Status: null })).toContain('IF "total" = 4 AND "Status" = null')
  // Every column of a row that is gone is null.
  expect(update({ total: '5' }, { total: null })).toMatch(/IF EXISTS$/)
  expect(update({ weight: '5' }, { weight: '4' })).toMatch(/IF EXISTS$/)
  expect(update({ tags: '["a","b"]' }, { tags: null })).toContain(`"tags" = {'a', 'b'}`)
  expect(update({ more: '{"a":[1]}' }, { more: null })).toContain(`"more" = {'a': [1]}`)
  expect(() => update({ placed: '2024-01-01' }, { placed: null })).toThrow('part of the key')
  expect(changeSql({ type: 'delete', key }, detail, 'cassandra')).toBe(`DELETE FROM "shop"."orders" ${where} IF EXISTS`)
  expect(changeSql({ type: 'insert', values: { placed: '2024-01-01 10:00', total: '1' } }, detail, 'cassandra')).toBe(`INSERT INTO "shop"."orders" ("placed", "total", "customer") VALUES ('2024-01-01 10:00+0000', 1, uuid()) IF NOT EXISTS`)
})

it('takes only values of the type', () => {
  expect(readType('map<text, frozen<list<int>>>')).toEqual({ name: 'map', of: [{ name: 'text', of: [] }, { name: 'list', of: [{ name: 'int', of: [] }] }] })
  const good: [string, string][] = [['{street: \'M\', pin: 4}', 'addr'], ["{'a': [1, 2]}", 'map<text, frozen<list<int>>>'], [`[${ID}]`, 'list<uuid>'], ['(1, \'z\')', 'tuple<int, text>'], ['[0.1, -2e5]', 'vector<float, 2>'], ['{}', 'set<text>'], ['1y2mo3d4h5m6s', 'duration'], ['0x00ff', 'blob'], ['9007199254740993', 'bigint'], ['[1h30m]', 'list<duration>'], ['[0x00ff]', 'list<blob>']]
  for (const [value, type] of good) expect(cqlValue(value, type), value).toBe(value)
  const bad: [string, string][] = [["{'a'}; DROP TABLE a", 'set<text>'], ["{'a'} WHERE x = 1", 'set<text>'], ["['a']]", 'list<text>'], ['[a(1)]', 'list<int>'], ['now()', 'uuid'], ["{'a", 'set<text>'], ['1 /* a */', 'int'], ['x', 'addr'], ["[$$a$$]", 'list<text>'], ['[1] // a', 'list<int>'], ['0x0', 'blob']]
  for (const [value, type] of bad) expect(() => cqlValue(value, type), value).toThrow()
  // Not one digit may be lost.
  expect(cqlValue('[9007199254740993]', 'list<bigint>')).toBe('[9007199254740993]')
  expect(cqlValue('{"a": 9007199254740993, "b": null}', 'map<text, bigint>')).toBe("{'a': 9007199254740993, 'b': null}")
  expect(cqlValue('[1, "a"]', 'tuple<int, text>')).toBe("(1, 'a')")
  expect(cqlValue('[2, 1]', 'set<int>')).toBe('{2, 1}')
  expect(() => cqlValue('["1); DROP"]', 'list<int>')).toThrow('not a whole number')
})

it('makes tables, drops things and writes inserts', () => {
  const guess = new TableGuess(['name', 'n', 'at', 'ok'], 'cassandra')
  guess.add([['a', '1', '2024-01-01 10:00:00', 'true'], ['b', '2', '2024-01-01 10:00:00', 'false']])
  expect(createTableSql('shop', guess.draft('new'), 'cassandra')).toEqual(['CREATE TABLE "shop"."new" (\n  "id" uuid,\n  "name" text,\n  "n" bigint,\n  "at" timestamp,\n  "ok" boolean,\n  PRIMARY KEY ("id")\n)'])
  expect(dropSql('cassandra', 'shop', { name: 'v', kind: 'materialized view' })).toBe('DROP MATERIALIZED VIEW "shop"."v"')
  expect(dropSql('cassandra', 'shop', { name: 'f', kind: 'function', signature: 'int, text' })).toBe('DROP FUNCTION "shop"."f"(int, text)')
  const script = formatter('sql', 'cassandra', { schema: 'shop', name: 'a' })
  script.open([{ name: 'id', type: 'uuid', kind: 'other' }, { name: 't', type: 'set<text>', kind: 'other' }])
  expect(script.rows([[ID, "{'x'}"], [ID, null]])).toBe(`INSERT INTO "shop"."a" ("id", "t") VALUES (${ID}, {'x'});\nINSERT INTO "shop"."a" ("id") VALUES (${ID});\n`)
  expect(findParams("UPDATE a SET b = {'k':true, x:1} WHERE id = :id", 'cassandra').map((p) => p.name)).toEqual(['id'])
})

it('reads the addresses of servers', () => {
  expect(parseConnectionUrl('cassandra://ann:p%40ss@db.local/shop')).toMatchObject({ engine: 'cassandra', host: 'db.local', port: 9042, user: 'ann', password: 'p@ss', database: 'shop', tls: { mode: 'prefer' } })
  expect(parseConnectionUrl('jdbc:cassandra://10.0.0.1:9043/shop?localdatacenter=dc1&user=a&password=b')).toMatchObject({ host: '10.0.0.1', port: 9043, database: 'shop', user: 'a', password: 'b' })
  expect(parseConnectionUrl('scylla://node1,node2:9042/shop?ssl=true')).toMatchObject({ host: 'node1', database: 'shop', tls: { mode: 'require' } })
  expect(parseConnectionUrl('cassandra://cassandra.ap-south-1.amazonaws.com')).toMatchObject({ port: 9142, tls: { mode: 'verify' } })
})
