import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import type { BrowseRequest, ConnectionProfile } from '../../src/shared/types'

/** Against the emulator of Microsoft, which knows less than an account in Azure. */
const DB = `shop_${process.pid}`
const spaces: Workspace[] = []
const open = (more: Partial<ConnectionProfile> = {}, password = ''): Workspace => {
  const space = new Workspace({
    id: randomUUID(), name: 'test', engine: 'cosmos', host: '127.0.0.1', port: 18181, user: '', database: '', environment: 'development', readOnly: false,
    tls: { mode: 'disable', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 5000, statementTimeoutMs: 0, ...more,
  }, password ? { password } : {})
  spaces.push(space)
  return space
}
const db = open()
const run = async (script: string, on = db) => (await on.run('t', script, { database: DB, maxRows: 1000, manualCommit: false })).outcomes
const one = async (sql: string) => { const o = (await run(sql)).at(-1)!; if (o.error) throw new Error(o.error.message); return o.results[0]! }
const about = (table = 'orders') => db.describe(DB, DB, table)
const browse = async (more: Partial<BrowseRequest> = {}, table = 'orders') => (await db.browse('b', DB, { schema: DB, table, filters: [], rawWhere: '', sort: { column: 'id', descending: false }, limit: 10, offset: 0, ...more }, await about(table)))
const ids = async (more: Partial<BrowseRequest>) => (await browse(more)).result.rows.map((r) => r[0])
/** A row as an object, by the names of its columns. */
const row = async (id: string, table = 'orders') => { const { result } = await browse({ filters: [{ column: 'id', op: '=', value: id }] }, table); return Object.fromEntries(result.columns.map((c, i) => [c.name, result.rows[0]?.[i] as string | null])) }

beforeAll(async () => {
  await db.run('t', `CREATE DATABASE ${DB}`, { database: '', maxRows: 1, manualCommit: false })
  await one('CREATE CONTAINER orders PARTITION KEY ("/customer")')
  await one('CREATE CONTAINER "my-visits" PARTITION KEY ("/place/city")')
  await one(`INSERT INTO orders [{"id": "1", "customer": "Asha", "total": 1.5, "paid": true, "tags": ["a", "b"], "note": "it's \\"5;5\\""}, {"id": "2", "customer": "Ravi", "total": 20, "paid": false, "note": null}, {"id": "3", "total": "many"}]`)
  await one('INSERT INTO "my-visits" {"id": "v", "place": {"city": "Pune"}, "n": 1}')
}, 60_000)
afterAll(async () => {
  await db.run('t', `DROP DATABASE ${DB}`, { database: DB, maxRows: 1, manualCommit: false })
  for (const s of spaces) await s.close()
})

describe('Azure Cosmos DB', () => {
  it('lists and describes containers', async () => {
    const info = await db.catalog(DB, (s) => s.serverInfo())
    expect(info).toMatchObject({ flavor: 'Cosmos DB', schemas: [] })
    expect(info.databases).toContain(DB)
    expect((await db.catalog(DB, (s) => s.listObjects(DB))).map((o) => o.name)).toEqual(['my-visits', 'orders'])
    const detail = await about()
    expect(detail.rowKey).toEqual(['id', 'customer', '_etag'])
    // The emulator gives documents of the same second in any order, and fields that only some have follow it.
    const columns = detail.columns.map((c) => `${c.name} ${c.type}`)
    expect([...columns.slice(0, 2), ...columns.slice(2, -2).sort(), ...columns.slice(-2)]).toEqual(['id string', 'customer string', 'note string', 'paid boolean', 'tags array', 'total mixed', '_ts number', '_etag string'])
    expect(detail.indexes[0]).toMatchObject({ columns: ['customer'], primary: true })
    expect((await about('my-visits')).columns.map((c) => c.name)).toEqual(['id', 'place.city', 'place', 'n', '_ts', '_etag'])
    expect(await db.catalog(DB, (s) => s.definition(DB, { name: 'my-visits', kind: 'table' }))).toContain('CREATE CONTAINER "my-visits" PARTITION KEY ("/place/city")')
    expect((await db.catalog(DB, (s) => s.columnNames(DB)))['orders']).toContain('customer')
  })
  it('runs queries over all partitions', async () => {
    expect((await one('SELECT * FROM orders c WHERE c.customer = "Asha"')).columns.map((c) => c.name)).toEqual(['id', 'customer', 'total', 'paid', 'tags', 'note', '_ts', '_etag'])
    expect((await one('SELECT VALUE COUNT(1) FROM orders')).rows).toEqual([['3']])
    expect((await one('SELECT c.customer, COUNT(1) AS n FROM orders c WHERE IS_DEFINED(c.customer) GROUP BY c.customer')).rows.sort()).toEqual([['Asha', '1'], ['Ravi', '1']])
    expect((await one('SELECT c.id FROM orders c ORDER BY c.id DESC')).rows).toEqual([['3'], ['2'], ['1']])
    expect((await one('SELECT t AS tag FROM orders c JOIN t IN c.tags')).rows).toEqual([['a'], ['b']])
    expect((await one('SELECT v.id, "my-visits" AS said FROM "my-visits" v -- why;')).rows).toEqual([['v', 'my-visits']])
    expect((await one('SELECT c.place.city FROM "my-visits"')).rows).toEqual([['Pune']])
  })
  it('says what is wrong', async () => {
    expect((await run('SELECT * FROM c'))[0]!.error?.message).toBe('There is no container c. Write the name of the container after FROM, such as: SELECT * FROM "my-visits" c')
    expect((await run('SELECT c. FROM orders c'))[0]!.error).toBeTruthy()
    expect((await run('MERGE x'))[0]!.error).toMatchObject({ code: 'SYNTAX', position: 0 })
    expect((await run('INSERT INTO orders {"id": 5}'))[0]!.error?.message).toContain('has to be a text')
    expect((await run('INSERT INTO orders {"id": "1", "customer": "Asha"}'))[0]!.error?.code).toBe('CONFLICT')
    expect((await run('DROP CONTAINER nothing'))[0]!.error?.message).toBe('There is no container nothing in this database.')
    await expect(run('DELETE FROM orders', open({ readOnly: true }))).rejects.toThrow('read-only')
    await expect(open({}, 'short key').catalog(DB, (s) => s.serverInfo())).rejects.toThrow('not a key')
  })
  it('browses, filters, sorts and counts', async () => {
    const filter = (column: string, op: string, value = '') => ids({ filters: [{ column, op: op as never, value }] })
    expect(await ids({ limit: 2 })).toEqual(['1', '2'])
    expect(await ids({ limit: 2, offset: 2 })).toEqual(['3'])
    expect(await filter('total', '>', '2')).toEqual(['2'])
    expect(await filter('total', '=', '"many"')).toEqual(['3'])
    expect(await filter('customer', 'contains', 'SH')).toEqual(['1'])
    expect(await filter('tags', 'contains', 'b')).toEqual(['1'])
    expect(await filter('note', 'is null')).toEqual(['2', '3'])
    expect(await filter('paid', 'is not null')).toEqual(['1', '2'])
    expect(await filter('customer', 'in', 'Asha, Ravi')).toEqual(['1', '2'])
    expect(await ids({ rawWhere: 'c.total > 1 -- all' })).toEqual(['1', '2'])
    expect(await db.count('b', DB, { schema: DB, table: 'orders', filters: [], rawWhere: 'c.total > 1', sort: null, limit: 1, offset: 0 }, await about())).toBe('2')
  })
  it('changes items, and not those that someone else changed', async () => {
    const save = async (change: object, table = 'orders') => db.applyChanges('s', DB, [change as never], await about(table))
    const old = await row('1')
    const key = { id: '1', customer: 'Asha', _etag: old['_etag']! }
    await save({ type: 'update', key, before: { note: old['note'] }, set: { note: 'new', total: '7', tags: '["c"]' } })
    expect(await row('1')).toMatchObject({ note: 'new', total: '7', tags: '["c"]' })
    await expect(save({ type: 'update', key, before: { note: 'new' }, set: { note: 'late' } })).rejects.toThrow()
    await save({ type: 'insert', values: { customer: 'Mina', total: '"x"' } })
    expect(await ids({ filters: [{ column: 'customer', op: '=', value: 'Mina' }] })).toHaveLength(1)
    const visit = await row('v', 'my-visits')
    await save({ type: 'update', key: { id: 'v', 'place.city': 'Pune', _etag: visit['_etag'] }, before: {}, set: { n: '2' } }, 'my-visits')
    expect(await row('v', 'my-visits')).toMatchObject({ n: '2', 'place.city': 'Pune' })
    // The third has no customer at all.
    const third = await row('3')
    await save({ type: 'delete', key: { id: '3', customer: null, _etag: third['_etag'] } })
    expect(await ids({})).not.toContain('3')
  })
  it('changes and deletes many with one statement', async () => {
    await one(`INSERT INTO orders [${Array.from({ length: 60 }, (_x, i) => `{"id": "m${i}", "customer": "many${i % 7}", "old": 1, "address": {"city": "x"}}`).join(',')}]`)
    expect((await one('UPDATE orders o SET o.address.city = "Pune", o["a b"] = [1, 2] REMOVE o.old, o.never WHERE STARTSWITH(o.customer, "many")')).affected).toBe(60)
    expect((await one('SELECT TOP 1 c["a b"], c.old, c.address.city FROM orders c WHERE c.id = "m5"')).rows).toEqual([['[1,2]', 'Pune']])
    expect((await run('UPDATE orders SET customer = "x" WHERE orders.id = "m1"'))[0]!.error?.message).toContain('says where an item is kept')
    expect((await one('DELETE FROM orders c WHERE STARTSWITH(c.customer, "many")')).affected).toBe(60)
  })
  it('makes a container for a file and exports it', async () => {
    async function* batches() { yield [['a', '1'], ['b', null]] }
    await one('CREATE CONTAINER files PARTITION KEY ("/id")\nTTL -1\nUNIQUE [["/n"]]')
    const detail = { ...(await about('files')) }
    detail.columns = [...detail.columns, { ...detail.columns[0]!, name: 'n', type: 'number', kind: 'number', primaryKey: false, autoIncrement: false }]
    expect(await db.importRows(DB, detail, ['id', 'n'], batches(), new AbortController().signal, () => {})).toBe(2)
    const out: unknown[] = []
    await db.export(DB, 'SELECT c.id, c.n FROM files c ORDER BY c.id', { columns: (c) => { out.push(c.map((x) => x.name)) }, rows: (r) => { out.push(...r); return Promise.resolve() } }, new AbortController().signal)
    expect(out).toEqual([['id', 'n'], ['a', '1'], ['b', null]])
  })
})
