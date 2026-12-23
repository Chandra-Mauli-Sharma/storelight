import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import { canSummarise } from '../../src/shared/columnSummary'
import type { BrowseRequest, ConnectionProfile, Engine } from '../../src/shared/types'

const profile = (engine: Engine, port: number, user: string, database: string): ConnectionProfile => ({
  id: randomUUID(), name: 'test', engine, host: '127.0.0.1', port, user, database, environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
})
const ROWS = (at: string): string => `(1, 'Pune', 10, '${at}'), (2, 'Pune', 20, '${at}'), (3, 'Delhi', 30, '2026-01-01 00:00:00'), (4, NULL, NULL, NULL), (5, '', 40, '${at}')`
interface Server { name: string; engine: Engine; port: number; user: string; schema: string; password?: string; make: string; home?: string; types: string }
const at = '2026-03-04 05:06:07'
/** `types` makes a table with one column of each kind that is hard to compare. */
const servers: Server[] = [
  ...[33061, 33062].map((port): Server => ({ name: `MySQL ${port}`, engine: 'mysql', port, user: 'root', schema: 'sums', make: `CREATE TABLE t (id int PRIMARY KEY, \`ci ty\` varchar(20), total decimal(9,2), at datetime); INSERT INTO t VALUES ${ROWS(at)}`,
    types: "CREATE TABLE types (a json, b text, c bit(1), d enum('x','y'), e double, f date, g time, h year, i blob, j bigint unsigned); INSERT INTO types VALUES ('{\"a\":1}', 'x', 1, 'x', 1.5, '2026-01-01', '01:02:03', 2026, 'z', 18446744073709551615)" })),
  { name: 'PostgreSQL', engine: 'postgres', port: 54321, user: 'postgres', schema: 'public', make: `CREATE TABLE t (id int PRIMARY KEY, "ci ty" text, total numeric(9,2), at timestamp); INSERT INTO t VALUES ${ROWS(at)}`,
    types: "CREATE TYPE mood AS ENUM ('ok'); CREATE TABLE types (a json, b jsonb, c boolean, d mood, e double precision, f date, g time, h uuid, i bytea, j money, k text[], l inet, m interval, n point, o xml, p int4range, q timestamptz); INSERT INTO types VALUES ('{}', '{}', true, 'ok', 'NaN', '2026-01-01', '01:02', gen_random_uuid(), 'x', 5, '{a}', '1.2.3.4', '1 day', '(1,2)', '<a/>', '[1,2)', now())" },
  { name: 'SQL Server', engine: 'mssql', port: 14331, user: 'sa', schema: 'dbo', password: 'Test-pw-1', make: `CREATE TABLE t (id int PRIMARY KEY, [ci ty] nvarchar(20), total decimal(9,2), at datetime2(0)); INSERT INTO t VALUES ${ROWS(at)}`,
    types: "CREATE TABLE types (a xml, b text, c bit, d uniqueidentifier, e float, f date, g time, h ntext, i varbinary(9), j money, k datetimeoffset, l hierarchyid, m geography, n sql_variant, o image); INSERT INTO types VALUES ('<a/>', 'x', 1, NEWID(), 1.5, '2026-01-01', '01:02', N'y', 0x01, 5, SYSDATETIMEOFFSET(), '/1/', geography::Point(1, 2, 4326), 5, 0x01)" },
  { name: 'ClickHouse', engine: 'clickhouse', port: 18123, user: 'root', schema: 'sums', make: `CREATE TABLE t (id UInt64, \`ci ty\` Nullable(String), total Nullable(Decimal(9,2)), at Nullable(DateTime)) ENGINE = MergeTree ORDER BY id; INSERT INTO t VALUES ${ROWS(at)}`,
    types: "CREATE TABLE types (a Array(String), b Map(String, Int64), c Bool, d Tuple(Int32, String), e Float64, f Date, g JSON, h UUID, i Enum8('n' = 1), j LowCardinality(Nullable(String)), k IPv4, l UInt256) ENGINE = MergeTree ORDER BY tuple(); INSERT INTO types VALUES (['a'], {'k': 1}, true, (1, 'x'), nan, '2026-01-01', '{}', generateUUIDv4(), 'n', NULL, '1.2.3.4', 5)" },
  { name: 'MongoDB', engine: 'mongodb', port: 27018, user: 'root', schema: 'sums', home: 'admin', make: `db.t.insertMany([{ _id: 1, "ci ty": "Pune", total: 10, at: ISODate("2026-03-04T05:06:07Z") }, { _id: 2, "ci ty": "Pune", total: 20, at: ISODate("2026-03-04T05:06:07Z") }, { _id: 3, "ci ty": "Delhi", total: 30, at: ISODate("2026-01-01T00:00:00Z") }, { _id: 4, "ci ty": null }, { _id: 5, "ci ty": "", total: 40, at: ISODate("2026-03-04T05:06:07Z") }])`,
    types: 'db.types.insertMany([{ a: [1, 2], b: { x: 1 }, c: true, d: 1.5, e: ObjectId() }, { a: "mixed", d: "text" }])' },
]
const ask = (schema: string, table: string, more: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema, table, filters: [], rawWhere: '', sort: null, limit: 50, offset: 0, ...more })

