import { fork } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { compareRows } from '../../src/core/compareRows'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { Workspace } from '../../src/core/workspace'
import { rowsScript, type RowsReport, type RowStatus } from '../../src/shared/compareRows'
import type { Cell, ConnectionProfile, Engine } from '../../src/shared/types'

setSqliteProcess(() => {
  const child = fork(join(import.meta.dirname, '../../src/core/sqliteHost.ts'), { silent: true })
  return {
    send: (m) => void child.send(m), onMessage: (l) => void child.on('message', (m) => l(m as HostReply)),
    onExit: (l) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
})

const TABLE: Record<Exclude<Engine, 'mongodb' | 'redis' | 'elastic' | 'cassandra' | 'dynamo' | 'clickhouse' | 'duckdb' | 'oracle' | 'bigquery' | 'snowflake' | 'trino' | 'influx' | 'couch' | 'neo4j' | 'firestore' | 'qdrant' | 'kafka' | 'spanner' | 'redshift' | 'databricks' | 'hana' | 'db2' | 'cosmos'>, string> = {
  mysql: "a varchar(20) NOT NULL, b int NOT NULL, big bigint unsigned, d decimal(30,10), f double, t text, j json, bin blob, at timestamp(6) NULL, day date, bits bit(9), g geometry, twice int AS (b * 2), PRIMARY KEY (a, b)",
  postgres: 'a varchar(20) NOT NULL, b int NOT NULL, big numeric, d numeric(30,10), f float8, t text, j jsonb, bin bytea, at timestamptz, day date, bits text[], g uuid, twice int GENERATED ALWAYS AS (b * 2) STORED, PRIMARY KEY (a, b)',
  mssql: 'a nvarchar(20) NOT NULL, b int NOT NULL, big bigint, d decimal(30,10), f float, t nvarchar(max), j xml, bin varbinary(max), at datetimeoffset(7), day date, bits uniqueidentifier, g geography, twice AS b * 2, v rowversion, PRIMARY KEY (a, b)',
  sqlite: 'a text NOT NULL, b integer NOT NULL, big integer, d numeric, f real, t text, j text, bin blob, at text, day text, bits text, g blob, twice integer AS (b * 2), PRIMARY KEY (a, b)',
}
const FULL: Record<Exclude<Engine, 'mongodb' | 'redis' | 'elastic' | 'cassandra' | 'dynamo' | 'clickhouse' | 'duckdb' | 'oracle' | 'bigquery' | 'snowflake' | 'trino' | 'influx' | 'couch' | 'neo4j' | 'firestore' | 'qdrant' | 'kafka' | 'spanner' | 'redshift' | 'databricks' | 'hana' | 'db2' | 'cosmos'>, string> = {
  mysql: `18446744073709551615, 12345678901234567890.0123456789, 0.1, 'it''s; \\\\ --\n🎉', '{"a": [1, null]}', x'00ff10', '2024-05-06 07:08:09.123456', '2024-02-29', b'100000001', ST_GeomFromText('POINT(1.5 2)')`,
  postgres: `123456789012345678901234567890.5, 12345678901234567890.0123456789, 0.1, E'it''s; \\\\ --\\n🎉', '{"a": [1, null]}', '\\x00ff10', '2024-05-06 07:08:09.123456+05:30', '2024-02-29', ARRAY['x"y', NULL], '5b0c0f5e-0000-4000-8000-000000000001'`,
  mssql: `9223372036854775807, 12345678901234567890.0123456789, 0.1, N'it''s; \\\n🎉', N'<a b="1">x</a>', 0x00ff10, '2024-05-06T07:08:09.1234567+05:30', '2024-02-29', '5b0c0f5e-0000-4000-8000-000000000001', geography::Point(1.5, 2, 4326)`,
  sqlite: `9223372036854775807, 1.5, 0.1, 'it''s; \\ --\n🎉', '{}', x'00ff10', '2024', '2024-02-29', NULL, x'01'`,
}
const NAMES = 'a, b, big, d, f, t, j, bin, at, day, bits, g'
const EMPTY = `${'NULL, '.repeat(9)}NULL`

describe.each([['MySQL', 'mysql', 33061], ['MariaDB', 'mysql', 33062], ['PostgreSQL', 'postgres', 54321], ['SQL Server', 'mssql', 14331], ['SQLite', 'sqlite', 0]] as const)('comparing rows on %s', (_name, engine, port) => {
  let folder = ''
  const profile = (side: string): ConnectionProfile => ({
    id: side, name: 'test', engine, host: '127.0.0.1', port, user: { mysql: 'root', postgres: 'postgres', mssql: 'sa', sqlite: '' }[engine], database: { mysql: '', postgres: 'shop', mssql: 'master', sqlite: '' }[engine], environment: 'development', readOnly: false,
    ...(engine === 'sqlite' ? { file: join(folder, `${side}.sqlite`) } : {}),
    tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 15_000, statementTimeoutMs: 0,
  })
  const spaces: Record<string, Workspace> = {}
  const schema = (side: string): string => (engine === 'sqlite' ? 'main' : engine === 'mssql' ? 'dbo' : `rows_${side}`)
  const database = (side: string): string => (engine === 'mssql' ? `rows_${side}` : '')
  const run = async (side: string, script: string, where = database(side)): Promise<Cell[][]> => {
    const { outcomes } = await spaces[side]!.run('t', script, { database: where, maxRows: 100, manualCommit: false })
    const failed = outcomes.find((o) => o.error)
    if (failed) throw new Error(`${failed.error!.message}\n${failed.sql.slice(0, 500)}`)
    return outcomes.at(-1)?.results.at(-1)?.rows ?? []
  }
  const enter = (side: string): string => (engine === 'mysql' ? `USE rows_${side};\n` : engine === 'postgres' ? `SET search_path TO rows_${side};\n` : '')
  const drop = (side: string): string | null => ({ mysql: `DROP DATABASE IF EXISTS rows_${side}`, postgres: `DROP SCHEMA IF EXISTS rows_${side} CASCADE`, mssql: `IF DB_ID('rows_${side}') IS NOT NULL BEGIN ALTER DATABASE rows_${side} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE rows_${side} END`, sqlite: null })[engine]
  const compare = (table = 't', ignore: string[] = []): Promise<RowsReport> => compareRows(
    { workspace: spaces.a!, database: database('a'), schema: schema('a'), table }, { workspace: spaces.b!, database: database('b'), schema: schema('b'), table }, ignore, new AbortController().signal, () => {},
  )
  const all = new Set<RowStatus>(['missing', 'different', 'extra'])

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), 'rows-'))
    for (const side of ['a', 'b']) {
      if (engine === 'sqlite') await writeFile(profile(side).file!, '')
      spaces[side] = new Workspace(profile(side), { password: engine === 'mssql' ? 'Test-pw-1' : 'testpw' })
      if (engine !== 'sqlite') await run(side, `${drop(side)};\nCREATE ${engine === 'postgres' ? 'SCHEMA' : 'DATABASE'} rows_${side}`, '')
      await run(side, `${enter(side)}CREATE TABLE t (${TABLE[engine]});
        CREATE TABLE n (id ${{ mysql: 'int AUTO_INCREMENT PRIMARY KEY', postgres: 'int GENERATED ALWAYS AS IDENTITY PRIMARY KEY', mssql: 'int IDENTITY PRIMARY KEY', sqlite: 'integer PRIMARY KEY' }[engine]}, name varchar(20) UNIQUE${side === 'a' ? ', here int' : ', there int, note varchar(9)'});
        CREATE TABLE bare (x int)`)
    }
    const rows = (list: string[]): string => list.map((v) => `INSERT INTO t (${NAMES}) VALUES (${v})`).join(';\n')
    await run('a', `${enter('a')}${rows([`'full', 1, ${FULL[engine]}`, `'full', 2, ${FULL[engine]}`, `'same', 1, ${FULL[engine]}`, `'to null', 1, ${EMPTY}`, `'nulls', 1, ${EMPTY}`, `'from null', 1, ${FULL[engine]}`])}`)
    await run('b', `${enter('b')}${rows([`'same', 1, ${FULL[engine]}`, `'to null', 1, ${FULL[engine]}`, `'nulls', 1, ${EMPTY}`, `'from null', 1, ${EMPTY}`, `'gone; ''', 7, ${EMPTY}`])}`)
    await run('a', `${enter('a')}INSERT INTO n (name) VALUES ('one'), ('two'), ('three'), ('four')`)
    await run('b', `${enter('b')}INSERT INTO n (name, note) VALUES ('one', 'x'), ('three', 'y')`)
  }, 60_000)
  afterAll(async () => {
    for (const side of ['a', 'b']) { await spaces[side]!.closeSlot('t'); if (drop(side)) await run(side, drop(side)!, '').catch(() => {}); await spaces[side]!.close() }
    await rm(folder, { recursive: true, force: true })
  }, 60_000)

  it('finds what differs, and writes SQL that makes them alike', async () => {
    const report = await compare()
    expect(report.counts).toEqual({ same: 2, missing: 2, different: 2, extra: 1 })
    expect(report.notes).toEqual([])
    expect(report.columns).not.toContain('twice')
    expect(report.rows).toHaveLength(5)
    await run('b', `${enter('b')}${rowsScript(report, new Set<RowStatus>(['missing', 'different']), engine)}`)
    expect((await compare()).counts).toEqual({ same: 6, missing: 0, different: 0, extra: 1 })
    await run('b', `${enter('b')}${rowsScript(await compare(), all, engine)}`)
    const after = await compare()
    expect([after.counts, after.rows]).toEqual([{ same: 6, missing: 0, different: 0, extra: 0 }, []])
  }, 30_000)

  it('keeps numbers, leaves out other columns, and rolls back when a part fails', async () => {
    const report = await compare('n')
    expect(report.notes).toHaveLength(3)
    expect(report.counts).toEqual({ same: 1, missing: 2, different: 1, extra: 0 })
    expect((await compare('n', ['name'])).counts).toEqual({ same: 2, missing: 2, different: 0, extra: 0 })
    await run('b', `${enter('b')}${rowsScript(report, all, engine)}`)
    expect((await compare('n')).counts.same).toBe(4)
    await run('b', `${enter('b')}INSERT INTO n (name) VALUES ('next')`)
    expect((await run('b', `${enter('b')}SELECT id, note FROM n WHERE name IN ('next', 'one') ORDER BY id`)).map((r) => r.map(String))).toEqual([['1', 'x'], ['5', 'null']])
    await expect(compare('bare')).rejects.toThrow(/no primary key/)
  }, 30_000)
})
