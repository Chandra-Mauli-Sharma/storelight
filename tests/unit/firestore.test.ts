import { describe, expect, it } from 'vitest'
import { browseFirestore, changeFirestore, countFirestore, FIRE_KEYS, findFirestore, fireColumn, fireJson, fireText, insertFirestore, fireLine, parseFirestore, structured, toFire, writeOf, type FireValue } from '../../src/shared/firestore'
import { filterQuestion } from '../../src/shared/assistant'
import { privacyObjection } from '../../src/shared/privacy'
import { aiReadObjection, judge, readOnlyObjection, splitStatements } from '../../src/shared/sql'
import { parseConnectionUrl } from '../../src/shared/url'
import type { BrowseRequest, TableDetail } from '../../src/shared/types'

const ROOT = 'projects/p/databases/(default)/documents'
const query = (sql: string) => { const c = parseFirestore(sql); if (c.type !== 'query') throw new Error(c.type); return structured(c.query, ROOT) }
const write = (sql: string) => { const c = parseFirestore(sql); if (c.type !== 'write') throw new Error(c.type); return writeOf(c, ROOT, () => 'NEW') }
const detail: TableDetail = { schema: '(default)', name: 'orders', kind: 'table', indexes: [], foreignKeys: [], referencedBy: [], rowKey: ['__name__', '__update_time__'], columns: [FIRE_KEYS[0]!, fireColumn('total', 'number'), fireColumn('city', 'string'), fireColumn('a.b', 'mixed'), fireColumn('tags', 'array'), fireColumn('at', 'timestamp'), fireColumn('who', 'reference'), FIRE_KEYS[1]!] }
const ask = (more: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema: '(default)', table: 'orders', filters: [], rawWhere: '', sort: null, limit: 10, offset: 0, ...more })

