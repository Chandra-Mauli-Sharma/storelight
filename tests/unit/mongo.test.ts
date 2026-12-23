import { expect, it } from 'vitest'
import { browseMongo, changeMongo, judgeMongo, mongoAiObjection, mongoLiteral, parseMongo, parseMongoValue, splitMongo } from '../../src/shared/mongo'
import { literal, readOnlyObjection, redact } from '../../src/shared/sql'
import { parseConnectionUrl } from '../../src/shared/url'
import type { TableDetail } from '../../src/shared/types'

it('splits a script into commands', () => {
  const script = `// First\ndb.a.find({ t: "x;\\"y" })\n  .sort({ a: 1 })\n\ndb.b.find({ r: /[;/]'/i });db.c.drop();\nuse shop\nshow collections // all;\n`
  const found = splitMongo(script)
  expect(found.map((s) => s.sql)).toEqual(['db.a.find({ t: "x;\\"y" })\n  .sort({ a: 1 })', `db.b.find({ r: /[;/]'/i })`, 'db.c.drop()', 'use shop', 'show collections // all;'])
  for (const s of found) expect(script.slice(s.start, s.end)).toBe(s.sql)
  // A command that is still being written does not take the next one with it.
  expect(splitMongo('db.a.find({\ndb.b.find({})').map((s) => s.sql)).toEqual(['db.a.find({', 'db.b.find({})'])
  expect(splitMongo('db.a.find({ a: 1,\n  db: 2 })')).toHaveLength(1)
})

it('reads commands and says where they are wrong', () => {
  expect(parseMongo('db.a.b.find({}).limit(5);')).toMatchObject({ collection: 'a.b', calls: [{ name: 'find' }, { name: 'limit' }] })
  expect(parseMongo('db["my coll"].find()')).toMatchObject({ collection: 'my coll' })
  expect(parseMongo("db.getSiblingDB('x').getCollection('y-z').findOne()")).toMatchObject({ database: 'x', collection: 'y-z', calls: [{ name: 'findOne' }] })
  const at = (text: string) => { try { parseMongo(text) } catch (e) { return (e as { position: number }).position } return -1 }
  expect(at('db.a.find({ a: 1 b: 2 })')).toBe(17)
  expect(at('db.a.find({ a: foo })')).toBe(15)
  expect(() => parseMongo('db.a.find({ a: process.exit() })')).toThrow(/process is not known/)
  expect(() => parseMongo('db.a')).toThrow(/Say what to do with a/)
  expect(() => parseMongoValue('{ a: 1, a: 2 }')).toThrow(/twice/)
})

it('knows what each command does', () => {
  const effect = (sql: string) => judgeMongo(sql).effect
  for (const sql of ['db.a.find()', 'db.a.aggregate([{ $match: {} }])', 'show dbs', 'db.runCommand({ ping: 1 })', 'db.a.countDocuments({})']) expect(effect(sql)).toBe('read')
  for (const sql of ['db.a.insertOne({})', 'db.a.aggregate([{ $out: "b" }])', 'db.a.aggregate([{ $merge: { into: "b" } }])', 'db.runCommand({ aggregate: "a", pipeline: [{ $out: "b" }], cursor: {} })']) expect(effect(sql)).toBe('write')
  expect(effect('db.a.drop()')).toBe('schema')
  expect(effect('db.runCommand({ shutdown: 1 })')).toBe('unknown')
  expect(effect('db.a.find(')).toBe('unknown')
  expect(judgeMongo('db.a.deleteMany({})').dangers).toHaveLength(1)
  expect(judgeMongo('db.a.deleteMany({ a: 1 })').dangers).toHaveLength(0)
  expect(judgeMongo('db.dropDatabase()').dangers).toHaveLength(1)
  expect(readOnlyObjection('db.a.find().sort({ a: 1 })', 'mongodb')).toBeNull()
  expect(readOnlyObjection('use other', 'mongodb')).toBeNull()
  expect(readOnlyObjection('db.a.find(', 'mongodb')).toMatch(/read-only/)
  expect(readOnlyObjection('db.a.updateOne({}, { $set: { a: 1 } })', 'mongodb')).toMatch(/updateOne/)
  expect(mongoAiObjection('db.a.find({ $where: "sleep(1000)" })')).toMatch(/\$where/)
  expect(redact('db.runCommand({ createUser: "a", pwd: "secret", roles: [] })')).not.toContain('secret')
})

