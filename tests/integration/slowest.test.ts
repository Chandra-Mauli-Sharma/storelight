import { afterAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile, Engine, SlowQueries } from '../../src/shared/types'

const SERVERS: { name: string; engine: Engine; port: number; user: string; password: string; database: string }[] = [
  { name: 'MySQL', engine: 'mysql', port: 33061, user: 'root', password: 'testpw', database: 'shop' },
  { name: 'PostgreSQL', engine: 'postgres', port: 54321, user: 'postgres', password: 'testpw', database: 'shop' },
  { name: 'SQL Server', engine: 'mssql', port: 14331, user: 'sa', password: 'Test-pw-1', database: 'master' },
  { name: 'Oracle', engine: 'oracle', port: 11521, user: 'system', password: 'testpw', database: 'FREEPDB1' },
  { name: 'ClickHouse', engine: 'clickhouse', port: 18123, user: 'root', password: 'testpw', database: 'shop' },
]
const open = (s: Omit<typeof SERVERS[number], 'name'>): Workspace => new Workspace({
  id: 'x', name: 'test', host: '127.0.0.1', ...s, environment: 'development', readOnly: false, tls: { mode: s.engine === 'clickhouse' ? 'disable' : 'prefer', caPath: '', certPath: '', keyPath: '' },
  ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 30_000,
} satisfies ConnectionProfile, { password: s.password })
const run = async (w: Workspace, database: string, sql: string): Promise<void> => {
  const failed = (await w.run('t', sql, { database, maxRows: 10, manualCommit: false })).outcomes.find((o) => o.error)
  if (failed) throw new Error(failed.error!.message)
}

describe.each(SERVERS)('the slowest queries of $name', ({ name: _name, ...server }) => {
  const w = open(server)
  afterAll(() => w.close())
  it('adds up the runs of one statement, whatever its values are', async () => {
    const at = server.engine === 'oracle' || server.engine === 'mssql' ? '' : server.database
    if (server.engine === 'postgres') await run(w, at, 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements')
    // Other tests leave more than a hundred slower ones.
    if (server.engine === 'clickhouse') { await run(w, at, 'SYSTEM FLUSH LOGS'); await run(w, at, 'TRUNCATE TABLE IF EXISTS system.query_log') }
    // A table of its own, so that runs of this test are told apart. Every row is joined with every other to take a moment.
    const table = `${server.engine === 'mssql' ? 'tempdb.dbo.' : ''}slow_${process.pid}`
    await run(w, at, `CREATE TABLE ${table} (n int${server.engine === 'clickhouse' ? ') ENGINE = Memory' : ')'}`)
    try {
      await run(w, at, server.engine === 'oracle' ? `INSERT INTO ${table} SELECT LEVEL FROM dual CONNECT BY LEVEL <= 120` : `INSERT INTO ${table} VALUES ${Array.from({ length: 120 }, (_, i) => `(${i})`).join(', ')}`)
      for (const n of [1, 2, 3]) await run(w, at, `SELECT count(*) FROM ${table} a, ${table} b, ${table} c WHERE a.n + b.n + c.n > ${server.engine === 'oracle' ? 7 : n}`)
    } finally { await run(w, at, `DROP TABLE ${table}`) }
    // ClickHouse writes its list every few seconds.
    if (server.engine === 'clickhouse') await run(w, at, 'SYSTEM FLUSH LOGS')
    const found = await w.slowest('s', at)
    expect(found.missing).toBeUndefined()
    const all = found.queries
    expect(all.length).toBeGreaterThan(0)
    expect(all.map((q) => q.ms)).toEqual(all.map((q) => q.ms).toSorted((a, b) => b - a))
    expect(found.total).toBeGreaterThanOrEqual(all.reduce((n, q) => n + q.ms, 0) - 0.01)
    for (const q of all) expect(q.sql).not.toMatch(/dm_exec_query_stats|pg_stat_statements s|V\$SQLAREA|query_log/i)
    const mine = all.find((q) => /^select count/i.test(q.sql) && q.sql.includes(`slow_${process.pid}`))
    expect(mine).toMatchObject({ calls: 3 })
    expect(mine!.read).toBeGreaterThan(0)
  })
})
it('says how to turn it on where the server does not count', async () => {
  const w = open({ engine: 'mysql', port: 33062, user: 'root', password: 'testpw', database: 'shop' })
  const found: SlowQueries = await w.slowest('s', 'shop')
  await w.close()
  expect(found.queries).toEqual([])
  expect(found.missing!.message).toContain('performance_schema = ON')
})
