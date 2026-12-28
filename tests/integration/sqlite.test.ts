import { fork } from 'node:child_process'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { Workspace } from '../../src/core/workspace'
import { alterTableSql, blankTable, createTableSql, draftFrom, newColumn } from '../../src/shared/ddl'
import { readPlan } from '../../src/shared/plan'
import type { Cell, ConnectionProfile } from '../../src/shared/types'

let started = 0
setSqliteProcess(() => {
  started++
  const child = fork(join(import.meta.dirname, '../../src/core/sqliteHost.ts'), { silent: true })
  return {
    send: (m) => void child.send(m), onMessage: (l) => void child.on('message', (m) => l(m as HostReply)),
    onExit: (l) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
})

let folder: string
let ws: Workspace
const profile = (file: string, extra: Partial<ConnectionProfile> = {}): ConnectionProfile => ({
  id: 'x', name: 'test', engine: 'sqlite', host: '', port: 1, user: '', database: '', file, environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' },
  connectTimeoutMs: 8000, statementTimeoutMs: 0, ...extra,
})
const run = (sql: string, key = 'tab', manualCommit = false) => ws.run(key, sql, { database: 'main', maxRows: 1000, manualCommit })
const rowsOf = async (sql: string, key = 'check'): Promise<Cell[][]> => {
  const last = (await run(sql, key)).outcomes.at(-1)!
  if (last.error) throw new Error(last.error.message)
  return last.results[0]!.rows
}
const describe = (table: string) => ws.catalog('', (s) => s.describeTable('main', table))

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'sqlite-'))
  const file = join(folder, 'shop.sqlite')
  await writeFile(file, '')
  ws = new Workspace(profile(file), {})
  const report = await run(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, code VARCHAR(10) UNIQUE);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer INT REFERENCES customers ON DELETE CASCADE, total REAL, data BLOB, doc JSON, [odd name] TEXT DEFAULT 'a;b');
    CREATE INDEX by_total ON orders (total DESC);
    CREATE VIEW big AS SELECT * FROM orders WHERE total > 100;
    CREATE TABLE log (what TEXT);
    CREATE TRIGGER noted AFTER INSERT ON orders BEGIN INSERT INTO log VALUES (CASE WHEN new.total > 1 THEN 'big;' ELSE 'small' END); SELECT 1; END;
    INSERT INTO customers VALUES (1, 'Asha', 'a'), (9223372036854775807, 'O''Brien \\', 'b');
    INSERT INTO orders (id, customer, total, data, doc) VALUES (1, 1, 10, x'DEADBEEF', '{"n": 1}');`)
  expect(report.outcomes.map((o) => o.error?.message).filter(Boolean)).toEqual([])
  expect(report.outcomes).toHaveLength(8)
  expect(report.outcomes.at(-1)!.results[0]).toMatchObject({ affected: 1, insertId: '1' })
})
afterAll(async () => { await ws.close(); await rm(folder, { recursive: true, force: true }) })

it('returns exact values and says what they are', async () => {
  expect((await ws.connect()).flavor).toBe('SQLite')
  expect(await rowsOf('SELECT * FROM orders')).toEqual([['1', '1', '10.0', '0xDEADBEEF', '{"n": 1}', 'a;b']])
  expect(await rowsOf('SELECT max(id), name FROM customers')).toEqual([['9223372036854775807', "O'Brien \\"]])
  const [o] = (await run("SELECT count(*) AS n, 'x' AS t, total FROM orders")).outcomes
  expect(o!.results[0]!.columns.map((c) => c.kind)).toEqual(['number', 'text', 'number'])
  expect(await rowsOf('SELECT what FROM log')).toEqual([['big;']])
})

it('lists and describes what is in the file', async () => {
  expect((await ws.catalog('', (s) => s.listObjects('main'))).map((o) => [o.name, o.kind])).toEqual([['big', 'view'], ['customers', 'table'], ['log', 'table'], ['orders', 'table'], ['noted', 'trigger']])
  const orders = await describe('orders')
  expect(orders).toMatchObject({ rowKey: ['id'], foreignKeys: [{ columns: ['customer'], refTable: 'customers', refColumns: ['id'], onDelete: 'CASCADE' }] })
  expect(orders.columns.find((c) => c.name === 'id')).toMatchObject({ autoIncrement: true, nullable: false, primaryKey: true })
  expect(orders.columns.at(-1)).toMatchObject({ name: 'odd name', default: "'a;b'" })
  expect((await describe('customers')).referencedBy).toEqual([{ schema: 'main', table: 'orders', columns: ['customer'], refColumns: ['id'] }])
  expect((await describe('log')).rowKey).toEqual([])
  expect(await ws.catalog('', (s) => s.definition('main', { name: 'orders', kind: 'table' }))).toMatch(/^CREATE TABLE orders[\s\S]*CREATE INDEX by_total[\s\S]*CREATE TRIGGER noted/)
  expect((await ws.catalog('', (s) => s.columnNames('main')))['customers']).toEqual(['id', 'name', 'code'])
})

it('reads the whole file for a diagram', async () => {
  const d = await ws.catalog('', (s) => s.diagram('main'))
  expect(d.tables.map((t) => t.name)).toEqual(['customers', 'log', 'orders'])
  expect(d.keys).toEqual([{ table: 'orders', columns: ['customer'], refTable: 'customers', refColumns: ['id'] }])
})

it('browses, filters, edits and notices conflicts', async () => {
  const detail = await describe('customers')
  const request = { schema: 'main', table: 'customers', filters: [{ column: 'name', op: 'contains' as const, value: "o'b" }], rawWhere: '', sort: null, limit: 10, offset: 0 }
  const page = await ws.browse('t', 'main', request, detail)
  expect(page.result.rows).toEqual([['9223372036854775807', "O'Brien \\", 'b']])
  expect(await ws.count('t', 'main', request, detail)).toBe('1')
  const change = { type: 'update' as const, key: { id: '9223372036854775807' }, set: { name: 'New \\ name' }, before: { name: "O'Brien \\" } }
  await ws.applyChanges('t', 'main', [change, { type: 'insert', values: { name: 'Zed' } }], detail)
  expect(await rowsOf("SELECT name FROM customers WHERE name LIKE 'New%'")).toEqual([['New \\ name']])
  await expect(ws.applyChanges('t', 'main', [change], detail)).rejects.toMatchObject({ info: { code: 'ROW_CONFLICT' } })
  const orders = await describe('orders')
  await ws.applyChanges('t', 'main', [{ type: 'update', key: { id: '1' }, set: { data: '0x00FF', total: 'n/a' }, before: { data: '0xDEADBEEF', total: '10.0' } }], orders)
  expect(await rowsOf('SELECT hex(data), total, typeof(total) FROM orders')).toEqual([['00FF', 'n/a', 'text']])
})

it('holds a transaction in one tab and explains a locked file in another', async () => {
  const report = await run("INSERT INTO log VALUES ('held')", 'holder', true)
  expect(report.inTransaction).toBe(true)
  expect(await rowsOf("SELECT count(*) FROM log WHERE what = 'held'")).toEqual([['0']])
  const blocked = await run("INSERT INTO log VALUES ('other')", 'other')
  expect(blocked.outcomes[0]!.error?.code).toBe('SQLITE_BUSY')
  await ws.endTransaction('holder', 'rollback')
  expect(ws.hasOpenTransaction()).toBe(false)
  expect((await run("INSERT INTO log VALUES ('other')", 'other')).outcomes[0]!.error).toBeUndefined()
}, 20_000)

const FOREVER = 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n'
it('stops a query that would never end, and goes on working', async () => {
  const before = started
  const job = run(FOREVER, 'slow')
  await new Promise((r) => setTimeout(r, 700))
  await ws.cancel('slow')
  expect((await job).outcomes[0]!.error?.code).toBe('CANCELLED')
  expect(await rowsOf('SELECT 1', 'slow')).toEqual([['1']])
  expect(started).toBeGreaterThan(before)
  const limited = new Workspace(profile(ws.profile.file!, { statementTimeoutMs: 500 }), {})
  expect((await limited.run('a', FOREVER, { database: '', maxRows: 1, manualCommit: false })).outcomes[0]!.error?.message).toMatch(/^Stopped after 0.5 seconds/)
  await limited.close()
  // Only the rows that are shown are read.
  const endless = await run('WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT i FROM n', 'slow')
  expect(endless.outcomes[0]!.results[0]).toMatchObject({ truncated: true })
})

it('tells the person when stopping lost a transaction or a temporary table', async () => {
  await run('CREATE TEMP TABLE scratch (a)', 'temp')
  const job = run(FOREVER, 'temp', true)
  await new Promise((r) => setTimeout(r, 500))
  await ws.cancel('temp')
  expect((await job).inTransaction).toBe(false)
  expect((await run('SELECT * FROM scratch', 'temp')).outcomes[0]!.error?.message).toMatch(/no such table/)
})

it('streams a large export and can stop it', async () => {
  const sql = 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000) SELECT i, i * 1.5 AS x FROM n'
  let count = 0
  await ws.export('main', sql, { columns: (c) => { expect(c.map((x) => x.kind)).toEqual(['number', 'number']) }, rows: async (r) => { count += r.length } }, new AbortController().signal)
  expect(count).toBe(20000)
  const stop = new AbortController()
  await expect(ws.export('main', sql, { columns: () => {}, rows: async () => stop.abort() }, stop.signal)).rejects.toThrow()
})

it('keeps reads that must not change anything from doing so', async () => {
  const signal = new AbortController().signal
  expect((await ws.readOnce('ai', '', 'SELECT 1', 5, signal)).rows).toEqual([['1']])
  await expect(ws.readOnce('ai', '', 'DELETE FROM customers', 5, signal)).rejects.toThrow(/only be read|readonly/)
  const locked = new Workspace(profile(ws.profile.file!, { readOnly: true }), {})
  await expect(locked.run('a', 'DELETE FROM customers', { database: '', maxRows: 1, manualCommit: false })).rejects.toThrow(/read-only/)
  await expect(locked.run('a', "ATTACH 'other.db' AS o", { database: '', maxRows: 1, manualCommit: false })).rejects.toThrow(/read-only/)
  // PRAGMA is let through, and the file itself is what refuses.
  expect((await locked.run('a', 'PRAGMA user_version = 5', { database: '', maxRows: 1, manualCommit: false })).outcomes[0]!.error?.message).toMatch(/only be read/)
  await locked.close()
})

it('explains files that cannot be opened, and never creates one', async () => {
  const missing = join(folder, 'nope.sqlite')
  await expect(new Workspace(profile(missing), {}).connect()).rejects.toThrow(/There is no file/)
  await expect(access(missing)).rejects.toThrow()
  const wrong = join(folder, 'notes.txt')
  await writeFile(wrong, 'These are my notes. '.repeat(100))
  await expect(new Workspace(profile(wrong), {}).connect()).rejects.toThrow(/not a SQLite database/)
})

it('creates and changes tables from a design', async () => {
  const pets = blankTable('sqlite')
  pets.name = 'pets'
  pets.columns[1] = { ...pets.columns[1]!, name: 'owner', type: 'integer' }
  pets.columns.push({ ...newColumn('sqlite'), name: 'born', type: 'datetime', default: "datetime('now')", nullable: false })
  pets.indexes = [{ id: 'i', from: null, name: '', columns: ['owner'], unique: false }]
  pets.keys = [{ id: 'k', from: null, name: '', columns: ['owner'], refSchema: 'main', refTable: 'customers', refColumns: ['id'], onDelete: 'SET NULL' }]
  await ws.applySchema('main', createTableSql('main', pets, 'sqlite'))
  const detail = await describe('pets')
  expect(detail.columns[0]).toMatchObject({ autoIncrement: true })
  expect(detail.indexes.map((i) => i.name)).toEqual(['PRIMARY KEY', 'pets_owner'])
  const before = draftFrom(detail, 'sqlite', '')
  expect(alterTableSql('main', before, structuredClone(before), 'sqlite')).toEqual([])
  const after = structuredClone(before)
  after.name = 'animals'
  after.indexes = [{ id: 'n', from: null, name: 'by_kind', columns: ['kind'], unique: false }]
  after.columns[1]!.name = 'human'
  after.columns = after.columns.filter((c) => c.name !== 'born')
  after.columns.push({ ...newColumn('sqlite'), name: 'kind', nullable: false, default: "'cat'" })
  await ws.applySchema('main', alterTableSql('main', before, after, 'sqlite'))
  const changed = await describe('animals')
  expect(changed.columns.map((c) => c.name)).toEqual(['id', 'human', 'kind'])
  expect(changed.foreignKeys[0]!.columns).toEqual(['human'])
  await expect(ws.applySchema('main', ['CREATE TABLE x (a)', 'DROP TABLE nope'])).rejects.toMatchObject({ info: { detail: 'Nothing was changed.' } })
  await expect(describe('x')).rejects.toThrow(/no longer exists/)
})

it('explains a query as a tree', async () => {
  const [o] = (await run('EXPLAIN QUERY PLAN SELECT * FROM log l JOIN customers c ON c.id = l.what ORDER BY c.name')).outcomes
  const plan = readPlan(o!.results[0]!.columns.map((c) => c.name), o!.results[0]!.rows as (string | null)[][], 'sqlite')
  expect(plan.map((n) => [n.title, n.fullScan])).toEqual([['SCAN l', true], ['SEARCH c USING INTEGER PRIMARY KEY (rowid=?)', false], ['USE TEMP B-TREE FOR ORDER BY', false]])
})

it('imports rows', async () => {
  const detail = await describe('customers')
  const rows = async function* () { yield Array.from({ length: 1200 }, (_, i) => [String(1000 + i), `n${i}`]) }
  expect(await ws.importRows('main', detail, ['id', 'name'], rows(), new AbortController().signal, () => {})).toBe(1200)
})

it('backs up a file while it is in use, and runs a SQL file into it as one change', async () => {
  const copy = join(folder, "copy's.sqlite")
  const signal = new AbortController().signal
  await run("INSERT INTO log VALUES ('not yet')", 'holder', true)
  await ws.backupSqlite(copy, signal)
  await ws.endTransaction('holder', 'rollback')
  const other = new Workspace(profile(copy), {})
  const count = async (w: Workspace, table: string) => (await w.run('c', `SELECT count(*) FROM ${table}`, { database: '', maxRows: 1, manualCommit: false })).outcomes[0]!.results[0]!.rows[0]![0]
  expect(await count(other, 'customers')).toBe(await count(ws, 'customers'))
  const text = async function* (sql: string) { yield sql }
  expect(await other.restoreScript('main', text("PRAGMA foreign_keys=OFF; BEGIN TRANSACTION; CREATE TABLE dumped (a); INSERT INTO dumped VALUES ('x;y'); COMMIT;"), signal, () => {})).toBe(3)
  expect(await count(other, 'dumped')).toBe('1')
  await expect(other.restoreScript('main', text('CREATE TABLE half (a); INSERT INTO nope VALUES (1)'), signal, () => {})).rejects.toMatchObject({ info: { detail: expect.stringMatching(/Nothing was changed/) } })
  await expect(other.catalog('', (x) => x.describeTable('main', 'half'))).rejects.toThrow(/no longer exists/)
  await other.close()
})

it('goes on after an error only when asked to, and not in an open transaction', async () => {
  const script = 'CREATE TABLE goes_on (a INT); INSERT INTO nowhere VALUES (1); INSERT INTO goes_on VALUES (1); INSERT INTO nowhere VALUES (2); INSERT INTO goes_on VALUES (2)'
  const options = { database: 'main', maxRows: 10, manualCommit: false }
  const stopped = await ws.run('go', script, options)
  expect([stopped.outcomes.length, stopped.skipped]).toEqual([2, 3])
  await run('DROP TABLE goes_on')
  const all = await ws.run('go', script, { ...options, goOn: true })
  expect(all.outcomes.map((o) => Boolean(o.error))).toEqual([false, true, false, true, false])
  expect(await rowsOf('SELECT a FROM goes_on')).toHaveLength(2)
  const open = await ws.run('go', 'BEGIN; INSERT INTO nowhere VALUES (1); INSERT INTO goes_on VALUES (3)', { ...options, goOn: true })
  expect([open.outcomes.length, open.skipped, open.inTransaction]).toEqual([2, 1, true])
  await ws.run('go', 'ROLLBACK', options)
  await run('DROP TABLE goes_on')
})
