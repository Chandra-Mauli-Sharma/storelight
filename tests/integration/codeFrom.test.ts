import { fork } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readCodeTables } from '../../src/core/codeTables'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { Workspace } from '../../src/core/workspace'
import { CODE_FILES, codeKinds, codeOptions, writeCode, type CodeKind, type CodeTables } from '../../src/shared/codeFrom'
import type { ConnectionProfile, Engine } from '../../src/shared/types'

setSqliteProcess(() => {
  const child = fork(join(import.meta.dirname, '../../src/core/sqliteHost.ts'), { silent: true })
  return { send: (m) => { if (child.connected) child.send(m) }, onMessage: (l) => void child.on('message', (m) => l(m as HostReply)), onExit: (l) => void child.on('exit', l), kill: () => void child.kill('SIGKILL') }
})

// Set to a folder to keep what is written, to try it with the real tools.
const KEEP = process.env['KEEP_CODE']
const at = (engine: Engine, port: number, user: string, database: string): ConnectionProfile => ({
  id: engine, name: 'test', engine, host: '127.0.0.1', port, user, database, environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
})
const CASES: { engine: Engine; profile: ConnectionProfile; password: string; database: string; schema: string; make: string[]; drop: string[] }[] = [
  {
    engine: 'postgres', profile: at('postgres', 54321, 'postgres', 'shop'), password: 'testpw', database: 'shop', schema: 'code',
    drop: ['DROP SCHEMA IF EXISTS code CASCADE'],
    make: ['CREATE SCHEMA code', "CREATE TYPE code.order_state AS ENUM ('new', 'sent out', 'it''s gone')",
      "CREATE TABLE code.customers (id bigserial PRIMARY KEY, email varchar(200) NOT NULL UNIQUE, born date, tags text[] NOT NULL DEFAULT '{}', extra jsonb, active boolean NOT NULL DEFAULT true, token uuid DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), parent_id bigint REFERENCES code.customers ON DELETE SET NULL)",
      "CREATE TABLE code.orders (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, customer_id bigint NOT NULL REFERENCES code.customers ON DELETE CASCADE, paid_by bigint REFERENCES code.customers, state code.order_state NOT NULL DEFAULT 'new', total numeric(10,2) NOT NULL DEFAULT 0, weight real, note text DEFAULT 'it''s', raw bytea, at timestamp(3), search tsvector, \"odd name\" int)",
      'CREATE INDEX orders_by_customer ON code.orders (customer_id, state)', "COMMENT ON COLUMN code.orders.total IS 'With tax, it''s all in'",
      'CREATE TABLE code.order_items (order_id int REFERENCES code.orders, line smallint, sku char(8) NOT NULL, amount int NOT NULL DEFAULT 1, PRIMARY KEY (order_id, line))',
      'CREATE TABLE code.item_notes (id int PRIMARY KEY, order_id int, line smallint, words text, FOREIGN KEY (order_id, line) REFERENCES code.order_items ON DELETE CASCADE)',
      'CREATE TABLE code.logs (at timestamptz, words text)', 'CREATE VIEW code.big AS SELECT id, total FROM code.orders WHERE total > 100'],
  },
  {
    engine: 'mysql', profile: at('mysql', 33061, 'root', 'shop'), password: 'testpw', database: '', schema: 'codeshop',
    drop: ['DROP DATABASE IF EXISTS codeshop'],
    make: ['CREATE DATABASE codeshop',
      "CREATE TABLE codeshop.customers (id bigint unsigned AUTO_INCREMENT PRIMARY KEY, email varchar(200) NOT NULL, active tinyint(1) NOT NULL DEFAULT 1, size enum('small','extra large') NOT NULL DEFAULT 'small', about json, picture mediumblob, created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP, born date, seen datetime(3), since year, UNIQUE KEY email (email))",
      "CREATE TABLE codeshop.orders (id int AUTO_INCREMENT PRIMARY KEY, customer_id bigint unsigned NOT NULL, total decimal(10,2) NOT NULL DEFAULT 0.00, weight double, note varchar(50) DEFAULT 'none', place point, words longtext, KEY by_customer (customer_id), CONSTRAINT fk_c FOREIGN KEY (customer_id) REFERENCES codeshop.customers (id) ON DELETE CASCADE)",
      'CREATE TABLE codeshop.order_items (order_id int, line smallint, sku char(8) NOT NULL, PRIMARY KEY (order_id, line), FOREIGN KEY (order_id) REFERENCES codeshop.orders (id))'],
  },
  {
    engine: 'mssql', profile: at('mssql', 14331, 'sa', 'tempdb'), password: 'Test-pw-1', database: 'tempdb', schema: 'code',
    drop: ['DROP TABLE IF EXISTS code.orders', 'DROP TABLE IF EXISTS code.customers', 'DROP SCHEMA IF EXISTS code'],
    make: ["EXEC('CREATE SCHEMA code')", 'CREATE TABLE code.customers (id int IDENTITY PRIMARY KEY, email nvarchar(200) NOT NULL UNIQUE, active bit NOT NULL DEFAULT 1, words nvarchar(max), guid uniqueidentifier NOT NULL DEFAULT newid(), created datetime2 NOT NULL DEFAULT sysdatetime(), version rowversion)',
      "CREATE TABLE code.orders (id bigint PRIMARY KEY, customer_id int NOT NULL REFERENCES code.customers ON DELETE CASCADE, total decimal(12,3) NOT NULL DEFAULT 0, state varchar(20) DEFAULT 'new', at datetime, raw varbinary(max))"],
  },
  {
    engine: 'sqlite', profile: { ...at('sqlite', 1, '', ''), file: '' }, password: '', database: '', schema: 'main', drop: [],
    make: ["CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, active BOOLEAN NOT NULL DEFAULT 1, created_at TEXT DEFAULT CURRENT_TIMESTAMP, mood TEXT DEFAULT 'fine', size REAL, price DECIMAL(10,2), picture BLOB)",
      'CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers (id) ON DELETE CASCADE, total REAL DEFAULT 0)', 'CREATE INDEX by_customer ON orders (customer_id)'],
  },
]

