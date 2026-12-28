import { mkdtempSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import { writeAthena } from '../../src/shared/athena'
import { explainSql, readPlan } from '../../src/shared/plan'
import { dropSql } from '../../src/shared/routines'
import type { BrowseRequest, ConnectionProfile } from '../../src/shared/types'
import { ATHENA_KEYS, FakeAthena } from '../athenaServer'

const server = new FakeAthena()
const spaces: Workspace[] = []
const open = (more: Partial<ConnectionProfile> = {}, password: string | undefined = ATHENA_KEYS.secret): Workspace => {
  const space = new Workspace({
    id: randomUUID(), name: 'test', engine: 'trino', host: '127.0.0.1', port: server.port, user: ATHENA_KEYS.id, database: '', environment: 'development', readOnly: false, options: writeAthena({ region: 'ap-south-1', schema: 'shop' }),
    tls: { mode: 'disable', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 5000, statementTimeoutMs: 0, ...more,
  }, password ? { password } : {})
  spaces.push(space)
  return space
}
let db: Workspace
const DB = 'AwsDataCatalog'
const run = async (script: string, on = db, maxRows = 1000) => (await on.run('t', script, { database: DB, maxRows, manualCommit: false })).outcomes
const one = async (sql: string, on = db, maxRows = 1000) => { const o = (await run(sql, on, maxRows)).at(-1)!; if (o.error) throw new Error(o.error.message); return o.results[0]! }
const queries = (): string[] => server.asked.filter((a) => a.operation === 'StartQueryExecution').map((a) => String(a.body['QueryString']))

beforeAll(async () => { await server.start(); db = open() })
afterAll(async () => { for (const s of spaces) await s.close(); await server.stop() })

describe('Amazon Athena', () => {
  it('connects and lists everything without a query, which would cost something', async () => {
    expect(await db.connect()).toMatchObject({ version: '3', flavor: 'Trino', service: 'Amazon Athena', database: DB, databases: [DB, 'dynamo'], schemas: ['shop', 'default'] })
    const objects = await db.catalog(DB, (s) => s.listObjects('shop'))
    expect(objects).toHaveLength(62)
    expect(objects.filter((o) => !o.name.startsWith('log')).map((o) => [o.name, o.kind])).toEqual([['orders', 'table'], ['paid', 'view']])
    const detail = await db.describe(DB, 'shop', 'orders')
    expect(detail.columns.map((c) => [c.name, c.type, c.kind])).toEqual([['id', 'bigint', 'number'], ['customer', 'varchar', 'text'], ['total', 'decimal(10,2)', 'number'], ['tags', 'array(varchar)', 'json'], ['raw', 'varbinary', 'binary'], ['day', 'date', 'temporal']])
    expect(detail).toMatchObject({ rowKey: [], indexes: [{ columns: ['day'], method: 'divided by' }] })
    expect((await db.catalog(DB, (s) => s.columnNames('shop')))['orders']).toContain('day')
    await expect(db.describe(DB, 'shop', 'gone')).rejects.toThrow('no longer exists')
    expect(queries()).toEqual([])
  })

  it('says what is wrong with a sign-in, a region and a place for results', async () => {
    await expect(open({}, 'wrong').connect()).rejects.toThrow('did not accept this access key')
    await expect(open({ user: 'nobody' }).connect()).rejects.toThrow('did not accept this access key')
    await expect(open({ options: 'athena=' }).connect()).rejects.toThrow('Enter the region')
    await expect(open({ database: 'nope' }).connect()).rejects.toThrow('There is no catalog nope')
    server.place = false
    await expect(one('SELECT 1 AS a')).rejects.toThrow('no place for the results')
    expect((await one('SELECT 1 AS a', open({ options: writeAthena({ region: 'ap-south-1', output: 's3://shop-results/x/', workgroup: 'team' }) }))).rows).toEqual([['1']])
    expect(server.asked.filter((a) => a.operation === 'StartQueryExecution').at(-1)!.body).toMatchObject({ WorkGroup: 'team', ResultConfiguration: { OutputLocation: 's3://shop-results/x/' } })
    server.place = true
    server.mayList = false
    expect((await open().connect()).databases).toEqual([DB])
    server.mayList = true
  })

  it('uses the keys of an AWS profile', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'athena-')), 'credentials')
    writeFileSync(file, `[shop]\naws_access_key_id = ${ATHENA_KEYS.id}\naws_secret_access_key = ${ATHENA_KEYS.secret}\n`)
    const before = process.env['AWS_SHARED_CREDENTIALS_FILE']
    process.env['AWS_SHARED_CREDENTIALS_FILE'] = file
    try { expect((await open({ user: '', options: writeAthena({ region: 'ap-south-1', profile: 'shop' }) }, '').connect()).database).toBe(DB) }
    finally { if (before === undefined) delete process.env['AWS_SHARED_CREDENTIALS_FILE']; else process.env['AWS_SHARED_CREDENTIALS_FILE'] = before }
  })

  it('runs queries, leaves out the row of names, and reads every page', async () => {
    const all = await one('SELECT id, customer, raw FROM orders ORDER BY id;', db, 5000)
    expect(all.rows).toHaveLength(2500)
    expect(all.rows[0]).toEqual(['1', 'c1', '0x01ff'])
    expect(all.rows[4]).toEqual(['5', null, '0x01ff'])
    expect(all.notices).toEqual(['Athena read 12.3 MB.'])
    expect(await one('SELECT id FROM orders', db, 10)).toMatchObject({ truncated: true, notices: ['Athena read 12.3 MB.'] })
    // A value that is the same as its name is a row.
    expect((await one("SELECT 'a' AS a")).rows).toEqual([['a']])
    server.busy = 2
    expect((await one('SELECT 2 AS b')).rows).toEqual([['2']])
    await expect(one('SELECT nope FROM orders')).rejects.toThrow('nope')
  })

  it('browses a table with filters and pages, and counts it', async () => {
    const detail = await db.describe(DB, 'shop', 'orders')
    const ask = (more: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema: 'shop', table: 'orders', filters: [], rawWhere: '', sort: { column: 'id', descending: false }, limit: 2, offset: 0, ...more })
    const page = await db.browse('b', DB, ask({ offset: 4, filters: [{ column: 'day', op: '=', value: '2026-01-02' }] }), detail)
    expect(page.result.rows.map((r) => r[0])).toEqual(['13', '16'])
    expect(await db.count('b', DB, ask(), detail)).toBe('2500')
  })

  it('keeps what USE chooses, and writes', async () => {
    await one('CREATE TABLE `default`.notes (id bigint)')
    const [chosen, added, read] = await run('USE default; INSERT INTO notes VALUES (1), (2); SELECT count(*) AS n FROM notes')
    expect(chosen!.results[0]!.notices[0]).toContain('use default')
    expect(added!.results[0]!.affected).toBe(2)
    expect(read!.results[0]!.rows).toEqual([['2']])
    await one(dropSql('trino', 'default', { name: 'notes', kind: 'table' }))
    expect(queries().at(-1)).toBe('DROP TABLE `default`.`notes`')
    await one('USE shop')
    await expect(one('USE nope')).rejects.toThrow('There is no database nope')
  })

  it('changes nothing on a read-only connection', async () => {
    const safe = open({ readOnly: true })
    const before = queries().length
    for (const sql of ['INSERT INTO orders VALUES (1)', 'DROP TABLE orders', 'MSCK REPAIR TABLE orders', "UNLOAD (SELECT 1) TO 's3://x/' WITH (format = 'CSV')", 'CREATE EXTERNAL TABLE a (b int)']) await expect(one(sql, safe), sql).rejects.toThrow()
    expect(queries()).toHaveLength(before)
    expect((await one('SELECT 1 AS a', safe)).rows).toEqual([['1']])
  })

  it('stops a query in AWS too, by hand and after the time limit', async () => {
    const running = run('SELECT very_slow AS x')
    await expect.poll(() => queries().at(-1)).toBe('SELECT very_slow AS x')
    expect((await db.processes('p')).map((p) => p.sql)).toEqual(['SELECT very_slow AS x'])
    await db.cancel('t')
    expect((await running)[0]!.error?.message).toBe('Cancelled.')
    expect(server.stopped).toEqual(['SELECT very_slow AS x'])
    expect((await run('SELECT very_slow AS y', open({ statementTimeoutMs: 300 })))[0]!.error?.message).toContain('the limit set for this connection')
    expect(server.stopped).toHaveLength(2)
  })

  it('shows a definition and a plan', async () => {
    expect(await db.catalog(DB, (s) => s.definition('shop', { name: 'orders', kind: 'table' }))).toContain('CREATE EXTERNAL TABLE `shop.orders`(\n  `id` bigint')
    const plan = await one(explainSql('SELECT * FROM orders', 'trino', false))
    expect(readPlan(plan.columns.map((c) => c.name), plan.rows as string[][], 'trino')[0]!.children[0]).toMatchObject({ fullScan: true, estimatedRows: 2500 })
  })
})
