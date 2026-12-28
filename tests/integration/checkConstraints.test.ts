import { fork } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDuckdb, setDuckdbProcess } from '../../src/core/duckdb'
import { setSqliteProcess } from '../../src/core/sqlite'
import { Workspace } from '../../src/core/workspace'
import { alterTableSql, blankTable, createTableSql, draftFrom, newColumn, type TableDraft } from '../../src/shared/ddl'
import type { ConnectionProfile, Engine, TableDetail } from '../../src/shared/types'

const spawn = (file: string) => () => {
  const child = fork(join(import.meta.dirname, '../../src/core', file), { silent: true })
  return {
    send: (m: object) => { if (child.connected) child.send(m) }, onMessage: (l: (m: never) => void) => void child.on('message', (m) => l(m as never)),
    onExit: (l: () => void) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
}
setSqliteProcess(spawn('sqliteHost.ts'))
setDuckdbProcess(spawn('duckdbHost.ts'))

let folder = ''
beforeAll(async () => { folder = await mkdtemp(join(tmpdir(), 'storelight-rules-')) })
afterAll(() => rm(folder, { recursive: true, force: true }))

const T = 'rules_made'
const servers: { name: string; engine: Engine; port: number; user: string; password: string; database: string; schema: string; text: string; int: string }[] = [
  { name: 'MySQL', engine: 'mysql', port: 33061, user: 'root', password: 'testpw', database: 'shop', schema: 'shop', text: 'varchar(20)', int: 'int' },
  { name: 'MariaDB', engine: 'mysql', port: 33062, user: 'root', password: 'testpw', database: 'shop', schema: 'shop', text: 'varchar(20)', int: 'int' },
  { name: 'PostgreSQL', engine: 'postgres', port: 54321, user: 'postgres', password: 'testpw', database: 'shop', schema: 'public', text: 'text', int: 'integer' },
  { name: 'SQL Server', engine: 'mssql', port: 14331, user: 'sa', password: 'Test-pw-1', database: 'shop_test', schema: 'dbo', text: 'varchar(20)', int: 'int' },
  { name: 'Oracle', engine: 'oracle', port: 11521, user: 'shop', password: 'testpw', database: 'FREEPDB1', schema: 'SHOP', text: 'varchar2(20)', int: 'number(10)' },
  { name: 'SQLite', engine: 'sqlite', port: 1, user: '', password: '', database: '', schema: 'main', text: 'text', int: 'integer' },
  { name: 'DuckDB', engine: 'duckdb', port: 1, user: '', password: '', database: '', schema: 'main', text: 'varchar', int: 'integer' },
]

describe.each(servers)('checks of $name', ({ name, engine, port, user, password, database, schema, text, int }) => {
  let ws: Workspace
  const table = engine === 'oracle' ? T.toUpperCase() : T
  const look = (): Promise<TableDetail> => ws.catalog('', (s) => s.describeTable(schema, table))
  const run = async (sql: string): Promise<string | null> => (await ws.run('t', sql, { database: '', maxRows: 10, manualCommit: false })).outcomes.find((o) => o.error)?.error?.message ?? null

  beforeAll(async () => {
    const file = engine === 'sqlite' || engine === 'duckdb' ? join(folder, `rules.${engine}`) : ''
    if (engine === 'duckdb') await createDuckdb(file)
    if (engine === 'sqlite') await writeFile(file, '')
    const profile: ConnectionProfile = {
      id: 'x', name, engine, host: '127.0.0.1', port, user, database, environment: 'development', readOnly: false, ...(file ? { file } : {}),
      tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 15_000, statementTimeoutMs: 0,
    }
    ws = new Workspace(profile, { password })
    await run(`DROP TABLE ${T}`)
  })
  afterAll(async () => { await run(`DROP TABLE ${T}`); await ws.close() })

  it('makes, reads, adds and removes them', async () => {
    const draft: TableDraft = {
      ...blankTable(engine), name: T,
      columns: [
        { ...newColumn(engine), name: 'id', type: int, nullable: false, primaryKey: true }, { ...newColumn(engine), name: 'price', type: int }, { ...newColumn(engine), name: 'state', type: text, nullable: false },
      ],
      checks: [{ id: 'a', from: null, name: 'price_fair', sql: 'price >= 0' }, { id: 'b', from: null, name: 'state_known', sql: "(state IN ('it''s (new)', 'sent')) OR (price > 100)" }, { id: 'c', from: null, name: '', sql: ' ' }],
    }
    await ws.applySchema('', createTableSql(schema, draft, engine))
    const made = (await look()).checks!
    expect(made).toHaveLength(2)
    const price = made.find((c) => /price\W* ?>= ?\(?0/i.test(c.sql))!
    const state = made.find((c) => c !== price)!
    expect(price.sql).toMatch(/^[`"[]?price[`"\]]? ?>= ?\(?0\)?$/i)
    expect(state.sql).toMatch(/'it['\\]'s \(new\)'/)
    expect(state.sql).not.toContain('_utf8mb')
    if (engine !== 'duckdb') expect([price.name, state.name].map((n) => n.toLowerCase())).toEqual(['price_fair', 'state_known'])
    expect(await run(`INSERT INTO ${T} (id, price, state) VALUES (1, -5, 'sent')`)).toMatch(/check|constraint/i)
    expect(await run(`INSERT INTO ${T} (id, price, state) VALUES (1, 5, 'sent')`)).toBeNull()

    if (engine === 'duckdb') {
      expect(made.every((c) => c.fixed)).toBe(true)
      return
    }
    const detail = await look()
    const breaks = (rule: string): Promise<string> => ws.count('t', '', { schema, table, filters: [], rawWhere: `NOT (${rule}\n)`, sort: null, limit: 1, offset: 0 }, detail)
    expect([await breaks('price > 10'), await breaks('price > 1')]).toEqual(['1', '0'])

    const before = draftFrom(detail, engine, engine === 'mysql' ? await ws.catalog('', (s) => s.definition(schema, { name: table, kind: 'table' })) : '')
    expect(alterTableSql(schema, before, structuredClone(before), engine)).toEqual([])
    const after = structuredClone(before)
    after.checks = [...after.checks!.filter((c) => c.name.toLowerCase() !== 'state_known'), { id: 'n', from: null, name: 'price_low', sql: 'price < 1000' }]
    await ws.applySchema('', alterTableSql(schema, before, after, engine))
    expect((await look()).checks!.map((c) => c.name.toLowerCase()).sort()).toEqual(['price_fair', 'price_low'])
    expect(await run(`INSERT INTO ${T} (id, price, state) VALUES (2, 5, 'other')`)).toBeNull()

    // A rule that rows break is refused, and nothing changes.
    const now = draftFrom(await look(), engine, '')
    await expect(ws.applySchema('', alterTableSql(schema, now, { ...now, checks: [...now.checks!, { id: 'z', from: null, name: 'price_high', sql: 'price > 10' }] }, engine))).rejects.toThrow()
    expect((await look()).checks).toHaveLength(2)
  })

  it('says which ones cannot be removed', async () => {
    if (engine === 'sqlite') {
      expect(await run('CREATE TABLE loose (a integer CHECK (a > 0), b text CONSTRAINT short CHECK (length(b) < 5), CHECK (a < 9))')).toBeNull()
      const { checks } = await ws.catalog('', (s) => s.describeTable('main', 'loose'))
      expect(checks!.map((c) => [c.name, c.sql, !!c.fixed])).toEqual([['', 'a > 0', true], ['short', 'length(b) < 5', false], ['', 'a < 9', true]])
      expect(await run('ALTER TABLE loose DROP CONSTRAINT short')).toBeNull()
    }
    if (name === 'MariaDB') {
      await run('DROP TABLE IF EXISTS rules_loose')
      expect(await run('CREATE TABLE rules_loose (a int CHECK (a > 0), j json, `check` int, CONSTRAINT both_of CHECK (a < `check`))')).toBeNull()
      const { checks } = await ws.catalog('', (s) => s.describeTable(schema, 'rules_loose'))
      expect(checks!.map((c) => [c.name, !!c.fixed])).toEqual([['a', true], ['j', true], ['both_of', false]])
      await run('DROP TABLE rules_loose')
    }
    if (engine === 'postgres') {
      await run('DROP TABLE IF EXISTS rules_child, rules_parent')
      expect(await run('CREATE TABLE rules_parent (a int CONSTRAINT pos CHECK (a > 0)); CREATE TABLE rules_child (b int, CONSTRAINT own CHECK (b > 0)) INHERITS (rules_parent); ALTER TABLE rules_child ADD CONSTRAINT late CHECK (b < 9) NOT VALID')).toBeNull()
      const { checks } = await ws.catalog('', (s) => s.describeTable(schema, 'rules_child'))
      expect(checks!.map((c) => [c.name, c.sql, !!c.fixed])).toEqual([['late', 'b < 9', false], ['own', 'b > 0', false], ['pos', 'a > 0', true]])
      await run('DROP TABLE rules_child, rules_parent')
    }
  })
})
