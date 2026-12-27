import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import { couchColumn } from '../../src/shared/couch'
import { createTableSql } from '../../src/shared/ddl'
import { TableGuess } from '../../src/shared/guess'
import { dropSql } from '../../src/shared/routines'
import type { BrowseRequest, ConnectionProfile, RowChange } from '../../src/shared/types'

const spaces: Workspace[] = []
const open = (more: Partial<ConnectionProfile> = {}, password = 'testpw'): Workspace => {
  const space = new Workspace({
    id: randomUUID(), name: 'test', engine: 'couch', host: '127.0.0.1', port: 15984, user: 'root', database: '', environment: 'development', readOnly: false,
    tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 5000, statementTimeoutMs: 0, ...more,
  }, password ? { password } : {})
  spaces.push(space)
  return space
}
const db = open()
const D = `test_${process.pid}`
const run = async (script: string, on = db, maxRows = 1000) => (await on.run('t', script, { database: 'server', maxRows, manualCommit: false })).outcomes
const one = async (sql: string, on = db, maxRows = 1000) => { const o = (await run(sql, on, maxRows)).at(-1)!; if (o.error) throw new Error(o.error.message); return o.results[0]! }
const ask = (more: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema: 'server', table: D, filters: [], rawWhere: '', sort: null, limit: 2, offset: 0, ...more })
const describeIt = () => db.describe('server', 'server', D)
const page = async (more: Partial<BrowseRequest> = {}) => db.browse('b', 'server', ask(more), await describeIt())
const ids = async (more: Partial<BrowseRequest>) => (await page({ limit: 10, ...more })).result.rows.map((r) => r[0])

beforeAll(async () => {
  await one('PUT /_users').catch(() => {})
  await one(`PUT /${D}`)
  await one(`POST /${D}/_bulk_docs\n{ "docs": [
    { "_id": "a1", "city": "Pune", "total": 10.50, "n": 9007199254740993, "paid": true, "at": "2026-01-31T10:00:00Z", "in": { "a": [1, null] }, "x.y": 1 },
    { "_id": "a 2/b", "city": "Zoë's 100% (x)", "total": 3, "tags": ["x"], "n": null },
    { "_id": "a3", "total": "three" }
  ] }`)
  await one(`PUT /${D}/_design/shop\n{ "views": { "cities": { "map": "function (doc) { if (doc.city) emit(doc.city, doc.total) }", "reduce": "_count" } } }`)
})
afterAll(async () => {
  await run(`DELETE /${D}`)
  await Promise.all(spaces.map((s) => s.close()))
})

