import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { StreamSink } from '../../src/core/driver'
import { Workspace } from '../../src/core/workspace'
import { cypherFields } from '../../src/shared/cypher'
import { TableGuess } from '../../src/shared/guess'
import { readPlan } from '../../src/shared/plan'
import { dropSql } from '../../src/shared/routines'
import type { BrowseRequest, Cell, ConnectionProfile, ResultColumn, RowChange } from '../../src/shared/types'

const spaces: Workspace[] = []
const open = (more: Partial<ConnectionProfile> = {}, password = 'testpassword'): Workspace => {
  const space = new Workspace({
    id: randomUUID(), name: 'test', engine: 'neo4j', host: '127.0.0.1', port: 17474, user: 'neo4j', database: '', environment: 'development', readOnly: false,
    tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 5000, statementTimeoutMs: 0, ...more,
  }, password ? { password } : {})
  spaces.push(space)
  return space
}
const db = open()
const P = `Person ${process.pid}`
const K = `KNOWS ${process.pid}`
const run = async (script: string, on = db, maxRows = 1000) => (await on.run('t', script, { database: 'neo4j', maxRows, manualCommit: false })).outcomes
const one = async (sql: string, on = db, maxRows = 1000) => { const o = (await run(sql, on, maxRows)).at(-1)!; if (o.error) throw new Error(o.error.message); return o.results[0]! }
const ask = (more: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema: 'nodes', table: P, filters: [], rawWhere: '', sort: null, limit: 10, offset: 0, ...more })
const about = (schema = 'nodes', name = P) => db.describe('neo4j', schema, name)
const page = async (more: Partial<BrowseRequest> = {}) => db.browse('b', 'neo4j', ask(more), await about(more.schema, more.table))
const names = async (more: Partial<BrowseRequest>) => { const { result } = await page(more); const i = result.columns.findIndex((c) => c.name === 'name'); return result.rows.map((r) => r[i]) }

beforeAll(async () => {
  await one(`CREATE (a:\`${P}\` {name: 'Asha', age: 30, big: 9007199254740993, score: 1.5, ok: true, born: date('1990-01-31'), at: datetime('2026-01-31T10:00:00+05:30'), seen: localdatetime('2026-01-31T10:00:00'), took: duration('P1DT2H'), home: point({latitude: 18.5, longitude: 73.8}), tags: ['x', 'y'], mix: 5})
    CREATE (b:\`${P}\`:Admin {name: "Zoë's 100%", age: 41, mix: 'five'}) CREATE (c:\`${P}\` {name: 'Ravi', age: 30})
    CREATE (a)-[:\`${K}\` {since: 2020}]->(b), (b)-[:\`${K}\`]->(c), (c)-[:\`${K}\` {since: 2021}]->(c)`)
  await one(`CREATE CONSTRAINT own_${process.pid} FOR (n:\`${P}\`) REQUIRE n.name IS UNIQUE`)
  await one(`CREATE INDEX age_${process.pid} FOR (n:\`${P}\`) ON (n.age)`)
})
afterAll(async () => {
  await run(`DROP CONSTRAINT own_${process.pid}; DROP INDEX age_${process.pid}; MATCH (n:\`${P}\`) DETACH DELETE n; MATCH (n:Imported) DETACH DELETE n`)
  await Promise.all(spaces.map((s) => s.close()))
})

