import { fork } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { findPeople, findPerson } from '../../src/core/people'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { Workspace } from '../../src/core/workspace'
import { NO_NAMES } from '../../src/shared/personal'
import type { SqlEngine } from '../../src/shared/rows'
import type { ConnectionProfile, Engine } from '../../src/shared/types'

setSqliteProcess(() => {
  const child = fork(join(import.meta.dirname, '../../src/core/sqliteHost.ts'), { silent: true })
  return { send: (m) => void child.send(m), onMessage: (l) => void child.on('message', (m) => l(m as HostReply)), onExit: (l) => void child.on('exit', l), kill: () => void child.kill('SIGKILL') }
})
const signal = new AbortController().signal
interface Server { name: string; engine: Engine; port: number; user: string; password: string; database: string; at: string; schema: string; accounts: string[]; gone: string[] }
/** `ppl_all` reads both tables, `ppl_one` only the city and name of customers, `ppl_via` gets it all through a role, and `ppl_no` nothing. */
const SERVERS: Server[] = [
  ...(['MySQL', 'MariaDB'] as const).map((name): Server => ({
    name, engine: 'mysql', port: name === 'MySQL' ? 33061 : 33062, user: 'root', password: 'testpw', database: '', at: 'people_a', schema: 'people_a',
    accounts: [...['all', 'one', 'via', 'no'].map((u) => `CREATE USER ppl_${u}@'%' IDENTIFIED BY 'Test-pw-1'`), 'CREATE ROLE ppl_role', "GRANT SELECT ON people_a.* TO ppl_all@'%'", "GRANT SELECT (name, city) ON people_a.customers TO ppl_one@'%'", 'GRANT SELECT ON people_a.* TO ppl_role', "GRANT ppl_role TO ppl_via@'%'"],
    gone: [...['all', 'one', 'via', 'no'].map((u) => `DROP USER IF EXISTS ppl_${u}@'%'`), 'DROP ROLE IF EXISTS ppl_role'],
  })),
  {
    name: 'PostgreSQL', engine: 'postgres', port: 54321, user: 'postgres', password: 'testpw', database: 'shop', at: '', schema: 'people_a',
    accounts: [...['all', 'one', 'via', 'no'].map((u) => `CREATE USER ppl_${u}`), 'CREATE ROLE ppl_role', ...['all', 'one', 'role'].map((u) => `GRANT USAGE ON SCHEMA people_a TO ppl_${u}`), 'GRANT SELECT ON ALL TABLES IN SCHEMA people_a TO ppl_all, ppl_role', 'GRANT SELECT (name, city) ON people_a.customers TO ppl_one', 'GRANT ppl_role TO ppl_via'],
    gone: ['DROP SCHEMA IF EXISTS people_a CASCADE', ...['all', 'one', 'via', 'no', 'role'].map((u) => `DROP ROLE IF EXISTS ppl_${u}`)],
  },
  {
    name: 'SQL Server', engine: 'mssql', port: 14331, user: 'sa', password: 'Test-pw-1', database: '', at: 'tempdb', schema: 'people_a',
    accounts: [...['all', 'one', 'via', 'no'].map((u) => `CREATE USER ppl_${u} WITHOUT LOGIN`), 'CREATE ROLE ppl_role', 'GRANT SELECT ON SCHEMA::people_a TO ppl_all', 'GRANT SELECT ON SCHEMA::people_a TO ppl_role', 'GRANT SELECT ON people_a.customers (name, city) TO ppl_one', 'ALTER ROLE ppl_role ADD MEMBER ppl_via', 'GRANT SELECT ON SCHEMA::people_a TO ppl_no', 'DENY SELECT ON SCHEMA::people_a TO ppl_no'],
    gone: ['DROP TABLE IF EXISTS people_a.items, people_a.orders, people_a.customers', ...['all', 'one', 'via', 'no'].map((u) => `DROP USER IF EXISTS ppl_${u}`), 'DROP ROLE IF EXISTS ppl_role', 'DROP SCHEMA IF EXISTS people_a'],
  },
  { name: 'Oracle', engine: 'oracle', port: 11521, user: 'shop', password: 'testpw', database: 'FREEPDB1', at: '', schema: 'SHOP', accounts: [], gone: ['DROP TABLE ppl_items', 'DROP TABLE ppl_orders', 'DROP TABLE ppl_customers'] },
  { name: 'SQLite', engine: 'sqlite', port: 1, user: '', password: '', database: '', at: '', schema: 'main', accounts: [], gone: [] },
]
let folder: string
beforeAll(async () => { folder = await mkdtemp(join(tmpdir(), 'storelight-people-')); await writeFile(join(folder, 'a.sqlite'), '') })
afterAll(() => rm(folder, { recursive: true, force: true }))

