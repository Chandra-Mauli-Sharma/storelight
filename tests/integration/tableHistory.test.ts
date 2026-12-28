import { fork } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { Workspace } from '../../src/core/workspace'
import { changesSql, forgetSql, HISTORY_TABLE, historyState, keepSql, lookSql, putBack, readChange, renewSql, stopSql, touched, type HistoryEngine, type KeptChange } from '../../src/shared/tableHistory'
import type { ConnectionProfile, TableDetail } from '../../src/shared/types'

setSqliteProcess((() => {
  const child = fork(join(import.meta.dirname, '../../src/core/sqliteHost.ts'), { silent: true })
  return { send: (m: unknown) => void child.send(m as object), onMessage: (l: (m: HostReply) => void) => void child.on('message', (m) => l(m as HostReply)), onExit: (l: () => void) => void child.on('exit', l), kill: () => void child.kill() }
}) as never)

/** Values that are easily spoiled on the way into text and back. */
const SERVERS: { name: string; engine: HistoryEngine; port: number; user: string; password: string; database: string; at: string; schema: string; columns: string; values: string }[] = [
  ...[['MySQL', 33061], ['MariaDB', 33062]].map(([name, port]) => ({
    name: name as string, engine: 'mysql' as const, port: port as number, user: 'root', password: 'testpw', database: '', at: 'history_a', schema: 'history_a',
    columns: 'body text, amount decimal(20,4), ratio float, exact double, made timestamp(3) NULL, day date, flags bit(5), code binary(3), doc json, photo blob', values: `'it''s "a" \\\\ पुणे\\nnew', 12345678901234.5678, 0.1, 0.1234567890123456, '2026-03-01 10:20:30.125', '2026-02-28', b'10110', 0x00ff10, '{"a": [1, "x"]}', 0x0102`,
  })),
  { name: 'PostgreSQL', engine: 'postgres', port: 54321, user: 'postgres', password: 'testpw', database: 'shop', at: 'shop', schema: 'public', columns: 'body text, amount numeric, ratio real, exact double precision, made timestamptz, day date, flags boolean, code uuid, doc jsonb, tags text[], photo bytea', values: `E'it''s "a" \\\\ पुणे\\nnew', 12345678901234567890.123456789, 0.1, 0.1234567890123456, '2026-03-01 10:20:30.123456+02', '2026-02-28', true, 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '{"a": [1, "x"]}', ARRAY['a,b', 'c "d"', NULL], '\\x0102'` },
  { name: 'SQL Server', engine: 'mssql', port: 14331, user: 'sa', password: 'Test-pw-1', database: '', at: 'history_a', schema: 'dbo', columns: 'body nvarchar(max), amount decimal(28,8), ratio real, exact float, made datetime2(7), day date, flags bit, code varbinary(8), doc uniqueidentifier, cash money, zoned datetimeoffset, photo varbinary(max)', values: `N'it''s "a" \\ पुणे' + NCHAR(10) + N'new', 12345678901234.56780001, 0.1, 0.1234567890123456, '2026-03-01T10:20:30.1234567', '2026-02-28', 1, 0x00ff10, 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', 12.3456, '2026-03-01T10:20:30.1234567+05:30', 0x0102` },
  { name: 'SQLite', engine: 'sqlite', port: 1, user: '', password: '', database: '', at: '', schema: 'main', columns: 'body text, amount numeric, ratio real, exact real, made text, code integer', values: `'it''s "a" \\ पुणे' || char(10) || 'new', 12.5, 0.1, 0.1234567890123456, '2026-03-01', 9007199254740993` },
]
let folder: string
beforeAll(async () => { folder = await mkdtemp(join(tmpdir(), 'storelight-history-')) })
afterAll(() => rm(folder, { recursive: true, force: true }))

