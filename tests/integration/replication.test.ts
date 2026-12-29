import { afterAll, beforeAll, expect, it } from 'vitest'
import { readReplication } from '../../src/core/replication'
import { Workspace } from '../../src/core/workspace'
import { CHANGES, dropPublicationSql, dropSlotSql, publicationSql, subscriptionChange, subscriptionSql, type Publication, type SubscriptionDraft } from '../../src/shared/replication'
import type { ConnectionProfile } from '../../src/shared/types'

const profile: ConnectionProfile = {
  id: 'x', name: 'test', engine: 'postgres', host: '127.0.0.1', port: 54321, user: 'postgres', database: 'postgres', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 4000, statementTimeoutMs: 0,
}
const from = new Workspace(profile, { password: 'testpw' })
const to = new Workspace({ ...profile, id: 'y', port: 54322 }, { password: 'testpw' })
const DB = 'replicated'
const PASSWORD = `p'a\\s "w`
const rows = async (ws: Workspace, sql: string, database = DB): Promise<unknown[][]> => {
  const { outcomes } = await ws.run('t', sql, { database, maxRows: 100, manualCommit: false })
  const failed = outcomes.find((o) => o.error)
  if (failed) throw new Error(failed.error!.message)
  return outcomes.at(-1)!.results[0]?.rows ?? []
}
const until = async <T>(get: () => Promise<T>, fits: (value: T) => boolean): Promise<T> => {
  for (let i = 0; ; i++) {
    const value = await get()
    if (fits(value) || i > 100) return value
    await new Promise((r) => setTimeout(r, 200))
  }
}
const see = (ws: Workspace) => ws.catalog(DB, readReplication)
const clear = async (): Promise<void> => {
  const old = (await rows(to, `SELECT 1 FROM pg_database WHERE datname = '${DB}'`, 'postgres')).length ? (await see(to)).subscriptions : []
  for (const s of old) await to.applySchema(DB, subscriptionChange.drop(s.name))
  await Promise.all([from, to].map(async (ws) => { await rows(ws, `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`, 'postgres') }))
  await rows(from, 'DROP ROLE IF EXISTS sender', 'postgres')
}

beforeAll(async () => {
  await clear()
  for (const ws of [from, to]) {
    await rows(ws, `CREATE DATABASE ${DB}`, 'postgres')
    await rows(ws, 'CREATE SCHEMA "Odd one"; CREATE TABLE orders (id int PRIMARY KEY, total int, note text); CREATE TABLE "Odd one"."it\'s" (id int PRIMARY KEY); CREATE TABLE loose (a int)')
  }
  await rows(from, `CREATE ROLE sender LOGIN REPLICATION PASSWORD 'p''a\\s "w'; GRANT USAGE ON SCHEMA "Odd one" TO sender; GRANT SELECT ON orders, "Odd one"."it's" TO sender`)
  await rows(from, "INSERT INTO orders VALUES (1, 50, 'small'), (2, 500, 'large')")
}, 60_000)
afterAll(async () => { await clear(); await from.close(); await to.close() }, 60_000)

