import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyTables } from '../../src/core/copy'
import { Workspace } from '../../src/core/workspace'
import { compareSchemas, migrationScript } from '../../src/shared/compare'
import type { Cell, ConnectionProfile } from '../../src/shared/types'

const profile: ConnectionProfile = {
  id: 'x', name: 'x', engine: 'mssql', host: '127.0.0.1', port: 14331, user: 'sa', database: 'master', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 15_000, statementTimeoutMs: 0,
}
const SOURCE = `
CREATE TABLE s.parent (id bigint IDENTITY PRIMARY KEY, code nvarchar(100) NOT NULL DEFAULT N'it''s', price decimal(12,4) NOT NULL CONSTRAINT price_zero DEFAULT 0, twice AS price * 2 PERSISTED, four AS price * 4, note varchar(max) COLLATE Latin1_General_BIN, u uniqueidentifier ROWGUIDCOL, plain AS 1 + 1, CONSTRAINT one_code UNIQUE (code), CHECK (price >= 0));
CREATE TABLE s.child (id int NOT NULL, part char(2) NOT NULL, parent_id bigint, state tinyint DEFAULT 1, seen datetime2(3), PRIMARY KEY (id, part), CONSTRAINT up FOREIGN KEY (parent_id) REFERENCES s.parent (id) ON DELETE CASCADE, CONSTRAINT by_code_key FOREIGN KEY (id) REFERENCES s.numbers (n), CONSTRAINT [odd ]] check] CHECK (state <> 9));
CREATE INDEX newest ON s.child (seen DESC, state) INCLUDE (parent_id) WHERE seen IS NOT NULL;
CREATE UNIQUE INDEX on_twice ON s.parent (twice, id);
CREATE TABLE s.a_new (id int PRIMARY KEY, z bigint REFERENCES s.z_new (id), away int REFERENCES dbo.far (id));
CREATE TABLE s.[Named] (Id int NOT NULL, [Some] int);
CREATE TABLE s.same (id int IDENTITY PRIMARY KEY, a int DEFAULT 5 UNIQUE CHECK (a > 0));
EXEC sp_addextendedproperty N'MS_Description', N'It''s a code', N'SCHEMA', N's', N'TABLE', N'parent', N'COLUMN', N'code';
EXEC sp_addextendedproperty N'MS_Description', N'Four', N'SCHEMA', N's', N'TABLE', N'parent', N'COLUMN', N'four';
EXEC sp_addextendedproperty N'MS_Description', N'New', N'SCHEMA', N's', N'TABLE', N'a_new'`
const TARGET = `
CREATE TABLE s.parent (id bigint IDENTITY PRIMARY KEY, code varchar(50) DEFAULT 'x', price int NOT NULL DEFAULT 0, twice AS price * 3 PERSISTED, four AS price * 4, note varchar(20), gone int CONSTRAINT gone_d DEFAULT 3, gone_twice AS gone * 2, plain int, CONSTRAINT one_code UNIQUE (code, price), CHECK (price >= 0), CONSTRAINT extra_check CHECK (gone > 0));
CREATE INDEX extra_index ON s.parent (gone);
CREATE INDEX on_price ON s.parent (price);
CREATE TABLE s.child (id int NOT NULL PRIMARY KEY, part char(2) NOT NULL, parent_id bigint, state int DEFAULT 1, CONSTRAINT up FOREIGN KEY (parent_id) REFERENCES s.parent (id), CONSTRAINT by_code_key FOREIGN KEY (id) REFERENCES s.numbers (n), CONSTRAINT [odd ]] check] CHECK (state <> 9));
CREATE INDEX newest ON s.child (state);
CREATE TABLE s.named (ID int NOT NULL, [Some] int);
CREATE TABLE s.same (id int IDENTITY PRIMARY KEY, a int DEFAULT 5 UNIQUE CHECK (a > 0));
CREATE TABLE s.old_a (id int PRIMARY KEY); CREATE TABLE s.old_b (a int REFERENCES s.old_a (id));
INSERT INTO s.numbers VALUES (1); INSERT INTO s.parent (code, price) VALUES ('kept', 7); INSERT INTO s.child VALUES (1, 'ab', 1, 2); INSERT INTO s.named VALUES (4, 5);
EXEC sp_addextendedproperty N'MS_Description', N'Four', N'SCHEMA', N's', N'TABLE', N'parent', N'COLUMN', N'four';
EXEC sp_addextendedproperty N'MS_Description', N'old', N'SCHEMA', N's', N'TABLE', N'child'`