describe.each(CASES)('the tables of $engine as code', ({ engine, profile, password, database, schema, make, drop }) => {
  let folder: string
  let ws: Workspace
  let given: CodeTables
  const run = async (sql: string): Promise<void> => {
    const { outcomes } = await ws.run('t', sql, { database, maxRows: 5, manualCommit: false })
    const bad = outcomes.find((o) => o.error)
    if (bad) throw new Error(`${bad.error!.message}\n${bad.sql}`)
  }
  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), 'storelight-code-'))
    if (engine === 'sqlite') await writeFile(join(folder, 'shop.sqlite'), '')
    ws = new Workspace(engine === 'sqlite' ? { ...profile, file: join(folder, 'shop.sqlite') } : profile, { password })
    for (const sql of [...drop, ...make]) await run(sql)
    given = await readCodeTables(ws, database, schema, null)
  }, 60_000)
  afterAll(async () => {
    for (const sql of drop) await run(sql).catch(() => {})
    await ws.close()
    await rm(folder, { recursive: true, force: true })
  })
  const code = (kind: CodeKind): string => writeCode(kind, given, engine, { ...codeOptions(kind, engine), fresh: true })

  it.each(codeKinds(engine))('writes %s', async (kind) => {
    const text = code(kind)
    if (KEEP) await writeFile(join(KEEP, `${engine}-${CODE_FILES[kind]}`), text)
    await expect(text).toMatchFileSnapshot(`../fixtures/code/${engine}-${CODE_FILES[kind]}.txt`)
  })
  it('reads one table alone', async () => {
    const one = await readCodeTables(ws, database, schema, 'orders')
    expect([one.tables.map((t) => t.name), one.more]).toEqual([['orders'], 0])
    // The table that it points at is not there, so nothing may name it.
    if (codeKinds(engine).includes('prisma')) expect(writeCode('prisma', one, engine, codeOptions('prisma', engine))).not.toContain('@relation')
  })
})
