import { fork } from 'node:child_process'
import { copyFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setDuckdbProcess } from '../../src/core/duckdb'
import { setSqliteProcess } from '../../src/core/sqlite'
import { Workspace } from '../../src/core/workspace'
import { affectedSql, insertedSql, undoableSql } from '../../src/shared/affected'
import type { ConnectionProfile, Engine } from '../../src/shared/types'

const spawn = (name: string) => {
  const child = fork(join(import.meta.dirname, '../../src/core', name), { silent: true })
  return {
    send: (m: object) => { if (child.connected) child.send(m) }, onMessage: (l: (m: never) => void) => void child.on('message', (m) => l(m as never)),
    onExit: (l: () => void) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
}
setDuckdbProcess(() => spawn('duckdbHost.ts'))
setSqliteProcess(() => spawn('sqliteHost.ts'))

const at = (engine: Engine, port: number, user: string, database: string, file?: string): ConnectionProfile => ({
  id: engine, name: 'test', engine, host: '127.0.0.1', port, user, database, environment: 'development', readOnly: false, ...(file ? { file } : {}),
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
})

const file = join(tmpdir(), `aiundo-${process.pid}`)

describe.each([
  { name: 'MySQL', profile: at('mysql', 33061, 'root', 'shop'), password: 'testpw', schema: 'shop', q: '`' },
  { name: 'PostgreSQL', profile: at('postgres', 54321, 'postgres', 'shop'), password: 'testpw', schema: 'public', q: '"' },
  { name: 'SQL Server', profile: at('mssql', 14331, 'sa', 'tempdb'), password: 'Test-pw-1', schema: 'dbo', q: '"' },
  { name: 'SQLite', profile: at('sqlite', 0, '', '', `${file}.sqlite`), password: '', schema: 'main', q: '"' },
  { name: 'DuckDB', profile: at('duckdb', 0, '', '', `${file}.duckdb`), password: '', schema: 'main', q: '"' },
])('undoing one statement on $name', ({ profile, password, schema, q }) => {
  const { engine } = profile
  const ws = new Workspace(profile, { password })
  const run = async (sql: string): Promise<(string | null)[][]> => {
    const { outcomes } = await ws.run('t', sql, { database: '', maxRows: 50, manualCommit: false })
    const bad = outcomes.find((o) => o.error)
    if (bad) throw new Error(bad.error!.message)
    return outcomes.at(-1)!.results.at(-1)!.rows as (string | null)[][]
  }
  beforeAll(async () => {
    if (engine === 'sqlite') await writeFile(profile.file!, '')
    if (engine === 'duckdb') await copyFile(join(import.meta.dirname, '../../npm/check.duckdb'), profile.file!)
  })
  const all = () => run('SELECT id, name, note FROM undone ORDER BY id')
  const detail = () => ws.describe('', schema, 'undone')
  const change = async (sql: string, limit = 200) => ws.runWithUndo('ai', '', sql, affectedSql(sql, engine)!, await detail(), limit)
  const back = async (sql: string): Promise<void> => {
    const before = await all()
    const { undo } = await change(sql)
    expect(await all()).not.toEqual(before)
    expect(undo).not.toBeNull()
    await ws.applyChanges('t', '', undo!, await detail())
    expect(await all()).toEqual(before)
  }
  afterAll(async () => { await run('DROP TABLE IF EXISTS undone').catch(() => {}); await ws.close(); if (profile.file) await rm(profile.file, { force: true }) })

  it('puts back what was changed and deleted', async () => {
    await run(`DROP TABLE IF EXISTS undone; CREATE TABLE undone (id int NOT NULL PRIMARY KEY, name varchar(40), note varchar(40)); INSERT INTO undone VALUES (1, 'a', NULL), (2, 'b', 'x'), (3, 'it''s', 'y')`)
    await back("UPDATE undone SET name = 'z', note = NULL WHERE id < 3")
    await back(`DELETE FROM ${q}undone${q} WHERE name <> 'b'`)
    await back('DELETE FROM undone')
  })
  it('says so when it cannot, and still runs the statement', async () => {
    expect((await change('UPDATE undone SET id = id + 10 WHERE id = 3')).undo).toBeNull()
    expect((await change("UPDATE undone SET note = 'many'", 2)).undo).toBeNull()
    expect((await all()).map((r) => r[2])).toEqual(['many', 'many', 'many'])
    expect((await change("UPDATE undone SET note = 'none' WHERE id = 99")).undo).toBeNull()
    await expect(change('UPDATE undone SET nope = 1')).rejects.toThrow(/nope/)
    await expect(change('UPDATE undone SET id = NULL WHERE id = 1')).rejects.toThrow()
    expect(await all()).toHaveLength(3)
  })
  it('does not take another table for the one that was changed', async () => {
    await run(`DROP TABLE IF EXISTS undone_too; CREATE TABLE undone_too (id int PRIMARY KEY, name varchar(40), note varchar(40)); INSERT INTO undone_too VALUES (1, 'p', 'q')`)
    const sql = 'DELETE FROM undone_too WHERE id = 1'
    expect((await ws.runWithUndo('ai', '', sql, affectedSql(sql, engine)!, await detail(), 200)).undo).toBeNull()
    expect(await run('SELECT count(*) FROM undone_too')).toEqual([['0']])
    await run('DROP TABLE undone_too')
  })
  it('saves several statements together, and puts all of them back', async () => {
    await run(`DROP TABLE IF EXISTS undone_too; CREATE TABLE undone_too (id int NOT NULL PRIMARY KEY, name varchar(40), note varchar(40)); INSERT INTO undone_too VALUES (1, 'p', 'q')`)
    const both = async () => [await all(), await run('SELECT id, name, note FROM undone_too ORDER BY id')]
    const together = async (...list: string[]) => ws.runTogether('ai', '', await Promise.all(list.map(async (sql) => { const look = undoableSql(sql, engine); return { sql, look, detail: look && (await ws.describe('', schema, look.table.at(-1)!)) } })), 1000)
    const before = await both()
    const { results, undo } = await together("UPDATE undone SET name = 'first' WHERE id = 1", "UPDATE undone_too SET note = 'moved' WHERE id = 1", 'DELETE FROM undone WHERE id < 3', "UPDATE undone SET name = 'x' WHERE id = 99")
    expect(results.map((r) => r.affected)).toEqual([1, 1, 2, 0])
    expect(undo?.map((b) => b.detail.name)).toEqual(['undone', 'undone_too', 'undone'])
    expect(await both()).not.toEqual(before)
    await ws.applyAll('t', '', undo!)
    expect(await both()).toEqual(before)
    await expect(together("UPDATE undone SET name = 'first' WHERE id = 1", 'INSERT INTO undone_too (id) VALUES (1)')).rejects.toThrow(/^Statement 2 of 2: /)
    expect(await both()).toEqual(before)
    const mixed = await together("UPDATE undone SET name = 'first' WHERE id = 1", 'INSERT INTO undone_too (id) VALUES (2), (3)', "UPDATE undone_too SET note = 'later' WHERE id = 3")
    expect(mixed.results.map((r) => r.affected)).toEqual([1, 2, 1])
    await ws.applyAll('t', '', mixed.undo!)
    expect(await both()).toEqual(before)
    // Rows that come from a query are not followed, so then none of it is offered.
    expect((await together("UPDATE undone SET name = 'first' WHERE id = 1", 'INSERT INTO undone_too (id) SELECT id + 50 FROM undone WHERE id = 1')).undo).toBeNull()
    await run('DROP TABLE undone_too')
  })
  it('takes out the rows that an INSERT added', async () => {
    const auto = { mysql: 'int AUTO_INCREMENT PRIMARY KEY', postgres: 'serial PRIMARY KEY', mssql: 'int IDENTITY PRIMARY KEY', sqlite: 'INTEGER PRIMARY KEY', duckdb: "int DEFAULT nextval('made_ids') PRIMARY KEY" }[engine as 'mysql']
    await run(`DROP TABLE IF EXISTS made; ${engine === 'duckdb' ? 'CREATE SEQUENCE made_ids; ' : ''}CREATE TABLE made (id ${auto}, name varchar(40), price decimal(9,2)); INSERT INTO made (name, price) VALUES ('old', 1)`)
    const made = () => ws.describe('', schema, 'made')
    const rows = () => run('SELECT id, name, price FROM made ORDER BY id')
    const add = async (sql: string) => ws.runWithUndo('ai', '', sql, insertedSql(sql, engine)!, await made(), 1000)
    const before = await rows()
    const { results, undo } = await add("INSERT INTO made (name, price) VALUES ('a', 1.5), ('it''s; (b)', NULL), (NULL, 3)")
    expect(results.at(-1)).toMatchObject({ affected: 3, columns: [], rows: [] })
    expect(await rows()).toHaveLength(4)
    expect(undo).toHaveLength(3)
    await ws.applyChanges('t', '', undo!, await made())
    expect(await rows()).toEqual(before)
    // A row that someone changed since then stays, and so do the others.
    const again = await add("INSERT INTO made (name) VALUES ('c'), ('d')")
    await run("UPDATE made SET name = 'mine' WHERE name = 'd'")
    await expect(ws.applyChanges('t', '', again.undo!, await made())).rejects.toThrow(/changed/)
    expect((await rows()).map((r) => r[1])).toEqual(['old', 'c', 'mine'])
    await expect(add('INSERT INTO made (nope) VALUES (1)')).rejects.toThrow(/nope/)
    // The key is written in the statement.
    const own = "INSERT INTO undone VALUES (501, 'n', NULL), (502, 'm', 'x')"
    const written = await ws.runWithUndo('ai', '', own, insertedSql(own, engine)!, await detail(), 1000)
    expect(written.undo?.map((c) => c.type === 'delete' && c.key)).toEqual([{ id: '502' }, { id: '501' }])
    await ws.applyChanges('t', '', written.undo!, await detail())
    await expect(ws.runWithUndo('ai', '', 'INSERT INTO undone (id) VALUES (1)', insertedSql('INSERT INTO undone (id) VALUES (1)', engine)!, await detail(), 1000)).rejects.toThrow()
    if (engine === 'mssql') {
      await run('CREATE TRIGGER made_too ON made AFTER INSERT AS UPDATE made SET price = 9 WHERE id IN (SELECT id FROM inserted)')
      const { undo: past } = await add("INSERT INTO made (name) VALUES ('t')")
      expect(past).toMatchObject([{ type: 'delete', before: { price: '9.00' } }])
      await ws.applyChanges('t', '', past!, await made())
    }
    await run('DROP TABLE made')
  })
  describe('in a query tab', () => {
    const tab = async (sql: string, manualCommit = false, key = 'tab') => (await ws.run(key, sql, { database: '', maxRows: 50, manualCommit, undoIn: async (names) => (names.at(-1) === 'undone' ? detail() : null) })).outcomes
    it('remembers the rows of each statement', async () => {
      await run(`DELETE FROM undone; INSERT INTO undone VALUES ${Array.from({ length: 400 }, (_, i) => `(${i + 1}, 'n${i + 1}', ${i % 3 ? `'${i}'` : 'NULL'})`).join(', ')}`)
      const before = await run('SELECT count(*), min(name), max(name), count(note), min(note) FROM undone')
      const outcomes = await tab("UPDATE undone SET name = 'same' WHERE id > 20; DELETE FROM undone WHERE id < 200; SELECT count(*) FROM undone")
      expect(outcomes.map((o) => o.undo?.changes.length)).toEqual([380, 199, undefined])
      expect(outcomes.map((o) => o.results[0]!.affected ?? null)).toEqual([380, 199, null])
      for (const o of outcomes.slice(0, 2).toReversed()) await ws.applyChanges('t', '', o.undo!.changes, await detail())
      expect(await run('SELECT count(*), min(name), max(name), count(note), min(note) FROM undone')).toEqual(before)
    })
    it('leaves transactions of the person alone', async () => {
      expect((await tab("UPDATE undone SET name = 'held' WHERE id = 1", true))[0]!.undo).toBeUndefined()
      expect((await tab("UPDATE undone SET name = 'held' WHERE id = 2"))[0]!.undo).toBeUndefined()
      await ws.endTransaction('tab', 'rollback')
      expect(await run('SELECT name FROM undone WHERE id < 3 ORDER BY id')).toEqual([['n1'], ['n2']])
      if (engine !== 'mysql' && engine !== 'mssql') return
      await tab(engine === 'mysql' ? 'SET autocommit = 0' : 'SET IMPLICIT_TRANSACTIONS ON', false, 'own')
      expect((await tab("UPDATE undone SET name = 'held' WHERE id = 1", false, 'own'))[0]!.undo).toBeUndefined()
      await tab('ROLLBACK', false, 'own')
      expect(await run('SELECT name FROM undone WHERE id = 1')).toEqual([['n1']])
    })
    it('runs a statement once, whatever becomes of the look at its rows', async () => {
      await run('CREATE TABLE counted (n int); INSERT INTO counted VALUES (0)')
      if (engine === 'mssql') {
        await tab("UPDATE undone SET note = 'x' WHERE id = 1 UPDATE counted SET n = n + 1")
        expect(await run('SELECT n FROM counted')).toEqual([['1']])
      }
      await run('DROP TABLE counted')
      expect((await tab("UPDATE undone SET note = 'x' WHERE id = 1 AND nope = 1"))[0]!.error?.message).toMatch(/nope/)
      expect((await tab("UPDATE undone SET note = 'fine' WHERE id = 5"))[0]!.undo?.changes).toHaveLength(1)
      expect(affectedSql(`DELETE FROM undone WHERE ${{ mysql: 'rand', mssql: 'rand', postgres: 'random', sqlite: 'random', duckdb: 'random' }[engine as 'mysql']}() < 0.5`, engine)).toBeNull()
    })
    it.runIf(engine === 'mysql' || engine === 'postgres')('does not wait long for the rows, and stops when it is told to', async () => {
      const slow = engine === 'mysql' ? '(SELECT count(*) FROM information_schema.columns a, information_schema.columns b, information_schema.columns c) > 0' : '(SELECT count(*) FROM generate_series(1, 2000000000)) > 0'
      const running = tab(`UPDATE undone SET note = 'slow' WHERE id = 7 AND ${slow}`, false, 'slow')
      await new Promise((r) => setTimeout(r, 900))
      await ws.cancel('slow')
      const [stopped] = await running
      expect(stopped!.results[0]?.cancelled || stopped!.error).toBeTruthy()
      expect(await run("SELECT count(*) FROM undone WHERE note = 'slow'")).toEqual([['0']])
      const again = tab(`UPDATE undone SET note = 'slow' WHERE id = 7 AND ${slow}`, false, 'slow')
      await new Promise((r) => setTimeout(r, 3000))
      // By now it is the statement itself that runs.
      const busy = await run(engine === 'mysql' ? "SELECT count(*) FROM information_schema.processlist WHERE info LIKE 'UPDATE undone SET note%'" : "SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND query LIKE 'UPDATE undone SET note%'")
      expect(busy).toEqual([['1']])
      await ws.cancel('slow')
      await again
      expect((await tab("UPDATE undone SET note = 'after' WHERE id = 7", false, 'slow'))[0]!.undo?.changes).toHaveLength(1)
    }, 20_000)
  })
})
