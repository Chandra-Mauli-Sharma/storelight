import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile, Engine } from '../../src/shared/types'

const base = (engine: Engine, port: number, user: string): ConnectionProfile => ({
  id: 'x', name: 'test', engine, host: '127.0.0.1', port, user, database: '', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' },
  connectTimeoutMs: 8000, statementTimeoutMs: 60_000,
})
const signal = (): AbortSignal => new AbortController().signal
const from = (text: string) => ({ bytes: () => Readable.from([Buffer.from(text)]), text: async function* () { yield text } })

const servers = [
  ['MySQL', 'mysql', 33061, 'root', 'testpw', '', 'SHOW DATABASES'],
  ['PostgreSQL', 'postgres', 54321, 'postgres', 'testpw', 'postgres', 'SELECT datname FROM pg_database'],
  ['SQL Server', 'mssql', 14331, 'sa', 'Test-pw-1', 'master', 'SELECT name FROM sys.databases'],
] as const

describe.each(servers)('a trial restore on %s', (_name, engine, port, user, password, home, list) => {
  let ws: Workspace
  let folder: string
  const path = process.env['PATH']
  const run = async (sql: string, database: string = home): Promise<unknown[][]> => {
    const report = await ws.run(database, sql, { database, maxRows: 1000, manualCommit: false })
    const failed = report.outcomes.find((o) => o.error)
    if (failed) throw new Error(`${failed.error!.message}\n${failed.sql}`)
    return report.outcomes.at(-1)!.results[0]?.rows ?? []
  }
  const trials = async (): Promise<string[]> => (await run(list)).map((r) => String(r[0])).filter((n) => n.startsWith('storelight_trial_'))
  const backup = async (): Promise<string> => {
    if (engine === 'postgres') {
      const { PassThrough } = await import('node:stream')
      const out = new PassThrough()
      const parts: Buffer[] = []
      out.on('data', (d: Buffer) => parts.push(d))
      await ws.backupPostgres('trial_a', out, signal())
      return Buffer.concat(parts).toString()
    }
    let text = ''
    await ws.backupScript('trial_a', { write: async (t) => { text += t }, progress: () => {} }, signal())
    return text
  }
  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), 'trial-'))
    if (engine === 'postgres') {
      for (const tool of ['pg_dump', 'psql']) {
        const file = join(folder, tool)
        await writeFile(file, `#!/bin/sh\nexec docker exec -i -e PGHOST -e PGUSER -e PGDATABASE -e PGPASSWORD -e PGSSLMODE -e PGOPTIONS -e PGPORT=5432 tests-postgres-1 ${tool} "$@"\n`)
        await chmod(file, 0o755)
      }
      process.env['PATH'] = `${folder}:${path}`
    }
    ws = new Workspace(base(engine, port, user), { password })
    await run('DROP DATABASE IF EXISTS trial_a')
    await run('CREATE DATABASE trial_a')
    await run('CREATE TABLE people (id int PRIMARY KEY, name varchar(40))', 'trial_a')
    await run("INSERT INTO people VALUES (1, 'Ada'), (2, 'Lin'), (3, 'Sam')", 'trial_a')
    await run('CREATE TABLE notes (id int PRIMARY KEY, person int REFERENCES people (id))', 'trial_a')
    await run('INSERT INTO notes VALUES (1, 1)', 'trial_a')
    await run('CREATE VIEW named AS SELECT name FROM people', 'trial_a')
  }, 60_000)
  afterAll(async () => {
    process.env['PATH'] = path
    await run('DROP DATABASE IF EXISTS trial_a').catch(() => {})
    await ws.close()
    await rm(folder, { recursive: true, force: true })
  })

  it('restores, counts, compares and leaves nothing behind', async () => {
    const text = await backup()
    const same = await ws.testBackup('trial_a', from(text), signal(), () => {})
    expect(same).toMatchObject({ tables: 2, views: 1, rows: 4, differs: [], missing: [] })
    expect(same.left).toBeUndefined()
    expect(await trials()).toEqual([])

    // The database goes on after the backup: the report says where it is no longer the same.
    await run("INSERT INTO people VALUES (4, 'Kim')", 'trial_a')
    await run('CREATE TABLE later (id int)', 'trial_a')
    const moved = await ws.testBackup('trial_a', from(text), signal(), () => {})
    expect(moved.differs).toEqual([{ table: 'people', backup: 3, now: 4 }])
    expect(moved.missing).toEqual(['later'])
    expect(await run('SELECT COUNT(*) FROM people', 'trial_a')).toEqual([['4']])
    expect(await trials()).toEqual([])
  }, 120_000)

  it('says what is wrong with a broken file, and still cleans up', async () => {
    await expect(ws.testBackup('trial_a', from('CREATE TABLE a (id int);\nINSERT INTO a VALUES (1);\nINSERT INTO missing_table VALUES (1);\n'), signal(), () => {})).rejects.toThrow(/missing_table/)
    expect(await trials()).toEqual([])
    const reader = new Workspace({ ...base(engine, port, user), readOnly: true }, { password })
    await expect(reader.testBackup('trial_a', from(''), signal(), () => {})).rejects.toThrow(/read-only/)
    await reader.close()
  }, 60_000)

  it('makes a branch, which goes its own way, and deletes it', async () => {
    await run('DROP DATABASE IF EXISTS trial_a_try')
    try {
      const rows: number[] = []
      const made = await ws.branch('trial_a', 'trial_a_try', signal(), (n) => rows.push(n))
      expect(made).toMatchObject({ database: 'trial_a_try', origin: 'trial_a' })
      expect(await run('SELECT COUNT(*) FROM notes', 'trial_a_try')).toEqual([['1']])
      // The view reads the table beside it, not the one it was copied from.
      await run("UPDATE people SET name = 'Grace' WHERE id = 1", 'trial_a_try')
      await run('ALTER TABLE people ADD nick varchar(20)', 'trial_a_try')
      expect((await run("SELECT name FROM named WHERE name IN ('Ada', 'Grace')", 'trial_a_try'))).toEqual([['Grace']])
      expect((await run("SELECT name FROM named WHERE name IN ('Ada', 'Grace')", 'trial_a'))).toEqual([['Ada']])
      const schema = engine === 'mysql' ? 'trial_a' : engine === 'mssql' ? 'dbo' : 'public'
      expect((await ws.describe('trial_a', schema, 'people')).columns.map((c) => c.name)).toEqual(['id', 'name'])

      // A name that is taken is refused, and what has it stays.
      await expect(ws.branch('trial_a', 'trial_a_try', signal(), () => {})).rejects.toThrow(/exist/i)
      expect(await run('SELECT COUNT(*) FROM notes', 'trial_a_try')).toEqual([['1']])
      await expect(ws.branch('trial_a', 'a-b', signal(), () => {})).rejects.toThrow(/letters/)

      // Also while a tab still uses it.
      expect(await ws.dropDatabase('trial_a_try', 'trial_a')).toBeUndefined()
      expect((await run(list)).map((r) => r[0])).not.toContain('trial_a_try')
    } finally {
      await ws.dropDatabase('trial_a_try', 'trial_a')
    }
  }, 120_000)

  it('leaves nothing behind when a branch is stopped or cannot be finished', async () => {
    const names = async (): Promise<unknown[]> => (await run(list)).map((r) => r[0])
    await run('DROP DATABASE IF EXISTS trial_a_stopped')
    const job = new AbortController()
    const work = ws.branch('trial_a', 'trial_a_stopped', job.signal, () => {})
    const refused = expect(work).rejects.toThrow()
    while (!(await names()).includes('trial_a_stopped')) await new Promise((r) => setTimeout(r, 5))
    job.abort()
    await refused
    expect(await names()).not.toContain('trial_a_stopped')
    const reader = new Workspace({ ...base(engine, port, user), readOnly: true }, { password })
    await expect(reader.branch('trial_a', 'trial_a_read', signal(), () => {})).rejects.toThrow(/read-only/)
    await reader.close()
  }, 60_000)
})
