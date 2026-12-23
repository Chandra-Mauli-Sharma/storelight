import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { connect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:tls'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import { alterTableSql, createTableSql, draftFrom } from '../../src/shared/ddl'
import { formatter } from '../../src/shared/export'
import { TableGuess } from '../../src/shared/guess'
import { explainSql, readPlan } from '../../src/shared/plan'
import type { BrowseRequest, Cell, ConnectionProfile } from '../../src/shared/types'

const profileOf = (more: Partial<ConnectionProfile> = {}): ConnectionProfile => ({
  id: randomUUID(), name: 'test', engine: 'clickhouse', host: '127.0.0.1', port: 18123, user: 'root', database: 'it', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 5000, statementTimeoutMs: 0, ...more,
})
const secrets = { password: 'testpw' }
const ask = (table: string, more: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema: 'it', table, filters: [], rawWhere: '', sort: null, limit: 50, offset: 0, ...more })

const db = new Workspace(profileOf(), secrets)
const run = async (script: string, tab = 't', database = 'it', maxRows = 1000, on = db) => (await on.run(tab, script, { database, maxRows, manualCommit: false })).outcomes
const one = async (sql: string, tab = 't', database = 'it') => { const o = (await run(sql, tab, database)).at(-1)!; if (o.error) throw new Error(o.error.message); return o.results[0]! }
const detail = (table: string) => db.describe('it', 'it', table)
const page = async (table: string, more: Partial<BrowseRequest> = {}) => db.browse('b', 'it', ask(table, more), await detail(table))
const column = (rows: Cell[][], i = 0): Cell[] => rows.map((r) => r[i]!)

beforeAll(async () => {
  const setup = new Workspace(profileOf({ database: '' }), secrets)
  for (const o of await run(`DROP DATABASE IF EXISTS it; DROP DATABASE IF EXISTS it_gone; DROP USER IF EXISTS it_reader; CREATE DATABASE it;
    CREATE USER it_reader IDENTIFIED BY 'pw' SETTINGS readonly = 1; GRANT SELECT ON *.* TO it_reader`, 's', '', 10, setup)) if (o.error) throw new Error(o.error.message)
  await setup.close()
  for (const o of await run(`
    CREATE TABLE orders (id UInt64, customer String, city LowCardinality(Nullable(String)), total Decimal(38, 4), paid Bool, at DateTime64(3, 'UTC'), day Date, tags Array(String), extra Map(String, Int64), place Tuple(x Int32, y String), doc JSON,
      key UUID, state Enum8('new' = 1, 'done' = 2), ratio Float64, ip IPv4, year UInt16 MATERIALIZED toYear(at), note String DEFAULT 'none' COMMENT 'What was said', INDEX by_total total TYPE minmax GRANULARITY 1)
      ENGINE = MergeTree PARTITION BY toYYYYMM(at) ORDER BY (customer, id);
    INSERT INTO orders (id, customer, city, total, paid, at, day, tags, extra, place, doc, key, state, ratio, ip) VALUES
      (18446744073709551615, 'Asha', 'Pune', 1234567890123456789.0001, true, '2026-01-02 03:04:05.678', '2026-01-02', ['a "b"', 'it\\'s\\\\'], {'k': 9007199254740993}, (1, 'q]'), '{"z": [1, 2]}', '61f0c404-5cb3-11e7-907b-a6006ad3dba0', 'new', nan, '1.2.3.4'),
      (2, 'Ben', NULL, 5, false, '2026-02-02 00:00:00', '2026-02-02', [], {}, (2, 'line\\nbreak ü'), '{}', '61f0c404-5cb3-11e7-907b-a6006ad3dba1', 'done', 0.1, '5.6.7.8'),
      (3, 'ASHA', 'Taipei', 7.5, true, '2026-02-03 00:00:00', '2026-02-03', ['x'], {'m': 1}, (3, ''), '{}', '61f0c404-5cb3-11e7-907b-a6006ad3dba2', 'done', inf, '5.6.7.8');
    CREATE VIEW paid_orders AS SELECT id, customer FROM orders WHERE paid;
    CREATE TABLE by_city (city String, n UInt64) ENGINE = SummingMergeTree ORDER BY city;
    CREATE MATERIALIZED VIEW to_city TO by_city AS SELECT ifNull(city, '') AS city, count() AS n FROM orders GROUP BY city;
    CREATE TABLE \`we\\\`ird\\\\ "t\` (\`a b\` Int32, \`c'd\` String) ENGINE = Memory`)) if (o.error) throw new Error(o.error.message)
})
afterAll(async () => { await run('DROP DATABASE IF EXISTS it; DROP USER IF EXISTS it_reader', 't', ''); await db.close() })

