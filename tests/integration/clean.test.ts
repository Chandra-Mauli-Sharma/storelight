import { fork } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setDuckdbProcess } from '../../src/core/duckdb'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { Workspace } from '../../src/core/workspace'
import { cleanable, cleanSql, obvious, valuesFrom, valuesSql } from '../../src/shared/clean'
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
  { name: 'MySQL', engine: 'mysql', port: 33061, user: 'root', password: 'testpw', database: '', at: 'clean_a', schema: 'clean_a' },
  { name: 'MariaDB', engine: 'mysql', port: 33062, user: 'root', password: 'testpw', database: '', at: 'clean_a', schema: 'clean_a' },
  { name: 'PostgreSQL', engine: 'postgres', port: 54321, user: 'postgres', password: 'testpw', database: 'shop', at: 'shop', schema: 'public' },
  { name: 'SQL Server', engine: 'mssql', port: 14331, user: 'sa', password: 'Test-pw-1', database: '', at: 'tempdb', schema: 'dbo' },
  { name: 'Oracle', engine: 'oracle', port: 11521, user: 'shop', password: 'testpw', database: 'FREEPDB1', at: '', schema: 'SHOP' },
  { name: 'SQLite', engine: 'sqlite', port: 1, user: '', password: '', database: '', at: '', schema: 'main' },
  { name: 'DuckDB', engine: 'duckdb', port: 1, user: '', password: '', database: '', at: '', schema: 'main' },
]
const VALUES = ['Pune', 'Pune', 'Pune', 'pune', 'pune ', ' Pune', 'PUNE', 'Bombay', 'bombay', 'Mumbai', 'Mumbai', 'पुणे', `it's 5\\6`, `It's 5\\6`, 'N/A', 'Zoë', 'Zoe', 'a  b', 'a b', null]
let folder: string
beforeAll(async () => { folder = await mkdtemp(join(tmpdir(), 'storelight-clean-')) })
afterAll(() => rm(folder, { recursive: true, force: true }))

describe.each(SERVERS)('cleaning up on $name', ({ name, engine, at, schema, port, user, password, database }) => {
  let w: Workspace
  let detail: TableDetail
  const run = async (sql: string): Promise<(string | null)[][]> => {
    const report = await w.run('t', sql, { database: at, maxRows: 5000, manualCommit: false })
    const failed = report.outcomes.find((o) => o.error)
    if (failed) throw new Error(`${failed.error!.message}\n${sql}`)
    return (report.outcomes.at(-1)?.results.at(-1)?.rows ?? []) as (string | null)[][]
  }
  const table = 'clean_places'
  beforeAll(async () => {
    const file = join(folder, `a.${engine}`)
    if (engine === 'sqlite') await writeFile(file, '')
    if (engine === 'duckdb') { const { DuckDBInstance } = await import('@duckdb/node-api'); (await DuckDBInstance.create(file)).closeSync() }
    w = new Workspace({
      id: name, name, engine, host: '127.0.0.1', port, user, database, file, environment: 'development', readOnly: false, tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' },
      ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 60_000,
    } satisfies ConnectionProfile, { password })
    if (engine === 'mysql') await w.run('t', 'CREATE DATABASE IF NOT EXISTS clean_a', { database: '', maxRows: 1, manualCommit: false })
    await run(`DROP TABLE ${table}`).catch(() => {})
    const [short, long] = ({ oracle: ['varchar2(200)', 'clob'], mssql: ['nvarchar(200)', 'nvarchar(max)'] } as Partial<Record<Engine, string[]>>)[engine] ?? ['varchar(200)', 'text']
    await run(`CREATE TABLE ${table} (id int PRIMARY KEY, city ${short}, note ${long}, total int)`)
    detail = await w.describe(at, schema, engine === 'oracle' ? 'CLEAN_PLACES' : table)
  }, 60_000)
  afterAll(async () => { await run(`DROP TABLE ${table}`).catch(() => {}); if (engine === 'mysql') await run('DROP DATABASE clean_a').catch(() => {}); await w?.close() }, 30_000)

  it('gives every spelling its own count, and writes them all one way', async () => {
    for (const [i, v] of VALUES.entries()) await run(`INSERT INTO ${table} (id, city, note, total) VALUES (${i}, ${literal(v, 'text', engine)}, 'x', ${i})`)
    const all = { filters: [], rawWhere: '' }
    expect(cleanable(detail, engine).map((c) => c.name.toLowerCase())).toEqual(engine === 'mssql' || engine === 'oracle' ? (engine === 'mssql' ? ['city', 'note'] : ['city']) : ['city', 'note'])
    const city = cleanable(detail, engine)[0]!.name
    const read = valuesSql(detail, city, all, engine)
    expect(judge(read, engine).effect).toBe('read')
    const values = valuesFrom(await run(read))
    const counts = new Map<string, number>()
    for (const v of VALUES) if (v !== null) counts.set(v, (counts.get(v) ?? 0) + 1)
    expect(Object.fromEntries(values.map((v) => [v.text, v.count]))).toEqual(Object.fromEntries(counts))
    expect(values[0]).toEqual({ text: 'Pune', count: 3 })

    const merges = [...obvious(values), { to: 'Mumbai', from: values.filter((v) => /^bombay$/i.test(v.text)) }, { to: null, from: values.filter((v) => v.text === 'N/A') }]
      .map((m) => ({ ...m, from: m.from.filter((v) => m.to === 'Mumbai' || m.to === null || !/^bombay$/i.test(v.text)) })).filter((m) => m.from.length)
    const sql = cleanSql(detail, city, merges, all, engine)
    expect(rehearsable(sql, engine), sql).toBe(true)
    expect(judge(sql, engine).effect).toBe('write')
    const goes = new Map(merges.flatMap((m) => m.from.map((v) => [v.text, m.to] as const)))
    expect([goes.get('pune '), goes.get(' Pune'), goes.get('PUNE'), goes.has('Pune'), goes.has('Zoe')]).toEqual(['Pune', 'Pune', 'Pune', false, false])
    const touched = VALUES.filter((v) => v !== null && goes.has(v)).length
    const report = await w.rehearse(at, sql, (names) => w.describe(at, names.length > 1 ? names.at(-2)! : schema, names.at(-1)!).then((d) => (d.columns.length ? d : null), () => null), new AbortController().signal)
    expect(report.tables[0]!.rows).toHaveLength(touched)
    await run(sql)
    expect((await run(`SELECT city FROM ${table} ORDER BY id`)).map((r) => r[0])).toEqual(VALUES.map((v) => (v !== null && goes.has(v) ? goes.get(v)! : v)))
  }, 60_000)

  it('stays within the filters of the table', async () => {
    const [id, city] = [detail.columns[0]!.name, cleanable(detail, engine)[0]!.name]
    await run(`UPDATE ${table} SET city = 'goa'`)
    const few = { filters: [{ column: id, op: '<' as const, value: '3' }], rawWhere: '' }
    expect(valuesFrom(await run(valuesSql(detail, city, few, engine)))).toEqual([{ text: 'goa', count: 3 }])
    await run(cleanSql(detail, city, [{ to: `G'oa`, from: [{ text: 'goa', count: 3 }] }], few, engine))
    expect(await run(`SELECT count(*) FROM ${table} WHERE city = 'G''oa'`)).toEqual([['3']])
  }, 60_000)
})
