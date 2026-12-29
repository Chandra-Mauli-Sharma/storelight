import { afterAll, beforeAll, expect, it } from 'vitest'
import { ClickhouseSession } from '../../src/core/clickhouse'
import { clickhouseHighest, clickhouseTestContext } from '../../src/core/clickhouseWhole'
import { compareRows } from '../../src/core/compareRows'
import { testRows } from '../../src/core/testData'
import { Workspace } from '../../src/core/workspace'
import { compareSchemas, migrationScript } from '../../src/shared/compare'
import { rowsScript } from '../../src/shared/compareRows'
import { guessPlan, random } from '../../src/shared/testData'
import type { ConnectionProfile } from '../../src/shared/types'

const profile: ConnectionProfile = {
  id: 'x', name: 'test', engine: 'clickhouse', host: '127.0.0.1', port: 18123, user: 'root', database: 'whole', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 4000, statementTimeoutMs: 0,
}
const quiet = new AbortController().signal
let ws: Workspace
const run = async (sql: string, database = 'whole'): Promise<(string | null)[][]> => {
  const report = await ws.run('tab', sql, { database, maxRows: 10_000, manualCommit: false })
  const bad = report.outcomes.find((o) => o.error)
  if (bad) throw new Error(`${bad.error!.message}\n${sql.slice(0, 300)}`)
  return report.outcomes.at(-1)!.results[0]!.rows as (string | null)[][]
}
const clear = async (): Promise<void> => { for (const d of ['whole', 'whole_copy']) await run(`DROP DATABASE IF EXISTS ${d} SYNC`, 'default') }

beforeAll(async () => {
  ws = new Workspace({ ...profile, database: 'default' }, { password: 'testpw' })
  await clear()
  await run('CREATE DATABASE whole; CREATE DATABASE whole_copy', 'default')
  await run(`CREATE TABLE customers (id UInt32, name String, city LowCardinality(String), born Nullable(Date), created DateTime) ENGINE = MergeTree ORDER BY id;
    INSERT INTO customers SELECT number + 1, concat('C''\\\\ ; ', toString(number)), if(number % 2, 'Oslo', 'Rome'), if(number % 3, toDate('1990-01-01') + number, NULL), toDateTime('2026-01-01 10:00:00') + number FROM numbers(300);
    CREATE TABLE orders (id UInt64, customer_id UInt32, total Decimal(12, 2), placed DateTime64(3, 'Asia/Kolkata'), status Enum8('new' = 1, 'paid' = 2), tags Array(String), extra Map(String, UInt8), pair Tuple(a Int8, b String), u UUID, f Float64, big Int128, ip IPv4, j JSON, up String MATERIALIZED upper(toString(status)), al UInt8 ALIAS 1, INDEX by_status status TYPE minmax GRANULARITY 2)
      ENGINE = MergeTree PARTITION BY toYYYYMM(placed) ORDER BY (customer_id, id) TTL toDateTime(placed) + INTERVAL 50 YEAR SETTINGS index_granularity = 1000 COMMENT 'what''s sold';
    INSERT INTO orders (id, customer_id, total, placed, status, tags, extra, pair, u, f, big, ip, j) SELECT number, number % 300 + 1, number / 7, toDateTime64('2026-01-01 00:00:00.123', 3) + number, if(number % 2, 'new', 'paid'), ['a''b', 'line\\n'], map('k', number % 9), (1, 'z;'), generateUUIDv4(), if(number = 0, nan, number / 3), -170141183460469231731687303715884105728, '10.0.0.1', '{"a": {"b": 5}}' FROM numbers(5000);
    CREATE TABLE raw_bytes (id UInt8, b String, n Nullable(String), s AggregateFunction(sum, UInt64)) ENGINE = MergeTree ORDER BY id;
    INSERT INTO raw_bytes SELECT number, unhex('00ff10'), if(number > 0, NULL, unhex('fe')), sumState(number) FROM numbers(3) GROUP BY number;
    CREATE TABLE daily (day Date, orders UInt64) ENGINE = SummingMergeTree ORDER BY day;
    CREATE MATERIALIZED VIEW to_daily TO daily AS SELECT toDate(placed) AS day, count() AS orders FROM whole.orders GROUP BY day;
    CREATE MATERIALIZED VIEW by_customer ENGINE = SummingMergeTree ORDER BY customer_id POPULATE AS SELECT customer_id, sum(total) AS total FROM whole.orders GROUP BY customer_id;
    CREATE VIEW a_big AS SELECT c.name, o.total FROM whole.orders AS o INNER JOIN whole.customers AS c ON c.id = o.customer_id WHERE o.total > 500;
    CREATE VIEW \`a view\` AS SELECT * FROM whole.a_big;
    CREATE DICTIONARY cities (id UInt64, city String) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'customers' DB 'whole' USER 'root' PASSWORD 'testpw')) LAYOUT(FLAT()) LIFETIME(0);
    INSERT INTO daily VALUES ('2020-01-01', 7)`)
}, 30_000)
afterAll(async () => { await clear(); await ws.close() })

