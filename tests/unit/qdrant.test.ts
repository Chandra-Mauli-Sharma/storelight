import { describe, expect, it } from 'vitest'
import { privacyObjection } from '../../src/shared/privacy'
import { browseQdrant, changeQdrant, columnOf, countQdrant, createQdrant, findQdrant, flatPoint, joinQdrant, parseQdrant, QDRANT_ID, qdrantColumn, qdrantType } from '../../src/shared/qdrant'
import { aiReadObjection, judge, splitStatements } from '../../src/shared/sql'
import { parseConnectionUrl } from '../../src/shared/url'
import type { BrowseRequest } from '../../src/shared/types'

const detail = { name: 'my/shop', columns: [QDRANT_ID, qdrantColumn('total', 'float'), qdrantColumn('n', 'integer'), qdrantColumn('city', 'string'), qdrantColumn('a.b', 'mixed'), qdrantColumn('tags', 'array'), qdrantColumn('payload.id', 'string'), qdrantColumn('vector', 'vector(3)')] }
const ask = (more: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema: 'server', table: 'my/shop', filters: [], rawWhere: '', sort: null, limit: 10, offset: 0, ...more })
const body = (sql: string): unknown => JSON.parse(parseQdrant(sql).body[0]!)
const C = '/collections/shop'

