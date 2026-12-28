import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Debugging, readRoutine } from '../../src/core/debugger'
import { Workspace } from '../../src/core/workspace'
import type { DebugStart } from '../../src/shared/debug'
import type { ConnectionProfile } from '../../src/shared/types'

const at = (port: number, database: string, more: Partial<ConnectionProfile> = {}): ConnectionProfile => ({
  id: 'debug', name: 'test', engine: 'postgres', host: '127.0.0.1', port, user: 'postgres', database, environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 1000, ...more,
})
const DB = 'debug_test'
const SETUP = `CREATE SCHEMA "Odd one";
CREATE EXTENSION pldbgapi SCHEMA "Odd one";
CREATE TABLE seen (n int);
CREATE FUNCTION twice(n int) RETURNS int LANGUAGE plpgsql AS $$
DECLARE r int := n * 2;
BEGIN
  r := r + 1;
  RETURN r;
END $$;
CREATE FUNCTION total(a int, b text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE total int := 0;
BEGIN
  FOR i IN 1..3 LOOP
    total := total + twice(i);
  END LOOP;
  INSERT INTO seen VALUES (total);
  RAISE NOTICE 'total %', total;
  RETURN b || total;
END $$;
CREATE FUNCTION fails() RETURNS int LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1;
  RETURN 1 / 0;
END $$;
CREATE FUNCTION sleeps() RETURNS int LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_sleep(60);
  RETURN 1;
END $$;
CREATE PROCEDURE saves() LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO seen VALUES (7);
  COMMIT;
END $$;
CREATE FUNCTION tidy() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.n := NEW.n * 10;
  RETURN NEW;
END $$;
CREATE TABLE guarded (n int);
CREATE TRIGGER tidy BEFORE INSERT ON guarded FOR EACH ROW EXECUTE FUNCTION tidy();
CREATE FUNCTION plain() RETURNS int LANGUAGE sql AS 'SELECT 1';`

