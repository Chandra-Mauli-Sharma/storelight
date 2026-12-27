import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDuckdb, setDuckdbProcess } from '../../src/core/duckdb'
import type { DuckReply } from '../../src/core/duckdbHost'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { Workspace } from '../../src/core/workspace'
import { readDefinitions } from '../../src/core/definitions'
import { columnsRead, traceQuery } from '../../src/shared/lineage'
import { checksSql, suggestChecks, wrongRowsSql, type DataCheck } from '../../src/shared/dataChecks'
import type { SqlEngine } from '../../src/shared/rows'
import { scheduleProblem } from '../../src/shared/schedule'
import type { ConnectionProfile } from '../../src/shared/types'

const spawn = <R,>(file: string) => {
  const child = fork(join(import.meta.dirname, '../../src/core', file), { silent: true })
  return { send: (m: unknown) => void child.send(m as object), onMessage: (l: (m: R) => void) => void child.on('message', (m) => l(m as R)), onExit: (l: (code: number | null) => void) => void child.on('exit', l), kill: () => void child.kill('SIGKILL') }
}
setSqliteProcess(() => spawn<HostReply>('sqliteHost.ts'))
setDuckdbProcess(() => spawn<DuckReply>('duckdbHost.ts'))

let folder: string
interface Server { name: string; engine: SqlEngine; port: number; user: string; database: string; schema: string; password?: string; text: string; now: string }
const SERVERS: Server[] = [
  { name: 'MySQL', engine: 'mysql', port: 33061, user: 'root', database: 'checks', schema: 'checks', text: 'varchar(80)', now: 'NOW()' },
  { name: 'MariaDB', engine: 'mysql', port: 33062, user: 'root', database: 'checks', schema: 'checks', text: 'varchar(80)', now: 'NOW()' },
  { name: 'PostgreSQL', engine: 'postgres', port: 54321, user: 'postgres', database: 'shop', schema: 'public', text: 'text', now: 'now()' },
  { name: 'SQL Server', engine: 'mssql', port: 14331, user: 'sa', database: 'master', schema: 'dbo', password: 'Test-pw-1', text: 'nvarchar(80)', now: 'SYSDATETIME()' },
  { name: 'Oracle', engine: 'oracle', port: 11521, user: 'shop', database: 'FREEPDB1', schema: 'SHOP', text: 'varchar2(80)', now: 'SYSTIMESTAMP' },
  { name: 'ClickHouse', engine: 'clickhouse', port: 18123, user: 'root', database: 'checks', schema: 'checks', text: 'Nullable(String)', now: 'now()' },
  { name: 'SQLite', engine: 'sqlite', port: 0, user: '', database: 'main', schema: 'main', text: 'text', now: "datetime('now')" },
  { name: 'DuckDB', engine: 'duckdb', port: 0, user: '', database: 'checks', schema: 'main', text: 'varchar', now: 'now()' },
]

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'storelight-checks-'))
  await writeFile(join(folder, 'checks.sqlite'), '')
  await createDuckdb(join(folder, 'checks.duckdb'))
})
afterAll(() => rm(folder, { recursive: true, force: true }))