describe.each(SERVERS)('the history of a table on $name', ({ name, engine, at, schema, port, user, password, database, columns, values }) => {
  let w: Workspace
  let detail: TableDetail
  const table = `it's a history`
  const quoted = engine === 'mysql' ? `\`${table}\`` : engine === 'mssql' ? `[${table}]` : `"${table}"`
  const run = async (sql: string, where = at): Promise<(string | null)[][]> => {
    const report = await w.run('t', sql, { database: where, maxRows: 5000, manualCommit: false })
    const failed = report.outcomes.find((o) => o.error)
    if (failed) throw new Error(`${failed.error!.message}\n${sql}`)
    return (report.outcomes.at(-1)?.results.at(-1)?.rows ?? []) as (string | null)[][]
  }
  const state = async (): Promise<string> => historyState(await run(lookSql(schema, table, engine)), detail, engine)
  const changes = async (filter = {}): Promise<KeptChange[]> => (await run(changesSql(detail, filter, engine))).map(readChange)
  const back = async (change: KeptChange): Promise<void> => {
    const put = putBack(change, detail, engine)
    if ('problem' in put) throw new Error(put.problem)
    expect(await w.applyChanges('t', at, [put.change], detail)).toBe(1)
  }
  const clean = async (): Promise<void> => {
    for (const t of [quoted, HISTORY_TABLE]) await run(`DROP TABLE IF EXISTS ${t}`).catch(() => {})
    if (engine === 'postgres') for (const sql of stopSql(schema, table, engine).slice(2)) await run(sql)
  }
  beforeAll(async () => {
    const file = join(folder, 'a.sqlite')
    if (engine === 'sqlite') await writeFile(file, '')
    w = new Workspace({
      id: name, name, engine, host: '127.0.0.1', port, user, database, file, environment: 'development', readOnly: false, tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' },
      ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 60_000,
    } satisfies ConnectionProfile, { password })
    if (engine === 'mysql') await run('CREATE DATABASE IF NOT EXISTS history_a', '')
    if (engine === 'mssql') await run(`IF DB_ID('history_a') IS NULL CREATE DATABASE history_a`, '')
    await clean()
    await run(`CREATE TABLE ${quoted} (id int NOT NULL, part varchar(20) NOT NULL, ${columns}, PRIMARY KEY (id, part))`)
    detail = await w.describe(at, schema, table)
  }, 60_000)
  afterAll(async () => { await clean().catch(() => {}); if (engine === 'mysql') await run('DROP DATABASE history_a', '').catch(() => {}); await w?.close() }, 30_000)

  it('keeps each change, who made it, and what was there before', async () => {
    expect(await state()).toBe('off')
    await w.applySchema(at, keepSql(detail, engine))
    expect(await state()).toBe('on')
    await run(`INSERT INTO ${quoted} VALUES (1, 'a', ${values}), (2, 'b', ${values})`)
    await run(`UPDATE ${quoted} SET body = 'second' WHERE id = 1`)
    await run(`UPDATE ${quoted} SET body = body`)
    await run(`DELETE FROM ${quoted} WHERE id = 2`)
    const all = await changes()
    expect(all.map((c) => `${c.what} ${c.key}`).sort()).toEqual(['delete 2|b', 'insert 1|a', 'insert 2|b', 'update 1|a'])
    expect(touched(all.find((c) => c.what === 'update')!, [])).toMatchObject([{ column: 'body', to: 'second' }])
    expect(touched(all.find((c) => c.what === 'update')!, [])[0]!.from).toBe('it\'s "a" \\ पुणे\nnew')
    if (engine !== 'sqlite') expect(all[0]!.who).toContain(user)
    expect(Math.abs(Date.parse(all[0]!.at) - Date.now())).toBeLessThan(60_000)
    expect(await changes({ key: { id: '2', part: 'b' } })).toHaveLength(2)
    expect((await changes({ what: 'delete' })).map((c) => c.key)).toEqual(['2|b'])
  }, 30_000)

  it('puts a deleted row and an old value back exactly', async () => {
    const compared = detail.columns.map((c) => c.name).filter((c) => c !== 'photo' && c !== 'id' && c !== 'part').map((c) => (engine === 'postgres' ? `${c}::text` : c)).join(', ')
    const row = async (id: number): Promise<(string | null)[] | undefined> => (await run(`SELECT ${compared} FROM ${quoted} WHERE id = ${id}`))[0]
    await run(`INSERT INTO ${quoted} VALUES (3, 'c', ${values})`)
    const wanted = await row(3)
    await back((await changes({ what: 'delete' }))[0]!)
    expect(await row(2)).toEqual(wanted)
    await back((await changes({ what: 'update' })).find((c) => touched(c, []).length)!)
    expect(await row(1)).toEqual(wanted)
    // What was changed again since then is not overwritten.
    const first = (await changes({ key: { id: '1', part: 'a' } })).find((c) => c.what === 'update' && c.after?.['body'] === 'second')!
    const put = putBack(first, detail, engine)
    if ('problem' in put) throw new Error(put.problem)
    await expect(w.applyChanges('t', at, [put.change], detail)).rejects.toThrow()
    // An added row is taken out.
    await back((await changes({ key: { id: '3', part: 'c' } })).find((c) => c.what === 'insert')!)
    expect(await row(3)).toBeUndefined()
  }, 30_000)

  it('says when the columns changed, and goes on after a renewal', async () => {
    await run(`ALTER TABLE ${quoted} ADD ${engine === 'mssql' ? '' : 'COLUMN '}extra int`)
    detail = await w.describe(at, schema, table)
    expect(await state()).toBe(engine === 'postgres' ? 'on' : 'old')
    await w.applySchema(at, keepSql(detail, engine))
    expect(await state()).toBe('on')
    await run(`UPDATE ${quoted} SET extra = 7 WHERE id = 1`)
    expect(touched((await changes())[0]!, [])).toEqual([{ column: 'extra', from: null, to: '7' }])
  }, 30_000)

  it('goes along when the table is renamed', async () => {
    const other = engine === 'mysql' ? '`other`' : 'other'
    const rename = (from: string, to: string): string => (engine === 'mssql' ? `EXEC sp_rename '${from.replaceAll("'", "''")}', '${to.replaceAll("'", "''")}'` : `ALTER TABLE ${from} RENAME TO ${to}`)
    const kept = (await changes()).length
    await run(engine === 'mssql' ? rename(table, 'other') : rename(quoted, other))
    const found = await run(lookSql(schema, 'other', engine))
    const now = await w.describe(at, schema, 'other')
    expect(historyState(found, now, engine)).toBe('old')
    await w.applySchema(at, renewSql(now, engine, found.map((f) => f[0]!), table))
    expect(historyState(await run(lookSql(schema, 'other', engine)), now, engine)).toBe('on')
    await run(`UPDATE ${other} SET extra = 8 WHERE id = 1`)
    expect((await run(changesSql(now, {}, engine)))).toHaveLength(kept + 1)
    // And back again, for the tests after this one.
    await run(engine === 'mssql' ? rename('other', table) : rename(other, quoted))
    await w.applySchema(at, renewSql(detail, engine, (await run(lookSql(schema, table, engine))).map((f) => f[0]!), 'other'))
    expect(await state()).toBe('on')
    expect(await changes()).toHaveLength(kept + 1)
  }, 30_000)

  it.runIf(engine === 'postgres')('lets accounts write that may not read the history', async () => {
    await run(`DROP ROLE IF EXISTS history_writer; CREATE ROLE history_writer; GRANT INSERT, SELECT ON ${quoted} TO history_writer`)
    await run(`BEGIN; SET LOCAL ROLE history_writer; INSERT INTO ${quoted} (id, part) VALUES (9, 'z'); COMMIT`)
    expect((await changes())[0]).toMatchObject({ what: 'insert', key: '9|z', who: 'postgres' })
    await expect(run(`BEGIN; SET LOCAL ROLE history_writer; SELECT * FROM ${HISTORY_TABLE}`)).rejects.toThrow(/permission denied/)
    await run('ROLLBACK')
    await run(`TRUNCATE ${quoted}; DROP OWNED BY history_writer; DROP ROLE history_writer`)
    expect((await changes())[0]!.what).toBe('empty')
  }, 30_000)

  it('stops, and deletes what it kept', async () => {
    await run(forgetSql(schema, table, engine, 30))
    expect((await changes()).length).toBeGreaterThan(3)
    await w.applySchema(at, stopSql(schema, table, engine))
    expect(await state()).toBe('off')
    const before = (await changes()).length
    await run(`INSERT INTO ${quoted} (id, part) VALUES (20, 'q')`)
    expect(await changes()).toHaveLength(before)
    await run(forgetSql(schema, table, engine, null))
    expect(await changes()).toEqual([])
  }, 30_000)
})
