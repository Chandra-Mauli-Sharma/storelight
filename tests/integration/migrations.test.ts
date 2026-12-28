import { fork } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeDuckdb, createDuckdb, setDuckdbProcess } from '../../src/core/duckdb'
import { Migrator, readRuns } from '../../src/core/migrations'
import { setSqliteProcess } from '../../src/core/sqlite'
import { Workspace } from '../../src/core/workspace'
import { MigrationFolders } from '../../src/main/migrationFolders'
import { withHistory, type Migration } from '../../src/shared/migrations'
import type { ConnectionProfile, Engine } from '../../src/shared/types'

const spawn = (file: string) => {
  const child = fork(join(import.meta.dirname, '../../src/core', file), { silent: true })
  return {
    send: (m: object) => { if (child.connected) child.send(m) }, onMessage: (l: (m: never) => void) => void child.on('message', (m) => l(m as never)),
    onExit: (l: () => void) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
}
setSqliteProcess(() => spawn('sqliteHost.ts'))
setDuckdbProcess(() => spawn('duckdbHost.ts'))

const signal = (): AbortSignal => new AbortController().signal
const servers = [
  ['MySQL', 'mysql', 33061, 'root', 'testpw', '', 'migrate_a', 'migrate_a', false],
  ['MariaDB', 'mysql', 33062, 'root', 'testpw', '', 'migrate_a', 'migrate_a', false],
  ['PostgreSQL', 'postgres', 54321, 'postgres', 'testpw', 'postgres', 'migrate_a', 'public', true],
  ['SQL Server', 'mssql', 14331, 'sa', 'Test-pw-1', 'master', 'migrate_a', 'dbo', true],
  ['Oracle', 'oracle', 11521, 'shop', 'testpw', 'FREEPDB1', 'FREEPDB1', 'SHOP', false],
  ['SQLite', 'sqlite', 1, '', '', 'main', 'main', 'main', true],
  ['DuckDB', 'duckdb', 1, '', '', '', '', 'main', true],
] as const

describe.each(servers)('migrations on %s', (name, engine: Engine, port, user, password, home, database, schema, whole) => {
  let ws: Workspace
  let folder: string
  let folders: MigrationFolders
  const files = (): string => join(folder, 'files')
  const own = engine === 'oracle' || engine === 'sqlite' || engine === 'duckdb'
  const end = engine === 'mssql' ? '\nGO\n' : ';\n'
  const run = async (sql: string, at: string = database): Promise<unknown[][]> => {
    const { outcomes } = await ws.run(`t:${at}`, sql, { database: at, maxRows: 1000, manualCommit: false })
    const failed = outcomes.find((o) => o.error)
    if (failed) throw new Error(`${failed.error!.message}\n${failed.sql}`)
    return outcomes.at(-1)!.results[0]?.rows ?? []
  }
  const clean = async (): Promise<void> => { for (const t of ['mg_people', 'mg_cities', 'mg_late', 'storelight_migrations', 'schema_migrations']) await run(`DROP TABLE ${t}`).catch(() => {}) }
  const look = async (): Promise<Migration[]> => {
    const all = await folders.read(files())
    return withHistory(all, (await ws.apart(database, signal(), (s) => readRuns(s, engine, schema, all.map((f) => f.name)))).runs, engine)
  }
  const states = async (): Promise<string[]> => (await look()).map((m) => `${m.name.split('_')[0]} ${m.state}`)
  const apply = async (one: string, back = false): Promise<void> => {
    const file = (await folders.read(files())).find((f) => f.name.startsWith(one))!
    await ws.apart(database, signal(), async (s) => (await Migrator.open(s, ws.profile, schema)).apply(file, back))
  }

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), 'migrations-'))
    folders = new MigrationFolders(join(folder, 'data'))
    await mkdir(files())
    const file = join(folder, `db.${engine}`)
    if (engine === 'duckdb') await createDuckdb(file)
    const profile: ConnectionProfile = {
      id: 'x', name: 'test', engine, host: '127.0.0.1', port, user, database: home, environment: 'development', readOnly: false, ...(engine === 'sqlite' || engine === 'duckdb' ? { file } : {}),
      tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 15_000, statementTimeoutMs: 60_000,
    }
    if (engine === 'sqlite') await writeFile(file, '')
    ws = new Workspace(profile, { password })
    if (own) return clean()
    await run('DROP DATABASE IF EXISTS migrate_a', home)
    await run('CREATE DATABASE migrate_a', home)
  }, 60_000)
  afterAll(async () => {
    if (own) await clean()
    await ws.closeSlot(`t:${database}`)
    if (!own) await run('DROP DATABASE IF EXISTS migrate_a', home).catch(() => {})
    await ws.close()
    if (engine === 'duckdb') await closeDuckdb()
    await rm(folder, { recursive: true, force: true })
  })

  it('runs files in order, once, and takes one back', async () => {
    const first = await folders.add(files(), 'People', `CREATE TABLE mg_people (id int PRIMARY KEY, name varchar(40))${end}INSERT INTO mg_people (id, name) VALUES (1, 'Asha')${end}`, 'DROP TABLE mg_people')
    expect(first).toMatch(/^\d{14}_people\.sql$/)
    await rm(join(files(), first))
    await writeFile(join(files(), '1_people.sql'), `CREATE TABLE mg_people (id int PRIMARY KEY, name varchar(40))${end}INSERT INTO mg_people (id, name) VALUES (1, 'It''s Asha')${end}`)
    await writeFile(join(files(), '2_cities.sql'), `CREATE TABLE mg_cities (id int PRIMARY KEY)${end}-- migrate:down\nDROP TABLE mg_cities${end}`)
    expect(await states()).toEqual(['1 waiting', '2 waiting'])
    await apply('1')
    await apply('2')
    expect(await states()).toEqual(['1 done', '2 done'])
    expect((await run('SELECT name FROM mg_people')).flat()).toEqual(["It's Asha"])
    await expect(apply('2')).rejects.toMatchObject({ info: { code: 'ALREADY_RUN' } })
    await expect(apply('1', true)).rejects.toThrow('does not say how')
    await apply('2', true)
    expect(await states()).toEqual(['1 done', '2 waiting'])
    await expect(run('SELECT id FROM mg_cities')).rejects.toThrow()
    await expect(apply('2', true)).rejects.toMatchObject({ info: { code: 'NOT_RUN' } })
    const [done] = await look()
    expect(done!.run!.by).not.toBe('')
    expect(Math.abs(Date.now() - Date.parse(done!.run!.at))).toBeLessThan(60_000)
  }, 60_000)

  it('leaves nothing half done where the database can do that, and says so where it cannot', async () => {
    await writeFile(join(files(), '3_late.sql'), `CREATE TABLE mg_late (id int PRIMARY KEY)${end}INSERT INTO mg_nowhere (id) VALUES (1)${end}`)
    await expect(apply('3')).rejects.toThrow(/3_late\.sql stopped at statement 2 of 2/)
    const three = async () => (await look()).find((m) => m.name.startsWith('3'))!
    const there = await run('SELECT COUNT(*) FROM mg_late').then(() => true, () => false)
    if (whole) expect([(await three()).state, there]).toEqual(['waiting', false])
    else {
      expect([(await three()).state, there]).toEqual(['failed', true])
      expect((await three()).run!.note).toContain('statement 2 of 2')
      await run('DROP TABLE mg_late')
    }
    // Once it is put right it runs as if nothing had happened.
    await writeFile(join(files(), '3_late.sql'), `CREATE TABLE mg_late (id int PRIMARY KEY)${end}`)
    await apply('3')
    expect((await three()).state).toBe('done')
  }, 60_000)

  it('sees changed and missing files, and marks and forgets', async () => {
    await writeFile(join(files(), '3_late.sql'), 'SELECT 1')
    await rm(join(files(), '1_people.sql'))
    expect(await states()).toEqual(['1 gone', '2 waiting', '3 changed'])
    expect((await look())[1]!.late).toBe(true)
    await ws.apart(database, signal(), async (s) => { const m = await Migrator.open(s, ws.profile, schema); await m.mark(await folders.read(files())); await m.forget(['1_people.sql']) })
    expect(await states()).toEqual(['2 done', '3 done'])
    expect((await look())[0]!.run!.state).toBe('marked')
    // The history of another tool.
    await run('CREATE TABLE schema_migrations (version varchar(40) PRIMARY KEY)')
    await run("INSERT INTO schema_migrations (version) VALUES ('5')")
    await writeFile(join(files(), '5_x.sql'), 'SELECT 1')
    expect((await ws.apart(database, signal(), (s) => readRuns(s, engine, schema, ['2_cities.sql', '5_x.sql', '6_y.sql']))).other).toEqual({ tool: 'dbmate, Rails or golang-migrate', names: ['5_x.sql'] })
  }, 60_000)

  if (engine === 'postgres') it('lets one of two people run a file, and a file that cannot be a whole', async () => {
    await writeFile(join(files(), '7_slow.sql'), 'SELECT pg_sleep(0.6); CREATE TABLE mg_slow (id int); SET search_path TO pg_catalog')
    const both = await Promise.allSettled([apply('7'), apply('7')])
    expect(both.map((b) => b.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect((both.find((b) => b.status === 'rejected') as PromiseRejectedResult).reason.info.code).toBe('ALREADY_RUN')
    await writeFile(join(files(), '8_index.sql'), 'CREATE INDEX CONCURRENTLY mg_index ON mg_slow (id);\nSELECT nothing FROM mg_slow;')
    await expect(apply('8')).rejects.toMatchObject({ info: { detail: expect.stringContaining('Line 2') } })
    expect((await look()).find((m) => m.name.startsWith('8'))!.state).toBe('failed')
  })
  if (name === 'SQLite') it('never writes over a file', async () => {
    const made = await folders.add(files(), 'A new one', 'SELECT 1', '')
    expect(made).toBe('6_a_new_one.sql')
    expect(await readFile(join(files(), made), 'utf8')).toContain('-- migrate:down')
    expect(() => folders.path(files(), '../x.sql')).toThrow()
  })
})
