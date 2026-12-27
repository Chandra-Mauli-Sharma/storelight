import { fork } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { compareSides, copyTables, type Place } from '../../src/core/copy'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile, CopyRequest, CopyResult } from '../../src/shared/types'

setSqliteProcess(() => {
  const child = fork(join(import.meta.dirname, '../../src/core/sqliteHost.ts'), { silent: true })
  return {
    send: (m) => void child.send(m), onMessage: (l) => void child.on('message', (m) => l(m as HostReply)),
    onExit: (l) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
})

type Name = 'mysql' | 'mariadb' | 'postgres' | 'sqlite'
const NAMES: Name[] = ['mysql', 'mariadb', 'postgres', 'sqlite']
const signal = new AbortController().signal
let folder: string
const spaces = {} as Record<Name, Workspace>
const place = (name: Name, which: 'copy_a' | 'copy_b'): Place => ({
  workspace: name === 'sqlite' && which === 'copy_b' ? other : spaces[name], database: name === 'mysql' || name === 'mariadb' ? which : '', schema: name === 'sqlite' ? 'main' : which,
})
let other: Workspace
const profile = (name: Name, file = ''): ConnectionProfile => ({
  id: name, name, engine: name === 'mariadb' ? 'mysql' : name, host: '127.0.0.1', port: { mysql: 33061, mariadb: 33062, postgres: 54321, sqlite: 0 }[name], user: name === 'postgres' ? 'postgres' : 'root',
  database: name === 'postgres' ? 'shop' : '', file, environment: 'development', readOnly: false, tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' },
  ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 60_000,
})
const rows = async (at: Place, sql: string): Promise<(string | null)[][]> => {
  const use = at.workspace.profile.engine === 'postgres' ? `SET search_path TO ${at.schema};` : ''
  const report = await at.workspace.run('t', `${use}${sql}`, { database: at.database, maxRows: 5000, manualCommit: false })
  const failed = report.outcomes.find((o) => o.error)
  if (failed) throw new Error(`${failed.error!.message}\n${failed.sql}`)
  return (report.outcomes.at(-1)!.results[0]?.rows ?? []) as (string | null)[][]
}
const copy = (from: Place, to: Place, tables: string[], extra: Partial<CopyRequest> = {}): Promise<CopyResult[]> =>
  copyTables(from, to, { jobId: 'j', tables, existing: 'skip', structureOnly: false, target: { connectionId: '', database: '', schema: '' }, ...extra }, signal, () => {})

const TABLES: Record<Name, string> = {
  mysql: `CREATE TABLE child (id int PRIMARY KEY, thing bigint, CONSTRAINT up FOREIGN KEY (thing) REFERENCES things (id));
    CREATE TABLE things (id bigint AUTO_INCREMENT PRIMARY KEY, name varchar(80) NOT NULL DEFAULT 'it''s', big bigint unsigned, price decimal(20,4), on_sale bit(1) DEFAULT b'1', data varbinary(20), doc json, made datetime(6) DEFAULT CURRENT_TIMESTAMP(6), day date, kind enum('a','b') DEFAULT 'b', body longtext, twice int GENERATED ALWAYS AS (length(name)) STORED, KEY by_name (name), KEY part (body(5)));`,
  mariadb: '',
  postgres: `CREATE TYPE mood AS ENUM ('a', 'b');
    CREATE TABLE things (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name varchar(80) NOT NULL DEFAULT 'it''s', big numeric, price numeric(20,4), on_sale boolean DEFAULT true, data bytea, doc jsonb, made timestamptz DEFAULT now(), day date, kind mood DEFAULT 'b', body text, twice int GENERATED ALWAYS AS (length(name)) STORED);
    CREATE INDEX by_name ON things (name); CREATE INDEX odd ON things (lower(name)) WHERE id > 1;
    CREATE TABLE child (id int PRIMARY KEY, thing bigint, CONSTRAINT up FOREIGN KEY (thing) REFERENCES things (id));`,
  sqlite: `CREATE TABLE things (id integer PRIMARY KEY AUTOINCREMENT, name varchar(80) NOT NULL DEFAULT 'it''s', big text, price decimal(20,4), on_sale boolean DEFAULT 1, data blob, doc json, made datetime DEFAULT CURRENT_TIMESTAMP, day date, kind text DEFAULT 'b', body text, twice int GENERATED ALWAYS AS (length(name)) STORED);
    CREATE INDEX by_name ON things (name); CREATE TABLE child (id integer PRIMARY KEY, thing integer REFERENCES things (id));`,
}
TABLES.mariadb = TABLES.mysql
const TEXT = "a 'quote', a \\\\ and é🙂"
const fill = (name: Name): string => {
  const my = name === 'mysql' || name === 'mariadb'
  const text = my ? `'a ''quote'', a \\\\\\\\ and é🙂'` : `'${TEXT.replaceAll("'", "''")}'`
  const always = name === 'postgres' ? ' OVERRIDING SYSTEM VALUE' : ''
  const hex = { mysql: '0x00FF27', mariadb: '0x00FF27', postgres: "'\\x00FF27'", sqlite: "x'00FF27'" }[name]
  const big = name === 'sqlite' ? "'18446744073709551615'" : '18446744073709551615'
  const zone = name === 'postgres' ? '+05:30' : ''
  return `INSERT INTO things (id, name, big, price, on_sale, data, doc, made, day, kind, body)${always} VALUES
    (7, ${text}, ${big}, 1234567.8912, ${name === 'postgres' ? 'false' : '0'}, ${hex}, '{"n": [1, "x"]}', '2024-01-02 ${zone ? '08:34:05.123456' : '03:04:05.123456'}${zone}', '2024-02-29', 'a', ${text}), (40, '', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
    INSERT INTO child VALUES (1, 7), (2, NULL);`
}

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'storelight-copy-'))
  for (const file of ['a.sqlite', 'b.sqlite']) await writeFile(join(folder, file), '')
  for (const name of NAMES) spaces[name] = new Workspace(profile(name, join(folder, 'a.sqlite')), { password: 'testpw' })
  other = new Workspace(profile('sqlite', join(folder, 'b.sqlite')), {})
  await Promise.all(NAMES.map(async (name) => {
    const a = place(name, 'copy_a')
    const my = name === 'mysql' || name === 'mariadb'
    if (my) await rows({ ...a, database: '' }, 'DROP DATABASE IF EXISTS copy_a; DROP DATABASE IF EXISTS copy_b; CREATE DATABASE copy_a; CREATE DATABASE copy_b;')
    if (name === 'postgres') await rows({ ...a, schema: 'public' }, 'DROP SCHEMA IF EXISTS copy_a CASCADE; DROP SCHEMA IF EXISTS copy_b CASCADE; CREATE SCHEMA copy_a; CREATE SCHEMA copy_b;')
    await rows(a, `${my ? 'SET foreign_key_checks = 0;' : ''}${TABLES[name]}${my ? 'SET foreign_key_checks = 1;' : ''}`)
    await rows(a, fill(name))
  }))
}, 60_000)
afterAll(async () => {
  await rows({ ...place('mysql', 'copy_a'), database: '' }, 'DROP DATABASE copy_a; DROP DATABASE copy_b')
  await rows({ ...place('mariadb', 'copy_a'), database: '' }, 'DROP DATABASE copy_a; DROP DATABASE copy_b')
  await rows({ ...place('postgres', 'copy_a'), schema: 'public' }, 'DROP SCHEMA copy_a CASCADE; DROP SCHEMA copy_b CASCADE')
  await Promise.all([...NAMES.map((n) => spaces[n].close()), other.close()])
  await rm(folder, { recursive: true, force: true })
})

