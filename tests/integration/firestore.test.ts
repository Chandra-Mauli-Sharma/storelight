import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import { fireColumn } from '../../src/shared/firestore'
import type { BrowseRequest, ConnectionProfile, RowChange } from '../../src/shared/types'

const spaces: Workspace[] = []
const open = (more: Partial<ConnectionProfile> = {}): Workspace => {
  const space = new Workspace({
    id: randomUUID(), name: 'test', engine: 'firestore', host: '127.0.0.1', port: 18090, user: '', database: '', environment: 'development', readOnly: false, options: `project=demo-test-${process.pid}`,
    tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 5000, statementTimeoutMs: 0, ...more,
  }, {})
  spaces.push(space)
  return space
}
const db = open()
const D = '(default)'
const run = async (script: string, on = db, maxRows = 1000) => (await on.run('t', script, { database: D, maxRows, manualCommit: false })).outcomes
const one = async (sql: string, on = db, maxRows = 1000) => { const o = (await run(sql, on, maxRows)).at(-1)!; if (o.error) throw new Error(o.error.message); return o.results[0]! }
const ask = (more: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema: D, table: 'orders', filters: [], rawWhere: '', sort: null, limit: 10, offset: 0, ...more })
const describeIt = (table = 'orders') => db.describe(D, D, table)
const page = async (more: Partial<BrowseRequest> = {}) => db.browse('b', D, ask(more), await describeIt(more.table))
const ids = async (more: Partial<BrowseRequest>) => (await page(more)).result.rows.map((r) => r[0])
const record = async (sql: string) => { const { columns, rows } = await one(sql); return Object.fromEntries(columns.map((c, i) => [c.name, rows[0]?.[i]])) }

beforeAll(async () => {
  await one(`db.batch([
    db.doc("orders/a1").set({ city: "Pune", total: 10.5, n: 9007199254740993, paid: true, at: Timestamp("2026-01-31T10:00:00.123456Z"), "in": { a: [1, null] }, place: GeoPoint(18.5, 73.8), who: db.doc("users/1"), raw: Bytes("AP8=") }),
    db.doc("orders/a2").set({ city: "Zoë's 100%", total: 3, tags: ["x", "y"], n: null }),
    db.doc("orders/a3").set({ total: "three", "x.y": 1 }),
    db.doc("orders/a1/items/1").set({ sku: "S1", count: 2 }),
    db.doc("orders/a2/items/1").set({ sku: "S2", count: 5 }),
    db.doc("users/1").set({ name: "Asha" })
  ])`)
})
afterAll(async () => { await Promise.all(spaces.map((s) => s.close())) })

