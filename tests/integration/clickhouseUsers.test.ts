import { afterAll, beforeAll, expect, it } from 'vitest'
import { readRights, readUsers } from '../../src/core/users'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile } from '../../src/shared/types'
import { allOf, blankUser, draftOf, dropUserSql, GRANT_OPTION, presetOf, presetRights, userSql, type UserDraft } from '../../src/shared/users'

const PASSWORD = `p'a\\s"s; w\u00f6rd`
const NAME = 'o`b ob'
const profile: ConnectionProfile = {
  id: 'x', name: 'test', engine: 'clickhouse', host: '127.0.0.1', port: 18123, user: 'root', database: 'default', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 4000, statementTimeoutMs: 0,
}
const ws = new Workspace(profile, { password: 'testpw' })
const problem = async (w: Workspace, sql: string): Promise<string | null> => (await w.run('t', sql, { database: 'default', maxRows: 10, manualCommit: false })).outcomes.find((o) => o.error)?.error?.message ?? null
const load = async (name: string): Promise<UserDraft> => {
  const info = await ws.catalog('default', (s) => readUsers(s, 'clickhouse'))
  const user = info.users.find((u) => u.name === name)!
  return draftOf(user, (await ws.catalog('default', (s) => readRights(s, 'clickhouse', user, info.dialect))).scopes, info.dialect)
}
const clear = async (): Promise<void> => { for (const sql of ['DROP USER IF EXISTS `o\\`b ob`', 'DROP ROLE IF EXISTS readers', 'DROP DATABASE IF EXISTS u_a SYNC']) expect(await problem(ws, sql)).toBeNull() }

beforeAll(async () => { await clear(); for (const sql of ['CREATE DATABASE u_a', 'CREATE TABLE u_a.t (a Int8, b Int8) ENGINE = MergeTree ORDER BY a', 'CREATE TABLE u_a.other (a Int8) ENGINE = Log']) expect(await problem(ws, sql)).toBeNull() })
afterAll(async () => { await clear(); await ws.close() })

it('makes, changes and removes a user and a role', async () => {
  const info = await ws.catalog('default', (s) => readUsers(s, 'clickhouse'))
  const d = info.dialect
  expect(info.self.name).toBe('root')
  expect(info.users.find((u) => u.name === 'root')).toMatchObject({ system: true, role: false })

  const role: UserDraft = { ...blankUser(d, []), name: 'readers', role: true, scopes: [{ kind: 'database', database: 'u_a', name: '', rights: allOf(presetRights('read', 'database', d)), everyone: [] }] }
  await ws.applySchema('default', userSql(null, role, d))
  const user: UserDraft = { ...blankUser(d, []), name: NAME, password: PASSWORD, memberOf: [{ name: 'readers', host: '' }], scopes: [{ kind: 'table', database: 'u_a', name: 't', rights: allOf([...presetRights('write', 'table', d), GRANT_OPTION]), everyone: [] }] }
  await ws.applySchema('default', userSql(null, user, d))
  const made = await load(NAME)
  expect(userSql(made, { ...user, password: '' }, d)).toEqual([])
  expect(presetOf({ ...made.scopes[0]!, rights: allOf(presetRights('write', 'table', d)) }, d)).toBe('write')

  const own = new Workspace({ ...profile, user: NAME }, { password: PASSWORD })
  expect(await problem(own, 'SELECT * FROM u_a.other')).toBeNull()
  expect(await problem(own, 'INSERT INTO u_a.t VALUES (1, 2)')).toBeNull()
  expect(await problem(own, 'INSERT INTO u_a.other VALUES (1)')).toContain('privileges')
  await own.close()

  // Changes of what is there: fewer rights, none to pass on, and another scope.
  const next: UserDraft = { ...made, memberOf: [], scopes: [{ ...made.scopes[0]!, rights: allOf(['SELECT', 'INSERT']) }, { kind: 'server', database: '', name: '', rights: allOf(presetRights('all', 'server', d)), everyone: [] }] }
  await ws.applySchema('default', userSql(made, next, d))
  const after = await load(NAME)
  expect(after.memberOf).toEqual([])
  expect(presetOf(after.scopes.find((s) => s.kind === 'server')!, d)).toBe('all')
  expect(userSql(after, { ...after, password: 'x' }, d, true)).toEqual(['ALTER USER `o\\`b ob` IDENTIFIED BY \'••••••\''])

  expect(await problem(ws, 'GRANT SELECT(a) ON u_a.t TO readers')).toBeNull()
  await ws.applySchema('default', dropUserSql({ ...info.users[0]!, name: NAME, role: false }, [], d))
  await ws.applySchema('default', dropUserSql({ ...info.users[0]!, name: 'readers', role: true }, [], d))
  expect((await ws.catalog('default', (s) => readUsers(s, 'clickhouse'))).users.map((u) => u.name)).not.toContain(NAME)
})
