import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import type { Cell, ConnectionProfile } from '../../src/shared/types'

const profile: ConnectionProfile = {
  id: 'x', name: 'x', engine: 'mssql', host: '127.0.0.1', port: 14331, user: 'sa', database: 'master', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 15_000, statementTimeoutMs: 0,
}
const signal = new AbortController().signal
describe('backing up SQL Server', () => {
  const ws = new Workspace(profile, { password: 'Test-pw-1' })
  const rows = async (sql: string, database = 'master'): Promise<Cell[][]> => {
    const { outcomes } = await ws.run('t', sql, { database, maxRows: 5000, manualCommit: false })
    const failed = outcomes.find((o) => o.error)
    if (failed) throw new Error(`${failed.error!.message}\n${failed.sql.slice(0, 400)}`)
    return outcomes.at(-1)?.results.findLast((r) => r.columns.length)?.rows ?? []
  }
  const backup = async (database: string): Promise<{ text: string; count: number }> => {
    let text = ''
    const count = await ws.backupScript(database, { write: async (t) => { text += t }, progress: () => {} }, signal)
    return { text, count }
  }
  const restore = (text: string, database: string, size = 777) => ws.restoreScript(database, (async function* () { for (let i = 0; i < text.length; i += size) yield text.slice(i, i + size) })(), signal, () => {})
  const names = ['bk_from', 'bk_to', 'bk_other']
  const clean = async (): Promise<void> => {
    await ws.closeSlot('t')
    await rows(names.map((n) => `IF DB_ID('${n}') IS NOT NULL BEGIN ALTER DATABASE ${n} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${n}; END`).join('\nGO\n'))
    await rows("IF SUSER_ID('bk_reader') IS NOT NULL DROP LOGIN bk_reader")
  }
  beforeAll(async () => {
    await clean()
    await rows(names.map((n) => `CREATE DATABASE ${n}`).join('\nGO\n'))
    await rows(`CREATE SCHEMA [odd ]]name]
GO
CREATE TYPE short FROM nvarchar(12) NOT NULL
GO
CREATE SEQUENCE numbers AS bigint START WITH 10 INCREMENT BY 5
GO
CREATE FUNCTION tax(@n decimal(20,4)) RETURNS decimal(20,4) AS BEGIN RETURN @n * 0.2 END
GO
CREATE TABLE [odd ]]name].[a table] (id int IDENTITY(5,3) CONSTRAINT pk_a PRIMARY KEY NONCLUSTERED, code short, total decimal(20,4), tax AS dbo.tax(total), twice AS total * 2 PERSISTED, big nvarchar(max), low varchar(20) COLLATE Latin1_General_BIN, f float, r real, m money, d datetime, d2 datetime2(7), o datetimeoffset(3), t time(2), s smalldatetime, u uniqueidentifier ROWGUIDCOL DEFAULT newid(), b varbinary(max), x xml, g geography, h hierarchyid, flag bit CONSTRAINT flag_on DEFAULT 1, n bigint DEFAULT NEXT VALUE FOR numbers, v rowversion, CONSTRAINT positive CHECK (dbo.tax(total) > -1000), CONSTRAINT one_code UNIQUE CLUSTERED (code DESC));
CREATE INDEX useful ON [odd ]]name].[a table] (total DESC, id) INCLUDE (m) WHERE total > 0;
CREATE INDEX resting ON [odd ]]name].[a table] (m);
ALTER INDEX resting ON [odd ]]name].[a table] DISABLE;
CREATE TABLE child (id int PRIMARY KEY, parent int CONSTRAINT fk_parent REFERENCES [odd ]]name].[a table] (id) ON DELETE CASCADE, self int NULL REFERENCES child (id));
CREATE TABLE emptied (id int IDENTITY PRIMARY KEY, n int); INSERT INTO emptied (n) VALUES (1), (2), (3); DELETE FROM emptied;
CREATE TABLE store (a int, b int); CREATE CLUSTERED COLUMNSTORE INDEX cs ON store;
CREATE TABLE many (id int PRIMARY KEY, words nvarchar(100)); INSERT INTO many SELECT TOP (2500) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)), N'row; ' + name FROM sys.all_columns;
INSERT INTO [odd ]]name].[a table] (code, total, big, low, f, r, m, d, d2, o, t, s, b, x, g, h, flag) VALUES
 (N'ñ 🎉', 1234567890123456.7891, N'line' + CHAR(10) + N'GO' + CHAR(10) + N'back\\' + CHAR(10) + N'it''s; --', 'low', 0.1, 0.1, -1.2345, '2024-05-06T07:08:09.123', '0001-01-01T00:00:00.1234567', '2024-01-01T01:30:00.500+05:30', '10:11:12.13', '2024-02-29T10:11:00', 0x00FF10, N'<a b="1">x</a>', geography::Point(1.5, 2.5, 4326), '/1/2/', 0),
 (N'second', NULL, NULL, NULL, 1.7976931348623157E308, 3.4E38, NULL, NULL, NULL, NULL, NULL, NULL, 0x, NULL, NULL, NULL, 1), (N'third', 5, N'', '', 5E-324, 1E-45, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1);
UPDATE [odd ]]name].[a table] SET f = 1.0/3 WHERE code = N'third';
INSERT INTO child VALUES (1, 5, 2), (2, 8, NULL);
EXEC sp_addextendedproperty N'MS_Description', N'It''s a code', N'SCHEMA', N'odd ]name', N'TABLE', N'a table', N'COLUMN', N'code'
GO
CREATE VIEW a_first AS SELECT * FROM dbo.z_last
GO
`.replace("CREATE VIEW a_first AS SELECT * FROM dbo.z_last\nGO\n", `CREATE VIEW z_last AS SELECT id FROM child
GO
CREATE SYNONYM other_name FOR dbo.z_last
GO
CREATE VIEW a_first AS SELECT id FROM other_name
GO
CREATE FUNCTION a_rows() RETURNS TABLE AS RETURN SELECT id FROM a_first
GO
CREATE PROCEDURE old_name @a int = 1 AS BEGIN SELECT @a AS a; EXEC other_proc; END
GO
CREATE PROCEDURE other_proc AS SELECT 'x' AS x
GO
EXEC sp_rename 'old_name', 'new_name'
GO
CREATE TRIGGER quiet ON child AFTER INSERT AS BEGIN SET NOCOUNT ON; DELETE FROM many; END
GO
CREATE TRIGGER idle ON many AFTER DELETE AS PRINT 'x'
GO
DISABLE TRIGGER idle ON many`), 'bk_from')
  }, 90_000)
  afterAll(async () => { await clean(); await ws.close() }, 60_000)

  it('builds the same database again', async () => {
    const { text, count } = await backup('bk_from')
    expect(count).toBe(2505)
    await restore(text, 'bk_to')
    const checks = [
      'SELECT id, code, total, tax, twice, big, low, CAST(f AS binary(8)), CAST(r AS binary(4)), m, d, d2, o, t, s, u, b, CAST(x AS nvarchar(max)), g.ToString(), h.ToString(), flag, n FROM [odd ]]name].[a table] ORDER BY id',
      'SELECT * FROM child ORDER BY id', 'SELECT COUNT(*), MIN(words), MAX(words) FROM many', 'SELECT * FROM a_rows() ORDER BY id',
      `SELECT o.name, o.type, c.name, c.column_id, TYPE_NAME(c.user_type_id), c.max_length, c.precision, c.scale, c.is_nullable, c.collation_name, c.is_identity, c.is_computed, c.is_rowguidcol FROM sys.columns c JOIN sys.objects o ON o.object_id = c.object_id WHERE o.is_ms_shipped = 0 ORDER BY 1, 4`,
      `SELECT OBJECT_NAME(i.object_id), CASE WHEN i.name LIKE '%[_][_]%' THEN '' ELSE i.name END, i.type_desc, i.is_unique, i.is_primary_key, i.filter_definition, i.is_disabled, c.name, x.is_descending_key, x.is_included_column, x.key_ordinal FROM sys.indexes i JOIN sys.index_columns x ON x.object_id = i.object_id AND x.index_id = i.index_id JOIN sys.columns c ON c.object_id = x.object_id AND c.column_id = x.column_id WHERE OBJECTPROPERTY(i.object_id, 'IsMSShipped') = 0 ORDER BY 1, 2, 3, x.index_column_id`,
      'SELECT name, definition, OBJECT_NAME(parent_object_id) FROM sys.default_constraints ORDER BY 1', 'SELECT name, definition, is_not_trusted FROM sys.check_constraints ORDER BY 1', 'SELECT name, delete_referential_action_desc, is_not_trusted FROM sys.foreign_keys ORDER BY 1',
      'SELECT name, is_disabled, OBJECT_NAME(parent_id) FROM sys.triggers ORDER BY 1', 'SELECT name, type FROM sys.objects WHERE is_ms_shipped = 0 ORDER BY 2, 1', 'SELECT name, CAST(value AS nvarchar(100)) FROM sys.extended_properties',
      "SELECT IDENT_CURRENT('[odd ]]name].[a table]'), NEXT VALUE FOR numbers", 'INSERT INTO emptied (n) OUTPUT inserted.id VALUES (1)', 'EXEC new_name 4',
    ]
    for (const sql of checks) expect(await rows(sql, 'bk_to'), sql).toEqual(await rows(sql, 'bk_from'))
  }, 60_000)

  it('changes nothing when a part fails, and refuses a file for another place', async () => {
    const { text } = await backup('bk_from')
    await expect(restore(`${text}\nGO\nSELECT * FROM nothing_here`, 'bk_other')).rejects.toMatchObject({ info: { detail: expect.stringContaining('Nothing was changed') } })
    expect(await rows('SELECT COUNT(*) FROM sys.tables', 'bk_other')).toEqual([['0']])
    await expect(restore('USE [bk_to]\nGO\nDROP TABLE child', 'bk_other')).rejects.toThrow(/is for the database bk_to/)
    await expect(restore('-- hello\nDROP DATABASE bk_to', 'bk_other')).rejects.toThrow(/deletes the database/)
    expect(await restore('USE [bk_other]\nGO\nBEGIN TRAN\nGO\nBEGIN CREATE TABLE a (b int) END\nGO\nCOMMIT', 'bk_other')).toBeGreaterThan(0)
    expect(await rows('SELECT COUNT(*) FROM a', 'bk_other')).toEqual([['0']])
  }, 60_000)

  it('saves nothing rather than leave something out', async () => {
    await rows('CREATE TABLE odd (a sql_variant)', 'bk_other')
    await expect(backup('bk_other')).rejects.toThrow(/sql_variant column a/)
    await rows('DROP TABLE odd\nGO\nCREATE PROCEDURE hidden WITH ENCRYPTION AS SELECT 1', 'bk_other')
    await expect(backup('bk_other')).rejects.toThrow(/hidden is encrypted/)
    await rows("DROP PROCEDURE hidden\nGO\nCREATE LOGIN bk_reader WITH PASSWORD = 'Test-pw-2'; CREATE USER bk_reader; ALTER ROLE db_datareader ADD MEMBER bk_reader", 'bk_other')
    // An account that only reads is not told about everything there is.
    const reader = new Workspace({ ...profile, id: 'r', user: 'bk_reader', database: 'bk_other' }, { password: 'Test-pw-2' })
    await expect(reader.backupScript('bk_other', { write: async () => {}, progress: () => {} }, signal)).rejects.toThrow(/VIEW DEFINITION/)
    await reader.close()
  })
})