describe('comparing SQL Server databases', () => {
  const ws = new Workspace(profile, { password: 'Test-pw-1' })
  const names = ['cmp_a', 'cmp_b', 'cmp_cs']
  const rows = async (sql: string, database = 'master'): Promise<Cell[][]> => {
    const { outcomes } = await ws.run('t', sql, { database, maxRows: 100, manualCommit: false })
    const failed = outcomes.find((o) => o.error)
    if (failed) throw new Error(`${failed.error!.message}\n${failed.sql.slice(0, 400)}`)
    return outcomes.at(-1)?.results.findLast((r) => r.columns.length)?.rows ?? []
  }
  const clean = async (): Promise<void> => {
    await ws.closeSlot('t')
    await rows(names.map((n) => `IF DB_ID('${n}') IS NOT NULL BEGIN ALTER DATABASE ${n} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${n}; END`).join('\nGO\n'))
  }
  beforeAll(async () => {
    await clean()
    await rows(names.map((n) => `CREATE DATABASE ${n}${n === 'cmp_cs' ? ' COLLATE Latin1_General_CS_AS' : ''}`).join('\nGO\n'))
    const start = 'CREATE SCHEMA s\nGO\nCREATE SCHEMA [t ]]x]\nGO\nCREATE TABLE dbo.far (id int PRIMARY KEY); CREATE TABLE s.numbers (n int, CONSTRAINT n_key PRIMARY KEY (n));'
    await rows(`${start} CREATE TABLE s.z_new (id bigint PRIMARY KEY); ${SOURCE}`, 'cmp_a')
    await rows(`${start} ${TARGET}`, 'cmp_b')
  }, 60_000)
  afterAll(async () => { await clean(); await ws.close() }, 60_000)
  const compare = async (from: [string, string], to: [string, string]) => compareSchemas(await ws.shape(...from), await ws.shape(...to))

  it('writes SQL that makes one like the other and keeps the rows', async () => {
    const both = () => compare(['cmp_a', 's'], ['cmp_b', 's'])
    const diffs = await both()
    const at = (name: string) => diffs.find((d) => d.name === name)
    expect(at('same')).toBeUndefined()
    expect(at('a_new')).toMatchObject({ status: 'missing', loses: false })
    expect(at('old_a')).toMatchObject({ status: 'extra', loses: true })
    expect(at('Named')!.notes).toEqual(['It is written named there', 'Column Id is written ID there'])
    expect(at('child')).toMatchObject({ status: 'different', loses: false })
    expect(at('parent')!.notes).toEqual(expect.arrayContaining(['Column gone is extra', 'Column u is missing', 'Constraint one_code differs', 'SQL Server cannot change plain into that, so it is left for you']))
    await rows(migrationScript(diffs, 's', 'SQL Server'), 'cmp_b')
    expect((await both()).map((d) => [d.name, d.notes])).toEqual([['parent', ['Column plain is int, not AS ((1)+(1))', 'SQL Server cannot change plain into that, so it is left for you']]])
    expect(await rows('SELECT p.code, p.price, p.twice, c.state, c.part FROM s.parent p JOIN s.child c ON c.parent_id = p.id', 'cmp_b')).toEqual([['kept', '7.0000', '14.0000', '2', 'ab']])
    expect(await rows('SELECT Id FROM s.Named', 'cmp_b')).toEqual([['4']])
  }, 60_000)

  it('compares two schemas, and leaves special tables alone', async () => {
    const script = migrationScript((await compare(['cmp_a', 's'], ['cmp_a', 't ]x'])), 't ]x', 'SQL Server')
    expect(script).toContain('REFERENCES [t ]]x].[z_new]')
    await rows(script, 'cmp_a')
    expect(await compare(['cmp_a', 's'], ['cmp_a', 't ]x'])).toEqual([])
    await rows('CREATE TABLE dbo.past (id int PRIMARY KEY, a datetime2 GENERATED ALWAYS AS ROW START, b datetime2 GENERATED ALWAYS AS ROW END, PERIOD FOR SYSTEM_TIME (a, b)) WITH (SYSTEM_VERSIONING = ON)', 'cmp_a')
    expect(await compare(['cmp_a', 'dbo'], ['cmp_b', 'dbo'])).toMatchObject([{ name: 'past', status: 'missing', main: [], notes: ['It is temporal, which is left for you to create'] }])
    expect(await compare(['cmp_b', 'dbo'], ['cmp_a', 'dbo'])).toMatchObject([{ name: 'past', status: 'extra', main: [], loses: false }])
  }, 60_000)

  it('tells names apart by case only where the server does', async () => {
    await rows('CREATE TABLE a (id int); CREATE TABLE A (id int, ID int)', 'cmp_cs')
    expect(await compare(['cmp_cs', 'dbo'], ['cmp_cs', 'dbo'])).toEqual([])
  })

  it('copies tables exactly, or says why not', async () => {
    const place = (database: string, schema: string) => ({ workspace: ws, database, schema })
    await rows('CREATE FUNCTION dbo.f(@a int) RETURNS int AS BEGIN RETURN @a END\nGO\nCREATE TABLE s.uses (id int PRIMARY KEY, b AS dbo.f(id)); INSERT INTO s.uses (id) VALUES (3); INSERT INTO s.parent (code, price) VALUES (N\'é\', 1.5)', 'cmp_a')
    const result = await copyTables(place('cmp_a', 's'), place('cmp_cs', 'dbo'), { jobId: 'j', target: { connectionId: 'x', database: 'cmp_cs', schema: 'dbo' }, tables: ['child', 'parent', 'numbers', 'uses'], structureOnly: false, existing: 'skip' }, new AbortController().signal, () => {})
    expect(result.map((r) => [r.table, r.status, r.rows])).toEqual([['child', 'copied', 0], ['parent', 'copied', 1], ['numbers', 'copied', 0], ['uses', 'copied', 1]])
    expect(result.slice(0, 3).flatMap((r) => r.notes)).toEqual([])
    expect(result[3]!.notes[0]).toMatch(/^An exact copy was not possible/)
    const left = (await compare(['cmp_a', 's'], ['cmp_cs', 'dbo'])).filter((d) => ['child', 'parent', 'numbers'].includes(d.name))
    expect(left).toEqual([])
    expect(await rows('SELECT code, twice FROM parent', 'cmp_cs')).toEqual([['é', '3.0000']])
  }, 60_000)
})
