import { fork } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { Workspace } from '../../src/core/workspace'
import { createTableSql } from '../../src/shared/ddl'
import { TableGuess } from '../../src/shared/guess'
import { callScript, dropSql, editScript, newScript, type WrittenKind } from '../../src/shared/routines'
import type { Cell, ConnectionProfile, DbObject, ObjectKind, ResultSet } from '../../src/shared/types'

setSqliteProcess(() => {
  const child = fork(join(import.meta.dirname, '../../src/core/sqliteHost.ts'), { silent: true })
  return {
    send: (m) => void child.send(m), onMessage: (l) => void child.on('message', (m) => l(m as HostReply)),
    onExit: (l) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
})

const servers = [
  { name: 'MySQL', engine: 'mysql', port: 33061 }, { name: 'MariaDB', engine: 'mysql', port: 33062 },
  { name: 'PostgreSQL', engine: 'postgres', port: 54321 }, { name: 'SQLite', engine: 'sqlite', port: 0 },
] as const

describe.each(servers)('$name', ({ engine, port }) => {
  const schema = engine === 'sqlite' ? 'main' : 'written'
  const database = engine === 'mysql' ? 'written' : ''
  const my = engine === 'mysql'
  let folder: string
  let ws: Workspace
  const report = (sql: string, tab = 't') => ws.run(tab, `${engine === 'postgres' ? 'SET search_path TO written;\n' : ''}${sql}`, { database, maxRows: 100, manualCommit: false })
  const sets = async (sql: string): Promise<ResultSet[]> => {
    const outcomes = (await report(sql)).outcomes
    const failed = outcomes.find((o) => o.error)
    if (failed) throw new Error(`${failed.error!.message}\n${failed.sql}`)
    return outcomes.flatMap((o) => o.results)
  }
  const rows = async (sql: string): Promise<Cell[][]> => (await sets(sql)).findLast((r) => r.columns.length)?.rows ?? []
  const objects = (): Promise<DbObject[]> => ws.catalog(database, (s) => s.listObjects(schema))
  const find = async (name: string, kind: ObjectKind): Promise<DbObject> => {
    const found = (await objects()).find((o) => o.name === name && o.kind === kind)
    if (!found) throw new Error(`No ${kind} ${name}`)
    return found
  }
  const edit = async (name: string, kind: ObjectKind, from: string, to: string): Promise<string> => {
    const object = await find(name, kind)
    const script = editScript(engine, schema, object, await ws.catalog(database, (s) => s.definition(schema, object)))
    expect(script).toContain(from)
    return script.replace(from, to)
  }
  const source = async (sql: string) => ws.resultSource(database, sql, (await sets(sql)).findLast((r) => r.columns.length)!.columns)

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), 'storelight-written-'))
    const file = join(folder, 'a.db')
    await writeFile(file, '')
    const profile: ConnectionProfile = {
      id: 'x', name: 'x', engine, host: '127.0.0.1', port, user: my ? 'root' : 'postgres', database: engine === 'postgres' ? 'shop' : '', file, environment: 'development', readOnly: false,
      tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
    }
    ws = new Workspace(profile, { password: 'testpw' })
    const made = my ? 'DROP DATABASE IF EXISTS written; CREATE DATABASE written; USE written;' : engine === 'postgres' ? 'DROP SCHEMA IF EXISTS written CASCADE; CREATE SCHEMA written; SET search_path TO written;' : ''
    const first = await ws.run('seed', `${made}
      CREATE TABLE some_table (id ${engine === 'sqlite' ? 'integer' : 'bigint'} PRIMARY KEY, some_column varchar(50), extra varchar(50));
      CREATE TABLE nokey (a int);
      INSERT INTO some_table VALUES (1, 'one', NULL), (2, 'two', 'x');
      CREATE VIEW short AS SELECT id, some_column FROM some_table WHERE id < 2;`, { database: '', maxRows: 10, manualCommit: false })
    expect(first.outcomes.find((o) => o.error)?.error).toBeUndefined()
  })
  afterAll(async () => { await ws?.close(); await rm(folder, { recursive: true, force: true }) })

  it('knows which query results are rows of one table', async () => {
    const good = await source('SELECT some_column AS label, id, id + 1 AS next FROM some_table AS t WHERE id > 0 ORDER BY id LIMIT 5')
    expect(good).toMatchObject({ columns: ['some_column', 'id', null], detail: { name: 'some_table', schema, rowKey: ['id'] } })
    expect(await source('SELECT * FROM some_table')).toMatchObject({ columns: ['id', 'some_column', 'extra'] })
    const why = async (sql: string): Promise<string> => { const s = await source(sql); return 'why' in s ? s.why : 'can be edited' }
    expect(await why('SELECT some_column FROM some_table')).toBe('Add id to the query to edit its rows')
    expect(await why('SELECT * FROM nokey')).toMatch(/no primary key/)
    expect(await why('SELECT * FROM short')).toMatch(/Views/)
    expect(await why('SELECT count(*) FROM some_table')).toMatch(/straight from a table/)
    for (const sql of [
      'SELECT a.id, b.some_column FROM some_table a JOIN some_table b ON a.id < b.id', 'SELECT a.id, b.some_column FROM some_table a, some_table b',
      'SELECT id FROM some_table UNION SELECT id FROM some_table', 'SELECT DISTINCT id FROM some_table', 'SELECT id FROM (SELECT * FROM some_table) x',
      'SELECT id, (SELECT max(some_column) FROM some_table) m FROM some_table',
    ]) expect(await why(sql), sql).toMatch(/plain query/)
  })

  it('runs every template as it is, except for the names', async () => {
    const kinds: WrittenKind[] = engine === 'sqlite' ? ['trigger'] : ['function', 'procedure', 'trigger', ...(my ? ['event' as const] : [])]
    for (const kind of kinds) await sets(newScript(engine, schema, kind))
    await sets(newScript(engine, schema, 'view').replace('some_column > 0', 'id > 0'))
    const names = (await objects()).filter((o) => o.name.startsWith('new_')).map((o) => `${o.kind} ${o.name}${o.table ? ` on ${o.table}` : ''}`)
    expect(names).toEqual(expect.arrayContaining([...kinds.map((k) => `${k} new_${k}${k === 'trigger' ? ' on some_table' : ''}`), 'view new_view']))
    await sets("INSERT INTO some_table (id, some_column) VALUES (3, '  three  ')")
    expect(await rows('SELECT some_column FROM some_table WHERE id = 3')).toEqual([['three']])
  })

  it('replaces views and triggers through their scripts', async () => {
    await sets(await edit('short', 'view', '< 2', '< 3'))
    expect(await rows('SELECT count(*) FROM short')).toEqual([['2']])
    const before = await find('new_trigger', 'trigger')
    if (my) await sets(await edit('new_trigger', 'trigger', 'TRIM(', 'UPPER('))
    else if (engine === 'sqlite') await sets(await edit('new_trigger', 'trigger', 'trim(', 'upper('))
    else await sets(await edit('new_trigger', 'trigger', 'BEFORE INSERT', 'BEFORE INSERT OR UPDATE'))
    if (engine === 'postgres') expect(await ws.catalog(database, (s) => s.definition(schema, before))).toContain('INSERT OR UPDATE')
    if (my) {
      await sets(await edit('new_event', 'event', 'INTERVAL 90 DAY', 'INTERVAL 30 DAY'))
      expect(await ws.catalog(database, (s) => s.definition(schema, { name: 'new_event', kind: 'event' }))).toContain('INTERVAL 30 DAY')
    }
    if (engine !== 'postgres') {
      await sets("INSERT INTO some_table (id, some_column) VALUES (4, 'four')")
      expect(await rows('SELECT some_column FROM some_table WHERE id = 4')).toEqual([['FOUR']])
    }
  })

  if (engine !== 'mysql') {
    it('keeps the old version when the new one is wrong', async () => {
      const script = await edit('new_trigger', 'trigger', 'some_table', 'no_such_table')
      expect((await report(script)).outcomes.some((o) => o.error)).toBe(true)
      await ws.run('t', 'ROLLBACK', { database, maxRows: 1, manualCommit: false })
      expect((await find('new_trigger', 'trigger')).table).toBe('some_table')
    })
  }

  if (engine !== 'sqlite') {
    it('edits and runs routines', async () => {
      await sets(await edit('new_function', 'function', '* 2', '* 3'))
      const call = callScript(engine, schema, await find('new_function', 'function'))
      expect(call).toContain(':amount')
      expect(Number((await rows(call.replace(/:amount/, '7')))[0]![0])).toBe(21)
      const procedure = await find('new_procedure', 'procedure')
      const run = callScript(engine, schema, procedure)
      expect(run).toBe(my ? 'CALL `written`.`new_procedure`(:some_id);\n' : 'CALL "written"."new_procedure"(:some_id::bigint);\n')
      await sets(run.replace(':some_id', '1'))
      await sets(my
        ? 'DELIMITER //\nCREATE PROCEDURE outs(IN a DECIMAL(10,2), OUT b INT, INOUT c INT) BEGIN SET b = a + 1; END//\nDELIMITER ;'
        : "CREATE PROCEDURE outs(a numeric(10,2), OUT b int) LANGUAGE plpgsql AS 'BEGIN b := a + 1; END'; CREATE FUNCTION bare(int, text DEFAULT 'a,b') RETURNS int LANGUAGE sql AS 'SELECT $1'")
      const outs = callScript(engine, schema, await find('outs', 'procedure'))
      expect(await rows(outs.replace(/:a\b/, '4'))).toEqual([my ? ['5', null] : ['5']])
      if (!my) expect(await rows(callScript(engine, schema, await find('bare', 'function')).replace(':arg1', '6').replace(':arg2', "'z'"))).toEqual([['6']])
    })
  }

  it('makes a table for any file, and keeps every value', async () => {
    const names = ['code', 'price', 'day', 'at', 'ok', 'doc', 'word']
    const rows = [['007', '12.50', '2026-02-28', '2026-02-28 13:45:30', 'true', '{"a": [1]}', "it's é🙂"], ['8', '3', null, '2026-03-01', 'false', '[]', null]]
    const guess = new TableGuess(names, engine)
    guess.add(rows)
    await ws.applySchema(database, createTableSql(schema, guess.draft('from_file'), engine))
    const detail = await ws.catalog(database, (s) => s.describeTable(schema, 'from_file'))
    expect(detail.rowKey).toEqual(['id'])
    const ready = rows.map((r) => r.map((v, i) => (guess.booleans[i] && v ? (v === 'true' ? '1' : '0') : v)))
    expect(await ws.importRows(database, detail, names, (async function* () { yield ready })(), new AbortController().signal, () => {})).toBe(2)
    const back = await sets('SELECT code, price, day, at, ok, doc, word FROM from_file ORDER BY id')
    const [first, second] = back.findLast((r) => r.columns.length)!.rows
    expect(first![0]).toBe('007')
    expect(Number(first![1])).toBe(12.5)
    expect(first![2]).toBe('2026-02-28')
    expect(first![3]).toBe('2026-02-28 13:45:30')
    expect(['1', 'true', 't']).toContain(first![4])
    expect(first![6]).toBe("it's é🙂")
    expect([second![2], second![6]]).toEqual([null, null])
    expect(Number(second![1])).toBe(3)
  })

  it('drops each kind', async () => {
    const mine = (await objects()).filter((o) => o.name.startsWith('new_') && !(engine === 'postgres' && o.name === 'new_trigger_function'))
    for (const o of mine) await sets(dropSql(engine, schema, o))
    expect((await objects()).filter((o) => o.name.startsWith('new_')).map((o) => o.name)).toEqual(engine === 'postgres' ? ['new_trigger_function'] : [])
  })
})
