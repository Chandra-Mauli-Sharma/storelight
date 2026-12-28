import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import { alterTableSql, blankTable, createTableSql, draftFrom, newColumn } from '../../src/shared/ddl'
import { browseSql } from '../../src/shared/rows'
import type { BrowseRequest, ConnectionProfile, RowChange } from '../../src/shared/types'

const INSTANCE = `test-${process.pid}`
const HOST = 'http://127.0.0.1:19020/v1'
const post = async (path: string, body: object): Promise<void> => {
  const answer = await fetch(`${HOST}/${path}`, { method: 'POST', body: JSON.stringify(body) })
  if (!answer.ok) throw new Error(await answer.text())
}
const spaces: Workspace[] = []
const open = (more: Partial<ConnectionProfile> = {}): Workspace => {
  const space = new Workspace({
    id: randomUUID(), name: 'test', engine: 'spanner', host: '127.0.0.1', port: 19020, user: '', database: '', environment: 'development', readOnly: false, options: `project=demo&instance=${INSTANCE}`,
    tls: { mode: 'disable', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 5000, statementTimeoutMs: 0, ...more,
  }, {})
  spaces.push(space)
  return space
}
const db = open()
const D = 'shop'
const run = async (script: string, on = db, maxRows = 1000, tab = 't') => (await on.run(tab, script, { database: D, maxRows, manualCommit: false })).outcomes
const one = async (sql: string, on = db, maxRows = 1000, tab = 't') => { const o = (await run(sql, on, maxRows, tab)).at(-1)!; if (o.error) throw new Error(o.error.message); return o.results[0]! }
const ask = (more: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema: D, table: 'pens', filters: [], rawWhere: '', sort: null, limit: 10, offset: 0, ...more })
const about = (table = 'pens') => db.describe(D, D, table)
const ids = async (more: Partial<BrowseRequest>) => (await db.browse('b', D, ask(more), await about())).result.rows.map((r) => r[0])
const names = async () => (await db.catalog(D, (s) => s.listObjects(D))).map((o) => o.name)

beforeAll(async () => {
  await post('projects/demo/instances', { instanceId: INSTANCE, instance: { config: 'projects/demo/instanceConfigs/emulator-config', displayName: 'Test', nodeCount: 1 } })
  await post(`projects/demo/instances/${INSTANCE}/databases`, { createStatement: 'CREATE DATABASE `empty`' })
  await post(`projects/demo/instances/${INSTANCE}/databases`, { createStatement: 'CREATE DATABASE shop', extraStatements: [
    'CREATE SCHEMA sales',
    `CREATE TABLE pens (id INT64 NOT NULL, name STRING(100), price NUMERIC, weight FLOAT64, raw BYTES(MAX), \`at\` TIMESTAMP OPTIONS (allow_commit_timestamp=true), day DATE, about JSON, tags ARRAY<STRING(20)>, ok BOOL DEFAULT (true),
      total NUMERIC AS (price * 2) STORED, CONSTRAINT cheap CHECK (price < 1000)) PRIMARY KEY (id)`,
    'CREATE UNIQUE INDEX by_name ON pens(name DESC) STORING (price)',
    'CREATE TABLE pen_colours (id INT64 NOT NULL, colour STRING(20) NOT NULL) PRIMARY KEY (id, colour), INTERLEAVE IN PARENT pens ON DELETE CASCADE',
    'CREATE TABLE sales.orders (nr INT64 NOT NULL, pen INT64, CONSTRAINT which FOREIGN KEY (pen) REFERENCES pens (id)) PRIMARY KEY (nr)',
    'CREATE VIEW cheap_pens SQL SECURITY INVOKER AS SELECT pens.id, pens.name FROM pens WHERE pens.price < 10',
  ] })
  await one(`INSERT INTO pens (id, name, price, weight, raw, \`at\`, day, about, tags) VALUES (1, 'red', NUMERIC '1.5', 12.0, b'\\x00\\xff', TIMESTAMP '2026-01-02 03:04:05.123456789Z', DATE '2026-01-02', JSON '{"a": [1, null]}', ['x', 'it''s']),
    (2, "Zoë's 100%", NUMERIC '12345678901234567890.123456789', CAST('inf' AS FLOAT64), NULL, NULL, NULL, NULL, []), (9007199254740993, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`.replace('12345678901234567890.123456789', '999.123456789').replaceAll("'it''s'", '"it\'s"'))
}, 60_000)
afterAll(async () => { await Promise.all(spaces.map((s) => s.close())) })

