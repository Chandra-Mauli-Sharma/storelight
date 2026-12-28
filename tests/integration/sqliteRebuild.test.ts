import { fork } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { setSqliteProcess } from '../../src/core/sqlite'
import { Workspace } from '../../src/core/workspace'
import { alterTableSql, draftFrom, draftId, type TableDraft } from '../../src/shared/ddl'
import type { ConnectionProfile } from '../../src/shared/types'

let folder: string
let file: string
let ws: Workspace
setSqliteProcess((() => {
  const child = fork(join(import.meta.dirname, '../../src/core/sqliteHost.ts'), { silent: true })
  return { send: (m: object) => { if (child.connected) child.send(m) }, onMessage: (l: (m: never) => void) => void child.on('message', (m) => l(m as never)), onExit: (l: () => void) => void child.on('exit', l), kill: () => void child.kill('SIGKILL') }
}) as never)
const profile = (path: string): ConnectionProfile => ({
  id: 'x', name: 'test', engine: 'sqlite', host: '', port: 1, user: '', database: '', file: path, environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
})
const direct = <T>(work: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(file, { enableForeignKeyConstraints: false }); try { return work(db) } finally { db.close() } }
const all = (sql: string): unknown[] => direct((db) => db.prepare(sql).all().map((r) => ({ ...r })))
const text = (name: string): string => (all(`SELECT sql FROM sqlite_schema WHERE name = '${name}'`)[0] as { sql: string }).sql
const change = async (table: string, edit: (draft: TableDraft) => void): Promise<string[]> => {
  const detail = await ws.describe('main', 'main', table)
  const before = draftFrom(detail, 'sqlite', await ws.catalog('main', (s) => s.definition('main', { name: table, kind: 'table' })))
  const after = structuredClone(before)
  edit(after)
  const statements = alterTableSql('main', before, after, 'sqlite')
  await ws.applySchema('main', statements)
  return statements
}
const column = (d: TableDraft, name: string) => d.columns.find((c) => c.from === name)!

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'rebuild-'))
  file = join(folder, 'shop.sqlite')
  direct((db) => db.exec(`
    CREATE TABLE people (id INTEGER PRIMARY KEY);
    INSERT INTO people VALUES (1), (2);
    CREATE TABLE "odd (name" (
      id INTEGER PRIMARY KEY AUTOINCREMENT, -- its number, given (once)
      person int CONSTRAINT who REFERENCES people(id) ON DELETE SET NULL NOT DEFERRABLE,
      email TEXT COLLATE NOCASE UNIQUE NOT NULL ON CONFLICT ABORT,
      state varchar(10) DEFAULT 'new' CHECK (state IN ('new', 'paid', 'a,b')),
      total decimal(10, 2) CONSTRAINT "not null" NOT NULL DEFAULT (1 + 1),
      twice GENERATED ALWAYS AS (total * 2) STORED,
      "check" text NULL,
      CONSTRAINT positive CHECK (total >= 0),
      FOREIGN KEY ("check") REFERENCES people (id)
    );
    INSERT INTO "odd (name" (id, person, email, total) VALUES (1, 1, 'a@x.y', 3), (7, 2, 'b@x.y', 4), (50, NULL, 'c@x.y', 5);
    DELETE FROM "odd (name" WHERE id = 50;
    CREATE INDEX by_state ON "odd (name" (state) WHERE state <> 'new';
    CREATE TABLE log (what text);
    CREATE TRIGGER noted AFTER UPDATE ON "odd (name" BEGIN INSERT INTO log VALUES ('one; two'); INSERT INTO log VALUES (new.email); END;
    CREATE VIEW states AS SELECT state FROM "odd (name";
    CREATE TABLE lines (item INTEGER REFERENCES "odd (name" (id) ON DELETE CASCADE, n INTEGER);
    INSERT INTO lines VALUES (1, 10), (7, 20);
    CREATE TABLE plain (a TEXT, b TEXT);
    INSERT INTO plain VALUES ('1', 'x'), ('2', NULL);
    CREATE TABLE pair (a INTEGER, b INTEGER, c TEXT, PRIMARY KEY (b, a)) WITHOUT ROWID, STRICT;
    INSERT INTO pair VALUES (1, 2, 'z');`))
  ws = new Workspace(profile(file), {})
  await ws.connect()
})
afterAll(async () => { await ws.close(); await rm(folder, { recursive: true, force: true }) })

