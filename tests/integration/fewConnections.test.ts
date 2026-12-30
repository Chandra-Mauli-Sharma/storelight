import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { IDLE_MS, Workspace } from '../../src/core/workspace'
import type { ConnectionProfile } from '../../src/shared/types'

describe.each([['MySQL', 33061], ['MariaDB', 33062]])('%s with 5 connections for a user', (_name, port) => {
  const base: ConnectionProfile = {
    id: 'few', name: 'few', engine: 'mysql', host: '127.0.0.1', port, user: 'root', database: '', environment: 'development', readOnly: false,
    tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 5000, statementTimeoutMs: 0,
  }
  const options = { database: '', maxRows: 10, manualCommit: false }
  const root = new Workspace(base, { password: 'testpw' })
  const asRoot = async (sql: string): Promise<unknown> => {
    const [outcome] = (await root.run('root', sql, options)).outcomes
    if (outcome!.error) throw new Error(outcome!.error.message)
    return outcome!.results[0]?.rows[0]?.[0]
  }
  const openNow = async (): Promise<number> => Number(await asRoot("SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE USER = 'few_ro'"))

  let app: Workspace
  let mcp: Workspace
  const run = async (tab: string, sql: string, more = {}, workspace = app): Promise<unknown> => {
    const [outcome] = (await workspace.run(tab, sql, { ...options, ...more })).outcomes
    if (outcome!.error) throw new Error(`${outcome!.error.message} ${outcome!.error.hint ?? ''}`)
    return outcome!.results[0]?.rows[0]?.[0]
  }

  beforeAll(async () => {
    await asRoot("DROP USER IF EXISTS 'few_ro'@'%'")
    await asRoot("CREATE USER 'few_ro'@'%' IDENTIFIED BY 'few' WITH MAX_USER_CONNECTIONS 5")
    await asRoot("GRANT SELECT, CREATE TEMPORARY TABLES ON *.* TO 'few_ro'@'%'")
  })
  beforeEach(() => {
    app = new Workspace({ ...base, user: 'few_ro' }, { password: 'few' })
    mcp = new Workspace({ ...base, user: 'few_ro', readOnly: true }, { password: 'few' })
  })
  afterEach(async () => {
    vi.useRealTimers()
    await Promise.all([app.close(), mcp.close()])
    await vi.waitFor(async () => expect(await openNow()).toBe(0), { timeout: 5000 })
  })
  afterAll(async () => { await asRoot("DROP USER IF EXISTS 'few_ro'@'%'"); await root.close() })

  it('opens more tabs than the server allows connections, together with MCP', async () => {
    await app.connect()
    await mcp.connect()
    await mcp.readOnce('ai', '', 'SELECT 1', 1, new AbortController().signal)
    for (let i = 0; i < 9; i++) expect(await run(`tab${i}`, `SELECT ${i}`)).toBe(String(i))
    expect(await run('tab0', 'SELECT 42')).toBe('42')
    await mcp.connect()
    expect(await openNow()).toBeLessThanOrEqual(5)
  })

  it('waits for a connection when all are busy at once', async () => {
    const all = await Promise.all(Array.from({ length: 8 }, (_, i) => run(`tab${i}`, `SELECT ${i} FROM (SELECT SLEEP(0.4)) t`)))
    expect(all).toEqual(['0', '1', '2', '3', '4', '5', '6', '7'])
  })

  it('never closes a connection that holds a transaction, a variable or a temporary table, and says why it cannot go on', async () => {
    await run('t', 'SELECT 1', { manualCommit: true })
    await run('v', 'SET @kept = 7')
    await run('s', 'SELECT @other := 8')
    await run('m', 'CREATE TEMPORARY TABLE mysql.few_kept (a INT)')
    await run('l', "SELECT GET_LOCK('few', 0)")
    await expect(run('more', 'SELECT 1')).rejects.toMatchObject({ info: { message: expect.stringMatching(/max_user_connections/), hint: expect.stringMatching(/no idle one left/) } })
    expect(app.hasOpenTransaction('t')).toBe(true)
    expect(await run('v', 'SELECT @kept')).toBe('7')
    expect(await run('s', 'SELECT @other')).toBe('8')
    expect(await run('m', 'SELECT COUNT(*) FROM mysql.few_kept')).toBe('0')
    await app.endTransaction('t', 'rollback')
    expect(await run('more', 'SELECT 1')).toBe('1')
  })

  it('stops a query when no connection is left for it', async () => {
    for (const tab of ['a', 'b', 'c', 'd']) await run(tab, 'SELECT 1')
    const slow = app.run('slow', 'SELECT SLEEP(20)', options)
    await new Promise((done) => setTimeout(done, 500))
    const at = Date.now()
    await app.cancel('slow')
    await slow
    expect(Date.now() - at).toBeLessThan(2000)
    // The answer can be here a moment before the server has cleared its list.
    await vi.waitFor(async () => expect(await asRoot("SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE USER = 'few_ro' AND INFO LIKE '%SLEEP(20)%'")).toBe('0'), { timeout: 3000 })
  })

  it('gives idle connections back after a while, and opens them again when needed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await app.connect()
    await run('a', 'SELECT 1')
    await run('v', 'SET @kept = 7')
    expect(await openNow()).toBe(3)
    await vi.advanceTimersByTimeAsync(IDLE_MS + 10)
    vi.useRealTimers()
    await vi.waitFor(async () => expect(await openNow()).toBe(1), { timeout: 5000 })
    expect(await run('a', 'SELECT 2')).toBe('2')
    expect(await run('v', 'SELECT @kept')).toBe('7')
  })
})
