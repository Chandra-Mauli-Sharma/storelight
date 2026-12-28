import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import { alterTableSql, blankTable, createTableSql, draftFrom, newColumn } from '../../src/shared/ddl'
import { readPlan } from '../../src/shared/plan'
import type { BrowseRequest, ConnectionProfile } from '../../src/shared/types'
import { FakeDatabricks, WAREHOUSE } from '../databricksServer'

const server = new FakeDatabricks()
const spaces: Workspace[] = []
const open = (more: Partial<ConnectionProfile> = {}, password = server.token): Workspace => {
  const space = new Workspace({
    id: randomUUID(), name: 'test', engine: 'databricks', host: '127.0.0.1', port: server.port, user: '', database: '', environment: 'development', readOnly: false, options: `warehouse=${WAREHOUSE}`,
    tls: { mode: 'disable', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 5000, statementTimeoutMs: 0, ...more,
  }, { password })
  spaces.push(space)
  return space
}
let db: Workspace
const D = 'main'
const run = async (script: string, on = db) => (await on.run('t', script, { database: D, maxRows: 1500, manualCommit: false })).outcomes
const one = async (sql: string, on = db) => { const o = (await run(sql, on)).at(-1)!; if (o.error) throw new Error(o.error.message); return o.results[0]! }
const about = (table = 'pens') => db.describe(D, 'default', table)
const ids = async (more: Partial<BrowseRequest>) => (await db.browse('b', D, { schema: 'default', table: 'pens', filters: [], rawWhere: '', sort: null, limit: 10, offset: 0, ...more }, await about())).result.rows.map((r) => r[0])

beforeAll(async () => {
  await server.start()
  db = open()
  await server.put(`USE unity."default"; CREATE TABLE pens (id BIGINT NOT NULL, name VARCHAR, price DECIMAL(12,2), ok BOOLEAN, raw BLOB, seen TIMESTAMPTZ, day TIMESTAMP, tags VARCHAR[]);
    INSERT INTO pens VALUES (1, 'Red', 1.5, true, '\\x00\\xFF', '2026-01-02 03:04:05+00', '2026-01-02 03:04:05', ['a', 'b']), (2, 'it''s \\ 100%', 20, false, NULL, NULL, NULL, NULL);
    CREATE VIEW cheap AS SELECT * FROM pens WHERE price < 5; CREATE TABLE boxes (id BIGINT NOT NULL, pen BIGINT)`)
  server.keys.set('pens', [{ primary_key_constraint: { name: 'pens_pk', child_columns: ['id'] } }])
  server.keys.set('boxes', [{ foreign_key_constraint: { name: 'of_pen', child_columns: ['pen'], parent_table: 'main.default.pens', parent_columns: ['id'] } }])
})
afterAll(async () => {
  for (const s of spaces) await s.close()
  await server.stop()
})

describe('Databricks', () => {
  it('lists and describes what is there without a warehouse', async () => {
    const free = open({ options: '' })
    expect(await free.catalog('', (s) => s.serverInfo())).toMatchObject({ flavor: 'Databricks', database: D, databases: ['main', 'samples', 'system'], schemas: ['default', 'sales', 'information_schema'] })
    expect((await free.catalog(D, (s) => s.listObjects('default'))).map((o) => `${o.kind} ${o.name} ${o.signature ?? ''}`.trim())).toEqual(['table boxes', 'view cheap', 'table pens', 'function twice n int'])
    expect(await free.describe(D, 'default', 'pens')).toMatchObject({ kind: 'table', rowKey: [], pageOrder: ['id'], columns: [{ name: 'id', type: 'bigint', kind: 'number', nullable: false, primaryKey: true }, { kind: 'text' }, { type: 'decimal(12,2)' }, { kind: 'boolean' }, { kind: 'binary' }, { type: 'timestamp' }, { type: 'timestamp_ntz' }, { kind: 'json' }] })
    expect((await free.describe(D, 'default', 'boxes')).foreignKeys).toEqual([{ name: 'of_pen', columns: ['pen'], refSchema: 'default', refTable: 'pens', refColumns: ['id'], onUpdate: '', onDelete: '' }])
    expect((await free.catalog(D, (s) => s.diagram('default'))).keys).toHaveLength(1)
    expect((await free.catalog(D, (s) => s.columnNames('default')))['boxes']).toEqual(['id', 'pen'])
    expect(await free.catalog(D, (s) => s.definition('default', { name: 'twice', kind: 'function' }))).toBe("CREATE OR REPLACE FUNCTION `default`.`twice`(`n` int)\nRETURNS INT\nCOMMENT 'it\\'s two'\nRETURN n * 2")
    expect(server.asked).toEqual([])
    await expect(free.describe(D, 'default', 'nothing')).rejects.toThrow('no longer exists')
    expect((await run('SELECT 1', free))[0]!.error?.message).toContain('No warehouse is chosen')
  })
  it('signs in with a token or a service principal', async () => {
    await expect(open({}, 'wrong').catalog('', (s) => s.serverInfo())).rejects.toThrow('did not accept this sign-in')
    expect((await one('SELECT 1 AS n', open({ user: server.client.id }, server.client.secret))).rows).toEqual([['1']])
    await expect(open({ user: server.client.id }, 'wrong').catalog('', (s) => s.serverInfo())).rejects.toThrow('service principal')
  })
  it('reads every kind of value, and many rows', async () => {
    server.busy = 2
    const set = await one('SELECT * FROM pens ORDER BY id')
    expect(set.rows).toEqual([['1', 'Red', '1.50', 'true', '0x00ff', '2026-01-02 03:04:05.5+00:00', '2026-01-02 03:04:05', '["a","b"]'], ['2', "it's \\ 100%", '20.00', 'false', null, null, null, null]])
    expect(set.columns.map((c) => c.type)).toContain('decimal(12,2)')
    const many = await one('SELECT * FROM range(3000)')
    expect([many.rows.length, many.truncated]).toEqual([1500, true])
    let count = 0
    await db.export(D, 'SELECT * FROM range(3000)', { columns: () => {}, rows: (r) => { count += r.length; return Promise.resolve() } }, new AbortController().signal)
    expect(count).toBe(3000)
  })
  it('browses and filters', async () => {
    const filter = (column: string, op: string, value = '') => ids({ filters: [{ column, op: op as never, value }] })
    expect(await ids({})).toEqual(['1', '2'])
    expect(await filter('name', 'contains', 'red')).toEqual(['1'])
    expect(await filter('name', '=', "it's \\ 100%")).toEqual(['2'])
    expect(await filter('ok', '=', 'true')).toEqual(['1'])
    expect(await filter('price', '>', '2')).toEqual(['2'])
    expect(await filter('tags', 'contains', '"b"')).toEqual(['1'])
  })
  it('says how many rows were changed, and where a mistake is', async () => {
    expect(await one("UPDATE pens SET name = 'Blue' WHERE id = 1")).toMatchObject({ affected: 1, columns: [] })
    expect((await run('SELECT nothing'))[0]!.error).toMatchObject({ code: 'PARSE_SYNTAX_ERROR', position: 7 })
    await expect(run('DELETE FROM pens', open({ readOnly: true }))).rejects.toThrow('read-only')
  })
  it('keeps what USE chose, and says what would be forgotten', async () => {
    expect((await one('USE SCHEMA sales')).notices[0]).toContain('sales')
    await one('SELECT 1')
    expect(server.asked.at(-1)).toMatchObject({ catalog: 'main', schema: 'sales' })
    expect((await run('USE nowhere'))[0]!.error?.message).toContain('no schema nowhere')
    await one('USE main.default')
    for (const sql of ['CREATE OR REPLACE TEMPORARY VIEW a AS SELECT 1', 'DECLARE x INT', 'BEGIN TRANSACTION']) expect((await run(sql))[0]!.error?.code, sql).toBe('NOTHING_KEPT')
  })
  it('stops a statement on the server too', async () => {
    server.slow = 5000
    const going = run('SELECT 1')
    setTimeout(() => void db.cancel('t'), 300)
    const [outcome] = await going
    server.slow = 0
    expect(outcome!.error?.code).toBe('CANCELLED')
    expect(server.cancelled).toHaveLength(1)
    expect(await db.catalog(D, (s) => s.processes!())).toMatchObject([{ id: 'q1', user: 'asha', seconds: 5 }])
  })
  it('makes and changes a table, imports into it and explains', async () => {
    const draft = { ...blankTable('databricks'), name: 'notes' }
    draft.columns[0]!.autoIncrement = false
    Object.assign(draft.columns[1]!, { name: 'text', default: "'a'", comment: 'some words' })
    await db.applySchema(D, createTableSql('default', draft, 'databricks'))
    async function* batches() { yield [['1', 'x'], ['2', null]] }
    expect(await db.importRows(D, await about('notes'), ['id', 'text'], batches(), new AbortController().signal, () => {})).toBe(2)
    expect((await one('SELECT * FROM notes ORDER BY id')).rows).toEqual([['1', 'x'], ['2', null]])
    const before = draftFrom(await about('notes'), 'databricks', '')
    const after = structuredClone(before)
    after.columns[1]!.name = 'words'
    after.columns.push({ ...newColumn('databricks'), name: 'more', type: 'date', default: 'CURRENT_DATE()' })
    expect(alterTableSql('default', before, after, 'databricks')).toEqual([
      "ALTER TABLE `default`.`notes` SET TBLPROPERTIES ('delta.columnMapping.mode' = 'name')", 'ALTER TABLE `default`.`notes` RENAME COLUMN `text` TO `words`', "ALTER TABLE `default`.`notes` SET TBLPROPERTIES ('delta.feature.allowColumnDefaults' = 'supported')",
      'ALTER TABLE `default`.`notes` ADD COLUMN `more` date', 'ALTER TABLE `default`.`notes` ALTER COLUMN `more` SET DEFAULT CURRENT_DATE()',
    ])
    const plan = await one('EXPLAIN SELECT * FROM pens')
    expect(readPlan(['plan'], plan.rows as string[][], 'databricks')).toMatchObject([{ title: 'PhotonResultStage', children: [{ title: 'PhotonScan parquet main.default.pens', fullScan: true }] }])
  })
})