it('changes type, default and NOT NULL, and keeps everything else', async () => {
  const run = await change('odd (name', (d) => {
    Object.assign(column(d, 'state'), { type: 'text', default: 'lower(\'PAID\')', nullable: true })
    Object.assign(column(d, 'total'), { type: 'real', nullable: true, default: '' })
    Object.assign(column(d, 'person'), { type: 'integer' })
    Object.assign(column(d, 'check'), { default: "'x'" })
  })
  expect(run[0]).toBe('PRAGMA foreign_keys = OFF')
  expect(text('odd (name')).toBe(`CREATE TABLE "odd (name" (
      id INTEGER PRIMARY KEY AUTOINCREMENT, -- its number, given (once)
      person integer CONSTRAINT who REFERENCES people(id) ON DELETE SET NULL NOT DEFERRABLE,
      email TEXT COLLATE NOCASE UNIQUE NOT NULL ON CONFLICT ABORT,
      state text DEFAULT (lower('PAID')) CHECK (state IN ('new', 'paid', 'a,b')),
      total real,
      twice GENERATED ALWAYS AS (total * 2) STORED,
      "check" text NULL DEFAULT 'x',
      CONSTRAINT positive CHECK (total >= 0),
      FOREIGN KEY ("check") REFERENCES people (id)
    )`)
  expect(all('SELECT id, person, email, state, total, twice FROM "odd (name"')).toEqual([{ id: 1, person: 1, email: 'a@x.y', state: 'new', total: 3, twice: 6 }, { id: 7, person: 2, email: 'b@x.y', state: 'new', total: 4, twice: 8 }])
  // Rows that point at it are still there, and so are its index, its trigger and the view.
  expect(all('SELECT * FROM lines')).toHaveLength(2)
  expect(text('by_state')).toContain("WHERE state <> 'new'")
  expect(text('lines')).toContain('REFERENCES "odd (name" (id)')
  expect(all('SELECT * FROM states')).toHaveLength(2)
  direct((db) => db.exec("UPDATE \"odd (name\" SET total = 9 WHERE id = 1; INSERT INTO \"odd (name\" (email) VALUES ('d@x.y')"))
  expect(all('SELECT what FROM log')).toEqual([{ what: 'one; two' }, { what: 'a@x.y' }])
  // A number that was given once is not given again.
  expect(all("SELECT id, state FROM \"odd (name\" WHERE email = 'd@x.y'")).toEqual([{ id: 51, state: 'paid' }])
})

it('gives a table a primary key, together with a new name, a new column and a new foreign key', async () => {
  await change('plain', (d) => {
    Object.assign(column(d, 'a'), { type: 'integer', primaryKey: true, nullable: false, name: 'id' })
    d.columns.push({ ...structuredClone(d.columns[1]!), id: draftId(), from: null, name: 'person', type: 'integer' })
    d.columns = d.columns.filter((c) => c.from !== 'b')
    d.keys.push({ id: draftId(), from: null, name: '', columns: ['person'], refSchema: 'main', refTable: 'people', refColumns: ['id'], onDelete: 'CASCADE' })
  })
  expect(await ws.describe('main', 'main', 'plain')).toMatchObject({ rowKey: ['id'], columns: [{ name: 'id', type: 'integer', primaryKey: true }, { name: 'person' }], foreignKeys: [{ columns: ['person'], refTable: 'people', onDelete: 'CASCADE' }] })
  expect(all('SELECT * FROM plain')).toEqual([{ id: 1, person: null }, { id: 2, person: null }])
})

it('changes and removes a primary key of several columns', async () => {
  await change('pair', (d) => { Object.assign(column(d, 'c'), { primaryKey: true, nullable: false }); column(d, 'a').primaryKey = false })
  expect(text('pair')).toBe('CREATE TABLE "pair" (a INTEGER NOT NULL, b INTEGER, c TEXT NOT NULL,\n  PRIMARY KEY ("b", "c")) WITHOUT ROWID, STRICT')
  // Another table points at it.
  await expect(change('odd (name', (d) => { column(d, 'id').primaryKey = false })).rejects.toThrow('foreign key mismatch')
  await change('lines', (d) => { d.keys = [] })
  await change('odd (name', (d) => { column(d, 'id').primaryKey = false; d.keys = d.keys.filter((k) => k.columns[0] !== 'person') })
  expect(text('odd (name')).toContain('id INTEGER NOT NULL, -- its number')
  expect(text('odd (name')).toContain('person integer,')
  expect(text('odd (name')).toContain('FOREIGN KEY ("check")')
})

it('changes nothing when a row does not fit', async () => {
  const before = [text('plain'), all('SELECT * FROM plain')]
  await expect(change('plain', (d) => { column(d, 'person').nullable = false })).rejects.toThrow('NOT NULL')
  await expect(change('lines', (d) => { d.keys = []; d.keys.push({ id: draftId(), from: null, name: '', columns: ['n'], refSchema: 'main', refTable: 'people', refColumns: ['id'], onDelete: 'NO ACTION' }) })).rejects.toThrow('point at rows that do not exist')
  expect([text('plain'), all('SELECT * FROM plain')]).toEqual(before)
  expect(all("SELECT name FROM sqlite_schema WHERE name LIKE 'storelight%'")).toEqual([])
})
