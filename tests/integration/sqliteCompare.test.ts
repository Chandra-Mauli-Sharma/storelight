import { fork } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { Workspace } from '../../src/core/workspace'
import { compareSchemas, migrationScript, type SchemaShape, type TableDiff } from '../../src/shared/compare'

setSqliteProcess(() => {
  const child = fork(join(import.meta.dirname, '../../src/core/sqliteHost.ts'), { silent: true })
  return {
    send: (m) => void child.send(m), onMessage: (l) => void child.on('message', (m) => l(m as HostReply)),
    onExit: (l) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
})

let folder: string
let count = 0
let a: Workspace
let b: Workspace
const open = (): Workspace => {
  const file = join(folder, `${++count}.sqlite`)
  writeFileSync(file, '')
  return new Workspace({
    id: 'x', name: 'test', engine: 'sqlite', host: '', port: 1, user: '', database: '', file, environment: 'development', readOnly: false,
    tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
  }, {})
}
const run = async (ws: Workspace, sql: string): Promise<(string | null)[][]> => {
  const report = await ws.run('t', sql, { database: 'main', maxRows: 100, manualCommit: false })
  const failed = report.outcomes.find((o) => o.error)
  if (failed) throw new Error(`${failed.error!.message}\n${failed.sql}`)
  return (report.outcomes.at(-1)?.results[0]?.rows ?? []) as (string | null)[][]
}
const shape = async (ws: Workspace): Promise<SchemaShape> => JSON.parse(JSON.stringify(await ws.shape('', 'main'))) as SchemaShape
const diffs = async (): Promise<TableDiff[]> => compareSchemas(await shape(a), await shape(b))
/** Makes `b` like `a`, and checks that nothing is left to do. */
const update = async (): Promise<TableDiff[]> => {
  const found = await diffs()
  await run(b, migrationScript(found, 'main', 'SQLite'))
  expect(await diffs()).toEqual([])
  expect(await run(b, 'PRAGMA foreign_keys')).toEqual([['1']])
  expect(await run(b, 'PRAGMA legacy_alter_table')).toEqual([['0']])
  expect(await run(b, 'PRAGMA integrity_check')).toEqual([['ok']])
  return found
}

beforeAll(async () => { folder = await mkdtemp(join(tmpdir(), 'sqlite-compare-')) })
beforeEach(async () => { await a?.close(); await b?.close(); [a, b] = [open(), open()] })
afterAll(async () => { await a?.close(); await b?.close(); await rm(folder, { recursive: true, force: true }) })

it('sees no difference in how a statement is written', async () => {
  await run(a, `CREATE TABLE t (id integer primary key, "name" text not null default 'A b', CHECK (length(name) > 1)); CREATE INDEX i ON t (name); CREATE VIEW v AS SELECT id FROM t;`)
  await run(b, "create table if not exists [T] (ID INTEGER PRIMARY KEY, -- the key\n  `name` TEXT NOT NULL DEFAULT 'A b' /* never empty */, check(length(name)>1)\n) ; create index if not exists I on T(name); create view v as\nselect id from t")
  expect(await diffs()).toEqual([])
  expect(migrationScript([], 'main', 'SQLite')).toBe('')
})

it('makes one file like the other, and keeps the rows', async () => {
  await run(a, `
    CREATE TABLE customer (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL COLLATE NOCASE, email TEXT, big AS (upper(name)) STORED, "odd ""name" INT DEFAULT (1 + 2), -- last
      UNIQUE (email));
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer INTEGER NOT NULL REFERENCES customer (id) ON DELETE CASCADE, total NUMERIC, note TEXT DEFAULT 'a, (b' , half AS (total / 2));
    CREATE TABLE brand (code TEXT PRIMARY KEY, parent TEXT REFERENCES brand (code)) STRICT, WITHOUT ROWID;
    CREATE INDEX by_total ON orders (total DESC) WHERE total > 10;
    CREATE INDEX by_name ON customer (name);
    CREATE VIEW rich AS SELECT * FROM customer JOIN orders ON orders.customer = customer.id;
    CREATE TABLE log (t TEXT);
    CREATE TRIGGER a_rich INSTEAD OF DELETE ON rich BEGIN SELECT 1; END;
    CREATE TRIGGER said AFTER INSERT ON customer BEGIN INSERT INTO log VALUES ('new ' || new.name); SELECT CASE WHEN 1 THEN 2 END; END;`)
  await run(b, `
    CREATE TABLE customer (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, gone TEXT);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer INTEGER NOT NULL REFERENCES customer (id) ON DELETE CASCADE, total NUMERIC);
    CREATE TABLE old (id INT);
    CREATE INDEX by_total ON orders (total);
    CREATE INDEX extra ON orders (customer);
    CREATE TABLE log (t TEXT);
    CREATE VIEW rich AS SELECT * FROM customer;
    CREATE TRIGGER said AFTER INSERT ON customer BEGIN INSERT INTO log VALUES ('old'); END;
    CREATE TRIGGER unwanted AFTER UPDATE ON customer BEGIN SELECT 1; END;
    INSERT INTO customer (id, name) VALUES (1, 'Ann'), (9, 'Bo'), (50, 'Cy'); DELETE FROM customer WHERE id = 50; DELETE FROM log;
    INSERT INTO orders VALUES (1, 1, 5), (2, 9, 50);`)
  const found = await update()
  expect(found.map((d) => [d.kind, d.name, d.status, d.loses])).toEqual([
    ['table', 'brand', 'missing', false], ['table', 'customer', 'different', true], ['table', 'orders', 'different', false], ['table', 'old', 'extra', true],
    ['view', 'rich', 'different', false], ['trigger', 'a_rich', 'missing', false], ['trigger', 'said', 'different', false], ['trigger', 'unwanted', 'extra', true],
  ])
  expect(found[1]!.notes).toEqual(expect.arrayContaining(['Column gone is extra', 'Column email is missing', 'Column name is TEXT, not TEXT NOT NULL COLLATE NOCASE', 'UNIQUE (email) is missing', 'Index by_name is missing', 'SQLite cannot change this in place, so the table is made again and its rows are copied']))
  expect(found[2]!.main.join()).not.toContain('DROP TABLE')
  expect(await run(b, 'SELECT id, name, big, "odd ""name" FROM customer ORDER BY id')).toEqual([['1', 'Ann', 'ANN', '3'], ['9', 'Bo', 'BO', '3']])
  expect(await run(b, 'SELECT id, customer, total, note, half FROM orders ORDER BY id')).toEqual([['1', '1', '5', 'a, (b', '2'], ['2', '9', '50', 'a, (b', '25']])
  // A number that was used once does not come back, and the new trigger works.
  expect(await run(b, "INSERT INTO customer (name) VALUES ('Di'); SELECT max(id), (SELECT group_concat(t) FROM log) FROM customer")).toEqual([['51', 'new Di']])
})

it('keeps triggers of a table that is made again when only the table is chosen', async () => {
  await run(a, 'CREATE TABLE t (id INT, n TEXT NOT NULL)')
  await run(b, "CREATE TABLE t (id INT, n TEXT); INSERT INTO t VALUES (1, 'x'); CREATE TRIGGER mine AFTER INSERT ON t BEGIN SELECT 1; END")
  const [table, trigger] = await diffs()
  expect(trigger).toMatchObject({ kind: 'trigger', name: 'mine', status: 'extra' })
  await run(b, migrationScript([table!], 'main', 'SQLite'))
  expect((await diffs()).map((d) => d.name)).toEqual(['mine'])
  await update()
})

it('changes nothing when a rule does not fit the rows', async () => {
  await run(a, 'CREATE TABLE other (id INT); CREATE TABLE t (id INT, n TEXT NOT NULL)')
  await run(b, 'CREATE TABLE t (id INT, n TEXT); INSERT INTO t VALUES (1, NULL)')
  await expect(run(b, migrationScript(await diffs(), 'main', 'SQLite'))).rejects.toThrow(/NOT NULL/)
  await run(b, 'ROLLBACK')
  expect((await diffs()).map((d) => d.name)).toEqual(['other', 't'])
  expect(await run(b, 'SELECT count(*) FROM t')).toEqual([['1']])
})

it('leaves out what belongs to a virtual table', async () => {
  await run(a, "CREATE VIRTUAL TABLE words USING fts5(body); INSERT INTO words VALUES ('hello'); CREATE TABLE plain AS SELECT 1 AS n, 'x' AS s; ANALYZE")
  expect((await update()).map((d) => d.name)).toEqual(['plain', 'words'])
  expect(await run(b, "INSERT INTO words VALUES ('there'); SELECT count(*) FROM words WHERE words MATCH 'there'")).toEqual([['1']])
})
