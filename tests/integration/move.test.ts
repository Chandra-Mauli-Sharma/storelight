import { afterAll, expect, it } from 'vitest'
import { copyTables, type Place } from '../../src/core/copy'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile } from '../../src/shared/types'
const signal = new AbortController().signal
const base = { environment: 'development', readOnly: false, tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 60_000, host: '127.0.0.1', file: '' }
const P: Record<string, [Partial<ConnectionProfile>, string, string, string]> = {
  mysql: [{ engine: 'mysql', port: 33061, user: 'root', database: '' }, 'testpw', 'zz_a', 'zz_a'],
  postgres: [{ engine: 'postgres', port: 54321, user: 'postgres', database: 'shop' }, 'testpw', '', 'zz_a'],
  mssql: [{ engine: 'mssql', port: 14331, user: 'sa', database: 'master', tls: { mode: 'require', caPath: '', certPath: '', keyPath: '' } as never }, 'Test-pw-1', 'zzdb', 'dbo'],
  oracle: [{ engine: 'oracle', port: 11521, user: 'shop', database: 'FREEPDB1' }, 'testpw', '', 'SHOP'],
}
const at = (name: string): Place => { const [p, password, database, schema] = P[name]!; return { workspace: new Workspace({ ...base, id: name, name, ...p } as ConnectionProfile, { password }), database, schema } }
const run = async (pl: Place, sql: string[], database = pl.database) => { for (const s of sql) { const r = await pl.workspace.run('t', s, { database, maxRows: 100, manualCommit: false }); const f = r.outcomes.find((o) => o.error); if (f && !/DROP/.test(s)) throw new Error(f.error!.message + s); } }
const [my, pg, ms, ora] = [at('mysql'), at('postgres'), at('mssql'), at('oracle')]
const GONE = ['DROP VIEW zz_named', 'DROP TABLE zz_child CASCADE CONSTRAINTS PURGE', 'DROP TABLE zz_things CASCADE CONSTRAINTS PURGE']
const request = { jobId: 'j', tables: ['zz_child', 'zz_things'], existing: 'skip' as const, structureOnly: false, target: { connectionId: '', database: '', schema: '' }, views: true as const, check: true as const }
const KEY = { columns: ['thing'], refTable: 'zz_things', refColumns: ['id'], onDelete: 'CASCADE' }
const lower = (text: string): string => text.toLowerCase()

afterAll(async () => {
  await run(ora, GONE)
  await run(ms, ['DROP DATABASE zzdb'], 'master')
  await run(pg, ['DROP SCHEMA IF EXISTS zz_a CASCADE', 'DROP SCHEMA IF EXISTS zz_b CASCADE'])
  await run(my, ['DROP DATABASE zz_a'], '')
  for (const p of [my, pg, ms, ora]) await p.workspace.close()
})

it('moves tables, their key and a view from MySQL to SQL Server, Oracle and PostgreSQL, and finds both sides the same', async () => {
  await run(my, ['DROP DATABASE IF EXISTS zz_a', 'CREATE DATABASE zz_a'], '')
  await run(my, ['CREATE TABLE zz_things (id bigint AUTO_INCREMENT PRIMARY KEY, name varchar(80) NOT NULL, price decimal(20,4), day date)', 'CREATE TABLE zz_child (id int PRIMARY KEY, thing bigint, CONSTRAINT up FOREIGN KEY (thing) REFERENCES zz_things (id) ON DELETE CASCADE)',
    "INSERT INTO zz_things VALUES (7, 'a', 12.5, '2024-02-29'), (40, '', NULL, NULL)", 'INSERT INTO zz_child VALUES (1, 7), (2, NULL)', "CREATE VIEW zz_named AS SELECT c.id, t.name AS thing FROM zz_child c JOIN zz_things t ON t.id = c.thing WHERE t.name <> 'x\\'y'"])
  await run(pg, ['DROP SCHEMA IF EXISTS zz_a CASCADE', 'CREATE SCHEMA zz_a'])
  await run(ms, ["IF DB_ID('zzdb') IS NOT NULL DROP DATABASE zzdb", 'CREATE DATABASE zzdb'], 'master')
  await run(ora, GONE)
  for (const to of [ms, ora, pg]) {
    const done = await copyTables(my, to, request, signal, () => {})
    expect(done.map((r) => [lower(r.table), r.status, r.rows, r.differs, r.error])).toEqual([['zz_child', 'copied', 2, [], undefined], ['zz_things', 'copied', 2, [], undefined], ['zz_named', 'copied', 0, undefined, undefined]])
    const child = await to.workspace.catalog(to.database, (s) => s.describeTable(to.schema, to === ora ? 'ZZ_CHILD' : 'zz_child'))
    expect(child.foreignKeys.map((k) => ({ columns: k.columns.map(lower), refTable: lower(k.refTable), refColumns: k.refColumns.map(lower), onDelete: k.onDelete }))).toEqual([KEY])
  }
}, 60_000)

it('moves them on from SQL Server and Oracle to PostgreSQL', async () => {
  // Oracle cannot read a table in one moment that was made seconds ago.
  await new Promise((r) => setTimeout(r, 6000))
  for (const from of [ms, ora]) {
    await run(pg, ['DROP SCHEMA IF EXISTS zz_b CASCADE', 'CREATE SCHEMA zz_b'])
    const done = await copyTables(from, { ...pg, schema: 'zz_b' }, { ...request, tables: from === ora ? ['ZZ_CHILD', 'ZZ_THINGS'] : request.tables }, signal, () => {})
    // Other tests keep views of their own in the same place, which read tables that are not moved here.
    expect(done.filter((r) => /^zz_/i.test(r.table)).map((r) => [lower(r.table), r.status, r.rows, r.differs, r.error])).toEqual([['zz_child', 'copied', 2, [], undefined], ['zz_things', 'copied', 2, [], undefined], ['zz_named', 'copied', 0, undefined, undefined]])
    const child = await pg.workspace.catalog(pg.database, (s) => s.describeTable('zz_b', 'zz_child'))
    expect(child.foreignKeys.map((k) => ({ columns: k.columns, refTable: k.refTable, refColumns: k.refColumns, onDelete: k.onDelete }))).toEqual([KEY])
    const [set] = (await pg.workspace.run('t', 'SELECT id, thing FROM zz_b.zz_named', { database: pg.database, maxRows: 10, manualCommit: false })).outcomes[0]!.results
    expect(set!.rows).toEqual([['1', 'a']])
  }
}, 60_000)
