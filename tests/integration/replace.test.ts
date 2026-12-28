import { fork } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setDuckdbProcess } from '../../src/core/duckdb'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { Workspace } from '../../src/core/workspace'
import { replaceIn, replaceSql, textColumns, type Replacing } from '../../src/shared/replace'
import { judge, literal, rehearsable } from '../../src/shared/sql'
import type { ConnectionProfile, Engine, TableDetail } from '../../src/shared/types'

const host = (file: string) => () => {
  const child = fork(join(import.meta.dirname, `../../src/core/${file}.ts`), { silent: true })
  return { send: (m: unknown) => void child.send(m as object), onMessage: (l: (m: HostReply) => void) => void child.on('message', (m) => l(m as HostReply)), onExit: (l: () => void) => void child.on('exit', l), kill: () => void child.kill('SIGKILL') }
}
setSqliteProcess(host('sqliteHost') as never)
setDuckdbProcess(host('duckdbHost') as never)

type Safe = 'mysql' | 'postgres' | 'mssql' | 'oracle' | 'sqlite' | 'duckdb'
const SERVERS: { name: string; engine: Safe; port: number; user: string; password: string; database: string; at: string; schema: string }[] = [
  { name: 'MySQL', engine: 'mysql', port: 33061, user: 'root', password: 'testpw', database: '', at: 'replace_a', schema: 'replace_a' },
  { name: 'MariaDB', engine: 'mysql', port: 33062, user: 'root', password: 'testpw', database: '', at: 'replace_a', schema: 'replace_a' },
  { name: 'PostgreSQL', engine: 'postgres', port: 54321, user: 'postgres', password: 'testpw', database: 'shop', at: 'shop', schema: 'public' },
  { name: 'SQL Server', engine: 'mssql', port: 14331, user: 'sa', password: 'Test-pw-1', database: '', at: 'tempdb', schema: 'dbo' },
  { name: 'Oracle', engine: 'oracle', port: 11521, user: 'shop', password: 'testpw', database: 'FREEPDB1', at: '', schema: 'SHOP' },
  { name: 'SQLite', engine: 'sqlite', port: 1, user: '', password: '', database: '', at: '', schema: 'main' },
  { name: 'DuckDB', engine: 'duckdb', port: 1, user: '', password: '', database: '', at: '', schema: 'main' },
]
const VALUES = ['Pune', 'pune city', 'Pune, old Pune', 'a.b*c (x)', 'axb*c (x)', `it's 5\\6 $1`, 'पुणे शहर', '50% off', 'Kochi', '', null]
let folder: string
beforeAll(async () => { folder = await mkdtemp(join(tmpdir(), 'storelight-replace-')) })
afterAll(() => rm(folder, { recursive: true, force: true }))

