import { fork } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { Workspace } from '../../src/core/workspace'
import { mainSchema, type Cell, type ConnectionProfile, type Engine, type RowChange } from '../../src/shared/types'

setSqliteProcess(() => {
  const child = fork(join(import.meta.dirname, '../../src/core/sqliteHost.ts'), { silent: true })
  return {
    send: (m) => void child.send(m), onMessage: (l) => void child.on('message', (m) => l(m as HostReply)),
    onExit: (l) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
})
const folder = mkdtempSync(join(tmpdir(), 'undo-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))

const LONG = 'long text '.repeat(40_000)
const TABLES: Record<string, string> = {
  mysql: `DROP TABLE IF EXISTS undo_me;
    CREATE TABLE undo_me (id int AUTO_INCREMENT PRIMARY KEY, name varchar(100), note longtext, price decimal(20,4), data varbinary(20), twice decimal(20,4) AS (price * 2), at datetime(6), changed timestamp(6) DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6));
    INSERT INTO undo_me (id, name, price, data, at) VALUES (1, 'it''s \\\\ 😀', 1.5, 0xDEAD, '2024-01-02 03:04:05.123456'), (2, NULL, NULL, NULL, NULL), (3, '', 0, 0x00, '2024-01-02');`,
  postgres: `DROP TABLE IF EXISTS undo_me;
    CREATE TABLE undo_me (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name varchar(100), note text, price numeric(20,4), data bytea, twice numeric GENERATED ALWAYS AS (price * 2) STORED, at timestamptz, tags text[], doc jsonb, ok boolean);
    INSERT INTO undo_me (name, price, data, at, tags, doc, ok) VALUES ('it''s \\ 😀', 1.5, '\\xdead', '2024-01-02 03:04:05.123456+00', '{a,"b c"}', '{"n": 12345678901234567890}', true), (NULL, NULL, NULL, NULL, NULL, NULL, NULL), ('', 0, '', 'infinity', '{}', '[]', false);`,
  sqlite: `CREATE TABLE undo_me (id INTEGER PRIMARY KEY, name TEXT, note TEXT, price REAL, data BLOB, twice AS (price * 2));
    INSERT INTO undo_me (name, price, data) VALUES ('it''s \\ 😀', 1.5, x'DEAD'), (NULL, NULL, NULL), ('', 0, x'');`,
  mssql: `DROP TABLE IF EXISTS undo_me; DROP TABLE IF EXISTS undo_log;
    CREATE TABLE undo_log (id int IDENTITY(1,1) PRIMARY KEY, what nvarchar(20));
    CREATE TABLE undo_me (id int IDENTITY(1,1) PRIMARY KEY, name nvarchar(100), note nvarchar(max), price decimal(20,4), data varbinary(20), twice AS (price * 2), at datetime2(7), version rowversion, code uniqueidentifier);
    INSERT INTO undo_me (name, price, data, at, code) VALUES (N'it''s \\ 😀', 1.5, 0xDEAD, '2024-01-02 03:04:05.1234567', '6F9619FF-8B86-D011-B42D-00C04FC964FF'), (NULL, NULL, NULL, NULL, NULL), ('', 0, 0x, '2024-01-02', NULL);
    INSERT INTO undo_log (what) VALUES ('a'), ('b');
    GO
    CREATE TRIGGER undo_note ON undo_me AFTER INSERT AS INSERT INTO undo_log (what) VALUES ('new');`,
}
const at = (engine: Engine, port: number, user: string, database: string): ConnectionProfile => ({
  id: engine, name: 'test', engine, host: engine === 'sqlite' ? '' : '127.0.0.1', port, user, database, environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
})

describe.each([
  { name: 'MySQL', engine: 'mysql', profile: at('mysql', 33061, 'root', 'shop'), password: 'testpw' },
  { name: 'MariaDB', engine: 'mysql', profile: at('mysql', 33062, 'root', 'shop'), password: 'testpw' },
  { name: 'PostgreSQL', engine: 'postgres', profile: at('postgres', 54321, 'postgres', 'shop'), password: 'testpw' },
  { name: 'SQL Server', engine: 'mssql', profile: at('mssql', 14331, 'sa', 'tempdb'), password: 'Test-pw-1' },
  { name: 'SQLite', engine: 'sqlite', profile: { ...at('sqlite', 1, '', ''), file: join(folder, 'undo.db') }, password: '' },
] as const)('undo after saving on $name', ({ engine, profile, password }) => {
  let ws: Workspace
  const schema = engine === 'mysql' ? 'shop' : engine === 'sqlite' ? 'main' : mainSchema(engine, [])
  const all = async (): Promise<Cell[][]> => {
    const report = await ws.run('look', `SELECT ${engine === 'mssql' ? 'id, name, note, price, data, twice, at, code' : '*'} FROM undo_me ORDER BY id`, { database: '', maxRows: 100, manualCommit: false })
    if (report.outcomes[0]!.error) throw new Error(report.outcomes[0]!.error.message)
    return report.outcomes[0]!.results[0]!.rows
  }
  const save = async (changes: RowChange[]): Promise<RowChange[] | null> => {
    let undo: RowChange[] | null = null
    await ws.applyChanges('edit', '', changes, await ws.catalog('', (s) => s.describeTable(schema, 'undo_me')), (back) => { undo = back })
    return undo
  }
  beforeAll(async () => {
    if (engine === 'sqlite') writeFileSync(join(folder, 'undo.db'), '')
    ws = new Workspace(profile, { password })
    const report = await ws.run('setup', TABLES[engine]!, { database: '', maxRows: 10, manualCommit: false })
    expect(report.outcomes.find((o) => o.error)?.error).toBeUndefined()
  })
  afterAll(() => ws.close())

  it('puts back edits, deleted rows and new rows', async () => {
    const before = await all()
    const back = await save([
      { type: 'delete', key: { id: '3' } },
      { type: 'delete', key: { id: '2' } },
      { type: 'update', key: { id: '1' }, set: { name: 'New', price: null, note: LONG }, before: { name: before[0]![1]!, price: '1.5' } },
      { type: 'insert', values: { name: 'numbered by the server' } },
      { type: 'insert', values: engine === 'postgres' ? { name: 'another' } : { id: '70', name: 'with a number' } },
    ])
    expect((await all()).length).toBe(3)
    expect(back!.map((c) => c.type)).toEqual(['delete', 'delete', 'update', 'insert', 'insert'])
    const again = await save(back!)
    expect(await all()).toEqual(before)
    // And back once more, with a value that is too long to be shown.
    await save(again!)
    expect((await all())[0]![1]).toBe('New')
    const [set] = (await ws.run('look', `SELECT ${engine === 'mssql' ? 'LEN' : 'LENGTH'}(note + ${engine === 'mssql' ? "'.'" : '0'}) FROM undo_me WHERE id = 1`.replace(' + 0', ''), { database: '', maxRows: 1, manualCommit: false })).outcomes[0]!.results
    expect(Number(set!.rows[0]![0])).toBe(LONG.length + (engine === 'mssql' ? 1 : 0))
  })

  it('follows a changed key, and refuses when someone else changed the row', async () => {
    if (engine === 'postgres' || engine === 'mssql') return // Their numbers cannot be changed.
    const back = await save([{ type: 'update', key: { id: '1' }, set: { id: '40', name: 'Moved' }, before: { id: '1' } }])
    await ws.run('other', "UPDATE undo_me SET name = 'Theirs' WHERE id = 40", { database: '', maxRows: 1, manualCommit: false })
    await expect(save(back!)).rejects.toMatchObject({ info: { code: 'ROW_CONFLICT' } })
    await ws.run('other', "UPDATE undo_me SET name = 'Moved' WHERE id = 40", { database: '', maxRows: 1, manualCommit: false })
    if (engine === 'mysql') return // The time of the last change is another now.
    await save(back!)
    expect((await all())[0]!.slice(0, 2)).toEqual(['1', 'New'])
  })
})
