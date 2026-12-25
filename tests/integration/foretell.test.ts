import { fork } from 'node:child_process'
import { copyFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setDuckdbProcess } from '../../src/core/duckdb'
import { setSqliteProcess } from '../../src/core/sqlite'
import { Workspace } from '../../src/core/workspace'
import { affectedSql } from '../../src/shared/affected'
import type { ConnectionProfile, Engine } from '../../src/shared/types'

const spawn = (name: string) => {
  const child = fork(join(import.meta.dirname, '../../src/core', name), { silent: true })
  return {
    send: (m: object) => { if (child.connected) child.send(m) }, onMessage: (l: (m: never) => void) => void child.on('message', (m) => l(m as never)),
    onExit: (l: () => void) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
}
setDuckdbProcess(() => spawn('duckdbHost.ts'))
setSqliteProcess(() => spawn('sqliteHost.ts'))

const at = (engine: Engine, port: number, user: string, database: string, file?: string): ConnectionProfile => ({
  id: engine, name: 'test', engine, host: '127.0.0.1', port, user, database, environment: 'development', readOnly: false, ...(file ? { file } : {}),
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
})
const file = join(tmpdir(), `foretell-${process.pid}`)

describe.each([
  { name: 'MySQL', profile: at('mysql', 33061, 'root', 'shop'), password: 'testpw', schema: 'shop' },
  { name: 'PostgreSQL', profile: at('postgres', 54321, 'postgres', 'shop'), password: 'testpw', schema: 'public' },
  { name: 'SQL Server', profile: at('mssql', 14331, 'sa', 'tempdb'), password: 'Test-pw-1', schema: 'dbo' },
  { name: 'SQLite', profile: at('sqlite', 0, '', '', `${file}.sqlite`), password: '', schema: 'main' },
  { name: 'DuckDB', profile: at('duckdb', 0, '', '', `${file}.duckdb`), password: '', schema: 'main' },
])('telling what an UPDATE will write on $name', ({ profile, password, schema }) => {
  const { engine } = profile
  const ws = new Workspace(profile, { password })
  const run = async (sql: string): Promise<(string | null)[][]> => {
    const { outcomes } = await ws.run('t', sql, { database: '', maxRows: 50, manualCommit: false })
    const bad = outcomes.find((o) => o.error)
    if (bad) throw new Error(bad.error!.message)
    return (outcomes.at(-1)!.results.at(-1)?.rows ?? []) as (string | null)[][]
  }
  afterAll(async () => { await run('DROP TABLE IF EXISTS foretold').catch(() => {}); await ws.close(); await rm(profile.file ?? file, { force: true }) })

  beforeAll(async () => {
    if (engine === 'sqlite') await writeFile(profile.file!, '')
    if (engine === 'duckdb') await copyFile(join(import.meta.dirname, '../../npm/check.duckdb'), profile.file!)
  })

  it('says what is there afterwards, and changes nothing itself', async () => {
    await run(`DROP TABLE IF EXISTS foretold; CREATE TABLE foretold (id int PRIMARY KEY, name varchar(40), price decimal(9,2), day date, amount int); INSERT INTO foretold VALUES (1, 'a', 10.55, '2026-01-31', 7), (2, NULL, 3.33, NULL, 8), (3, 'c', NULL, '2026-02-01', 9)`)
    const all = () => run('SELECT id, name, price, day, amount FROM foretold ORDER BY id')
    const { columns } = await ws.describe('', schema, 'foretold')
    for (const sql of [
      "UPDATE foretold SET name = 'it''s', price = price * 1.07 WHERE id < 3",
      "UPDATE foretold SET day = '2026-05-06', amount = amount + 1, name = NULL",
      "UPDATE foretold SET name = coalesce(name, 'none'), price = 5 WHERE id = (SELECT max(id) FROM foretold WHERE id > 1)",
      'UPDATE foretold SET name = amount WHERE amount IN (8, 9)',
    ]) {
      const before = await all()
      const look = affectedSql(sql, engine)!
      const next = look.after(columns)!
      const told = (await ws.readOnce('p', '', next.sql, 5, new AbortController().signal)).rows as (string | null)[][]
      expect(await all(), sql).toEqual(before)
      // MySQL does not read the table that it changes in a subquery.
      if (engine === 'mysql' && sql.includes('max(id)')) continue
      await run(sql)
      const now = await all()
      const number = (v: string | null, at: number): string | null => (v !== null && columns[at]!.kind === 'number' ? String(Number(Number(v).toFixed(engine === 'sqlite' ? 1 : 9))) : v)
      for (const row of told) {
        const real = now.find((r) => r[0] === row[0])!
        expect(next.set.map((c, i) => number(row[columns.length + i]!, c)), sql).toEqual(next.set.map((c) => number(real[c]!, c)))
      }
      expect(told.length, sql).toBeGreaterThan(0)
    }
  })
})
