import { fork } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyTables, type Place } from '../../src/core/copy'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { linkByName, pickSubset } from '../../src/core/subset'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile, CopyResult, Subset, SubsetReport } from '../../src/shared/types'

setSqliteProcess(() => {
  const child = fork(join(import.meta.dirname, '../../src/core/sqliteHost.ts'), { silent: true })
  return {
    send: (m) => void child.send(m), onMessage: (l) => void child.on('message', (m) => l(m as HostReply)),
    onExit: (l) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
})

type Name = 'mysql' | 'mariadb' | 'postgres' | 'mssql' | 'oracle' | 'sqlite'
const NAMES: Name[] = ['mysql', 'mariadb', 'postgres', 'mssql', 'oracle', 'sqlite']
const signal = new AbortController().signal
let folder: string
const spaces = {} as Record<Name, Workspace>
let goal: Workspace
const DATABASE: Record<Name, string> = { mysql: 'piece_a', mariadb: 'piece_a', postgres: '', mssql: '', oracle: '', sqlite: '' }
const SCHEMA: Record<Name, string> = { mysql: 'piece_a', mariadb: 'piece_a', postgres: 'piece_a', mssql: 'piece_a', oracle: 'SHOP', sqlite: 'main' }
const profile = (name: Name, file = ''): ConnectionProfile => ({
  id: name, name, engine: name === 'mariadb' ? 'mysql' : name, host: '127.0.0.1', port: { mysql: 33061, mariadb: 33062, postgres: 54321, mssql: 14331, oracle: 11521, sqlite: 0 }[name],
  user: { mysql: 'root', mariadb: 'root', postgres: 'postgres', mssql: 'sa', oracle: 'shop', sqlite: '' }[name],
  database: name === 'postgres' ? 'shop' : name === 'oracle' ? 'FREEPDB1' : '', file, environment: 'development', readOnly: false, tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' },
  ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 60_000,
})
const ask = async (space: Workspace, sql: string, database = ''): Promise<(string | null)[][]> => {
  const report = await space.run('t', sql, { database, maxRows: 5000, manualCommit: false })
  const failed = report.outcomes.find((o) => o.error)
  if (failed) throw new Error(`${failed.error!.message}\n${failed.sql}`)
  return (report.outcomes.at(-1)!.results[0]?.rows ?? []) as (string | null)[][]
}
// Capitals in Oracle, so names are written without quotes everywhere.
const T = (name: Name, table: string): string => (name === 'oracle' ? table.toUpperCase() : table)
const TABLES = ['piece_items', 'piece_orders', 'piece_people', 'piece_products', 'piece_notes']
const at = (name: Name, table: string): string => (name === 'postgres' || name === 'mssql' ? `piece_a.${table}` : table)
const make = (name: Name): string[] => {
  const [text, whole] = name === 'oracle' ? ['varchar2(40)', 'number(10)'] : ['varchar(40)', 'int']
  const t = (x: string): string => at(name, x)
  const n = (x: number, f: (i: number) => string): string[] => Array.from({ length: x }, (_, i) => f(i + 1))
  return [
    `CREATE TABLE ${t('piece_people')} (id ${whole} PRIMARY KEY, email ${text}, invited_by ${whole}, CONSTRAINT piece_inviter FOREIGN KEY (invited_by) REFERENCES ${t('piece_people')} (id))`,
    `CREATE TABLE ${t('piece_products')} (shop ${whole} NOT NULL, code ${text} NOT NULL, price ${whole}, PRIMARY KEY (shop, code))`,
    `CREATE TABLE ${t('piece_orders')} (id ${whole} PRIMARY KEY, person ${whole}, state ${text}, CONSTRAINT piece_person FOREIGN KEY (person) REFERENCES ${t('piece_people')} (id))`,
    `CREATE TABLE ${t('piece_items')} (order_no ${whole} NOT NULL, line ${whole} NOT NULL, shop ${whole}, code ${text}, PRIMARY KEY (order_no, line), CONSTRAINT piece_order FOREIGN KEY (order_no) REFERENCES ${t('piece_orders')} (id), CONSTRAINT piece_product FOREIGN KEY (shop, code) REFERENCES ${t('piece_products')} (shop, code))`,
    `CREATE TABLE ${t('piece_notes')} (id ${whole} PRIMARY KEY, body ${text})`,
    // 1 invited 2, 2 invited 3 and so on up to 4. The others came by themselves.
    ...n(20, (i) => `INSERT INTO ${t('piece_people')} VALUES (${i}, 'person${i}@shop.in', ${i > 1 && i < 5 ? i - 1 : 'NULL'})`),
    ...n(10, (i) => `INSERT INTO ${t('piece_products')} VALUES (${i % 2}, 'it''s ${i}', ${i})`),
    // The newest three orders are of person 4, person 9 and nobody.
    ...n(30, (i) => `INSERT INTO ${t('piece_orders')} VALUES (${i}, ${i === 30 ? 4 : i === 29 ? 9 : i === 28 ? 'NULL' : 1 + (i % 20)}, '${i % 2 ? 'paid' : 'new'}')`),
    ...n(30, (i) => `INSERT INTO ${t('piece_items')} VALUES (${i}, 1, ${i % 10 % 2}, 'it''s ${i % 10 || 10}')`),
    `INSERT INTO ${t('piece_items')} VALUES (30, 2, NULL, NULL)`,
    `INSERT INTO ${t('piece_notes')} VALUES (1, 'not part of it')`,
  ]
}
const drop = async (name: Name): Promise<void> => { for (const t of TABLES) await ask(spaces[name], `DROP TABLE ${at(name, t)}`, DATABASE[name]).catch(() => {}) }
const from = (name: Name): Place => ({ workspace: spaces[name], database: DATABASE[name], schema: SCHEMA[name] })
const pick = (name: Name, subset: Subset): Promise<SubsetReport> =>
  spaces[name].apart(DATABASE[name], signal, async (s) => (await pickSubset(s, spaces[name].profile.engine as 'mysql', SCHEMA[name], { ...subset, table: T(name, subset.table) }, signal)).report)
const counts = (report: SubsetReport): Record<string, number> => Object.fromEntries(report.tables.map((t) => [t.name.toLowerCase(), t.rows]))
const copy = (name: Name, subset: Subset): Promise<CopyResult[]> =>
  copyTables(from(name), { workspace: goal, database: '', schema: 'main' }, { jobId: 'j', tables: [], existing: 'skip', structureOnly: false, target: { connectionId: '', database: '', schema: '' }, subset: { ...subset, table: T(name, subset.table) } }, signal, () => {})

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'storelight-piece-'))
  for (const file of ['a.sqlite', 'b.sqlite']) await writeFile(join(folder, file), '')
  for (const name of NAMES) spaces[name] = new Workspace(profile(name, join(folder, 'a.sqlite')), { password: name === 'mssql' ? 'Test-pw-1' : 'testpw' })
  goal = new Workspace(profile('sqlite', join(folder, 'b.sqlite')), {})
  await Promise.all(NAMES.map(async (name) => {
    if (name === 'mysql' || name === 'mariadb') await ask(spaces[name], 'DROP DATABASE IF EXISTS piece_a; CREATE DATABASE piece_a')
    if (name === 'postgres') await ask(spaces[name], 'DROP SCHEMA IF EXISTS piece_a CASCADE; CREATE SCHEMA piece_a')
    if (name === 'mssql') { await drop(name); await ask(spaces[name], 'DROP SCHEMA IF EXISTS piece_a'); await ask(spaces[name], 'CREATE SCHEMA piece_a') }
    if (name === 'oracle') await drop(name)
    for (const sql of make(name)) await ask(spaces[name], sql, DATABASE[name])
  }))
}, 120_000)
afterAll(async () => {
  for (const name of ['mysql', 'mariadb'] as const) await ask(spaces[name], 'DROP DATABASE piece_a')
  await ask(spaces.postgres, 'DROP SCHEMA piece_a CASCADE')
  await drop('mssql'); await drop('oracle')
  await ask(spaces.mssql, 'DROP SCHEMA piece_a')
  await Promise.all([...NAMES.map((n) => spaces[n].close()), goal.close()])
  await rm(folder, { recursive: true, force: true })
})