/** The values in one form, whatever the server calls them. */
const tidy = (row: (string | null)[]): (string | null)[] => row.map((v) => v && v.replace(/^true$/, '1').replace(/^false$/, '0').replace(/^(?:\\x|0x)(.*)$/, (_all, hex: string) => `0x${hex.toUpperCase()}`).replace(/\+00$/, ''))
const SELECT = 'SELECT id, name, big, price, on_sale, data, made, day, kind, body FROM things ORDER BY id'

describe.each(NAMES)('copying from %s', (from) => {
  it.each(NAMES)('to %s keeps every value', async (to) => {
    const [a, b] = [place(from, 'copy_a'), place(to, 'copy_b')]
    await rows(b, 'DROP TABLE IF EXISTS child; DROP TABLE IF EXISTS things;')
    // The child comes first, so its key can only be made at the end.
    const result = await copy(a, b, ['child', 'things'])
    expect(result.map((r) => [r.table, r.status, r.rows, r.error])).toEqual([['child', 'copied', 2, undefined], ['things', 'copied', 2, undefined]])
    const found = (await rows(b, SELECT)).map(tidy)
    // The name in the fixture has one or two backslashes, as each server reads it, so the source says what is right.
    const source = (await rows(a, SELECT)).map(tidy)
    expect(source[0]![1]).toContain('é🙂')
    const [price, big] = [Number(found[0]![3]), found[0]![2]!.replace(/\.0+$/, '')]
    expect(price).toBe(1234567.8912)
    expect(big).toBe('18446744073709551615')
    expect(found[0]!.toSpliced(2, 2)).toEqual(source[0]!.toSpliced(2, 2))
    expect(found[1]).toEqual(['40', '', ...Array<null>(8).fill(null)])
    expect(JSON.parse((await rows(b, 'SELECT doc FROM things ORDER BY id'))[0]![0]!)).toEqual({ n: [1, 'x'] })

    const same = from === to
    expect(result[0]!.notes).toEqual([])
    const goal = await b.workspace.catalog('', (s) => s.describeTable(b.schema, 'things'))
    expect(goal.rowKey).toEqual(['id'])
    expect(goal.indexes.some((i) => i.columns.join() === 'name')).toBe(true)
    const child = await b.workspace.catalog('', (s) => s.describeTable(b.schema, 'child'))
    // The key of the child is carried over to every kind, although its table came first.
    expect(child.foreignKeys.map((k) => [k.columns, k.refTable, k.refColumns])).toEqual([[['thing'], 'things', ['id']]])
    // A new row goes on after the highest number, and takes the default that was carried over.
    if (!(same && to === 'postgres')) await rows(b, `INSERT INTO things (name) VALUES ('new')`)
    else await rows(b, `INSERT INTO things DEFAULT VALUES`)
    const [last] = await rows(b, 'SELECT id, kind FROM things ORDER BY id DESC')
    // MySQL has no defaults for long text, which is what an enum from elsewhere becomes.
    const kept = same || to === 'postgres' || to === 'sqlite' || from === 'mysql' || from === 'mariadb'
    if (!kept) expect(result[1]!.notes.join()).toMatch(/kind.*: the default is left out/)
    expect(last).toEqual(['41', kept ? 'b' : null])
  })

  it.each(NAMES)('moves everything to %s: keys, a view, and both sides compared', async (to) => {
    const [a, b] = [place(from, 'copy_a'), place(to, 'copy_b')]
    await rows(b, 'DROP VIEW IF EXISTS named; DROP TABLE IF EXISTS child; DROP TABLE IF EXISTS things;')
    await rows(a, `DROP VIEW IF EXISTS named; CREATE VIEW named AS SELECT c.id, t.name AS thing FROM child c JOIN things t ON t.id = c.thing WHERE t.name <> 'x''y'`)
    const planned = await copy(a, b, ['child', 'things'], { views: true, check: true, plan: true })
    expect(planned.map((r) => [r.table, r.kind, r.status])).toEqual([['child', undefined, 'copied'], ['things', undefined, 'copied'], ['named', 'view', 'copied']])
    // A plan makes nothing, and says which types get another name.
    expect((await b.workspace.catalog(b.database, (s) => s.listObjects(b.schema))).filter((o) => ['child', 'things', 'named'].includes(o.name))).toEqual([])
    if (a.workspace.profile.engine !== b.workspace.profile.engine) expect(planned[1]!.types!.length).toBeGreaterThan(0)

    const result = await copy(a, b, ['child', 'things'], { views: true, check: true })
    expect(result.map((r) => [r.table, r.status, r.rows, r.error, r.differs])).toEqual([['child', 'copied', 2, undefined, []], ['things', 'copied', 2, undefined, []], ['named', 'copied', 0, undefined, undefined]])
    expect(await rows(b, 'SELECT id, thing FROM named')).toEqual(await rows(a, 'SELECT id, thing FROM named'))
    // The key holds there, and what it guards cannot go.
    if (to !== 'sqlite') await expect(rows(b, 'DELETE FROM things WHERE id = 7')).rejects.toThrow()
    await rows(a, 'DROP VIEW named')
    await rows(b, 'DROP VIEW named')
  })

  it('says what is not the same afterwards', async () => {
    const to = NAMES[(NAMES.indexOf(from) + 2) % NAMES.length]!
    const [a, b] = [place(from, 'copy_a'), place(to, 'copy_b')]
    await rows(b, 'DROP VIEW IF EXISTS named; DROP TABLE IF EXISTS child; DROP TABLE IF EXISTS things;')
    await copy(a, b, ['things'])
    const look = () => a.workspace.apart(a.database, signal, (s) => b.workspace.apart(b.database, signal, async (t) =>
      compareSides(s, t, await s.describeTable(a.schema, 'things'), await t.describeTable(b.schema, 'things'), a.workspace.profile.engine, b.workspace.profile.engine)))
    expect(await look()).toEqual({ differs: [], note: '' })
    await rows(b, 'UPDATE things SET price = price + 1 WHERE id = 7; UPDATE things SET day = NULL')
    expect((await look()).differs).toEqual(['price: adds up to 1234567.8912 here and 1234568.8912 there', 'day: 1 value here and 0 there'])
    await rows(b, 'DELETE FROM things WHERE id = 40')
    expect((await look()).differs).toEqual(['2 rows here and 1 row there'])
  })
})

