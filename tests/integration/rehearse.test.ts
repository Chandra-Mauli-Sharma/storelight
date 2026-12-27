import { fork } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setDuckdbProcess } from '../../src/core/duckdb'
import { backOf, sameOutcome, writtenBy, type Rehearsed } from '../../src/core/rehearse'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile, Engine } from '../../src/shared/types'

const host = (file: string) => () => {
  const child = fork(join(import.meta.dirname, `../../src/core/${file}.ts`), { silent: true })
  return { send: (m: unknown) => void child.send(m as object), onMessage: (l: (m: HostReply) => void) => void child.on('message', (m) => l(m as HostReply)), onExit: (l: () => void) => void child.on('exit', l), kill: () => void child.kill('SIGKILL') }
}
setSqliteProcess(host('sqliteHost') as never)
setDuckdbProcess(host('duckdbHost') as never)

interface Server { name: string; engine: Engine; port: number; user: string; password: string; database: string; at: string; schema: string }
const SERVERS: Server[] = [
  { name: 'MySQL', engine: 'mysql', port: 33061, user: 'root', password: 'testpw', database: '', at: 'rehearse_a', schema: 'rehearse_a' },
  { name: 'MariaDB', engine: 'mysql', port: 33062, user: 'root', password: 'testpw', database: '', at: 'rehearse_a', schema: 'rehearse_a' },
  { name: 'PostgreSQL', engine: 'postgres', port: 54321, user: 'postgres', password: 'testpw', database: 'shop', at: '', schema: 'public' },
  { name: 'SQL Server', engine: 'mssql', port: 14331, user: 'sa', password: 'Test-pw-1', database: '', at: 'tempdb', schema: 'dbo' },
  { name: 'Oracle', engine: 'oracle', port: 11521, user: 'shop', password: 'testpw', database: 'FREEPDB1', at: '', schema: 'SHOP' },
  { name: 'SQLite', engine: 'sqlite', port: 1, user: '', password: '', database: '', at: '', schema: 'main' },
  { name: 'DuckDB', engine: 'duckdb', port: 1, user: '', password: '', database: '', at: '', schema: 'main' },
]
let folder: string
beforeAll(async () => { folder = await mkdtemp(join(tmpdir(), 'storelight-rehearse-')) })
afterAll(() => rm(folder, { recursive: true, force: true }))

