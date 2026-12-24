import { afterAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import { affectedSql } from '../../src/shared/affected'
import type { ConnectionProfile, Engine } from '../../src/shared/types'

const at = (engine: Engine, port: number, user: string, database: string, file?: string): ConnectionProfile => ({
  id: engine, name: 'test', engine, host: '127.0.0.1', port, user, database, environment: 'development', readOnly: false, ...(file ? { file } : {}),
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
})

describe.each([
  { name: 'MySQL', profile: at('mysql', 33061, 'root', 'shop'), password: 'testpw', schema: 'shop', q: '`' },
  { name: 'PostgreSQL', profile: at('postgres', 54321, 'postgres', 'shop'), password: 'testpw', schema: 'public', q: '"' },
  { name: 'SQL Server', profile: at('mssql', 14331, 'sa', 'tempdb'), password: 'Test-pw-1', schema: 'dbo', q: '"' },
])('undoing one statement on $name', ({ profile, password, schema, q }) => {
  const { engine } = profile
  const ws = new Workspace(profile, { password })
  const run = async (sql: string): Promise<(string | null)[][]> => {
    const { outcomes } = await ws.run('t', sql, { database: '', maxRows: 50, manualCommit: false })
    const bad = outcomes.find((o) => o.error)
    if (bad) throw new Error(bad.error!.message)
    return outcomes.at(-1)!.results.at(-1)!.rows as (string | null)[][]
  }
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
  afterAll(async () => { await run('DROP TABLE IF EXISTS undone').catch(() => {}); await ws.close() })

  it('puts back what was changed and deleted', async () => {
    await run(`DROP TABLE IF EXISTS undone; CREATE TABLE undone (id int PRIMARY KEY, name varchar(40), note varchar(40)); INSERT INTO undone VALUES (1, 'a', NULL), (2, 'b', 'x'), (3, 'it''s', 'y')`)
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
})