describe('copying into a place that has something', () => {
  it('leaves tables alone, adds to them, and changes nothing when a row does not fit', async () => {
    const [a, b] = [place('mysql', 'copy_a'), place('postgres', 'copy_b')]
    await rows(b, 'DROP TABLE IF EXISTS child; DROP TABLE IF EXISTS things; CREATE TABLE child (id int PRIMARY KEY, "THING" bigint, more text); INSERT INTO child VALUES (9, 9, NULL)')
    expect(await copy(a, b, ['child'])).toMatchObject([{ status: 'skipped', rows: 0 }])
    expect(await copy(a, b, ['child'], { existing: 'add' })).toMatchObject([{ status: 'copied', rows: 2, created: false }])
    expect(await rows(b, 'SELECT id, "THING" FROM child ORDER BY id')).toEqual([['1', '7'], ['2', null], ['9', '9']])
    const [again, next] = await copy(a, b, ['child', 'things'], { existing: 'add' })
    expect(next).toMatchObject({ status: 'copied', rows: 2 }) // One bad table does not stop the others.
    expect(again).toMatchObject({ status: 'failed', rows: 0 })
    expect(again!.error).toMatch(/duplicate key.*between rows 1 and 2/s)
    expect(await rows(b, 'SELECT count(*) FROM child')).toEqual([['3']])
    await rows(b, 'ALTER TABLE child DROP COLUMN "THING"')
    expect((await copy(a, b, ['child'], { existing: 'add' }))[0]!.error).toMatch(/no column thing/)
  })

  it('takes back a new table that could not be filled, and copies only the structure when asked', async () => {
    const [a, b] = [place('postgres', 'copy_a'), place('mysql', 'copy_b')]
    await rows(a, "DROP TABLE IF EXISTS far; CREATE TABLE far (id int, at date); INSERT INTO far VALUES (1, '2024-01-01'), (2, 'infinity')")
    await rows(b, 'DROP TABLE IF EXISTS far; DROP TABLE IF EXISTS child; DROP TABLE IF EXISTS things')
    expect(await copy(a, b, ['far', 'child'])).toMatchObject([{ status: 'failed', created: false }, { status: 'copied', rows: 2 }])
    expect(await rows(b, "SHOW TABLES LIKE 'far'")).toEqual([])
    expect(await copy(a, b, ['far'], { structureOnly: true })).toMatchObject([{ status: 'copied', rows: 0, created: true }])
    expect(await rows(b, 'SELECT count(*) FROM far')).toEqual([['0']])
  })

  it('refuses the same place and a read-only one, and stops cleanly', async () => {
    const a = place('mysql', 'copy_a')
    await expect(copy(a, a, ['child'])).rejects.toThrow('Choose another place')
    const closed = new Workspace({ ...profile('postgres'), readOnly: true }, { password: 'testpw' })
    await expect(copy(a, { ...place('postgres', 'copy_b'), workspace: closed }, ['child'])).rejects.toThrow('read-only')
    await closed.close()

    const b = place('postgres', 'copy_b')
    await rows(a, 'DROP TABLE IF EXISTS many; CREATE TABLE many (id int PRIMARY KEY, t varchar(50)); INSERT INTO many WITH RECURSIVE n AS (SELECT 1 AS i UNION ALL SELECT i + 1 FROM n WHERE i < 1000) SELECT x.i * 1000 + y.i, repeat(\'x\', 50) FROM n x JOIN n y ON x.i <= 100')
    const job = new AbortController()
    await expect(copyTables(a, b, { jobId: 'j', tables: ['many'], existing: 'skip', structureOnly: false, target: { connectionId: '', database: '', schema: '' } }, job.signal, (_t, n) => { if (n > 3000) job.abort() })).rejects.toThrow('Stopped. Tables that were finished stay.')
    expect(await rows(b, "SELECT count(*) FROM pg_tables WHERE schemaname = 'copy_b' AND tablename = 'many'")).toEqual([['0']])
  })
})

