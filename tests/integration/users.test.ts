import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readRights, readUsers } from '../../src/core/users'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile } from '../../src/shared/types'
import { allOf, blankUser, draftOf, dropUserSql, futureRights, GRANT_OPTION, presetOf, presetRights, storedDatabase, userSql, type Account, type Scope, type UsersInfo } from '../../src/shared/users'

const PASSWORD = `p'a\\s"s; w\u00f6rd`

describe.each([['MySQL', 'mysql', 33061], ['MariaDB', 'mysql', 33062], ['PostgreSQL', 'postgres', 54321]] as const)('users on %s', (flavor, engine, port) => {
  const pg = engine === 'postgres'
  const profile: ConnectionProfile = {
    id: 'x', name: 'test', engine, host: '127.0.0.1', port, user: pg ? 'postgres' : 'root', database: '', environment: 'development', readOnly: false,
    tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 60_000,
  }
  const ws = new Workspace(profile, { password: 'testpw' })
  const db = 'us_a'
  const name = "o'b\\ob"
  const host = pg ? '' : '%'
  const who: Account = { name, host }
  const group: Account = { name: 'us_group', host: flavor === 'MySQL' ? '%' : '' }
  const try_ = async (w: Workspace, sql: string, database: string = db): Promise<string | null> =>
    (await w.run('t', sql, { database, maxRows: 10, manualCommit: false })).outcomes.find((o) => o.error)?.error?.message ?? null
  const run = async (sql: string, database = ''): Promise<void> => { const e = await try_(ws, sql, database); if (e) throw new Error(`${e}\n${sql}`) }
  const info = (): Promise<UsersInfo> => ws.catalog(pg ? db : '', (s) => readUsers(s, engine))
  const rights = async (a: Account, i: UsersInfo) => ws.catalog(pg ? db : '', (s) => readRights(s, engine, a, i.dialect))
  const as = async <T>(password: string, work: (w: Workspace) => Promise<T>): Promise<T> => {
    const w = new Workspace({ ...profile, user: name, database: pg ? db : '' }, { password })
    try { return await work(w) } finally { await w.close() }
  }
  const load = async (a: Account) => { const i = await info(); return { i, user: i.users.find((u) => u.name === a.name && u.host === a.host)!, r: await rights(a, i) } }

  const clean = async (): Promise<void> => {
    if (pg) {
      await try_(ws, `DROP DATABASE IF EXISTS ${db}`, 'postgres')
      for (const r of [`"${name}"`, 'us_group']) await try_(ws, `DROP ROLE IF EXISTS ${r}`, 'postgres')
    } else {
      await run('DROP DATABASE IF EXISTS us_a; DROP DATABASE IF EXISTS usxa')
      await run(`DROP USER IF EXISTS 'o''b\\\\ob'@'%'; DROP ROLE IF EXISTS us_group`)
    }
  }
  beforeAll(async () => {
    await clean()
    await run(`CREATE DATABASE ${db}`)
    if (!pg) await run('CREATE DATABASE usxa; CREATE TABLE usxa.t (id int)')
    await run(pg ? 'CREATE TABLE t (id serial PRIMARY KEY, n int); CREATE TABLE t2 (id int)' : `CREATE TABLE ${db}.t (id int AUTO_INCREMENT PRIMARY KEY, n int); CREATE TABLE ${db}.t2 (id int)`, pg ? db : '')
  }, 30_000)
  afterAll(async () => {
    for (const w of [ws]) await w.closeSlot(pg ? `catalog:${db}` : 'none').then(() => w.closeSlot('t'))
    await clean()
    await ws.close()
  })
  const scopeOf = (scopes: Scope[]): Scope => scopes.find((s) => (pg ? s.kind === 'schema' && s.name === 'public' : s.kind === 'database'))!

  it('creates a user who can only read, then lets them write', async () => {
    const i = await info()
    expect(i.self).toEqual({ name: profile.user, host })
    expect(i.dialect).toMatchObject({ flavor, roles: true })
    const start = pg ? (await rights({ name: '', host: '' }, i)).scopes : []
    const scope: Scope = pg ? scopeOf(start) : { kind: 'database', database: storedDatabase(db, i.dialect), name: '', rights: {}, everyone: [] }
    const read = allOf(presetRights('read', scope.kind, i.dialect))
    const wanted: Scope = { ...scope, rights: read, ...(pg ? { future: futureRights(read) } : {}) }
    const before = blankUser(i.dialect, start)
    const draft = { ...before, name, password: PASSWORD, scopes: pg ? start.map((s) => (s === scope ? wanted : s)) : [wanted] }
    expect(userSql(null, draft, i.dialect, true).join()).not.toContain('w\u00f6rd')
    await ws.applySchema(pg ? db : '', [...userSql(null, { ...draft, scopes: start }, i.dialect), ...userSql({ ...draft, password: '', scopes: start }, { ...draft, password: '' }, i.dialect)])

    await run('CREATE TABLE later (id int)', db)
    await as(PASSWORD, async (w) => {
      expect(await try_(w, 'SELECT * FROM t')).toBeNull()
      expect(await try_(w, 'SELECT * FROM later')).toBeNull()
      expect(await try_(w, 'INSERT INTO t (n) VALUES (1)')).toMatch(/denied/)
      if (!pg) expect(await try_(w, 'SELECT * FROM usxa.t')).toMatch(/denied/)
    })
    const now = await load(who)
    expect(now.user).toMatchObject({ role: false, locked: false, superuser: false, system: false })
    expect(presetOf(scopeOf(now.r.scopes), i.dialect)).toBe('read')

    const old = draftOf(now.user, now.r.scopes)
    expect(userSql(old, old, i.dialect)).toEqual([])
    const write = allOf(presetRights('write', scope.kind, i.dialect))
    await ws.applySchema(pg ? db : '', userSql(old, { ...old, password: 'other', scopes: old.scopes.map((s) => (s === scopeOf(old.scopes) ? { ...s, rights: write, ...(pg ? { future: [] } : {}) } : s)) }, i.dialect))
    await expect(as(PASSWORD, (w) => w.connect())).rejects.toThrow()
    await run('CREATE TABLE last (id int)', db)
    await as('other', async (w) => {
      expect(await try_(w, 'INSERT INTO t (n) VALUES (1); UPDATE t SET n = 2; DELETE FROM t')).toBeNull()
      expect(await try_(w, 'DROP TABLE t')).not.toBeNull()
      if (pg) expect(await try_(w, 'SELECT * FROM last')).toMatch(/denied/)
    })
    if (pg) expect(scopeOf((await load(who)).r.scopes).rights['SELECT']).toBe('some')
  })

  it('gives rights through a role, on one table, and to pass on', async () => {
    const { i, user, r } = await load(who)
    const old = draftOf(user, r.scopes)
    const start = pg ? (await rights({ name: '', host: '' }, i)).scopes : []
    const table: Scope = pg ? scopeOf(start) : { kind: 'table', database: db, name: 't2', rights: {}, everyone: [] }
    const role = { ...blankUser(i.dialect, start), name: 'us_group', role: true, scopes: pg ? start.map((s) => (s === table ? { ...s, rights: allOf(['USAGE', 'SELECT']) } : s)) : [{ ...table, rights: allOf(['SELECT', GRANT_OPTION]) }] }
    await ws.applySchema(pg ? db : '', [...userSql(null, { ...role, scopes: start }, i.dialect), ...userSql({ ...role, scopes: start }, role, i.dialect)])
    const none = old.scopes.map((s) => ({ ...s, rights: s.kind === 'schema' || !pg ? {} : s.rights, ...(pg ? { future: [] } : {}) }))
    await ws.applySchema(pg ? db : '', userSql(old, { ...old, scopes: none, memberOf: [group] }, i.dialect))
    const now = await load(who)
    expect(now.user.memberOf).toEqual([group])
    expect(now.i.users.find((u) => u.name === 'us_group')).toMatchObject({ role: true, locked: false, ...group })
    expect(Object.keys(scopeOf(now.r.scopes)?.rights ?? {})).toEqual([])
    if (!pg) expect((await load(group)).r.scopes).toMatchObject([{ kind: 'table', database: db, name: 't2', rights: allOf(['SELECT', GRANT_OPTION]) }])
    await as('other', async (w) => {
      expect(await try_(w, 'SELECT * FROM t2')).toBeNull()
      if (!pg) expect(await try_(w, 'SELECT * FROM t')).toMatch(/denied/)
    })
  })

  it('locks a user, and removes them', async () => {
    const { i, user, r } = await load(who)
    const old = draftOf(user, r.scopes)
    await ws.applySchema(pg ? db : '', userSql(old, { ...old, locked: true, memberOf: [] }, i.dialect))
    await expect(as('other', (w) => w.connect())).rejects.toThrow()
    const locked = await load(who)
    expect(pg ? locked.user.role : locked.user.locked).toBe(true)
    await ws.applySchema(pg ? db : '', userSql(draftOf(locked.user, r.scopes), { ...draftOf(locked.user, r.scopes), locked: false, role: false }, i.dialect))
    await as('other', (w) => w.connect())
    for (const a of [who, group]) {
      const x = await load(a)
      await ws.applySchema(pg ? db : '', dropUserSql(x.user, x.r.scopes, i.dialect))
    }
    expect((await info()).users.some((u) => u.name === name || u.name === 'us_group')).toBe(false)
  })

  it('reads its own account and every other one', async () => {
    const i = await info()
    for (const u of i.users) {
      const r = await rights(u, i)
      expect(JSON.stringify(r)).not.toMatch(/\*[0-9A-F]{40}/)
      const d = draftOf(u, r.scopes)
      expect(userSql(d, d, i.dialect)).toEqual([])
    }
  })
})
