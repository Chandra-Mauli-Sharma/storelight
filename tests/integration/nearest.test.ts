import { fork } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setDuckdbProcess } from '../../src/core/duckdb'
import type { HostReply } from '../../src/core/sqliteHost'
import { Workspace } from '../../src/core/workspace'
import { indexesSql, indexSql, measureOf, nearSql, vectorColumns, type Measure, type Near, type VectorEngine } from '../../src/shared/nearest'
import type { ConnectionProfile, TableDetail } from '../../src/shared/types'

setDuckdbProcess((() => {
  const child = fork(join(import.meta.dirname, '../../src/core/duckdbHost.ts'), { silent: true })
  return { send: (m: unknown) => void child.send(m as object), onMessage: (l: (m: HostReply) => void) => void child.on('message', (m) => l(m as HostReply)), onExit: (l: () => void) => void child.on('exit', l), kill: () => void child.kill() }
}) as never)
let folder: string
beforeAll(async () => { folder = await mkdtemp(join(tmpdir(), 'storelight-near-')) })
afterAll(() => rm(folder, { recursive: true, force: true }))

describe.each<{ name: string; engine: VectorEngine; at: string; schema: string; types: string[] }>([
  { name: 'PostgreSQL with pgvector', engine: 'postgres', at: 'postgres', schema: 'public', types: ['vector(3)', 'halfvec(3)', 'vector'] },
  { name: 'DuckDB', engine: 'duckdb', at: '', schema: 'main', types: ['FLOAT[3]', 'DOUBLE[3]'] },
])('rows near to a vector in $name', ({ name, engine, at, schema, types }) => {
  let w: Workspace
  const run = async (sql: string): Promise<(string | null)[][]> => {
    const failed = (await w.run('t', sql, { database: at, maxRows: 500, manualCommit: false })).outcomes
    const error = failed.find((o) => o.error)?.error
    if (error) throw new Error(`${error.message}\n${sql}`)
    return (failed.at(-1)?.results.at(-1)?.rows ?? []) as (string | null)[][]
  }
  beforeAll(async () => {
    const file = join(folder, 'a.duckdb')
    if (engine === 'duckdb') { const { DuckDBInstance } = await import('@duckdb/node-api'); (await DuckDBInstance.create(file)).closeSync() }
    w = new Workspace({
      id: name, name, engine, host: '127.0.0.1', port: 54322, user: engine === 'postgres' ? 'postgres' : '', database: at, file, environment: 'development', readOnly: false, tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' },
      ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 60_000,
    } satisfies ConnectionProfile, { password: 'testpw' })
    if (engine === 'postgres') await run('CREATE EXTENSION IF NOT EXISTS vector')
  }, 60_000)
  afterAll(async () => { await run('DROP TABLE IF EXISTS near_things').catch(() => {}); await w?.close() })

  it.each(types)('finds them in a column of %s', async (type) => {
    await run('DROP TABLE IF EXISTS near_things')
    await run(`CREATE TABLE near_things (id int PRIMARY KEY, title varchar(50), place ${type}); INSERT INTO near_things VALUES (1, 'coat', '[1,0,0]'), (2, 'scarf', '[2,0.2,0]'), (3, 'sun hat', '[0,1,0]'), (4, 'tent', '[0.9,0.9,0]'), (5, 'nothing', NULL)`)
    const detail: TableDetail = await w.describe(at, schema, 'near_things')
    const [column] = vectorColumns(detail.columns, engine)
    expect(column).toMatchObject({ name: 'place', size: type === 'vector' ? null : 3 })
    const request = { schema, table: 'near_things', filters: [], rawWhere: '', sort: null, limit: 100, offset: 0 }
    const titles = async (near: Near, measure: Measure, more = {}): Promise<(string | null)[]> => (await run(nearSql(detail, column!, near, measure, { ...request, ...more }, 10, engine))).map((r) => r[2]!)
    expect(await titles({ vector: [1, 0, 0] }, 'cosine')).toEqual(['coat', 'scarf', 'tent', 'sun hat'])
    expect(await titles({ vector: [1, 0, 0] }, 'euclidean')).toEqual(['coat', 'tent', 'scarf', 'sun hat'])
    expect((await titles({ vector: [1, 0, 0] }, 'product'))[0]).toBe('scarf')
    expect(await titles({ row: { id: '1' } }, 'cosine')).toEqual(['scarf', 'tent', 'sun hat'])
    expect(await titles({ row: { id: '1' } }, 'cosine', { rawWhere: 'id <> 2 -- not this' })).toEqual(['tent', 'sun hat'])
    expect(Number((await run(nearSql(detail, column!, { vector: [5, 0, 0] }, 'cosine', request, 1, engine)))[0]![0])).toBe(1)
    if (engine !== 'postgres' || type === 'vector') return
    expect(measureOf((await run(indexesSql(detail))).map((r) => r[0]!), 'place')).toBeNull()
    await run(indexSql(detail, column!, 'cosine')!)
    expect(measureOf((await run(indexesSql(detail))).map((r) => r[0]!), 'place')).toBe('cosine')
  }, 30_000)
})
