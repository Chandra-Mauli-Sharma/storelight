import { execFile, fork, spawn as spawnProgram } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { checkUp } from '../../src/core/checkup'
import { copyTables } from '../../src/core/copy'
import { closeDuckdb, createDuckdb, setDuckdbProcess } from '../../src/core/duckdb'
import type { DuckReply } from '../../src/core/duckdbHost'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { Workspace } from '../../src/core/workspace'
import { findingsOf } from '../../src/shared/checkup'
import { columnSummarySql } from '../../src/shared/columnSummary'
import { alterTableSql, blankTable, createTableSql, draftFrom, newColumn } from '../../src/shared/ddl'
import { explainSql, readPlan } from '../../src/shared/plan'
import { browseSql, conditionSql, findSql } from '../../src/shared/rows'
import { dropSql } from '../../src/shared/routines'
import type { Cell, ConnectionProfile, FilterOp, RowChange } from '../../src/shared/types'

let started = 0
const spawn = (file: string) => {
  started++
  const child = fork(join(import.meta.dirname, '../../src/core', file), { silent: true })
  return {
    send: (m: object) => { if (child.connected) child.send(m) }, onMessage: (l: (m: never) => void) => void child.on('message', (m) => l(m as never)),
    onExit: (l: () => void) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
}
setDuckdbProcess(() => spawn('duckdbHost.ts') as ReturnType<Parameters<typeof setDuckdbProcess>[0]> & { reply?: DuckReply })
setSqliteProcess(() => spawn('sqliteHost.ts') as ReturnType<Parameters<typeof setSqliteProcess>[0]> & { reply?: HostReply })

let folder: string
let file: string
let ws: Workspace
const profile = (path: string, extra: Partial<ConnectionProfile> = {}): ConnectionProfile => ({
  id: 'x', name: 'test', engine: 'duckdb', host: '', port: 1, user: '', database: '', file: path, environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' },
  connectTimeoutMs: 8000, statementTimeoutMs: 0, ...extra,
})
const run = (sql: string, key = 'tab', manualCommit = false) => ws.run(key, sql, { database: 'shop', maxRows: 1000, manualCommit })
const rowsOf = async (sql: string, key = 'check'): Promise<Cell[][]> => {
  const last = (await run(sql, key)).outcomes.at(-1)!
  if (last.error) throw new Error(last.error.message)
  return last.results[0]!.rows
}
const describe = (table: string, schema = 'main') => ws.catalog('shop', (s) => s.describeTable(schema, table))
const never = new AbortController().signal

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'duckdb-'))
  file = join(folder, 'shop.duckdb')
  await createDuckdb(file)
  await expect(createDuckdb(file)).rejects.toThrow(/already a file/)
  ws = new Workspace(profile(file), {})
  const report = await run(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name VARCHAR NOT NULL, code VARCHAR UNIQUE);
    CREATE SEQUENCE order_ids;
    CREATE TABLE orders (id BIGINT PRIMARY KEY DEFAULT nextval('order_ids'), customer INTEGER REFERENCES customers (id), total DECIMAL(10,2), data BLOB, doc JSON, "odd name" VARCHAR DEFAULT 'a;b', tags VARCHAR[], twice DECIMAL(12,2) GENERATED ALWAYS AS (total * 2));
    COMMENT ON COLUMN orders.total IS 'What was paid';
    CREATE INDEX by_total ON orders (total);
    CREATE VIEW big AS SELECT * FROM orders WHERE total > 100;
    CREATE MACRO half(x) AS x / 2;
    CREATE MACRO above(x) AS TABLE SELECT id, total FROM orders WHERE total > x;
    CREATE SCHEMA other;
    CREATE TABLE other.log (what VARCHAR, seen TIMESTAMP);
    INSERT INTO customers VALUES (1, 'Asha', 'a'), (2, 'O''Brien \\', 'b');
    INSERT INTO orders (customer, total, data, doc, tags) VALUES (1, 10, '\\xDE\\xAD'::BLOB, '{"n": 1}', ['x', 'it''s, y', NULL]);`)
  expect(report.outcomes.map((o) => o.error?.message).filter(Boolean)).toEqual([])
  expect(report.outcomes).toHaveLength(12)
  expect(report.outcomes.at(-1)!.results[0]).toMatchObject({ affected: 1 })
})
afterAll(async () => { await ws.close(); await rm(folder, { recursive: true, force: true }) })

it('says what is in the file', async () => {
  expect(await ws.connect()).toMatchObject({ flavor: 'DuckDB', database: 'shop', databases: ['shop'], schemas: ['main', 'other'] })
  const objects = await ws.catalog('shop', (s) => s.listObjects('main'))
  expect(objects.map((o) => `${o.kind} ${o.name}${o.signature ? `(${o.signature})` : ''}${o.rows ? ' rows' : ''}`)).toEqual(['view big', 'table customers', 'table orders', 'function above(x) rows', 'function half(x)'])
  const orders = await describe('orders')
  expect(orders).toMatchObject({
    kind: 'table', rowKey: ['id'], referencedBy: [],
    foreignKeys: [{ columns: ['customer'], refSchema: 'main', refTable: 'customers', refColumns: ['id'] }],
  })
  expect(orders.columns.map((c) => [c.name, c.type, c.kind, c.nullable, c.default, c.primaryKey, c.autoIncrement, c.generated, c.comment])).toEqual([
    ['id', 'bigint', 'number', false, "nextval('order_ids')", true, true, false, ''], ['customer', 'integer', 'number', true, null, false, false, false, ''],
    ['total', 'decimal(10,2)', 'number', true, null, false, false, false, 'What was paid'], ['data', 'blob', 'binary', true, null, false, false, false, ''],
    ['doc', 'json', 'json', true, null, false, false, false, ''], ['odd name', 'varchar', 'text', true, "'a;b'", false, false, false, ''],
    ['tags', 'varchar[]', 'other', true, null, false, false, false, ''], ['twice', 'decimal(12,2)', 'number', true, expect.stringContaining('total * 2'), false, false, true, ''],
  ])
  expect(orders.indexes.map((i) => [i.columns, i.unique, i.primary, i.constraint ?? false])).toEqual([[['id'], true, true, true], [['total'], false, false, false]])
  expect((await describe('customers')).referencedBy).toEqual([{ schema: 'main', table: 'orders', columns: ['customer'], refColumns: ['id'] }])
  expect((await describe('big')).rowKey).toEqual([])
  await expect(describe('nope')).rejects.toThrow(/no longer exists/)
  const diagram = await ws.catalog('shop', (s) => s.diagram('main'))
  expect(diagram.tables.map((t) => t.name)).toEqual(['customers', 'orders'])
  expect(diagram.tables[1]!.columns[0]).toEqual({ name: 'id', type: 'bigint', primaryKey: true })
  expect(diagram.keys).toEqual([{ table: 'orders', columns: ['customer'], refTable: 'customers', refColumns: ['id'] }])
  expect((await ws.catalog('shop', (s) => s.columnNames('main')))['customers']).toEqual(['id', 'name', 'code'])
  const text = (name: string, kind: 'table' | 'view' | 'function') => ws.catalog('shop', (s) => s.definition('main', { name, kind }))
  expect(await text('orders', 'table')).toMatch(/^CREATE TABLE orders\([\s\S]*;\n\nCREATE INDEX by_total ON orders/)
  // The text of a macro makes the same macro again.
  for (const name of ['half', 'above']) await rowsOf(await text(name, 'function'))
  expect(await rowsOf('SELECT half(5), (SELECT count(*) FROM above(3))')).toEqual([['2.5', '1']])
})

it('shows every type as text that DuckDB takes back', async () => {
  const [result] = (await run(`SELECT 1::TINYINT a, 9223372036854775807::BIGINT b, 170141183460469231731687303715884105727::HUGEINT c, 1.10::DECIMAL(9,2) d, 0.1::FLOAT e, 3::DOUBLE f, 'nan'::DOUBLE g, true h,
    '\\x00\\xFF'::BLOB i, [1, NULL] j, [1.0::DOUBLE] k, {'a b': 'it''s', 'n': [1]} l, MAP {'k,1': 'v''1'} m, DATE '2024-02-29' n, TIME '10:00:00.5' o, TIMESTAMP '2024-01-02 03:04:05.6' p,
    TIMESTAMPTZ '2024-01-02 03:04:05+05:30' q, INTERVAL 3 DAY r, '5b0c0f5e-0000-4000-8000-000000000001'::UUID s, 'b'::ENUM('a', 'b') t, '{"x": [1]}'::JSON u, NULL v, ['null', '', 'a', 'x\\y'] w`)).outcomes[0]!.results
  expect(result!.rows[0]).toEqual([
    '1', '9223372036854775807', '170141183460469231731687303715884105727', '1.10', '0.1', '3.0', 'nan', 'true', '0x00FF', '[1, NULL]', '[1.0]', "{'a b': 'it\\'s', 'n': [1]}", "{'k,1'='v\\'1'}", '2024-02-29', '10:00:00.5',
    '2024-01-02 03:04:05.6', '2024-01-01 21:34:05+00', '3 days', '5b0c0f5e-0000-4000-8000-000000000001', 'b', '{"x": [1]}', null, "['null', '', a, 'x\\\\y']",
  ])
  expect(result!.columns.map((c) => c.kind)).toEqual([
    'number', 'number', 'number', 'number', 'number', 'number', 'number', 'boolean', 'binary', 'other', 'other', 'other', 'other', 'temporal', 'temporal', 'temporal', 'temporal', 'other', 'other', 'text', 'json', 'text', 'other',
  ])
  expect(result!.columns[19]!.type).toBe("enum('a', 'b')")
  // Copied into a table as plain text, they are the same values again.
  const typed = result!.columns.map((c, i) => [c.type || 'integer', result!.rows[0]![i]!, `c${i}`] as [string, string | null, string])
  await rowsOf(`CREATE TABLE kinds (id INTEGER PRIMARY KEY, ${typed.map(([type, , name]) => `${name} ${type}`).join(', ')})`)
  const detail = await describe('kinds')
  const values = Object.fromEntries([['id', '1'], ...typed.map(([, value, name]) => [name, value])]) as Record<string, string | null>
  await ws.applyChanges('edit', 'shop', [{ type: 'insert', values }], detail)
  expect((await rowsOf('SELECT * EXCLUDE (id) FROM kinds'))[0]).toEqual(result!.rows[0])
})

it('saves changes to rows all together, and can take them back', async () => {
  const detail = await describe('orders')
  const changes: RowChange[] = [
    { type: 'insert', values: { customer: '2', total: '99.5', data: '0x00', doc: null, 'odd name': "it's \\ \0 🎉", tags: '[a, b]' } },
    { type: 'update', key: { id: '1' }, set: { total: '12.25', data: null }, before: { total: '10.00', data: '0xDEAD' } },
  ]
  let back: RowChange[] | null = null
  expect(await ws.applyChanges('edit', 'shop', changes, detail, (b) => { back = b })).toBe(2)
  expect(await rowsOf('SELECT id, customer, total, data, "odd name", tags FROM orders ORDER BY id')).toEqual([['1', '1', '12.25', null, 'a;b', "[x, 'it\\'s, y', NULL]"], ['2', '2', '99.50', '0x00', "it's \\ \0 🎉", '[a, b]']])
  await expect(ws.applyChanges('edit', 'shop', [{ type: 'delete', key: { id: '2' } }, { type: 'update', key: { id: '1' }, set: { total: '1' }, before: { total: '10.00' } }], detail)).rejects.toThrow(/changed or deleted by someone else/)
  expect(await rowsOf('SELECT count(*) FROM orders')).toEqual([['2']])
  await ws.applyChanges('edit', 'shop', back!, detail)
  expect(await rowsOf('SELECT id, total, data FROM orders')).toEqual([['1', '10.00', '0xDEAD']])
})

it('finds out whose rows a query shows', async () => {
  const source = async (sql: string) => {
    const [result] = (await run(sql, 'source')).outcomes[0]!.results
    return ws.resultSource('shop', sql, result!.columns)
  }
  expect(await source('SELECT total AS t, o.ID, upper(doc) FROM orders o WHERE total > 1 ORDER BY 1')).toMatchObject({ columns: ['total', 'id', null], detail: { name: 'orders' } })
  expect(await source('SELECT *, 1 AS one FROM other.log')).toMatchObject({ why: expect.stringContaining('no primary key') })
  expect(await source('SELECT * FROM customers')).toMatchObject({ columns: ['id', 'name', 'code'] })
  expect(await source('SELECT * EXCLUDE (code) FROM customers')).toMatchObject({ why: expect.stringContaining('straight') })
  expect(await source('SELECT * FROM big')).toMatchObject({ why: 'Views cannot be edited here' })
  expect(await source('SELECT name FROM customers')).toMatchObject({ why: 'Add id to the query to edit its rows' })
  expect(await source("SELECT * FROM range(3)")).toHaveProperty('why')
})

it('filters, sorts and finds in every kind of column', async () => {
  const detail = await describe('kinds')
  const request = { schema: 'main', table: 'kinds', filters: [], rawWhere: '', sort: { column: 'c0', descending: true }, limit: 5, offset: 0 }
  expect(await rowsOf(browseSql(request, detail, 'duckdb'))).toHaveLength(1)
  const ops: [string, FilterOp, string][] = [
    ['c1', '=', '9223372036854775807'], ['c5', '>', '1'], ['c6', '=', 'nan'], ['c7', '=', 'true'], ['c8', '=', '0x00FF'], ['c9', 'contains', '1, '], ['c13', '<', '2025-01-01'], ['c18', '=', '5b0c0f5e-0000-4000-8000-000000000001'],
    ['c19', 'in', 'a,b'], ['c20', 'contains', 'X'], ['c22', 'is not null', ''], ['c15', 'starts with', '2024-01'],
  ]
  for (const [column, op, value] of ops) {
    const c = detail.columns.find((x) => x.name === column)!
    expect(await rowsOf(`SELECT id FROM kinds WHERE ${conditionSql(`"${column}"`, c, { op, value }, 'duckdb')}`), column).toEqual([['1']])
  }
  for (const [text, exact] of [['b', true], ['2024-02-29', true], ['0.1', true], ['1.1', true], ['1.101', true], ['BRIEN', false], ['nothing here', false]] as const) {
    const found = findSql(detail, { text, exact }, 'duckdb')!
    expect((await rowsOf(found.sql)).length, text).toBe(['b', '2024-02-29', '0.1', '1.1'].includes(text) ? 1 : 0)
  }
  for (const c of detail.columns.filter((x) => x.kind !== 'binary')) for (const sql of columnSummarySql(request, detail, c.name, 'duckdb')) await rowsOf(sql)
})

it('keeps a transaction in its own tab, and says when it failed', async () => {
  expect((await run("INSERT INTO customers VALUES (7, 'New', 'n')", 'hold', true)).inTransaction).toBe(true)
  expect(await rowsOf('SELECT count(*) FROM customers')).toEqual([['2']])
  const failed = await run('SELECT nope FROM customers', 'hold', true)
  expect(failed.outcomes[0]!.error).toMatchObject({ message: expect.stringContaining('nope'), position: 7 })
  await expect(ws.endTransaction('hold', 'commit')).rejects.toThrow(/rolled everything back/)
  expect(await rowsOf('SELECT count(*) FROM customers')).toEqual([['2']])
  await run("INSERT INTO customers VALUES (7, 'New', 'n')", 'hold', true)
  await ws.endTransaction('hold', 'commit')
  expect(await rowsOf('SELECT count(*) FROM customers')).toEqual([['3']])
  expect((await run("\nSELECT 1 +\n  ;; SELECT\n  nopes('é')", 'hold')).outcomes.at(-1)!.error!.message).toBeTruthy()
})

it('stops a long query, and the other tabs go on in the same process', async () => {
  const before = started
  const slow = run('SELECT count(*) FROM range(100000000000) a, range(1000) b', 'slow')
  await new Promise((r) => setTimeout(r, 400))
  expect(await rowsOf('SELECT 1', 'other')).toEqual([['1']])
  await ws.cancel('slow')
  expect((await slow).outcomes[0]!.error).toMatchObject({ code: 'CANCELLED' })
  expect(await rowsOf('SELECT 2', 'slow')).toEqual([['2']])
  expect(started).toBe(before)
  const short = new Workspace(profile(file, { statementTimeoutMs: 300 }), {})
  expect((await short.run('t', 'SELECT count(*) FROM range(100000000000) a, range(1000) b', { database: '', maxRows: 1, manualCommit: false })).outcomes[0]!.error).toMatchObject({ code: 'TIMEOUT' })
  await short.close()
})

it('exports a large result in parts, and stops half way', async () => {
  let rows = 0
  await ws.export('shop', 'SELECT i, i::VARCHAR t FROM range(200000) r(i)', { columns: () => {}, rows: (batch) => { rows += batch.length; return Promise.resolve() } }, never)
  expect(rows).toBe(200_000)
  const stop = new AbortController()
  await expect(ws.export('shop', 'SELECT i FROM range(100000000) r(i)', { columns: () => {}, rows: () => { stop.abort(); return Promise.resolve() } }, stop.signal)).rejects.toThrow()
  const [cut] = (await ws.run('tab', 'SELECT * FROM range(100000)', { database: '', maxRows: 10, manualCommit: false })).outcomes[0]!.results
  expect(cut).toMatchObject({ truncated: true })
  expect(cut!.rows).toHaveLength(10)
})

it('lets an AI tool read this database and nothing else', async () => {
  await writeFile(join(folder, 'secret.csv'), 'a,b\n1,2\n')
  const read = (sql: string) => ws.readOnce('ai', '', sql, 100, never)
  expect((await read('SELECT count(*) AS n FROM customers')).rows).toEqual([['3']])
  expect((await read('WITH a AS (SELECT * FROM range(3)) FROM a')).rows).toHaveLength(3)
  expect((await read('DESCRIBE customers')).rows).toHaveLength(3)
  expect((await read('EXPLAIN SELECT * FROM customers')).rows).toHaveLength(1)
  const path = join(folder, 'secret.csv')
  for (const sql of [
    `SELECT * FROM '${path}'`, `SELECT * FROM "${path}"`, `SELECT * FROM \`${path}\``, `FROM read_csv('${path}')`, `SELECT (SELECT max(a) FROM read_csv_auto('${path}'))`, `SUMMARIZE '${path}'`, `DESCRIBE "${path}"`, `EXPLAIN ANALYZE SELECT * FROM '${path}'`,
    `SELECT * FROM glob('/*')`, `SELECT * FROM query('SELECT 1')`, "SELECT current_setting('home_directory')", "INSERT INTO customers VALUES (9, 'x', 'y')", `COPY customers TO '${path}'`, "SELECT nextval('order_ids')", `ATTACH '${path}' AS z`,
    `WITH q AS (SELECT * FROM read_text('${path}')) SELECT * FROM q`, `SELECT * FROM customers, '${path}'`, `SELECT * FROM (VALUES (1)) t JOIN "${path}" ON true`,
  ]) await expect(read(sql), sql).rejects.toThrow()
  expect(await rowsOf('SELECT count(*) FROM customers')).toEqual([['3']])
  // A person may read files.
  expect(await rowsOf(`SELECT * FROM '${path}'`)).toEqual([['1', '2']])
})