describe.each(SERVERS)('a rehearsal on $name', ({ name, engine, at, schema, port, user, password, database }) => {
  let w: Workspace
  const T = (table: string): string => (engine === 'oracle' ? table.toUpperCase() : table)
  const run = async (...all: string[]): Promise<string[][]> => {
    let rows: string[][] = []
    for (const sql of all) {
      const report = await w.run('t', sql, { database: at, maxRows: 5000, manualCommit: false })
      const failed = report.outcomes.find((o) => o.error)
      if (failed) throw new Error(`${failed.error!.message}\n${sql}`)
      rows = (report.outcomes.at(-1)?.results.at(-1)?.rows ?? []) as string[][]
    }
    return rows
  }
  const find = (names: string[]) => w.describe(at, names.length > 1 ? names.at(-2)! : schema, names.at(-1)!).then((d) => (d.columns.length ? d : null), () => null)
  const rehearse = (sql: string, keep?: (now: Rehearsed) => boolean): Promise<Rehearsed> => w.rehearse(at, sql, find, new AbortController().signal, keep)
  const seen = (r: Rehearsed): Record<string, string> => Object.fromEntries(r.tables.map((t) => [t.detail.name.toLowerCase(), t.gap ? 'gap' : (['changed', 'added', 'removed'] as const).map((k) => t.rows.filter((x) => x.kind === k).length).join('/')]))
  // DuckDB has no triggers, and does not follow keys when a row is deleted.
  const more = engine !== 'duckdb'
  const people = 'reh_people'; const orders = 'reh_orders'; const log = 'reh_log'; const big = 'reh_big'
  const drop = async (): Promise<void> => { for (const t of [orders, people, log, big]) await run(`DROP TABLE ${t}`).catch(() => {}); if (engine === 'postgres') await run('DROP FUNCTION IF EXISTS reh_note()') }

  beforeAll(async () => {
    const file = join(folder, `a.${engine}`)
    if (engine === 'sqlite') await writeFile(file, '')
    if (engine === 'duckdb') { const { DuckDBInstance } = await import('@duckdb/node-api'); (await DuckDBInstance.create(file)).closeSync() }
    w = new Workspace({
      id: name, name, engine, host: '127.0.0.1', port, user, database, file, environment: 'development', readOnly: false, tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' },
      ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 60_000,
    } satisfies ConnectionProfile, { password })
    if (at === 'rehearse_a') await w.run('t', 'CREATE DATABASE IF NOT EXISTS rehearse_a', { database: '', maxRows: 1, manualCommit: false })
    await drop()
    const [text, time] = [engine === 'oracle' ? 'varchar2(40)' : 'varchar(40)', engine === 'mssql' ? 'datetime2' : engine === 'mysql' ? 'datetime(3)' : 'timestamp']
    const auto = { mysql: 'int AUTO_INCREMENT PRIMARY KEY', postgres: 'int GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY', mssql: 'int IDENTITY PRIMARY KEY', oracle: 'number(10) GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY', sqlite: 'integer PRIMARY KEY AUTOINCREMENT', duckdb: 'int PRIMARY KEY' }[engine as 'mysql']
    await run(
      `CREATE TABLE ${people} (id int PRIMARY KEY, name ${text}, seen ${time})`,
      `CREATE TABLE ${orders} (id int PRIMARY KEY, person int, total int${more ? `, CONSTRAINT reh_fk FOREIGN KEY (person) REFERENCES ${people} (id) ON DELETE CASCADE` : ''})`,
      `CREATE TABLE ${log} (id ${auto}, what ${text})`,
      `CREATE TABLE ${big} (id int PRIMARY KEY, n int)`,
      ...[1, 2, 3, 4].map((i) => `INSERT INTO ${people} (id, name) VALUES (${i}, 'person ${i}')`),
      ...[1, 2, 3, 4, 5, 6].map((i) => `INSERT INTO ${orders} (id, person, total) VALUES (${i}, ${1 + (i % 3)}, ${i * 10})`),
      ...Array.from({ length: 3 }, (_, k) => (engine === 'oracle' ? `INSERT INTO ${big} SELECT LEVEL + ${k * 1000}, 1 FROM dual CONNECT BY LEVEL <= 1000` : `INSERT INTO ${big} VALUES ${Array.from({ length: 1000 }, (_x, i) => `(${k * 1000 + i + 1}, 1)`).join(', ')}`)),
    )
    if (engine === 'mysql' || engine === 'sqlite') await run(`CREATE TRIGGER reh_trigger AFTER UPDATE ON ${people} FOR EACH ROW ${engine === 'sqlite' ? 'BEGIN ' : ''}INSERT INTO ${log} (what) VALUES (NEW.name)${engine === 'sqlite' ? '; END' : ''}`)
    if (engine === 'postgres') await run(`CREATE FUNCTION reh_note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO ${log} (what) VALUES (NEW.name); RETURN NEW; END $$`, `CREATE TRIGGER reh_trigger AFTER UPDATE ON ${people} FOR EACH ROW EXECUTE FUNCTION reh_note()`)
    if (engine === 'mssql') await run(`CREATE TRIGGER reh_trigger ON ${people} AFTER UPDATE AS INSERT INTO ${log} (what) SELECT name FROM inserted`)
    if (engine === 'oracle') await run(`CREATE TRIGGER reh_trigger AFTER UPDATE ON ${people} FOR EACH ROW BEGIN INSERT INTO ${log} (what) VALUES (:NEW.name); END;`)
  }, 60_000)
  afterAll(async () => { await drop(); await w.close() })

  // The first rehearsal on a busy Oracle server can take longer than the app allows, so it may try again.
  it('shows every row before and after, also those that triggers write, and changes nothing', { retry: 2 }, async () => {
    const r = await rehearse(`UPDATE ${people} SET name = 'New' WHERE id <= 2`)
    expect(seen(r)).toEqual({ reh_people: '2/0/0', ...(more ? { reh_log: '0/2/0' } : {}) })
    const [first] = r.tables[0]!.rows
    expect([first!.before![T('name')], first!.after![T('name')]]).toEqual(['person 1', 'New'])
    expect(r.notes).toEqual([])
    expect((await run(`SELECT count(*) FROM ${people} WHERE name = 'New'`))[0]![0]).toBe('0')
    expect((await run(`SELECT count(*) FROM ${log}`))[0]![0]).toBe('0')
  })
  it('shows what goes along with a deleted row', async () => {
    const r = await rehearse(`DELETE FROM ${orders} WHERE id = 1; DELETE FROM ${people} WHERE id = ${more ? 1 : 4}`)
    expect(seen(r)).toEqual(more ? { reh_orders: '0/0/3', reh_people: '0/0/1' } : { reh_orders: '0/0/1', reh_people: '0/0/1' })
    expect((await run(`SELECT count(*) FROM ${orders}`))[0]![0]).toBe('6')
  })
  it('follows the rows of a large table', async () => {
    const r = await rehearse(`UPDATE ${big} SET n = 5 WHERE id BETWEEN 10 AND 12; INSERT INTO ${big} (id, n) VALUES (9001, 7); DELETE FROM ${big} WHERE id = 10; UPDATE ${big} SET n = 8 WHERE id = 9001`)
    expect(seen(r)).toEqual({ reh_big: '2/1/1' })
    expect(r.tables[0]!.rows.find((x) => x.kind === 'added')!.after).toEqual({ [T('id')]: '9001', [T('n')]: '8' })
    expect(seen(await rehearse(`UPDATE ${big} SET n = n + 1`))).toEqual({ reh_big: 'gap' })
    expect((await run(`SELECT sum(n) FROM ${big}`))[0]![0]).toBe('3000')
  })
  it('refuses what cannot be taken back, and says which statement is wrong', async () => {
    await expect(rehearse(`UPDATE ${people} SET name = 'x'; DROP TABLE ${orders}`)).rejects.toThrow('Statement 2 of 2 cannot be rehearsed')
    await expect(rehearse(`UPDATE ${people} SET name = 'x'; INSERT INTO ${people} (id) VALUES (1)`)).rejects.toThrow('Statement 2 of 2: ')
    expect((await run(`SELECT count(*) FROM ${people} WHERE name = 'x'`))[0]![0]).toBe('0')
  })
  it('makes the change for real only when it does the same as before, and can put it back', async () => {
    const now = engine === 'mssql' ? 'SYSDATETIME()' : engine === 'mysql' ? 'NOW(3)' : 'CURRENT_TIMESTAMP'
    const change = `UPDATE ${orders} SET total = total + 1 WHERE person = 2; UPDATE ${people} SET seen = ${now} WHERE id = 4; INSERT INTO ${log} (${engine === 'duckdb' ? 'id, ' : ''}what) VALUES (${engine === 'duckdb' ? '1, ' : ''}'done')`
    const first = await rehearse(change)
    // Someone else changes one of the rows in the meantime.
    await run(`UPDATE ${orders} SET total = 500 WHERE id = 1`)
    const second = await rehearse(change, (again) => sameOutcome(first, again))
    expect(second.kept).toBe(false)
    expect((await run(`SELECT total FROM ${orders} WHERE id = 1`))[0]![0]).toBe('500')
    const third = await rehearse(change, (again) => sameOutcome(second, again))
    expect(third.kept).toBe(true)
    expect((await run(`SELECT total FROM ${orders} WHERE id = 1`))[0]![0]).toBe('501')
    const back = backOf(third)
    // A trigger would write once more, so there is no way back then.
    if (more) return expect(back).toBeNull()
    await w.applyAll('t', at, back!)
    expect((await run(`SELECT total FROM ${orders} WHERE id = 1`))[0]![0]).toBe('500')
    expect((await run(`SELECT count(*) FROM ${log}`))[0]![0]).toBe('0')
  })
  it('puts back rows that were deleted together', async () => {
    if (!more) return
    const change = `DELETE FROM ${people} WHERE id = 3`
    const first = await rehearse(change)
    const done = await rehearse(change, (again) => sameOutcome(first, again))
    expect([done.kept, (await run(`SELECT count(*) FROM ${orders}`))[0]![0]]).toEqual([true, '4'])
    await w.applyAll('t', at, backOf(done)!)
    expect((await run(`SELECT count(*) FROM ${orders}`))[0]![0]).toBe('6')
    expect((await run(`SELECT name FROM ${people} WHERE id = 3`))[0]![0]).toBe('person 3')
  })
})