describe('Firestore', () => {
  it('connects and looks around', async () => {
    expect(await db.connect()).toMatchObject({ flavor: 'Firestore', databases: [D], encrypted: false })
    expect((await db.catalog(D, (s) => s.listObjects(D))).map((o) => o.name)).toEqual(['orders', 'users', '*/items'])
    const { columns } = await describeIt()
    expect(Object.fromEntries(columns.map((c) => [c.name, c.type]))).toMatchObject({ __name__: 'string', city: 'string', total: 'mixed', n: 'number', paid: 'boolean', at: 'timestamp', in: 'map', place: 'geopoint', who: 'reference', raw: 'bytes', tags: 'array', __update_time__: 'timestamp' })
    expect((await db.catalog(D, (s) => s.columnNames(D)))['*/items']).toEqual(['__name__', 'sku', 'count', '__update_time__'])
    await expect(open({ options: '' }).connect()).rejects.toMatchObject({ info: { code: 'NO_PROJECT' } })
    await expect(open({ port: 15984 }).connect()).rejects.toBeDefined()
  })

  it('browses, filters, sorts and counts', async () => {
    const first = await page({ limit: 2 })
    expect([first.hasMore, first.result.rows.length, first.sql]).toEqual([true, 2, 'db.collection("orders").limit(2).get()'])
    expect((await page({ limit: 2, offset: 2 })).hasMore).toBe(false)
    const cells = Object.fromEntries(first.result.columns.map((c, i) => [c.name, first.result.rows[0]![i]]))
    expect(cells).toMatchObject({ __name__: 'a1', city: 'Pune', total: '10.5', n: '9007199254740993', paid: 'true', at: '2026-01-31T10:00:00.123456Z', in: '{"a":[1,null]}', place: '18.5, 73.8', who: 'users/1', raw: '0x00FF' })
    expect(await ids({ filters: [{ column: 'city', op: 'starts with', value: 'Zoë' }] })).toEqual(['a2'])
    expect(await ids({ filters: [{ column: 'total', op: 'in', value: '3, three' }] })).toEqual(['a2', 'a3'])
    expect(await ids({ filters: [{ column: 'n', op: 'is null', value: '' }] })).toEqual(['a2'])
    expect(await ids({ filters: [{ column: 'tags', op: 'contains', value: 'y' }] })).toEqual(['a2'])
    expect(await ids({ filters: [{ column: 'x.y', op: '=', value: '1' }] })).toEqual(['a3'])
    expect(await ids({ filters: [{ column: 'who', op: '=', value: 'users/1' }] })).toEqual(['a1'])
    expect(await ids({ filters: [{ column: '__name__', op: '>', value: 'a1' }] })).toEqual(['a2', 'a3'])
    expect(await ids({ rawWhere: 'where("total", ">", 5)' })).toEqual(['a1'])
    expect(await ids({ sort: { column: 'city', descending: true } })).toEqual(['a2', 'a1'])
    expect(await ids({ table: '*/items', sort: { column: 'count', descending: true } })).toEqual(['orders/a2/items/1', 'orders/a1/items/1'])
    expect(await db.count('b', D, ask({ filters: [{ column: 'city', op: 'is not null', value: '' }] }), await describeIt())).toBe('2')
    expect(await db.find('b', D, await describeIt(), { text: 'Pune', exact: true })).toEqual([{ column: 'city', rows: 1, more: false, samples: ['Pune'] }])
  })

  it('runs commands', async () => {
    expect((await one('db.collection("orders").where("total", "<", 100).orderBy("total").select("total").get()')).rows).toEqual([['a2', '3'], ['a1', '10.5']])
    expect((await one('db.collection("orders").where("n", "==", null).count().get()')).rows).toEqual([['1']])
    expect((await one('db.collectionGroup("items").sum("count").get()')).rows).toEqual([['7']])
    expect((await one('db.collectionGroup("items").average("count").get()')).rows).toEqual([['3.5']])
    expect((await one('db.doc("orders/a1").listCollections()')).rows).toEqual([['items']])
    expect((await one('db.doc("orders/none").get()')).rows).toEqual([])
    expect((await one('db.collection("orders").orderBy("total").limitToLast(2).get()')).rows.map((r) => r[0])).toEqual(['a1', 'a3'])
    const made = await one('db.collection("made").add({ at: FieldValue.serverTimestamp(), n: 1 })')
    expect([made.affected, made.insertId]).toEqual([1, expect.stringMatching(/^\w{20}$/)])
    await one(`db.doc("made/${made.insertId}").update({ n: FieldValue.increment(2), "deep.er": "x", tags: FieldValue.arrayUnion("a") })`)
    expect(await record(`db.doc("made/${made.insertId}").get()`)).toMatchObject({ n: '3', deep: '{"er":"x"}', tags: '["a"]', at: expect.stringMatching(/^20/) })
    expect((await run('db.doc("orders/none").update({ x: 1 })'))[0]!.error!.message).toContain('no such document')
    expect((await run('db.collection("orders").gett()'))[0]!.error!.position).toBeDefined()
  })

  it('edits documents together, and notices changes of others', async () => {
    const detail = await describeIt()
    const keyOf = async (id: string) => { const { result } = await page({ filters: [{ column: '__name__', op: '=', value: id }] }); return { __name__: id, __update_time__: result.rows[0]![result.columns.findIndex((c) => c.name === '__update_time__')] as string } }
    const key = await keyOf('a2')
    const change: RowChange = { type: 'update', key, set: { city: 'Goa', paid: 'false', 'x.y': '7' }, before: { city: null } }
    await db.applyChanges('e', D, [change], detail)
    expect(await record('db.doc("orders/a2").get()')).toMatchObject({ city: 'Goa', paid: 'false', 'x.y': '7', tags: '["x","y"]', total: '3' })
    // One change that fails takes the others with it.
    await expect(db.applyChanges('e', D, [{ type: 'insert', values: { __name__: 'fresh', city: 'Agra' } }, change], detail)).rejects.toThrow('changed this document')
    expect(await ids({ filters: [{ column: 'city', op: '=', value: 'Agra' }] })).toEqual([])
    await db.applyChanges('e', D, [{ type: 'insert', values: { __name__: 'fresh', city: 'Agra' } }, { type: 'insert', values: { city: 'Agra' } }], detail)
    await expect(db.applyChanges('e', D, [{ type: 'insert', values: { __name__: 'fresh' } }], detail)).rejects.toThrow('already')
    expect(await ids({ filters: [{ column: 'city', op: '=', value: 'Agra' }] })).toHaveLength(2)
    await db.applyChanges('e', D, [{ type: 'delete', key: await keyOf('fresh') }], detail)
    expect((await one('db.doc("orders/fresh").get()')).rows).toEqual([])
  })

  it('imports many documents and exports all of them', async () => {
    const detail = { ...(await describeIt('many')), columns: [fireColumn('__name__', 'string'), fireColumn('n', 'number'), fireColumn('at', 'timestamp'), fireColumn('word', 'string')] }
    const names = ['__name__', 'n', 'at', 'word']
    const rows = Array.from({ length: 1700 }, (_, i) => [`k${String(i).padStart(5, '0')}`, String(i), '2026-01-01', i % 2 ? null : 'word'])
    async function* batches() { yield rows }
    expect(await db.importRows(D, detail, names, batches(), new AbortController().signal, () => {})).toBe(1700)
    await one('db.doc("many/zz").set({ late: 1 })')
    for (const [sql, count] of [['db.collection("many").get()', 1701], ['db.collection("many").where("n", ">=", 100).orderBy("n", "desc").get()', 1600], ['db.collection("many").select("word").get()', 1701]] as const) {
      const seen: (string | null)[] = []
      let columns: string[] = []
      await db.catalog(D, (s) => s.stream(sql, { columns: async (c) => { columns = c.map((x) => x.name) }, rows: async (r) => { seen.push(...r.map((x) => x[0] as string)) } }, new AbortController().signal))
      expect([new Set(seen).size, seen.length], sql).toEqual([count, count])
      expect(columns).toContain('word')
    }
    expect((await one('db.collection("many").get()', db, 1200)).truncated).toBe(true)
    await expect(db.importRows(D, detail, ['__name__', 'n'], (async function* () { yield [['k00001', '1'], ['fresh', '2']] })(), new AbortController().signal, () => {})).rejects.toThrow('already')
    expect((await one('db.doc("many/fresh").get()')).rows).toEqual([])
  })

  it('only reads when it is told to', async () => {
    const careful = open({ readOnly: true })
    for (const sql of ['db.doc("orders/a1").delete()', 'db.collection("orders").add({})', 'db.batch([db.doc("orders/a1").set({})])']) await expect(run(sql, careful)).rejects.toThrow('read-only')
    await expect(db.readOnce('ai', D, 'db.doc("orders/a1").delete()', 10, new AbortController().signal)).rejects.toThrow()
    expect((await db.readOnce('ai', D, 'db.doc("orders/a1").get()', 10, new AbortController().signal)).rows).toHaveLength(1)
  })
})