describe.each(servers)('$name', (s) => {
  let ws: Workspace
  const secrets = { password: s.password ?? 'testpw' }
  const run = async (on: Workspace, database: string, script: string): Promise<void> => {
    const report = await on.run('t', script, { database, maxRows: 10, manualCommit: false })
    const bad = report.outcomes.find((o) => o.error)
    if (bad) throw new Error(`${bad.sql}: ${bad.error!.message}`)
  }
  const clean = async (create: boolean): Promise<void> => {
    if (s.engine === 'mongodb') return run(new Workspace(profile(s.engine, s.port, s.user, 'sums'), secrets), 'sums', 'db.t.drop(); db.types.drop()')
    const setup = new Workspace(profile(s.engine, s.port, s.user, s.home ?? ''), secrets)
    await run(setup, '', 'DROP DATABASE IF EXISTS sums')
    if (create) await run(setup, '', 'CREATE DATABASE sums')
    await setup.close()
  }
  beforeAll(async () => {
    await clean(true)
    ws = new Workspace(profile(s.engine, s.port, s.user, 'sums'), secrets)
    await run(ws, 'sums', s.make)
    await run(ws, 'sums', s.types)
  })
  afterAll(async () => { await ws.close(); await clean(false) })
  const summary = async (table: string, column: string, more: Partial<BrowseRequest> = {}) => ws.summarizeColumn(randomUUID(), 'sums', ask(s.schema, table, more), await ws.describe('sums', s.schema, table), column)

  it('counts what a column holds', async () => {
    expect(await summary('t', 'ci ty')).toMatchObject({ total: 5, empty: 1, different: 3, low: null, average: null, exact: true, top: [{ value: 'Pune', count: 2 }, { count: 1 }, { count: 1 }] })
    const total = await summary('t', 'total')
    expect(total).toMatchObject({ total: 5, empty: 1, different: 4 })
    expect([total.low, total.high, total.average].map(Number)).toEqual([10, 40, 25])
    const day = await summary('t', 'at')
    expect(day).toMatchObject({ empty: 1, different: 2, low: expect.stringContaining('2026-01-01'), high: expect.stringContaining('05:06:07'), top: [{ count: 3 }, { count: 1 }] })
  })
  it('counts only the rows that pass the filter', async () => {
    expect(await summary('t', 'ci ty', { filters: [{ column: 'total', op: '>', value: '15' }] })).toMatchObject({ total: 3, empty: 0, different: 3 })
    expect(await summary('t', 'total', { filters: [{ column: 'id', op: '=', value: '99' }], ...(s.engine === 'mongodb' ? { filters: [{ column: '_id', op: '=', value: '99' }] } : {}) })).toMatchObject({ total: 0, empty: 0, different: 0, low: null, high: null, average: null, top: [] })
  })
  it('gives a value that finds the same rows', async () => {
    const detail = await ws.describe('sums', s.schema, 't')
    for (const name of ['ci ty', 'total', 'at']) {
      for (const { value, count } of (await summary('t', name)).top) {
        expect([name, value, await ws.count('c', 'sums', ask(s.schema, 't', { filters: [{ column: name, op: '=', value }] }), detail)]).toEqual([name, value, String(count)])
      }
    }
  })
  it('copes with every type', async () => {
    const detail = await ws.describe('sums', s.schema, 'types')
    const failed: string[] = []
    for (const c of detail.columns.filter((x) => canSummarise(x.kind, s.engine) && !x.name.includes('.'))) {
      await summary('types', c.name).then((r) => { if (r.top.length !== (r.different ? Math.min(r.different, 10) : 0)) failed.push(`${c.name} ${c.type}: ${JSON.stringify(r)}`) }, (e: Error) => failed.push(`${c.name} ${c.type} ${c.kind}: ${e.message}`))
    }
    expect(failed).toEqual([])
  })
})