describe('going through a function of PostgreSQL', () => {
  const admin = new Workspace(at(54323, 'postgres'), { password: 'testpw' })
  const ws = new Workspace(at(54323, DB), { password: 'testpw' })
  const runs: Debugging[] = []
  const all = async (w: Workspace, database: string, script: string): Promise<unknown[][]> => {
    const { outcomes } = await w.run('t', script, { database, maxRows: 50, manualCommit: false })
    expect(outcomes.find((o) => o.error)?.error).toBeUndefined()
    return outcomes.at(-1)!.results[0]?.rows ?? []
  }
  const read = (name: string, signature = '') => ws.catalog(DB, (s) => readRoutine(s, 'public', { name, signature }))
  const begin = async (name: string, signature: string, call: string, more: Partial<DebugStart> = {}) => {
    const { oid } = await read(name, signature)
    const run = new Debugging(ws, DB, { oid, call, keep: false, lines: [], ...more })
    runs.push(run)
    return { run, oid, first: await run.start() }
  }
  const others = () => all(admin, 'postgres', `SELECT query FROM pg_stat_activity WHERE datname = '${DB}' AND state <> 'idle' AND query ~ 'total|sleeps|pldbg'`)

  beforeAll(async () => {
    await all(admin, 'postgres', `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
    await all(admin, 'postgres', `CREATE DATABASE ${DB}`)
    await all(ws, DB, SETUP)
  })
  afterAll(async () => {
    await Promise.all(runs.map((r) => r.end()))
    await ws.close()
    await all(admin, 'postgres', `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
    await admin.close()
  })

  it('steps over and into lines, shows the values, and takes back what was done', async () => {
    const { run, first } = await begin('total', 'a integer, b text', `SELECT * FROM total(5, 'z')`)
    expect(first.at!.frames).toEqual([{ oid: expect.any(String), name: 'total(integer,text)', line: 4, args: 'a=5, b=z' }])
    expect(first.at!.source.split('\n')[3]).toBe('  FOR i IN 1..3 LOOP')
    expect(first.at!.variables.slice(0, 3)).toEqual([
      { name: 'a', type: 'integer', value: '5', argument: true, constant: false, line: 0 }, { name: 'b', type: 'text', value: 'z', argument: true, constant: false, line: 0 },
      { name: 'total', type: 'integer', value: '0', argument: false, constant: false, line: 2 },
    ])
    expect((await run.step('over')).at!.frames[0]!.line).toBe(5)
    const inside = (await run.step('into')).at!
    expect(inside.frames.map((f) => [f.name, f.line])).toEqual([['twice(integer)', 4], ['total(integer,text)', 5]])
    expect(inside.source).toContain('r := r + 1')
    const outside = await run.lookAt(1)
    expect(outside.source).toContain('FOR i IN')
    expect(outside.variables.find((v) => v.name === 'i')!.value).toBe('1')
    // A step goes on from the innermost one, whichever was looked at.
    expect((await run.step('over')).at!.frames[0]).toMatchObject({ name: 'twice(integer)', line: 5 })
    const { end } = await run.step('continue')
    expect(end).toMatchObject({ result: { rows: [['z15']] }, error: null, notices: ['total 15'], kept: false, reached: true })
    await expect(run.step('over')).rejects.toThrow('has ended')
    expect(await all(ws, DB, 'SELECT * FROM seen')).toEqual([])
  })
  it('stops at marked lines, and gives variables other values', async () => {
    const { run, oid, first } = await begin('total', 'a integer, b text', `SELECT * FROM total(5, 'z')`, { lines: [5] })
    expect(first.at!.lines).toEqual([5])
    expect((await run.step('continue')).at!.variables.find((v) => v.name === 'i')!.value).toBe('1')
    expect((await run.step('continue')).at!.variables.find((v) => v.name === 'i')!.value).toBe('2')
    await run.mark(oid, 5, false)
    await run.mark(oid, 8, true)
    const changed = await run.change('total', 2, '50 * 2')
    expect(changed.variables.find((v) => v.name === 'total')!.value).toBe('100')
    await run.change('b', 0, `'it''s '`)
    await expect(run.change('total', 2, 'nothing')).rejects.toThrow()
    const last = await run.step('continue')
    expect(last.at!.frames[0]!.line).toBe(8)
    expect((await run.step('continue')).end!.result!.rows).toEqual([[`it's 112`]])
  })
  it('keeps the changes when asked, also of a procedure that commits', async () => {
    const { run } = await begin('saves', '', 'CALL saves()', { keep: true })
    await run.step('over')
    expect((await run.step('continue')).end).toMatchObject({ error: null, kept: true })
    expect(await all(ws, DB, 'SELECT * FROM seen')).toEqual([['7']])
    await all(ws, DB, 'TRUNCATE seen')
  })
  it('goes through the function of a trigger, with each row that reaches a marked line', async () => {
    expect((await read('tidy')).trigger).toBe(true)
    const { run, first } = await begin('tidy', '', 'INSERT INTO guarded VALUES (1), (2)', { lines: [3] })
    expect(first.at!.frames[0]!.line).toBe(3)
    expect((await run.step('continue')).at!.frames[0]!.line).toBe(3)
    expect((await run.step('continue')).end).toMatchObject({ error: null, result: { affected: 2 } })
  })
  it('stops at the first line of a function that it stepped into', async () => {
    const { run } = await begin('total', 'a integer, b text', `SELECT * FROM total(5, 'z')`)
    await run.step('over')
    const inside = (await run.step('into')).at!
    await run.mark(inside.frames[0]!.oid, 4, true)
    const again = (await run.step('continue')).at!
    expect(again).toMatchObject({ frames: [{ name: 'twice(integer)', line: 4, args: 'n=2' }, {}], lines: [4] })
    await run.mark(inside.frames[0]!.oid, 4, false)
    expect((await run.step('continue')).end!.result!.rows).toEqual([['z15']])
  })
  it('gives the error of a function that fails', async () => {
    const { run } = await begin('fails', '', 'SELECT fails()')
    await run.step('over')
    expect((await run.step('over')).end).toMatchObject({ result: null, error: { message: 'division by zero' }, reached: true })
  })
  it('says when the statement never ran the function', async () => {
    const { first } = await begin('fails', '', 'SELECT 1')
    expect(first.end).toMatchObject({ reached: false, error: null })
  })
  it('ends a function that waits at a line, and one that runs', async () => {
    const waiting = await begin('total', 'a integer, b text', `SELECT * FROM total(5, 'z')`, { keep: true })
    await waiting.run.step('over')
    await waiting.run.end()
    const running = await begin('sleeps', '', 'SELECT sleeps()')
    const step = running.run.step('over')
    await new Promise((done) => setTimeout(done, 300))
    await running.run.end()
    expect((await step).end!.error).not.toBeNull()
    await vi.waitFor(async () => expect(await others()).toEqual([]), { timeout: 4000 })
    expect(await all(ws, DB, 'SELECT * FROM seen')).toEqual([])
  })
  it('ends a function that was left waiting by an app that is gone', async () => {
    const { run } = await begin('total', 'a integer, b text', `SELECT * FROM total(5, 'left')`, { lines: [5] })
    const both = run as unknown as { guide: { abandon(): void }; target: { abandon(): void } }
    both.guide.abandon()
    both.target.abandon()
    await new Promise((done) => setTimeout(done, 300))
    expect(await others()).toEqual([[`SELECT * FROM total(5, 'left')`]])
    const next = await begin('fails', '', 'SELECT fails()')
    await vi.waitFor(async () => expect(await others()).toEqual([]), { timeout: 4000 })
    await next.run.end()
  })
  it('says why a function cannot be gone through', async () => {
    expect((await read('plain')).problem!.why).toContain('This is written in sql')
    expect((await read('total', 'a integer, b text')).problem).toBeNull()
    const here = await admin.catalog('template1', (s) => s.execute(`CREATE OR REPLACE FUNCTION pg_temp.nothing() RETURNS int LANGUAGE plpgsql AS 'BEGIN RETURN 1; END'`, { maxRows: 1 }).then(() => s.execute(`SELECT nspname::text FROM pg_namespace WHERE oid = pg_my_temp_schema()`, { maxRows: 1 })).then(([set]) => readRoutine(s, String(set!.rows[0]![0]), { name: 'nothing', signature: '' })))
    expect(here.problem!.sql).toBe('CREATE EXTENSION pldbgapi;')
    const other = new Workspace(at(54321, 'shop'), { password: 'testpw' })
    await all(other, 'shop', `CREATE OR REPLACE FUNCTION debug_nothing() RETURNS int LANGUAGE plpgsql AS 'BEGIN RETURN 1; END'`)
    expect((await other.catalog('shop', (s) => readRoutine(s, 'public', { name: 'debug_nothing', signature: '' }))).problem!.why).toContain('not loaded on this server')
    await all(other, 'shop', 'DROP FUNCTION debug_nothing()')
    await other.close()
  })
  it('does not let a read-only connection write', async () => {
    const reader = new Workspace(at(54323, DB, { readOnly: true }), { password: 'testpw' })
    const { oid } = await read('total', 'a integer, b text')
    await expect(new Debugging(reader, DB, { oid, call: 'CALL saves()', keep: true, lines: [] }).start()).rejects.toThrow('read-only')
    const run = new Debugging(reader, DB, { oid, call: `SELECT * FROM total(1, 'x')`, keep: true, lines: [] })
    await run.start()
    expect((await run.step('continue')).end!.error!.message).toContain('read-only transaction')
    await reader.close()
  })
})
