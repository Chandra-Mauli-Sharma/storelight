import { fork } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setDuckdbProcess } from '../../src/core/duckdb'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { Workspace } from '../../src/core/workspace'
import { blankTable, type TableDraft } from '../../src/shared/ddl'
import type { Diagram } from '../../src/shared/diagram'
import { isPlanned, keepTable, link, nameIn, noPlan, planProblem, planSql, settle, type Plan } from '../../src/shared/draw'
import type { ConnectionProfile } from '../../src/shared/types'

const host = (file: string) => () => {
  const child = fork(join(import.meta.dirname, `../../src/core/${file}.ts`), { silent: true })
  return { send: (m: unknown) => void child.send(m as object), onMessage: (l: (m: HostReply) => void) => void child.on('message', (m) => l(m as HostReply)), onExit: (l: () => void) => void child.on('exit', l), kill: () => void child.kill('SIGKILL') }
}
setSqliteProcess(host('sqliteHost') as never)
setDuckdbProcess(host('duckdbHost') as never)

type Safe = 'mysql' | 'postgres' | 'mssql' | 'oracle' | 'sqlite' | 'duckdb'
const SERVERS: { name: string; engine: Safe; port: number; user: string; password: string; database: string; at: string; schema: string }[] = [
  { name: 'MySQL', engine: 'mysql', port: 33061, user: 'root', password: 'testpw', database: '', at: 'draw_a', schema: 'draw_a' },
  { name: 'MariaDB', engine: 'mysql', port: 33062, user: 'root', password: 'testpw', database: '', at: 'draw_a', schema: 'draw_a' },
  { name: 'PostgreSQL', engine: 'postgres', port: 54321, user: 'postgres', password: 'testpw', database: 'shop', at: 'shop', schema: 'public' },
  { name: 'SQL Server', engine: 'mssql', port: 14331, user: 'sa', password: 'Test-pw-1', database: '', at: 'tempdb', schema: 'dbo' },
  { name: 'Oracle', engine: 'oracle', port: 11521, user: 'shop', password: 'testpw', database: 'FREEPDB1', at: '', schema: 'SHOP' },
  { name: 'SQLite', engine: 'sqlite', port: 1, user: '', password: '', database: '', at: '', schema: 'main' },
  { name: 'DuckDB', engine: 'duckdb', port: 1, user: '', password: '', database: '', at: '', schema: 'main' },
]
let folder: string
beforeAll(async () => { folder = await mkdtemp(join(tmpdir(), 'storelight-draw-')) })
afterAll(() => rm(folder, { recursive: true, force: true }))