it('makes and changes tables', async () => {
  const pets = blankTable('duckdb')
  pets.name = 'pets'
  Object.assign(pets.columns[1]!, { name: 'name', comment: "Its 'name'" })
  pets.columns.push({ ...newColumn('duckdb'), name: 'born', type: 'timestamp', default: 'now()', nullable: false })
  pets.indexes.push({ id: 'i', from: null, name: '', columns: ['name'], unique: false })
  await ws.applySchema('shop', createTableSql('main', pets, 'duckdb'))
  await rowsOf("INSERT INTO pets (name) VALUES ('Rex')")
  const detail = await describe('pets')
  expect(detail.columns[0]).toMatchObject({ name: 'id', autoIncrement: true, primaryKey: true })
  expect(detail.columns[1]).toMatchObject({ comment: "Its 'name'" })
  const before = draftFrom(detail, 'duckdb', '')
  expect(alterTableSql('main', before, structuredClone(before), 'duckdb')).toEqual([])
  const after = structuredClone(before)
  after.name = 'animals'
  after.columns[1]!.name = 'called'
  after.columns[1]!.nullable = false
  after.columns[2]!.type = 'date'
  after.columns[2]!.default = 'current_date'
  after.columns.push({ ...newColumn('duckdb'), name: 'kind', nullable: false, default: "'dog'", comment: 'Which animal' })
  after.indexes.push({ id: 'j', from: null, name: 'by_kind', columns: ['kind'], unique: false })
  await ws.applySchema('shop', alterTableSql('main', before, after, 'duckdb'))
  const now = await describe('animals')
  expect(now.columns.map((c) => [c.name, c.type, c.nullable, c.comment])).toEqual([['id', 'bigint', false, ''], ['called', 'varchar', false, "Its 'name'"], ['born', 'date', false, ''], ['kind', 'varchar', false, 'Which animal']])
  expect(now.indexes.map((i) => i.columns)).toEqual([['id'], ['kind'], ['called']])
  expect(await rowsOf('SELECT called, kind FROM animals')).toEqual([['Rex', 'dog']])
  await rowsOf(dropSql('duckdb', 'main', { name: 'above', kind: 'function', rows: true }))
  expect((await ws.catalog('shop', (s) => s.listObjects('main'))).some((o) => o.name === 'above')).toBe(false)
})

