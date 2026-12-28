import { describe, expect, it } from 'vitest'
import { inOrder, isWhole, newFile, nextName, ranBefore, readMigrations, splitWays, statementsOf, titleOf, versionOf, withHistory, type MigrationRun } from '../../src/shared/migrations'

const read = (files: Record<string, string>) => readMigrations(new Map(Object.entries(files)), (t) => `#${t}`)
const run = (name: string, checksum: string, state: MigrationRun['state'] = 'done'): MigrationRun => ({ name, checksum, at: '2026-01-01', by: 'asha', ms: 1, state, note: '' })

describe('migration files', () => {
  it('puts them in order, however they are numbered', () => {
    expect(['10_b.sql', '2_a.sql', '001_x.sql'].sort(inOrder)).toEqual(['001_x.sql', '2_a.sql', '10_b.sql'])
    expect(['V1.10__c.sql', 'V1.2__b.sql', 'V1__a.sql', 'V2__d.sql'].sort(inOrder)).toEqual(['V1__a.sql', 'V1.2__b.sql', 'V1.10__c.sql', 'V2__d.sql'])
    expect(['20260131093000_a', '20250101000000_b'].sort(inOrder)).toEqual(['20250101000000_b', '20260131093000_a'])
    expect(['V1.2__add_users.sql', '001_2fa.sql', '20260131-add-city.up.sql', 'schema.sql'].map((n) => [versionOf(n), titleOf(n)])).toEqual([['1.2', 'add users'], ['001', '2fa'], ['20260131', 'add city'], ['', 'schema']])
  })

  it('reads the ways of the usual tools', () => {
    expect(splitWays('-- migrate:up\r\nCREATE TABLE a (b int);\r\n-- migrate:down\r\nDROP TABLE a;')).toEqual({ up: '-- migrate:up\nCREATE TABLE a (b int);', down: 'DROP TABLE a;' })
    expect(splitWays('-- +goose Up\nSELECT 1;\n-- +goose Down\nSELECT 2;').down).toBe('SELECT 2;')
    expect(splitWays(newFile('SELECT 1;'))).toEqual({ up: 'SELECT 1;', down: null })
    expect(read({ '2_b.sql': 'B', '1_a.up.sql': 'A', '1_a.down.sql': 'UN-A', 'schema.sql': 'no', 'V3__c.sql': 'C', 'U3__c.sql': 'UN-C', '20260101_p/migration.sql': 'P', 'README/migration.sql': 'no' }).map((f) => [f.name, f.up, f.down])).toEqual([
      ['1_a.up.sql', 'A', 'UN-A'], ['2_b.sql', 'B', null], ['V3__c.sql', 'C', 'UN-C'], ['20260101_p', 'P', null],
    ])
  })

  it('says what each file is to a database', () => {
    const files = read({ '1_a.sql': 'A', '2_b.sql': 'DROP TABLE x', '3_c.sql': 'C', '4_d.sql': 'D', '5_e.sql': 'E' })
    const all = withHistory(files, [run('1_a.sql', '#A'), run('3_c.sql', '#old'), run('4_d.sql', '#D', 'running'), run('0_z.sql', '#Z')], 'postgres')
    expect(all.map((m) => [m.name, m.state, m.late])).toEqual([['0_z.sql', 'gone', false], ['1_a.sql', 'done', false], ['2_b.sql', 'waiting', true], ['3_c.sql', 'changed', false], ['4_d.sql', 'failed', false], ['5_e.sql', 'waiting', false]])
    expect(all[2]!.findings.map((f) => f.rule)).toEqual(['drop-table'])
  })

  it('names a new file like the others', () => {
    const at = new Date('2026-01-31T09:30:05Z')
    const next = (...names: string[]) => nextName(names, 'Add  a city!', at)
    expect(next()).toEqual({ name: '20260131093005_add_a_city.sql', folder: false })
    expect(next('001_a.sql', '009_b.sql')).toEqual({ name: '010_add_a_city.sql', folder: false })
    expect(next('V1__a.sql', 'V2.5__b.sql')).toEqual({ name: 'V3__add_a_city.sql', folder: false })
    expect(next('20250101000000_a')).toEqual({ name: '20260131093005_add_a_city', folder: true })
    expect(next('1-a.up.sql')).toEqual({ name: '2-add_a_city.up.sql', folder: false })
    expect(nextName([], '../../x', at).name).toBe('20260131093005_x.sql')
  })

  it('knows what can be saved as a whole', () => {
    expect(isWhole('-- VACUUM\nCREATE TABLE a (b int); ALTER TABLE a ADD c int;', 'postgres')).toBe(true)
    for (const sql of ['CREATE INDEX CONCURRENTLY a ON b (c)', 'SELECT 1; VACUUM', '/* x */ BEGIN; SELECT 1; COMMIT', '-- storelight: no transaction\nSELECT 1', '-- migrate:up transaction:false\nSELECT 1', 'CREATE UNIQUE INDEX CONCURRENTLY a ON b (c)']) expect(isWhole(sql, 'postgres'), sql).toBe(false)
    expect(isWhole("CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN 1; END $$", 'postgres')).toBe(true)
    expect(isWhole('CREATE TABLE a (b int)', 'mysql')).toBe(false)
    expect(isWhole('PRAGMA foreign_keys = off; SELECT 1', 'sqlite')).toBe(false)
    expect(statementsOf('-- only words\n;SELECT 1; -- end', 'postgres')).toHaveLength(1)
  })

  it('takes over the history of another tool', () => {
    expect(ranBefore('flyway_schema_history', ['installed_rank', 'version', 'success'], [['1', '1', 't'], ['2', '1.2', 'true'], ['3', '2', 'f'], ['4', null, 't']], ['V1__a.sql', 'V1_2__b.sql', 'V2__c.sql'])).toEqual(['V1__a.sql', 'V1_2__b.sql'])
    expect(ranBefore('_prisma_migrations', ['migration_name', 'finished_at', 'rolled_back_at'], [['20260101_a', 'x', null], ['20260102_b', null, null]], ['20260101_a', '20260102_b'])).toEqual(['20260101_a'])
    expect(ranBefore('schema_migrations', ['version', 'dirty'], [['2', 'false']], ['1_a.up.sql', '000002_b.up.sql', '3_c.up.sql'])).toEqual(['1_a.up.sql', '000002_b.up.sql'])
    expect(ranBefore('schema_migrations', ['version'], [['20260101'], ['20260103']], ['20260101_a.sql', '20260102_b.sql', '20260103_c.sql'])).toEqual(['20260101_a.sql', '20260103_c.sql'])
    expect(ranBefore('goose_db_version', ['id', 'version_id', 'is_applied'], [['1', '0', 't'], ['2', '1', 't'], ['3', '2', 't'], ['4', '2', 'f']], ['00001_a.sql', '00002_b.sql'])).toEqual(['00001_a.sql'])
  })
})
