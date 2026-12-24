import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MongoClient, type Db } from 'mongodb'
import { Workspace } from '../../src/core/workspace'
import { formatter } from '../../src/shared/export'
import type { BrowseRequest, Cell, ConnectionProfile, ResultColumn, RowChange } from '../../src/shared/types'

const profile = (port: number, extra: Partial<ConnectionProfile> = {}): ConnectionProfile => ({
  id: 'x', name: 'test', engine: 'mongodb', host: '127.0.0.1', port, user: port === 27018 ? 'root' : '', database: 'shop', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' },
  connectTimeoutMs: 4000, statementTimeoutMs: 0, ...extra,
})
const browse = (table: string, extra: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema: 'shop', table, filters: [], rawWhere: '', sort: null, limit: 50, offset: 0, ...extra })

const ODD = `db.odd.insertMany([
  { _id: 1, s: "text", n: 5, big: 9007199254740993, d: 1.5, dec: NumberDecimal("12.340"), when: ISODate("2024-02-29T10:00:00.123Z"), ok: true, o: { a: [1, 2.0, NumberLong("3")], when: ISODate("2020-01-01") }, l: ["x", "y"], bin: BinData(0, "AP8Q"), u: UUID("5b0c0f5e-0000-4000-8000-000000000001"), r: /a\\/b/i, id2: ObjectId("65a000000000000000000001") },
  { _id: 2, s: 7, n: "seven", big: 1, d: 2, dec: 3, when: "soon", ok: null, o: "none", l: [], bin: "b", u: "u", r: null, extra: { deep: { deeper: true } } },
  { _id: 3, s: "NumberInt(5)", n: 9, d: 2.5, "a.b": 1 },
  { _id: "three", s: "ObjectId(x)", n: 10, d: 0.1 }
])`