it('reads its plans, with and without running the query', async () => {
  for (const analyze of [false, true]) {
    const [set] = (await run(explainSql('SELECT name, count(*) FROM customers c JOIN orders o ON o.customer = c.id GROUP BY name', 'duckdb', analyze))).outcomes[0]!.results
    const plan = readPlan(set!.columns.map((c) => c.name), set!.rows as (string | null)[][], 'duckdb')
    const all = plan.flatMap(function flat(n): typeof plan { return [n, ...n.children.flatMap(flat)] })
    expect(all.some((n) => n.fullScan && /on (?:customers|orders)$/.test(n.title)), JSON.stringify(all.map((n) => n.title))).toBe(true)
    expect(all.some((n) => n.actualRows !== null)).toBe(analyze)
  }
})

it('imports rows, checks the schema up and backs it up while it is open', async () => {
  const log = await describe('log', 'other')
  async function* batches() { yield Array.from({ length: 1200 }, (_, i) => [`line ${i}`, '2024-01-01 00:00:00']) }
  expect(await ws.importRows('shop', log, ['what', 'seen'], batches(), never, () => {})).toBe(1200)
  const report = await ws.catalog('shop', (s) => checkUp(s, 'duckdb', 'other'))
  expect(findingsOf(report, 'other', 'duckdb').map((f) => [f.kind, f.table])).toEqual([['no-key', 'log']])
  const copy = join(folder, "it's a copy.duckdb")
  await ws.backupDuckdb(copy, never)
  const other = new Workspace(profile(copy, { readOnly: true }), {})
  const count = await other.run('t', 'SELECT (SELECT count(*) FROM other.log), (SELECT count(*) FROM big), half(4)', { database: '', maxRows: 5, manualCommit: false })
  expect(count.outcomes[0]!.results[0]!.rows).toEqual([['1200', '0', '2.0']])
  await expect(other.run('t', 'DELETE FROM customers', { database: '', maxRows: 5, manualCommit: false })).rejects.toThrow(/read-only/)
  await other.close()
})

