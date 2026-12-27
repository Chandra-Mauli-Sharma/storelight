import { fork } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { closeDuckdb, createDuckdb, setDuckdbProcess } from '../../src/core/duckdb'
import type { DuckReply } from '../../src/core/duckdbHost'
import { Workspace } from '../../src/core/workspace'
import { compareSchemas, migrationScript, type SchemaShape, type TableDiff } from '../../src/shared/compare'

setDuckdbProcess(() => {
  const child = fork(join(import.meta.dirname, '../../src/core/duckdbHost.ts'), { silent: true })
  return {
    send: (m) => { if (child.connected) child.send(m) }, onMessage: (l) => void child.on('message', (m) => l(m as DuckReply)),
    onExit: (l) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
})

let folder: string
let count = 0
let a: Workspace
let b: Workspace
const open = async (): Promise<Workspace> => {
  const file = join(folder, `${++count}.duckdb`)
  await createDuckdb(file)
  return new Workspace({
    id: 'x', name: 'test', engine: 'duckdb', host: '', port: 1, user: '', database: '', file, environment: 'development', readOnly: false,
    tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
  }, {})
}
const run = async (ws: Workspace, sql: string): Promise<(string | null)[][]> => {
  const report = await ws.run('t', sql, { database: '', maxRows: 100, manualCommit: false })
  const failed = report.outcomes.find((o) => o.error)
  if (failed) throw new Error(`${failed.error!.message}\n${failed.sql}`)
  return (report.outcomes.at(-1)?.results[0]?.rows ?? []) as (string | null)[][]
}
const shape = async (ws: Workspace, schema = 'main'): Promise<SchemaShape> => JSON.parse(JSON.stringify(await ws.shape('', schema))) as SchemaShape
const diffs = async (): Promise<TableDiff[]> => compareSchemas(await shape(a), await shape(b))
/** Makes `b` like `a`, and checks that nothing is left to do. */
const alike = async (): Promise<string> => {
  const script = migrationScript(await diffs(), 'main', 'DuckDB')
  await run(b, script).catch((e: Error) => { throw new Error(`${e.message}\n\n${script}`) })
  expect(await diffs()).toEqual([])
  return script
}
beforeAll(async () => { folder = await mkdtemp(join(tmpdir(), 'db-client-duckdb-compare-')) })
beforeEach(async () => { a = await open(); b = await open() })
afterAll(async () => { closeDuckdb(); await rm(folder, { recursive: true, force: true }) })

it('makes an empty file like one with everything', async () => {
  await run(a, `
    CREATE SEQUENCE numbers INCREMENT BY 2 START 5;
    CREATE TABLE "z parent" (id INTEGER PRIMARY KEY, "od d" DECIMAL(9,2) DEFAULT 1.5 NOT NULL, mood ENUM('a, b', 'NOT NULL') DEFAULT 'a, b', twice INTEGER GENERATED ALWAYS AS (id * 2) VIRTUAL, st STRUCT(a INTEGER, b VARCHAR[]), who VARCHAR COLLATE nocase UNIQUE, CHECK (id > 0));
    CREATE TABLE child (id BIGINT DEFAULT nextval('numbers'), parent INTEGER REFERENCES "z parent"(id), x INTEGER, UNIQUE (parent, x));
    CREATE INDEX by_x ON child(x);
    CREATE TABLE log (what VARCHAR);
    CREATE TRIGGER noted AFTER INSERT ON child FOR EACH STATEMENT INSERT INTO log VALUES ('child');
    CREATE VIEW a_view AS SELECT * FROM z_view;
  `.replace('CREATE VIEW a_view AS SELECT * FROM z_view;', 'CREATE VIEW z_view AS SELECT id, plus(x, 1) AS y FROM child; CREATE VIEW a_view AS SELECT * FROM z_view;').replace('CREATE VIEW z_view', 'CREATE MACRO plus(a, b) AS a + b; CREATE MACRO rows_of(p) AS TABLE SELECT * FROM child WHERE parent = p; CREATE VIEW z_view')
    + `COMMENT ON TABLE child IS 'It''s here'; COMMENT ON COLUMN child.x IS 'An x'`)
  const found = await diffs()
  expect(found.map((d) => `${d.kind} ${d.name} ${d.status}`).sort()).toEqual([
    'function plus missing', 'function rows_of missing', 'sequence numbers missing', 'table child missing', 'table log missing', 'table z parent missing', 'trigger noted missing', 'view a_view missing', 'view z_view missing',
  ])
  await alike()
  await run(b, `INSERT INTO "z parent"(id) VALUES (1); INSERT INTO child(parent, x) VALUES (1, 3)`)
  expect(await run(b, 'SELECT id, y FROM a_view')).toEqual([['5', '4']])
  expect(await run(b, 'SELECT * FROM log')).toEqual([['child']])
  // Used numbers are no difference.
  expect(await diffs()).toEqual([])
  // And back to nothing.
  ;[a, b] = [await open(), b]
  expect((await diffs()).every((d) => d.status === 'extra' && d.loses)).toBe(true)
  await alike()
})

it('changes a table in place where DuckDB can, and keeps its rows', async () => {
  await run(a, `CREATE TABLE t (id INTEGER PRIMARY KEY, n BIGINT, must VARCHAR NOT NULL, free VARCHAR, v INTEGER DEFAULT 7, fresh DATE DEFAULT DATE '2026-01-02'); COMMENT ON COLUMN t.n IS 'count'`)
  await run(b, `CREATE TABLE t (ID INTEGER PRIMARY KEY, n INTEGER DEFAULT 3, must VARCHAR, free VARCHAR NOT NULL, v INTEGER, gone INTEGER); INSERT INTO t VALUES (1, 2, 'm', 'f', 5, 6)`)
  const [d] = await diffs()
  expect(d).toMatchObject({ status: 'different', loses: true })
  expect(d!.notes).toEqual(['Column gone is extra', 'Column fresh is missing', 'Column n is INTEGER DEFAULT (3), not BIGINT', 'Column must is VARCHAR, not VARCHAR NOT NULL', 'Column free is VARCHAR NOT NULL, not VARCHAR', 'Column v is INTEGER, not INTEGER DEFAULT (7)', 'The comment of n is not count'])
  expect(await alike()).not.toContain('new_t')
  expect(await run(b, 'SELECT * FROM t')).toEqual([['1', '2', 'm', 'f', '5', '2026-01-02']])
})

it('makes a table again where DuckDB cannot change it, with its indexes, comments and triggers', async () => {
  await run(a, `CREATE TABLE log (x INTEGER); CREATE TABLE t (id INTEGER, n BIGINT, twice BIGINT GENERATED ALWAYS AS (n * 2) VIRTUAL, UNIQUE (id, n)); CREATE INDEX by_n ON t(n); COMMENT ON TABLE t IS 'hello'; CREATE TRIGGER noted AFTER INSERT ON t FOR EACH STATEMENT INSERT INTO log VALUES (1); CREATE VIEW v AS SELECT id, n FROM t`)
  await run(b, `CREATE TABLE log (x INTEGER); CREATE TABLE t (id INTEGER, n INTEGER); CREATE INDEX by_n ON t(n); CREATE INDEX old ON t(id); INSERT INTO t VALUES (1, 2), (3, 4); COMMENT ON TABLE t IS 'hello'; CREATE TRIGGER noted AFTER INSERT ON t FOR EACH STATEMENT INSERT INTO log VALUES (1); CREATE VIEW v AS SELECT id, n FROM t`)
  expect(await alike()).toContain('INSERT INTO "new_t" ("id", "n") SELECT "id", "n" FROM "t"')
  expect(await run(b, 'SELECT * FROM t ORDER BY id')).toEqual([['1', '2', '4'], ['3', '4', '8']])
  await run(b, 'INSERT INTO t(id, n) VALUES (5, 6)')
  expect(await run(b, 'SELECT count(*) FROM log')).toEqual([['1']])
})

it('leaves a table that others refer to when it would have to be made again, and still adds to it', async () => {
  const child = 'CREATE TABLE child (p INTEGER REFERENCES parent(id)); CREATE INDEX i ON parent(n)'
  await run(a, `CREATE TABLE parent (id INTEGER PRIMARY KEY, n INTEGER DEFAULT 4, extra VARCHAR); ${child}`)
  await run(b, `CREATE TABLE parent (id INTEGER PRIMARY KEY, n INTEGER); ${child}; INSERT INTO parent VALUES (1, 2); INSERT INTO child VALUES (1)`)
  await alike()
  await run(a, 'DROP TABLE child; DROP INDEX i; ALTER TABLE parent ALTER n TYPE BIGINT; CREATE TABLE child (p INTEGER REFERENCES parent(id)); CREATE INDEX i ON parent(n)')
  const [d] = await diffs()
  expect(d!.main).toEqual([])
  expect(d!.notes.at(-1)).toBe('child refers to it, and DuckDB cannot make such a change until that table is gone. This is left for you')
})

it('replaces views, macros and triggers, and undoes all of it when a part fails', async () => {
  await run(a, `CREATE TABLE log (x INTEGER); CREATE TABLE t (x INTEGER, y INTEGER NOT NULL); CREATE MACRO f(q) AS q + 2; CREATE MACRO g() AS TABLE SELECT 1; CREATE VIEW v AS SELECT x, 'A' AS a FROM t; CREATE TRIGGER r AFTER DELETE ON t FOR EACH STATEMENT INSERT INTO log VALUES (2)`)
  await run(b, `CREATE TABLE log (x BIGINT); CREATE TABLE t (x INTEGER); CREATE MACRO f(q) AS q + 1; CREATE MACRO g() AS 1; CREATE VIEW v AS SELECT x, 'a' AS a FROM t; CREATE TRIGGER r AFTER INSERT ON t FOR EACH STATEMENT INSERT INTO log VALUES (1); INSERT INTO t VALUES (0)`)
  const script = migrationScript(await diffs(), 'main', 'DuckDB')
  await expect(run(b, script)).rejects.toThrow(/NOT NULL/)
  await run(b, 'ROLLBACK').catch(() => {})
  expect(await run(b, 'SELECT f(1), a FROM v')).toEqual([['2', 'a']])
  await run(b, 'DELETE FROM t')
  await alike()
  expect(await run(b, 'SELECT f(1)')).toEqual([['3']])
  await run(b, 'INSERT INTO t VALUES (1, 1); DELETE FROM t')
  expect(await run(b, 'SELECT x FROM log')).toEqual([['1'], ['2']])
})

it('compares two schemas, whatever they are called', async () => {
  const all = (s: string): string => `CREATE SCHEMA IF NOT EXISTS ${s}; CREATE TABLE ${s}.p (id INTEGER PRIMARY KEY); CREATE TABLE ${s}.c (p INTEGER REFERENCES ${s}.p(id)); CREATE INDEX ci ON ${s}.c(p); CREATE VIEW ${s}.v AS SELECT * FROM ${s}.c; CREATE MACRO ${s}.m() AS TABLE SELECT * FROM ${s}.c;`
  await run(a, `${all('one')} ${all('two')}`)
  expect(compareSchemas(await shape(a, 'one'), await shape(a, 'two'))).toEqual([])
  await run(b, `CREATE SCHEMA "My other"`)
  await run(b, migrationScript(compareSchemas(await shape(a, 'one'), await shape(b, 'My other')), 'My other', 'DuckDB'))
  expect(compareSchemas(await shape(a, 'one'), await shape(b, 'My other'))).toEqual([])
  expect(await run(b, `INSERT INTO "My other".p VALUES (1); INSERT INTO "My other".c VALUES (1); SELECT * FROM "My other".m()`)).toEqual([['1']])
})