it('backs up a database, and brings back every value', async () => {
  let script = ''
  const count = await ws.backupScript('whole', { write: async (t) => { script += t }, progress: () => {} }, quiet)
  expect(count).toBe(300 + 5000 + 3 + 1 + 300)
  expect(script).toContain('[HIDDEN]')
  expect(script).not.toMatch(/`?whole`?\./)
  const text = async function* (): AsyncGenerator<string> { const s = script.replaceAll('[HIDDEN]', 'testpw'); for (let i = 0; i < s.length; i += 100_000) yield s.slice(i, i + 100_000) }
  const done = await ws.restoreScript('whole_copy', text(), quiet, () => {})
  expect(done).toBeGreaterThan(10)
  for (const t of ['customers', 'orders', 'raw_bytes', 'daily', 'by_customer', 'a view']) {
    const sum = (d: string) => run(`SELECT count(), sum(cityHash64(toString(tuple(${t === 'raw_bytes' ? 'id, hex(b), hex(n), hex(s)' : '*'})))) FROM ${d}.\`${t}\` ${t === 'by_customer' ? 'FINAL' : ''}`)
    expect(await sum('whole_copy'), t).toEqual(await sum('whole'))
  }
  expect((await run('SELECT toTypeName(s), finalizeAggregation(s) FROM whole_copy.raw_bytes ORDER BY id DESC LIMIT 1'))[0]).toEqual(['AggregateFunction(sum, UInt64)', '2'])
  expect(await run("SELECT dictGet('whole_copy.cities', 'city', toUInt64(2))")).toEqual([['Oslo']])
  expect((await run("SELECT create_table_query FROM system.tables WHERE database = 'whole_copy' AND name = 'cities'"))[0]![0]).not.toContain("DB 'whole'")
  expect(compareSchemas(await ws.shape('whole', 'whole'), await ws.shape('whole_copy', 'whole_copy'))).toEqual([])
}, 60_000)

it('refuses a file that touches more than its database', async () => {
  const one = async function* (text: string): AsyncGenerator<string> { yield text }
  for (const sql of ['DROP DATABASE whole', 'use whole', 'CREATE USER x', 'GRANT ALL ON *.* TO root']) await expect(ws.restoreScript('whole_copy', one(sql), quiet, () => {})).rejects.toThrow('This file')
})

it('compares structure, and writes SQL that makes them the same', async () => {
  await run(`ALTER TABLE orders DROP INDEX by_status; ALTER TABLE orders ADD COLUMN added Int8 AFTER id; ALTER TABLE customers MODIFY COLUMN city String DEFAULT 'x' COMMENT 'hm'; ALTER TABLE orders REMOVE TTL;
    ALTER TABLE customers DROP COLUMN born; ALTER TABLE orders MODIFY COMMENT 'other'; DROP TABLE \`a view\`; DROP TABLE a_big; CREATE VIEW a_big AS SELECT 1; CREATE TABLE extra (a Int8) ENGINE = Log; DROP TABLE raw_bytes`, 'whole_copy')
  const read = async () => compareSchemas(await ws.shape('whole', 'whole'), await ws.shape('whole_copy', 'whole_copy'))
  const diffs = await read()
  expect(Object.fromEntries(diffs.map((d) => [d.name, d.status]))).toEqual({ customers: 'different', orders: 'different', extra: 'extra', raw_bytes: 'missing', a_big: 'different', 'a view': 'missing' })
  expect(diffs.find((d) => d.name === 'orders')!.notes).toEqual(['Column added is extra', 'Index by_status is missing', expect.stringMatching(/^TTL is not set, not toDateTime/), 'The comment differs'])
  await run(migrationScript(diffs, 'whole_copy', 'ClickHouse'), 'whole_copy')
  expect(await read()).toEqual([])
})

