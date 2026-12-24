import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import { formatter } from '../../src/shared/export'
import { createTableSql } from '../../src/shared/ddl'
import { TableGuess } from '../../src/shared/guess'
import type { BrowseRequest, Cell, ConnectionProfile, ResultColumn, RowChange } from '../../src/shared/types'

const profile = (port: number, extra: Partial<ConnectionProfile> = {}): ConnectionProfile => ({
  id: 'x', name: 'test', engine: 'elastic', host: '127.0.0.1', port, user: port === 19200 ? 'elastic' : '', database: '', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' },
  connectTimeoutMs: 4000, statementTimeoutMs: 0, ...extra,
})
const browse = (table: string, extra: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema: 'c', table, filters: [], rawWhere: '', sort: null, limit: 50, offset: 0, ...extra })

const PEOPLE = `PUT /t-people
{ "settings": { "number_of_replicas": 0 }, "mappings": { "properties": { "name": { "type": "text", "fields": { "keyword": { "type": "keyword" } } }, "bio": { "type": "text" }, "city": { "type": "keyword" }, "age": { "type": "integer" }, "big": { "type": "long" }, "price": { "type": "double" }, "joined": { "type": "date" }, "ok": { "type": "boolean" }, "ip": { "type": "ip" }, "tags": { "type": "keyword" }, "address": { "properties": { "street": { "type": "text" }, "pin": { "type": "integer" } } } } } }

POST /t-people/_bulk?refresh=true
{ "create": { "_id": "1" } }
{ "name": "Asha Rao", "bio": "Likes tea", "city": "Pune", "age": 31, "big": 9007199254740993, "price": 12.50, "joined": "2024-02-29T10:00:00Z", "ok": true, "ip": "10.0.0.1", "tags": ["a", "b"], "address": { "street": "MG Road", "pin": 411001 } }
{ "create": { "_id": "2" } }
{ "name": "Ravi", "bio": "Likes coffee", "city": "Delhi", "age": 45, "big": 5, "price": 3, "joined": "2023-01-01", "ok": false }
{ "create": { "_id": "3/x" } }
{ "name": "Asha Devi", "city": "Pune", "age": null }`

