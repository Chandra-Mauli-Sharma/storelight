import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { Scheduler } from '../../src/main/scheduler'
import type { Schedule } from '../../src/shared/schedule'
import type { ConnectionProfile, Engine } from '../../src/shared/types'

const profile = (id: string, engine: Engine, port: number, user: string, database: string): ConnectionProfile => ({
  id, name: id, engine, host: '127.0.0.1', port, user, database, environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
})
const all = [profile('pg', 'postgres', 54321, 'postgres', 'shop'), profile('locked', 'postgres', 54321, 'postgres', 'shop'), profile('click', 'clickhouse', 18123, 'root', 'default')]
const told: string[] = []
let folder: string
let scheduler: Scheduler
const make = (more: Partial<Schedule>): Schedule => ({ id: 'one', name: 'Numbers', connectionId: 'pg', database: 'shop', sql: 'SELECT i AS n FROM generate_series(7, 9) i', repeat: { minutes: 5 }, tell: 'always', save: null, on: true, since: 0, ...more })

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'scheduler-'))
  scheduler = new Scheduler(folder, {
    profile: (id) => all.find((p) => p.id === id) ?? (() => { throw new Error('This connection no longer exists.') })(),
    secrets: async (id) => (id === 'locked' ? null : { password: 'testpw' }), tell: (title, body) => told.push(`${title}: ${body}`), changed: () => {},
  })
})
afterAll(async () => { await scheduler.stop(); await rm(folder, { recursive: true, force: true }) })

it('runs a query that is due once, and remembers how it went', async () => {
  await scheduler.save(make({}))
  scheduler.tick(Date.now())
  expect(scheduler.list()[0]).toMatchObject({ running: false })
  scheduler.tick(Date.now() + 5 * 60_000 + 1000)
  expect(scheduler.list()[0]).toMatchObject({ running: true })
  expect(await scheduler.run('one')).toMatchObject({ rows: 3, value: 7 })
  expect(told).toEqual(['Numbers: 3 rows'])
  expect(scheduler.get('one')!.last).toMatchObject({ rows: 3 })
  scheduler.tick(Date.now())
  expect(scheduler.list()[0]).toMatchObject({ running: false })
})

it('saves files, of every kind of database', async () => {
  const files = join(folder, 'files')
  await import('node:fs/promises').then((fs) => fs.mkdir(files))
  await scheduler.save(make({ save: { folder: files, format: 'csv', replace: true } }))
  expect(await scheduler.run('one')).toMatchObject({ rows: 3, value: 7, file: join(files, 'Numbers.csv') })
  expect((await readFile(join(files, 'Numbers.csv'), 'utf8')).replaceAll('\r', '').trim()).toBe('n\n7\n8\n9')
  await scheduler.save(make({ id: 'two', name: 'Click', connectionId: 'click', database: 'default', sql: 'SELECT number FROM numbers(4)', save: { folder: files, format: 'json', replace: true } }))
  expect(await scheduler.run('two')).toMatchObject({ rows: 4 })
  await scheduler.save(make({ save: { folder: join(folder, 'gone'), format: 'csv', replace: true } }))
  expect((await scheduler.run('one')).error).toMatch(/could not be written/)
  expect((await readdir(files)).sort()).toEqual(['Click.json', 'Numbers.csv'])
})

it('says why it could not run, once', async () => {
  told.length = 0
  await scheduler.save(make({ id: 'three', name: 'No password', connectionId: 'locked' }))
  expect((await scheduler.run('three')).error).toMatch(/no saved password/)
  await scheduler.run('three')
  expect(told).toHaveLength(1)
  await scheduler.save(make({ id: 'four', name: 'Bad', sql: 'SELECT nothing_here' }))
  expect((await scheduler.run('four')).error).toMatch(/nothing_here/)
  await expect(scheduler.save(make({ id: 'five', sql: 'DROP TABLE x' }))).rejects.toThrow(/one statement that reads/)
  // A function may still try to write, and the server then refuses.
  await scheduler.save(make({ id: 'six', name: 'Sly', sql: "SELECT setval(pg_get_serial_sequence('customers', 'id'), 1)" }))
  expect((await scheduler.run('six')).error).toBeTruthy()
  await scheduler.remove('six')
  expect(scheduler.list().map((s) => s.id)).not.toContain('six')
})