it('refuses a MySQL table that keeps no transactions', async () => {
  const w = new Workspace({
    id: 'x', name: 'x', engine: 'mysql', host: '127.0.0.1', port: 33061, user: 'root', database: '', environment: 'development', readOnly: false, tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' },
    ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 60_000,
  }, { password: 'testpw' })
  const run = (sql: string) => w.run('t', sql, { database: 'rehearse_a', maxRows: 10, manualCommit: false })
  await w.run('t', 'CREATE DATABASE IF NOT EXISTS rehearse_a', { database: '', maxRows: 1, manualCommit: false })
  await run('CREATE TABLE IF NOT EXISTS old_kind (id int PRIMARY KEY) ENGINE = MyISAM; REPLACE INTO old_kind VALUES (1)')
  await expect(w.rehearse('rehearse_a', 'DELETE FROM old_kind', (n) => w.describe('rehearse_a', 'rehearse_a', n.at(-1)!), new AbortController().signal)).rejects.toThrow('MyISAM')
  expect((await run('SELECT * FROM old_kind')).outcomes[0]!.results[0]!.rows).toHaveLength(1)
  await w.close()
})
it('finds the tables that a trigger writes into', () => {
  expect(writtenBy('CREATE TRIGGER t AFTER UPDATE OF a ON x FOR EACH ROW BEGIN INSERT INTO "Log" VALUES (1); UPDATE s.Sums SET n = 1; DELETE FROM old; END', 'postgres')).toEqual([['Log'], ['s', 'sums'], ['old']])
})
