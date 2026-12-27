import { afterAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile, Engine } from '../../src/shared/types'

const SERVERS: { name: string; engine: Engine; port: number; user: string; password: string; database: string }[] = [
  { name: 'MySQL', engine: 'mysql', port: 33061, user: 'root', password: 'testpw', database: 'shop' },
  { name: 'MariaDB', engine: 'mysql', port: 33062, user: 'root', password: 'testpw', database: 'shop' },
  { name: 'PostgreSQL', engine: 'postgres', port: 54321, user: 'postgres', password: 'testpw', database: 'shop' },
  { name: 'SQL Server', engine: 'mssql', port: 14331, user: 'sa', password: 'Test-pw-1', database: 'tempdb' },
  { name: 'Oracle', engine: 'oracle', port: 11521, user: 'system', password: 'testpw', database: 'FREEPDB1' },
]
const open = (s: Omit<typeof SERVERS[number], 'name'>): Workspace => new Workspace({
  id: 'x', name: 'test', host: '127.0.0.1', ...s, environment: 'development', readOnly: false, tls: { mode: s.engine === 'clickhouse' ? 'disable' : 'prefer', caPath: '', certPath: '', keyPath: '' },
  ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 30_000,
} satisfies ConnectionProfile, { password: s.password })

describe.each(SERVERS)('why $name is slow', ({ name, ...server }) => {
  const w = open(server)
  const at = server.engine === 'oracle' ? '' : server.database
  const run = async (tab: string, sql: string, manualCommit = false): Promise<void> => {
    const failed = (await w.run(tab, sql, { database: at, maxRows: 10, manualCommit })).outcomes.find((o) => o.error)
    if (failed) throw new Error(failed.error!.message)
  }
  const table = `why_${name.toLowerCase().replace(' ', '_')}_${process.pid}`
  afterAll(async () => { await run('end', `DROP TABLE ${table}`).catch(() => {}); await w.close() })

  it('names the one that holds a lock, and the query and the table that take the time', async () => {
    const { engine } = server
    if (engine === 'postgres') await run('a', 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements')
    await run('a', `CREATE TABLE ${table} (id int, kind int)`)
    const many = engine === 'oracle' ? `INSERT INTO ${table} SELECT LEVEL, MOD(LEVEL, 7) FROM dual CONNECT BY LEVEL <= 60000`
      : engine === 'postgres' ? `INSERT INTO ${table} SELECT n, n % 7 FROM generate_series(1, 60000) n`
      : engine === 'mssql' ? `INSERT INTO ${table} SELECT TOP 60000 ROW_NUMBER() OVER (ORDER BY (SELECT 1)), 1 FROM sys.all_columns a CROSS JOIN sys.all_columns b`
      : `INSERT INTO ${table} SELECT a.n * 245 + b.n, b.n % 7 FROM (SELECT ROW_NUMBER() OVER () n FROM information_schema.COLLATIONS LIMIT 245) a, (SELECT ROW_NUMBER() OVER () n FROM information_schema.COLLATIONS LIMIT 245) b`
    await run('a', many)

    let going = true
    const busy = (async () => { while (going) await run('busy', `SELECT count(*) FROM ${table}${engine === 'oracle' ? ', (SELECT LEVEL n FROM dual CONNECT BY LEVEL <= 90)' : ''} WHERE id = ${Math.floor(Math.random() * 1000)}${engine === 'oracle' ? ' OR MOD(id, 7) = n' : ''}`) })()
    const found = await w.whySlow('why', at)
    going = false
    await busy
    if (name !== 'MariaDB') {
      expect(found.busy).toBeGreaterThan(0)
      const hot = found.causes.find((c) => c.kind === 'hot' && c.query!.sql.toLowerCase().includes(table))
      expect(hot, JSON.stringify(found)).toBeDefined()
      expect(hot!.query!.calls).toBeGreaterThan(1)
    } else expect(found.unseen.join()).toContain('does not count')
    if (engine !== 'oracle' && name !== 'MariaDB') expect(found.causes.find((c) => c.kind === 'scan')?.table?.name, JSON.stringify(found)).toBe(table)
    if (engine !== 'postgres' && name !== 'MariaDB') expect(found.causes.some((c) => c.kind === 'altered' && c.title.toLowerCase().includes(table)), JSON.stringify(found.causes)).toBe(true)

    // Someone changes a row and goes for lunch.
    await run('lunch', `UPDATE ${table} SET kind = 8 WHERE id = 5`, true)
    const waits = run('waits', `UPDATE ${table} SET kind = 9 WHERE id = 5`)
    const stuck = await w.whySlow('why', at)
    await w.endTransaction('lunch', 'rollback')
    await waits
    const [first] = stuck.causes
    expect(first, JSON.stringify(stuck)).toMatchObject({ kind: 'lock' })
    expect(first!.title).toMatch(/holds a lock that one other connection waits for$/)
    expect(first!.process!.state).toBe('transaction')
  }, 60_000)
})
