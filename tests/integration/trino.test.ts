import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import { alterTableSql, createTableSql, draftFrom } from '../../src/shared/ddl'
import { TableGuess } from '../../src/shared/guess'
import { explainSql, readPlan, type PlanNode } from '../../src/shared/plan'
import { dropSql } from '../../src/shared/routines'
import type { BrowseRequest, ConnectionProfile } from '../../src/shared/types'

const spaces: Workspace[] = []
const open = (more: Partial<ConnectionProfile> = {}, password?: string): Workspace => {
  const space = new Workspace({
    id: randomUUID(), name: 'test', engine: 'trino', host: '127.0.0.1', port: 18081, user: 'asha', database: 'memory', environment: 'development', readOnly: false, options: '',
    tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 5000, statementTimeoutMs: 0, ...more,
  }, password ? { password } : {})
  spaces.push(space)
  return space
}
const db = open()
const S = `test_${process.pid}`
const run = async (script: string, on = db, maxRows = 1000, tab = 't', manualCommit = false) => (await on.run(tab, script, { database: 'memory', maxRows, manualCommit })).outcomes
const one = async (sql: string, on = db, maxRows = 1000, tab = 't') => { const o = (await run(sql, on, maxRows, tab)).at(-1)!; if (o.error) throw new Error(o.error.message); return o.results[0]! }
const ask = (table: string, more: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema: S, table, filters: [], rawWhere: '', sort: null, limit: 2, offset: 0, ...more })
const page = async (table: string, more: Partial<BrowseRequest> = {}) => db.browse('b', 'memory', ask(table, more), await db.describe('memory', S, table))

beforeAll(async () => {
  await one(`CREATE SCHEMA IF NOT EXISTS memory.${S}`)
  await one(`CREATE TABLE ${S}.orders (id bigint NOT NULL COMMENT 'Its number', "customer name" varchar, total decimal(12,2), paid boolean, day date, at timestamp(6) with time zone, info json, tags array(varchar), parts row(name varchar, "in" array(row(n bigint))), counts map(varchar, bigint), raw varbinary, code uuid, f double) COMMENT 'What was sold'`)
  await one(`INSERT INTO ${S}.orders VALUES
    (9007199254740993, 'Zoë O''Neil', 10.50, true, DATE '2026-01-31', TIMESTAMP '2026-01-31 10:00:00.123456 +05:30', JSON '{"a":[1,null]}', ARRAY['x', NULL, 'y"z'], CAST(ROW('box', ARRAY[ROW(12345678901234567)]) AS row(name varchar, "in" array(row(n bigint)))), MAP(ARRAY['a'], ARRAY[1]), X'00ff10', UUID '5b0c0f5e-0000-4000-8000-000000000001', 0.1),
    (2, '100% \\ sure_thing', 3, false, DATE '2026-02-01', NULL, NULL, NULL, NULL, NULL, NULL, NULL, nan()),
    (3, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, infinity())`)
  await one(`CREATE VIEW ${S}.paid AS SELECT id, total FROM ${S}.orders WHERE paid`)
}, 60_000)
afterAll(async () => { await one(`DROP SCHEMA IF EXISTS memory.${S} CASCADE`).catch(() => {}); for (const s of spaces) await s.close() }, 60_000)