describe('Qdrant', () => {
  it('knows what a request does', () => {
    const effect = (sql: string): string => judge(sql, 'qdrant').effect
    expect(['GET /collections', `POST ${C}/points/scroll\n{}`, `POST ${C}/points/query/batch\n{}`, `POST ${C}/points\n{ "ids": [1] }`, `POST ${C}/facet\n{}`, `POST ${C}/points/search/matrix/pairs\n{}`].filter((s) => effect(s) !== 'read')).toEqual([])
    expect([`PUT ${C}/points\n{}`, `POST ${C}/points/payload?wait=true\n{}`, `PUT ${C}/points/vectors\n{}`, `POST ${C}/points/delete\n{}`, `POST ${C}/points/batch\n{}`].filter((s) => effect(s) !== 'write')).toEqual([])
    expect([`PUT ${C}\n{}`, `DELETE ${C}`, `PATCH ${C}\n{}`, `PUT ${C}/index\n{}`, 'POST /collections/aliases\n{}'].filter((s) => effect(s) !== 'schema')).toEqual([])
    expect(['POST /cluster/recover\n{}', `POST ${C}/snapshots`, `POST ${C}/x/../points/delete\n{}`, 'DELETE /collections', 'SELECT 1'].filter((s) => effect(s) !== 'unknown')).toEqual([])
    expect(judge(`DELETE ${C}`, 'qdrant').dangers).toHaveLength(1)
    expect(judge(`POST ${C}/points/delete\n{ "filter": { "must": [] } }`, 'qdrant').dangers).toHaveLength(1)
    expect(judge(`POST ${C}/points/batch\n{ "operations": [{ "delete": { "filter": {} } }] }`, 'qdrant').dangers).toHaveLength(1)
    expect(judge(`POST ${C}/points/delete\n{ "filter": { "must": [{ "has_id": [1] }] } }`, 'qdrant').dangers).toEqual([])
    expect(splitStatements('GET /collections\n\nPOST /collections/a/points/scroll\n{ "limit": 1 }\nDELETE /collections/b', 'qdrant')).toHaveLength(3)
  })

  it('keeps AI tools to the points', () => {
    for (const sql of [`GET ${C}/snapshots`, `GET ${C}/snapshots/x.snapshot`, 'GET /snapshots', 'GET /telemetry', 'GET /cluster', `DELETE ${C}`, `POST ${C}/points/delete\n{}`]) expect(aiReadObjection(sql, 'qdrant'), sql).not.toBeNull()
    for (const sql of ['GET /collections', `GET ${C}`, `POST ${C}/points/scroll\n{ "limit": 5 }`]) expect(aiReadObjection(sql, 'qdrant'), sql).toBeNull()
    const hidden = { tables: [], columns: ['secret', 'payload.score'] }
    for (const key of ['secret', '\\u0073ecret', 'score']) expect(privacyObjection(`POST ${C}/points/scroll\n{ "order_by": { "key": "${key}" } }`, 'qdrant', hidden), key).not.toBeNull()
    expect(privacyObjection(`POST ${C}/points/scroll\n{ "limit": 1 }`, 'qdrant', hidden)).toBeNull()
  })

  it('writes filters', () => {
    expect(browseQdrant(ask(), detail)).toContain('POST /collections/my%2Fshop/points/scroll\n')
    expect(body(browseQdrant(ask({ sort: { column: 'total', descending: true }, rawWhere: '{ "filter": { "should": [] } }', filters: [{ column: 'city', op: 'contains', value: 'warm' }, { column: 'a.b', op: '=', value: '5' }, { column: 'total', op: '=', value: '3' }, { column: 'payload.id', op: '!=', value: '7' }, { column: 'id', op: '=', value: '007' }] }), detail))).toEqual({
      filter: { must: [{ key: 'city', match: { text: 'warm' } }, { should: [{ key: '"a.b"', match: { value: 5 } }, { key: '"a.b"', match: { value: '5' } }] }, { key: 'total', range: { gte: 3, lte: 3 } }, { has_id: [7] }, { should: [] }], must_not: [{ key: 'id', match: { value: '7' } }] },
      order_by: { key: 'total', direction: 'desc' }, limit: 10, with_payload: true, with_vector: true,
    })
    for (const [column, op, value, said] of [['n', '>', 'x', 'not a number'], ['tags', '=', '["x"]', 'a list'], ['vector', '=', '[1]', 'cannot be filtered'], ['id', '>', '1', 'equal'], ['city', '>', 'a', 'Only numbers']] as const) expect(() => browseQdrant(ask({ filters: [{ column, op, value }] }), detail), column).toThrow(said)
    expect(() => browseQdrant(ask({ rawWhere: 'total > 1' }), detail)).toThrow('filter in JSON')
    expect(() => browseQdrant(ask({ sort: { column: 'id', descending: true } }), detail)).toThrow('lowest')
    expect(body(countQdrant(ask(), detail))).toEqual({ exact: true })
    expect(findQdrant(detail, { text: 'Pune', exact: false }, 5)!.columns).toEqual(['city', 'a.b', 'payload.id'])
  })

  it('changes points', () => {
    const key = { id: '9007199254740993' }
    const update = changeQdrant({ type: 'update', key, set: { total: '3', city: null, 'payload.id': 'x', vector: '[1, 0.5, 1e-7]' }, before: {} }, detail)
    expect(update).toContain('points/batch?wait=true')
    expect(update).toContain('9007199254740993')
    expect(update).toContain('"total": 3.0')
    expect(update).toContain('[1, 0.5, 1e-7]')
    expect(changeQdrant({ type: 'delete', key: { id: '1' } }, detail)).toBe('POST /collections/my%2Fshop/points/delete?wait=true\n{\n  "points": [1]\n}')
    expect(body(changeQdrant({ type: 'insert', values: { vector: '[1,2,3]', city: '5' } }, detail))).toMatchObject({ points: [{ id: expect.stringMatching(/^[\da-f-]{36}$/), payload: { city: '5' } }], update_mode: 'insert_only' })
    expect(body(createQdrant('a', [{ name: 'id', type: 'integer' }, { name: 'vector', type: 'vector(4)' }]))).toEqual({ vectors: { size: 4, distance: 'Cosine' } })
    expect(body(createQdrant('a', [{ name: 'vector.x', type: 'vector(4)' }, { name: 'other', type: 'vector(2)' }]))).toEqual({ vectors: { x: { size: 4, distance: 'Cosine' } } })
  })

  it('finds what fields hold', () => {
    expect([null, 'x', '2026-01-31', '2026-01-31T10:00:00Z', 1, 1.5, true, [], {}].map((v) => qdrantType(v as never))).toEqual(['', 'string', 'date', 'date', 'integer', 'float', 'boolean', 'array', 'object'])
    expect([joinQdrant('', 'integer'), joinQdrant('integer', 'float'), joinQdrant('date', 'string'), joinQdrant('integer', 'string')]).toEqual(['integer', 'float', 'string', 'mixed'])
    expect(flatPoint({ id: 1, score: 0.5, payload: { id: 'x', score: 2, vector: 3 }, vector: { a: [1] } })).toEqual({ id: 1, score: 0.5, 'payload.id': 'x', 'payload.score': 2, 'payload.vector': 3, 'vector.a': [1] })
    expect(['vectors', 'vector.a', 'payload.b'].map(columnOf)).toEqual(['vectors', 'payload.vector.a', 'payload.payload.b'])
  })

  it('reads addresses', () => {
    expect(parseConnectionUrl('http://localhost:6333/dashboard#/collections')).toMatchObject({ engine: 'qdrant', port: 6333, tls: { mode: 'prefer' } })
    expect(parseConnectionUrl('https://xyz.eu-central-1-0.aws.cloud.qdrant.io')).toMatchObject({ engine: 'qdrant', port: 6333, tls: { mode: 'verify' } })
    expect(parseConnectionUrl('qdrant://k%40y@db.example.com:6334')).toMatchObject({ engine: 'qdrant', port: 6333, password: 'k@y', user: '' })
  })
})