describe.each(SERVERS)('data checks on $name', (s) => {
  let ws: Workspace
  const profile = (database: string): ConnectionProfile => ({
    id: randomUUID(), name: 'test', engine: s.engine, host: '127.0.0.1', port: s.port, user: s.user, database, file: join(folder, `checks.${s.engine}`), environment: 'development', readOnly: false,
    tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
  })
  const run = async (sql: string, on = ws, database = s.engine === 'sqlite' ? '' : s.database) => {
    const report = await on.run('t', sql, { database, maxRows: 100, manualCommit: false })
    const bad = report.outcomes.find((o) => o.error)
    if (bad) throw new Error(`${bad.error!.message}\n${bad.sql}`)
    return report.outcomes.at(-1)!.results[0]?.rows ?? []
  }
  const own = s.engine === 'mysql' || s.engine === 'clickhouse'
  const [items, kinds] = s.engine === 'oracle' ? ['CHECK_ITEMS', 'CHECK_KINDS'] : ['check_items', 'check_kinds']
  const n = (name: string): string => (s.engine === 'oracle' ? name.toUpperCase() : name)
  const drop = async (): Promise<void> => { for (const t of [items, kinds]) await run(`DROP TABLE ${t}`).catch(() => {}) }
  beforeAll(async () => {
    if (own) { const setup = new Workspace(profile(''), { password: s.password ?? 'testpw' }); await run('CREATE DATABASE IF NOT EXISTS checks', setup, ''); await setup.close() }
    ws = new Workspace(profile(s.engine === 'sqlite' || s.engine === 'duckdb' ? '' : s.database), { password: s.password ?? 'testpw' })
    await drop()
    const end = s.engine === 'clickhouse' ? ' ENGINE = MergeTree ORDER BY id' : ''
    const maybe = (type: string): string => (s.engine === 'clickhouse' ? `Nullable(${type})` : type)
    await run(`CREATE TABLE ${kinds} (id int, name ${s.text})${end}`)
    await run(`CREATE TABLE ${items} (id int, email ${s.text}, status ${s.text}, price ${maybe('decimal(9,2)')}, kind_id ${maybe('int')}, made ${maybe(s.engine === 'mysql' || s.engine === 'clickhouse' || s.engine === 'sqlite' ? 'datetime' : s.engine === 'mssql' ? 'datetime2' : 'timestamp')})${end}`)
    await run(`INSERT INTO ${kinds} VALUES (1, 'a')`)
    for (const row of [`(1, 'a@b.co', 'new', 5, 1, ${s.now})`, `(2, 'a@b.co', 'paid', -5, 9, ${s.now})`, `(3, 'not one', 'odd''s', 2000, 1, NULL)`, '(4, NULL, NULL, NULL, NULL, NULL)']) await run(`INSERT INTO ${items} VALUES ${row}`)
  })
  afterAll(async () => { await drop(); await ws.close() })

  it('finds what breaks a rule', async () => {
    const detail = await ws.describe(s.engine === 'sqlite' ? '' : s.database, s.schema, items)
    const make = (kind: DataCheck['kind'], column: string, more: Partial<DataCheck> = {}): DataCheck => ({ id: randomUUID(), kind, column: n(column), ...more })
    const checks = [
      make('filled', 'email'), make('unique', 'email'), make('email', 'email'), make('oneOf', 'status', { values: ['new', 'paid', "it's"] }), make('between', 'price', { min: '0', max: '1000' }), make('between', 'price', { min: '-10' }),
      make('exists', 'kind_id', { table: kinds, other: n('id') }), make('recent', 'made', { count: 2 }), { id: 'r', kind: 'rows', column: '', count: 10 } as DataCheck, { id: 'q', kind: 'rule', column: '', sql: "price > 0 OR status = 'x;y'" } as DataCheck, make('unique', 'id'),
    ]
    const every = await run(checksSql(checks, detail, s.engine, true))
    expect(every.map((r) => Number(r[2]))).toEqual([1, 1, 1, 1, 2, 0, 1, 0, 6, 1, 0])
    const bad = await run(checksSql(checks, detail, s.engine))
    expect(bad).toHaveLength(8)
    expect(bad[0]).toEqual(['There are at least 10 rows', '6'])
    expect(scheduleProblem({ name: 'x', sql: checksSql(checks, detail, s.engine), repeat: { minutes: 5 }, tell: 'rows' } as never, s.engine)).toBeNull()
    const ids = async (i: number) => (await run(wrongRowsSql(checks[i]!, detail, s.engine)!)).map((r) => String(r[0])).sort()
    expect([await ids(0), await ids(1), await ids(2), await ids(3), await ids(4), await ids(6), await ids(9)]).toEqual([['4'], ['1', '2'], ['3'], ['3'], ['2', '3'], ['2'], ['2']])
    await run(`DELETE FROM ${items}`.replace(/$/, s.engine === 'clickhouse' ? ' WHERE 1 = 1' : ''))
    // Nothing at all is nothing new.
    expect((await run(checksSql([checks[7]!], detail, s.engine))).length).toBe(1)
  })
  it('follows the columns of a view to the tables, and finds what uses them', async () => {
    const made = n('check_seen')
    await run(`DROP VIEW ${made}`).catch(() => {})
    await run(`CREATE VIEW ${made} AS SELECT i.id, i.price * 2 AS twice, k.name AS kind FROM ${items} i JOIN ${kinds} k ON k.id = i.kind_id`)
    try {
      const at = s.engine === 'sqlite' ? '' : s.database
      const { all } = await ws.catalog(at, (session) => readDefinitions(session, s.schema))
      const columns = await ws.catalog(at, (session) => session.columnNames(s.schema))
      const catalog = { main: s.schema, schemas: [s.schema], routines: [], tables: Object.entries(columns).map(([name, list]) => ({ schema: s.schema, name, columns: list.map((c) => ({ name: c })) })) }
      const view = all.find((d) => d.name === made)!
      const traced = traceQuery(view.sql, s.engine, catalog, all, `${s.schema}.${made}`)!
      expect(traced.map((c) => [c.how === null, ...c.from.map((o) => `${o.table}.${o.column}`)])).toEqual([[true, `${items}.${n('id')}`], [false, `${items}.${n('price')}`], [true, `${kinds}.${n('name')}`]])
      expect(columnsRead(view.sql, s.engine, catalog, { schema: s.schema, name: items })).toEqual({ columns: [n('id'), n('price'), n('kind_id')], every: false })
    } finally { await run(`DROP VIEW ${made}`) }
  })
  it('suggests rules that the rows keep', async () => {
    const detail = await ws.describe(s.engine === 'sqlite' ? '' : s.database, s.schema, items)
    const rows = Array.from({ length: 25 }, (_, i) => [String(i), `u${i}@x.co`, i % 2 ? 'new' : 'paid', '5', '1', '2026-01-01'])
    const found = suggestChecks(detail, rows, [{ name: kinds, key: n('id') }]).map((c) => `${c.kind} ${c.column.toLowerCase()}`)
    for (const want of ['email email', 'oneOf status', 'between price', 'unique email']) expect(found).toContain(want)
    expect(found.some((f) => f.startsWith('filled'))).toBe(true)
  })
})