describe.each(SERVERS)('tables drawn for $name', ({ name, engine, at, schema, port, user, password, database }) => {
  let w: Workspace
  const run = async (sql: string): Promise<(string | null)[][]> => {
    const report = await w.run('t', sql, { database: at, maxRows: 5000, manualCommit: false })
    const failed = report.outcomes.find((o) => o.error)
    if (failed) throw new Error(`${failed.error!.message}\n${sql}`)
    return (report.outcomes.at(-1)?.results.at(-1)?.rows ?? []) as (string | null)[][]
  }
  const names = ['draw_lines', 'draw_orders', 'draw_buyers', 'draw_shops']
  const clear = async (): Promise<void> => {
    // Tables that point at each other cannot be dropped here before their keys are gone.
    if (engine === 'mssql') await run(`DECLARE @sql nvarchar(max) = (SELECT STRING_AGG(N'ALTER TABLE ' + QUOTENAME(OBJECT_NAME(parent_object_id)) + N' DROP CONSTRAINT ' + QUOTENAME(name), N';') FROM sys.foreign_keys WHERE OBJECT_NAME(parent_object_id) LIKE 'draw[_]%'); EXEC (@sql)`)
    for (const n of [...names, ...names]) await run(`DROP TABLE ${n}${engine === 'postgres' || engine === 'duckdb' ? ' CASCADE' : engine === 'oracle' ? ' CASCADE CONSTRAINTS' : ''}`).catch(() => {})
  }
  beforeAll(async () => {
    const file = join(folder, `a.${engine}`)
    if (engine === 'sqlite') await writeFile(file, '')
    if (engine === 'duckdb') { const { DuckDBInstance } = await import('@duckdb/node-api'); (await DuckDBInstance.create(file)).closeSync() }
    w = new Workspace({
      id: name, name, engine, host: '127.0.0.1', port, user, database, file, environment: 'development', readOnly: false, tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' },
      ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 60_000,
    } satisfies ConnectionProfile, { password })
    if (engine === 'mysql') await w.run('t', 'CREATE DATABASE IF NOT EXISTS draw_a', { database: '', maxRows: 1, manualCommit: false })
    await clear()
    await run('CREATE TABLE draw_shops (id int NOT NULL PRIMARY KEY, boss int)')
  }, 60_000)
  afterAll(async () => { await clear(); if (engine === 'mysql') await run('DROP DATABASE draw_a').catch(() => {}); await w?.close() }, 60_000)

  const real = (name: string): string => nameIn(engine, name)
  const look = async (): Promise<Diagram> => {
    const all = await w.catalog(at, (s) => s.diagram(schema))
    const own = (n: string): boolean => /^draw_/i.test(n)
    return { tables: all.tables.filter((t) => own(t.name)), keys: all.keys.filter((k) => own(k.table)) }
  }
  const draw = (plan: Plan, name: string, ...columns: string[]): Plan => {
    const t: TableDraft = blankTable(engine)
    return keepTable(plan, null, { ...t, name, columns: [t.columns[0]!, ...columns.map((c) => ({ ...t.columns[1]!, id: `${name}-${c}`, name: c }))] }, engine)
  }
  const connect = (on: Diagram, plan: Plan, from: [string, string], to: string): Plan => {
    const next = link(on, plan, engine, schema, { table: real(from[0]), column: real(from[1]) }, { table: real(to) })
    if (typeof next === 'string') throw new Error(next)
    return next
  }

  it('makes everything that was drawn, in an order that works', async () => {
    const before = await look()
    // Drawn from the last to the first, with a type that has to follow the other side.
    let plan = draw(draw(draw(noPlan(), 'draw_lines', 'order_id', 'parent_id'), 'draw_orders', 'buyer_id', 'shop_id'), 'draw_buyers', 'name', 'last_order')
    plan = connect(before, plan, ['draw_lines', 'order_id'], 'draw_orders')
    plan = connect(before, plan, ['draw_lines', 'parent_id'], 'draw_lines')
    plan = connect(before, plan, ['draw_orders', 'buyer_id'], 'draw_buyers')
    plan = connect(before, plan, ['draw_orders', 'shop_id'], 'draw_shops')
    if (engine !== 'duckdb') plan = connect(before, plan, ['draw_buyers', 'last_order'], 'draw_orders')
    expect(planProblem(before, plan, engine)).toBeNull()
    await w.applySchema(at, planSql(plan, engine, schema))
    const after = await look()
    expect(after.tables.map((t) => t.name).sort()).toEqual(names.map(real).sort())
    expect(after.keys.map((k) => `${k.table}.${k.columns[0]} ${k.refTable}.${k.refColumns[0]}`.toLowerCase()).sort()).toEqual([
      ...(engine === 'duckdb' ? [] : ['draw_buyers.last_order draw_orders.id']), 'draw_lines.order_id draw_orders.id', 'draw_lines.parent_id draw_lines.id', 'draw_orders.buyer_id draw_buyers.id', 'draw_orders.shop_id draw_shops.id'])
    expect(isPlanned(settle(plan, after, engine))).toBe(false)
  }, 60_000)

  it('adds a key to a table that is there', async () => {
    const before = await look()
    if (engine === 'sqlite' || engine === 'duckdb') return expect(() => connect(before, noPlan(), ['draw_shops', 'boss'], 'draw_shops')).toThrow('only when a table is created')
    const plan = connect(before, noPlan(), ['draw_shops', 'boss'], 'draw_shops')
    await w.applySchema(at, planSql(plan, engine, schema))
    const after = await look()
    expect(after.keys).toHaveLength(before.keys.length + 1)
    expect(isPlanned(settle(plan, after, engine))).toBe(false)
  }, 60_000)
})
