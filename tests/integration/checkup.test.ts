import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { checkUp } from '../../src/core/checkup'
import { Workspace } from '../../src/core/workspace'
import { findingsOf, type Finding } from '../../src/shared/checkup'
import type { ConnectionProfile, Engine } from '../../src/shared/types'

setSqliteProcess(() => {
  const child = fork(join(import.meta.dirname, '../../src/core/sqliteHost.ts'), { silent: true })
  return {
    send: (m) => void child.send(m), onMessage: (l) => void child.on('message', (m) => l(m as HostReply)),
    onExit: (l) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
})
const file = join(tmpdir(), `checkup-${randomUUID()}.db`)
const profile = (engine: Engine, port: number, user: string, database: string): ConnectionProfile => ({
  id: randomUUID(), name: 'test', engine, host: '127.0.0.1', port, user, database, environment: 'development', readOnly: false, ...(engine === 'sqlite' ? { file } : {}),
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
})
interface Server { name: string; engine: Engine; port: number; user: string; schema: string; password?: string; make: string; expected: string[]; uses: boolean }
const common = (key: string, text: string): string => `
  CREATE TABLE parents (id ${key}, code ${text} NOT NULL UNIQUE);
  CREATE TABLE children (id int NOT NULL PRIMARY KEY, parent_id int, city ${text}, name ${text}, CONSTRAINT to_parent FOREIGN KEY (parent_id) REFERENCES parents (id));
  CREATE INDEX by_city ON children (city);
  CREATE INDEX by_city_name ON children (city, name);
  CREATE INDEX by_name ON children (name DESC);
  CREATE TABLE loose (a int);
  INSERT INTO loose VALUES (1), (2);`
const servers: Server[] = [
  ...[33061, 33062].map((port): Server => ({
    name: `MySQL ${port}`, engine: 'mysql', port, user: 'root', schema: 'checks', uses: port === 33061,
    make: `${common('int NOT NULL PRIMARY KEY', 'varchar(20)')} CREATE TABLE old (id int PRIMARY KEY) ENGINE=MyISAM; CREATE TABLE tiny (id tinyint unsigned AUTO_INCREMENT PRIMARY KEY) AUTO_INCREMENT=201;`,
    // The server makes the index for a foreign key by itself.
    expected: ['counter tiny', 'double children', 'no-key loose', 'storage old'],
  })),
  {
    name: 'PostgreSQL', engine: 'postgres', port: 54321, user: 'postgres', schema: 'public', uses: true,
    make: `${common('int PRIMARY KEY', 'text')} CREATE TABLE tiny (id smallserial PRIMARY KEY); SELECT setval('tiny_id_seq', 30000);
      CREATE INDEX part_city ON children (city) WHERE name IS NOT NULL; CREATE INDEX low_city ON children (lower(city)); CREATE TABLE split (id int, at date) PARTITION BY RANGE (at); CREATE TABLE split_1 PARTITION OF split FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')`,
    expected: ['counter tiny', 'double children', 'no-index children', 'no-key loose', 'no-key split'],
  },
  {
    name: 'SQL Server', engine: 'mssql', port: 14331, user: 'sa', schema: 'dbo', password: 'Test-pw-1', uses: true,
    make: `${common('int NOT NULL PRIMARY KEY', 'nvarchar(20)')} CREATE TABLE tiny (id tinyint IDENTITY(200, 1) PRIMARY KEY, a int); INSERT INTO tiny (a) VALUES (1)`,
    expected: ['counter tiny', 'double children', 'no-index children', 'no-key loose'],
  },
  { name: 'SQLite', engine: 'sqlite', port: 0, user: '', schema: 'main', uses: false, make: common('int NOT NULL PRIMARY KEY', 'text'), expected: ['double children', 'no-index children', 'no-key loose'] },
]

describe.each(servers)('$name', (s) => {
  let ws: Workspace
  const secrets = { password: s.password ?? 'testpw' }
  const run = async (on: Workspace, database: string, script: string): Promise<void> => {
    const bad = (await on.run('t', script, { database, maxRows: 10, manualCommit: false })).outcomes.find((o) => o.error)
    if (bad) throw new Error(`${bad.sql}: ${bad.error!.message}`)
  }
  const home = s.engine === 'sqlite' ? 'main' : 'checks'
  const clean = async (create: boolean): Promise<void> => {
    if (s.engine === 'sqlite') return create ? new DatabaseSync(file).close() : rmSync(file, { force: true })
    const setup = new Workspace(profile(s.engine, s.port, s.user, ''), secrets)
    await run(setup, '', 'DROP DATABASE IF EXISTS checks')
    if (create) await run(setup, '', 'CREATE DATABASE checks')
    await setup.close()
  }
  beforeAll(async () => {
    await clean(true)
    ws = new Workspace(profile(s.engine, s.port, s.user, home), secrets)
    await run(ws, home, s.make)
  })
  afterAll(async () => { await ws.close(); await clean(false) })
  const report = () => ws.catalog(home, (session) => checkUp(session, s.engine, s.schema))
  const findings = async (): Promise<Finding[]> => findingsOf(await report(), s.schema, s.engine)

  it('finds what could be better, and its SQL puts it right', async () => {
    const before = (await findings()).filter((f) => f.kind !== 'unused')
    expect(before.map((f) => `${f.kind} ${f.table}`).sort()).toEqual(s.expected)
    expect(before.find((f) => f.kind === 'double')!.what).toBe('by_city on city. by_city_name on city, name does the same work.')
    for (const f of before) if (f.sql) await run(ws, home, f.sql)
    expect((await findings()).filter((f) => f.sql && f.kind !== 'unused')).toEqual([])
  })
  it('knows sizes and how often an index is used', async () => {
    const found = await report()
    expect(found.tables.map((t) => t.name)).not.toContain('split_1')
    if (s.engine !== 'sqlite') expect(found.tables.find((t) => t.name === 'loose')!.bytes).toBeGreaterThan(0)
    const index = found.indexes.find((i) => i.name === 'by_city_name')!
    if (s.uses) expect(index.uses).toBe(0)
    else expect(index.uses).toBeNull()
    expect(found.indexes.find((i) => i.name === 'by_name')!.plain).toBe(false)
  })
})
