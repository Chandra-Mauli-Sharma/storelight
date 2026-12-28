import { randomUUID } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import { createTableSql } from '../../src/shared/ddl'
import { TableGuess } from '../../src/shared/guess'
import { explainSql, readPlan } from '../../src/shared/plan'
import { writeSnowflakeOptions, type SnowflakeOptions } from '../../src/shared/snowflake'
import type { BrowseRequest, ConnectionProfile } from '../../src/shared/types'
import { FakeSnowflake, fillShop } from '../snowflakeServer'

const server = new FakeSnowflake()
const folder = mkdtempSync(join(tmpdir(), 'snowflake-'))
const key = join(folder, 'rsa_key.p8')
const spaces: Workspace[] = []
const open = (options: SnowflakeOptions = {}, more: Partial<ConnectionProfile> = {}, password: string | undefined = server.token): Workspace => {
  const space = new Workspace({
    id: randomUUID(), name: 'test', engine: 'snowflake', host: '127.0.0.1', port: server.port, user: 'asha', database: 'shop', environment: 'development', readOnly: false, options: writeSnowflakeOptions(options),
    tls: { mode: 'disable', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 5000, statementTimeoutMs: 0, ...more,
  }, password ? { password } : {})
  spaces.push(space)
  return space
}
let db: Workspace
const run = async (script: string, on = db, maxRows = 1000, tab = 't') => (await on.run(tab, script, { database: 'SHOP', maxRows, manualCommit: false })).outcomes
const one = async (sql: string, on = db, maxRows = 1000, tab = 't') => { const o = (await run(sql, on, maxRows, tab)).at(-1)!; if (o.error) throw new Error(o.error.message); return o.results[0]! }
const ask = (table: string, more: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema: 'PUBLIC', table, filters: [], rawWhere: '', sort: null, limit: 2, offset: 0, ...more })
const page = async (table: string, more: Partial<BrowseRequest> = {}) => db.browse('b', 'SHOP', ask(table, more), await db.describe('SHOP', 'PUBLIC', table))

beforeAll(async () => {
  await server.start()
  await fillShop(server)
  writeFileSync(key, server.keys.privateKey)
  db = open()
})
afterAll(async () => { for (const s of spaces) await s.close(); await server.stop() })

