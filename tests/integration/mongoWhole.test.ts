import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { Binary, BSONRegExp, BSONSymbol, Decimal128, Double, Long, MongoClient, ObjectId, Timestamp, type Db } from 'mongodb'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { compareRows } from '../../src/core/compareRows'
import { MongoSession } from '../../src/core/mongo'
import { mongoRestoreObjection, mongoTestContext, mongoTestRows } from '../../src/core/mongoWhole'
import { Workspace } from '../../src/core/workspace'
import { backupText } from '../../src/main/backupFile'
import { compareSchemas, migrationScript } from '../../src/shared/compare'
import { rowsScript } from '../../src/shared/compareRows'
import { guessPlan, random } from '../../src/shared/testData'
import type { ConnectionProfile } from '../../src/shared/types'

const profile: ConnectionProfile = {
  id: 'x', name: 'test', engine: 'mongodb', host: '127.0.0.1', port: 27018, user: 'root', database: 'whole', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 4000, statementTimeoutMs: 0,
}
const quiet = new AbortController().signal
let ws: Workspace
let client: MongoClient
let db: Db
let copy: Db
const ids = Array.from({ length: 5 }, () => new ObjectId())
const run = async (database: string, sql: string): Promise<void> => {
  const report = await ws.run('tab', sql, { database, maxRows: 1000, manualCommit: false })
  const bad = report.outcomes.find((o) => o.error)
  if (bad) throw new Error(bad.error!.message)
}

