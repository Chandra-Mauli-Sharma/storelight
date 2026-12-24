import { connect } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CassandraSession } from '../../src/core/cassandra'
import { Workspace } from '../../src/core/workspace'
import { createTableSql } from '../../src/shared/ddl'
import { formatter } from '../../src/shared/export'
import { TableGuess } from '../../src/shared/guess'
import { dropSql } from '../../src/shared/routines'
import type { BrowseRequest, Cell, ConnectionProfile, ResultColumn, RowChange } from '../../src/shared/types'

const KEYSPACE = 't_client'
const profile = (extra: Partial<ConnectionProfile> = {}): ConnectionProfile => ({
  id: 'x', name: 'test', engine: 'cassandra', host: '127.0.0.1', port: 19042, user: 'cassandra', database: '', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' },
  connectTimeoutMs: 8000, statementTimeoutMs: 0, ...extra,
})
const ID = '15e7afa0-ff83-11f1-81fa-e73b7d258ec2'

const SETUP = `
CREATE KEYSPACE ${KEYSPACE} WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1};
USE ${KEYSPACE};
CREATE TYPE address (street text, "Pin" int);
CREATE TABLE kinds (id int PRIMARY KEY, a ascii, b bigint, bl blob, bo boolean, d date, de decimal, dbl double, du duration, f float, i inet, l list<int>, m map<text, frozen<list<int>>>, s set<text>, sm smallint, ti time, ts timestamp, ty tinyint, u uuid, v varint, ad address, tu tuple<int, text>, ve vector<float, 3>);
INSERT INTO kinds (id, a, b, bl, bo, d, de, dbl, du, f, i, l, m, s, sm, ti, ts, ty, u, v, ad, tu, ve) VALUES (1, 'it''s', 9007199254740993, 0x00ff, true, '2024-02-29', 12.340, 0.1, 1y2mo3d4h5m6s, 0.1, '10.0.0.1', [1, 2], {'a': [1], 'b''c': [2, 3]}, {'x', 'y'}, 5, '10:11:12.123456789', '2024-02-29 10:00:00.123+0000', 1, ${ID}, 123456789012345678901234567890, {street: 'M ''G', "Pin": 4}, (1, 'z'), [0.1, 0.2, 3]);
INSERT INTO kinds (id) VALUES (2);
CREATE TABLE orders (customer text, placed timestamp, city text static, status text, total decimal, PRIMARY KEY (customer, placed)) WITH CLUSTERING ORDER BY (placed DESC);
CREATE INDEX by_status ON orders (status);
BEGIN BATCH
  INSERT INTO orders (customer, placed, city, status, total) VALUES ('asha', '2024-01-01 10:00:00+0000', 'Pune', 'paid', 10.50);
  INSERT INTO orders (customer, placed, status, total) VALUES ('asha', '2024-01-02 10:00:00+0000', 'new', 20);
  INSERT INTO orders (customer, placed, status, total) VALUES ('ben', '2024-01-03 10:00:00+0000', 'paid', 30);
APPLY BATCH;
CREATE MATERIALIZED VIEW paid AS SELECT status, customer, placed, total FROM orders WHERE status IS NOT NULL AND customer IS NOT NULL AND placed IS NOT NULL PRIMARY KEY (status, customer, placed);
CREATE FUNCTION twice (a int) CALLED ON NULL INPUT RETURNS int LANGUAGE java AS $$ return a == null ? null : a * 2; $$;
CREATE TABLE visits (page text PRIMARY KEY, n counter);
UPDATE visits SET n = n + 5 WHERE page = 'home';
CREATE TABLE many (n int PRIMARY KEY, word text);
CREATE TABLE copied (n int PRIMARY KEY, word text);`

