import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readRights, readUsers } from '../../src/core/users'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile } from '../../src/shared/types'
import { allOf, blankUser, draftOf, dropUserSql, presetOf, presetRights, userProblem, userSql, withAccess, type Account, type UserDraft } from '../../src/shared/users'

const profile: ConnectionProfile = {
  id: 'x', name: 'x', engine: 'mssql', host: '127.0.0.1', port: 14331, user: 'sa', database: 'master', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 15_000, statementTimeoutMs: 0,
}
const NAME = "o'b]ob"
const PASSWORD = "P4ss 'q\\]; wörd"

describe('users on SQL Server', () => {
  const ws = new Workspace(profile, { password: 'Test-pw-1' })
  const attempt = async (w: Workspace, sql: string, database: string): Promise<string | null> => (await w.run('t', sql, { database, maxRows: 10, manualCommit: false })).outcomes.find((o) => o.error)?.error?.message ?? null
  const run = async (sql: string, database = 'master'): Promise<void> => { const e = await attempt(ws, sql, database); if (e) throw new Error(`${e}\n${sql}`) }
  const load = async (account: Account, database = 'us_a') => {
    const info = await ws.catalog(database, (s) => readUsers(s, 'mssql'))
    const rights = await ws.catalog(database, (s) => readRights(s, 'mssql', account, info.dialect))
    const user = info.users.find((u) => u.name === account.name && u.host === account.host)
    return { info, rights, user: user!, draft: user ? draftOf(user, rights.scopes, info.dialect) : blankUser(info.dialect, rights.scopes) }
  }
  const save = async (before: UserDraft | null, after: UserDraft, d: Parameters<typeof userSql>[2]) => {
    await ws.applySchema('us_a', userSql(before, after, d))
    const now = await load({ name: after.name, host: after.host })
    expect(userSql(now.draft, { ...withAccess(before, after, d), password: '' }, d)).toEqual([])
    return now
  }
  const as = async <T>(password: string, work: (w: Workspace) => Promise<T>): Promise<T> => {
    const w = new Workspace({ ...profile, user: NAME, database: 'us_a' }, { password })
    try { return await work(w) } finally { await w.close() }
  }
  const clean = async (): Promise<void> => {
    for (const slot of ['catalog:us_a', 'catalog:us_b']) await ws.closeSlot(slot)
    await ws.closeSlot('t')
    await attempt(ws, 'ALTER DATABASE us_a SET SINGLE_USER WITH ROLLBACK IMMEDIATE', 'master')
    await run("DROP DATABASE IF EXISTS us_a; DROP DATABASE IF EXISTS us_b;\nGO\nIF SUSER_ID('o''b]ob') IS NOT NULL DROP LOGIN [o'b]]ob]")
  }
  beforeAll(async () => {
    await clean()
    await run('CREATE DATABASE us_a; CREATE DATABASE us_b')
    await run('CREATE TABLE t (id int IDENTITY PRIMARY KEY, n int)\nGO\nCREATE SCHEMA extra\nGO\nCREATE TABLE extra.t (n int)', 'us_a')
  }, 60_000)
  afterAll(async () => { await clean(); await ws.close() }, 60_000)

  it('creates a reader, then lets it write in one schema', async () => {
    const { info, draft: blank } = await load({ name: '', host: '' })
    expect(info.self).toEqual({ name: 'sa', host: '' })
    expect(info.users.find((u) => u.name === 'sa')).toMatchObject({ superuser: true, system: false })
    const d = info.dialect
    const draft = { ...blank, name: NAME, password: PASSWORD, scopes: blank.scopes.map((s) => (s.kind === 'database' ? { ...s, rights: allOf(presetRights('read', 'database', d)) } : s)) }
    expect(userProblem(null, draft, info.users, d)).toBeNull()
    expect(userSql(null, draft, d, true).join()).not.toContain('wörd')
    const reader = await save(null, draft, d)
    expect(presetOf(reader.rights.scopes[0]!, d)).toBe('read')
    await as(PASSWORD, async (w) => {
      expect(await attempt(w, 'SELECT * FROM t', 'us_a')).toBeNull()
      expect(await attempt(w, 'INSERT INTO t (n) VALUES (1)', 'us_a')).toMatch(/denied/)
      // Someone with few rights can still open the list.
      expect((await w.catalog('us_a', (s) => readUsers(s, 'mssql'))).self.name).toBe(NAME)
    })
    const writer = await save(reader.draft, { ...reader.draft, password: 'Other-pw-2', scopes: reader.draft.scopes.map((s) => (s.name === 'extra' ? { ...s, rights: allOf(presetRights('write', 'schema', d)) } : s)) }, d)
    await expect(as(PASSWORD, (w) => w.connect())).rejects.toThrow(/Login failed/)
    await as('Other-pw-2', async (w) => {
      expect(await attempt(w, 'INSERT INTO extra.t VALUES (1); DELETE FROM extra.t WHERE n = 1', 'us_a')).toBeNull()
      expect(await attempt(w, 'INSERT INTO t (n) VALUES (1)', 'us_a')).toMatch(/denied/)
    })
    // Without any right left it still has its user, and can be cut off.
    const cut = await save(writer.draft, { ...writer.draft, scopes: writer.draft.scopes.map((s) => ({ ...s, rights: {} })) }, d)
    expect(cut.draft.user).toBe(NAME)
    await expect(as('Other-pw-2', (w) => w.connect())).rejects.toThrow()
  })

  it('uses roles, locks, and makes administrators', async () => {
    const { info, draft: blank } = await load({ name: '', host: '' })
    const d = info.dialect
    const role = await save(null, { ...blank, name: 'us_group', host: 'us_a', role: true, scopes: blank.scopes.map((s) => (s.name === 'dbo' ? { ...s, rights: allOf(['SELECT']) } : s)) }, d)
    expect(role.user).toMatchObject({ role: true, system: false })
    const old = (await load({ name: NAME, host: '' })).draft
    const joined = await save(old, { ...old, memberOf: [{ name: 'us_group', host: 'us_a' }, { name: 'db_datawriter', host: 'us_a' }], createDb: true, scopes: old.scopes.map((s) => (s.kind === 'database' ? { ...s, rights: allOf(['CONNECT']) } : s)) }, d)
    await as('Other-pw-2', async (w) => expect(await attempt(w, 'SELECT * FROM t; INSERT INTO t (n) VALUES (1)', 'us_a')).toBeNull())
    const locked = await save(joined.draft, { ...joined.draft, locked: true, createDb: false, superuser: true }, d)
    expect(locked.user).toMatchObject({ locked: true, superuser: true, createDb: false })
    await expect(as('Other-pw-2', (w) => w.connect())).rejects.toThrow()
    await save(locked.draft, joined.draft, d)
  })

  it('shows what it cannot change, and knows rights of everyone', async () => {
    await run("DENY SELECT ON extra.t TO [o'b]]ob]; GRANT UPDATE ON t (n) TO [o'b]]ob]; GRANT VIEW DEFINITION TO public", 'us_a')
    const { rights } = await load({ name: NAME, host: '' })
    expect(rights.other).toEqual(expect.arrayContaining(['DENY SELECT on [extra].[t]', 'GRANT UPDATE on [dbo].[t] ([n])']))
    expect(rights.scopes[0]!.everyone).toContain('VIEW DEFINITION')
    expect((await load({ name: 'sa', host: '' })).rights).toMatchObject({ scopes: [], other: [expect.stringContaining('owner of us_a')] })
  })

  it('removes a login with its users in every database, and a role with members', async () => {
    await run("CREATE USER elsewhere FOR LOGIN [o'b]]ob]", 'us_b')
    const { info } = await load({ name: '', host: '' })
    const role = info.users.find((u) => u.name === 'us_group')!
    await ws.applySchema('us_a', dropUserSql(role, [], info.dialect, [NAME]))
    const login = info.users.find((u) => u.name === NAME)!
    expect(login.users!.map((u) => `${u.database}/${u.name}`).sort()).toEqual([`us_a/${NAME}`, 'us_b/elsewhere'])
    await ws.applySchema('us_a', dropUserSql(login, [], info.dialect))
    const now = await load({ name: '', host: '' })
    expect(now.info.users.filter((u) => [NAME, 'us_group', 'elsewhere'].includes(u.name))).toEqual([])
    expect((await load({ name: '', host: '' }, 'us_b')).info.users.some((u) => u.name === 'elsewhere')).toBe(false)
  })
})