describe.each([['alone, with a password', 27018, false], ['a replica set', 27019, true]] as const)('MongoDB %s', (_name, port, atomic) => {
  let ws: Workspace
  let db: Db
  let client: MongoClient
  const run = async (sql: string) => {
    const report = await ws.run('tab', sql, { database: 'shop', maxRows: 1000, manualCommit: false })
    const bad = report.outcomes.find((o) => o.error)
    if (bad) throw new Error(bad.error!.message)
    return report.outcomes.at(-1)!.results[0]!
  }
  const cells = (page: { result: { columns: ResultColumn[]; rows: Cell[][] } }, row: number) => Object.fromEntries(page.result.columns.map((c, i) => [c.name, page.result.rows[row]![i]]))
  const open = async (table: string, extra: Partial<BrowseRequest> = {}) => {
    const detail = await ws.describe('shop', 'shop', table)
    return { detail, page: await ws.browse('t', 'shop', browse(table, extra), detail) }
  }
  const save = async (table: string, changes: RowChange[]) => ws.applyChanges('t', 'shop', changes, await ws.describe('shop', 'shop', table))

  beforeAll(async () => {
    client = new MongoClient(`mongodb://${port === 27018 ? 'root:testpw@' : ''}127.0.0.1:${port}/?directConnection=true`)
    db = client.db('shop')
    await db.dropDatabase()
    ws = new Workspace(profile(port), { password: 'testpw' })
    await run(ODD)
    await db.collection('people').insertMany(Array.from({ length: 1000 }, (_, i) => ({ _id: i as never, name: `Person ${i}`, age: i % 90, ...(i === 500 ? { rare: 'here' } : {}) })))
  })
  afterAll(async () => { await db.dropDatabase(); await client.close(); await ws.close() })

  it('says what it is connected to', async () => {
    expect(await ws.connect()).toMatchObject({ flavor: 'MongoDB', version: expect.stringMatching(/^8\./), encrypted: false, database: 'shop', atomic, databases: expect.arrayContaining(['admin', 'shop']) })
  })

  it('lists and describes collections', async () => {
    await run('db.createView("adults", "people", [{ $match: { age: { $gte: 18 } } }])')
    await run('db.people.createIndex({ name: 1, age: -1 }, { unique: true })')
    expect(await ws.catalog('shop', (s) => s.listObjects('shop'))).toMatchObject([{ name: 'adults', kind: 'view' }, { name: 'odd', kind: 'table', rowEstimate: 4 }, { name: 'people', rowEstimate: 1000 }])
    const { detail } = await open('odd')
    expect(Object.fromEntries(detail.columns.map((c) => [c.name, c.type]))).toMatchObject({ _id: 'int', s: 'string', n: 'int', big: 'long', d: 'double', dec: 'decimal', ok: 'bool', o: expect.any(String), l: 'array', 'a.b': 'int' })
    expect(detail.columns.find((c) => c.name === 'a.b')!.generated).toBe(true)
    expect((await open('people')).detail.indexes).toMatchObject([{ name: '_id_', primary: true }, { columns: ['name', 'age (descending)'], unique: true }])
    const script = await ws.catalog('shop', (s) => s.definition('shop', { name: 'people', kind: 'table' }))
    expect(script).toContain('db.people.createIndex({ name: 1, age: -1 }')
    expect(await ws.catalog('shop', (s) => s.definition('shop', { name: 'adults', kind: 'view' }))).toBe('db.createView("adults", "people", [{ $match: { age: { $gte: 18 } } }])')
  })

  it('shows every value without losing its type', async () => {
    const { page } = await open('odd')
    expect(cells(page, 0)).toMatchObject({ _id: '1', s: 'text', n: '5', big: '9007199254740993', d: '1.5', dec: '12.340', ok: 'true', bin: '0x00ff10', l: '["x", "y"]' })
    expect(cells(page, 1)).toMatchObject({ s: 'NumberInt(7)', n: 'String("seven")', d: '2', dec: '3', ok: null })
    expect(cells(page, 2)).toMatchObject({ s: 'String("NumberInt(5)")' })
    expect(cells(page, 3)).toMatchObject({ _id: 'String("three")' })
  })

  it('writes back what it shows', async () => {
    // Every value goes out as text and comes back in, into a copy that has to be the same.
    const { detail, page } = await open('odd')
    await db.collection('copy').deleteMany({})
    const changes = page.result.rows.map((row): RowChange => ({ type: 'insert', values: Object.fromEntries(detail.columns.flatMap((c, i) => (row[i] === null || c.name === 'a.b' ? [] : [[c.name, row[i] as string]]))) }))
    await ws.applyChanges('t', 'shop', changes, { ...detail, name: 'copy' })
    const raw = async (name: string) => (await db.collection(name).find({}, { raw: true, projection: { 'a.b': 0 } }).sort({ _id: 1 }).toArray()).length
    expect(await raw('copy')).toBe(4)
    const types = async (name: string) => db.collection(name).aggregate([{ $sort: { _id: 1 } }, { $project: { f: { $map: { input: { $filter: { input: { $objectToArray: '$$ROOT' }, cond: { $and: [{ $ne: ['$$this.v', null] }, { $ne: ['$$this.k', 'a.b'] }] } } }, in: { k: '$$this.k', t: { $type: '$$this.v' }, v: '$$this.v' } } } } }]).toArray()
    const fields = (documents: Record<string, unknown>[]) => documents.map((d) => Object.fromEntries((d['f'] as { k: string; t: string; v: unknown }[]).map((x) => [x.k, [x.t === 'int' || x.t === 'long' || x.t === 'double' || x.t === 'decimal' ? 'number' : x.t, x.v]])))
    const [a, b] = [fields(await types('odd')), fields(await types('copy'))]
    // A whole number among doubles or decimals may take the type of its column. The value is the same.
    for (const [i, d] of a.entries()) for (const [k, v] of Object.entries(d)) if (!['dec'].includes(k)) expect(b[i]![k], k).toEqual(v)
  })

  it('filters, sorts and counts', async () => {
    const names = async (extra: Partial<BrowseRequest>) => (await open('people', extra)).page.result.rows.map((r) => r[1])
    expect(await names({ filters: [{ column: 'age', op: '=', value: '89' }], sort: { column: '_id', descending: true }, limit: 2 })).toEqual(['Person 989', 'Person 899'])
    expect(await names({ filters: [{ column: 'name', op: 'starts with', value: 'person 99' }] })).toHaveLength(11)
    expect(await names({ filters: [{ column: 'age', op: 'contains', value: '8' }, { column: 'age', op: '<', value: '10' }] })).toHaveLength(12)
    expect(await names({ filters: [{ column: '_id', op: 'in', value: '1, 2, 5000' }] })).toHaveLength(2)
    expect(await names({ rawWhere: "{ name: /7$/, age: { $gte: 80 } }", limit: 3 })).toHaveLength(3)
    const detail = await ws.describe('shop', 'shop', 'people')
    expect(await ws.count('t', 'shop', browse('people', { filters: [{ column: 'age', op: '!=', value: '0' }] }), detail)).toBe('988')
    expect((await open('people', { limit: 1000 })).page.hasMore).toBe(false)
    expect((await open('people', { limit: 999 })).page.hasMore).toBe(true)
    expect(await ws.find('t', 'shop', detail, { text: 'person 77', exact: false })).toMatchObject([{ column: 'name', rows: 11 }])
    expect(await ws.find('t', 'shop', detail, { text: '12', exact: true })).toMatchObject([{ column: '_id', rows: 1 }, { column: 'age', rows: 11 }])
  })

  it('adds a column for a field that the sample did not have', async () => {
    const ws = new Workspace(profile(port), { password: 'testpw' })
    const before = await ws.describe('shop', 'shop', 'people')
    expect(before.columns.map((c) => c.name)).toEqual(['_id', 'name', 'age'])
    const page = await ws.browse('t', 'shop', browse('people', { offset: 490 }), before)
    expect(page.result.columns.map((c) => c.name)).toEqual(['_id', 'name', 'age', 'rare'])
    expect((await ws.describe('shop', 'shop', 'people')).columns.map((c) => c.name)).toEqual(['_id', 'name', 'age', 'rare'])
    await ws.close()
  })

  it('saves edits, and notices when someone else was first', async () => {
    await save('people', [
      { type: 'update', key: { _id: '1' }, set: { name: 'Åsa "x"', age: '31' }, before: { name: 'Person 1', age: '1' } },
      { type: 'delete', key: { _id: '2' } },
      { type: 'insert', values: { name: 'New one', age: '4' } },
    ])
    expect(await db.collection('people').findOne({ _id: 1 as never })).toMatchObject({ name: 'Åsa "x"', age: 31 })
    expect(await db.collection('people').findOne({ name: 'New one' })).toMatchObject({ age: 4 })
    expect(await db.collection('people').countDocuments()).toBe(1000)
    await save('odd', [{ type: 'update', key: { _id: 'String("three")' }, set: { o: '{"b": {"$date": "2024-01-01T00:00:00Z"}}' }, before: { o: null } }])
    expect((await db.collection('odd').findOne({ _id: 'three' as never }))!['o'].b).toBeInstanceOf(Date)
    // The second change cannot be made, so on a replica set neither is.
    const both = save('people', [
      { type: 'update', key: { _id: '3' }, set: { age: '50' }, before: { age: '3' } },
      { type: 'update', key: { _id: '4' }, set: { age: '50' }, before: { age: '999' } },
    ])
    await expect(both).rejects.toThrow(atomic ? /Nothing was saved/ : /The first change was saved already/)
    expect((await db.collection('people').findOne({ _id: 3 as never }))!['age']).toBe(atomic ? 3 : 50)
    await expect(save('people', [{ type: 'insert', values: { _id: '5', name: 'again' } }])).rejects.toThrow(/duplicate key/)
  })

  it('runs commands', async () => {
    expect((await run('db.people.aggregate([{ $group: { _id: { $gte: ["$age", 45] }, n: { $sum: 1 } } }, { $sort: { _id: 1 } }])')).rows.length).toBe(2)
    expect((await run('db.people.find({ _id: { $lt: 3 } }, { name: 1, _id: 0 }).sort({ _id: -1 })')).columns.map((c) => c.name)).toEqual(['name'])
    expect((await run('db.people.countDocuments({ age: 10 })')).rows).toEqual([[expect.stringMatching(/^1[12]$/)]])
    expect((await run('db.people.distinct("age", { _id: { $lt: 10, $gt: 5 } })')).rows).toEqual([['6'], ['7'], ['8'], ['9']])
    expect(await run('db.people.updateMany({ _id: { $in: [10, 11] } }, { $set: { age: 10 } })')).toMatchObject({ affected: 2, notices: ['2 matched, of which 1 changed.'] })
    expect((await run('db.people.find({ _id: 10 }).explain()')).columns.map((c) => c.name)).toContain('queryPlanner')
    expect((await run('db.runCommand({ ping: 1 })')).columns[0]!.name).toBe('ok')
    expect((await run('show collections')).rows.length).toBeGreaterThan(2)
    expect((await run('db.getSiblingDB("shop").getCollection("people").findOne({ _id: 7 })')).rows[0]![1]).toBe('Person 7')
    await expect(run('db.people.mapReduce()')).rejects.toThrow(/not supported/)
    await expect(run('db.people.find({ $bad: 1 })')).rejects.toThrow(/unknown top level operator/)
    const report = await ws.run('tab', 'db.people.find({ a 1 })', { database: 'shop', maxRows: 10, manualCommit: false })
    expect(report.outcomes[0]!.error).toMatchObject({ code: 'SYNTAX', position: 19 })
    expect((await ws.run('tab', 'db.people.find()', { database: 'shop', maxRows: 10, manualCommit: false })).outcomes[0]!.results[0]).toMatchObject({ truncated: true, rows: { length: 10 } })
  })

  it('stops a slow command', async () => {
    const slow = '[{ $match: { $expr: { $function: { body: "function() { sleep(50); return true }", args: [], lang: "js" } } } }]'
    const started = Date.now()
    const work = ws.run('slow', `db.people.aggregate(${slow})`, { database: 'shop', maxRows: 1000, manualCommit: false })
    setTimeout(() => void ws.cancel('slow'), 400)
    expect((await work).outcomes[0]!.results[0]!.cancelled).toBe(true)
    expect(Date.now() - started).toBeLessThan(3000)
    const strict = new Workspace(profile(port, { statementTimeoutMs: 500 }), { password: 'testpw' })
    try {
      expect((await strict.run('t', `db.people.aggregate(${slow})`, { database: 'shop', maxRows: 1000, manualCommit: false })).outcomes[0]!.error).toMatchObject({ code: 'TIMEOUT' })
      // Nothing keeps running on the server.
      await expect.poll(async () => (await client.db('admin').aggregate([{ $currentOp: {} }, { $match: { ns: 'shop.people', active: true } }]).toArray()).length, { timeout: 5000 }).toBe(0)
    } finally { await strict.close() }
  })

  it('exports every field, and imports documents', async () => {
    let text = ''
    const out = formatter('json', 'mongodb', null)
    await ws.export('shop', 'db.people.find({}).sort({ _id: 1 })', { columns: (c) => { text += out.open(c) }, rows: async (r) => { text += out.rows(r) } }, new AbortController().signal)
    const all = JSON.parse(text + out.close()) as Record<string, unknown>[]
    expect(all).toHaveLength(1000)
    expect(all.filter((d) => d['rare'] === 'here')).toHaveLength(1)
    const detail = await ws.describe('shop', 'shop', 'people')
    const batches = async function* () { yield Array.from({ length: 1200 }, (_, i) => [String(10_000 + i), `Extra ${i}`, i % 2 ? '7' : null]) }
    expect(await ws.importRows('shop', detail, ['_id', 'name', 'age'], batches(), new AbortController().signal, () => {})).toBe(1200)
    expect(await db.collection('people').countDocuments({ name: /^Extra/, age: { $exists: true } })).toBe(600)
    const bad = async function* () { yield [['20000', 'ok', '1'], ['20001', 'bad', 'x']] }
    await expect(ws.importRows('shop', detail, ['_id', 'name', 'age'], bad(), new AbortController().signal, () => {})).rejects.toMatchObject({ info: { detail: 'The problem is in data row 2.' } })
    expect(await db.collection('people').countDocuments({ _id: 20000 as never })).toBe(0)
  })

  it('shows what is running, and stops it', async () => {
    const slow = db.collection('people').find({ $where: 'sleep(20) || true', age: { $gte: 0 } }).sort({ _id: 1 }).limit(900).batchSize(1000).toArray().then(() => 'finished', (e: Error) => e.message)
    const find = async () => (await ws.processes('a')).find((p) => p.sql.includes('sleep'))
    await expect.poll(find).toMatchObject({ user: port === 27018 ? 'root' : '', from: expect.stringMatching(/^\d/), database: 'shop', state: 'running', sql: 'db.people.find({ $where: "sleep(20) || true", age: { $gte: 0 } }).sort({ _id: 1 }).limit(900)' })
    // The server leaves it out of a list now and then, while it starts its next batch of work.
    const seen = await vi.waitFor(async () => { const now = await find(); expect(now).toBeDefined(); return now! })
    await expect(ws.stopProcess('a', seen, 'connection')).rejects.toThrow(/cannot close/)
    await ws.stopProcess('a', seen, 'query')
    expect(await slow).toMatch(/interrupted/i)
    await expect(ws.stopProcess('a', seen, 'query')).rejects.toThrow(/already/)
  })

  it.runIf(atomic)('ends a transaction that was left open', async () => {
    const session = client.startSession()
    try {
      session.startTransaction()
      await db.collection('people').insertOne({ _id: 30000 as never }, { session })
      const open = (await ws.processes('a')).filter((p) => p.state === 'transaction')
      expect(open).toEqual([expect.objectContaining({ id: expect.stringMatching(/^[0-9a-f]{8}$/), from: expect.stringMatching(/^\d/) })])
      await ws.stopProcess('a', open[0]!, 'connection')
      await expect(session.commitTransaction()).rejects.toThrow()
    } finally { await session.endSession() }
    expect(await db.collection('people').countDocuments({ _id: 30000 as never })).toBe(0)
  })

  it('keeps a read-only connection from writing', async () => {
    const safe = new Workspace(profile(port, { readOnly: true }), { password: 'testpw' })
    try {
      await expect(safe.run('t', 'db.people.deleteMany({})', { database: 'shop', maxRows: 10, manualCommit: false })).rejects.toThrow(/read-only/)
      await expect(safe.run('t', 'db.people.aggregate([{ $out: "x" }])', { database: 'shop', maxRows: 10, manualCommit: false })).rejects.toThrow(/read-only/)
      expect((await safe.readOnce('ai', 'shop', 'db.people.find().limit(1)', 10, new AbortController().signal)).rows).toHaveLength(1)
    } finally { await safe.close() }
  })

  it('changes collections', async () => {
    await ws.applySchema('shop', ['db.createCollection("a b")'])
    await ws.applySchema('shop', ['db.getCollection("a b").renameCollection("c")'])
    expect((await ws.catalog('shop', (s) => s.listObjects('shop'))).map((o) => o.name)).toContain('c')
    expect((await open('c')).detail.columns.map((c) => c.name)).toEqual(['_id'])
    await ws.applySchema('shop', ['db.c.drop()'])
    await expect(ws.describe('shop', 'shop', 'c')).rejects.toThrow(/no longer exists/)
  })
})

it('explains why it cannot connect', async () => {
  const attempt = async (p: ConnectionProfile, password: string) => { const ws = new Workspace(p, { password }); try { await ws.connect() } finally { await ws.close() } }
  await expect(attempt(profile(27018), 'wrong')).rejects.toMatchObject({ info: { message: expect.stringMatching(/user name or password is wrong/) } })
  await expect(attempt(profile(27099), '')).rejects.toMatchObject({ code: 'ECONNREFUSED' })
  await expect(attempt(profile(27018, { tls: { mode: 'require', caPath: '', certPath: '', keyPath: '' } }), 'testpw')).rejects.toThrow()
  await expect(attempt(profile(27018, { options: 'tlsCAFile=/etc/passwd' }), 'testpw')).rejects.toThrow(/not supported/)
})
