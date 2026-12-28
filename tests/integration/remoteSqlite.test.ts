import { fork } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { checkUp } from '../../src/core/checkup'
import { compareRows } from '../../src/core/compareRows'
import { copyTables } from '../../src/core/copy'
import { setSqliteProcess } from '../../src/core/sqlite'
import { Workspace } from '../../src/core/workspace'
import { parseProfile } from '../../src/main/validate'
import { alterTableSql, blankTable, createTableSql, draftFrom, newColumn } from '../../src/shared/ddl'
import type { ConnectionProfile, RowChange, TableDetail } from '../../src/shared/types'
import { D1_TOKEN, startD1 } from '../d1Server'

setSqliteProcess(() => {
  const child = fork(join(import.meta.dirname, '../../src/core/sqliteHost.ts'), { silent: true })
  return {
    send: (m) => { if (child.connected) child.send(m) }, onMessage: (l) => void child.on('message', (m) => l(m as never)),
    onExit: (l) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
})

const profileOf = (file: string, more: Partial<ConnectionProfile> = {}): ConnectionProfile => parseProfile({
  id: 'x', name: '', engine: 'sqlite', host: '', port: 1, user: '', database: '', environment: 'development', readOnly: false, file,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 15_000, statementTimeoutMs: 0, ...more,
})
const signal = new AbortController().signal

describe.each(['libSQL', 'Cloudflare D1'] as const)('SQLite over the web, %s', (name) => {
  const d1 = name === 'Cloudflare D1'
  let ws: Workspace
  let file = 'http://127.0.0.1:18080'
  let stop = async (): Promise<void> => {}
  const options = { database: '', maxRows: 100, manualCommit: false }
  const run = async (sql: string, more = {}) => { const { outcomes } = await ws.run('t', sql, { ...options, ...more }); const bad = outcomes.find((o) => o.error)?.error; if (bad) throw new Error(bad.message); return outcomes.at(-1)!.results.at(-1)! }
  const look = (table: string): Promise<TableDetail> => ws.catalog('', (s) => s.describeTable('main', table))

  beforeAll(async () => {
    if (d1) {
      const own = process.env['D1_TEST_FILE'] // Another server with the same token, such as one on top of Miniflare.
      const server = own ? null : await startD1()
      file = own ?? server!.file
      stop = async () => server?.close()
    }
    ws = new Workspace(profileOf(file), { password: D1_TOKEN })
    for (const sql of ['DROP TRIGGER IF EXISTS web_trim', 'DROP VIEW IF EXISTS web_big', 'DROP TABLE IF EXISTS web_items', 'DROP TABLE IF EXISTS web_orders', 'DROP TABLE IF EXISTS web_made', 'DROP TABLE IF EXISTS web_copy']) await run(sql)
    await run('CREATE TABLE web_orders (id INTEGER PRIMARY KEY, customer TEXT NOT NULL, total REAL, photo BLOB, CONSTRAINT paid CHECK (total >= 0))')
    await run('CREATE TABLE web_items (order_id INTEGER REFERENCES web_orders (id), line INTEGER, name TEXT, PRIMARY KEY (order_id, line)) WITHOUT ROWID')
    await run('CREATE INDEX web_by_name ON web_items (name)')
    await run("INSERT INTO web_orders VALUES (1, 'Asha', 10.5, x'01ff'), (2, 'it''s Ravi', 20.25, NULL), (3, 'Zoë', NULL, NULL)")
    await run("INSERT INTO web_items VALUES (1, 1, 'pen'), (1, 2, 'ink'), (2, 1, 'cup')")
    await run('CREATE VIEW web_big AS SELECT * FROM web_orders WHERE total > 15')
    await run("CREATE TRIGGER web_trim AFTER INSERT ON web_items BEGIN UPDATE web_items SET name = trim(NEW.name) WHERE order_id = NEW.order_id AND line = NEW.line; END")
  })
  afterAll(async () => { await ws?.close(); await stop() })

  it('says where it is, and lists what is in it', async () => {
    const info = await ws.info('')
    expect(info).toMatchObject({ flavor: 'SQLite', service: name, encrypted: false, schemas: ['main'] })
    const objects = await ws.catalog('', (s) => s.listObjects('main'))
    expect(objects.filter((o) => o.name.startsWith('web_')).map((o) => `${o.kind} ${o.name}`)).toEqual(['view web_big', 'table web_items', 'table web_orders', 'trigger web_trim'])
    expect(objects.some((o) => o.name.startsWith('_cf_'))).toBe(false)
    const orders = await look('web_orders')
    expect(orders).toMatchObject({ rowKey: ['id'], checks: [{ name: 'paid', sql: 'total >= 0', fixed: expect.any(String) }], referencedBy: [{ table: 'web_items', columns: ['order_id'], refColumns: ['id'] }] })
    expect((await look('web_items')).foreignKeys).toMatchObject([{ refTable: 'web_orders', columns: ['order_id'], refColumns: ['id'] }])
    expect((await ws.catalog('', (s) => s.diagram('main'))).tables.map((t) => t.name)).toEqual(expect.arrayContaining(['web_items', 'web_orders']))
    expect((await ws.catalog('', (s) => s.columnNames('main')))['web_items']).toEqual(['order_id', 'line', 'name'])
    expect(await ws.catalog('', (s) => s.definition('main', { name: 'web_items', kind: 'table' }))).toContain('CREATE INDEX web_by_name')
  })

  it('reads values, stops after enough rows and says what is wrong', async () => {
    expect((await run('SELECT id, customer, total, photo FROM web_orders ORDER BY id')).rows).toEqual([['1', 'Asha', '10.5', '0x01FF'], ['2', "it's Ravi", '20.25', null], ['3', 'Zoë', null, null]])
    const many = 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000) SELECT i FROM n'
    const some = await run(many, { maxRows: 7 })
    expect(some.rows).toHaveLength(7)
    expect(some.truncated).toBe(true)
    expect(some.columns[0]!.kind).toBe('number')
    expect((await run('SELECT id FROM web_orders ORDER BY id LIMIT 2;')).rows).toEqual([['1'], ['2']])
    expect((await run('SELECT id FROM web_orders ORDER BY id LIMIT 1 + 1 -- two')).rows).toHaveLength(2)
    expect((await run('VALUES (1), (2)')).rows).toHaveLength(2)
    await expect(run('SELECT nope FROM web_orders')).rejects.toThrow(/^no such column: nope/)
    const got: number[] = []
    await ws.catalog('', (s) => s.stream(many, { columns: () => {}, rows: async (rows) => { got.push(rows.length) } }, signal))
    expect(got.reduce((a, b) => a + b, 0)).toBe(5000)
    expect((await ws.readOnce('r', '', 'SELECT count(*) FROM web_orders', 5, signal)).rows).toEqual([['3']])
  })

  it('saves all changed rows or none', async () => {
    const detail = await look('web_orders')
    const change = (id: string, before: string, customer: string): RowChange => ({ type: 'update', key: { id }, before: { customer: before }, set: { customer } })
    expect(await ws.applyChanges('t', '', [change('1', 'Asha', 'Asha R'), change('2', "it's Ravi", 'Ravi')], detail)).toBe(2)
    await expect(ws.applyChanges('t', '', [change('1', 'Asha R', 'lost'), change('3', 'Zoe', 'nobody')], detail)).rejects.toThrow(/someone else/)
    expect((await run('SELECT customer FROM web_orders ORDER BY id')).rows).toEqual([['Asha R'], ['Ravi'], ['Zoë']])
    await expect(run('UPDATE web_orders SET total = -1 WHERE id = 1')).rejects.toThrow(/CHECK constraint failed/)
    expect((await run('DELETE FROM web_items WHERE order_id = 2')).affected).toBe(1)
  })

  it('designs a table, and imports into it', async () => {
    const draft = { ...blankTable('sqlite'), name: 'web_made', columns: [{ ...newColumn('sqlite'), name: 'id', type: 'integer', nullable: false, primaryKey: true }, { ...newColumn('sqlite'), name: 'note', type: 'text' }] }
    await ws.applySchema('', createTableSql('main', draft, 'sqlite'))
    const made = await look('web_made')
    const drawn = draftFrom(made, 'sqlite', '')
    await ws.applySchema('', alterTableSql('main', drawn, { ...drawn, columns: [...drawn.columns, { ...newColumn('sqlite'), name: 'more', type: 'text' }] }, 'sqlite'))
    const changed = await look('web_made')
    expect(changed.columns.map((c) => c.name)).toEqual(['id', 'note', 'more'])
    await expect(ws.applySchema('', ['ALTER TABLE web_made ADD COLUMN gone text', 'ALTER TABLE nope ADD COLUMN x text'])).rejects.toThrow(/no such table/)
    expect((await look('web_made')).columns).toHaveLength(3)
    const rows = Array.from({ length: 2500 }, (_, i) => [String(i + 1), `it's ${'x'.repeat(40)} ${i}`])
    expect(await ws.importRows('', changed, ['id', 'note'], (async function* () { yield rows })(), signal, () => {})).toBe(2500)
    expect((await run('SELECT count(*), max(id) FROM web_made')).rows).toEqual([['2500', '2500']])
  })

  it('writes a backup that restores', async () => {
    let script = ''
    const rows = await ws.backupRemote('', { write: async (t) => { script += t }, progress: () => {} }, signal)
    expect(rows).toBeGreaterThanOrEqual(2505)
    expect(script).not.toContain('_cf_')
    const before = (await run('SELECT group_concat(quote(customer) || quote(total) || quote(photo)) FROM web_orders')).rows
    for (const sql of ['DROP VIEW web_big', 'DROP TABLE web_items', 'DROP TABLE web_orders', 'DROP TABLE web_made']) await run(sql)
    const only = script.split(/;\n/).filter((s) => /web_|PRAGMA/.test(s)).join(';\n') + ';\n'
    await ws.restoreScript('', (async function* () { yield only })(), signal, () => {})
    expect((await run('SELECT group_concat(quote(customer) || quote(total) || quote(photo)) FROM web_orders')).rows).toEqual(before)
    expect((await run('SELECT count(*) FROM web_made')).rows).toEqual([['2500']])
    expect((await ws.catalog('', (s) => s.listObjects('main'))).some((o) => o.kind === 'trigger' && o.name === 'web_trim')).toBe(true)
  })

  it('copies tables to a file and back, and compares them', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'storelight-web-'))
    await writeFile(join(folder, 'local.sqlite'), '')
    const local = new Workspace(profileOf(join(folder, 'local.sqlite')), {})
    const [there, here] = [{ workspace: ws, database: '', schema: 'main' }, { workspace: local, database: '', schema: 'main' }]
    const request = { jobId: 'j', tables: ['web_orders', 'web_made'], existing: 'skip' as const, structureOnly: false, target: { connectionId: '', database: '', schema: '' } }
    try {
      expect((await copyTables(there, here, request, signal, () => {})).map((r) => [r.table, r.status, r.rows, r.error])).toEqual([['web_orders', 'copied', 3, undefined], ['web_made', 'copied', 2500, undefined]])
      await run('DELETE FROM web_made WHERE id < 2000')
      const report = await compareRows({ ...here, table: 'web_made' }, { ...there, table: 'web_made' }, [], signal, () => {})
      expect(JSON.stringify(report)).toContain('1999')
      await run('DROP TABLE web_made')
      expect((await copyTables(here, there, { ...request, tables: ['web_made'] }, signal, () => {})).map((r) => [r.table, r.status, r.rows, r.error])).toEqual([['web_made', 'copied', 2500, undefined]])
    } finally {
      await local.close()
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('is checked up', async () => {
    expect((await ws.catalog('', (s) => checkUp(s, 'sqlite', 'main'))).tables.map((t) => t.name)).toContain('web_orders')
  })

  it(d1 ? 'says that no transaction stays open' : 'keeps a transaction open', async () => {
    if (d1) return void (await expect(run("INSERT INTO web_orders (customer) VALUES ('x')", { manualCommit: true })).rejects.toThrow(/keeps no transaction open/))
    await run("INSERT INTO web_orders (id, customer) VALUES (50, 'x')", { manualCommit: true })
    expect(ws.hasOpenTransaction('t')).toBe(true)
    expect((await run('SELECT count(*) FROM web_orders WHERE id = 50')).rows).toEqual([['1']])
    await ws.endTransaction('t', 'rollback')
    expect(ws.hasOpenTransaction('t')).toBe(false)
    expect((await run('SELECT count(*) FROM web_orders WHERE id = 50')).rows).toEqual([['0']])
  })

  it('changes nothing when it may only read, and says when a token is wrong', async () => {
    const reader = new Workspace(profileOf(file, { readOnly: true }), { password: D1_TOKEN })
    try {
      await expect(reader.run('t', 'DELETE FROM web_orders', options)).rejects.toThrow(/read-only/)
      await expect(reader.catalog('', (s) => s.execute('DELETE FROM web_orders', { maxRows: 1 }))).rejects.toThrow(/read-only/)
    } finally { await reader.close() }
    if (!d1) return
    const stranger = new Workspace(profileOf(file), { password: 'wrong' })
    await expect(stranger.info('')).rejects.toMatchObject({ info: { code: 'AUTHENTICATION_FAILED' } })
    await stranger.close()
  })
})