describe.each([['Elasticsearch', 19200], ['OpenSearch', 19201]] as const)('%s', (flavor, port) => {
  let ws: Workspace
  const run = async (sql: string) => {
    const report = await ws.run('tab', sql, { database: '', maxRows: 1000, manualCommit: false })
    const bad = report.outcomes.find((o) => o.error)
    if (bad) throw Object.assign(new Error(bad.error!.message), { info: bad.error })
    return report.outcomes.at(-1)!.results
  }
  const one = async (sql: string) => (await run(sql))[0]!
  const objects = ({ columns, rows }: { columns: ResultColumn[]; rows: Cell[][] }) => rows.map((r) => Object.fromEntries(columns.map((c, i) => [c.name, r[i]])))
  const open = async (table: string, extra: Partial<BrowseRequest> = {}) => {
    const detail = await ws.describe('', 'c', table)
    const page = await ws.browse('t', '', browse(table, extra), detail)
    return { detail, page, rows: objects(page.result) }
  }
  const ids = async (extra: Partial<BrowseRequest>): Promise<Cell[]> => (await open('t-people', extra)).rows.map((r) => r['_id']!).toSorted()
  const save = async (table: string, changes: RowChange[]) => ws.applyChanges('t', '', changes, await ws.describe('', 'c', table))
  const clean = () => run(['t-people', 't-copy', 't-many', 't-new', 't-export'].map((n) => `DELETE /${n}?ignore_unavailable=true`).join('\n'))

  beforeAll(async () => {
    ws = new Workspace(profile(port), { password: port === 19200 ? 'testpw' : '' })
    await clean()
    await run(PEOPLE)
  })
  afterAll(async () => { await clean(); await ws.close() })

  it('says what it is connected to', async () => {
    expect(await ws.connect()).toMatchObject({ flavor, version: expect.stringMatching(/^\d+\./), encrypted: false, atomic: false, databases: [expect.any(String)] })
  })
  if (port === 19200) it('says what is wrong with a password or an address', async () => {
    const wrong = new Workspace(profile(port), { password: 'no' })
    await expect(wrong.connect()).rejects.toThrow('did not accept this user name and password')
    await wrong.close()
    const key = new Workspace(profile(port, { user: '' }), { password: Buffer.from('a:b').toString('base64') })
    await expect(key.connect()).rejects.toThrow('did not accept')
    await key.close()
  })

  it('lists and describes indices and aliases', async () => {
    await run('POST /_aliases\n{ "actions": [{ "add": { "index": "t-people", "alias": "t-everyone" } }] }')
    const all = await ws.catalog('', (s) => s.listObjects('c'))
    expect(all).toContainEqual(expect.objectContaining({ name: 't-people', kind: 'table', rowEstimate: 3 }))
    expect(all).toContainEqual(expect.objectContaining({ name: 't-everyone', kind: 'view' }))
    const { detail } = await open('t-people')
    expect(Object.fromEntries(detail.columns.map((c) => [c.name, c.type]))).toMatchObject({ _id: '_id', name: 'text, keyword', bio: 'text', age: 'integer', address: 'object' })
    expect(detail).toMatchObject({ kind: 'table', rowKey: ['_id'] })
    expect((await open('t-everyone')).detail).toMatchObject({ kind: 'view', rowKey: [] })
    expect((await ws.catalog('', (s) => s.columnNames('c')))['t-people']).toContain('address.pin')
    const script = await ws.catalog('', (s) => s.definition('c', { name: 't-people', kind: 'table' }))
    expect(script).toMatch(/^PUT \/t-people\n/)
    // What it gives makes the same index again.
    await run(script.replace('/t-people', '/t-copy').replace(/,?\s*"aliases": \{[\s\S]*?\}\s*\}/, ''))
    const copy = await ws.describe('', 'c', 't-copy')
    expect(copy.columns.map((c) => [c.name, c.type])).toEqual(detail.columns.map((c) => [c.name, c.type]))
    expect(await ws.catalog('', (s) => s.definition('c', { name: 't-everyone', kind: 'view' }))).toContain('"alias": "t-everyone"')
    await expect(ws.describe('', 'c', 't-none')).rejects.toThrow('t-none no longer exists.')
  })

  it('shows every value as it is stored', async () => {
    const { rows } = await open('t-people')
    expect(rows.find((r) => r['_id'] === '1')).toMatchObject({ name: 'Asha Rao', big: '9007199254740993', price: '12.50', ok: 'true', tags: '["a","b"]', address: '{"street":"MG Road","pin":411001}' })
    expect(rows.find((r) => r['_id'] === '3/x')).toMatchObject({ age: null, bio: null })
  })

  it('filters, sorts and pages', async () => {
    const by = (column: string, op: BrowseRequest['filters'][0]['op'], value = '') => ids({ filters: [{ column, op, value }] })
    expect(await by('name', '=', 'Asha Rao')).toEqual(['1'])
    expect(await by('name', 'contains', 'sha')).toEqual(['1', '3/x'])
    expect(await by('name', 'starts with', 'ash')).toEqual(['1', '3/x'])
    expect(await by('bio', 'contains', 'likes co')).toEqual(['2'])
    expect(await by('city', '!=', 'Pune')).toEqual(['2'])
    expect(await by('city', 'in', 'Pune, Delhi')).toEqual(['1', '2', '3/x'])
    expect(await by('age', '>=', '45')).toEqual(['2'])
    expect(await by('age', 'is null')).toEqual(['3/x'])
    expect(await by('address', 'is not null')).toEqual(['1'])
    expect(await by('joined', '>', '2024-01-01')).toEqual(['1'])
    expect(await by('ok', '=', 'false')).toEqual(['2'])
    expect(await by('big', '=', '9007199254740993')).toEqual(['1'])
    expect(await by('_id', '=', '3/x')).toEqual(['3/x'])
    expect(await by('tags', '=', 'b')).toEqual(['1'])
    expect(await ids({ rawWhere: '{ "match": { "address.street": "road" } }' })).toEqual(['1'])
    expect(await ids({ rawWhere: 'city:Pune AND age:[30 TO 40]' })).toEqual(['1'])
    expect((await open('t-people', { sort: { column: 'name', descending: true } })).rows.map((r) => r['name'])).toEqual(['Ravi', 'Asha Rao', 'Asha Devi'])
    await expect(open('t-people', { sort: { column: 'bio', descending: true } })).rejects.toThrow('split into words')
    const { page } = await open('t-people', { sort: { column: 'name', descending: false }, limit: 1, offset: 1 })
    expect(page).toMatchObject({ hasMore: true })
    expect(objects(page.result)).toMatchObject([{ name: 'Asha Rao' }])
    const detail = await ws.describe('', 'c', 't-people')
    expect(await ws.count('t', '', browse('t-people', { filters: [{ column: 'city', op: '=', value: 'Pune' }] }), detail)).toBe('2')
    await expect(open('t-people', { rawWhere: '{ "nope": 1 }' })).rejects.toThrow(/nope|START_OBJECT|query/)
  })

  it('finds a value and says in which field', async () => {
    const detail = await ws.describe('', 'c', 't-people')
    expect(await ws.find('f', '', detail, { text: 'pune', exact: false })).toMatchObject([{ column: 'city', rows: 2, more: false, samples: ['Pune'] }])
    expect(await ws.find('f', '', detail, { text: '45', exact: true })).toMatchObject([{ column: 'age', rows: 1 }])
    expect(await ws.find('f', '', detail, { text: 'nowhere', exact: false })).toEqual([])
  })

  it('summarizes a field', async () => {
    const detail = await ws.describe('', 'c', 't-people')
    expect(await ws.summarizeColumn('s', '', browse('t-people'), detail, 'city')).toEqual({ total: 3, empty: 0, different: 2, low: null, high: null, average: null, top: [{ value: 'Pune', count: 2 }, { value: 'Delhi', count: 1 }], exact: true })
    expect(await ws.summarizeColumn('s', '', browse('t-people'), detail, 'age')).toMatchObject({ total: 3, empty: 1, different: 2, low: '31', high: '45', average: '38' })
    expect(await ws.summarizeColumn('s', '', browse('t-people'), detail, 'joined')).toMatchObject({ low: '2023-01-01T00:00:00.000Z' })
    expect(() => ws.summarizeColumn('s', '', browse('t-people'), detail, 'bio')).toThrow('split into words')
  })

  it('changes, adds and deletes documents', async () => {
    await save('t-people', [{ type: 'insert', values: { _id: 'new', name: 'Mira', age: '20', tags: '["x"]', big: '9007199254740995', address: '{"pin": 1}' } }, { type: 'insert', values: { name: 'Nobody' } }])
    let { rows } = await open('t-people')
    expect(rows).toHaveLength(5)
    expect(rows.find((r) => r['_id'] === 'new')).toMatchObject({ big: '9007199254740995', tags: '["x"]', address: '{"pin":1}' })
    await save('t-people', [
      { type: 'update', key: { _id: 'new' }, before: { age: '20', big: '9007199254740995', address: '{"pin":1}', city: null }, set: { age: '21', big: '9007199254740997', address: '{"pin":2}', city: 'Goa' } },
      { type: 'update', key: { _id: '3/x' }, before: { age: null }, set: { age: '9' } },
      { type: 'delete', key: { _id: rows.find((r) => r['name'] === 'Nobody')!['_id'] as string } },
    ])
    ;({ rows } = await open('t-people'))
    expect(rows).toHaveLength(4)
    expect(rows.find((r) => r['_id'] === 'new')).toMatchObject({ age: '21', big: '9007199254740997', address: '{"pin":2}', city: 'Goa' })
    expect(rows.find((r) => r['_id'] === '3/x')).toMatchObject({ age: '9' })
    // Someone else was faster.
    await expect(save('t-people', [{ type: 'update', key: { _id: 'new' }, before: { age: '20' }, set: { age: '50' } }])).rejects.toThrow('changed or deleted by someone else')
    await expect(save('t-people', [{ type: 'update', key: { _id: 'new' }, before: { city: 'Goa' }, set: { city: 'X' } }, { type: 'update', key: { _id: 'gone' }, before: {}, set: { age: '1' } }])).rejects.toThrow()
    await expect(save('t-people', [{ type: 'insert', values: { _id: 'new' } }])).rejects.toThrow('already a document with this _id')
    await expect(save('t-people', [{ type: 'update', key: { _id: 'new' }, before: {}, set: { age: 'old' } }])).rejects.toThrow('"old" is not a number')
    await save('t-people', [{ type: 'delete', key: { _id: 'new' } }, { type: 'update', key: { _id: '3/x' }, before: { age: '9' }, set: { age: null } }])
  })

  it('runs requests and SQL', async () => {
    expect(objects(await one('SELECT city, COUNT(*) AS n FROM "t-people" GROUP BY city ORDER BY city'.replaceAll('"', port === 19200 ? '"' : '`')))).toMatchObject([{ city: 'Delhi', n: '1' }, { city: 'Pune', n: '2' }])
    const [buckets] = await run('# How many in each city\nGET /t-people/_search\n{ "size": 0, "aggs": { "city": { "terms": { "field": "city" }, "aggs": { "oldest": { "max": { "field": "age" } } } } } }')
    expect(objects(buckets!)).toEqual([{ city: 'Pune', oldest: '31', count: '2' }, { city: 'Delhi', oldest: '45', count: '1' }])
    const both = await run('GET /t-people/_search\n{ "query": { "ids": { "values": ["1"] } }, "aggs": { "n": { "value_count": { "field": "city" } } } }')
    expect(both.map(objects)).toMatchObject([[{ n: '1' }], [{ _id: '1' }]])
    expect(objects(await one('GET /t-people/_count'))).toEqual([{ count: '3' }])
    expect(objects(await one('GET /t-people/_doc/3%2Fx'))).toMatchObject([{ _id: '3/x', name: 'Asha Devi' }])
    expect(objects(await one('GET /_cat/indices/t-people?h=index,docs.count'))).toEqual([{ index: 't-people', 'docs.count': '3' }])
    expect((await one('GET /t-people/_mapping')).columns).toMatchObject([{ name: 'answer', kind: 'json' }])
    expect((await one('POST /t-people/_update_by_query?refresh=true\n{ "query": { "term": { "city": "Delhi" } }, "script": { "source": "ctx._source.ok = true" } }')).affected).toBe(1)
    await expect(run('GET /t-none/_search')).rejects.toThrow('t-none')
    await expect(run('GET /t-people/_search\n{ "query": }')).rejects.toThrow('This is not valid JSON')
    await expect(run('hello')).rejects.toThrow('Start with a request')
    await expect(run('POST /t-people/_bulk\n{ "create": { "_id": "1" } }\n{ "city": "x" }\n{ "delete": { "_id": "none" } }')).rejects.toThrow(/1 of 2 were refused\. There is already/)
  })
  if (port === 19200) it('runs ES|QL, and points at a mistake', async () => {
    expect(objects(await one('FROM t-people | STATS n = COUNT(*) BY city | SORT city'))).toEqual([{ n: '1', city: 'Delhi' }, { n: '2', city: 'Pune' }])
    await expect(run('SELECT\n  nothing FROM "t-people"')).rejects.toMatchObject({ info: { position: 9 } })
  })

  it('exports every document, and imports them again', async () => {
    await run(`POST /t-many/_bulk?refresh=true\n${Array.from({ length: 12_500 }, (_, i) => `{"create":{"_id":"${i}"}}\n{"n":${i},"w":"word ${i % 7}","l":[${i}]}`).join('\n')}`)
    const rows: Cell[][] = []
    let columns: ResultColumn[] = []
    await ws.export('', 'GET /t-many/_search\n{ "query": { "match_all": {} } }', { columns: (c) => { columns = c }, rows: async (r) => { rows.push(...r) } }, new AbortController().signal)
    expect(columns.map((c) => c.name)).toEqual(['_id', 'l', 'n', 'w'])
    expect(rows).toHaveLength(12_500)
    expect(new Set(rows.map((r) => r[0])).size).toBe(12_500)
    const script = formatter('sql', 'elastic', { schema: 'c', name: 't-export' })
    await run(script.open(columns) + script.rows(rows.slice(0, 250)) + script.close())
    await run('POST /t-export/_refresh')
    expect(objects(await one('GET /t-export/_count'))).toEqual([{ count: '250' }])

    const data = [['1', '2024-01-02', '1.5', 'true', 'Pune', '[1,2]', '{"a":1}'], ['2', null, '2', 'false', 'Delhi', '[]', '{"a":2}']]
    const names = ['no', 'day', 'price', 'ok', 'city', 'list', 'more']
    const guess = new TableGuess(names, 'elastic')
    guess.add(data)
    await ws.applySchema('', createTableSql('c', guess.draft('t-new'), 'elastic'))
    const detail = await ws.describe('', 'c', 't-new')
    expect(Object.fromEntries(detail.columns.map((c) => [c.name, c.type]))).toEqual({ _id: '_id', no: 'long', day: 'date', price: 'double', ok: 'boolean', city: 'text, keyword', list: 'keyword', more: 'object' })
    const batches = async function* () { yield data }
    expect(await ws.importRows('', detail, names, batches(), new AbortController().signal, () => {})).toBe(2)
    expect((await open('t-new', { sort: { column: 'no', descending: false } })).rows).toMatchObject([{ no: '1', price: '1.5', list: '[1,2]', more: '{"a":1}' }, { day: null }])
    const bad = async function* () { yield [['3', '2024-01-01', '1', 'true', 'x', '1', '{"a":1}'], ['4', 'never', '1', 'true', 'x', '1', '{"a":1}']] }
    await expect(ws.importRows('', detail, names, bad(), new AbortController().signal, () => {})).rejects.toThrow(/^1 documents were imported\./)
  })

  it('stops a request', async () => {
    const slow = ws.run('slow', 'GET /t-many/_search\n{ "query": { "script": { "script": "long s = 0; for (int i = 0; i < 900000; i++) { s += i % 7 } return s > 0" } } }', { database: '', maxRows: 10, manualCommit: false })
    await new Promise((r) => setTimeout(r, 300))
    await ws.cancel('slow')
    expect((await slow).outcomes[0]!.error).toMatchObject({ code: 'CANCELLED' })
    expect(objects(await one('GET /t-people/_count'))).toEqual([{ count: '3' }])
  })

  it('refuses changes on a read-only connection', async () => {
    const only = new Workspace(profile(port, { readOnly: true }), { password: 'testpw' })
    await expect(only.run('r', 'DELETE /t-people', { database: '', maxRows: 1, manualCommit: false })).rejects.toThrow('read-only')
    await expect(only.run('r', 'POST /t-people/_doc\n{}', { database: '', maxRows: 1, manualCommit: false })).rejects.toThrow('read-only')
    expect((await only.run('r', 'POST /t-people/_search\n{ "size": 1 }', { database: '', maxRows: 1, manualCommit: false })).outcomes[0]!.error).toBeUndefined()
    await only.close()
  })
})