it('compares rows by the sorting key, or whole rows when it is not unique', async () => {
  const compare = (table: string) => compareRows({ workspace: ws, database: 'whole', schema: 'whole', table }, { workspace: ws, database: 'whole_copy', schema: 'whole_copy', table }, [], quiet, () => {})
  await run(`DELETE FROM customers WHERE id < 4; INSERT INTO customers (id, name) VALUES (9999, 'more'); ALTER TABLE customers UPDATE name = 'other' WHERE id = 10 SETTINGS mutations_sync = 1;
    TRUNCATE TABLE customers SETTINGS max_table_size_to_drop = 0`.split(';').slice(0, 3).join(';'), 'whole_copy')
  // The column that was dropped above came back empty.
  const report = await compare('customers')
  expect(report.counts).toMatchObject({ missing: 3, extra: 1 })
  await run(rowsScript(report, new Set(['missing', 'different', 'extra']), 'clickhouse'), 'whole_copy')
  expect((await compare('customers')).counts).toEqual({ same: 300, missing: 0, different: 0, extra: 0 })

  for (const d of ['whole', 'whole_copy']) await run(`CREATE TABLE loose (a Nullable(Int32), l Array(String), f Float64, m Map(String, Int8)) ENGINE = MergeTree ORDER BY tuple(); INSERT INTO loose VALUES (1, ['x'], 1.5, {'a': 1}), (1, ['x'], 1.5, {'a': 1})`, d)
  await run("INSERT INTO loose VALUES (NULL, ['it''s', 'b'], nan, {}), (3, [], 0.1, {'q': 2})", 'whole_copy')
  await run("INSERT INTO loose VALUES (4, ['new'], 2, {'z': 2})")
  const loose = await compare('loose')
  expect(loose.counts).toEqual({ same: 1, missing: 1, different: 0, extra: 2 })
  expect(loose.notes.join()).toContain('whole rows are compared')
  await run(rowsScript(loose, new Set(['missing', 'different', 'extra']), 'clickhouse'), 'whole_copy')
  expect((await compare('loose')).counts).toEqual({ same: 2, missing: 0, different: 0, extra: 0 })
})

it('fills a table with rows that fit, and draws what its names say', async () => {
  const detail = await ws.describe('whole', 'whole', 'customers')
  const context = clickhouseTestContext(detail, await ws.catalog('whole', (s) => clickhouseHighest(s as ClickhouseSession, detail)))
  const plan = guessPlan(context, 'clickhouse')
  expect(Object.fromEntries(plan.map((p) => [p.column, p.maker]))).toEqual({ id: 'count', name: 'name', city: 'city', born: 'date', created: 'datetime' })
  const made = testRows(context, plan, 'clickhouse', 700, random(3))
  expect(await ws.importRows('whole', detail, made.columns, made.batches, quiet, () => {})).toBe(700)
  expect((await run('SELECT count(), max(id), uniqExact(id) FROM customers'))[0]).toEqual(['1000', '1000', '1000'])
  const orders = await ws.describe('whole', 'whole', 'orders')
  const wide = clickhouseTestContext(orders, {})
  const some = testRows(wide, guessPlan(wide, 'clickhouse'), 'clickhouse', 50, random(3))
  expect(await ws.importRows('whole', orders, some.columns, some.batches, quiet, () => {})).toBe(50)

  const drawn = await ws.catalog('whole', (s) => s.diagram('whole'))
  expect(drawn.keys).toContainEqual({ table: 'orders', columns: ['customer_id'], refTable: 'customers', refColumns: ['id'] })
})