it('copies tables to and from SQLite', async () => {
  const path = join(folder, 'other.sqlite')
  await writeFile(path, '')
  const lite = new Workspace(profile(path, { engine: 'sqlite' }), {})
  const target = { connectionId: 'y', database: 'main', schema: 'main' }
  const there = await copyTables({ workspace: ws, database: 'shop', schema: 'main' }, { workspace: lite, database: 'main', schema: 'main' }, { target, tables: ['customers', 'orders', 'kinds'], existing: 'skip', structureOnly: false, jobId: 'j' }, never, () => {})
  expect(there.map((r) => [r.table, r.status, r.rows, r.error])).toEqual([['customers', 'copied', 3, undefined], ['orders', 'copied', 1, undefined], ['kinds', 'copied', 1, undefined]])
  const back = await copyTables({ workspace: lite, database: 'main', schema: 'main' }, { workspace: ws, database: 'shop', schema: 'other' }, { target: { connectionId: 'x', database: 'shop', schema: 'other' }, tables: ['customers', 'orders', 'kinds'], existing: 'skip', structureOnly: false, jobId: 'k' }, never, () => {})
  expect(back.map((r) => [r.table, r.status, r.rows, r.error])).toEqual([['customers', 'copied', 3, undefined], ['orders', 'copied', 1, undefined], ['kinds', 'copied', 1, undefined]])
  expect(await rowsOf('SELECT id, name, code FROM other.customers ORDER BY id')).toEqual(await rowsOf('SELECT * FROM customers ORDER BY id'))
  await lite.close()
})

