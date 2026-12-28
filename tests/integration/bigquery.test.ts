import { randomUUID } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import { writeBigqueryOptions, type BigqueryOptions } from '../../src/shared/bigquery'
import { createTableSql } from '../../src/shared/ddl'
import { TableGuess } from '../../src/shared/guess'
import { explainSql, readPlan } from '../../src/shared/plan'
import type { BrowseRequest, ConnectionProfile } from '../../src/shared/types'
import { FakeBigquery, fillShop } from '../bigqueryServer'

const server = new FakeBigquery()
const folder = mkdtempSync(join(tmpdir(), 'bigquery-'))
const key = join(folder, 'key.json')
const spaces: Workspace[] = []
const open = (options: BigqueryOptions = {}, more: Partial<ConnectionProfile> = {}): Workspace => {
  const space = new Workspace({
    id: randomUUID(), name: 'test', engine: 'bigquery', host: '127.0.0.1', port: server.port, user: '', database: 'shop', environment: 'development', readOnly: false, options: writeBigqueryOptions({ key, ...options }),
    tls: { mode: 'disable', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 5000, statementTimeoutMs: 0, ...more,
  }, {})
  spaces.push(space)
  return space
}
let db: Workspace
const run = async (script: string, on = db, maxRows = 1000) => (await on.run('t', script, { database: 'shop', maxRows, manualCommit: false })).outcomes
const one = async (sql: string, on = db, maxRows = 1000) => { const o = (await run(sql, on, maxRows)).at(-1)!; if (o.error) throw new Error(o.error.message); return o.results[0]! }
const ask = (table: string, more: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema: 'shop', table, filters: [], rawWhere: '', sort: null, limit: 2, offset: 0, ...more })
const page = async (table: string, more: Partial<BrowseRequest> = {}) => db.browse('b', 'shop', ask(table, more), await db.describe('', 'shop', table))

beforeAll(async () => {
  await server.start()
  await fillShop(server)
  writeFileSync(key, server.keyFile)
  db = open()
})
afterAll(async () => { for (const s of spaces) await s.close(); await server.stop() })