describe('CouchDB', () => {
  it('connects and looks around', async () => {
    expect(await db.connect()).toMatchObject({ flavor: 'CouchDB', databases: ['server'] })
    const mine = (await db.catalog('server', (s) => s.listObjects('server'))).find((o) => o.name === D)!
    expect(mine.rowEstimate).toBe(4)
    const { columns } = await describeIt()
    expect(Object.fromEntries(columns.map((c) => [c.name, c.type]))).toMatchObject({ _id: 'string', _rev: 'string', city: 'string', total: 'mixed', n: 'number', paid: 'boolean', at: 'date', in: 'object', tags: 'array' })
    expect((await db.catalog('server', (s) => s.columnNames('server')))[D]).toContain('city')
    expect(await db.catalog('server', (s) => s.definition('server', { name: D, kind: 'table' }))).toContain(`PUT /${D}/_design/shop`)
    await expect(db.describe('server', 'server', 'nothing')).rejects.toThrow('no longer exists')
    await expect(open({}, 'wrong').connect()).rejects.toMatchObject({ info: { code: 'AUTHENTICATION_FAILED' } })
    await expect(open({ user: '' }, '').connect()).rejects.toMatchObject({ info: { code: 'AUTHENTICATION_FAILED' } })
  })

  it('works for a user who is not an admin', async () => {
    const name = `asha${process.pid}`
    await one(`PUT /_users/org.couchdb.user:${name}\n{ "name": "${name}", "password": "pw", "roles": [], "type": "user" }`)
    await one(`PUT /${D}/_security\n{ "members": { "names": ["${name}"], "roles": [] }, "admins": { "names": [], "roles": ["_admin"] } }`)
    await expect(open({ user: name }, 'pw').connect()).rejects.toMatchObject({ info: { code: 'NOT_ADMIN' } })
    const own = open({ user: name, options: `only=${D}` }, 'pw')
    await own.connect()
    expect((await own.catalog('server', (s) => s.listObjects('server'))).map((o) => o.name)).toEqual([D])
    const { _rev } = JSON.parse(JSON.stringify(Object.fromEntries((({ columns, rows }) => columns.map((c, i) => [c.name, rows[0]![i]]))(await one(`GET /_users/org.couchdb.user:${name}`))))) as { _rev: string }
    await one(`DELETE /_users/org.couchdb.user:${name}?rev=${_rev}`)
  })

  it('browses, filters, sorts and counts', async () => {
    const first = await page()
    expect([first.hasMore, first.result.rows.length]).toEqual([true, 2])
    expect(await ids({})).toEqual(['a 2/b', 'a1', 'a3'])
    const [row] = (await page({ filters: [{ column: '_id', op: '=', value: 'a1' }] })).result.rows
    expect(row).toEqual(expect.arrayContaining(['a1', 'Pune', '10.5', '9007199254740993', 'true', '{"a":[1,null]}']))
    expect(await ids({ filters: [{ column: 'city', op: 'contains', value: "ZOë's 100% (" }] })).toEqual(['a 2/b'])
    expect(await ids({ filters: [{ column: 'city', op: 'starts with', value: 'pu' }] })).toEqual(['a1'])
    expect(await ids({ filters: [{ column: 'total', op: 'in', value: '3, three' }] })).toEqual(['a 2/b', 'a3'])
    expect(await ids({ filters: [{ column: 'n', op: 'is null', value: '' }] })).toEqual(['a 2/b', 'a3'])
    expect(await ids({ filters: [{ column: 'x.y', op: '=', value: '1' }] })).toEqual(['a1'])
    expect(await ids({ rawWhere: '{ "in.a": { "$size": 2 } }' })).toEqual(['a1'])
    expect(await ids({ sort: { column: '_id', descending: true } })).toEqual(['a3', 'a1', 'a 2/b'])
    await expect(page({ sort: { column: 'city', descending: true } })).rejects.toThrow('an index')
    await one(`POST /${D}/_index\n{ "index": { "fields": ["city"] }, "name": "by-city" }`)
    expect(await ids({ sort: { column: 'city', descending: true } })).toEqual(['a 2/b', 'a1'])
    expect((await describeIt()).indexes).toMatchObject([{ name: 'by-city', columns: ['city'], method: 'json' }])
    expect(await db.count('b', 'server', ask(), await describeIt())).toBe('3')
    expect(await db.count('b', 'server', ask({ filters: [{ column: 'city', op: 'is not null', value: '' }] }), await describeIt())).toBe('2')
  })

  it('runs requests', async () => {
    expect((await one(`GET /${D}/_design/shop/_view/cities?group=true`)).rows).toHaveLength(2)
    expect((await one(`GET /${D}/_design/shop/_view/cities?reduce=false&key="Pune"`)).rows[0]).toContain('Pune')
    expect((await one(`GET /${D}/_all_docs`)).columns.map((c) => c.name)).toEqual(['_id', '_rev'])
    expect((await one('GET /_all_dbs')).rows.flat()).toContain(D)
    expect((await one(`POST /${D}\n{ "_id": "made", "k": 1 }`))).toMatchObject({ affected: 1, insertId: 'made' })
    await one(`PATCH /${D}/made\n{ "l": 2 }`)
    expect((await one(`GET /${D}/made`)).columns.map((c) => c.name)).toEqual(['_id', '_rev', 'k', 'l'])
    const bad = (await run(`POST /${D}/_find\n{ "selector": 5 }`))[0]!.error!
    expect(bad.message).not.toContain('{')
    expect((await run('GET /shop/_find x'))[0]!.error!.position).toBeDefined()
    await db.applyChanges('e', 'server', [{ type: 'delete', key: Object.fromEntries((await page({ filters: [{ column: '_id', op: '=', value: 'made' }] })).result.rows[0]!.slice(0, 2).map((v, i) => [['_id', '_rev'][i]!, v as string])) }], await describeIt())
  })

  it('edits documents and notices changes of others', async () => {
    const detail = await describeIt()
    const keyOf = async (id: string) => { const [r] = (await page({ filters: [{ column: '_id', op: '=', value: id }] })).result.rows; return { _id: id, _rev: r![1] as string } }
    const key = await keyOf('a 2/b')
    const change: RowChange = { type: 'update', key, set: { city: 'Goa', paid: 'false', n: '12345678901234567' }, before: { city: null } }
    await db.applyChanges('e', 'server', [change], detail)
    const after = await one(`GET /${D}/a%202%2Fb`)
    const values = Object.fromEntries(after.columns.map((c, i) => [c.name, after.rows[0]![i]]))
    expect(values).toMatchObject({ city: 'Goa', paid: 'false', tags: '["x"]', total: '3', n: '12345678901234567' })
    await expect(db.applyChanges('e', 'server', [change], detail)).rejects.toThrow('changed this document')
    await expect(db.applyChanges('e', 'server', [{ type: 'delete', key }], detail)).rejects.toMatchObject({ info: { code: 'conflict' } })
    await db.applyChanges('e', 'server', [{ type: 'insert', values: { _id: 'new', city: 'Agra' } }, { type: 'insert', values: { city: 'Agra' } }], detail)
    await expect(db.applyChanges('e', 'server', [{ type: 'insert', values: { _id: 'new' } }], detail)).rejects.toThrow('already')
    expect(await ids({ filters: [{ column: 'city', op: '=', value: 'Agra' }] })).toHaveLength(2)
  })

  it('imports into a new database and exports all of it', async () => {
    const table = `${D}_many`
    const guess = new TableGuess(['_id', 'n', 'at', 'words'], 'couch')
    guess.add([['x', '1', '2026-01-01', 'a']])
    const draft = guess.draft(table)
    await db.applySchema('server', createTableSql('server', draft, 'couch'))
    const detail = { ...(await db.describe('server', 'server', table)), columns: draft.columns.map((c) => couchColumn(c.name, c.type)) }
    const rows = Array.from({ length: 2500 }, (_, i) => [`k${String(i).padStart(5, '0')}`, String(i), '2026-01-01', i % 2 ? null : 'word'])
    async function* batches() { yield rows }
    expect(await db.importRows('server', detail, ['_id', 'n', 'at', 'words'], batches(), new AbortController().signal, () => {})).toBe(2500)
    await one(`PUT /${table}/zz\n{ "late": 1 }`)
    let seen = 0
    let names: string[] = []
    await db.catalog('server', (s) => s.stream(`POST /${table}/_find\n{ "selector": { "_id": { "$gt": null } } }`, { columns: async (c) => { names = c.map((x) => x.name) }, rows: async (r) => { seen += r.length } }, new AbortController().signal))
    expect([seen, names]).toEqual([2501, ['_id', '_rev', 'n', 'at', 'words', 'late']])
    await expect(db.importRows('server', detail, ['_id', 'n'], (async function* () { yield [['k00001', '1'], ['fresh', '2']] })(), new AbortController().signal, () => {})).rejects.toThrow(/already a document/)
    await db.applySchema('server', [dropSql('couch', 'server', { name: table, kind: 'table' })])
    expect((await db.catalog('server', (s) => s.listObjects('server'))).map((o) => o.name)).not.toContain(table)
  })

  it('only reads when it is told to', async () => {
    const careful = open({ readOnly: true })
    for (const sql of [`DELETE /${D}`, `PATCH /${D}/a1\n{ "x": 1 }`, `POST /${D}\n{}`]) await expect(run(sql, careful)).rejects.toThrow('read-only')
    await expect(db.readOnce('ai', 'server', `DELETE /${D}`, 10, new AbortController().signal)).rejects.toThrow()
    expect((await db.readOnce('ai', 'server', `GET /${D}/a1`, 10, new AbortController().signal)).rows).toHaveLength(1)
  })
})