describe('Cassandra', () => {
  let ws: Workspace
  const run = async (sql: string) => {
    const report = await ws.run('tab', sql, { database: KEYSPACE, maxRows: 1000, manualCommit: false })
    const bad = report.outcomes.find((o) => o.error)
    if (bad) throw Object.assign(new Error(bad.error!.message), { info: bad.error })
    return report.outcomes.at(-1)!.results
  }
  const one = async (sql: string) => (await run(sql))[0]!
  const objects = ({ columns, rows }: { columns: ResultColumn[]; rows: Cell[][] }) => rows.map((r) => Object.fromEntries(columns.map((c, i) => [c.name, r[i]])))
  const open = async (table: string, extra: Partial<BrowseRequest> = {}) => {
    const detail = await ws.describe(KEYSPACE, KEYSPACE, table)
    const page = await ws.browse('t', KEYSPACE, { schema: KEYSPACE, table, filters: [], rawWhere: '', sort: null, limit: 50, offset: 0, ...extra }, detail)
    return { detail, page, rows: objects(page.result) }
  }
  const save = async (table: string, changes: RowChange[]) => ws.applyChanges('t', KEYSPACE, changes, await ws.describe(KEYSPACE, KEYSPACE, table))

  beforeAll(async () => {
    ws = new Workspace(profile(), { password: 'cassandra' })
    const setup = await ws.run('setup', `DROP KEYSPACE IF EXISTS ${KEYSPACE};${SETUP}`, { database: '', maxRows: 10, manualCommit: false })
    expect(setup.outcomes.find((o) => o.error)).toBeUndefined()
    await run(`BEGIN UNLOGGED BATCH ${Array.from({ length: 120 }, (_, i) => `INSERT INTO many (n, word) VALUES (${i}, 'word ${i % 7}');`).join(' ')} APPLY BATCH`)
  }, 60_000)
  afterAll(async () => { await run(`DROP KEYSPACE IF EXISTS ${KEYSPACE}`); await ws.close() }, 30_000)

  it('says what it is connected to, and what is wrong with a password or an address', async () => {
    expect(await ws.connect()).toMatchObject({ flavor: 'Cassandra', version: expect.stringMatching(/^5\./), encrypted: false, atomic: false, databases: expect.arrayContaining([KEYSPACE, 'system', 'system_views']) })
    for (const [extra, password, said] of [[{}, 'no', 'user name or password is wrong'], [{ user: '' }, '', 'wants a user name'], [{ port: 1 }, 'x', 'ECONNREFUSED']] as const) {
      const wrong = new Workspace(profile(extra), { password })
      await expect(wrong.connect()).rejects.toThrow(said)
      await wrong.close()
    }
  }, 30_000)

  it('goes through a tunnel to a server that only the other end can name', async () => {
    const session = await CassandraSession.open({ profile: profile({ host: 'inside.example', port: 9042 }), secrets: { password: 'cassandra' }, database: KEYSPACE, dial: () => Promise.resolve(connect(19042, '127.0.0.1')) })
    expect(await session.serverInfo()).toMatchObject({ database: KEYSPACE, encrypted: false })
    await session.close()
  })

  it('lists and describes what is in a keyspace', async () => {
    expect((await ws.catalog(KEYSPACE, (s) => s.listObjects(KEYSPACE))).map((o) => [o.kind, o.name, o.signature])).toEqual([
      ['table', 'copied', undefined], ['table', 'kinds', undefined], ['table', 'many', undefined], ['table', 'orders', undefined], ['table', 'visits', undefined], ['materialized view', 'paid', undefined], ['function', 'twice', 'int'],
    ])
    const orders = await ws.describe(KEYSPACE, KEYSPACE, 'orders')
    expect(orders.columns.map((c) => [c.name, c.type, c.primaryKey, c.generated])).toEqual([['customer', 'text', true, false], ['placed', 'timestamp', true, false], ['city', 'text', false, true], ['status', 'text', false, false], ['total', 'decimal', false, false]])
    expect(orders.indexes.map((i) => [i.name, i.columns])).toEqual([['Partition key', ['customer']], ['Clustering key', ['placed (descending)']], ['by_status', ['status']]])
    expect(orders.rowKey).toEqual(['customer', 'placed'])
    expect((await ws.describe(KEYSPACE, KEYSPACE, 'paid'))).toMatchObject({ kind: 'materialized view', rowKey: [] })
    expect((await ws.describe(KEYSPACE, KEYSPACE, 'visits')).rowKey).toEqual([])
    const definition = (name: string, kind: 'table' | 'materialized view' | 'function') => ws.catalog(KEYSPACE, (s) => s.definition(KEYSPACE, { name, kind, ...(kind === 'function' ? { signature: 'int' } : {}) }))
    expect(await definition('orders', 'table')).toMatch(/CREATE TABLE t_client\.orders[\s\S]*CREATE INDEX by_status/)
    expect(await definition('paid', 'materialized view')).toContain('CREATE MATERIALIZED VIEW t_client.paid')
    expect(await definition('twice', 'function')).toContain('CREATE FUNCTION t_client.twice')
    expect((await ws.describe('system_views', 'system_views', 'clients')).columns.length).toBeGreaterThan(3)
    await expect(ws.describe(KEYSPACE, KEYSPACE, 'nothing')).rejects.toThrow('There is no table nothing')
  })

  it('shows every kind of value as it is written, and writes it back', async () => {
    const { rows, detail } = await open('kinds', { filters: [{ column: 'id', op: '=', value: '1' }] })
    const shown = {
      id: '1', a: "it's", b: '9007199254740993', bl: '0x00ff', bo: 'true', d: '2024-02-29', de: '12.340', dbl: '0.1', du: '1y2mo3d4h5m6s', f: '0.1', i: '10.0.0.1', l: '[1, 2]', m: "{'a': [1], 'b''c': [2, 3]}", s: "{'x', 'y'}",
      sm: '5', ti: '10:11:12.123456789', ts: '2024-02-29 10:00:00.123+0000', ty: '1', u: ID, v: '123456789012345678901234567890', ad: `{street: 'M ''G', "Pin": 4}`, tu: "(1, 'z')", ve: '[0.1, 0.2, 3]',
    }
    expect(rows).toEqual([shown])
    const { id: _id, ...values } = shown
    expect(await save('kinds', [{ type: 'insert', values: { id: '3', ...values } }, { type: 'update', key: { id: '2' }, set: values, before: Object.fromEntries(Object.keys(values).map((k) => [k, null])) }])).toBe(2)
    expect((await open('kinds', { filters: [{ column: 'id', op: 'in', value: '2, 3' }] })).rows.map(({ id: _, ...r }) => r)).toEqual([values, values])
    // What a query gives says the same types as the table.
    const types = new Map((await one('SELECT * FROM kinds')).columns.map((c) => [c.name, c.type]))
    for (const c of detail.columns) expect(types.get(c.name)!.replace(/frozen<(.*)>/, '$1'), c.name).toBe(c.type.replace(/frozen<(list<int>)>/, '$1').replace(/^frozen<(.*)>$/, '$1'))
  })

  it('goes through a table page by page', async () => {
    const seen: Cell[] = []
    for (let offset = 0; offset < 120; offset += 50) {
      const { page, rows } = await open('many', { offset })
      expect(page.hasMore).toBe(offset < 100)
      seen.push(...rows.map((r) => r['n']!))
    }
    expect(new Set(seen).size).toBe(120)
    const last = await open('many', { offset: 100 })
    expect(last.rows.map((r) => r['n'])).toEqual(seen.slice(100))
    // A tab that opens at a later page has nothing to go on from.
    const detail = await ws.describe(KEYSPACE, KEYSPACE, 'many')
    const fresh = await ws.browse('other', KEYSPACE, { schema: KEYSPACE, table: 'many', filters: [], rawWhere: '', sort: null, limit: 50, offset: 100 }, detail)
    expect(fresh.result.rows.map((r) => r[0])).toEqual(seen.slice(100))
    expect((await open('many', { limit: 60, offset: 60 })).page.hasMore).toBe(false)
    expect(await ws.count('t', KEYSPACE, { schema: KEYSPACE, table: 'many', filters: [{ column: 'word', op: 'starts with', value: 'word 1' }], rawWhere: '', sort: null, limit: 1, offset: 0 }, detail)).toBe('17')
  })

  it('filters and sorts where Cassandra can', async () => {
    const totals = async (extra: Partial<BrowseRequest>) => (await open('orders', extra)).rows.map((r) => r['total'])
    const asha = [{ column: 'customer', op: '=' as const, value: 'asha' }]
    expect(await totals({ filters: asha })).toEqual(['20', '10.50'])
    expect(await totals({ filters: asha, sort: { column: 'placed', descending: false } })).toEqual(['10.50', '20'])
    expect((await totals({ filters: [{ column: 'status', op: '=', value: 'paid' }] })).toSorted()).toEqual(['10.50', '30'])
    expect(await totals({ rawWhere: "total > 25 -- large ones" })).toEqual(['30'])
    expect((await open('kinds', { filters: [{ column: 's', op: 'contains', value: 'x' }, { column: 'id', op: '=', value: '1' }] })).rows).toHaveLength(1)
    await expect(totals({ filters: [{ column: 'status', op: '!=', value: 'paid' }] })).rejects.toThrow('cannot look for rows with')
  })

  it('saves changes one by one, and sees when someone else was faster', async () => {
    await run("INSERT INTO orders (customer, placed, status, total) VALUES ('edit', '2024-01-01 00:00:00+0000', 'new', 1); INSERT INTO orders (customer, placed, status, total) VALUES ('edit', '2024-01-02 00:00:00+0000', 'new', 2)")
    const key = (day: number) => ({ customer: 'edit', placed: `2024-01-0${day} 00:00:00.000+0000` })
    const read = async () => objects(await one("SELECT status, total FROM orders WHERE customer = 'edit'"))
    await expect(save('orders', [
      { type: 'update', key: key(1), set: { total: '5' }, before: { total: '1' } }, { type: 'update', key: key(2), set: { total: '6' }, before: { total: '9' } },
    ])).rejects.toThrow(/changed or deleted by someone else[\s\S]*first change was saved already, because Cassandra/)
    expect(await read()).toEqual([{ status: 'new', total: '2' }, { status: 'new', total: '5' }])
    // A row that is gone does not come back.
    await expect(save('orders', [{ type: 'update', key: key(3), set: { total: '6' }, before: { total: null } }])).rejects.toThrow('Nothing was saved')
    await expect(save('orders', [{ type: 'insert', values: { ...key(1), total: '1' } }])).rejects.toThrow('A new row was not saved')
    expect(await save('orders', [{ type: 'delete', key: key(1) }, { type: 'insert', values: { ...key(4), status: 'made' } }])).toBe(2)
    expect((await read()).map((r) => r['status'])).toEqual(['made', 'new'])
  })

  it('runs queries, and points at mistakes', async () => {
    expect(objects(await one('SELECT count(*) FROM many'))).toEqual([{ count: '120' }])
    expect((await ws.run('tab', 'SELECT * FROM many', { database: KEYSPACE, maxRows: 30, manualCommit: false })).outcomes[0]!.results[0]).toMatchObject({ truncated: true, rows: { length: 30 } })
    expect(objects(await one('SELECT id, twice(id) AS two FROM kinds WHERE id = 1'))).toEqual([{ id: '1', two: '2' }])
    expect(await one("INSERT INTO many (n, word) VALUES (1, 'word 1')")).toMatchObject({ affected: null, columns: [] })
    expect(await one("INSERT INTO many (n, word) VALUES (1, 'x') IF NOT EXISTS")).toMatchObject({ affected: 0, columns: [{ name: '[applied]' }, { name: 'n' }, { name: 'word' }] })
    expect((await one('CONSISTENCY quorum')).notices).toEqual(['Queries in this tab use the consistency level QUORUM.'])
    await expect(run('CONSISTENCY most')).rejects.toThrow('no consistency level most')
    await expect(run('SELECT *\nFORM many')).rejects.toMatchObject({ info: { code: 'SYNTAX', position: 9 } })
    await expect(run('SELECT * FROM nothing')).rejects.toThrow('table nothing does not exist')
    await expect(run("SELECT * FROM many WHERE word = 'a'")).rejects.toMatchObject({ info: { code: 'NEEDS_FILTERING', hint: expect.stringContaining('ALLOW FILTERING') } })
  })

  it('exports, and imports again', async () => {
    await run('TRUNCATE copied')
    const detail = await ws.describe(KEYSPACE, KEYSPACE, 'copied')
    const batches = async function* () { for (let i = 0; i < 6; i++) yield Array.from({ length: 500 }, (_, n) => [String(i * 500 + n), n % 2 ? `w${n}` : null]) }
    const counts: number[] = []
    expect(await ws.importRows(KEYSPACE, detail, ['n', 'word'], batches(), new AbortController().signal, (n) => counts.push(n))).toBe(3000)
    expect(counts.at(-1)).toBe(3000)
    const rows: Cell[][] = []
    let columns: ResultColumn[] = []
    await ws.export(KEYSPACE, `SELECT * FROM ${KEYSPACE}.copied`, { columns: (c) => { columns = c }, rows: async (r) => { rows.push(...r) } }, new AbortController().signal)
    expect(rows).toHaveLength(3000)
    expect(rows.find((r) => r[0] === '1')).toEqual(['1', 'w1'])
    await run('TRUNCATE copied')
    const script = formatter('sql', 'cassandra', { schema: KEYSPACE, name: 'copied' })
    await run(script.open(columns) + script.rows(rows.slice(0, 50)) + script.close())
    expect(objects(await one('SELECT count(*) FROM copied'))).toEqual([{ count: '50' }])
    const bad = async function* () { yield [['1', 'a'], ['99999999999', 'b']] }
    await expect(ws.importRows(KEYSPACE, detail, ['n', 'word'], bad(), new AbortController().signal, () => {})).rejects.toThrow(/^1 rows were imported\./)

    const names = ['name', 'n', 'price', 'at', 'ok', 'tags']
    const data = [['a', '1', '1.50', '2024-01-02 10:00:00.123000', 'true', '["x"]'], ['b', '2', '2', '2024-01-03 10:00:00', 'false', null]]
    const guess = new TableGuess(names, 'cassandra')
    guess.add(data)
    await ws.applySchema(KEYSPACE, createTableSql(KEYSPACE, guess.draft('Made'), 'cassandra'))
    const made = await ws.describe(KEYSPACE, KEYSPACE, 'Made')
    const file = async function* () { yield data }
    expect(await ws.importRows(KEYSPACE, made, names, file(), new AbortController().signal, () => {})).toBe(2)
    expect((await open('Made', { filters: [{ column: 'name', op: '=', value: 'a' }] })).rows).toMatchObject([{ id: expect.stringMatching(/^[\da-f-]{36}$/), price: '1.50', ok: 'true', at: '2024-01-02 10:00:00.123+0000', tags: '["x"]' }])
    await ws.applySchema(KEYSPACE, [dropSql('cassandra', KEYSPACE, { name: 'Made', kind: 'table' }), dropSql('cassandra', KEYSPACE, { name: 'twice', kind: 'function', signature: 'int' }), dropSql('cassandra', KEYSPACE, { name: 'paid', kind: 'materialized view' })])
    expect((await ws.catalog(KEYSPACE, (s) => s.listObjects(KEYSPACE))).map((o) => o.name)).not.toContain('Made')
  }, 60_000)

  it('stops waiting, and stops by itself after the limit', async () => {
    const wide = `SELECT word FROM many WHERE word IN (${Array.from({ length: 2000 }, (_, i) => `'${i}'`).join(', ')}) ALLOW FILTERING`
    await ws.run('slow', 'SELECT n FROM many LIMIT 1', { database: KEYSPACE, maxRows: 1, manualCommit: false })
    const slow = ws.run('slow', Array(400).fill(wide).join(';\n'), { database: KEYSPACE, maxRows: 10, manualCommit: false })
    await new Promise((r) => setTimeout(r, 150))
    await ws.cancel('slow')
    const report = await slow
    expect(report.outcomes.length).toBeLessThan(400)
    const last = report.outcomes.at(-1)!
    expect(last.results[0]?.cancelled ?? last.error?.code === 'CANCELLED').toBe(true)
    const brief = new Workspace(profile({ statementTimeoutMs: 1 }), { password: 'cassandra' })
    expect((await brief.run('b', 'SELECT * FROM system_schema.columns', { database: '', maxRows: 10_000, manualCommit: false })).outcomes[0]!.error).toMatchObject({ code: 'TIMEOUT' })
    await brief.close()
  })

  it('refuses changes on a read-only connection', async () => {
    const only = new Workspace(profile({ readOnly: true }), { password: 'cassandra' })
    for (const sql of ['TRUNCATE many', 'BEGIN BATCH DELETE FROM many WHERE n = 1; APPLY BATCH']) await expect(only.run('r', sql, { database: KEYSPACE, maxRows: 1, manualCommit: false })).rejects.toThrow('read-only')
    expect(await only.readOnce('r', KEYSPACE, 'SELECT count(*) FROM many', 10, new AbortController().signal)).toMatchObject({ rows: [['120']] })
    await only.close()
  })
})
