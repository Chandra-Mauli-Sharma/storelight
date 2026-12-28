import { describe, expect, it } from 'vitest'
import { cosmosValue, createCosmos, parseCosmos } from '../../src/shared/cosmos'
import { aiReadObjection, judge, splitStatements } from '../../src/shared/sql'
import { parseConnectionUrl } from '../../src/shared/url'

describe('Azure Cosmos DB', () => {
  it('fills in the form from what the portal shows', () => {
    expect(parseConnectionUrl('COSMOS="AccountEndpoint=https://shop.documents.azure.com:443/;AccountKey=abc==;"')).toMatchObject({ engine: 'cosmos', host: 'shop.documents.azure.com', port: 443, password: 'abc==', tls: { mode: 'verify' } })
    expect(parseConnectionUrl('AccountEndpoint=http://localhost:8081/;AccountKey=abc==')).toMatchObject({ host: 'localhost', port: 8081, tls: { mode: 'disable' } })
    expect(parseConnectionUrl('https://shop.documents.azure.com:443/')).toMatchObject({ engine: 'cosmos' })
  })
  it('finds the container of a query, and takes away the quotes that the server does not know', () => {
    const query = (sql: string) => { const c = parseCosmos(sql); return c.type === 'query' ? [c.container, c.sql] : null }
    expect(query('SELECT * FROM orders c;')).toEqual(['orders', 'SELECT * FROM orders c'])
    expect(query('SELECT * FROM "my-orders" AS c WHERE c.x = "FROM a"')).toEqual(['my-orders', 'SELECT * FROM c WHERE c.x = "FROM a"'])
    expect(query('SELECT * FROM "my-orders" WHERE c.x = 1')).toEqual(['my-orders', 'SELECT * FROM c WHERE c.x = 1'])
    expect(query('SELECT (SELECT VALUE COUNT(1) FROM t IN c.tags) FROM orders c')?.[0]).toBe('orders')
    expect(query('SELECT VALUE t FROM t IN "a-b".tags')).toEqual(['a-b', 'SELECT VALUE t FROM t IN c.tags'])
    expect(query('SELECT 1')?.[0]).toBeNull()
  })
  it('reads the words that it has for changes', () => {
    const sql = `UPDATE "a-b" x SET x.a["b c"] = {"k": [1, "SET, WHERE"]}, d = 'it' REMOVE x.e, x.l[0] WHERE x.id = "1";`
    expect(parseCosmos(sql)).toEqual({
      type: 'change', container: 'a-b', alias: 'x', where: 'x.id = "1"', whereAt: sql.indexOf('x.id'), deletes: false, set: [{ path: ['a', 'b c'], value: { k: [1, 'SET, WHERE'] } }, { path: ['d'], value: 'it' }], remove: [['e'], ['l', '0']],
    })
    const made = createCosmos({ name: 'a-b', paths: ['/x', '/y/z'], throughput: 400, ttl: -1, unique: [['/n']], indexing: { automatic: true } })
    expect(parseCosmos(made)).toEqual({ type: 'create', container: { name: 'a-b', paths: ['/x', '/y/z'], throughput: 400, ttl: -1, unique: [['/n']], indexing: { automatic: true } } })
    for (const wrong of ['UPDATE orders', 'DELETE orders', 'INSERT INTO orders 5', 'CREATE CONTAINER a', 'DROP TABLE a', 'UPDATE a SET x = WHERE y', 'INSERT INTO a {"id": 1} more']) expect(() => parseCosmos(wrong), wrong).toThrow()
  })
  it('knows what only reads', () => {
    expect(['SELECT * FROM c', 'UPSERT INTO c {}', 'DELETE FROM c', 'DROP CONTAINER c'].map((s) => [judge(s, 'cosmos').effect, judge(s, 'cosmos').dangers.length])).toEqual([['read', 0], ['write', 0], ['write', 1], ['schema', 1]])
    expect(aiReadObjection('SELECT * FROM c', 'cosmos')).toBeNull()
    expect(aiReadObjection('DELETE FROM c WHERE c.id = "1"', 'cosmos')).toBeTruthy()
    expect(splitStatements('SELECT "a;\\"b"; INSERT INTO a {"x": ";"}; ', 'cosmos')).toHaveLength(2)
  })
  it('keeps the type of a column', () => {
    expect([cosmosValue('5', 'string'), cosmosValue('5', 'number'), cosmosValue('5', 'null'), cosmosValue('Pune', 'null'), cosmosValue('"5"', 'mixed')]).toEqual(['5', 5, 5, 'Pune', '5'])
    expect(() => cosmosValue('Pune', 'mixed')).toThrow('double quotes')
    expect(() => cosmosValue('x', 'number', 'total')).toThrow('total holds')
  })
})