it('sends the chosen rows of a table to another server', async () => {
  const first = await see(from)
  expect(first).toMatchObject({ walLevel: 'logical', publications: [], version: 17 })
  expect(first.tables).toEqual([{ schema: 'public', name: 'loose', keyed: false }, { schema: 'public', name: 'orders', keyed: true }, { schema: 'Odd one', name: "it's", keyed: true }])

  const draft: Publication = { name: 'My changes', all: false, schemas: [], changes: ['insert'], tables: [{ schema: 'public', name: 'orders', columns: ['id', 'total'], filter: 'total > 100' }] }
  await from.applySchema(DB, publicationSql(null, draft))
  const made = (await see(from)).publications[0]!
  expect(made).toEqual(draft)
  // Nothing to change as long as nothing is changed.
  expect(publicationSql(made, made)).toEqual([])

  const sub: SubscriptionDraft = { name: 'From shop', host: 'postgres', port: '5432', database: DB, user: 'sender', password: PASSWORD, more: 'sslmode=disable', publications: 'My changes', copy: true, enabled: true }
  await expect(to.applySchema(DB, subscriptionSql({ ...sub, password: 'wrong' }))).rejects.toThrow(/password|connect/)
  await to.applySchema(DB, subscriptionSql(sub))
  expect(await until(() => rows(to, 'SELECT * FROM orders'), (r) => r.length > 0)).toEqual([['2', '500', null]])
  await rows(from, "INSERT INTO orders VALUES (3, 300, 'later'), (4, 5, 'no')")
  expect(await until(() => rows(to, 'SELECT id FROM orders ORDER BY 1'), (r) => r.length > 1)).toEqual([['2'], ['3']])

  const s = (await until(() => see(to), (r) => r.subscriptions[0]?.ready === 1 && r.subscriptions[0].running)).subscriptions[0]!
  expect(s).toMatchObject({ name: 'From shop', enabled: true, running: true, publications: ['My changes'], copying: 0, ready: 1, errors: 0 })
  expect(s.from).toContain('host=postgres')
  expect(s.from).toContain('password=***')
  expect(s.from).not.toContain('p\'a')
  expect((await see(from)).slots).toMatchObject([{ name: s.slot, logical: true, database: DB, active: true, lost: false }])

  // A table that comes later is taken in when that is asked for.
  const more: Publication = { ...made, changes: [...CHANGES], tables: [...made.tables, { schema: 'Odd one', name: "it's", columns: null, filter: '' }] }
  // With changes and deletes, a filter may only look at the key.
  more.tables[0] = { ...more.tables[0]!, filter: 'id > 1' }
  await from.applySchema(DB, publicationSql(made, more))
  const after = (await see(from)).publications[0]!
  expect(after.tables).toEqual([{ schema: 'Odd one', name: "it's", columns: null, filter: '' }, { schema: 'public', name: 'orders', columns: ['id', 'total'], filter: 'id > 1' }])
  expect(after.changes).toEqual([...CHANGES])
  await rows(from, 'INSERT INTO "Odd one"."it\'s" VALUES (7)')
  await to.applySchema(DB, subscriptionChange.refresh('From shop'))
  expect(await until(() => rows(to, 'SELECT * FROM "Odd one"."it\'s"'), (r) => r.length > 0)).toEqual([['7']])

  await to.applySchema(DB, subscriptionChange.pause('From shop'))
  expect((await until(() => see(to), (r) => !r.subscriptions[0]!.running)).subscriptions[0]).toMatchObject({ enabled: false, running: false })
  await to.applySchema(DB, subscriptionChange.resume('From shop'))
  await to.applySchema(DB, subscriptionChange.drop('From shop'))
  // One whose other server is not told leaves its slot there.
  await to.applySchema(DB, subscriptionSql({ ...sub, name: 'left', copy: false }))
  await to.applySchema(DB, subscriptionChange.dropHere('left'))
  await until(() => see(from), (r) => r.slots.every((x) => !x.active))
  await from.applySchema(DB, dropSlotSql('left'))
  expect((await see(to)).subscriptions).toEqual([])
  expect((await see(from)).slots).toEqual([])

  await from.applySchema(DB, publicationSql(after, { ...after, tables: [] }))
  expect((await see(from)).publications[0]!.tables).toEqual([])
  await from.applySchema(DB, dropPublicationSql('My changes'))
  expect((await see(from)).publications).toEqual([])
}, 60_000)

it('publishes everything, and removes a slot that nobody uses', async () => {
  await from.applySchema(DB, publicationSql(null, { name: 'all', all: true, schemas: [], tables: [], changes: [...CHANGES] }))
  await rows(from, "SELECT pg_create_logical_replication_slot('left behind'::name, 'pgoutput')").catch(() => rows(from, "SELECT pg_create_logical_replication_slot('left_behind', 'pgoutput')"))
  const r = await see(from)
  expect(r.publications).toMatchObject([{ name: 'all', all: true, tables: [] }])
  expect(r.slots).toMatchObject([{ name: 'left_behind', active: false }])
  expect(r.slots[0]!.kept).toBeGreaterThanOrEqual(0)
  await from.applySchema(DB, [...dropSlotSql('left_behind'), ...dropPublicationSql('all')])
  expect(await see(from)).toMatchObject({ slots: [], publications: [] })
})