// On a busy machine it takes its time with each query.
describe('Trino', { timeout: 90_000 }, () => {
  it('connects, and shows each catalog as a database', async () => {
    const info = await db.connect()
    expect(info).toMatchObject({ flavor: 'Trino', database: 'memory', databases: ['memory', 'tpcds', 'tpch', 'jmx', 'system'], encrypted: false, atomic: false })
    expect(info.version).toMatch(/^\d+$/)
    expect([info.schemas[0], info.schemas.at(-1)]).toEqual(['default', 'information_schema'])
    expect((await open({ database: 'TPCH', options: 'schema=tiny' }).connect()).schemas[0]).toBe('tiny')
  })

  it('says what is wrong with a connection', async () => {
    await expect(open({ database: 'nope' }).connect()).rejects.toThrow('There is no catalog nope')
    await expect(open({ user: '' }).connect()).rejects.toThrow('Enter a user name')
    await expect(open({}, 'secret').connect()).rejects.toThrow('only over an encrypted connection')
    await expect(open({ tls: { mode: 'require', caPath: '', certPath: '', keyPath: '' } }).connect()).rejects.toThrow('does not support encrypted connections')
    await expect(open({ port: 18000 }).connect()).rejects.toThrow('which Trino does not do')
  })

  it('shows values as they are, also large numbers and those with parts', async () => {
    const { rows, columns } = await one(`SELECT * FROM ${S}.orders ORDER BY id DESC LIMIT 1`)
    expect(columns.map((c) => c.kind)).toEqual(['number', 'text', 'number', 'boolean', 'temporal', 'temporal', 'json', 'json', 'json', 'json', 'binary', 'other', 'number'])
    expect(rows[0]).toEqual(['9007199254740993', "Zoë O'Neil", '10.50', 'true', '2026-01-31', '2026-01-31 10:00:00.123456 +05:30', '{"a":[1,null]}', '["x",null,"y\\"z"]', '{"name":"box","in":[{"n":12345678901234567}]}', '{"a":1}', '0x00ff10', '5b0c0f5e-0000-4000-8000-000000000001', '0.1'])
    expect((await one(`SELECT f FROM ${S}.orders ORDER BY id`)).rows).toEqual([['NaN'], ['Infinity'], ['0.1']])
  })

  it('lists and describes objects', async () => {
    await one(`CREATE FUNCTION memory.${S}.twice(amount bigint) RETURNS bigint BEGIN DECLARE x bigint; SET x = amount * 2; IF x > 10 THEN RETURN 10; END IF; RETURN x; END`)
    const objects = await db.catalog('memory', (s) => s.listObjects(S))
    expect(objects.map((o) => [o.name, o.kind, o.signature])).toEqual([['orders', 'table', undefined], ['paid', 'view', undefined], ['twice', 'function', 'bigint']])
    expect((await one(`SELECT memory.${S}.twice(3), memory.${S}.twice(30)`)).rows).toEqual([['6', '10']])
    const detail = await db.describe('memory', S, 'orders')
    expect(detail.columns.slice(0, 3)).toMatchObject([{ name: 'id', type: 'bigint', nullable: false, comment: 'Its number' }, { name: 'customer name', type: 'varchar', nullable: true }, { name: 'total', type: 'decimal(12,2)', kind: 'number' }])
    expect(detail).toMatchObject({ kind: 'table', rowKey: [] })
    for (const o of objects) expect(await db.catalog('memory', (s) => s.definition(S, o))).toMatch(new RegExp(`^CREATE ${o.kind}`, 'i'))
    await one(dropSql('trino', S, objects[2]!))
    expect((await db.catalog('memory', (s) => s.diagram(S))).tables.map((t) => t.name)).toEqual(['orders', 'paid'])
    expect((await db.catalog('memory', (s) => s.columnNames(S)))['paid']).toEqual(['id', 'total'])
  })

  it('browses with pages, filters and a sort', async () => {
    const second = await page('orders', { sort: { column: 'id', descending: false }, offset: 1 })
    expect(second.result.rows.map((r) => r[0])).toEqual(['3', '9007199254740993'])
    const found = async (column: string, op: string, value: string) => (await page('orders', { filters: [{ column, op: op as '=', value }], sort: { column: 'id', descending: false }, limit: 10 })).result.rows.map((r) => r[0])
    const big = '9007199254740993'
    expect(await found('customer name', 'contains', '% \\ SURE_')).toEqual(['2'])
    expect(await found('customer name', 'starts with', 'zoë o\'n')).toEqual([big])
    expect(await found('customer name', '=', "Zoë O'Neil")).toEqual([big])
    expect(await found('total', '>', '3.5')).toEqual([big])
    expect(await found('paid', '=', 'false')).toEqual(['2'])
    expect(await found('day', '>=', '2026-02-01')).toEqual(['2'])
    expect(await found('at', '<', '2027-01-01 00:00:00 UTC')).toEqual([big])
    expect(await found('info', 'contains', '"a"')).toEqual([big])
    expect(await found('tags', '=', '["x",null,"y\\"z"]')).toEqual([big])
    expect(await found('raw', '=', '0x00ff10')).toEqual([big])
    expect(await found('raw', 'contains', 'ff')).toEqual([big])
    expect(await found('code', '=', '5b0c0f5e-0000-4000-8000-000000000001')).toEqual([big])
    expect(await found('id', 'in', '2, 3')).toEqual(['2', '3'])
    expect(await found('day', 'in', '2026-02-01, 2026-01-31')).toEqual(['2', big])
    expect(await found('info', 'is null', '')).toEqual(['2', '3'])
    const hits = await db.find('f', 'memory', await db.describe('memory', S, 'orders'), { text: '2026-01-31', exact: true })
    expect(hits.map((h) => h.column)).toEqual(['day'])
  })

  it('makes, changes and fills a table', async () => {
    const guess = new TableGuess(['id', 'name', 'price', 'day', 'at'], 'trino')
    const rows = [['1', 'a', '1.5', '2026-01-02', '2026-01-02 03:04:05'], ['2', "b'c", '22.25', '', '2026-01-02 03:04:05.5']].map((r) => r.map((v) => v || null))
    guess.add(rows)
    const draft = guess.draft('made')
    expect(draft.columns.map((c) => c.type)).toEqual(['bigint', 'varchar', 'decimal(38,2)', 'date', 'timestamp(6)'])
    await db.applySchema('memory', createTableSql(S, draft, 'trino'))
    const detail = await db.describe('memory', S, 'made')
    async function* source() { yield rows }
    expect(await db.importRows('memory', detail, draft.columns.map((c) => c.name), source(), new AbortController().signal, () => {})).toBe(2)
    expect((await one(`SELECT * FROM ${S}.made ORDER BY id`)).rows).toEqual([['1', 'a', '1.50', '2026-01-02', '2026-01-02 03:04:05.000000'], ['2', "b'c", '22.25', null, '2026-01-02 03:04:05.500000']])
    const before = draftFrom(detail, 'trino', '')
    const after = { ...before, columns: before.columns.map((c) => (c.name === 'name' ? { ...c, name: 'title', comment: "It's this" } : c)) }
    await db.applySchema('memory', alterTableSql(S, before, after, 'trino'))
    expect((await db.describe('memory', S, 'made')).columns[1]).toMatchObject({ name: 'title', comment: "It's this" })
    expect(await one(`INSERT INTO ${S}.made SELECT * FROM ${S}.made`)).toMatchObject({ affected: 2, columns: [], rows: [] })
  }, 30_000)

  it('writes every kind of value in a way that the server takes back', async () => {
    const detail = await db.describe('memory', S, 'orders')
    const { rows } = await one(`SELECT * FROM ${S}.orders`)
    await one(`CREATE TABLE ${S}.copy AS SELECT * FROM ${S}.orders WITH NO DATA`)
    async function* source() { yield rows as (string | null)[][] }
    await db.importRows('memory', { ...detail, name: 'copy' }, detail.columns.map((c) => c.name), source(), new AbortController().signal, () => {})
    expect(new Set((await one(`SELECT * FROM ${S}.copy`)).rows.map((r) => JSON.stringify(r)))).toEqual(new Set(rows.map((r) => JSON.stringify(r))))
  })

  it('stops a query, and one that has more rows than wanted', async () => {
    const few = await one('SELECT orderkey FROM tpch.sf1.lineitem', db, 5)
    expect(few).toMatchObject({ truncated: true })
    expect(few.rows).toHaveLength(5)
    const long = run('SELECT count(*) FROM tpch.sf1000.lineitem a JOIN tpch.sf1000.lineitem b ON a.comment = b.comment', db, 10, 'long')
    await expect.poll(async () => (await db.catalog('memory', (s) => s.processes!())).filter((p) => p.sql.includes('sf1000')).length, { timeout: 40_000 }).toBe(1)
    await db.cancel('long')
    expect((await long)[0]!.error).toMatchObject({ code: 'CANCELLED' })
    await expect.poll(async () => (await db.catalog('memory', (s) => s.processes!())).filter((p) => p.sql.includes('sf1000')).length, { timeout: 40_000 }).toBe(0)
    const other = run('SELECT count(*) FROM tpch.sf1000.orders a JOIN tpch.sf1000.orders b ON a.comment = b.comment', db, 10, 'long')
    let found
    await expect.poll(async () => (found = (await db.catalog('memory', (s) => s.processes!())).find((p) => p.sql.includes('sf1000.orders'))), { timeout: 40_000 }).toBeTruthy()
    await db.catalog('memory', (s) => s.stopProcess!(found!, 'query'))
    expect((await other)[0]!.error!.message).toContain('Stopped in Storelight')
  }, 180_000)

  it('keeps settings, prepared statements and transactions between statements', async () => {
    expect((await one("SET SESSION query_max_run_time = '5m'; SHOW SESSION LIKE 'query_max_run_time'")).rows[0]![1]).toBe('5m')
    expect((await one("PREPARE two FROM SELECT ? + 1, 'a,b=c'; EXECUTE two USING 4")).rows).toEqual([['5', 'a,b=c']])
    expect((await one('USE tpch.tiny; SELECT count(*) FROM nation')).rows).toEqual([['25']])
    const [begun, failed, after, back] = await run('START TRANSACTION READ ONLY; SELECT nope; SELECT 1; ROLLBACK', db, 10, 'tx')
    expect([begun!.error, failed!.error?.code]).toEqual([undefined, 'COLUMN_NOT_FOUND'])
    expect([after, back]).toEqual([undefined, undefined])
    await one('ROLLBACK', db, 10, 'tx')
    expect((await one('SELECT 1', db, 10, 'tx')).rows).toEqual([['1']])
  })

  it('shows where a mistake is, and the plan of a query', async () => {
    const sql = 'SELECT 1,\n  nope FROM tpch.tiny.nation'
    expect((await run(sql))[0]!.error).toMatchObject({ message: "Column 'nope' cannot be resolved", position: sql.indexOf('nope') })
    expect((await run('SELECT * FRM x'))[0]!.error!.message.length).toBeLessThan(300)
    const { columns, rows } = await one(explainSql('SELECT n.name, count(*) FROM tpch.tiny.customer c JOIN tpch.tiny.nation n ON n.nationkey = c.nationkey GROUP BY 1 ORDER BY 2 DESC', 'trino', false))
    const all: PlanNode[] = []
    const walk = (nodes: PlanNode[]): void => { for (const n of nodes) { all.push(n); walk(n.children) } }
    walk(readPlan(columns.map((c) => c.name), rows as string[][], 'trino'))
    expect(all.map((n) => n.title).filter((t) => t.includes(' of ')).sort()).toEqual([expect.stringContaining('tiny.customer'), expect.stringContaining('tiny.nation')])
    expect(all.some((n) => n.fullScan)).toBe(true)
  })

  it('sends a password or an access token over an encrypted connection, and never leaves that server', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trino-'))
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'k'), '-out', join(dir, 'c'), '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' })
    const seen = new Set<string>()
    // Stands before the server as a gateway does. The addresses that the server gives point at a place that does not answer.
    const front = createServer({ key: readFileSync(join(dir, 'k')), cert: readFileSync(join(dir, 'c')) }, (from, to) => {
      const { authorization = '', ...headers } = from.headers
      seen.add(authorization)
      if (!['Basic YXNoYTpwdzrDqQ==', 'Bearer x.y.z'].includes(authorization)) { to.writeHead(401, { 'www-authenticate': 'Basic realm="Trino"' }); return void to.end('Access Denied: Invalid credentials') }
      from.pipe(request({ host: '127.0.0.1', port: 18081, method: from.method, path: from.url, headers: { 'x-trino-user': 'asha', ...headers, host: '192.0.2.1:9' } }, (answer) => { to.writeHead(answer.statusCode!, answer.headers); answer.pipe(to) }))
    })
    await new Promise<void>((r) => front.listen(0, '127.0.0.1', r))
    const at = { port: (front.address() as AddressInfo).port, tls: { mode: 'verify' as const, caPath: join(dir, 'c'), certPath: '', keyPath: '' } }
    expect((await open(at, 'pw:é').connect()).encrypted).toBe(true)
    expect((await open({ ...at, user: '' }, 'x.y.z').connect()).databases).toContain('tpch')
    await expect(open(at, 'wrong').connect()).rejects.toMatchObject({ info: { code: 'AUTHENTICATION_FAILED', detail: 'Access Denied: Invalid credentials' } })
    await expect(open(at).connect()).rejects.toMatchObject({ info: { code: 'REQUIRED_PASSWORD' } })
    front.closeAllConnections()
    front.close()
  })

  it('stops a query that takes too long', async () => {
    const quick = open({ statementTimeoutMs: 1000 })
    expect((await run('SELECT count(*) FROM tpch.sf1000.lineitem a JOIN tpch.sf1000.lineitem b ON a.comment = b.comment', quick))[0]!.error).toMatchObject({ code: 'EXCEEDED_TIME_LIMIT' })
  })

  it('only reads when it is told to', async () => {
    const careful = open({ readOnly: true })
    for (const sql of [`DELETE FROM ${S}.orders`, `CALL system.runtime.kill_query('x', 'y')`, `CREATE TABLE ${S}.z (a int)`, `EXPLAIN ANALYZE DELETE FROM ${S}.orders`]) await expect(run(sql, careful)).rejects.toThrow('read-only')
    expect((await one('SELECT 1', careful)).rows).toEqual([['1']])
    await expect(db.readOnce('ai', 'memory', `DROP TABLE ${S}.orders`, 10, new AbortController().signal)).rejects.toThrow()
    expect((await db.readOnce('ai', 'memory', `SELECT count(*) FROM ${S}.orders`, 10, new AbortController().signal)).rows).toEqual([['3']])
  })
})
