import { fork } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { Workspace } from '../../src/core/workspace'
import { buildSql, EMPTY_BUILD, type Built } from '../../src/shared/build'
import { mainSchema, type Cell, type ConnectionProfile, type Engine, type TableDetail } from '../../src/shared/types'

setSqliteProcess(() => {
  const child = fork(join(import.meta.dirname, '../../src/core/sqliteHost.ts'), { silent: true })
  return {
    send: (m) => void child.send(m), onMessage: (l) => void child.on('message', (m) => l(m as HostReply)),
    onExit: (l) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
})
const folder = mkdtempSync(join(tmpdir(), 'build-'))
writeFileSync(join(folder, 'build.db'), '')
afterAll(() => rmSync(folder, { recursive: true, force: true }))
const at = (engine: Engine, port: number, user: string, database: string): ConnectionProfile => ({
  id: engine, name: 'test', engine, host: engine === 'sqlite' ? '' : '127.0.0.1', port, user, database, environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
})
const time = { mysql: 'datetime', postgres: 'timestamp', sqlite: 'datetime', mssql: 'datetime2', clickhouse: 'DateTime' }
const end = { mysql: '', postgres: '', sqlite: '', mssql: '', clickhouse: ' ENGINE = MergeTree ORDER BY id' }
const text = { mysql: 'varchar(50)', postgres: 'varchar(50)', sqlite: 'varchar(50)', mssql: 'nvarchar(50)', clickhouse: 'String' }

describe.each([
  { name: 'MySQL', engine: 'mysql', profile: at('mysql', 33061, 'root', 'shop'), password: 'testpw' },
  { name: 'MariaDB', engine: 'mysql', profile: at('mysql', 33062, 'root', 'shop'), password: 'testpw' },
  { name: 'PostgreSQL', engine: 'postgres', profile: at('postgres', 54321, 'postgres', 'shop'), password: 'testpw' },
  { name: 'SQL Server', engine: 'mssql', profile: at('mssql', 14331, 'sa', 'tempdb'), password: 'Test-pw-1' },
  { name: 'ClickHouse', engine: 'clickhouse', profile: at('clickhouse', 18123, 'root', 'default'), password: 'testpw' },
  { name: 'SQLite', engine: 'sqlite', profile: { ...at('sqlite', 1, '', ''), file: join(folder, 'build.db') }, password: '' },
] as const)('built queries on $name', ({ engine, profile, password }) => {
  let ws: Workspace
  const schema = engine === 'mysql' ? 'shop' : engine === 'clickhouse' ? 'default' : engine === 'sqlite' ? 'main' : mainSchema(engine, [])
  const details = new Map<string, TableDetail>()
  const drop = 'DROP TABLE IF EXISTS build_orders; DROP TABLE IF EXISTS build_people;'
  const run = async (sql: string): Promise<Cell[][]> => {
    const { outcomes } = await ws.run('t', sql, { database: '', maxRows: 100, manualCommit: false })
    const bad = outcomes.find((o) => o.error)
    if (bad) throw new Error(`${bad.error!.message}\n${sql}`)
    return outcomes.at(-1)!.results.at(-1)?.rows ?? []
  }
  const rows = (part: Partial<Built>): Promise<Cell[][]> => run(buildSql({ ...EMPTY_BUILD, ...part }, engine, schema, (as, column) => details.get(as)!.columns.find((c) => c.name === column)!.kind)!)
  beforeAll(async () => {
    ws = new Workspace(profile, { password })
    await run(`${drop} CREATE TABLE build_people (id int PRIMARY KEY, name ${text[engine]})${end[engine]}; CREATE TABLE build_orders (id int PRIMARY KEY, person int, total decimal(10,2), made ${time[engine]}, ${engine === 'mysql' ? '`order`' : engine === 'mssql' ? '[order]' : '"order"'} int)${end[engine]};
      INSERT INTO build_people VALUES (1, 'Ann'), (2, 'Bo'), (3, 'Cy');
      INSERT INTO build_orders VALUES (1, 1, 10.5, '2026-01-05 10:00:00', 1), (2, 1, 4.5, '2026-01-20 10:00:00', 2), (3, 2, 7, '2026-02-01 10:00:00', 3), (4, 2, 1, '2026-02-01 11:00:00', 4);`)
    for (const [as, name] of [['orders', 'build_orders'], ['people', 'build_people']] as const) details.set(as, await ws.catalog('', (s) => s.describeTable(schema, name)))
  })
  afterAll(async () => { await run(drop); await ws.close() })
  const orders = { as: 'orders', schema, name: 'build_orders' }
  const people = { as: 'people', schema, name: 'build_people', join: { all: false, with: 'orders', on: [{ own: 'id', other: 'person' }] } }

  it('joins, sums up and filters the sums', async () => {
    const month = await rows({
      tables: [orders, people],
      columns: [{ id: 'm', table: 'orders', column: 'made', how: 'month', sort: 'down' }, { id: 'n', table: 'people', column: 'name', how: 'value' }, { id: 's', table: 'orders', column: 'total', how: 'sum' }, { id: 'c', table: 'orders', column: '', how: 'count' }],
      filters: [{ id: '1', on: { table: 'orders', column: 'total' }, op: '>=', value: '4' }, { id: '2', on: { pick: 's' }, op: '>', value: '5' }],
    })
    expect(month.map((r) => [r[0], r[1], Number(r[2]), r[3]])).toEqual([['2026-02', 'Bo', 7, '1'], ['2026-01', 'Ann', 15, '2']])
  })
  it('groups by day and year, and keeps rows without a match', async () => {
    const day = await rows({ tables: [orders], columns: [{ id: 'd', table: 'orders', column: 'made', how: 'day', sort: 'up' }, { id: 'a', table: 'orders', column: 'total', how: 'max' }], limit: 1 })
    expect(day.map((r) => [String(r[0]).slice(0, 10), Number(r[1])])).toEqual([['2026-01-05', 10.5]])
    expect(await rows({ tables: [orders], columns: [{ id: 'y', table: 'orders', column: 'made', how: 'year' }, { id: 'p', table: 'orders', column: 'person', how: 'different' }] })).toEqual([['2026', '2']])
    const all = await rows({ tables: [{ ...people, join: undefined }, { ...orders, join: { all: true, with: 'people', on: [{ own: 'person', other: 'id' }] } }], columns: [{ id: 'n', table: 'people', column: 'name', how: 'value', sort: 'up' }, { id: 'o', table: 'orders', column: 'order', how: 'count' }] })
    expect(all.map((r) => r[0])).toEqual(['Ann', 'Bo', 'Cy'])
  })
  it('finds text, and takes one condition of several', async () => {
    const found = await rows({ tables: [orders], columns: [{ id: 'o', table: 'orders', column: 'order', how: 'value', sort: 'down' }], filters: [{ id: '1', on: { table: 'orders', column: 'id' }, op: 'in', value: '1, 2' }, { id: '2', on: { table: 'orders', column: 'made' }, op: '<', value: '2026-01-10' }, { id: '3', on: { table: 'orders', column: 'person' }, op: 'is null', value: '' }], any: true })
    expect(found).toEqual([['2'], ['1']])
    expect(await rows({ tables: [{ ...people, join: undefined }], different: true, columns: [{ id: 'n', table: 'people', column: 'name', how: 'value' }], filters: [{ id: '1', on: { table: 'people', column: 'name' }, op: 'contains', value: 'N' }] })).toEqual([['Ann']])
  })
})