describe('Snowflake', () => {
  it('signs in with an access token or a private key, and lists databases and schemas', async () => {
    expect(await db.connect()).toMatchObject({ version: '9.40.1', flavor: 'Snowflake', database: 'SHOP', databases: ['Mixed', 'SHOP', 'SNOWFLAKE'], schemas: ['PUBLIC', 'STAGING', 'INFORMATION_SCHEMA'], atomic: false })
    const signed = open({ key, account: 'myorg-shop' }, {}, '')
    expect((await signed.connect()).database).toBe('SHOP')
    // None of that needed a warehouse.
    expect((await open({ warehouse: 'gone' }).connect()).database).toBe('SHOP')
  })

  it('says what is wrong with a sign-in', async () => {
    await expect(open({}, {}, 'wrong').connect()).rejects.toThrow('did not accept this sign-in')
    await expect(open({}, {}, '').connect()).rejects.toThrow('Enter an access token')
    await expect(open({ key: join(folder, 'none.p8') }).connect()).rejects.toThrow('could not be read')
    await expect(open({ key, account: 'other-one' }, {}, '').connect()).rejects.toThrow('did not accept this sign-in')
    writeFileSync(join(folder, 'bad.p8'), 'hello')
    await expect(open({ key: join(folder, 'bad.p8') }).connect()).rejects.toThrow('not a private key')
    await expect(open({}, { database: 'nope' }).connect()).rejects.toThrow('There is no database nope')
  })

  it('asks again with the same number when the server is busy, so that nothing runs twice', async () => {
    await one('SELECT 1 AS n')
    server.busy = 2
    const from = server.asked.length
    expect((await one('SELECT 1 AS n')).rows).toEqual([['1']])
    const tries = server.asked.slice(from)
    expect(tries).toHaveLength(3)
    expect(new Set(tries.map((t) => t.query['requestId'])).size).toBe(1)
    expect(tries.map((t) => t.query['retry'])).toEqual([undefined, 'true', 'true'])
  })

  it('lists tables, views and routines, and describes them', async () => {
    const objects = await db.catalog('SHOP', (s) => s.listObjects('PUBLIC'))
    expect(objects.map((o) => [o.name, o.kind, o.signature])).toEqual([['ADD_TAX', 'function', 'NUMBER, VARCHAR'], ['BIG_LOG', 'table', undefined], ['LINES', 'table', undefined], ['ORDERS', 'table', undefined], ['PAID_ORDERS', 'view', undefined]])
    const detail = await db.describe('SHOP', 'PUBLIC', 'ORDERS')
    expect(detail.columns.map((c) => [c.name, c.type, c.nullable, c.primaryKey, c.autoIncrement])).toEqual([['ID', 'NUMBER(38,0)', false, true, true], ['customer name', 'VARCHAR', true, false, false], ['TOTAL', 'NUMBER(12,2)', true, false, false], ['PAID', 'BOOLEAN', true, false, false], ['DAY', 'DATE', true, false, false], ['AT', 'TIMESTAMP_LTZ', true, false, false], ['INFO', 'VARIANT', true, false, false]])
    expect(detail).toMatchObject({ rowKey: [], indexes: [{ name: 'clustering', columns: ['DAY', 'customer name'] }], referencedBy: [{ schema: 'PUBLIC', table: 'LINES', columns: ['ORDER_ID'], refColumns: ['ID'] }] })
    expect((await db.describe('SHOP', 'PUBLIC', 'LINES')).foreignKeys).toMatchObject([{ name: 'FK_LINES', columns: ['ORDER_ID'], refSchema: 'PUBLIC', refTable: 'ORDERS', refColumns: ['ID'] }])
    expect((await db.catalog('SHOP', (s) => s.columnNames('PUBLIC')))['PAID_ORDERS']).toEqual(['ID', 'customer name'])
    const text = (name: string, kind: 'table' | 'view' | 'function', signature?: string) => db.catalog('SHOP', (s) => s.definition('PUBLIC', { name, kind, ...(signature ? { signature } : {}) }))
    expect(await text('ORDERS', 'table')).toBe('CREATE TABLE "PUBLIC"."ORDERS" (\n\tID NUMBER(38,0) NOT NULL\n)')
    expect(await text('PAID_ORDERS', 'view')).toMatch(/^CREATE OR REPLACE VIEW "PUBLIC"\."PAID_ORDERS"\(/)
    expect(await text('ADD_TAX', 'function', 'NUMBER, VARCHAR')).toMatch(/^CREATE OR REPLACE FUNCTION "PUBLIC"\."ADD_TAX"\("X" NUMBER\)/)
    await expect(db.describe('SHOP', 'PUBLIC', 'GONE')).rejects.toThrow('PUBLIC.GONE no longer exists.')
    const diagram = await db.catalog('SHOP', (s) => s.diagram('PUBLIC'))
    expect(diagram.tables.map((t) => t.name).sort()).toEqual(['BIG_LOG', 'LINES', 'ORDERS', 'PAID_ORDERS'])
  })

  it('opens another database, with a name that is not in capitals', async () => {
    expect((await db.catalog('Mixed', (s) => s.listObjects('PUBLIC'))).map((o) => o.name)).toEqual(['Things'])
    expect((await db.browse('m', 'Mixed', ask('Things'), await db.describe('Mixed', 'PUBLIC', 'Things'))).result.rows).toEqual([['one']])
  })

  it('shows, filters and sorts the rows of a table', async () => {
    expect(await page('ORDERS')).toMatchObject({ hasMore: true, result: { rows: [['1', 'Asha', '120.50', 'true', '2026-01-02', '2026-01-02 03:04:05.678 +00:00', '{"tags":["a","b"]}'], ['2', 'Ben', '5.00', 'false', '2026-02-02', '2026-02-02 00:00:00 +00:00', null]] } })
    const found = await page('ORDERS', { filters: [{ column: 'customer name', op: 'contains', value: 'ash' }], sort: { column: 'TOTAL', descending: false } })
    expect(found.result.rows.map((r) => r[0])).toEqual(['3', '1'])
    expect(await db.count('b', 'SHOP', ask('ORDERS'), await db.describe('SHOP', 'PUBLIC', 'ORDERS'))).toBe('3')
  })

  it('reads every type as people write it', async () => {
    const { columns, rows } = await one('SELECT * FROM ODD_VALUES')
    expect(columns.map((c) => c.type)).toEqual(['DATE', 'TIME', 'TIMESTAMP_NTZ(3)', 'TIMESTAMP_LTZ', 'TIMESTAMP_TZ', 'BINARY', 'VARIANT', 'BOOLEAN', 'NUMBER(38,0)', 'FLOAT', 'VARCHAR(20)'])
    expect(rows).toEqual([
      ['2020-01-01', '23:01:59', '2021-03-19 17:06:59.12', '2021-03-19 17:06:59.000000001 +00:00', '2021-03-19 22:36:59 +05:30', '0x00ff10', '{\n  "a": 1\n}', 'true', '99999999999999999999999999999999999999', 'NaN', ''],
      ['1969-12-31', '00:00:00.5', '1969-12-31 23:59:59.75', '0001-01-01 00:00:00 +00:00', '1969-12-31 16:00:00 -08:00', '0x', 'null', 'false', '-1', '1.5e300', 'x'],
      Array(11).fill(null),
    ])
  })

  it('reads long results part by part, and stops at the limit', async () => {
    const all = await one('SELECT id FROM big_log ORDER BY id', db, 5000)
    expect([all.rows.length, all.truncated, all.rows.at(-1)]).toEqual([2500, false, ['2499']])
    const some = await one('SELECT id FROM big_log ORDER BY id', db, 1500)
    expect([some.rows.length, some.truncated]).toEqual([1500, true])
    let rows = 0
    await db.apart('SHOP', new AbortController().signal, (s) => s.stream('SELECT id FROM big_log', { columns: () => {}, rows: async (r) => { rows += r.length } }, new AbortController().signal))
    expect(rows).toBe(2500)
  })

  it('waits for a slow query, and stops it on the server', async () => {
    expect((await one('SELECT SLOW_300')).rows).toEqual([['1']])
    const job = run('SELECT SLOW')
    await expect.poll(async () => (await db.processes('p')).map((p) => [p.sql, p.detail])).toEqual([['SELECT SLOW', 'queued overloaded']])
    const before = server.cancelled.length
    await db.cancel('t')
    expect((await job)[0]!.error).toMatchObject({ code: 'CANCELLED' })
    expect(server.cancelled.length).toBe(before + 1)
    const other = run('SELECT SLOW')
    await expect.poll(async () => (await db.processes('p')).length).toBe(1)
    await db.stopProcess('p', (await db.processes('p'))[0]!, 'query')
    expect((await other)[0]!.error!.message).toContain('canceled')
  })

  it('remembers what USE chose, and only for that tab', async () => {
    expect((await one('USE SCHEMA staging', db, 10, 'u')).notices[0]).toContain('use STAGING')
    await one('CREATE TABLE only_here (x INT)', db, 10, 'u')
    expect((await one('SELECT count(*) AS n FROM only_here', db, 10, 'u')).rows).toEqual([['0']])
    expect((await run('SELECT * FROM only_here'))[0]!.error).toBeTruthy()
    expect((await run('USE WAREHOUSE nope', db, 10, 'u'))[0]!.error!.message).toContain('NOPE does not exist')
    await one('USE WAREHOUSE big_wh', db, 10, 'u')
    await one('SELECT 1', db, 10, 'u')
    expect(server.asked.at(-1)!.body).toMatchObject({ warehouse: 'BIG_WH', schema: 'STAGING', database: 'SHOP' })
  })

  it('runs what belongs together in one request, with a result for each statement', async () => {
    const [o] = await run('SET x = 1; SELECT 1 AS a; SELECT 2 AS b')
    expect(o!.results.map((r) => r.rows)).toEqual([[], [['1']], [['2']]])
    expect(server.asked.at(-1)!.body['parameters']).toMatchObject({ MULTI_STATEMENT_COUNT: '3' })
    expect((await run('SET x = 1'))[0]!.error!.message).toContain('forgotten')
    const [bad] = await run('BEGIN; DELETE FROM orders WHERE id = 1; SELECT * FROM missing; COMMIT')
    expect(bad!.error!.detail).toContain('rolled back')
    expect((await one('SELECT count(*) AS n FROM orders')).rows).toEqual([['3']])
    expect((await one('BEGIN LET x INT := 7; RETURN x; END')).rows).toEqual([['7']])
  })

  it('shows where a mistake is, and what to do without a warehouse', async () => {
    const [o] = await run('SELECT id\nFROM orders WHER paid')
    expect(o!.error).toMatchObject({ code: '001003', position: expect.any(Number) })
    expect((await run('SELECT count(*) AS n FROM orders', open({ warehouse: 'gone' })))[0]!.error!.message).toContain('No warehouse is chosen')
  })

  it('blocks changes on a read-only connection and for AI', async () => {
    const only = open({}, { readOnly: true })
    expect((await one('SELECT 1 AS n', only)).rows).toEqual([['1']])
    for (const sql of ['DELETE FROM orders WHERE id = 1', 'BEGIN DELETE FROM orders WHERE id = 1; RETURN 1; END', 'CALL p()']) {
      const before = server.asked.length
      const failed = await run(sql, only).then((r) => r[0]!.error?.message, (e: Error) => e.message)
      expect(failed, sql).toMatch(/read/)
      expect(server.asked.slice(before).some((a) => a.sql === sql), sql).toBe(false)
    }
    const { signal } = new AbortController()
    expect((await db.readOnce('ai', 'SHOP', 'SELECT 2 AS n', 10, signal)).rows).toEqual([['2']])
    await expect(db.readOnce('ai', 'SHOP', "INSERT INTO orders (id) VALUES (9)", 10, signal)).rejects.toThrow('read-only')
  })

  it('tells how a query would run', async () => {
    const r = await one(explainSql('SELECT id FROM orders WHERE paid', 'snowflake', false))
    const plan = readPlan(r.columns.map((c) => c.name), r.rows as string[][], 'snowflake')
    expect(plan).toMatchObject([{ title: 'Result', children: [{ title: 'Filter', children: [{ title: 'TableScan on SHOP.PUBLIC.ORDERS', detail: 'ID, PAID. Reads 12 of 12 partitions', fullScan: true }] }] }])
  })

  it('makes a table for a file, fills it and changes rows', async () => {
    const guess = new TableGuess(['id', 'name', 'price', 'paid', 'day', 'at'], 'snowflake')
    const rows = [['1', "it's \\ \n new", '1.50', 'true', '2026-01-02', '2026-01-02T03:04:05Z'], ['2', null, '20', 'false', '2026-01-03', '2026-01-02T03:04:05Z']]
    guess.add(rows)
    const draft = guess.draft('from_file')
    await db.applySchema('SHOP', createTableSql('PUBLIC', draft, 'snowflake'))
    const detail = await db.describe('SHOP', 'PUBLIC', 'FROM_FILE')
    async function* batches() { yield rows }
    expect(await db.importRows('SHOP', detail, detail.columns.map((c) => c.name), batches(), new AbortController().signal, () => {})).toBe(2)
    expect((await one('SELECT id, name FROM from_file ORDER BY id')).rows).toEqual([['1', "it's \\ \n new"], ['2', null]])
    expect((await one(`UPDATE from_file SET name = 'x' WHERE id = 2`)).affected).toBe(1)
    const orders = await db.describe('SHOP', 'PUBLIC', 'ORDERS')
    async function* json() { yield [['9', '{"a": 1}']] }
    expect(await db.importRows('SHOP', orders, ['ID', 'INFO'], json(), new AbortController().signal, () => {})).toBe(1)
    expect((await one('SELECT info FROM orders WHERE id = 9')).rows).toEqual([['{"a": 1}']])
    await one('DELETE FROM orders WHERE id = 9')
  })

  it('tells what the warehouses used, by day, warehouse, person and query', async () => {
    expect(await db.costs('c')).toEqual({
      unit: 'credits', total: 12,
      days: [{ day: '2026-12-26', amount: 4.5 }, { day: '2026-12-27', amount: 7.5 }],
      places: [{ name: 'BIG_WH', amount: 10 }, { name: 'SMALL_WH', amount: 2 }],
      people: [{ name: 'ETL', amount: 8, runs: 300 }, { name: 'ASHA', amount: 1.25, runs: 40 }],
      queries: [{ sql: 'SELECT * FROM big_log', user: 'ETL', amount: 6.5, runs: 24 }, { sql: 'SELECT id FROM orders', user: 'ASHA, ETL', amount: 0.004, runs: 12 }],
    })
    server.seesUsage = false
    try { expect((await db.costs('c')).missing!.sql).toContain('GRANT DATABASE ROLE SNOWFLAKE.USAGE_VIEWER') } finally { server.seesUsage = true }
  })
})