describe.each(NAMES)('a small piece of %s', (name) => {
  it('takes what the rows point at, and what points at them', async () => {
    // Person 4 was invited by 3, who was invited by 2, who was invited by 1.
    expect(counts(await pick(name, { table: 'piece_orders', count: 3, children: true }))).toEqual({ piece_people: 5, piece_orders: 3, piece_products: 3, piece_items: 4 })
    expect(counts(await pick(name, { table: 'piece_orders', count: 3, children: false }))).toEqual({ piece_people: 5, piece_orders: 3 })
    expect(counts(await pick(name, { table: 'piece_orders', count: 50, where: "state = 'paid' AND id > 20", children: false })).piece_orders).toBe(5)
    expect(await pick(name, { table: 'piece_orders', count: 5, where: 'id > 900', children: true })).toEqual({ tables: [] })
  })
  it('copies only those rows, with keys that all lead somewhere', async () => {
    const done = await copy(name, { table: 'piece_orders', count: 3, children: true })
    expect(done.map((r) => [r.table.toLowerCase(), r.status, r.rows, r.error]).sort()).toEqual([['piece_items', 'copied', 4, undefined], ['piece_orders', 'copied', 3, undefined], ['piece_people', 'copied', 5, undefined], ['piece_products', 'copied', 3, undefined]])
    expect((await ask(goal, 'SELECT id FROM piece_people ORDER BY id')).flat()).toEqual(['1', '2', '3', '4', '9'])
    expect((await ask(goal, 'SELECT id FROM piece_orders ORDER BY id')).flat()).toEqual(['28', '29', '30'])
    expect((await ask(goal, 'SELECT code FROM piece_products ORDER BY code')).flat()).toEqual(["it's 10", "it's 8", "it's 9"])
    expect(await ask(goal, 'PRAGMA foreign_key_check')).toEqual([])
    // The copy has the foreign keys too, and people point at people, so the keys are not asked while the tables go.
    await ask(goal, `PRAGMA foreign_keys = OFF; ${['piece_items', 'piece_orders', 'piece_products', 'piece_people'].map((t) => `DROP TABLE ${T(name, t)}`).join('; ')}; PRAGMA foreign_keys = ON`)
  })
})