describe.each(SERVERS)('personal data on $name', ({ name, engine, port, user, password, database, at, schema, accounts, gone }) => {
  let w: Workspace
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
  // Oracle has one schema here, so its tables have names of their own.
  const t = (table: string): string => (engine === 'oracle' ? `ppl_${table}` : engine === 'postgres' || engine === 'mssql' ? `people_a.${table}` : table)
  const plain = (table: string): string => table.toLowerCase().replace(/^ppl_/, '')
  const drop = async (): Promise<void> => { for (const g of gone) await run(g).catch(() => {}) }
  beforeAll(async () => {
    w = new Workspace({
      id: name, name, engine, host: '127.0.0.1', port, user, database, file: join(folder, 'a.sqlite'), environment: 'development', readOnly: false, tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' },
      ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 60_000,
    } satisfies ConnectionProfile, { password })
    if (engine === 'mysql') await w.run('t', 'DROP DATABASE IF EXISTS people_a; CREATE DATABASE people_a', { database: '', maxRows: 1, manualCommit: false })
    await drop()
    if (engine === 'postgres' || engine === 'mssql') await run('CREATE SCHEMA people_a')
    const text = engine === 'oracle' ? 'varchar2(60)' : 'varchar(60)'
    await run(
      `CREATE TABLE ${t('customers')} (id int PRIMARY KEY, name ${text}, email ${text} NOT NULL UNIQUE, city ${text})`,
      `CREATE TABLE ${t('orders')} (id int PRIMARY KEY, customer_id int, shipping_address ${text}, total int, CONSTRAINT ppl_fk1 FOREIGN KEY (customer_id) REFERENCES ${t('customers')} (id))`,
      `CREATE TABLE ${t('items')} (id int PRIMARY KEY, order_id int, what ${text}, CONSTRAINT ppl_fk2 FOREIGN KEY (order_id) REFERENCES ${t('orders')} (id))`,
      ...[1, 2, 3].map((i) => `INSERT INTO ${t('customers')} VALUES (${i}, 'Person ${i}', 'p${i}@shop.in', 'Pune')`),
      ...[1, 2, 3, 4].map((i) => `INSERT INTO ${t('orders')} VALUES (${i}, ${1 + (i % 2)}, 'Street ${i}', 100)`),
      ...[1, 2, 3, 4, 5, 6].map((i) => `INSERT INTO ${t('items')} VALUES (${i}, ${1 + (i % 4)}, 'tea')`),
      ...accounts,
    )
  }, 60_000)
  afterAll(async () => { await drop(); if (engine === 'mysql') await w.run('t', 'DROP DATABASE people_a', { database: '', maxRows: 1, manualCommit: false }); await w.close() })
  const look = async () => { const r = await w.apart(at, signal, (s) => findPeople(s, engine as SqlEngine, schema, NO_NAMES, signal)); return { ...r, columns: r.columns.filter((c) => engine !== 'oracle' || c.table.startsWith('PPL_')) } }

  it('finds the columns, and who can read them', async () => {
    const report = await look()
    expect(report.columns.map((c) => `${plain(c.table)}.${c.column.toLowerCase()} ${c.kind}`).sort()).toEqual(['customers.email email', 'customers.name name', 'orders.shipping_address address'])
    const who = (table: string, column: string): string[] => { const c = report.columns.find((x) => plain(x.table) === table && x.column.toLowerCase() === column)!; return c.readers.map((r) => report.readers[r]!.name).filter((n) => /ppl_/.test(n)).sort() }
    if (!accounts.length) return expect(report.note).toBeTruthy()
    const role = engine === 'postgres' ? [] : ['ppl_role']
    expect(who('customers', 'name')).toEqual(['ppl_all', 'ppl_one', ...role, 'ppl_via'])
    expect(who('customers', 'email')).toEqual(['ppl_all', ...role, 'ppl_via'])
    expect(who('orders', 'shipping_address')).toEqual(['ppl_all', ...role, 'ppl_via'])
    expect(report.readers.filter((r) => r.all).map((r) => r.name).join()).toMatch(/root|postgres|sa/)
  })
  it('finds everything about one person, and writes what empties or removes it', async () => {
    const { columns } = await look()
    const person = (value: string) => w.apart(at, signal, (s) => findPerson(s, engine as SqlEngine, schema, value, columns, signal))
    const found = await person(engine === 'mssql' || engine === 'mysql' ? 'p1@shop.in' : ' P1@shop.in ')
    expect(found.tables.map((x) => [plain(x.name), x.rows.length, x.by?.toLowerCase()])).toEqual([['customers', 1, 'email'], ['orders', 2, undefined], ['items', 3, undefined]])
    expect((await person('nobody@shop.in')).tables).toEqual([])
    await run(...found.blank.split('\n').map((s) => s.slice(0, -1)))
    expect(await run(`SELECT name, email, city FROM ${t('customers')} WHERE id = 1`)).toEqual([[null, 'removed-1', 'Pune']])
    expect(await run(`SELECT count(*) FROM ${t('orders')} WHERE shipping_address IS NULL`)).toEqual([['2']])
    await run(...found.remove.split('\n').map((s) => s.slice(0, -1)))
    expect((await run(`SELECT count(*) FROM ${t('customers')}`))[0]).toEqual(['2'])
    expect((await run(`SELECT count(*) FROM ${t('items')}`))[0]).toEqual(['3'])
  })
})