beforeAll(async () => {
  client = new MongoClient('mongodb://root:testpw@127.0.0.1:27018/?directConnection=true')
  db = client.db('whole')
  copy = client.db('whole_copy')
  await Promise.all([db.dropDatabase(), copy.dropDatabase()])
  ws = new Workspace(profile, { password: 'testpw' })
  await db.collection('customers').insertMany(ids.map((_id, i) => ({ _id, name: `Customer ${i}`, email: `c${i}@example.com`, address: { city: ['Oslo', 'Rome'][i % 2], geo: { type: 'Point', coordinates: [10.5, 59.9] } } })))
  await db.collection('customers').createIndexes([{ key: { email: 1 }, unique: true }, { key: { 'address.geo': '2dsphere' } }, { key: { name: 'text' }, weights: { name: 3 } }])
  await db.collection<{ _id: number }>('products').insertMany(Array.from({ length: 8 }, (_, i) => ({ _id: i + 1, title: `Product ${i}`, price: Decimal128.fromString(`${i}.50`) })))
  await db.collection<{ _id: number }>('orders').insertMany(Array.from({ length: 2500 }, (_, i) => ({
    _id: i + 1, customerId: ids[i % 5], status: ['new', 'paid', 'sent'][i % 3], placedAt: new Date(Date.UTC(2025, i % 12, 1)), total: new Double(i % 2 ? i : i + 0.5), count: Long.fromNumber(i),
    items: Array.from({ length: 1 + (i % 3) }, (_, n) => ({ productId: ((i + n) % 8) + 1, quantity: n + 1 })), tags: i % 2 ? ['a', 'b'] : [],
  })))
  await db.collection('orders').createIndex({ status: 1, placedAt: -1 }, { name: 'by status', partialFilterExpression: { total: { $gt: 5 } } })
  await db.createCollection('odd', { validator: { $jsonSchema: { required: ['_id'], properties: { n: { bsonType: 'int' } } } }, validationLevel: 'moderate' })
  await db.collection('odd').insertMany([
    { _id: 'text\n"quoted"\u2028' as never, none: null, bin: new Binary(Buffer.from([0, 255, 16]), 0), md5: new Binary(Buffer.alloc(16, 7), 5), u: new Binary(Buffer.alloc(16, 9), 4), re: /a\/b"c/i, ts: new Timestamp({ t: 5, i: 6 }), neg: new Double(-0), inf: Infinity, nan: NaN, long: Long.fromString('9007199254740993') },
    { _id: 2 as never, 'a.b': 1, $weird: { 'c d': [[1, 2.5], [], {}] }, old: new Date(-1), far: new Date(8.64e15), n: 'not an int', sym: new BSONSymbol('s'), x: new BSONRegExp('a b', 'x'), never: new Date(NaN) },
  ] as never, { bypassDocumentValidation: true })
  await db.createCollection('log.entries', { capped: true, size: 100_000 })
  await db.collection('log.entries').insertOne({ line: 'one' })
  await db.createCollection('weather', { timeseries: { timeField: 'at', metaField: 'place' } })
  await db.collection('weather').insertMany([{ at: new Date(), place: 'Oslo', t: 1.5 }])
  await db.createCollection('empty')
  await db.createCollection('paid', { viewOn: 'orders', pipeline: [{ $match: { status: 'paid', total: { $gt: new Double(5) } } }] })
})
afterAll(async () => { await Promise.all([db.dropDatabase(), copy.dropDatabase()]); await client.close(); await ws.close() })

const raw = async (d: Db, name: string): Promise<string[]> => (await d.collection(name).find({}, { raw: true }).sort({ _id: 1 }).toArray()).map((b) => (b as unknown as Buffer).toString('hex'))

it('backs up a database and brings every byte of it back', async () => {
  let script = ''
  const seen = new Set<string>()
  const count = await ws.backupScript('whole', { write: async (t) => { script += t }, progress: (_n, t) => { seen.add(t) } }, quiet)
  expect(count).toBe(5 + 8 + 2500 + 2 + 1 + 1)
  expect(seen).toContain('orders')
  expect(script).toContain('db.log.entries')
  expect(script).toContain('db.createView("paid", "orders"')
  const folder = await mkdtemp(join(tmpdir(), 'storelight-'))
  try {
    await writeFile(join(folder, 'b.js.gz'), gzipSync(script))
    let last = 0
    const done = await ws.restoreScript('whole_copy', backupText(join(folder, 'b.js.gz')), quiet, (n) => { last = n })
    expect(done).toBe(last)
    // The same when the file comes in very small pieces.
    const small = async function* (): AsyncGenerator<string> { for (let i = 0; i < 6000; i += 7) yield script.slice(i, Math.min(i + 7, 6000)) }
    await copy.dropDatabase()
    await ws.restoreScript('whole_copy', small(), quiet, () => {}).catch(() => {})
    expect(await copy.collection('customers').countDocuments()).toBe(5)
    await copy.dropDatabase()
    await ws.restoreScript('whole_copy', backupText(join(folder, 'b.js.gz')), quiet, () => {})
  } finally { await rm(folder, { recursive: true, force: true }) }
  for (const name of ['customers', 'products', 'orders', 'odd', 'log.entries']) expect(await raw(copy, name), name).toEqual(await raw(db, name))
  expect(await copy.collection('weather').countDocuments()).toBe(1)
  expect(await copy.collection('paid').countDocuments()).toBe(await db.collection('paid').countDocuments())
  expect(compareSchemas(await ws.shape('whole', 'whole'), await ws.shape('whole_copy', 'whole_copy'))).toEqual([])
})

it('says where a file fails, and keeps to its own database', async () => {
  const one = async function* (text: string): AsyncGenerator<string> { yield text }
  await expect(ws.restoreScript('whole_copy', one('db.x1.insertOne({ a: 1 });\ndb.x1.nothing();'), quiet, () => {})).rejects.toMatchObject({ info: { detail: expect.stringContaining('The first 1 commands ran') } })
  await expect(ws.restoreScript('whole_copy', one('  \n// nothing'), quiet, () => {})).rejects.toThrow('no MongoDB commands')
  expect(mongoRestoreObjection('db.getSiblingDB("other").a.drop()', 'whole')).toContain('other')
  expect(mongoRestoreObjection('use other', 'whole')).toContain('other')
  expect(mongoRestoreObjection('db.dropDatabase()', 'whole')).toContain('dropDatabase')
  expect(mongoRestoreObjection('db.a.insertOne({})', 'whole')).toBeNull()
  await copy.collection('x1').drop()
})

it('draws what belongs together, from the documents', async () => {
  const d = await ws.catalog('whole', (s) => s.diagram('whole'))
  expect(d.tables.map((t) => t.name)).not.toContain('paid')
  expect(d.keys).toEqual(expect.arrayContaining([
    { table: 'orders', columns: ['customerId'], refTable: 'customers', refColumns: ['_id'] }, { table: 'orders', columns: ['items[].productId'], refTable: 'products', refColumns: ['_id'] },
  ]))
  expect(d.keys).toHaveLength(2)
  expect(d.tables.find((t) => t.name === 'orders')!.columns.map((c) => c.name)).toContain('items[].productId')
})

it('compares collections, options, indexes and views, and writes commands that make them the same', async () => {
  await copy.collection('empty').drop()
  await copy.collection('customers').dropIndex('email_1')
  await copy.collection('orders').dropIndex('by status')
  await copy.collection('orders').createIndex({ status: 1 }, { name: 'by status' })
  await copy.collection('orders').createIndex({ total: 1 })
  await copy.command({ collMod: 'odd', validator: {}, validationLevel: 'strict' })
  await copy.command({ collMod: 'paid', viewOn: 'orders', pipeline: [] })
  await copy.createCollection('extra')
  const read = async () => compareSchemas(await ws.shape('whole', 'whole'), await ws.shape('whole_copy', 'whole_copy'))
  const diffs = await read()
  expect(Object.fromEntries(diffs.map((d) => [d.name, d.status]))).toEqual({ customers: 'different', empty: 'missing', odd: 'different', orders: 'different', paid: 'different', extra: 'extra' })
  expect(diffs.find((d) => d.name === 'orders')!.notes).toEqual(['Index by status differs', 'Index total_1 is extra'])
  await run('whole_copy', migrationScript(diffs, 'whole_copy', 'MongoDB'))
  expect(await read()).toEqual([])
})

it('compares documents, field by field', async () => {
  const place = (database: string, table: string) => ({ workspace: ws, database, schema: database, table })
  const compare = (table: string) => compareRows(place('whole', table), place('whole_copy', table), [], quiet, () => {})
  expect((await compare('orders')).counts).toEqual({ same: 2500, missing: 0, different: 0, extra: 0 })
  expect((await compare('odd')).counts).toEqual({ same: 2, missing: 0, different: 0, extra: 0 })
  const c = copy.collection<{ _id: number }>('orders')
  await c.deleteMany({ _id: { $lte: 3 } })
  await c.insertOne({ _id: 9999, status: 'extra' } as never)
  await c.updateOne({ _id: 10 }, { $set: { status: 5, added: null }, $unset: { total: '' } } as never)
  await c.updateOne({ _id: 11 }, { $set: { 'items.0.quantity': 77 } } as never)
  const report = await compare('orders')
  expect(report.counts).toEqual({ same: 2495, missing: 3, different: 2, extra: 1 })
  const script = rowsScript(report, new Set(['missing', 'different', 'extra']), 'mongodb')
  expect(script).toContain('$unset: { added: "" }')
  await run('whole_copy', script)
  expect((await compare('orders')).counts).toEqual({ same: 2500, missing: 0, different: 0, extra: 0 })
  const sorted = async (d: Db) => (await d.collection('orders').find({}, { promoteValues: false }).sort({ _id: 1 }).limit(12).toArray()).map((x) => JSON.stringify(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))))
  expect(await sorted(copy)).toEqual(await sorted(db))
})

