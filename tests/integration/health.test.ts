import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import { HealthKeeper } from '../../src/main/health'
import { pointFrom } from '../../src/shared/health'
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

describe.each(SERVERS)('the health of $name', ({ name: _name, ...server }) => {
  const w = open(server)
  afterAll(() => w.close())
  it('tells what the server is doing, and what was added since', async () => {
    const first = await w.health(true)
    for (let i = 0; i < 5; i++) await w.run('a', server.engine === 'oracle' ? 'SELECT 1 FROM dual' : 'SELECT 1', { database: '', maxRows: 1, manualCommit: false })
    const { most, ...second } = await w.health(false)
    expect(first.size).toBeGreaterThan(100_000)
    expect(second.size).toBeNull()
    expect(most).toBeGreaterThan(20)
    expect(second.connections).toBeGreaterThanOrEqual(1)
    expect(second.running).toBeGreaterThanOrEqual(0)
    // Of the whole server, where other tests may just wait for each other.
    expect(second.waiting).toBeGreaterThanOrEqual(0)
    const point = pointFrom(second, first)
    expect(point.ping).toBeGreaterThan(0)
    // PostgreSQL adds up its counters a little later.
    if (server.engine !== 'postgres') expect(point.rate).toBeGreaterThan(0)
    expect(point.rate).not.toBeNull()
    if (point.cached !== null) { expect(point.cached).toBeGreaterThan(0.1); expect(point.cached).toBeLessThanOrEqual(1) }
  }, 60_000)
})

it('says which right an account of Oracle lacks', async () => {
  const w = open({ engine: 'oracle', port: 11521, user: 'shop', password: 'testpw', database: 'FREEPDB1' })
  await expect(w.health(false)).rejects.toThrow(/SELECT_CATALOG_ROLE/)
  await w.close()
})

it('watches a server, tells when it is gone and when it is back, and keeps what it saw', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'storelight-health-'))
  const told: string[] = []
  let port = 54321
  const host = {
    profile: (id: string) => { const p = open(SERVERS[2]!); const { profile } = p; void p.close(); return { ...profile, id, port, name: 'Shop', connectTimeoutMs: 1000 } },
    secrets: async () => ({ password: 'testpw' }), tell: (title: string) => { told.push(title) },
  }
  const keeper = new HealthKeeper(folder, host, 150)
  try {
    port = 1
    await expect(keeper.watch('one', true)).rejects.toThrow()
    expect(keeper.get('one').since).toBeNull()
    port = 54321
    keeper.start()
    await keeper.watch('one', true)
    await vi.waitFor(() => expect(keeper.get('one').points.length).toBeGreaterThan(2), 5000)
    expect(keeper.get('one').most).toBeGreaterThan(20)
    port = 1
    await keeper.renew('one')
    await vi.waitFor(() => expect(told).toEqual(['Shop does not answer']), 5000)
    expect(keeper.get('one').problem).toBeTruthy()
    port = 54321
    await vi.waitFor(() => expect(told).toEqual(['Shop does not answer', 'Shop answers again']), 5000)
    await keeper.stop()
    expect((JSON.parse(await readFile(join(folder, 'health/one.json'), 'utf8')) as { points: unknown[] }).points.length).toBeGreaterThan(4)
    const again = new HealthKeeper(folder, host, 60_000)
    again.start()
    expect(again.get('one').points.length).toBeGreaterThan(4)
    await again.watch('one', false)
    expect(again.get('one')).toMatchObject({ since: null, points: [] })
    await expect(readFile(join(folder, 'health/one.json'))).rejects.toThrow()
    await again.stop()
  } finally { await keeper.stop(); await rm(folder, { recursive: true, force: true }) }
}, 40_000)