describe('BigQuery', () => {
  it('signs in with a key file and lists every dataset, also those of other projects', async () => {
    expect(await db.connect()).toMatchObject({ flavor: 'BigQuery', database: 'shop', databases: ['empty_one', 'shop', 'third_one'], atomic: false })
    const also = open({ also: 'bigquery-public-data' })
    expect((await also.connect()).databases).toEqual(['empty_one', 'shop', 'third_one', 'bigquery-public-data.samples'])
    const other = await also.describe('', 'bigquery-public-data.samples', 'words')
    expect((await also.browse('b', '', { ...ask('words'), schema: 'bigquery-public-data.samples' }, other))).toMatchObject({ result: { rows: [['hello'], ['world']] }, sql: 'SELECT * FROM `bigquery-public-data`.`samples`.`words` LIMIT 2 OFFSET 0' })
    await expect(open({ also: 'not-mine-1234' }).connect()).rejects.toThrow('The datasets of the project not-mine-1234 cannot be read')
  })

  it('says what is wrong with a sign-in', async () => {
    await expect(open({ key: join(folder, 'none.json') }).connect()).rejects.toThrow('The key file could not be read')
    writeFileSync(join(folder, 'other.json'), JSON.stringify({ ...JSON.parse(server.keyFile), private_key: new FakeBigquery()['keys'].privateKey }))
    await expect(open({ key: join(folder, 'other.json') }).connect()).rejects.toThrow('Google did not accept this key file')
    writeFileSync(join(folder, 'plain.json'), JSON.stringify({ ...JSON.parse(server.keyFile), token_uri: 'http://example.com/token' }))
    await expect(open({ key: join(folder, 'plain.json') }).connect()).rejects.toThrow('without encryption')
  })

  it('signs in again when the access has ended, and waits when the server is busy', async () => {
    await one('SELECT 1 AS n')
    const before = server.signIns
    server.expired = 1
    server.busy = 2
    expect((await one('SELECT 1 AS n')).rows).toEqual([['1']])
    expect(server.signIns).toBe(before + 1)
  })

  it('lists tables, views and functions, and describes them', async () => {
    const objects = await db.catalog('', (s) => s.listObjects('shop'))
    expect(objects.map((o) => [o.name, o.kind])).toEqual([['add_tax', 'function'], ['big_log', 'table'], ['events', 'table'], ['orders', 'table'], ['paid_orders', 'view']])
    const detail = await db.describe('', 'shop', 'orders')
    expect(detail.columns.map((c) => [c.name, c.type, c.nullable])).toEqual([['id', 'INT64', false], ['customer', 'STRING', true], ['total', 'NUMERIC(12, 2)', true], ['paid', 'BOOL', true], ['day', 'DATE', true], ['at', 'TIMESTAMP', true]])
    expect(detail.rowKey).toEqual([])
    expect(detail.indexes.map((i) => [i.name, i.columns])).toEqual([['partitions', ['day']], ['clustering', ['customer']]])
    expect((await db.catalog('', (s) => s.columnNames('shop')))['paid_orders']).toEqual(['id', 'customer'])
    expect(await db.catalog('', (s) => s.definition('shop', { name: 'orders', kind: 'table' }))).toBe("CREATE TABLE `shop`.`orders` (\n  `id` INT64 NOT NULL OPTIONS (description = 'The number of the order'),\n  `customer` STRING,\n  `total` NUMERIC(12, 2),\n  `paid` BOOL DEFAULT FALSE,\n  `day` DATE,\n  `at` TIMESTAMP,\n  PRIMARY KEY (`id`) NOT ENFORCED\n)\nPARTITION BY DATE_TRUNC(`day`, MONTH)\nCLUSTER BY `customer`\nOPTIONS (description = 'Every order of the shop\\'s site')")
    expect(await db.catalog('', (s) => s.definition('shop', { name: 'add_tax', kind: 'function' }))).toContain('CREATE FUNCTION')
    await expect(db.describe('', 'shop', 'gone')).rejects.toThrow('shop.gone no longer exists.')
  })

  it('shows the rows of a table without a query, so that they cost nothing', async () => {
    const before = server.queries.length
    const first = await page('orders')
    expect(first).toMatchObject({ hasMore: true, result: { rows: [['1', 'Asha', '120.500000000', 'true', '2026-01-02', '2026-01-02 03:04:05.678+00'], ['2', 'Ben', '5.000000000', 'false', '2026-02-02', '2026-02-02 00:00:00+00']] } })
    expect(await page('orders', { offset: 2 })).toMatchObject({ hasMore: false, result: { rows: [['3', 'ASHA', '7.250000000', 'true', '2026-02-03', null]] } })
    expect(server.queries.length).toBe(before)
    // A view and a filter need a query.
    expect((await page('paid_orders')).result.rows).toEqual([['1', 'Asha'], ['3', 'ASHA']])
    expect((await page('orders', { filters: [{ column: 'customer', op: 'contains', value: 'ash' }], sort: { column: 'total', descending: false } })).result.rows.map((r) => r[0])).toEqual(['3', '1'])
    expect(server.queries.at(-1)!.sql).toBe("SELECT * FROM `shop`.`orders` WHERE STRPOS(LOWER(`customer`), LOWER('ash')) > 0 ORDER BY `total` LIMIT 3 OFFSET 0")
    expect(await db.count('b', 'shop', ask('orders'), await db.describe('', 'shop', 'orders'))).toBe('3')
  })

  it('reads lists, records, bytes, moments and long numbers without losing anything', async () => {
    const { result } = await page('events')
    expect(result.columns.map((c) => [c.type, c.kind])).toEqual([['ARRAY<STRING>', 'json'], ['ARRAY<STRUCT<sku STRING, n INT64>>', 'json'], ['TIMESTAMP', 'temporal'], ['BYTES', 'binary'], ['JSON', 'json'], ['DATETIME', 'temporal'], ['FLOAT64', 'number']])
    expect(result.rows).toEqual([
      ['["a \\"b\\"", "c"]', '[{"sku": "X1", "n": 9007199254740993}, {"sku": null, "n": 2}]', '2026-01-02 03:04:05.678901+00', '0x00ff10', '{"z":[1,2]}', '2026-01-02 03:04:05', 'NaN'],
      ['[]', '[]', '1969-12-31 23:59:59.999999+00', null, null, null, '0.1'],
    ])
  })

  it('does not run a query that would read more than allowed, and says how much was read', async () => {
    expect((await one('SELECT customer FROM shop.orders')).notices).toEqual(['This read 1.91 MB.'])
    const [refused] = await run('SELECT text FROM shop.big_log')
    expect(refused!.error!.message).toContain('This query was not run, because it would read 50 GB')
    expect(server.queries.at(-1)!.body).toMatchObject({ useLegacySql: false, maximumBytesBilled: String(10 * 1024 ** 3), defaultDataset: { projectId: server.project, datasetId: 'shop' } })
    const free = open({ limit: '0' })
    expect((await one('SELECT text FROM shop.big_log', free, 5)).rows).toHaveLength(5)
    expect(server.queries.at(-1)!.body).not.toHaveProperty('maximumBytesBilled')
  })

  it('reads long results page by page, and stops at the limit', async () => {
    const wide = open({ limit: '100' })
    const all = await one('SELECT id FROM shop.big_log ORDER BY id', wide, 30_000)
    expect([all.rows.length, all.truncated, all.rows.at(-1)]).toEqual([25_000, false, ['24999']])
    const some = await one('SELECT id FROM shop.big_log ORDER BY id', wide, 12_000)
    expect([some.rows.length, some.truncated]).toEqual([12_000, true])
    let rows = 0
    await wide.apart('shop', new AbortController().signal, (s) => s.stream('SELECT id FROM shop.big_log', { columns: () => {}, rows: async (r) => { rows += r.length } }, new AbortController().signal))
    expect(rows).toBe(25_000)
  })

  it('waits for a slow query, and stops it on the server', async () => {
    expect((await one('SELECT SLOW_400')).rows).toEqual([['1']])
    const job = run('SELECT SLOW')
    await expect.poll(async () => (await db.processes('p')).map((p) => p.sql)).toEqual(['SELECT SLOW'])
    const before = server.cancelled.length
    await db.cancel('t')
    expect((await job)[0]!.error).toMatchObject({ code: 'CANCELLED' })
    expect(server.cancelled.length).toBe(before + 1)
    const other = run('SELECT SLOW')
    await expect.poll(async () => (await db.processes('p')).length).toBe(1)
    await db.stopProcess('p', (await db.processes('p'))[0]!, 'query')
    expect((await other)[0]!.error!.message).toContain('cancelled')
  })

  it('shows where a mistake is', async () => {
    const [o] = await run('SELECT id\nFROM shop.orders WHER paid')
    expect(o!.error).toMatchObject({ code: 'invalidQuery' })
    expect(o!.error!.message).toContain('Syntax error')
  })

  it('leaves it to the server whether a statement only reads', async () => {
    const only = open({}, { readOnly: true })
    expect((await one('SELECT 1 AS n', only)).rows).toEqual([['1']])
    await expect(run('DELETE FROM shop.orders WHERE id = 1', only)).rejects.toThrow('read-only')
    await expect(run('DECLARE x INT64; SELECT x', only)).resolves.toMatchObject([{ error: { message: 'This may only read, so send one SELECT and not a script.' } }])
    const { signal } = new AbortController()
    expect((await db.readOnce('ai', 'shop', 'SELECT 2 AS n', 10, signal)).rows).toEqual([['2']])
    await expect(db.readOnce('ai', 'shop', "INSERT INTO shop.orders (id) VALUES (9)", 10, signal)).rejects.toThrow('INSERT was not run')
  })

  it('tells what a query would read before it runs, and what it did after', async () => {
    const plan = async (analyze: boolean) => { const r = await one(explainSql('SELECT id FROM shop.orders', 'bigquery', analyze)); return readPlan(r.columns.map((c) => c.name), r.rows as string[][], 'bigquery') }
    const before = server.queries.length
    expect(await plan(false)).toMatchObject([{ title: 'Reads 1.91 MB', detail: 'SELECT', children: [{ title: 'Table shop.orders' }] }])
    expect(server.queries.length).toBe(before)
    expect((await plan(true))[0]!.children.at(-1)).toMatchObject({ title: 'S00: Input', detail: 'READ FROM shop.orders', actualRows: 3, ms: 30 })
    expect((await one('EXPLAIN SELECT text FROM shop.big_log')).rows[0]![1]).toContain('it would not run')
  })

  it('makes a table for a file, fills it and changes rows', async () => {
    const guess = new TableGuess(['id', 'name', 'price', 'paid', 'day', 'at'], 'bigquery')
    const rows = [['1', "it's \\ \n new", '1.50', 'true', '2026-01-02', '2026-01-02T03:04:05Z'], ['2', null, '20', 'false', '2026-01-03', '2026-01-02T03:04:05Z']]
    guess.add(rows)
    const draft = guess.draft('from_file')
    expect(draft.columns.map((c) => [c.type, c.primaryKey])).toEqual([['INT64', false], ['STRING', false], ['NUMERIC', false], ['BOOL', false], ['DATE', false], ['TIMESTAMP', false]])
    await db.applySchema('shop', createTableSql('shop', draft, 'bigquery'))
    const detail = await db.describe('', 'shop', 'from_file')
    async function* batches() { yield rows }
    expect(await db.importRows('shop', detail, ['id', 'name', 'price', 'paid', 'day', 'at'], batches(), new AbortController().signal, () => {})).toBe(2)
    expect((await one('SELECT id, name FROM shop.from_file ORDER BY id')).rows).toEqual([['1', "it's \\ \n new"], ['2', null]])
    expect((await one("UPDATE shop.from_file SET name = 'x' WHERE id = 2")).affected).toBe(1)
    expect((await one('SELECT count(*) AS n FROM shop.from_file WHERE name IS NOT NULL')).rows).toEqual([['2']])
  })

  it('tells what the queries of the last days cost, and falls back to your own when the others may not be seen', async () => {
    const GB = 2 ** 30
    expect(await db.costs('c')).toEqual({
      unit: 'bytes', total: 1024 * GB, places: [],
      days: [{ day: '2026-12-26', amount: 300 * GB }, { day: '2026-12-27', amount: 724 * GB }],
      people: [{ name: 'etl@example.com', amount: 924 * GB, runs: 70 }, { name: 'me@example.com', amount: 100 * GB, runs: 10 }],
      queries: [{ sql: 'SELECT * FROM shop.big_log', user: 'etl@example.com, me@example.com', amount: 900 * GB, runs: 60 }, { sql: 'SELECT id FROM shop.orders', user: 'me@example.com', amount: 10 * GB, runs: 1 }],
    })
    expect(server.queries.at(-1)!.sql).toContain('`region-us`.INFORMATION_SCHEMA.JOBS\n')
    const tokyo = open({ location: 'asia-northeast1' })
    server.seesAllJobs = false
    try {
      expect(await tokyo.costs('c')).toMatchObject({ own: true, total: 100 * GB, people: [{ name: 'me@example.com' }] })
      expect(server.queries.at(-1)!.sql).toContain('`region-asia-northeast1`.INFORMATION_SCHEMA.JOBS_BY_USER')
    } finally { server.seesAllJobs = true }
  })
})
