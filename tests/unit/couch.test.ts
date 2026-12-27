import { describe, expect, it } from 'vitest'
import { browseCouch, changeCouch, COUCH_KEYS, couchColumn, countCouch, couchType, findCouch, joinCouch, parseCouch } from '../../src/shared/couch'
import { privacyObjection } from '../../src/shared/privacy'
import { aiReadObjection, judge, splitStatements } from '../../src/shared/sql'
import { parseConnectionUrl } from '../../src/shared/url'
import type { BrowseRequest } from '../../src/shared/types'

const detail = { name: 'my/shop', columns: [...COUCH_KEYS, couchColumn('total', 'number'), couchColumn('city', 'string'), couchColumn('a.b', 'mixed'), couchColumn('tags', 'array')] }
const ask = (more: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema: 'server', table: 'my/shop', filters: [], rawWhere: '', sort: null, limit: 10, offset: 0, ...more })
const body = (sql: string): unknown => JSON.parse(parseCouch(sql).body[0]!)

describe('CouchDB', () => {
  it('knows what a request does', () => {
    const effect = (sql: string): string => judge(sql, 'couch').effect
    expect(['GET /_all_dbs', 'POST /shop/_find\n{}', 'GET /shop/a1', 'POST /shop/_design/x/_view/y\n{}', 'POST /_dbs_info\n{}'].map(effect)).toEqual(['read', 'read', 'read', 'read', 'read'])
    expect(['POST /shop\n{}', 'PUT /shop/a1\n{}', 'PATCH /shop/a1\n{}', 'DELETE /shop/a1?rev=1-a', 'POST /shop/_bulk_docs\n{}'].map(effect)).toEqual(['write', 'write', 'write', 'write', 'write'])
    expect(['PUT /shop', 'DELETE /shop', 'POST /shop/_index\n{}', 'PUT /shop/_design/x\n{}'].map(effect)).toEqual(['schema', 'schema', 'schema', 'schema'])
    expect(['PUT /_node/_local/_config/admins/x\n"y"', 'POST /_replicate\n{}', 'POST /shop/../_replicate\n{}', 'PUT /shop/_security\n{}', 'SELECT 1', 'PUT /shop/_design/x/_update/y/z'].map(effect)).toEqual(['unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown'])
    expect(judge('DELETE /shop', 'couch').dangers).toHaveLength(1)
    expect(splitStatements('GET /a\n\nPOST /a/_find\n{ "selector": {} }\nPUT /b', 'couch')).toHaveLength(3)
  })

  it('keeps AI tools to the documents', () => {
    for (const sql of ['GET /_users/_all_docs?include_docs=true', 'GET /%5Fusers/_all_docs', 'GET /_node/_local/_config', 'GET /_replicator/_all_docs', 'GET /_session', 'GET /shop/_design/x/_show/y', 'GET /shop/_changes?feed=continuous', 'GET /shop/../_users/_all_docs', 'DELETE /shop', 'GET /_membership']) expect(aiReadObjection(sql, 'couch'), sql).not.toBeNull()
    for (const sql of ['GET /shop/_all_docs?limit=5', 'POST /shop/_find\n{ "selector": {} }', 'GET /_all_dbs', 'GET /shop/a1']) expect(aiReadObjection(sql, 'couch'), sql).toBeNull()
    const hidden = { tables: [], columns: ['secret'] }
    for (const sql of ['POST /shop/_find\n{ "selector": { "secret": 1 } }', 'POST /shop/_find\n{ "selector": { "\\u0073ecret": 1 } }', 'GET /shop/_design/x/_view/y']) expect(privacyObjection(sql, 'couch', hidden), sql).not.toBeNull()
    expect(privacyObjection('POST /shop/_find\n{ "selector": { "a": 1 } }', 'couch', hidden)).toBeNull()
  })

  it('writes selectors', () => {
    expect(browseCouch(ask(), detail)).toContain('POST /my%2Fshop/_find\n')
    expect(body(browseCouch(ask({ offset: 20 }), detail))).toEqual({ selector: { _id: { $gt: null } }, limit: 10, skip: 20 })
    expect(body(browseCouch(ask({ sort: { column: 'total', descending: true }, rawWhere: '{"x":1}', filters: [{ column: 'city', op: 'contains', value: 'a.b' }, { column: 'a.b', op: '=', value: '5' }, { column: 'total', op: 'in', value: '1, 2' }] }), detail))).toEqual({
      selector: { $and: [{ city: { $regex: '(?i)a\\.b' } }, { 'a\\.b': { $in: [5, '5'] } }, { total: { $in: [1, 2] } }, { x: 1 }, { total: { $gt: null } }] }, sort: [{ total: 'desc' }], limit: 10,
    })
    expect(() => browseCouch(ask({ filters: [{ column: 'total', op: '>', value: 'x' }] }), detail)).toThrow('not a number')
    expect(() => browseCouch(ask({ rawWhere: 'total > 1' }), detail)).toThrow('selector')
    expect(countCouch(ask(), detail)).toBe('GET /my%2Fshop')
    expect(findCouch(detail, { text: 'Pune', exact: false }, 5)!.columns).toEqual(['_id', 'city', 'a.b'])
  })

  it('changes documents, only at the revision that was seen', () => {
    const key = { _id: 'a b', _rev: '1-x' }
    const update = changeCouch({ type: 'update', key, set: { total: '9007199254740993', city: null, tags: '["x"]' }, before: {} }, detail)
    expect(update.split('\n')[0]).toBe('PATCH /my%2Fshop/a%20b?rev=1-x')
    expect(update).toContain('9007199254740993')
    expect(changeCouch({ type: 'delete', key }, detail)).toBe('DELETE /my%2Fshop/a%20b?rev=1-x')
    expect(changeCouch({ type: 'insert', values: { city: '5' } }, detail)).toBe('POST /my%2Fshop\n{\n  "city": "5"\n}')
    expect(changeCouch({ type: 'insert', values: { _id: 'x', total: '1' } }, detail)).toContain('PUT /my%2Fshop/x')
    expect(() => changeCouch({ type: 'update', key: { _id: 'x' }, set: { total: '1' }, before: {} }, detail)).toThrow('_rev')
  })

  it('finds what fields hold', () => {
    expect([null, 'x', '2026-01-31', '2026-01-31T10:00:00Z', 1, true, [], {}].map((v) => couchType(v as never))).toEqual(['', 'string', 'date', 'date', 'number', 'boolean', 'array', 'object'])
    expect([joinCouch('', 'number'), joinCouch('date', 'string'), joinCouch('number', 'string')]).toEqual(['number', 'string', 'mixed'])
  })

  it('reads addresses', () => {
    expect(parseConnectionUrl('http://root:p%40@localhost:5984/shop')).toMatchObject({ engine: 'couch', port: 5984, user: 'root', password: 'p@', options: 'only=shop', tls: { mode: 'prefer' } })
    expect(parseConnectionUrl('couchdbs://db.example.com')).toMatchObject({ engine: 'couch', port: 6984, tls: { mode: 'verify' } })
    expect(parseConnectionUrl('http://localhost:5984/_utils/#login')).toMatchObject({ engine: 'couch' })
  })
})