it('fills a collection with documents that look like those in it', async () => {
  const fill = async (table: string, count: number): Promise<void> => {
    const context = await ws.catalog('whole_copy', (s) => mongoTestContext(s as MongoSession, 'whole_copy', table, true))
    const { detail, columns, batches } = mongoTestRows(context, guessPlan(context, 'mongodb'), count, random(5))
    expect(await ws.importRows('whole_copy', detail, columns, batches, quiet, () => {})).toBe(count)
  }
  await fill('customers', 50)
  await fill('orders', 600)
  const made = await copy.collection('orders').find({ _id: { $gt: 2500 } as never }, { promoteValues: false }).toArray()
  expect(made).toHaveLength(600)
  const customers = new Set((await copy.collection('customers').find().toArray()).map((c) => String(c._id)))
  const one = made.find((m) => m['customerId'] && m['items'])!
  expect(customers.has(String(one['customerId']))).toBe(true)
  expect(one['placedAt'] ?? new Date()).toBeInstanceOf(Date)
  expect(one['items'].length).toBeLessThanOrEqual(3)
  for (const m of made) {
    if (m['status'] !== undefined) expect(['new', 'paid', 'sent']).toContain(m['status'])
    for (const i of m['items'] ?? []) if (i['productId'] !== undefined) { expect(Number(i['productId'])).toBeGreaterThan(0); expect(Number(i['productId'])).toBeLessThan(9) }
  }
  await expect(ws.catalog('whole', (s) => mongoTestContext(s as MongoSession, 'whole', 'empty', false))).rejects.toThrow('no documents yet')
})
