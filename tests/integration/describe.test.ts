import { afterAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import { commentSql, dictionary, notesFrom } from '../../src/shared/describe'
import type { ConnectionProfile, Engine } from '../../src/shared/types'

const at = (engine: Engine, port: number, user: string, database: string): ConnectionProfile => ({
  id: engine, name: 'test', engine, host: '127.0.0.1', port, user, database, environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
})
const ABOUT = "One row is a person who bought something, it's \\ quoted"
const TABLE_COMMENT = {
  mysql: "SELECT table_comment FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'described'", postgres: "SELECT obj_description('described'::regclass)",
  mssql: "SELECT CAST(value AS nvarchar(200)) FROM sys.extended_properties WHERE major_id = OBJECT_ID('described') AND minor_id = 0", clickhouse: "SELECT comment FROM system.tables WHERE name = 'described' AND database = currentDatabase()",
}

describe.each([
  { name: 'MySQL', engine: 'mysql', profile: at('mysql', 33061, 'root', 'shop'), password: 'testpw', schema: 'shop', id: 'int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY', city: "varchar(40) CHARACTER SET latin1 NOT NULL DEFAULT 'x' COMMENT 'Old'" },
  { name: 'MariaDB', engine: 'mysql', profile: at('mysql', 33062, 'root', 'shop'), password: 'testpw', schema: 'shop', id: 'int AUTO_INCREMENT PRIMARY KEY', city: "varchar(40) NOT NULL DEFAULT 'x' COMMENT 'Old'" },
  { name: 'PostgreSQL', engine: 'postgres', profile: at('postgres', 54321, 'postgres', 'shop'), password: 'testpw', schema: 'public', id: 'int PRIMARY KEY', city: 'text' },
  { name: 'SQL Server', engine: 'mssql', profile: at('mssql', 14331, 'sa', 'tempdb'), password: 'Test-pw-1', schema: 'dbo', id: 'int IDENTITY PRIMARY KEY', city: 'nvarchar(40)' },
  { name: 'ClickHouse', engine: 'clickhouse', profile: at('clickhouse', 18123, 'root', 'default'), password: 'testpw', schema: 'default', id: 'UInt32', city: 'String' },
] as const)('descriptions on $name', ({ engine, profile, password, schema, id, city }) => {
  const ws = new Workspace(profile, { password })
  const run = async (sql: string): Promise<string | null> => {
    const { outcomes } = await ws.run('t', sql, { database: '', maxRows: 5, manualCommit: false })
    const bad = outcomes.find((o) => o.error)
    if (bad) throw new Error(`${bad.error!.message}\n${bad.sql}`)
    return outcomes.at(-1)!.results.at(-1)?.rows[0]?.[0] as string | null
  }
  const create = (): Promise<string> => (engine === 'mysql' ? ws.catalog('', (s) => s.definition(schema, { name: 'described', kind: 'table' })) : Promise.resolve(''))
  const detail = () => ws.catalog('', (s) => s.describeTable(schema, 'described'))
  afterAll(async () => { await run('DROP TABLE IF EXISTS described').catch(() => {}); await ws.close() })

  it('are saved as comments, twice, and change nothing else', async () => {
    await run(`DROP TABLE IF EXISTS described; CREATE TABLE described (id ${id}, city ${city})${engine === 'clickhouse' ? ' ORDER BY id' : ''}`)
    const before = await detail()
    const notes = notesFrom(`Here:\n\`\`\`json\n${JSON.stringify([{ table: 'described', about: ABOUT, columns: { city: "Where they live, it's a city", nope: 'x' } }, { table: 'other', about: 'x' }])}\n\`\`\``, [before])
    expect([...notes.keys()]).toEqual(['described'])
    const save = async (n: { about: string; columns: Record<string, string> }): Promise<void> => {
      const sql = commentSql(await detail(), n, engine, await create())
      expect(sql).toHaveLength(2)
      await run(engine === 'mssql' ? sql.join('\nGO\n') : `${sql.join(';\n')};`)
    }
    await save(notes.get('described')!)
    expect(await run(TABLE_COMMENT[engine])).toBe(ABOUT)
    const after = await detail()
    expect(after.columns.find((c) => c.name === 'city')!.comment).toBe("Where they live, it's a city")
    expect({ ...after, columns: after.columns.map((c) => ({ ...c, comment: '' })) }).toEqual({ ...before, columns: before.columns.map((c) => ({ ...c, comment: '' })) })
    if (engine === 'mysql' && profile.port === 33061) expect(await create()).toContain('CHARACTER SET latin1')
    await save({ about: 'Second', columns: { city: 'Again' } })
    expect(await run(TABLE_COMMENT[engine])).toBe('Second')
    expect(commentSql(await detail(), { about: '', columns: {} }, engine, await create())).toEqual([])
    expect(dictionary('shop', [{ detail: await detail(), notes: { about: 'People', columns: { id: 'a|b' } } }])).toMatch(/## described\n\nPeople\n\n\| Column \| Type \| Description \|\n\|---\|---\|---\|\n\| id \| .* \| a\\\|b.*\n\| city \| .* \| Again/)
  })
})
