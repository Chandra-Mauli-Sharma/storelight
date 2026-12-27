import { describe, expect, it } from 'vitest'
import { cypherPrivacyObjection, cypherSource, cypherValue } from '../../src/shared/cypher'
import { placeGraph, readGraph } from '../../src/shared/graph'
import { fillParams, findParams } from '../../src/shared/params'
import { aiReadObjection, judge, redact, splitStatements } from '../../src/shared/sql'
import { parseConnectionUrl } from '../../src/shared/url'

const effect = (sql: string) => judge(sql, 'neo4j').effect
describe('Cypher', () => {
  it('splits a script', () => {
    expect(splitStatements(`// one; two\nMATCH (a)--(b) RETURN "x;'"; /* ; */ RETURN 'it\\'s;' AS \`a;b\`;;`, 'neo4j').map((s) => s.sql)).toEqual([`MATCH (a)--(b) RETURN "x;'"`, "RETURN 'it\\'s;' AS `a;b`"])
  })
  it('says what a statement does', () => {
    for (const sql of ['MATCH (n) RETURN n', 'OPTIONAL MATCH (n:Set {delete: 1}) RETURN n.create, n.set', 'MATCH (a)-[:DELETE|CREATE]->(b) RETURN a', 'CALL db.labels()', 'CALL { MATCH (n) RETURN n } RETURN n', 'CALL (x) { RETURN 1 AS y } RETURN y', 'SHOW INDEXES', 'EXPLAIN MATCH (n) DELETE n', 'PROFILE MATCH (n) RETURN n', 'CYPHER 25 runtime=slotted MATCH (n) RETURN n', "RETURN 'CREATE (n)' AS x", 'USE neo4j MATCH (n) RETURN n', 'MATCH (n) RETURN count { (n)--() } AS c', "CALL db.index.fulltext.queryNodes('a', 'b') YIELD node RETURN node"]) expect([sql, effect(sql)]).toEqual([sql, 'read'])
    for (const sql of ['CREATE (n)', 'CREATE p = (a)-[:X]->(b)', 'MATCH (n) SET n.x = 1', 'MERGE (n:A)', 'MATCH (n) DETACH DELETE n', 'MATCH (n) REMOVE n:A', 'PROFILE CREATE (n)', 'CALL { CREATE (n) } RETURN 1', 'UNWIND [1] AS x FOREACH (y IN [x] | CREATE ())', 'cypher 5 create (n)', 'INSERT (n:A)']) expect([sql, effect(sql)]).toEqual([sql, 'write'])
    for (const sql of ['CREATE INDEX x FOR (n:A) ON (n.b)', 'DROP CONSTRAINT x', 'CREATE OR REPLACE DATABASE x', 'CREATE USER a SET PASSWORD \'x\'', 'GRANT ROLE a TO b']) expect([sql, effect(sql)]).toEqual([sql, 'schema'])
    for (const sql of ["CALL apoc.cypher.doIt('CREATE (n)', {})", 'CALL dbms.killQuery(1)', "SHOW TRANSACTIONS YIELD * TERMINATE TRANSACTIONS 'a'", "TERMINATE TRANSACTIONS 'a'", '\\u0043REATE (n)', 'MATCH (n) \\u0053ET n.x = 1 RETURN n', 'HELLO', '']) expect([sql, effect(sql)]).toEqual([sql, 'unknown'])
    expect(judge('MATCH (n) DETACH DELETE n', 'neo4j').dangers).toHaveLength(1)
    expect(judge('MATCH (n:A) SET n.x = {}', 'neo4j').dangers).toHaveLength(1)
    expect(judge('MATCH (n:A {id: 1}) DELETE n', 'neo4j').dangers).toEqual([])
    expect(judge('MATCH (n:A) WHERE n.x = 1 DELETE n', 'neo4j').dangers).toEqual([])
  })
  it('keeps AI tools to plain reads', () => {
    expect(aiReadObjection('MATCH (n) RETURN n', 'neo4j')).toBeNull()
    for (const sql of ["LOAD CSV FROM 'file:///etc/passwd' AS x RETURN x", "RETURN apoc.cypher.runFirstColumnSingle('MATCH (n) RETURN n', {})", 'CREATE (n)', 'CALL apoc.load.json("http://a")', 'SHOW SETTINGS']) expect(aiReadObjection(sql, 'neo4j')).not.toBeNull()
    expect(redact("CREATE USER a SET PASSWORD 'secret1' CHANGE NOT REQUIRED", 'neo4j')).not.toContain('secret1')
  })
  it('keeps what is private away', () => {
    const no = (sql: string, tables: string[] = ['Secret']): string | null => cypherPrivacyObjection(sql, { tables, columns: ['ssn'] })
    for (const sql of ['MATCH (n) RETURN n', 'MATCH (a:Person)-->(b:Person) RETURN b', 'MATCH (a:Person)-[r]->(b:Person) RETURN r', 'MATCH (a:Person)-[:KNOWS]->(b) RETURN b', 'MATCH (a:Person) RETURN [(a)-[:X]->(b) | b.name]', 'MATCH (n:!Person) RETURN n', "MATCH (n:$('Se' + 'cret')) RETURN n", "MATCH (n:Person) RETURN n['s' + 'sn']", 'MATCH (n:Person) RETURN n.\\u0073sn']) expect([sql, no(sql)]).toEqual([sql, expect.any(String)])
    for (const sql of ['MATCH (n:Person) RETURN n.name, count(*)', 'MATCH (a:Person)-[r:KNOWS]->(b:Person) RETURN a, r, b', 'MATCH (a:Person) MATCH (a)-[:KNOWS]->(b:Person) RETURN (b.age + 1) AS x', 'MATCH (n:Person) RETURN collect(n.name)[0]', 'MATCH (n:Person) WHERE n.x IN [1, 2] RETURN n']) expect([sql, no(sql)]).toEqual([sql, null])
    expect(no('MATCH (n) RETURN n.name', [])).toBeNull()
  })
  it('writes values', () => {
    const v = (text: string, type: string) => cypherValue(text, type, 'x')
    expect([v('5', 'float'), v('.5', 'float'), v('1e3', 'float'), v('NaN', 'float'), v('+7', 'integer'), v('1', 'boolean')]).toEqual(['5.0', '0.5', '1e3', 'NaN', '7', 'true'])
    expect(v('2026-01-31 10:00', 'local datetime')).toBe("localdatetime('2026-01-31T10:00')")
    expect(v('SRID=9157;POINT Z (1 2 3)', 'point')).toBe('point({srid: 9157, x: 1, y: 2, z: 3})')
    expect(v('["2026-01-31", null]', 'list<date>')).toBe("[date('2026-01-31'), null]")
    expect(v("a\\'b\n", 'string')).toBe("'a\\\\\\'b\\n'")
    expect([v('5', ''), v('x', 'mixed'), v('[1, "a"]', '')]).toEqual(['5', "'x'", "[1, 'a']"])
    expect(() => v('SRID=1;POINT (1 2); x', 'point')).toThrow('not a point')
  })
  it('asks for the values with a $', () => {
    const sql = "MATCH (n:A {b: $name}) WHERE n.c = '$no' RETURN n LIMIT $max"
    expect(findParams(sql, 'neo4j')).toEqual([{ name: 'name', kind: 'text' }, { name: 'max', kind: 'number' }])
    expect(fillParams(sql, 'neo4j', { name: { kind: 'text', text: "it's" }, max: { kind: 'number', text: '5' } })).toBe("MATCH (n:A {b: 'it\\'s'}) WHERE n.c = '$no' RETURN n LIMIT 5")
  })
  it('knows whose rows they are', () => {
    expect(cypherSource('MATCH (n:`My Label`) WHERE n.x > 1 RETURN n ORDER BY n.x LIMIT 5')).toEqual({ schema: 'nodes', name: 'My Label' })
    expect(cypherSource('MATCH ()-[r:KNOWS]->() RETURN r')).toEqual({ schema: 'relationships', name: 'KNOWS' })
    expect(cypherSource('MATCH (n:A) RETURN n.x')).toBeNull()
    expect(cypherSource('MATCH (n) RETURN n')).toBeNull()
  })
  it('reads addresses', () => {
    const at = (url: string) => { const p = parseConnectionUrl(url); return p && [p.engine, p.host, p.port, p.database, p.user, p.password, p.tls?.mode] }
    expect(at('neo4j+s://neo4j:p%40ss@abc123.databases.neo4j.io')).toEqual(['neo4j', 'abc123.databases.neo4j.io', 443, '', 'neo4j', 'p@ss', 'verify'])
    expect(at('bolt://localhost:7687')).toEqual(['neo4j', 'localhost', 7474, '', '', undefined, 'prefer'])
    expect(at('neo4j+ssc://db:7687/movies')).toEqual(['neo4j', 'db', 7473, 'movies', '', undefined, 'require'])
    expect(at('http://localhost:7474/browser/')).toEqual(['neo4j', 'localhost', 7474, '', '', undefined, 'prefer'])
  })
  it('finds the graph in a result', () => {
    const node = (id: string, name: string) => JSON.stringify({ id, labels: ['Person'], properties: { name } })
    const link = JSON.stringify({ id: 'r1', type: 'KNOWS', from: '1', to: '3', properties: {} })
    const graph = readGraph([{ name: 'a', type: 'node' }, { name: 'r', type: 'relationship' }, { name: 'x', type: 'string' }], [[node('1', 'Asha'), link, '{'], [node('2', 'Ravi'), null, null]])!
    expect(graph.nodes.map((n) => [n.id, n.caption, n.bare])).toEqual([['1', 'Asha', undefined], ['2', 'Ravi', undefined], ['3', '', true]])
    expect(readGraph([{ name: '<id>', type: 'string' }, { name: '<labels>', type: 'list<string>' }, { name: 'name', type: 'string' }], [['1', '["A"]', 'x']])!.nodes[0]).toMatchObject({ caption: 'x', labels: ['A'] })
    expect(readGraph([{ name: 'x', type: 'integer' }], [['1']])).toBeNull()
    const placed = placeGraph(graph)
    const away = (a: string, b: string) => Math.hypot(placed.get(a)!.x - placed.get(b)!.x, placed.get(a)!.y - placed.get(b)!.y)
    expect(away('1', '3')).toBeLessThan(away('1', '2'))
    expect(away('1', '3')).toBeGreaterThan(60)
    expect(placeGraph(graph, new Map([['1', { x: 5, y: 6 }]])).get('1')).toEqual({ x: 5, y: 6 })
  })
})