it('writes values by the type of their column', () => {
  expect(mongoLiteral('a"b', 'string')).toBe('"a\\"b"')
  expect(mongoLiteral('5', 'string')).toBe('"5"')
  expect(mongoLiteral('NumberInt(5)', 'string')).toBe('NumberInt(5)')
  expect(mongoLiteral('5', 'double')).toBe('5.0')
  expect(mongoLiteral('2024-02-29 10:00', 'date')).toBe('ISODate("2024-02-29T10:00:00.000Z")')
  expect(mongoLiteral('{"a": [1]}', 'object')).toBe('{"a": [1]}')
  expect(() => mongoLiteral('x', 'int')).toThrow(/not a number/)
  expect(() => mongoLiteral('{"a": ', 'object')).toThrow(/not valid JSON/)
  expect(() => mongoLiteral('yesterday', 'date')).toThrow(/not a date/)
  expect(() => mongoLiteral('2024-02-31x', 'date')).toThrow(/not a date/)
  expect(literal(null, 'text', 'mongodb')).toBe('null')
})

const column = (name: string, type: string, kind: 'text' | 'number' | 'other') => ({ name, type, kind, nullable: true, default: null, primaryKey: name === '_id', generated: false, autoIncrement: false, comment: '' })
const detail: TableDetail = { schema: 'shop', name: 'my orders', kind: 'table', columns: [column('_id', 'objectId', 'other'), column('name', 'string', 'text'), column('n', 'int', 'number')], indexes: [], foreignKeys: [], referencedBy: [], rowKey: ['_id'] }

it('writes the commands for browsing and editing', () => {
  const request = { schema: 'shop', table: 'my orders', filters: [{ column: 'name', op: 'contains' as const, value: 'a.b' }], rawWhere: '{ n: { $gt: 1 } }', sort: { column: 'n', descending: true }, limit: 10, offset: 20 }
  expect(browseMongo(request, detail)).toBe('db.getCollection("my orders").find({ $and: [{ name: { $regex: "a\\\\.b", $options: "i" } }, { n: { $gt: 1 } }] }).sort({ n: -1, _id: 1 }).skip(20).limit(10)')
  expect(() => browseMongo({ ...request, rawWhere: 'n > 1' }, detail)).toThrow(/not valid/)
  const key = { _id: '65a000000000000000000001' }
  expect(changeMongo({ type: 'update', key, set: { n: '6' }, before: { n: '5' } }, detail)).toBe('db.getCollection("my orders").updateOne({ _id: ObjectId("65a000000000000000000001"), n: { $eq: 5 } }, { $set: { n: 6 } })')
  expect(() => changeMongo({ type: 'update', key, set: { _id: 'x' }, before: {} }, detail)).toThrow(/_id/)
})

it('reads MongoDB URLs', () => {
  expect(parseConnectionUrl('mongodb://localhost')).toMatchObject({ engine: 'mongodb', host: 'localhost', port: 27017, database: '', srv: false, options: '' })
  expect(parseConnectionUrl('MONGO_URL="mongodb+srv://me:p%40ss@cluster0.abc.mongodb.net/shop?retryWrites=true&w=majority"')).toMatchObject({
    host: 'cluster0.abc.mongodb.net', user: 'me', password: 'p@ss', database: 'shop', srv: true, options: 'retryWrites=true&w=majority', tls: { mode: 'verify' },
  })
  expect(parseConnectionUrl('mongodb://u:p@a:1,b:2/db?replicaSet=rs0&tls=true')).toMatchObject({ host: 'a:1,b:2', database: 'db', options: 'replicaSet=rs0&authSource=db', tls: { mode: 'verify' } })
  expect(parseConnectionUrl('mongodb://u:p/a@s@host:1/')).toMatchObject({ user: 'u', password: 'p/a@s', host: 'host', port: 1 })
  expect(parseConnectionUrl('mongodb://[::1]:5/x')).toMatchObject({ host: '::1', port: 5, user: '' })
})