describe('Neo4j', () => {
  it('connects and looks around', async () => {
    expect(await db.connect()).toMatchObject({ flavor: 'Neo4j', databases: ['neo4j'], schemas: ['nodes', 'relationships'] })
    expect((await db.catalog('neo4j', (s) => s.listObjects('nodes'))).find((o) => o.name === P)).toMatchObject({ kind: 'table', rowEstimate: 3 })
    expect((await db.catalog('neo4j', (s) => s.listObjects('relationships'))).find((o) => o.name === K)).toMatchObject({ rowEstimate: 3 })
    const detail = await about()
    expect(Object.fromEntries(detail.columns.map((c) => [c.name, c.type]))).toEqual({
      '<id>': 'string', '<labels>': 'list<string>', age: 'integer', at: 'zoned datetime', big: 'integer', born: 'date', home: 'point', mix: 'mixed', name: 'string', ok: 'boolean', score: 'float', seen: 'local datetime', tags: 'list<string>', took: 'duration',
    })
    expect(detail.referencedBy.map((r) => [r.table, r.columns[0]]).sort()).toEqual([[K, '<from>'], [K, '<to>']])
    expect(detail.indexes.map((i) => [i.columns.join(), i.unique]).sort()).toEqual([['age', false], ['name', true]])
    const link = await about('relationships', K)
    expect(link.foreignKeys.map((f) => [f.columns[0], f.refTable])).toEqual([['<from>', P], ['<to>', P]])
    const drawn = await db.catalog('neo4j', (s) => s.diagram('nodes'))
    expect(drawn.keys).toContainEqual({ table: P, columns: [K], refTable: P, refColumns: [''] })
    expect((await db.catalog('neo4j', (s) => s.columnNames('relationships')))[K]).toEqual(['since'])
    expect(await db.catalog('neo4j', (s) => s.definition('nodes', { name: P, kind: 'table' }))).toMatch(/CREATE CONSTRAINT[\s\S]*CREATE RANGE INDEX/)
  })

  it('shows, sorts, filters, counts and searches nodes', async () => {
    const { result, hasMore } = await page({ limit: 1, sort: { column: 'name', descending: false } })
    expect(hasMore).toBe(true)
    const row = Object.fromEntries(result.columns.map((c, i) => [c.name, result.rows[0]![i]]))
    expect(row).toMatchObject({ '<labels>': `["${P}"]`, name: 'Asha', big: '9007199254740993', score: '1.5', ok: 'true', born: '1990-01-31', tags: '["x","y"]', home: 'SRID=4326;POINT (73.8 18.5)', took: 'P1DT2H' })
    const is = async (column: string, op: BrowseRequest['filters'][number]['op'], value: string) => names({ filters: [{ column, op, value }], sort: { column: 'name', descending: false } })
    expect(await is('age', '=', '30')).toEqual(['Asha', 'Ravi'])
    expect(await is('name', 'contains', "zoë's 100%")).toEqual(["Zoë's 100%"])
    expect(await is('age', 'in', '41, 7')).toEqual(["Zoë's 100%"])
    expect(await is('mix', '=', '5')).toEqual(['Asha'])
    expect(await is('mix', '=', 'five')).toEqual(["Zoë's 100%"])
    expect(await is('born', '>', '1989-01-01')).toEqual(['Asha'])
    expect(await is('at', '<', '2026-02-01T00:00:00Z')).toEqual(['Asha'])
    expect(await is('tags', '=', 'x')).toEqual(['Asha'])
    expect(await is('tags', 'contains', 'Y')).toEqual(['Asha'])
    expect(await is('<labels>', '=', 'Admin')).toEqual(["Zoë's 100%"])
    expect(await is('score', 'is null', '')).toEqual(['Ravi', "Zoë's 100%"])
    expect(await names({ rawWhere: 'n.age > 35 // old' })).toEqual(["Zoë's 100%"])
    const id = String((await page({ filters: [{ column: 'name', op: '=', value: 'Ravi' }] })).result.rows[0]![0])
    expect(await is('<id>', '=', id)).toEqual(['Ravi'])
    expect(await db.count('b', 'neo4j', ask({ rawWhere: 'n.age = 30' }), await about())).toBe('2')
    expect((await page({ schema: 'relationships', table: K, filters: [{ column: '<from>', op: '=', value: id }] })).result.rows).toEqual([[expect.any(String), id, id, '2021']])
    const found = await db.find('f', 'neo4j', await about(), { text: 'zo', exact: false })
    expect(found).toMatchObject([{ column: 'name', rows: 1, samples: ["Zoë's 100%"] }])
    expect((await db.find('f', 'neo4j', await about(), { text: 'y', exact: false })).map((f) => f.column).sort()).toEqual(['tags'])
    expect(await db.summarizeColumn('c', 'neo4j', ask(), await about(), 'age')).toMatchObject({ total: 3, empty: 0, different: 2, low: '30', high: '41', top: [{ value: '30', count: 2 }, { value: '41', count: 1 }] })
  })

  it('saves changes together, or none of them', async () => {
    const detail = await about()
    const { result } = await page({ filters: [{ column: 'name', op: '=', value: 'Asha' }] })
    const key = { '<id>': result.rows[0]![0] as string }
    const save = (changes: RowChange[], d = detail) => db.applyChanges('e', 'neo4j', changes, d)
    await save([{ type: 'update', key, set: { age: '31', score: '2', born: '1991-02-01', at: '2026-01-31T11:00:00+05:30', took: 'PT3H', home: 'SRID=7203;POINT (1 2.5)', tags: '["it\'s"]', mix: null }, before: { age: '30', mix: '5' } }])
    const now = await one(`MATCH (n:\`${P}\` {name: 'Asha'}) RETURN n.age, n.score, n.born, n.took, n.home, n.tags, n.mix`)
    expect(now.rows).toEqual([['31', '2.0', '1991-02-01', 'PT3H', 'SRID=7203;POINT (1.0 2.5)', '["it\'s"]', null]])
    await expect(save([{ type: 'update', key, set: { age: '50' }, before: { age: '30' } }])).rejects.toThrow('changed or deleted by someone else')
    expect(() => save([{ type: 'update', key, set: { age: 'old' }, before: {} }])).toThrow('not a whole number')
    // The second of these breaks the constraint, so the first is not saved either.
    await expect(save([{ type: 'insert', values: { name: 'New', age: '1' } }, { type: 'insert', values: { name: 'Asha' } }])).rejects.toThrow(/already exists/)
    await expect(save([{ type: 'delete', key, before: {} } as RowChange])).rejects.toThrow('DETACH DELETE')
    expect(await db.count('b', 'neo4j', ask(), detail)).toBe('3')
    const { result: ravi } = await page({ filters: [{ column: 'name', op: '=', value: 'Ravi' }] })
    const links = await about('relationships', K)
    await save([{ type: 'insert', values: { '<from>': key['<id>'], '<to>': ravi.rows[0]![0] as string, since: '1999' } }], links)
    const made = (await page({ schema: 'relationships', table: K, rawWhere: 'r.since = 1999' })).result
    expect(made.rows).toHaveLength(1)
    await save([{ type: 'delete', key: { '<id>': made.rows[0]![0] as string } }], links)
    await save([{ type: 'insert', values: { name: "O'Neil \\u0041\n2", age: '3' } }])
    expect((await one(`MATCH (n:\`${P}\` {age: 3}) RETURN n.name`)).rows).toEqual([["O'Neil \\u0041\n2"]])
    await one(`MATCH (n:\`${P}\` {age: 3}) DELETE n`)
  })

  it('runs queries', async () => {
    const [first, second] = await run(`RETURN 1 AS a, 'x;y' AS b; // done\nMATCH p = (:\`${P}\` {name: "Asha"})-[r]->(b) RETURN r, b, p`)
    expect(first!.results[0]!.rows).toEqual([['1', 'x;y']])
    expect(second!.results[0]!.columns.map((c) => c.type)).toEqual(['relationship', 'node', 'path'])
    expect(JSON.parse(second!.results[0]!.rows[0]![1] as string)).toMatchObject({ labels: expect.arrayContaining(['Admin']), properties: { age: 41 } })
    const [bad] = await run('MATCH (n)\nRETUR n')
    expect(bad!.error).toMatchObject({ position: 10 })
    expect(bad!.error!.message).toMatch(/^Invalid input 'RETUR'/)
    const made = await one('CREATE (n:Imported {a: 1})-[:T]->(:Imported)')
    expect(made).toMatchObject({ affected: 3, notices: ['2 nodes created, 1 relationship created, 1 property set, 2 labels added.'] })
    expect((await one('UNWIND range(1, 1000000) AS x RETURN x', db, 10))).toMatchObject({ truncated: true, rows: { length: 10 } })
    expect((await one('MATCH (n:Imported) DETACH DELETE n')).affected).toBe(3)
    const plan = await one(`EXPLAIN MATCH (n:\`${P}\`) WHERE n.score > 1 RETURN n`)
    const [top] = readPlan(plan.columns.map((c) => c.name), plan.rows as string[][], 'neo4j')
    expect(top).toMatchObject({ title: 'Produce results' })
    const all = [top!]; for (const p of all) all.push(...p.children)
    expect(all.some((p) => p.fullScan)).toBe(true)
    const measured = await one(`PROFILE MATCH (n:\`${P}\`) RETURN n`)
    expect(readPlan(['plan'], measured.rows as string[][], 'neo4j')[0]).toMatchObject({ actualRows: 3 })
    await expect(one(':use neo4j')).rejects.toThrow('Neo4j Browser')
  })

  it('stops a query, also on the server', async () => {
    const space = open()
    await space.connect()
    const running = space.run('t', 'UNWIND range(1, 3000000000) AS x WITH x WHERE x % 7 = 9 RETURN count(x) AS stopMe', { database: 'neo4j', maxRows: 10, manualCommit: false })
    await new Promise((r) => setTimeout(r, 1200))
    expect((await db.catalog('neo4j', (s) => s.processes!())).some((p) => p.sql.endsWith('AS stopMe'))).toBe(true)
    await space.cancel('t')
    expect((await running).outcomes[0]!.error).toMatchObject({ code: 'CANCELLED' })
    await expect.poll(async () => (await db.catalog('neo4j', (s) => s.processes!())).some((p) => p.sql.endsWith('AS stopMe')), { timeout: 10_000 }).toBe(false)
    const slow = open({ statementTimeoutMs: 700 })
    expect((await run('UNWIND range(1, 3000000000) AS x WITH x WHERE x % 7 = 9 RETURN count(x)', slow))[0]!.error).toMatchObject({ code: 'TIMEOUT' })
  })

  it('exports and imports', async () => {
    const taken: { columns: ResultColumn[]; rows: Cell[][] } = { columns: [], rows: [] }
    const sink = { columns: (c: ResultColumn[]) => { taken.columns = c }, rows: (r: Cell[][]) => { taken.rows.push(...r) } } as unknown as StreamSink
    await db.catalog('neo4j', (s) => s.stream(`MATCH (n:\`${P}\`) RETURN n`, sink, new AbortController().signal))
    expect(taken.rows).toHaveLength(3)
    expect(taken.columns.map((c) => c.name)).toContain('score')
    const guess = new TableGuess(['name', 'n', 'x', 'day', 'flag'], 'neo4j')
    const rows = Array.from({ length: 5000 }, (_, i) => [`it's ${i}`, String(i), i % 2 ? '1.5' : null, '2026-01-31', 'true'])
    guess.add(rows)
    const draft = guess.draft('Imported')
    const detail = { schema: 'nodes', name: 'Imported', kind: 'table' as const, indexes: [], foreignKeys: [], referencedBy: [], rowKey: ['<id>'], columns: cypherFields(draft) }
    const started = Date.now()
    expect(await db.importRows('neo4j', detail, draft.columns.map((c) => c.name), (async function* () { yield rows })(), new AbortController().signal, () => {})).toBe(5000)
    console.log('import ms', Date.now() - started)
    expect((await one("MATCH (n:Imported {n: 4999}) RETURN n.name, n.x, n.day = date('2026-01-31'), n.flag")).rows).toEqual([["it's 4999", '1.5', 'true', 'true']])
    await db.applySchema('neo4j', [dropSql('neo4j', 'nodes', { name: 'Imported', kind: 'table' })])
    expect((await db.catalog('neo4j', (s) => s.listObjects('nodes'))).some((o) => o.name === 'Imported')).toBe(false)
  }, 90_000)

  it('keeps a read-only connection from writing, and says what is wrong with a sign-in', async () => {
    const reader = open({ readOnly: true })
    await expect(run('CREATE (n:Imported)', reader)).rejects.toThrow('read-only')
    expect((await one('MATCH (n) RETURN count(n) > 0 AS yes', reader)).rows).toEqual([['true']])
    await expect(open({}, 'wrong').connect()).rejects.toThrow('did not accept')
    await expect(open({ port: 15984, user: 'root' }, 'testpw').connect()).rejects.toThrow('not Neo4j')
    expect(await db.resultSource('neo4j', `MATCH (n:\`${P}\`) WHERE n.age > 1 RETURN n LIMIT 5`, (await one(`MATCH (n:\`${P}\`) RETURN n LIMIT 5`)).columns)).toMatchObject({ detail: { name: P, rowKey: ['<id>'] } })
  })
})