describe('Spanner', () => {
  it('connects and looks around', async () => {
    expect(await db.connect()).toMatchObject({ flavor: 'Spanner', databases: ['empty', 'shop'], encrypted: false })
    expect(await db.catalog(D, (s) => s.listObjects(D))).toMatchObject([{ name: 'cheap_pens', kind: 'view' }, { name: 'pen_colours', kind: 'table' }, { name: 'pens', kind: 'table' }, { name: 'sales.orders', kind: 'table' }])
    expect(await db.catalog(D, (s) => s.listObjects('empty'))).toEqual([])
    const pens = await about()
    expect(Object.fromEntries(pens.columns.map((c) => [c.name, c.type]))).toEqual({ id: 'INT64', name: 'STRING(100)', price: 'NUMERIC', weight: 'FLOAT64', raw: 'BYTES(MAX)', at: 'TIMESTAMP', day: 'DATE', about: 'JSON', tags: 'ARRAY<STRING(20)>', ok: 'BOOL', total: 'NUMERIC' })
    expect(pens).toMatchObject({ rowKey: ['id'], indexes: [{ columns: ['id'], primary: true }, { name: 'by_name', columns: ['name'], unique: true, primary: false }], checks: [{ name: 'cheap' }], referencedBy: [{ schema: D, table: 'sales.orders', columns: ['pen'], refColumns: ['id'] }] })
    expect(pens.columns.find((c) => c.name === 'total')).toMatchObject({ generated: true })
    expect((await about('sales.orders')).foreignKeys).toMatchObject([{ name: 'which', columns: ['pen'], refTable: 'pens', refColumns: ['id'] }])
    expect((await db.catalog(D, (s) => s.columnNames(D)))['sales.orders']).toEqual(['nr', 'pen'])
    const { keys } = await db.catalog(D, (s) => s.diagram(D))
    expect(keys.map((k) => [k.table, k.columns, k.refTable])).toEqual([['pen_colours', ['id'], 'pens'], ['sales.orders', ['pen'], 'pens']])
    const definition = (name: string, kind: 'table' | 'view' = 'table') => db.catalog(D, (s) => s.definition(D, { name, kind }))
    expect(await definition('pens')).toMatch(/^CREATE TABLE pens \([\s\S]+;\n\nCREATE UNIQUE INDEX by_name ON pens[^;]+;$/)
    expect(await definition('sales.orders')).toMatch(/^CREATE TABLE sales\.orders/)
    expect(await definition('cheap_pens', 'view')).toMatch(/^CREATE VIEW cheap_pens/)
    await expect(about('nothing')).rejects.toMatchObject({ info: { code: 'NOT_FOUND' } })
  })
  it('says what is missing when it cannot connect', async () => {
    await expect(open({ options: 'project=demo' }).connect()).rejects.toMatchObject({ info: { code: 'NO_INSTANCE' } })
    await expect(open({ options: 'project=demo&instance=elsewhere' }).connect()).rejects.toMatchObject({ info: { code: 'NO_INSTANCE' } })
    await expect(open({ database: 'nowhere' }).connect()).rejects.toMatchObject({ info: { code: 'NO_DATABASE' } })
  })
  it('shows every kind of value', async () => {
    const { columns, rows, truncated } = await one('SELECT * FROM pens ORDER BY id')
    expect(columns.map((c) => c.kind)).toEqual(['number', 'text', 'number', 'number', 'binary', 'temporal', 'temporal', 'json', 'json', 'boolean', 'number'])
    expect(rows[0]).toEqual(['1', 'red', '1.5', '12', '0x00ff', '2026-01-02T03:04:05.123456789Z', '2026-01-02', '{"a":[1,null]}', '["x", "it\'s"]', 'true', '3'])
    expect([rows[1]![1], rows[1]![3], rows[1]![8], rows[2]![0], truncated]).toEqual(["Zoë's 100%", 'Infinity', '[]', '9007199254740993', false])
    expect((await one('SELECT ARRAY(SELECT AS STRUCT 9007199254740993 AS a, "x" AS b) AS s')).rows).toEqual([['[{"a": 9007199254740993, "b": "x"}]']])
    const many = await one('SELECT n FROM UNNEST(GENERATE_ARRAY(1, 5000)) AS n ORDER BY n', db, 100)
    expect([many.rows.length, many.truncated]).toEqual([100, true])
    expect((await one('SELECT n, REPEAT("ü", 1000) AS t FROM UNNEST(GENERATE_ARRAY(1, 3000)) AS n', db, 10_000)).rows).toHaveLength(3000)
  })
  it('browses, filters, sorts and counts', async () => {
    expect(browseSql(ask({ limit: 2 }), await about(), 'spanner')).toBe('SELECT * FROM `pens` ORDER BY `id` LIMIT 2 OFFSET 0')
    const filter = (column: string, op: string, value = '') => ids({ filters: [{ column, op: op as '=', value }] })
    expect(await filter('name', 'contains', 'ZOË')).toEqual(['2'])
    expect(await filter('name', 'starts with', 'RE')).toEqual(['1'])
    expect(await filter('price', '=', '1.5')).toEqual(['1'])
    expect(await filter('at', '>', '2026-01-01T00:00:00Z')).toEqual(['1'])
    expect(await filter('day', '=', '2026-01-02')).toEqual(['1'])
    expect(await filter('ok', '=', 'true')).toEqual(['1', '2', '9007199254740993'])
    expect(await filter('tags', 'contains', 'x')).toEqual(['1'])
    expect(await filter('about', 'contains', 'null')).toEqual(['1'])
    expect(await filter('raw', '=', '0x00ff')).toEqual(['1'])
    expect(await filter('id', 'in', '1, 2')).toEqual(['1', '2'])
    expect(await filter('price', 'is null')).toEqual(['9007199254740993'])
    expect(await ids({ sort: { column: 'name', descending: true } })).toEqual(['1', '2', '9007199254740993'].sort((a) => (a === '1' ? -1 : 1)))
  })
  it('saves changes to rows together, or none of them', async () => {
    const save = async (changes: RowChange[]) => db.applyChanges('b', D, changes, await about())
    await save([
      { type: 'insert', values: { id: '10', name: 'new', price: '2.25', at: '2026-05-06T07:08:09.5Z', day: '2026-05-06', about: '{"b": 1}', tags: '["p", "q"]', raw: '0xff', ok: 'false' } },
      { type: 'update', key: { id: '1' }, before: { name: 'red', tags: '["x", "it\'s"]' }, set: { name: 'crimson', tags: '["z"]' } },
    ])
    expect((await one('SELECT name, price, `at`, TO_JSON_STRING(about), tags, raw, ok FROM pens WHERE id = 10')).rows).toEqual([['new', '2.25', '2026-05-06T07:08:09.5Z', '{"b":1}', '["p", "q"]', '0xff', 'false']])
    expect((await one('SELECT name, tags FROM pens WHERE id = 1')).rows).toEqual([['crimson', '["z"]']])
    await expect(save([{ type: 'update', key: { id: '10' }, before: { name: 'new' }, set: { name: 'gone' } }, { type: 'update', key: { id: '1' }, before: { name: 'red' }, set: { name: 'other' } }])).rejects.toBeDefined()
    expect((await one('SELECT name FROM pens WHERE id = 10')).rows).toEqual([['new']])
    await save([{ type: 'delete', key: { id: '10' } }, { type: 'update', key: { id: '1' }, before: {}, set: { name: 'red' } }])
  })
  it('has transactions, and says how many rows a change reached', async () => {
    expect((await one("UPDATE pens SET weight = 1 WHERE id IN (1, 2)")).affected).toBe(2)
    const back = await run("BEGIN; UPDATE pens SET weight = 5 WHERE id = 1; SELECT weight FROM pens WHERE id = 1; ROLLBACK; SELECT weight FROM pens WHERE id = 1")
    expect(back.map((o) => o.error?.message)).toEqual([undefined, undefined, undefined, undefined, undefined])
    expect([back[2]!.results[0]!.rows, back[4]!.results[0]!.rows]).toEqual([[['5']], [['1']]])
    await run('BEGIN TRANSACTION; INSERT INTO pen_colours (id, colour) VALUES (1, "a"), (1, "b"); COMMIT TRANSACTION')
    expect((await one('DELETE FROM pen_colours WHERE true THEN RETURN colour')).rows.flat().sort()).toEqual(['a', 'b'])
    expect((await run('BEGIN; CREATE TABLE no (id INT64) PRIMARY KEY (id); ROLLBACK'))[1]!.error?.message).toMatch(/outside of transactions/)
    await run('ROLLBACK')
  })
  it('keeps a read-only connection from changing anything', async () => {
    const only = open({ readOnly: true })
    for (const sql of ['DELETE FROM pens WHERE true', 'DROP TABLE pens', 'EXPLAIN ANALYZE DELETE FROM pens WHERE true']) await expect(one(sql, only)).rejects.toBeDefined()
    expect((await one('SELECT COUNT(*) FROM pens', only)).rows).toEqual([['3']])
    expect((await db.readOnce('ai', D, 'SELECT COUNT(*) FROM pens', 10, new AbortController().signal)).rows).toEqual([['3']])
    await expect(db.readOnce('ai', D, 'DELETE FROM pens WHERE true', 10, new AbortController().signal)).rejects.toBeDefined()
  })
  it('makes a table and changes it', async () => {
    const draft = { ...blankTable('spanner'), name: 'notes' }
    Object.assign(draft.columns[1]!, { name: 'text', default: "'none'" })
    draft.columns.push({ ...newColumn('spanner'), name: 'pen', type: 'INT64' })
    draft.indexes.push({ id: 'i', from: null, name: '', columns: ['text'], unique: false })
    draft.keys.push({ id: 'k', from: null, name: 'about_pen', columns: ['pen'], refSchema: D, refTable: 'pens', refColumns: ['id'], onDelete: 'CASCADE' })
    draft.checks = [{ id: 'c', from: null, name: 'short', sql: 'LENGTH(text) < 9' }]
    await db.applySchema(D, createTableSql(D, draft, 'spanner'))
    await one('INSERT INTO notes (pen) VALUES (1)')
    const made = await about('notes')
    expect(made).toMatchObject({ rowKey: ['id'], columns: [{ name: 'id', autoIncrement: true }, { name: 'text' }, { name: 'pen' }], foreignKeys: [{ onDelete: 'CASCADE' }], checks: [{ name: 'short' }] })
    const before = draftFrom(made, 'spanner', '')
    const after = structuredClone(before)
    Object.assign(after.columns[1]!, { type: 'STRING(50)', default: "'some'" })
    after.columns.splice(2, 1)
    after.columns.push({ ...newColumn('spanner'), name: 'more', type: 'DATE' })
    Object.assign(after, { keys: [], checks: [], indexes: [{ id: 'j', from: null, name: 'by_more', columns: ['more'], unique: true }] })
    await db.applySchema(D, alterTableSql(D, before, after, 'spanner'))
    expect(await about('notes')).toMatchObject({ columns: [{ name: 'id' }, { name: 'text', type: 'STRING(50)', default: "'some'" }, { name: 'more', type: 'DATE' }], foreignKeys: [], indexes: [{ primary: true }, { name: 'by_more', unique: true }] })
    await db.applySchema(D, ['DROP INDEX by_more', 'DROP TABLE notes'])
    expect(await names()).not.toContain('notes')
  })
  it('holds changes until they are committed', async () => {
    const hold = async (sql: string) => (await db.run('hold', sql, { database: D, maxRows: 10, manualCommit: true })).outcomes.at(-1)!
    expect((await hold("INSERT INTO pens (id, name) VALUES (77, 'held')")).error).toBeUndefined()
    expect((await hold('SELECT COUNT(*) FROM pens WHERE id = 77')).results[0]!.rows).toEqual([['1']])
    expect((await hold('ROLLBACK')).error).toBeUndefined()
    expect((await one('SELECT COUNT(*) FROM pens WHERE id = 77')).rows).toEqual([['0']])
  })
  it('knows which results can be edited', async () => {
    const source = async (sql: string) => db.resultSource(D, sql, (await one(sql)).columns)
    expect(await source('SELECT Name AS n, p.ID, UPPER(name) FROM Pens p WHERE id > 0')).toMatchObject({ detail: { name: 'pens' }, columns: ['name', 'id', null] })
    expect(await source('SELECT * FROM `pens` LIMIT 1')).toMatchObject({ detail: { rowKey: ['id'] } })
    expect(await source('SELECT name FROM pens')).toEqual({ why: 'Add id to the query to edit its rows' })
    for (const sql of ['SELECT * EXCEPT (name) FROM pens', 'SELECT COUNT(*) FROM pens', 'SELECT a.id FROM pens a JOIN pens b USING (id)']) expect(await source(sql), sql).toHaveProperty('why')
  })
  it('imports rows and exports them', async () => {
    const detail = await about('pen_colours')
    async function* batches() { yield Array.from({ length: 1000 }, (_x, i) => ['1', `c${i}`]) }
    expect(await db.importRows(D, detail, ['id', 'colour'], batches(), new AbortController().signal, () => {})).toBe(1000)
    let count = 0
    await db.export(D, 'SELECT * FROM pen_colours', { columns: (c) => { expect(c.map((x) => x.name)).toEqual(['id', 'colour']) }, rows: (r) => { count += r.length; return Promise.resolve() } }, new AbortController().signal)
    expect(count).toBe(1000)
    await one('DELETE FROM pen_colours WHERE true')
  })
})