describe('ClickHouse', () => {
  it('says what it is connected to, and what is there', async () => {
    const info = await db.connect()
    expect(info).toMatchObject({ flavor: 'ClickHouse', encrypted: false, database: 'it' })
    expect(info.version).toMatch(/^\d+\.\d+/)
    expect(info.databases).toEqual(expect.arrayContaining(['it', 'shop', 'system']))
    const objects = await db.catalog('', (s) => s.listObjects('it'))
    expect(objects.map((o) => [o.name, o.kind])).toEqual([['by_city', 'table'], ['orders', 'table'], ['paid_orders', 'view'], ['to_city', 'materialized view'], ['we`ird\\ "t', 'table']])
    expect(objects[1]).toMatchObject({ rowEstimate: 3 })
    expect((await db.catalog('', (s) => s.columnNames('it')))['paid_orders']).toEqual(['id', 'customer'])
  })

  it('describes a table', async () => {
    const d = await detail('orders')
    expect(d).toMatchObject({ kind: 'table', rowKey: [], pageOrder: ['customer', 'id'] })
    expect(d.columns.map((c) => c.kind)).toEqual(['number', 'text', 'text', 'number', 'boolean', 'temporal', 'temporal', 'json', 'json', 'json', 'json', 'other', 'other', 'number', 'other', 'number', 'text'])
    expect(d.columns.find((c) => c.name === 'city')).toMatchObject({ nullable: true, type: 'LowCardinality(Nullable(String))' })
    expect(d.columns.find((c) => c.name === 'year')).toMatchObject({ generated: true })
    expect(d.columns.find((c) => c.name === 'note')).toMatchObject({ default: "'none'", comment: 'What was said', generated: false })
    expect(d.indexes).toEqual([expect.objectContaining({ name: 'Sorting key', columns: ['customer', 'id'], method: 'MergeTree' }), expect.objectContaining({ name: 'by_total', columns: ['total'] })])
    expect(await db.catalog('', (s) => s.definition('it', { name: 'orders', kind: 'table' }))).toMatch(/^CREATE TABLE it\.orders\n\(/)
    expect(await db.catalog('', (s) => s.definition('it', { name: 'to_city', kind: 'materialized view' }))).toMatch(/^CREATE MATERIALIZED VIEW/)
    await expect(detail('nothing')).rejects.toThrow('no longer exists')
  })

  it('keeps every digit and every kind of value', async () => {
    const { result } = await page('orders')
    const row = Object.fromEntries(result.columns.map((c, i) => [c.name, result.rows.find((r) => r[1] === 'Asha')![i]]))
    expect(row).toEqual({
      id: '18446744073709551615', customer: 'Asha', city: 'Pune', total: '1234567890123456789.0001', paid: 'true', at: '2026-01-02 03:04:05.678', day: '2026-01-02', tags: expect.any(String), extra: '{"k":9007199254740993}',
      place: '{"x":1,"y":"q]"}', doc: expect.any(String), key: '61f0c404-5cb3-11e7-907b-a6006ad3dba0', state: 'new', ratio: 'nan', ip: '1.2.3.4', note: 'none',
    })
    expect(JSON.parse(row['tags'] as string)).toEqual(['a "b"', "it's\\"])
    const ben = result.rows.find((r) => r[1] === 'Ben')!
    expect(ben[2]).toBeNull()
    expect(JSON.parse(ben[9] as string)).toEqual({ x: 2, y: 'line\nbreak ü' })
  })

  it('sorts, filters, pages and counts', async () => {
    expect(column((await page('orders')).result.rows, 1)).toEqual(['ASHA', 'Asha', 'Ben'])
    const names = async (more: Partial<BrowseRequest>) => column((await page('orders', more)).result.rows, 1)
    expect(await names({ sort: { column: 'total', descending: true } })).toEqual(['Asha', 'ASHA', 'Ben'])
    const filter = (column: string, op: BrowseRequest['filters'][number]['op'], value = '') => names({ filters: [{ column, op, value }] })
    expect(await filter('customer', 'contains', 'sh')).toEqual(['ASHA', 'Asha'])
    expect(await filter('customer', 'starts with', 'as')).toEqual(['ASHA', 'Asha'])
    expect(await filter('customer', '=', 'Asha')).toEqual(['Asha'])
    expect(await filter('id', '=', '18446744073709551615')).toEqual(['Asha'])
    expect(await filter('id', 'in', '2, 3')).toEqual(['ASHA', 'Ben'])
    expect(await filter('city', 'is null')).toEqual(['Ben'])
    expect(await filter('at', '>=', '2026-02-02 00:00:00')).toEqual(['ASHA', 'Ben'])
    expect(await filter('paid', '=', 'false')).toEqual(['Ben'])
    expect(await filter('state', '=', 'new')).toEqual(['Asha'])
    expect(await filter('key', '=', '61f0c404-5cb3-11e7-907b-a6006ad3dba1')).toEqual(['Ben'])
    expect(await filter('tags', 'contains', 'it')).toEqual(['Asha'])
    expect(await names({ rawWhere: "has(tags, 'x') -- yes" })).toEqual(['ASHA'])
    const first = await page('orders', { limit: 2 })
    expect(first).toMatchObject({ hasMore: true })
    expect(column((await page('orders', { limit: 2, offset: 2 })).result.rows, 1)).toEqual(['Ben'])
    expect(await db.count('b', 'it', ask('orders'), await detail('orders'))).toBe('3')
    expect(column((await page('we`ird\\ "t')).result.rows)).toEqual([])
  })

  it('finds a value in any column', async () => {
    const d = await detail('orders')
    expect((await db.find('f', 'it', d, { text: 'taipei', exact: false })).map((f) => [f.column, f.rows])).toEqual([['city', 1]])
    expect((await db.find('f', 'it', d, { text: 'Ben', exact: true })).map((f) => f.column)).toEqual(['customer'])
    expect((await db.find('f', 'it', d, { text: '3', exact: true })).map((f) => f.column)).toEqual(['id'])
  })

  it('runs scripts, says how much was written, and where a mistake is', async () => {
    const outcomes = await run("CREATE TABLE n (a Int32) ENGINE = Memory; # one\nINSERT INTO n SELECT number FROM numbers(7); INSERT INTO n VALUES (100); SELECT sum(a) AS s FROM n; SELECT ü, 1 FRM x")
    expect(outcomes.map((o) => o.results[0]?.affected ?? null)).toEqual([null, 7, 1, null, null])
    expect(outcomes[3]!.results[0]).toMatchObject({ columns: [{ name: 's', type: 'Int64', kind: 'number' }], rows: [['121']] })
    expect(outcomes[4]!.error).toMatchObject({ code: 'SYNTAX_ERROR', position: expect.any(Number) })
    expect(outcomes[4]!.error!.message.length).toBeLessThan(300)
    await expect(one('SELECT * FROM nowhere')).rejects.toThrow(/nowhere/)
    expect((await one('SELECT 1 AS a, 2 AS c, NULL AS b FORMAT Vertical')).rows.length).toBeGreaterThan(2)
    expect((await one('SELECT 1 WHERE 0')).columns).toHaveLength(1)
    await one('DROP TABLE n')
  })

  it('stops at the row limit and reports a query that fails half way', async () => {
    const [o] = await run('SELECT number, repeat(\'x\', 100) FROM numbers(1000000000)', 'big', 'it', 5000)
    expect(o!.results[0]).toMatchObject({ truncated: true, cancelled: false })
    expect(o!.results[0]!.rows).toHaveLength(5000)
    expect((await one('SELECT 1', 'big')).rows).toEqual([['1']])
    await expect(one('SELECT number, throwIf(number = 3000000) FROM numbers(4000000)', 'big')).resolves.toMatchObject({ truncated: true })
    const [late] = await run("SELECT throwIf(number = 3000000, 'too far') FROM numbers(4000000)", 'big', 'it', 1e7)
    expect(late!.error).toMatchObject({ message: expect.stringContaining('too far') })
    expect(late!.error!.message).not.toMatch(/__exception__|version/)
  })

  it('stops a query', async () => {
    const at = Date.now()
    const running = run('SELECT count() FROM numbers(100000000000000) WHERE sipHash64(number) = 1', 'slow')
    await new Promise((r) => setTimeout(r, 600))
    const seen = await db.processes('activity')
    const mine = seen.find((p) => p.sql.includes('sipHash64'))!
    expect(mine).toMatchObject({ user: 'root', database: 'it', state: 'running', app: 'Storelight', from: expect.stringMatching(/^[\d.]+$/) })
    await db.cancel('slow')
    expect((await running)[0]!.error).toMatchObject({ code: 'CANCELLED' })
    expect(Date.now() - at).toBeLessThan(5000)
    expect((await one('SELECT 5', 'slow')).rows).toEqual([['5']])
    const again = run('SELECT count() FROM numbers(100000000000000) WHERE sipHash64(number) = 2', 'slow')
    await new Promise((r) => setTimeout(r, 600))
    await db.stopProcess('activity', (await db.processes('activity')).find((p) => p.sql.includes('sipHash64(number) = 2'))!, 'query')
    expect((await again)[0]!.error).toMatchObject({ code: 'QUERY_WAS_CANCELLED' })
  })

  it('remembers settings, temporary tables and the database of a tab', async () => {
    await run('SET max_threads = 3; CREATE TEMPORARY TABLE mine (a Int8); INSERT INTO mine VALUES (4); USE system', 'own')
    expect((await one("SELECT getSetting('max_threads'), currentDatabase()", 'own')).rows).toEqual([['3', 'system']])
    expect((await one('SELECT a FROM mine', 'own')).rows).toEqual([['4']])
    await one('CREATE DATABASE it_gone', 'gone')
    await run('USE it_gone; DROP DATABASE it_gone', 'gone')
    expect((await one('SELECT 1', 'gone')).rows).toEqual([['1']])
  })

  it('reads the plan', async () => {
    const sql = explainSql("SELECT customer, count() FROM orders WHERE customer = 'Ben' GROUP BY customer", 'clickhouse', false)
    const set = await one(sql)
    const flat = (nodes: ReturnType<typeof readPlan>): ReturnType<typeof readPlan> => nodes.flatMap((n) => [n, ...flat(n.children)])
    const nodes = flat(readPlan(set.columns.map((c) => c.name), set.rows as string[][], 'clickhouse'))
    expect(nodes.map((n) => n.title)).toEqual(expect.arrayContaining(['Aggregating', 'ReadFromMergeTree on it.orders']))
    expect(nodes.at(-1)!.detail).toMatch(/PrimaryKey: \(customer in .*Reads \d of \d granules/)
  })

  it('makes and changes a table', async () => {
    const guess = new TableGuess(['id', 'name', 'when', 'price', 'ok'], 'clickhouse')
    guess.add([['1', "O'Neil \\", '2026-01-02 10:00:00', '1.50', 'true'], ['2', null, '2026-01-03 10:00:00', '22.5', 'false']])
    const draft = guess.draft('made')
    draft.columns[1]!.comment = "it's"
    draft.columns[3]!.default = '9.5'
    await db.applySchema('it', createTableSql('it', draft, 'clickhouse'))
    let made = await detail('made')
    expect(made.columns.map((c) => c.type)).toEqual(['Int64', 'Nullable(String)', 'DateTime64(0)', 'Decimal(8, 2)', 'Bool'])
    expect(made).toMatchObject({ pageOrder: ['id'] })
    const before = draftFrom(made, 'clickhouse', '')
    expect(alterTableSql('it', before, structuredClone(before), 'clickhouse')).toEqual([])
    const after = structuredClone(before)
    after.name = 'made2'
    after.columns[1]!.name = 'full name'
    after.columns[1]!.comment = ''
    after.columns[3]!.default = ''
    after.columns[3]!.nullable = true
    after.columns.splice(4, 1, { ...after.columns[1]!, id: 'new', from: null, name: 'more', type: 'LowCardinality(String)', nullable: true, default: "'x'", comment: 'c' })
    await db.applySchema('it', alterTableSql('it', before, after, 'clickhouse'))
    made = await detail('made2')
    expect(made.columns.map((c) => [c.name, c.type, c.default, c.comment])).toEqual([
      ['id', 'Int64', null, ''], ['full name', 'Nullable(String)', null, ''], ['when', 'DateTime64(0)', null, ''], ['price', 'Nullable(Decimal(8, 2))', null, ''], ['more', 'LowCardinality(Nullable(String))', "'x'", 'c'],
    ])
    await one('DROP TABLE made2')
  })

  it('imports rows, and what was exported', async () => {
    await one('CREATE TABLE copy AS orders')
    const d = await detail('copy')
    const { result } = await page('orders')
    const names = result.columns.map((c) => c.name)
    const give = async function* () { yield result.rows as (string | null)[][] }
    expect(await db.importRows('it', d, names, give(), new AbortController().signal, () => {})).toBe(3)
    const all = 'SELECT * FROM copy ORDER BY customer, id'
    expect((await one(all)).rows).toEqual(result.rows)
    await one('TRUNCATE TABLE copy')
    const out = formatter('sql', 'clickhouse', { schema: 'it', name: 'copy' })
    let script = ''
    await db.export('it', 'SELECT * FROM orders ORDER BY customer, id', { columns: (c) => { script += out.open(c) }, rows: async (r) => { script += out.rows(r) } }, new AbortController().signal)
    for (const o of await run(script + out.close())) expect(o.error).toBeUndefined()
    expect((await one(all)).rows).toEqual(result.rows)
    const bad = async function* () { yield [['1', 'x'], ['no', 'y']] }
    await expect(db.importRows('it', d, ['id', 'customer'], bad(), new AbortController().signal, () => {})).rejects.toMatchObject({ info: { detail: 'The problem is in data row 2.' } })
    const many = async function* () { for (let i = 0; i < 300; i++) yield Array.from({ length: 500 }, (_, n) => [String(i * 500 + n), 'm']) }
    await one('CREATE TABLE lots (id UInt64, t String) ENGINE = MergeTree ORDER BY id')
    expect(await db.importRows('it', await detail('lots'), ['id', 't'], many(), new AbortController().signal, () => {})).toBe(150_000)
    expect(Number((await one("SELECT max(level + 1) * count() FROM system.parts WHERE database = 'it' AND table = 'lots' AND active")).rows[0]![0])).toBeLessThan(5)
    await run('DROP TABLE copy; DROP TABLE lots')
  })

  it('streams a large export and can stop it', async () => {
    let rows = 0
    await db.export('it', 'SELECT number, toString(number) FROM numbers(300000)', { columns: () => {}, rows: async (r) => { rows += r.length } }, new AbortController().signal)
    expect(rows).toBe(300_000)
    const job = new AbortController()
    await expect(db.export('it', 'SELECT number FROM numbers(1000000000)', { columns: () => {}, rows: async () => job.abort() }, job.signal)).rejects.toThrow()
    await expect(db.export('it', 'SELECT 1 FORMAT CSV', { columns: () => {}, rows: async () => {} }, new AbortController().signal)).rejects.toThrow('Leave out FORMAT')
  })

  it('cannot change anything when it is read-only', async () => {
    const reader = new Workspace(profileOf({ readOnly: true }), secrets)
    await expect(run('DROP TABLE orders', 't', 'it', 10, reader)).rejects.toThrow('read-only')
    await expect(run('SET readonly = 0', 't', 'it', 10, reader)).rejects.toThrow('read-only')
    expect((await run('SELECT count() FROM orders', 't', 'it', 10, reader))[0]!.results[0]!.rows).toEqual([['3']])
    await reader.close()
    const signal = new AbortController().signal
    expect((await db.readOnce('ai', 'it', 'SELECT count() FROM orders', 10, signal)).rows).toEqual([['3']])
    await expect(db.readOnce('ai', 'it', 'INSERT INTO by_city VALUES (1, 1)', 10, signal)).rejects.toThrow(/readonly/)
  })

  it('works for a user who may only read', async () => {
    const reader = new Workspace(profileOf({ user: 'it_reader', readOnly: true, statementTimeoutMs: 5000 }), { password: 'pw' })
    expect(await reader.connect()).toMatchObject({ flavor: 'ClickHouse' })
    expect((await reader.browse('b', 'it', ask('orders'), await reader.describe('it', 'it', 'orders'))).result.rows).toHaveLength(3)
    expect((await run('SELECT number FROM numbers(1000000000)', 't', 'it', 10, reader))[0]!.results[0]).toMatchObject({ truncated: true })
    expect((await run('SELECT 1', 't', 'it', 10, reader))[0]!.results[0]!.rows).toEqual([['1']])
    await reader.close()
  })

  it('explains why it cannot connect', async () => {
    const fails = async (more: Partial<ConnectionProfile>, password = 'testpw') => { const w = new Workspace(profileOf(more), { password }); try { await w.connect(); return 'connected' } catch (e) { return (e as Error).message } finally { await w.close() } }
    expect(await fails({}, 'wrong')).toBe('The server did not accept this user name and password.')
    expect(await fails({ tls: { mode: 'require', caPath: '', certPath: '', keyPath: '' } })).toMatch('does not support encrypted connections')
    expect(await fails({ database: 'nowhere' })).toMatch('nowhere')
    expect(await fails({ port: 1 })).toMatch(/ECONNREFUSED/)
  })

  it('stops a statement that takes too long', async () => {
    const quick = new Workspace(profileOf({ statementTimeoutMs: 1000 }), secrets)
    expect((await run('SELECT count() FROM numbers(100000000000000) WHERE sipHash64(number) = 1', 't', 'it', 10, quick))[0]!.error).toMatchObject({ code: 'TIMEOUT_EXCEEDED' })
    await quick.close()
  })

  it('connects with TLS', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tls-'))
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'k'), '-out', join(dir, 'c'), '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' })
    const front = createServer({ key: readFileSync(join(dir, 'k')), cert: readFileSync(join(dir, 'c')) }, (s) => { const c = connect(18123, '127.0.0.1'); s.on('error', () => c.destroy()); c.on('error', () => s.destroy()); s.pipe(c).pipe(s) })
    front.on('tlsClientError', () => {})
    await new Promise<void>((r) => front.listen(0, '127.0.0.1', r))
    const { port } = front.address() as AddressInfo
    const info = async (mode: 'prefer' | 'verify', caPath = '') => { const w = new Workspace(profileOf({ port, tls: { mode, caPath, certPath: '', keyPath: '' } }), secrets); try { return (await w.connect()).encrypted } finally { await w.close() } }
    expect(await info('prefer')).toBe(true)
    expect(await info('verify', join(dir, 'c'))).toBe(true)
    await expect(info('verify')).rejects.toThrow(/self.signed/)
    front.close()
  })
})
