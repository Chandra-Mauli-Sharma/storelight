import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import { createTableSql } from '../../src/shared/ddl'
import { TableGuess } from '../../src/shared/guess'
import { nearSql, onlyMeasure, vectorColumns } from '../../src/shared/nearest'
import { qdrantColumn } from '../../src/shared/qdrant'
import { dropSql } from '../../src/shared/routines'
import type { BrowseRequest, ConnectionProfile, RowChange } from '../../src/shared/types'

const spaces: Workspace[] = []
const open = (more: Partial<ConnectionProfile> = {}, password = 'testkey'): Workspace => {
  const space = new Workspace({
    id: randomUUID(), name: 'test', engine: 'qdrant', host: '127.0.0.1', port: 16333, user: '', database: '', environment: 'development', readOnly: false,
    tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 5000, statementTimeoutMs: 0, ...more,
  }, password ? { password } : {})
  spaces.push(space)
  return space
}
const db = open()
const C = `test ${process.pid}`
const P = `/collections/${encodeURIComponent(C)}`
const U = '11111111-2222-3333-4444-555555555555'
const BIG = '9007199254740993'
const run = async (script: string, on = db, maxRows = 1000) => (await on.run('t', script, { database: 'server', maxRows, manualCommit: false })).outcomes
const one = async (sql: string, on = db, maxRows = 1000) => { const o = (await run(sql, on, maxRows)).at(-1)!; if (o.error) throw new Error(o.error.message); return o.results[0]! }
const objects = ({ columns, rows }: Awaited<ReturnType<typeof one>>) => rows.map((r) => Object.fromEntries(columns.map((c, i) => [c.name, r[i]])))
const ask = (more: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema: 'server', table: C, filters: [], rawWhere: '', sort: null, limit: 2, offset: 0, ...more })
const describeIt = (name = C) => db.describe('server', 'server', name)
const page = async (more: Partial<BrowseRequest> = {}) => db.browse('b', 'server', ask(more), await describeIt())
const ids = async (more: Partial<BrowseRequest>) => (await page({ limit: 10, ...more })).result.rows.map((r) => r[0])
const by = (column: string, op: BrowseRequest['filters'][number]['op'], value = '') => ids({ filters: [{ column, op, value }] })

beforeAll(async () => {
  await one(`PUT ${P}\n{ "vectors": { "size": 3, "distance": "Cosine" } }`)
  await one(`PUT ${P}/points?wait=true\n{ "points": [
    { "id": 1, "vector": [1, 0, 0], "payload": { "city": "Pune", "total": 10.5, "n": ${BIG}, "paid": true, "at": "2026-01-31T10:00:00Z", "in": { "a": [1, null] }, "x.y": 1 } },
    { "id": 2, "vector": [0.9, 0.1, 0], "payload": { "city": "Zoë's warm coat", "total": 3, "tags": ["x"], "n": null, "id": "own" } },
    { "id": 3, "vector": [0, 0, 1], "payload": { "total": "three" } },
    { "id": "${U}", "vector": [0, 1, 0], "payload": { "city": "Goa", "total": 20, "at": "2026-02-01" } }
  ] }`)
})
afterAll(async () => {
  await run(`DELETE ${P}`)
  await Promise.all(spaces.map((s) => s.close()))
})