describe('Firestore', () => {
  it('knows what a command does', () => {
    const effect = (sql: string): string => judge(sql, 'firestore').effect
    expect(['db.collection("a").get()', 'db.collection("a").where("x", "==", 1).count().get()', 'db.doc("a/1").get()', 'db.listCollections()', 'db.collectionGroup("b").limit(2).get();'].map(effect)).toEqual(Array(5).fill('read'))
    expect(['db.collection("a").add({})', 'db.doc("a/1").set({ x: 1 })', 'db.doc("a/1").delete()', 'db.batch([db.doc("a/1").delete()])'].map(effect)).toEqual(Array(4).fill('write'))
    expect(['db.collection("a").delete()', 'db.collection("a").get().then(x => x)', 'process.exit()', 'db.collection("a")', 'db.collection("a/b").get()', 'db.batch([db.doc("a/1").get()])'].map(effect)).toEqual(Array(6).fill('unknown'))
    expect(readOnlyObjection('db.doc("a/1").delete()', 'firestore')).toContain('read-only')
    expect(splitStatements('// first\ndb.doc("a/1").get();\ndb.collection("b")\n  .get()', 'firestore').map((s) => s.sql)).toEqual(['db.doc("a/1").get()', 'db.collection("b")\n  .get()'])
    expect(() => parseFirestore('db.collection("a").delete()')).toThrow('one document at a time')
  })

  it('turns a query into what the server takes', () => {
    const { parent, query: q } = query('db.collection("users/1/orders").where("total", ">", 10.5).where("address.city", "in", ["Pune"]).orderBy("total", "desc").limit(5).get()')
    expect(parent).toBe(`${ROOT}/users/1`)
    expect(q).toEqual({
      from: [{ collectionId: 'orders' }], orderBy: [{ field: { fieldPath: 'total' }, direction: 'DESCENDING' }], limit: 5,
      where: { compositeFilter: { op: 'AND', filters: [{ fieldFilter: { field: { fieldPath: 'total' }, op: 'GREATER_THAN', value: { doubleValue: 10.5 } } }, { fieldFilter: { field: { fieldPath: 'address.city' }, op: 'IN', value: { arrayValue: { values: [{ stringValue: 'Pune' }] } } } }] } },
    })
    expect(query('db.collection("a").where("__name__", "==", "x").get()').query.where).toMatchObject({ fieldFilter: { value: { referenceValue: `${ROOT}/a/x` } } })
    expect(query('db.collection("a").where("x", "!=", null).get()').query.where).toMatchObject({ unaryFilter: { op: 'IS_NOT_NULL' } })
    expect(query('db.collection("a").where(Filter.or(Filter.where("x", "==", 1), Filter.where("y", "==", 2))).get()').query.where).toMatchObject({ compositeFilter: { op: 'OR' } })
    expect(query('db.collection("a").orderBy("x").limitToLast(2).get()')).toMatchObject({ reversed: true, query: { orderBy: [{ direction: 'DESCENDING' }] } })
    expect(() => query('db.collection("a").where("x", "like", 1).get()')).toThrow('comparison')
  })

  it('writes documents', () => {
    expect(write('db.doc("a/1").set({ x: 9007199254740993, n: null, big: { deep: [true] } }, { merge: true })')).toEqual({
      update: { name: `${ROOT}/a/1`, fields: { x: { integerValue: '9007199254740993' }, n: { nullValue: null }, big: { mapValue: { fields: { deep: { arrayValue: { values: [{ booleanValue: true }] } } } } } } }, updateMask: { fieldPaths: ['x', 'n', 'big.deep'] },
    })
    expect(write('db.doc("a/1").update({ "address.city": "Goa", old: FieldValue.delete(), n: FieldValue.increment(2) })')).toEqual({
      update: { name: `${ROOT}/a/1`, fields: { address: { mapValue: { fields: { city: { stringValue: 'Goa' } } } } } }, updateMask: { fieldPaths: ['address.city', 'old'] }, updateTransforms: [{ fieldPath: 'n', increment: { integerValue: '2' } }], currentDocument: { exists: true },
    })
    expect(write('db.collection("a").add({ x: 1 })')).toMatchObject({ update: { name: `${ROOT}/a/NEW` }, currentDocument: { exists: false } })
    expect(() => write('db.doc("a/1").set({ x: [[1]] })')).toThrow('list directly in a list')
  })

  it('shows each value in a form that can be written back', () => {
    const values: FireValue[] = [
      { timestampValue: '2026-01-31T09:30:00.123456Z' }, { geoPointValue: { latitude: 18.5, longitude: 73.8 } }, { referenceValue: `${ROOT}/users/1` }, { bytesValue: 'AP8=' }, { doubleValue: 3 }, { doubleValue: 'NaN' }, { integerValue: '12345678901234567' }, { stringValue: 'a"\n' }, { nullValue: null },
    ]
    const map: FireValue = { mapValue: { fields: Object.fromEntries(values.map((v, i) => [`f${i}`, v])) } }
    const line = fireLine(['x', fireJson(map)], ['__name__', 'm'], { ...detail, columns: [...detail.columns, fireColumn('m', 'map')] })
    expect(write(line).update!.fields['m']).toEqual(map)
    expect(values.slice(0, 5).map(fireText)).toEqual(['2026-01-31T09:30:00.123456Z', '18.5, 73.8', 'users/1', '0x00FF', '3'])
  })

  it('writes the commands of the grid', () => {
    expect(browseFirestore(ask({ offset: 20, sort: { column: 'total', descending: true }, filters: [{ column: 'city', op: 'starts with', value: 'Pu' }, { column: 'a.b', op: '=', value: '5' }], rawWhere: 'where("x", "==", 1)' }), detail)).toBe('db.collection("orders").where("city", ">=", "Pu").where("city", "<=", "Pu\\uf8ff").where("`a.b`", "==", 5).where("x", "==", 1).orderBy("total", "desc").offset(20).limit(10).get()')
    expect(countFirestore(ask(), { ...detail, name: '*/items' })).toBe('db.collectionGroup("items").count().get()')
    expect(() => browseFirestore(ask({ rawWhere: 'limit(1)' }), detail)).toThrow('Only where')
    expect(() => browseFirestore(ask({ filters: [{ column: 'city', op: 'contains', value: 'x' }] }), detail)).toThrow('starts with')
    expect(findFirestore(detail, { text: 'Pune', exact: false }, 5)).toBeNull()
    expect(findFirestore(detail, { text: 'Pune', exact: true }, 5)!.columns).toEqual(['__name__', 'city', 'a.b'])
    const key = { __name__: 'o 1', __update_time__: '2026-01-31T09:30:00.123456Z' }
    const update = changeFirestore({ type: 'update', key, set: { total: '5', 'a.b': 'x' }, before: {} }, detail)
    expect(update).toBe('db.collection("orders").doc("o 1").update({ total: 5, "`a.b`": "x" }, { lastUpdateTime: Timestamp("2026-01-31T09:30:00.123456Z") })')
    expect(write(update)).toMatchObject({ update: { fields: { total: { integerValue: '5' }, 'a.b': { stringValue: 'x' } } }, updateMask: { fieldPaths: ['total', '`a.b`'] }, currentDocument: { updateTime: '2026-01-31T09:30:00.123456Z' } })
    expect(changeFirestore({ type: 'delete', key: { ...key, __name__: 'orders/1/items/2' } }, { ...detail, name: '*/items' })).toMatch(/^db\.doc\("orders\/1\/items\/2"\)\.delete\(/)
    expect(() => changeFirestore({ type: 'update', key, set: { __name__: 'y' }, before: {} }, detail)).toThrow('Duplicate the document')
    const lines = [['a', '1'], ['b', null]].map((r) => fireLine(r, ['__name__', 'total'], detail))
    expect(parseFirestore(insertFirestore(lines))).toMatchObject({ type: 'batch', writes: [{ verb: 'create' }, { verb: 'create' }] })
    expect(toFire(({ t: 'null' } as never), ROOT)).toEqual({ nullValue: null })
  })

  it('keeps AI tools to reading, and private names out', () => {
    expect(aiReadObjection('db.collection("a").limit(5).get()', 'firestore')).toBeNull()
    expect(aiReadObjection('db.doc("a/1").delete()', 'firestore')).toContain('not a read')
    const hidden = { tables: ['*/cards'], columns: ['salary'] }
    for (const sql of ['db.collectionGroup("cards").get()', 'db.collection("a/1/cards").get()', 'db.collection("a").where("salary", ">", 1).get()', 'db.collection("a").where("s\\u0061lary", ">", 1).get()', 'db.collection("a").select("`sal\\ary`").get()']) expect(privacyObjection(sql, 'firestore', hidden), sql).not.toBeNull()
    expect(privacyObjection('db.collection("a").get()', 'firestore', hidden)).toBeNull()
    expect(filterQuestion('paid ones', 'orders', 'firestore')).toContain('where("total"')
  })

  it('reads addresses', () => {
    expect(parseConnectionUrl('firestore://my-shop')).toMatchObject({ engine: 'firestore', host: 'firestore.googleapis.com', port: 443, database: '', options: 'project=my-shop' })
    expect(parseConnectionUrl('firestore://127.0.0.1:8080/demo-shop/second')).toMatchObject({ host: '127.0.0.1', port: 8080, database: 'second', options: 'project=demo-shop', tls: { mode: 'disable' } })
    expect(parseConnectionUrl('https://console.firebase.google.com/u/0/project/my-shop/firestore/databases/-default-/data/~2Forders')).toMatchObject({ engine: 'firestore', database: '(default)', options: 'project=my-shop' })
    expect(parseConnectionUrl('https://console.cloud.google.com/firestore/databases/second/data/panel/orders?project=my-shop')).toMatchObject({ database: 'second', options: 'project=my-shop' })
    expect(parseConnectionUrl('firestore://')).toBeNull()
  })
})
