import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { afterAll, expect, it, vi } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile, Engine } from '../../src/shared/types'

const servers: Server[] = []
afterAll(() => { for (const s of servers) s.close() })

const cases: { engine: Engine; to: number; user: string; password: string; sql: string; next: string; mode?: 'prefer'; database?: string }[] = [
  { engine: 'mysql', to: 33061, user: 'root', password: 'testpw', sql: 'SELECT SLEEP(20)', next: 'SELECT 1' },
  { engine: 'mysql', to: 33061, user: 'root', password: 'testpw', sql: 'SELECT SLEEP(20)', next: 'SELECT 1', mode: 'prefer' },
  { engine: 'postgres', to: 54321, user: 'postgres', password: 'testpw', sql: 'SELECT pg_sleep(20)', next: 'SELECT 1' },
  { engine: 'mssql', to: 14331, user: 'sa', password: 'Test-pw-1', sql: "WAITFOR DELAY '00:00:20'; SELECT 1 AS a", next: 'SELECT 1', mode: 'prefer' },
  { engine: 'clickhouse', to: 18123, user: 'root', password: 'testpw', sql: 'SELECT max(number * 3) FROM numbers(1000000000000)', next: 'SELECT 1' },
  { engine: 'mongodb', to: 27018, user: 'root', password: 'testpw', sql: 'db.system.users.find({ $where: "sleep(20000) || true" })', next: 'db.stats()', database: 'admin' },
  { engine: 'oracle', to: 11521, user: 'shop', password: 'testpw', sql: 'BEGIN DBMS_SESSION.SLEEP(20); END;', next: 'SELECT 1 FROM dual', database: 'FREEPDB1' },
]

it.each(cases)('$engine says so when the server goes away in the middle of a statement ($to, $mode)', async ({ engine, to, user, password, sql, next, mode = 'disable' as const, database = '' }) => {
  const open = new Set<Socket>()
  const server = createServer((a) => {
    const b = connect(to, '127.0.0.1')
    for (const s of [a, b]) { open.add(s); s.on('error', () => {}) }
    a.pipe(b).pipe(a)
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const tls: ConnectionProfile['tls'] = { mode, caPath: '', certPath: '', keyPath: '' }
  const profile: ConnectionProfile = { id: 'x', name: 'x', engine, host: '127.0.0.1', port: (server.address() as AddressInfo).port, user, database, environment: 'development', readOnly: false, tls, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 5000, statementTimeoutMs: 0 }
  const workspace = new Workspace(profile, { password })
  const run = (text: string): ReturnType<Workspace['run']> => workspace.run('t', text, { database, maxRows: 10, manualCommit: false })
  const cut = (): void => { for (const s of open) s.destroy(); open.clear() }
  try {
    await workspace.connect()
    const waiting = run(sql)
    // Again and again, because the driver of MongoDB tries a read once more.
    let cuts = setInterval(cut, 700)
    expect((await waiting).outcomes[0]!.error?.message).toMatch(/lost|closed|terminated|reset|hang up/i)
    clearInterval(cuts)
    // ClickHouse needs a moment to stop what it was doing.
    await vi.waitFor(async () => expect((await run(next)).outcomes[0]!.error?.message).toBeUndefined(), { timeout: 3000, interval: 100 })
    if (engine === 'oracle') return // Only a query can be exported, and this is a block.
    const exporting = workspace.export(database, sql, { columns: () => {}, rows: async () => {} }, new AbortController().signal)
    cuts = setInterval(cut, 700)
    await expect(exporting).rejects.toThrow()
    clearInterval(cuts)
  } finally { await workspace.close() }
}, 8000)