describe.each(SERVERS)('find and replace on $name', ({ name, engine, at, schema, port, user, password, database }) => {
  let w: Workspace
  let detail: TableDetail
  const run = async (sql: string): Promise<(string | null)[][]> => {
    const report = await w.run('t', sql, { database: at, maxRows: 5000, manualCommit: false })
    const failed = report.outcomes.find((o) => o.error)
    if (failed) throw new Error(`${failed.error!.message}\n${sql}`)
    return (report.outcomes.at(-1)?.results.at(-1)?.rows ?? []) as (string | null)[][]
  }
  const table = 'rep_places'
  beforeAll(async () => {
    const file = join(folder, `a.${engine}`)
    if (engine === 'sqlite') await writeFile(file, '')
    if (engine === 'duckdb') { const { DuckDBInstance } = await import('@duckdb/node-api'); (await DuckDBInstance.create(file)).closeSync() }
    w = new Workspace({
      id: name, name, engine, host: '127.0.0.1', port, user, database, file, environment: 'development', readOnly: false, tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' },
      ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 60_000,
    } satisfies ConnectionProfile, { password })
    if (engine === 'mysql') await w.run('t', 'CREATE DATABASE IF NOT EXISTS replace_a', { database: '', maxRows: 1, manualCommit: false })
    await run(`DROP TABLE ${table}`).catch(() => {})
    const [short, long] = ({ oracle: ['varchar2(200)', 'clob'], mssql: ['nvarchar(200)', 'nvarchar(max)'] } as Partial<Record<Engine, string[]>>)[engine] ?? ['varchar(200)', 'text']
    await run(`CREATE TABLE ${table} (id int PRIMARY KEY, city ${short}, note ${long}, total int)`)
    detail = await w.describe(at, schema, engine === 'oracle' ? 'REP_PLACES' : table)
  }, 60_000)
  afterAll(async () => { await run(`DROP TABLE ${table}`).catch(() => {}); if (engine === 'mysql') await run('DROP DATABASE replace_a').catch(() => {}); await w?.close() }, 30_000)

  const fill = async (): Promise<void> => {
    await run(`DELETE FROM ${table}`)
    for (const [i, v] of VALUES.entries()) await run(`INSERT INTO ${table} (id, city, note, total) VALUES (${i}, ${literal(v, 'text', engine)}, ${literal(v, 'text', engine)}, ${i})`)
  }
  const kept = (v: string | null): string | null => (engine === 'oracle' && v === '' ? null : v)
  const cases: Partial<Replacing>[] = [
    { find: 'Pune', replace: 'Mumbai', exact: true }, { find: 'pune', replace: 'Mumbai', exact: false }, { find: 'pune', replace: 'M', exact: false, whole: true }, { find: 'Pune', replace: 'M', exact: true, whole: true },
    { find: 'a.b*c (', replace: '[$1\\1&]', exact: false }, { find: `it's 5\\`, replace: `$&'\\n`, exact: true }, { find: `IT'S 5\\`, replace: `$&'\\n`, exact: false }, { find: 'पुणे', replace: 'मुंबई', exact: true }, { find: '%', replace: '', exact: true }, { find: '%', replace: '_', exact: false },
  ]
  it('does to the whole table what it shows for a page', async () => {
    expect(textColumns(detail, engine).map((c) => c.name.toLowerCase())).toEqual(['city', 'note'])
    for (const part of cases) {
      const r: Replacing = { find: '', replace: '', exact: true, whole: false, column: null, ...part }
      if (engine === 'sqlite' && !r.exact && !r.whole) continue
      await fill()
      const sql = replaceSql(r, detail, { filters: [], rawWhere: '' }, engine)
      expect(rehearsable(sql, engine), sql).toBe(true)
      expect(judge(sql, engine).effect).toBe('write')
      await run(sql)
      const wanted = VALUES.map((v) => kept(replaceIn(v, r) ?? v))
      expect(await run(`SELECT city, note FROM ${table} ORDER BY id`), sql).toEqual(wanted.map((v) => [v, v]))
    }
  }, 60_000)

  it('touches only the rows that pass the filters, one column, and nothing that lacks the text', async () => {
    await fill()
    const city = textColumns(detail, engine)[0]!.name
    const id = detail.columns[0]!.name
    const r: Replacing = { find: 'Pune', replace: 'Goa', exact: true, whole: false, column: city }
    const sql = replaceSql(r, detail, { filters: [{ column: id, op: '>', value: '0' }], rawWhere: `${id} < 5 -- up to here` }, engine)
    const report = await w.rehearse(at, sql, (names) => w.describe(at, names.length > 1 ? names.at(-2)! : schema, names.at(-1)!).then((d) => (d.columns.length ? d : null), () => null), new AbortController().signal)
    expect(report.tables[0]!.rows).toHaveLength(1)
    await run(sql)
    expect(await run(`SELECT city, note FROM ${table} WHERE id < 3 ORDER BY id`)).toEqual([['Pune', 'Pune'], ['pune city', 'pune city'], ['Goa, old Goa', 'Pune, old Pune']])
  }, 60_000)
})