describe('Qdrant', () => {
  it('connects and looks around', async () => {
    expect(await db.connect()).toMatchObject({ flavor: 'Qdrant', databases: ['server'] })
    expect((await db.catalog('server', (s) => s.listObjects('server'))).find((o) => o.name === C)!.rowEstimate).toBe(4)
    const { columns, rowKey } = await describeIt()
    expect(rowKey).toEqual(['id'])
    expect(Object.fromEntries(columns.map((c) => [c.name, c.type]))).toMatchObject({ id: 'id', city: 'string', total: 'mixed', n: 'integer', paid: 'boolean', at: 'date', in: 'object', tags: 'array', 'payload.id': 'string', vector: 'vector(3)' })
    expect([columns[0]!.name, columns.at(-1)!.name]).toEqual(['id', 'vector'])
    expect((await db.catalog('server', (s) => s.columnNames('server')))[C]).toContain('city')
    expect(await db.catalog('server', (s) => s.definition('server', { name: C, kind: 'table' }))).toContain('"distance": "Cosine"')
    await expect(describeIt('nothing')).rejects.toThrow('no longer exists')
    await expect(open({}, 'wrong').connect()).rejects.toMatchObject({ info: { code: 'AUTHENTICATION_FAILED' } })
    await expect(open({}, '').connect()).rejects.toMatchObject({ info: { code: 'AUTHENTICATION_FAILED' } })
  })

  it('browses, filters, sorts and counts', async () => {
    const first = await page()
    expect([first.hasMore, first.result.rows.map((r) => r[0])]).toEqual([true, ['1', '2']])
    const second = await page({ offset: 2 })
    expect([second.hasMore, second.result.rows.map((r) => r[0])]).toEqual([false, ['3', U]])
    expect((await page({ offset: 4 })).result.rows).toEqual([])
    const { result } = await page({ filters: [{ column: 'id', op: '=', value: '1' }] })
    expect(objects(result)[0]).toMatchObject({ id: '1', city: 'Pune', total: '10.5', n: BIG, paid: 'true', in: '{"a":[1,null]}', 'x.y': '1', 'payload.id': null })
    expect(await by('city', 'contains', 'WARM')).toEqual(['2'])
    await expect(by('city', 'starts with', 'pu')).rejects.toThrow('whole words')
    expect(await by('city', '=', "Zoë's warm coat")).toEqual(['2'])
    expect(await by('city', 'in', 'Pune, Goa')).toEqual(['1', U])
    expect(await by('city', '!=', 'Pune')).toEqual(['2', '3', U])
    expect(await by('total', '=', '3')).toEqual(['2'])
    expect(await by('total', '=', '10.5')).toEqual(['1'])
    expect(await by('total', '=', 'three')).toEqual(['3'])
    expect(await by('total', '>=', '10.5')).toEqual(['1', U])
    expect(await by('n', '=', BIG)).toEqual(['1'])
    expect(await by('n', 'is null')).toEqual(['2', '3', U])
    expect(await by('n', 'is not null')).toEqual(['1'])
    expect(await by('paid', '=', 'true')).toEqual(['1'])
    expect(await by('at', '>', '2026-01-31T12:00:00Z')).toEqual([U])
    expect(await by('x.y', '=', '1')).toEqual(['1'])
    expect(await by('payload.id', '=', 'own')).toEqual(['2'])
    expect(await by('id', 'in', `3, ${U}`)).toEqual(['3', U])
    expect(await by('id', '!=', '1')).toEqual(['2', '3', U])
    await expect(by('id', '=', 'abc')).rejects.toThrow('not an id')
    expect(await ids({ rawWhere: '{ "must": [{ "key": "in.a[]", "match": { "value": 1 } }] }' })).toEqual(['1'])
    expect(await db.count('b', 'server', ask(), await describeIt())).toBe('4')
    expect(await db.count('b', 'server', ask({ filters: [{ column: 'city', op: 'is not null', value: '' }] }), await describeIt())).toBe('3')
    await expect(ids({ sort: { column: 'total', descending: true } })).rejects.toThrow('have an index')
    await one(`PUT ${P}/index?wait=true\n{ "field_name": "total", "field_schema": "float" }`)
    expect(await ids({ sort: { column: 'total', descending: true } })).toEqual([U, '1', '2'])
    expect(await ids({ sort: { column: 'total', descending: true }, offset: 1, limit: 1 })).toEqual(['1'])
    expect((await describeIt()).indexes).toMatchObject([{ name: 'total', columns: ['total'], method: 'float' }])
    expect(await db.catalog('server', (s) => s.definition('server', { name: C, kind: 'table' }))).toContain('"field_name": "total"')
  })

  it('finds a value in all fields', async () => {
    const found = await db.find('f', 'server', await describeIt(), { text: 'warm', exact: false })
    expect(found).toMatchObject([{ column: 'city', rows: 1 }])
  })

  it('runs requests', async () => {
    expect((await one('GET /collections')).rows.flat()).toContain(C)
    expect(objects(await one(`POST ${P}/points/query\n{ "query": 1, "limit": 2, "with_payload": true }`))[0]).toMatchObject({ id: '2', city: "Zoë's warm coat" })
    expect(objects(await one(`GET ${P}/points/3`))[0]).toMatchObject({ id: '3', total: 'three', vector: '[0.0,0.0,1.0]' })
    expect(objects(await one(`POST ${P}/points/query/batch\n{ "searches": [{ "query": 1, "limit": 1 }, { "query": 3, "limit": 1 }] }`))).toHaveLength(2)
    expect(objects(await one(`POST ${P}/points/count\n{ "exact": true }`))).toEqual([{ count: '4' }])
    await one(`PUT ${P}/index?wait=true\n{ "field_name": "city", "field_schema": "keyword" }`)
    expect((await one(`POST ${P}/facet\n{ "key": "city" }`)).columns.map((c) => c.name)).toEqual(['value', 'count'])
    expect(objects(await one(`POST ${P}/points/query/groups\n{ "query": [1, 0, 0], "group_by": "city", "limit": 5, "group_size": 1 }`))[0]).toMatchObject({ group: 'Pune', id: '1' })
    const bad = (await run(`POST ${P}/points/scroll\n{ "limit": "x" }`))[0]!.error!
    expect(bad.message).not.toContain('{')
    expect((await run('POST /collections/nothing/points/scroll\n{}'))[0]!.error!.message).toMatch(/does not exist\.$/)
    expect((await run('GET /collections x'))[0]!.error!.position).toBeDefined()
    expect((await run('SELECT 1'))[0]!.error!.message).toContain('Start with a request')
  })

  it('edits points', async () => {
    const detail = await describeIt()
    const change: RowChange = { type: 'update', key: { id: '2' }, set: { city: 'Agra', paid: 'false', n: '12345678901234567', vector: '[0, 1, 0]' }, before: {} }
    await db.applyChanges('e', 'server', [change], detail)
    expect(objects(await one(`GET ${P}/points/2`))[0]).toMatchObject({ city: 'Agra', paid: 'false', tags: '["x"]', total: '3', n: '12345678901234567', 'payload.id': 'own', vector: '[0.0,1.0,0.0]' })
    await db.applyChanges('e', 'server', [{ type: 'update', key: { id: '2' }, set: { city: null }, before: {} }], detail)
    expect(await by('city', 'is null')).toEqual(['2', '3'])
    await expect(db.applyChanges('e', 'server', [{ type: 'update', key: { id: '99' }, set: { city: 'x' }, before: {} }], detail)).rejects.toThrow('99')
    await expect((async () => db.applyChanges('e', 'server', [{ type: 'update', key: { id: '2' }, set: { id: '5' }, before: {} }], detail))()).rejects.toThrow('cannot change')
    await expect((async () => db.applyChanges('e', 'server', [{ type: 'insert', values: { id: '5', city: 'Delhi' } }], detail))()).rejects.toThrow('needs a vector')
    await db.applyChanges('e', 'server', [{ type: 'insert', values: { id: '5', city: 'Delhi', vector: '[1, 1, 1]' } }, { type: 'insert', values: { city: 'Delhi', vector: '[1, 1, 0]' } }], detail)
    await expect(db.applyChanges('e', 'server', [{ type: 'insert', values: { id: '5', city: 'other', vector: '[1, 1, 1]' } }], detail)).rejects.toThrow('already a point with the id 5')
    const made = await by('city', '=', 'Delhi')
    expect(made).toHaveLength(2)
    await db.applyChanges('e', 'server', made.map((id): RowChange => ({ type: 'delete', key: { id: id as string } })), detail)
    expect(await by('city', '=', 'Delhi')).toEqual([])
  })

  it('finds points that mean the same', async () => {
    const detail = await describeIt()
    const [column] = vectorColumns(detail.columns, 'qdrant')
    expect([column, onlyMeasure(detail, column!, 'qdrant')]).toEqual([{ name: 'vector', type: 'vector(3)', size: 3 }, 'cosine'])
    const near = objects(await one(nearSql(detail, column!, { vector: [0, 0.1, 1] }, 'cosine', ask(), 2, 'qdrant')))
    expect(near[0]).toMatchObject({ id: '3' })
    expect(Object.keys(near[0]!).slice(0, 2)).toEqual(['id', 'score'])
    expect(objects(await one(nearSql(detail, column!, { row: { id: U } }, 'cosine', ask({ filters: [{ column: 'city', op: 'is not null', value: '' }] }), 5, 'qdrant'))).map((r) => r['id'])).toEqual(['1'])
  })

  it('works with named and sparse vectors', async () => {
    const name = `${C} named`
    const path = `/collections/${encodeURIComponent(name)}`
    await one(`PUT ${path}\n{ "vectors": { "text": { "size": 2, "distance": "Dot" }, "image": { "size": 1, "distance": "Euclid" } }, "sparse_vectors": { "words": {} } }`)
    const detail = await describeIt(name)
    expect(detail.columns.map((c) => c.type)).toEqual(['id', 'vector(1)', 'vector(2)', 'sparse vector'])
    await db.applyChanges('e', 'server', [{ type: 'insert', values: { id: '1', name: 'a', 'vector.text': '[1, 2]', 'vector.words': '{ "indices": [1, 7], "values": [0.5, 1] }' } }, { type: 'insert', values: { id: '2', name: 'b' } }], detail)
    await db.applyChanges('e', 'server', [{ type: 'update', key: { id: '2' }, set: { 'vector.text': '[2, 2]' }, before: {} }], detail)
    const { result } = await db.browse('b', 'server', ask({ table: name, limit: 10 }), detail)
    expect(objects(result)).toMatchObject([{ 'vector.text': '[1.0,2.0]', 'vector.image': null, 'vector.words': '{"indices":[1,7],"values":[0.5,1.0]}' }, { name: 'b', 'vector.text': '[2.0,2.0]' }])
    const text = vectorColumns(detail.columns, 'qdrant').find((c) => c.name === 'vector.text')!
    expect(onlyMeasure(detail, text, 'qdrant')).toBe('product')
    expect(objects(await one(nearSql(detail, text, { row: { id: '1' } }, 'product', ask({ table: name }), 5, 'qdrant')))).toMatchObject([{ id: '2', score: '6.0' }])
    await one(`DELETE ${path}`)
  })

  it('imports into a new collection and exports all of it', async () => {
    const table = `${C}_many`
    const names = ['id', 'n', 'at', 'words', 'vector']
    const guess = new TableGuess(names, 'qdrant')
    guess.add([['1', '1', '2026-01-01', 'a', '[0.5, 1]']])
    const draft = guess.draft(table)
    expect(draft.columns.map((c) => c.type)).toEqual(['integer', 'integer', 'date', 'string', 'vector(2)'])
    await db.applySchema('server', createTableSql('server', draft, 'qdrant'))
    const detail = { ...(await describeIt(table)), columns: draft.columns.map((c) => qdrantColumn(c.name, c.type)) }
    const rows = Array.from({ length: 2500 }, (_, i) => [String(i), String(i), '2026-01-01', i % 2 ? null : 'word', `[${i}, 1]`])
    expect(await db.importRows('server', detail, names, (async function* () { yield rows })(), new AbortController().signal, () => {})).toBe(2500)
    await one(`PUT /collections/${encodeURIComponent(table)}/points?wait=true\n{ "points": [{ "id": 9999, "vector": [1, 1], "payload": { "late": 1 } }] }`)
    let seen = 0
    let shown: string[] = []
    const all = `POST /collections/${encodeURIComponent(table)}/points/scroll\n{ "with_payload": true, "with_vector": true }`
    await db.catalog('server', (s) => s.stream(all, { columns: async (c) => { shown = c.map((x) => x.name) }, rows: async (r) => { seen += r.length; expect(r[0]!.at(-1)).toMatch(/^\[/) } }, new AbortController().signal))
    expect([seen, shown]).toEqual([2501, ['id', 'n', 'at', 'words', 'late', 'vector']])
    await expect(db.importRows('server', detail, names, (async function* () { yield [['8000', '1', null, null, '[1, 1]'], ['7', '2', null, null, '[1, 1]']] })(), new AbortController().signal, () => {})).rejects.toThrow('already a point with the id 7')
    expect((await db.browse('b', 'server', ask({ table, offset: 2000, limit: 1 }), detail)).result.rows[0]![0]).toBe('2000')
    await db.applySchema('server', [dropSql('qdrant', 'server', { name: table, kind: 'table' })])
    expect((await db.catalog('server', (s) => s.listObjects('server'))).map((o) => o.name)).not.toContain(table)
  })

  it('only reads when it is told to', async () => {
    const reader = open({ readOnly: true })
    expect((await one(`POST ${P}/points/scroll\n{}`, reader)).rows.length).toBeGreaterThan(0)
    await expect(run(`DELETE ${P}`, reader)).rejects.toMatchObject({ info: { code: 'READ_ONLY' } })
    await expect(run(`POST ${P}/points/delete\n{ "filter": {} }`, reader)).rejects.toMatchObject({ info: { code: 'READ_ONLY' } })
  })
})
