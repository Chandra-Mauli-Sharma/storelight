import { fork } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDuckdb, setDuckdbProcess } from '../../src/core/duckdb'
import { setSqliteProcess } from '../../src/core/sqlite'
import { Workspace } from '../../src/core/workspace'
import { alterTableSql, blankTable, createTableSql, draftFrom, newColumn, type ColumnDraft, type TableDraft } from '../../src/shared/ddl'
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
beforeAll(async () => { folder = await mkdtemp(join(tmpdir(), 'storelight-key-')) })
afterAll(() => rm(folder, { recursive: true, force: true }))

const T = 'key_made'
const servers: { name: string; engine: Engine; port: number; user: string; password: string; database: string; schema: string; text: string; int: string }[] = [
  { name: 'MySQL', engine: 'mysql', port: 33061, user: 'root', password: 'testpw', database: 'shop', schema: 'shop', text: 'varchar(20)', int: 'int' },
  { name: 'MariaDB', engine: 'mysql', port: 33062, user: 'root', password: 'testpw', database: 'shop', schema: 'shop', text: 'varchar(20)', int: 'int' },
  { name: 'PostgreSQL', engine: 'postgres', port: 54321, user: 'postgres', password: 'testpw', database: 'shop', schema: 'public', text: 'text', int: 'integer' },
  { name: 'SQL Server', engine: 'mssql', port: 14331, user: 'sa', password: 'Test-pw-1', database: 'shop_test', schema: 'dbo', text: 'varchar(20)', int: 'int' },
  { name: 'Oracle', engine: 'oracle', port: 11521, user: 'shop', password: 'testpw', database: 'FREEPDB1', schema: 'SHOP', text: 'varchar2(20)', int: 'number(10)' },
  { name: 'SQLite', engine: 'sqlite', port: 1, user: '', password: '', database: '', schema: 'main', text: 'text', int: 'integer' },
  { name: 'DuckDB', engine: 'duckdb', port: 1, user: '', password: '', database: '', schema: 'main', text: 'varchar', int: 'integer' },
]

describe.each(servers)('primary key of $name', ({ name, engine, port, user, password, database, schema, text, int }) => {
  let ws: Workspace
  const table = engine === 'oracle' ? T.toUpperCase() : T
  const look = (): Promise<TableDetail> => ws.catalog('', (s) => s.describeTable(schema, table))
  const run = async (sql: string): Promise<string | null> => (await ws.run('t', sql, { database: '', maxRows: 10, manualCommit: false })).outcomes.find((o) => o.error)?.error?.message ?? null

  beforeAll(async () => {
    const file = engine === 'sqlite' || engine === 'duckdb' ? join(folder, `key.${engine}`) : ''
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

  const change = async (edit: (draft: TableDraft) => void): Promise<void> => {
    const before = draftFrom(await look(), engine, engine === 'mysql' || engine === 'sqlite' ? await ws.catalog('', (s) => s.definition(schema, { name: table, kind: 'table' })) : '')
    const after = structuredClone(before)
    edit(after)
    await ws.applySchema('', alterTableSql(schema, before, after, engine))
  }
  const column = (d: TableDraft, name: string): ColumnDraft => d.columns.find((c) => c.from?.toLowerCase() === name)!
  const key = async (): Promise<string[]> => ((await look()).indexes.find((i) => i.primary)?.columns ?? []).map((c) => c.toLowerCase())

  it('gives a table a key, changes it and takes it away', async () => {
    const draft: TableDraft = { ...blankTable(engine), name: T, columns: [{ ...newColumn(engine), name: 'a', type: int }, { ...newColumn(engine), name: 'b', type: int, nullable: false }, { ...newColumn(engine), name: 'c', type: text }] }
    await ws.applySchema('', createTableSql(schema, draft, engine))
    for (const n of [1, 2]) expect(await run(`INSERT INTO ${T} (a, b, c) VALUES (${n}, 7, 'x')`)).toBeNull()
    expect(await key()).toEqual([])
    // A key that rows do not fit is refused, and changes nothing.
    await expect(change((d) => { column(d, 'b').primaryKey = true })).rejects.toThrow()
    if (engine === 'oracle') await expect(change((d) => { column(d, 'c').name = 'c2'; column(d, 'b').primaryKey = true })).rejects.toMatchObject({ info: { detail: expect.stringContaining('The first 1 of 2 statements were already applied') } })
    expect(await key()).toEqual([])
    await change((d) => { Object.assign(column(d, 'a'), { primaryKey: true, nullable: false }) })
    expect(await key()).toEqual(['a'])
    expect((await look()).rowKey.map((c) => c.toLowerCase())).toEqual(['a'])
    if (engine === 'duckdb') return
    // A second column comes behind the first, also when it stands before it in the table, and with a new name.
    await change((d) => { Object.assign(column(d, 'b'), { primaryKey: true, name: 'b2' }) })
    expect(await key()).toEqual(['a', 'b2'])
    // Oracle keeps each step that worked, so there it says how far it came.
    if (engine !== 'oracle') await change((d) => { d.columns = d.columns.filter((c) => c.from?.toLowerCase() !== 'a') }).then(() => { throw new Error('Two rows have the same number.') }, () => {})
    expect(await run(`DELETE FROM ${T} WHERE a = 2`)).toBeNull()
    expect((await look()).columns).toHaveLength(3)
    await change((d) => { d.columns = d.columns.filter((c) => c.from?.toLowerCase() !== 'a') })
    expect(await key()).toEqual(['b2'])
    await change((d) => { column(d, 'b2').primaryKey = false })
    expect(await key()).toEqual([])
    expect(await run(`INSERT INTO ${T} (b2, c) VALUES (7, 'y')`.replace('c)', engine === 'oracle' ? 'c2)' : 'c)'))).toBeNull()
  })

  if (engine === 'mysql') it('moves the key of a column that is numbered', async () => {
    await run(`DROP TABLE ${T}`)
    expect(await run(`CREATE TABLE ${T} (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, code int NOT NULL)`)).toBeNull()
    await change((d) => { Object.assign(column(d, 'code'), { primaryKey: true }) })
    expect(await key()).toEqual(['id', 'code'])
    await change((d) => { Object.assign(column(d, 'id'), { primaryKey: false, autoIncrement: false }) })
    expect(await key()).toEqual(['code'])
  })
})