it('says what is wrong with a file', async () => {
  await expect(new Workspace(profile(join(folder, 'nope.duckdb')), {}).connect()).rejects.toThrow(/There is no file/)
  const bad = join(folder, 'bad.duckdb')
  await writeFile(bad, 'hello '.repeat(5000))
  await expect(new Workspace(profile(bad), {}).connect()).rejects.toThrow(/not a DuckDB database/)
  const open = `require(${JSON.stringify(join(import.meta.dirname, '../../node_modules/@duckdb/node-api'))}).DuckDBInstance.create(${JSON.stringify(file)}).then(async (i) => { await i.connect(); console.log('open'); setInterval(() => {}, 1000) }, (e) => { console.log(e.message); process.exit(1) })`
  // While the app uses the file no other program can, and the other way round.
  await rowsOf('SELECT 1')
  await expect(promisify(execFile)(process.execPath, ['-e', open])).rejects.toMatchObject({ stdout: expect.stringMatching(/lock/i) })
  await ws.close()
  await closeDuckdb()
  const other = spawnProgram(process.execPath, ['-e', open])
  await new Promise<void>((resolve) => { const t = setTimeout(resolve, 6000); other.stdout!.on('data', (d) => { if (String(d).includes('open')) { clearTimeout(t); resolve() } }) })
  await expect(new Workspace(profile(file), {}).connect()).rejects.toThrow(/Another program has this file open/)
  other.kill('SIGKILL')
})
