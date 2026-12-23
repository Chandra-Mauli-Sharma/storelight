import { fork } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { testDataContext, testRows } from '../../src/core/testData'
import { Workspace } from '../../src/core/workspace'
import { guessPlan, random, type ColumnPlan } from '../../src/shared/testData'
import type { Cell } from '../../src/shared/types'

setSqliteProcess(() => {
  const child = fork(join(import.meta.dirname, '../../src/core/sqliteHost.ts'), { silent: true })
  return {
    send: (m) => void child.send(m), onMessage: (l) => void child.on('message', (m) => l(m as HostReply)),
    onExit: (l) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
})

describe.each([['MySQL', 'mysql', 33061], ['MariaDB', 'mysql', 33062], ['PostgreSQL', 'postgres', 54321], ['SQL Server', 'mssql', 14331], ['SQLite', 'sqlite', 0]] as const)('making up rows on %s', (_name, engine, port) => {
  let folder = ''
  let ws: Workspace
  const ms = engine === 'mssql'
  const pg = engine === 'postgres'
  const schema = engine === 'sqlite' ? 'main' : ms ? 'dbo' : 'made_up'
  const database = ms ? 'made_up' : ''
  const run = async (script: string, where = database): Promise<Cell[][]> => {
    const { outcomes } = await ws.run('t', engine === 'mysql' && !/DATABASE/.test(script) ? `USE made_up;\n${script}` : pg && !/SCHEMA/.test(script) ? `SET search_path TO made_up;\n${script}` : script, { database: where, maxRows: 100, manualCommit: false })
    const failed = outcomes.find((o) => o.error)
    if (failed) throw new Error(`${failed.error!.message}\n${failed.sql.slice(0, 500)}`)
    return outcomes.at(-1)?.results.at(-1)?.rows ?? []
  }
  const context = (table: string, all = true) => ws.catalog(database, async (s) => testDataContext(s, engine, await s.describeTable(schema, table), all))
  const fill = async (table: string, count: number, change: (p: ColumnPlan[]) => ColumnPlan[] = (p) => p): Promise<number> => {
    const c = await context(table)
    const { columns, batches } = testRows(c, change(guessPlan(await context(table, false), engine)), engine, count, random(count))
    return ws.importRows(database, c.detail, columns, batches, new AbortController().signal, () => {})
  }
  const clean = { mysql: 'DROP DATABASE IF EXISTS made_up', postgres: 'DROP SCHEMA IF EXISTS made_up CASCADE', mssql: "IF DB_ID('made_up') IS NOT NULL BEGIN ALTER DATABASE made_up SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE made_up END", sqlite: '' }[engine]
  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), 'made-'))
    const file = join(folder, 'a.sqlite')
    if (engine === 'sqlite') await writeFile(file, '')
    ws = new Workspace({
      id: 'x', name: 'test', engine, host: '127.0.0.1', port, user: { mysql: 'root', postgres: 'postgres', mssql: 'sa', sqlite: '' }[engine], database: { mysql: '', postgres: 'shop', mssql: 'master', sqlite: '' }[engine], environment: 'development', readOnly: false,
      ...(engine === 'sqlite' ? { file } : {}), tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 15_000, statementTimeoutMs: 0,
    }, { password: ms ? 'Test-pw-1' : 'testpw' })
    if (clean) await run(`${clean};\nCREATE ${pg ? 'SCHEMA' : 'DATABASE'} made_up`, '')
    const id = { mysql: 'id int AUTO_INCREMENT PRIMARY KEY', postgres: 'id serial PRIMARY KEY', mssql: 'id int IDENTITY PRIMARY KEY', sqlite: 'id integer PRIMARY KEY' }[engine]
    const types = {
      mysql: "t tinyint, u tinyint unsigned, y year, f float, b bit(1), ok tinyint(1), d date, dt datetime, ts timestamp NULL, ti time, bin varbinary(4), bl blob, j json, e enum('x','it''s') NOT NULL, c char(2), g geometry, lt longtext",
      postgres: "t smallint, u bigint, f real, ok boolean NOT NULL, d date, dt timestamp, ts timestamptz, ti time, bl bytea, j jsonb, e mood NOT NULL, c char(2), g inet, a text[], id2 uuid UNIQUE, m money, lt text",
      mssql: 't tinyint, u bigint, f real, ok bit NOT NULL, d date, dt datetime, d2 datetime2(3), ts datetimeoffset, sm smalldatetime, ti time, bin binary(4), bl varbinary(max), c nchar(2), g geography, id2 uniqueidentifier UNIQUE, m money, x xml, v rowversion, lt nvarchar(max)',
      sqlite: 't integer, f real, ok boolean NOT NULL, d date, dt datetime, bl blob, c char(2), lt text, updated_at text',
    }[engine]
    if (pg) await run("CREATE TYPE mood AS ENUM ('sad', 'it''s')")
    await run(`CREATE TABLE customers (${id}, name varchar(40) NOT NULL, email varchar(30) NOT NULL UNIQUE, price decimal(6,2) NOT NULL, ${types});
      CREATE TABLE places (country varchar(2) NOT NULL, code varchar(4) NOT NULL, PRIMARY KEY (country, code));
      CREATE TABLE orders (id int NOT NULL PRIMARY KEY, customer_id int NOT NULL, country varchar(2), code varchar(4), qty int NOT NULL, parent int, FOREIGN KEY (customer_id) REFERENCES customers (id), FOREIGN KEY (country, code) REFERENCES places (country, code), FOREIGN KEY (parent) REFERENCES orders (id));
      CREATE TABLE pairs (a int NOT NULL, b int NOT NULL, note varchar(20), PRIMARY KEY (a, b), FOREIGN KEY (a) REFERENCES customers (id))`)
  }, 60_000)
  afterAll(async () => { await ws.closeSlot('t'); if (clean) await run(clean, ''); await ws.close(); await rm(folder, { recursive: true, force: true }) }, 60_000)

  it('fills tables of every type, with links and unique values', async () => {
    await expect(fill('orders', 5)).rejects.toThrow(/customers, which has no rows/)
    expect(await fill('customers', 1200)).toBe(1200)
    expect(await fill('customers', 1200)).toBe(1200)
    expect(await fill('places', 300)).toBe(300)
    expect(await fill('orders', 700)).toBe(700)
    expect(await fill('orders', 700)).toBe(700)
    expect((await run('SELECT COUNT(*), MAX(id), COUNT(parent) FROM orders')).map((r) => [String(r[0]), String(r[1]), Number(r[2]) > 400])).toEqual([['1400', '1400', true]])
    expect(await fill('pairs', 900)).toBe(900)
  }, 60_000)

  it('adds nothing when it runs out of values', async () => {
    const before = await run('SELECT COUNT(*) FROM pairs')
    await expect(fill('pairs', 900, (p) => p.map((x) => (x.column === 'a' ? { ...x, maker: 'choice', choices: ['1'] } : x.column === 'b' ? { ...x, min: '1', max: '600' } : x)))).rejects.toThrow(/a and b must be unique/)
    expect(await run('SELECT COUNT(*) FROM pairs')).toEqual(before)
  }, 30_000)
})
