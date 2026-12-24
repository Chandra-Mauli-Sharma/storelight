import { describe, expect, it } from 'vitest'
import { ID_COLUMN, changeElastic, elasticColumn, parseElastic } from '../../src/shared/elastic'
import { bucketRows } from '../../src/core/elastic'
import { commentAt } from '../../src/shared/assistant'
import { fromMarkdown } from '../../src/shared/notebook'
import { privacyObjection } from '../../src/shared/privacy'
import { browseSql } from '../../src/shared/rows'
import { dropSql } from '../../src/shared/routines'
import { aiReadObjection, judge, readOnlyObjection, redact, splitStatements } from '../../src/shared/sql'
import type { BrowseRequest, TableDetail } from '../../src/shared/types'
import { parseConnectionUrl } from '../../src/shared/url'

const detail: TableDetail = {
  schema: 'c', name: 'orders', kind: 'table', columns: [ID_COLUMN, elasticColumn('city', 'text, keyword'), elasticColumn('note', 'text'), elasticColumn('total', 'double'), elasticColumn('more', 'object')],
  indexes: [], foreignKeys: [], referencedBy: [], rowKey: ['_id'],
}
const browse = (extra: Partial<BrowseRequest>): BrowseRequest => ({ schema: 'c', table: 'orders', filters: [], rawWhere: '', sort: null, limit: 50, offset: 0, ...extra })
const ai = (sql: string): string | null => aiReadObjection(sql, 'elastic')

describe('reading requests', () => {
  it('splits a script', () => {
    const script = '# First; not a statement\nGET /a/_search\n{\n  "q": "; GET /x \\" {" // why\n}\nget b/_count\n\nPOST _bulk\n{"index":{}}\n{"a":1}\n\nSELECT \'GET\' FROM "a"\n  WHERE x = 1;\nFROM logs*\n| WHERE a == "#"\nDELETE /old'
    const found = splitStatements(script, 'elastic')
    expect(found.map((s) => s.sql.split('\n')[0])).toEqual(['GET /a/_search', 'get b/_count', 'POST _bulk', 'SELECT \'GET\' FROM "a"', 'FROM logs*', 'DELETE /old'])
    for (const s of found) expect(script.slice(s.start, s.end)).toBe(s.sql)
  })
  it('reads the body as Kibana does, without rounding numbers', () => {
    expect(parseElastic('POST a/_update/1?refresh\n{ "n": 9007199254740993, "s": """say "hi"\nthere""" } # end')).toEqual({ type: 'request', method: 'POST', path: '/a/_update/1', query: 'refresh', body: ['{"n":9007199254740993,"s":"say \\"hi\\"\\nthere"}'] })
    expect(() => parseElastic('GET a/_search\n{ "a": }')).toThrow('not valid JSON')
  })
})

describe('judging requests', () => {
  it('knows what reads, writes and deletes', () => {
    const effect = (sql: string): string => judge(sql, 'elastic').effect
    expect(['GET /a/_search', 'POST a/_search\n{}', 'HEAD /a', 'SELECT 1', 'FROM a | LIMIT 1', 'POST /_msearch\n{}\n{}'].map(effect)).toEqual(Array(6).fill('read'))
    expect(['POST a/_doc\n{}', 'PUT a/_create/1\n{}', 'POST /_bulk\n{}', 'DELETE /a/_doc/1', 'POST a/_update/1\n{}'].map(effect)).toEqual(Array(5).fill('write'))
    expect(['PUT /a', 'PUT a/_mapping\n{}', 'DELETE /a', 'POST /_aliases\n{}'].map(effect)).toEqual(Array(4).fill('schema'))
    expect(judge('DELETE /logs-*', 'elastic').dangers).toEqual(['It permanently deletes every index that matches logs-*.'])
    expect(judge('POST a/_delete_by_query\n{"query":{"term":{"a":1}}}', 'elastic').dangers).toEqual([])
    expect(judge('POST a/_delete_by_query\n{"query":{}}', 'elastic').dangers).toHaveLength(1)
    expect(readOnlyObjection('DELETE /a', 'elastic')).not.toBeNull()
    expect(readOnlyObjection('GET /a', 'elastic')).toBeNull()
  })
  it('lets AI tools send plain reads only', () => {
    for (const sql of ['GET /a/_search\n{"query":{"match":{"x":"y"}}}', 'GET _cat/indices', 'SELECT * FROM a', 'FROM a | LIMIT 5', 'GET /a/_mapping', 'GET /a']) expect(ai(sql), sql).toBeNull()
    for (const sql of [
      'DELETE /a', 'POST a/_doc\n{}', 'GET /_security/user', 'GET /%5Fsecurity/user', 'GET /_nodes', 'GET /_snapshot/_all', 'GET /.security/_search', 'GET /a,.kibana/_search', 'GET /%2Esecurity/_search', 'SELECT * FROM ".security"', 'FROM .security', 'GET /_cat/nodes',
      'GET a/_search\n{"query":{"script":{"script":"1"}}}', 'GET a/_search\n{"runtime_mappings":{}}', 'GET a/_search?scroll=1m', 'GET /_msearch\n{"index":".security"}\n{}', 'GET a/_search\n{"query":{"terms":{"x":{"index":"b","id":1,"path":"p"}}}}', 'GET /a\nGET /b',
    ]) expect(ai(sql), sql).not.toBeNull()
  })
  it('keeps private names away from AI tools', () => {
    const hidden = { tables: ['payroll'], columns: ['email'] }
    const no = (sql: string): string | null => privacyObjection(sql, 'elastic', hidden)
    for (const sql of ['GET /people/_search\n{"query":{"match":{"name":"Asha"}}}', 'SELECT name FROM people', 'FROM people | KEEP name', 'SELECT COUNT(*) FROM people', 'FROM people | STATS n = COUNT(*)']) expect(no(sql), sql).toBeNull()
    for (const sql of [
      'GET /payroll/_search', 'GET /pay%72oll/_search', 'GET /pay*/_search', 'GET /_all/_search', 'GET /_search', 'GET /_msearch\n{}\n{"query":{"match_all":{}}}', 'GET /_msearch\n{"index":"pay*"}\n{}', 'FROM pay*', 'FROM people, pay* | LIMIT 5', 'SELECT * FROM "pay*"',
      'GET people/_search\n{"query":{"prefix":{"email":"a"}}}', 'GET people/_search\n{"query":{"prefix":{"\\u0065mail":"a"}}}', 'GET people/_search?q=asha', 'GET people/_search?%71=asha', 'GET people/_search\n{"query":{"query_string":{"query":"a*"}}}', 'GET people/_search\n{"query":{"multi_match":{"query":"a","fields":["e*"]}}}',
      'GET people/_search\n{"fields":["e*"]}', 'FROM people | WHERE QSTR("a")', 'FROM people METADATA _source | KEEP _source', "SELECT name FROM people WHERE QUERY('a*')", 'GET people/_termvectors/1',
    ]) expect(no(sql), sql).not.toBeNull()
  })
  it('keeps passwords out of the history', () => {
    expect(redact('POST /_security/user/a\n{ "password": "s3\\"cret", "roles": [] }', 'elastic')).toBe('POST /_security/user/a\n{ "password": "***", "roles": [] }')
  })
})

