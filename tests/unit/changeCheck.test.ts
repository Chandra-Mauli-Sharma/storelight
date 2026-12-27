import { describe, expect, it } from 'vitest'
import { changeReport, checkChange, guessEngine, type ChangeEngine } from '../../src/shared/changeCheck'

const found = (sql: string, engine: ChangeEngine = 'postgres'): string[] => checkChange(sql, engine).map((f) => `${f.line} ${f.level} ${f.rule}`)

describe('a change to a database', () => {
  it('stops what loses data', () => {
    expect(found('DROP TABLE IF EXISTS public.orders;\nTRUNCATE TABLE "Items";\nDELETE FROM a;\nUPDATE b SET x = 1;\nDROP SCHEMA old CASCADE;')).toEqual(['1 stop drop-table', '2 stop truncate', '3 stop no-where', '4 stop no-where', '5 stop drop-database'])
    expect(checkChange('ALTER TABLE shop.orders\n  DROP COLUMN IF EXISTS note,\n  DROP total', 'postgres').map((f) => f.title)).toEqual(['Drops the column orders.note', 'Drops the column orders.total'])
    expect(found('ALTER TABLE [dbo].[orders] DROP COLUMN note', 'mssql')).toEqual(['1 stop drop-column'])
  })
  it('lets through what is plainly safe', () => {
    expect(found(`CREATE TABLE t (id int PRIMARY KEY, name text NOT NULL);
      CREATE INDEX t_name ON t (name); ALTER TABLE t ADD COLUMN x int NOT NULL; DROP TABLE t; INSERT INTO a VALUES (1);
      UPDATE a SET x = 1 WHERE id = 2; DELETE FROM a WHERE 'no where' = name; ALTER TABLE a ADD COLUMN note text; ALTER TABLE a ADD COLUMN n int NOT NULL DEFAULT 0;
      ALTER TABLE a DROP CONSTRAINT c; ALTER TABLE a ALTER COLUMN n DROP DEFAULT; SELECT 1; CREATE INDEX CONCURRENTLY i ON a (n);
      ALTER TABLE a ADD CONSTRAINT f FOREIGN KEY (n) REFERENCES t (id) NOT VALID; ALTER TABLE a VALIDATE CONSTRAINT f;`)).toEqual([])
  })
  it('stops a column that rows cannot fill', () => {
    expect(found('ALTER TABLE a ADD COLUMN x int NOT NULL, ADD y int NOT NULL DEFAULT 1, ADD COLUMN z int')).toEqual(['1 stop required-column'])
    expect(found('ALTER TABLE a ADD x INT NOT NULL', 'mysql')).toEqual(['1 stop required-column'])
    expect(found('ALTER TABLE a ADD id int IDENTITY(1,1) NOT NULL', 'mssql')).toEqual([])
  })
  it('warns of what holds a table up or breaks an app that runs', () => {
    expect(found('CREATE INDEX i ON big (x);\nCREATE UNIQUE INDEX CONCURRENTLY u ON big (x);')).toEqual(['1 warn index-locks', '2 warn unique'])
    expect(found('ALTER TABLE a ADD CONSTRAINT f FOREIGN KEY (n) REFERENCES t (id);\nALTER TABLE a ALTER COLUMN n SET NOT NULL;\nALTER TABLE a ALTER COLUMN n TYPE bigint;\nALTER TABLE a RENAME COLUMN n TO m;\nALTER TABLE a RENAME TO b;')).toEqual(
      ['1 warn key-checks', '2 warn required-column', '3 warn change-type', '4 warn rename', '5 warn rename'])
    expect(found('ALTER TABLE a MODIFY COLUMN n bigint;\nALTER TABLE a CHANGE n m int;\nRENAME TABLE a TO b;\nCREATE INDEX i ON a (n);', 'mysql')).toEqual(['1 warn change-type', '2 warn change-type', '2 warn rename', '3 warn rename'])
    expect(found("ALTER TABLE a ALTER COLUMN n bigint NOT NULL;\nEXEC sp_rename 'a.n', 'm', 'COLUMN';\nCREATE INDEX i ON a (n);\nCREATE INDEX j ON a (n) WITH (ONLINE = ON);", 'mssql')).toEqual(['1 warn change-type', '2 warn rename', '3 warn index-locks'])
    expect(found('ALTER TABLE a ADD CONSTRAINT u UNIQUE (n)', 'mysql')).toEqual(['1 warn unique'])
  })
  it('leaves alone what a comment allows', () => {
    expect(found('-- storelight: allow drop-table\n-- The old one, empty since March.\nDROP TABLE old;\nDROP TABLE other;\n\n-- storelight: allow drop-column\nALTER TABLE a\n  ADD x int,\n  DROP COLUMN y;')).toEqual(['4 stop drop-table'])
    expect(found('DROP TABLE old; -- storelight: allow truncate, drop-table\nDELETE FROM a;')).toEqual(['2 stop no-where'])
    expect(found('-- storelight: allow all\nDROP TABLE old;\nDELETE FROM a;')).toEqual([])
  })
  it('guesses the kind of database from its own words', () => {
    expect([guessEngine('CREATE TABLE `a` (id int AUTO_INCREMENT)'), guessEngine('CREATE TABLE [dbo].[a] (x NVARCHAR(4))\nGO'), guessEngine('CREATE TABLE a (x VARCHAR2(4))'), guessEngine('PRAGMA foreign_keys = ON'), guessEngine('CREATE TABLE a (x text)')])
      .toEqual(['mysql', 'mssql', 'oracle', 'sqlite', 'postgres'])
  })
  it('writes it up for a pull request', () => {
    const files = [{ path: 'db/1.sql', engine: 'postgres' as const, findings: checkChange('DROP TABLE a;\nCREATE INDEX i ON b (x);', 'postgres') }, { path: 'db/2.sql', engine: 'postgres' as const, findings: [] }]
    const text = changeReport(files)
    expect(text).toContain('1 change can lose data or stop the app, and 1 other can hold a table up or fail on the data that is there.')
    expect(text).toContain('### db/1.sql\n\n- ⛔ **Line 1: Drops the table a.**')
    expect(text).not.toContain('db/2.sql')
    expect(changeReport([files[1]!])).toContain('Looked at 1 file and found nothing to worry about.')
  })
})