describe.each(NAMES)('finding a value in %s', (name) => {
  const find = async (text: string, exact = false) => {
    const a = place(name, 'copy_a')
    const detail = await a.workspace.catalog('', (s) => s.describeTable(a.schema, 'things'))
    return a.workspace.find('find', a.database, detail, { text, exact })
  }
  it('names the columns that hold it', async () => {
    expect((await find("A 'QUOTE'")).map((f) => [f.column, f.rows])).toEqual([['name', 1], ['body', 1]])
    expect((await find('7'))[0]).toEqual({ column: 'id', rows: 1, more: false, samples: ['7'] })
    expect((await find('7', true)).map((f) => f.column)).toEqual(['id'])
    expect((await find('2024-02')).map((f) => f.column)).toEqual(['day'])
    expect(await find('100%_')).toEqual([])
    expect(await find('it is not there', true)).toEqual([])
    expect(await find('')).toEqual([])
  })

  it('puts made-up values in place of personal ones, which still fit together', async () => {
    const [a, b] = [place('mysql', 'copy_a'), place('postgres', 'copy_b')]
    await rows(a, `DROP TABLE IF EXISTS person_orders; DROP TABLE IF EXISTS customers; CREATE TABLE customers (id int PRIMARY KEY, name varchar(12), email varchar(24) UNIQUE, phone varchar(12) UNIQUE, mobile bigint, dob date, city varchar(20));
      INSERT INTO customers VALUES (1, 'Asha Rao', 'asha@shop.in', '9876543210', 9876543210, '1990-02-03', 'Pune'), (2, 'Ben', 'BEN@shop.in', '9876543211', 9876543211, NULL, 'Goa'), (3, NULL, NULL, NULL, NULL, NULL, NULL);
      CREATE TABLE person_orders (id int PRIMARY KEY, customer_email varchar(24), CONSTRAINT to_customer FOREIGN KEY (customer_email) REFERENCES customers (email)); INSERT INTO person_orders VALUES (1, 'asha@shop.in'), (2, 'BEN@shop.in')`)
    await rows(b, 'DROP TABLE IF EXISTS person_orders; DROP TABLE IF EXISTS customers')
    const done = await copyTables(a, b, { jobId: 'j', tables: ['customers', 'person_orders'], existing: 'skip', structureOnly: false, target: { connectionId: '', database: '', schema: '' }, standIns: { key: 'k', names: { hide: [], show: [] } } }, signal, () => {})
    expect(done.map((r) => [r.table, r.status, r.rows, r.error])).toEqual([['customers', 'copied', 3, undefined], ['person_orders', 'copied', 2, undefined]])
    const made = await rows(b, 'SELECT * FROM customers ORDER BY id')
    expect(made[0]!.slice(5)).toEqual([expect.stringMatching(/^1990-/), 'Pune'])
    expect(made[2]).toEqual(['3', null, null, null, null, null, null])
    const text = JSON.stringify(made)
    for (const real of ['Asha', 'Rao', 'Ben', 'shop.in', '9876543210', '9876543211', '1990-02-03']) expect(text).not.toContain(real)
    expect(made[0]![4]).toMatch(/^9\d{9}$/)
    expect(await rows(b, 'SELECT count(*) FROM person_orders o JOIN customers c ON c.email = o.customer_email')).toEqual([['2']])
    await rows(a, 'DROP TABLE person_orders; DROP TABLE customers')
    await rows(b, 'DROP TABLE person_orders; DROP TABLE customers')
  })
})