describe('a small piece', () => {
  it('follows names of columns where there are no foreign keys, and says so', async () => {
    await ask(spaces.sqlite, "CREATE TABLE city (id integer PRIMARY KEY, name text); CREATE TABLE shops (id integer PRIMARY KEY, city_id integer); INSERT INTO city VALUES (1, 'Pune'), (2, 'Goa'); INSERT INTO shops VALUES (1, 2), (2, 2)")
    expect(await pick('sqlite', { table: 'shops', count: 9, children: false })).toEqual({ tables: [{ name: 'city', rows: 1, guessed: true }, { name: 'shops', rows: 2 }] })
    expect(await pick('sqlite', { table: 'city', count: 9, children: true })).toEqual({ tables: [{ name: 'city', rows: 2 }, { name: 'shops', rows: 2, guessed: true }] })
    expect(linkByName('category_id', ['categories'])).toBe('categories')
    expect(linkByName('paid', ['pas'])).toBeNull()
  })
  it('refuses a condition that is more than one', async () => {
    await expect(pick('sqlite', { table: 'shops', count: 1, where: '1=1; DROP TABLE shops', children: false })).rejects.toThrow('one condition')
    await expect(pick('sqlite', { table: 'shops', count: 0, children: false })).rejects.toThrow('from 1 to')
  })
  it('takes thousands of rows', async () => {
    await ask(spaces.sqlite, "CREATE TABLE many (id integer PRIMARY KEY, city_id integer); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 9000) INSERT INTO many SELECT i, 1 + i % 2 FROM n")
    const done = await copy('sqlite', { table: 'many', count: 7000, children: false })
    expect(done.map((r) => [r.table, r.rows])).toEqual([['city', 2], ['many', 7000]])
    expect(await ask(goal, 'SELECT min(id), max(id) FROM many')).toEqual([['2001', '9000']])
  })
})