describe('writing requests', () => {
  it('compares text as a whole where it can', () => {
    const query = (extra: Partial<BrowseRequest>): unknown => JSON.parse(browseSql(browse(extra), detail, 'elastic').split('\n').slice(1).join('')).query
    expect(query({ filters: [{ column: 'city', op: '=', value: 'Pune' }] })).toEqual({ term: { 'city.keyword': 'Pune' } })
    expect(query({ filters: [{ column: 'note', op: '=', value: 'gift wrap' }] })).toEqual({ match_phrase: { note: 'gift wrap' } })
    expect(query({ filters: [{ column: 'total', op: '>', value: '5' }], rawWhere: 'city:Pune' })).toEqual({ bool: { filter: [{ range: { total: { gt: 5 } } }, { query_string: { query: 'city:Pune' } }] } })
    expect(() => query({ offset: 10_000 })).toThrow('first 10,000 documents')
    expect(() => query({ filters: [{ column: 'more', op: '=', value: 'x' }] })).toThrow('holds objects')
  })
  it('writes changes and drops', () => {
    expect(changeElastic({ type: 'delete', key: { _id: 'a/b?c' } }, detail)).toBe('DELETE /orders/_doc/a%2Fb%3Fc?refresh=true')
    expect(() => changeElastic({ type: 'update', key: { _id: '1' }, before: {}, set: { _id: '2' } }, detail)).toThrow('cannot change')
    expect(dropSql('elastic', 'c', { name: 'orders', kind: 'table' })).toBe('DELETE /orders')
    expect(dropSql('elastic', 'c', { name: 'logs', kind: 'table', signature: 'data stream' })).toBe('DELETE /_data_stream/logs')
    expect(dropSql('elastic', 'c', { name: 'all', kind: 'view' })).toBe('DELETE /_all/_alias/all')
  })
  it('turns buckets inside buckets into rows', () => {
    const { columns, rows } = bucketRows({ city: { buckets: [{ key: 'Pune', doc_count: 3, status: { buckets: [{ key: 'paid', doc_count: 2, sum: { value: 5 } }, { key: 'new', doc_count: 1, sum: { value: 1 } }] } }] } })
    expect(columns).toEqual(['city', 'city count', 'status', 'sum', 'count'])
    expect(rows).toEqual([{ city: 'Pune', 'city count': 3, status: 'paid', sum: 5, count: 2 }, { city: 'Pune', 'city count': 3, status: 'new', sum: 1, count: 1 }])
  })
})

it('reads addresses', () => {
  expect(parseConnectionUrl('elasticsearch://elastic:p%40ss@search.local')).toMatchObject({ engine: 'elastic', host: 'search.local', port: 9200, user: 'elastic', password: 'p@ss', tls: { mode: 'prefer' } })
  expect(parseConnectionUrl('http://localhost:9200')).toMatchObject({ engine: 'elastic', port: 9200, user: '', tls: { mode: 'disable' } })
  expect(parseConnectionUrl('ELASTICSEARCH_URL=https://my.es.eu-west-1.aws.elastic.cloud')).toMatchObject({ engine: 'elastic', port: 443, tls: { mode: 'verify' } })
  expect(parseConnectionUrl('https://search-x.eu-west-1.es.amazonaws.com')).toMatchObject({ engine: 'elastic', port: 443 })
  expect(parseConnectionUrl('opensearch+https://a:b@h:9201')).toMatchObject({ engine: 'elastic', port: 9201, tls: { mode: 'verify' } })
  expect(parseConnectionUrl('https://example.com')).toBeNull()
  expect(parseConnectionUrl('https://localhost:8443')).toMatchObject({ engine: 'clickhouse' })
})

it('knows comments and blocks of code', () => {
  expect(commentAt('# orders by city\n', 'elastic', 3)?.words).toBe('orders by city')
  expect(fromMarkdown('```json\nGET /a\n```', 'elastic').cells).toMatchObject([{ kind: 'query', text: 'GET /a' }])
})
