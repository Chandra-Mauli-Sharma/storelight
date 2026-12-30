import { generateKeyPairSync } from 'node:crypto'
import net from 'node:net'
import ssh2 from 'ssh2'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { listProcesses } from '../../src/core/activity'
import { copyTables } from '../../src/core/copy'
import { Workspace } from '../../src/core/workspace'
import { alterTableSql, createTableSql, draftFrom, newColumn, type TableDraft } from '../../src/shared/ddl'
import { TableGuess } from '../../src/shared/guess'
import { explainSql, readPlan } from '../../src/shared/plan'
import { callScript, dropSql, editScript, newScript } from '../../src/shared/routines'
import type { Cell, ConnectionProfile, CopyRequest, DbObject, ObjectKind, ResultSet, TableDetail } from '../../src/shared/types'

const profile = (change: Partial<ConnectionProfile> = {}): ConnectionProfile => ({
  id: 'x', name: 'x', engine: 'mssql', host: '127.0.0.1', port: 14331, user: 'sa', database: 'shop_test', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' },
  connectTimeoutMs: 15_000, statementTimeoutMs: 0, ...change,
})
const secrets = { password: 'Test-pw-1' }

describe('SQL Server', () => {
  let ws: Workspace
  const report = (sql: string, options: { tab?: string; manualCommit?: boolean; maxRows?: number } = {}) =>
    ws.run(options.tab ?? 't', sql, { database: '', maxRows: options.maxRows ?? 1000, manualCommit: options.manualCommit ?? false })
  const sets = async (sql: string): Promise<ResultSet[]> => {
    const { outcomes } = await report(sql)
    const failed = outcomes.find((o) => o.error)
    if (failed) throw new Error(`${failed.error!.message}\n${failed.sql}`)
    return outcomes.flatMap((o) => o.results)
  }
  const rows = async (sql: string): Promise<Cell[][]> => (await sets(sql)).findLast((r) => r.columns.length)?.rows ?? []
  const describeTable = (name: string): Promise<TableDetail> => ws.catalog('', (s) => s.describeTable('dbo', name))
  const objects = (): Promise<DbObject[]> => ws.catalog('', (s) => s.listObjects('dbo'))
  const find = async (name: string, kind: ObjectKind): Promise<DbObject> => (await objects()).find((o) => o.name === name && o.kind === kind)!
  const definition = (o: DbObject): Promise<string> => ws.catalog('', (s) => s.definition('dbo', o))

  beforeAll(async () => {
    const master = new Workspace(profile({ database: 'master' }), secrets)
    const { outcomes } = await master.run('t', "DROP DATABASE IF EXISTS shop_test;\nCREATE DATABASE shop_test", { database: '', maxRows: 1, manualCommit: false })
    expect(outcomes.map((o) => o.error)).toEqual([undefined, undefined])
    await master.close()
    ws = new Workspace(profile(), secrets)
    await sets(`CREATE SCHEMA sales
GO
CREATE TABLE customers (id int IDENTITY(1,1) PRIMARY KEY, email nvarchar(200) NOT NULL UNIQUE, name nvarchar(100), born date, balance decimal(30,10) NOT NULL DEFAULT 0, active bit NOT NULL DEFAULT 1, version rowversion);
CREATE TABLE orders (id bigint IDENTITY(1,1) PRIMARY KEY, customer_id int NOT NULL CONSTRAINT fk_customer REFERENCES customers (id) ON DELETE CASCADE, total money, doubled AS total * 2, placed datetime2(3) DEFAULT sysdatetime());
CREATE INDEX orders_customer ON orders (customer_id) INCLUDE (total) WHERE total > 0;
CREATE TABLE sales.targets (id int PRIMARY KEY);
CREATE TABLE no_key (a int, b nvarchar(20));
INSERT INTO customers (email, name, born, balance) VALUES (N'ana@example.com', N'Ana ñ 🎉', '1990-02-03', 12345678901234567890.0123456789), (N'bo@example.com', NULL, NULL, -0.5);
INSERT INTO orders (customer_id, total) VALUES (1, 19.99), (1, 5), (2, NULL);
GO
CREATE VIEW big_orders AS SELECT id, total FROM orders WHERE total > 10
GO
EXEC sp_addextendedproperty N'MS_Description', N'Where mail goes', N'SCHEMA', N'dbo', N'TABLE', N'customers', N'COLUMN', N'email'`)
  }, 120_000)
  afterAll(() => ws.close())

  it('connects with and without encryption, and says what is wrong', async () => {
    const info = await ws.connect()
    expect(info).toMatchObject({ flavor: 'SQL Server', encrypted: true, database: 'shop_test' })
    expect(info.schemas.slice(0, 2)).toEqual(['dbo', 'sales'])
    expect(info.databases).toContain('shop_test')
    const tls = (mode: ConnectionProfile['tls']['mode']) => new Workspace(profile({ tls: { mode, caPath: '', certPath: '', keyPath: '' } }), secrets)
    for (const mode of ['disable', 'require'] as const) {
      const other = tls(mode)
      expect((await other.connect()).encrypted).toBe(mode === 'require')
      await other.close()
    }
    await expect(tls('verify').connect()).rejects.toThrow(/certificate/i)
    await expect(new Workspace(profile(), { password: 'wrong' }).connect()).rejects.toThrow(/Login failed/)
    await expect(new Workspace(profile({ port: 1 }), secrets).connect()).rejects.toThrow(/ECONNREFUSED|refused/)
    await expect(new Workspace(profile({ database: 'nope' }), secrets).connect()).rejects.toThrow(/nope|Login failed/)
  })

  it('shows every value exactly', async () => {
    const values: [string, string | null][] = [
      ['CAST(12345678901234567890123456789012345678 AS decimal(38,0))', '12345678901234567890123456789012345678'],
      ['CAST(-0.00001 AS numeric(20,5))', '-0.00001'], ['CAST(1.50 AS decimal(9,2))', '1.50'], ['CAST(0 AS decimal(5,3))', '0.000'],
      ['CAST(922337203685477.5807 AS money)', '922337203685477.5807'], ['CAST(-922337203685477.5808 AS money)', '-922337203685477.5808'], ['CAST(-0.0001 AS smallmoney)', '-0.0001'],
      ['CAST(9223372036854775807 AS bigint)', '9223372036854775807'], ['CAST(255 AS tinyint)', '255'], ['CAST(1 AS bit)', '1'],
      ['CAST(0.1 AS real)', '0.1'], ['CAST(16777216 AS real)', '16777216'], ['CAST(0.1 AS float)', '0.1'],
      ["CAST('0001-01-01' AS date)", '0001-01-01'], ["CAST('9999-12-31' AS date)", '9999-12-31'], ["CAST('2000-02-29' AS date)", '2000-02-29'],
      ["CAST('23:59:59.9999999' AS time(7))", '23:59:59.9999999'], ["CAST('10:00' AS time(0))", '10:00:00'],
      ["CAST('1753-01-01T00:00:00.003' AS datetime)", '1753-01-01 00:00:00.003'], ["CAST('9999-12-31T23:59:59.997' AS datetime)", '9999-12-31 23:59:59.997'], ["CAST('2024-05-06T07:08:09.123' AS datetime)", '2024-05-06 07:08:09.123'],
      ["CAST('2079-06-06T23:59:00' AS smalldatetime)", '2079-06-06 23:59:00'],
      ["CAST('0001-01-01T00:00:00.0000001' AS datetime2)", '0001-01-01 00:00:00.0000001'], ["CAST('2024-05-06T07:08:09.12' AS datetime2(2))", '2024-05-06 07:08:09.12'],
      ["CAST('2024-01-01T01:30:00.5+05:30' AS datetimeoffset(3))", '2024-01-01 01:30:00.500 +05:30'], ["CAST('2024-01-01T23:30:00-08:00' AS datetimeoffset(0))", '2024-01-01 23:30:00 -08:00'],
      ["CAST('x' AS sql_variant)", 'x'], ['CAST(CAST(1.10 AS decimal(9,2)) AS sql_variant)', '1.10'], ["CAST(CAST('2024-05-06T07:08:09.12' AS datetime2(2)) AS sql_variant)", '2024-05-06 07:08:09.12'], ['CAST(CAST(5.5 AS money) AS sql_variant)', '5.5000'],
      ['0x00FF', '0x00FF'], ["N'🎉 ñ'", '🎉 ñ'], ["CAST('<a>1</a>' AS xml)", '<a>1</a>'], ["CAST('6F9619FF-8B86-D011-B42D-00C04FC964FF' AS uniqueidentifier)", '6F9619FF-8B86-D011-B42D-00C04FC964FF'],
      ["REPLICATE(CAST(N'ab' AS nvarchar(max)), 5000)", 'ab'.repeat(5000)],
      ...['decimal(9,2)', 'money', 'smallmoney', 'real', 'float', 'bit', 'int', 'date', 'time', 'datetime', 'smalldatetime', 'datetime2', 'datetimeoffset', 'nvarchar(max)', 'varbinary(5)', 'uniqueidentifier', 'xml', 'sql_variant'].map((t): [string, null] => [`CAST(NULL AS ${t})`, null]),
    ]
    const [set] = await sets(`SELECT ${values.map(([sql], i) => `${sql} AS c${i}`).join(', ')}`)
    expect(set!.rows[0]).toEqual(values.map(([, text]) => text))
    // Many rows arrive in several packets, so values are cut in two.
    const many = await rows('SELECT TOP (3000) CAST(ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS decimal(38,10)) / 7 FROM sys.all_columns a')
    expect(many.length).toBe(1000)
    expect(many[6]![0]).toMatch(/^1\.0+$/)
  })

  it('names the types of columns', async () => {
    const [set] = await sets("SELECT CAST(1 AS decimal(9,2)) a, CAST('x' AS nvarchar(20)) b, CAST('x' AS varchar(max)) c, CAST(1 AS smallint) d, CAST(1 AS real) e, CAST('2024-01-01' AS datetime2(3)) f, CAST(1 AS smallmoney) g, geography::Point(1, 2, 4326) h")
    expect(set!.columns.map((c) => `${c.type} ${c.kind}`)).toEqual(['numeric(9,2) number', 'nvarchar(20) text', 'varchar(max) text', 'smallint number', 'real number', 'datetime2(3) temporal', 'smallmoney number', 'geography binary'].map((s, i) => (i === 0 ? expect.stringMatching(/^(?:numeric|decimal)\(9,2\) number$/) : s)))
  })

  it('runs batches, blocks and several results', async () => {
    const all = await sets("DECLARE @a int = 1;\nSELECT @a AS a;\nSELECT 2 AS b, 3 AS c;\nPRINT 'hello'\nGO\nIF 1 = 1 BEGIN SELECT 4 AS d END\nGO\nUPDATE customers SET name = name; SELECT 5 AS e")
    expect(all.filter((r) => r.columns.length).map((r) => r.rows)).toEqual([[['1']], [['2', '3']], [['4']], [['5']]])
    expect(all[0]!.notices).toEqual(['hello'])
    expect(all.find((r) => r.affected !== null)!.affected).toBe(2)
  })

  it('points at the mistake', async () => {
    const { outcomes } = await report('SELECT 1;\n\nSELECT *\nFROM nothing_here')
    expect(outcomes[1]!.error).toMatchObject({ message: "Invalid object name 'nothing_here'.", code: '208' })
    expect(outcomes[1]!.error!.position).toBeGreaterThanOrEqual(0)
  })

  it('stops a read at the limit and keeps the connection', async () => {
    const { outcomes } = await report('SELECT a.name FROM sys.all_columns a CROSS JOIN sys.all_columns b', { maxRows: 10 })
    expect(outcomes[0]!.results[0]).toMatchObject({ truncated: true })
    expect(outcomes[0]!.results[0]!.rows).toHaveLength(10)
    expect(await rows('SELECT 1')).toEqual([['1']])
  })

  it('cancels, and gives up after the time limit', async () => {
    const work = report("WAITFOR DELAY '00:00:20'", { tab: 'slow' })
    await new Promise((r) => setTimeout(r, 400))
    await ws.cancel('slow')
    expect((await work).outcomes[0]!.error).toMatchObject({ code: 'CANCELLED' })
    expect((await report('SELECT 1', { tab: 'slow' })).outcomes[0]!.error).toBeUndefined()
    const limited = new Workspace(profile({ statementTimeoutMs: 1000 }), secrets)
    // It counts, because a wait ends early when the clock of the server is set forward, as it can be on a machine that has just started.
    const { outcomes } = await limited.run('t', 'DECLARE @n BIGINT = 0; WHILE @n < 9000000000 SET @n += 1', { database: '', maxRows: 1, manualCommit: false })
    expect(outcomes[0]!.error).toMatchObject({ code: 'TIMEOUT' })
    await limited.close()
  })

  it('holds and undoes transactions', async () => {
    const before = await rows('SELECT name FROM customers ORDER BY id')
    const one = await report("BEGIN UPDATE customers SET name = N'x' END", { tab: 'm', manualCommit: true })
    expect(one.outcomes[0]!.error).toBeUndefined()
    expect(one.inTransaction).toBe(true)
    await ws.endTransaction('m', 'rollback')
    const set = await report("SET NOCOUNT ON UPDATE customers SET name = N'x'", { tab: 'm', manualCommit: true })
    expect(set.inTransaction).toBe(true)
    await ws.endTransaction('m', 'rollback')
    expect(await rows('SELECT name FROM customers ORDER BY id')).toEqual(before)
    expect((await report('BEGIN TRAN; SELECT 1', { tab: 'm' })).inTransaction).toBe(true)
    await ws.endTransaction('m', 'commit')
    expect((await report('SELECT 1', { tab: 'm' })).inTransaction).toBe(false)
  })

  it('describes tables', async () => {
    const customers = await describeTable('customers')
    expect(customers.columns.map((c) => [c.name, c.type, c.nullable, c.default, c.primaryKey, c.autoIncrement, c.generated, c.comment])).toEqual([
      ['id', 'int', false, null, true, true, false, ''], ['email', 'nvarchar(200)', false, null, false, false, false, 'Where mail goes'], ['name', 'nvarchar(100)', true, null, false, false, false, ''],
      ['born', 'date', true, null, false, false, false, ''], ['balance', 'decimal(30,10)', false, '((0))', false, false, false, ''], ['active', 'bit', false, '((1))', false, false, false, ''],
      ['version', 'timestamp', false, null, false, false, true, ''],
    ])
    expect(customers.rowKey).toEqual(['id'])
    expect(customers.referencedBy).toMatchObject([{ table: 'orders', columns: ['customer_id'] }])
    const orders = await describeTable('orders')
    expect(orders.foreignKeys).toMatchObject([{ name: 'fk_customer', refSchema: 'dbo', refTable: 'customers', onDelete: 'CASCADE' }])
    expect(orders.indexes.find((i) => i.name === 'orders_customer')).toMatchObject({ columns: ['customer_id'], method: 'nonclustered, filtered' })
    expect((await find('customers', 'table')).rowEstimate).toBe(2)
    expect((await ws.catalog('', (s) => s.diagram('dbo'))).keys).toHaveLength(1)
    expect((await ws.catalog('', (s) => s.columnNames('dbo')))['big_orders']).toEqual(['id', 'total'])
    // What it writes for a table makes the same table.
    const sql = (await definition(await find('orders', 'table'))).replaceAll('orders', 'orders_two').replaceAll('fk_customer', 'fk_two').replace(/CONSTRAINT \[PK[^\]]+\]/, 'CONSTRAINT [pk_two]')
    await sets(sql)
    const two = await describeTable('orders_two')
    expect(two.columns).toEqual(orders.columns)
    expect(await definition(await find('orders_two', 'table'))).toContain('INCLUDE ([total]) WHERE ([total]>(0))')
    await sets('DROP TABLE orders_two')
  })

  it('browses, filters, finds and counts', async () => {
    const detail = await describeTable('customers')
    const request = { schema: 'dbo', table: 'customers', filters: [], rawWhere: '', sort: null, limit: 1, offset: 0 }
    const page = await ws.browse('b', '', request, detail)
    expect(page.hasMore).toBe(true)
    expect((await ws.browse('b', '', { ...request, offset: 1 }, detail)).result.rows[0]![1]).toBe('bo@example.com')
    expect(await ws.count('b', '', request, detail)).toBe('2')
    const found = await ws.find('b', '', detail, { text: 'ANA', exact: false })
    expect(found.map((f) => f.column)).toEqual(['email', 'name'])
  })

  it('edits rows, all or none, and says when a row was changed', async () => {
    const detail = await describeTable('customers')
    const tricky = "it's \\\n 🎉 'quoted' -- not a comment"
    const change = (values: Record<string, string | null>) => ({ type: 'insert', values }) as Parameters<Workspace['applyChanges']>[2][number]
    expect(await ws.applyChanges('e', '', [change({ email: 'c@example.com', name: tricky, balance: '0.1234567891' }), change({ id: '500', email: 'd@example.com' })], detail)).toBe(2)
    expect(await rows("SELECT name, balance FROM customers WHERE email = 'c@example.com'")).toEqual([[tricky, '0.1234567891']])
    expect(await rows("SELECT id FROM customers WHERE email = 'd@example.com'")).toEqual([['500']])
    // After an error the numbering setting must not stay on.
    await expect(ws.applyChanges('e', '', [change({ id: '501', email: 'e@example.com', born: 'not a date' })], detail)).rejects.toThrow(/conver/i)
    await ws.applyChanges('e', '', [change({ email: 'f@example.com' })], detail)
    await expect(ws.applyChanges('e', '', [change({ email: 'g@example.com' }), change({ email: 'g@example.com' })], detail)).rejects.toThrow(/duplicate/i)
    expect(await rows("SELECT count(*) FROM customers WHERE email = 'g@example.com'")).toEqual([['0']])
    await sets('DELETE FROM customers WHERE id > 2')
  })

  it('knows which results can be edited', async () => {
    const source = async (sql: string) => ws.resultSource('', sql, (await sets(sql)).findLast((r) => r.columns.length)!.columns)
    expect(await source('SELECT TOP (5) id, name AS n, 1 AS one FROM customers ORDER BY id')).toMatchObject({ columns: ['id', 'name', null] })
    expect(await source('SELECT id FROM big_orders')).toHaveProperty('why')
    expect(await source('SELECT a FROM no_key')).toMatchObject({ why: expect.stringContaining('no primary key') })
    expect(await source('SELECT id FROM master.dbo.spt_values s CROSS JOIN customers')).toHaveProperty('why')
    const away = (await sets('USE master; SELECT id FROM shop_test.dbo.customers'))[1]!
    expect(await ws.resultSource('', 'SELECT id FROM customers', away.columns)).toHaveProperty('why')
    await sets('USE shop_test')
  })

  it('exports every row', async () => {
    let count = 0
    await ws.export('', 'SELECT TOP (20000) a.name, a.column_id FROM sys.all_columns a CROSS JOIN (VALUES (1), (2), (3)) b (n)', {
      columns: (c) => expect(c.map((x) => x.name)).toEqual(['name', 'column_id']),
      rows: async (r) => { count += r.length; await new Promise((done) => setImmediate(done)) },
    }, new AbortController().signal)
    expect(count).toBe(20_000)
    const stop = new AbortController()
    await expect(ws.export('', 'SELECT a.name FROM sys.all_columns a CROSS JOIN sys.all_columns b', { columns: () => {}, rows: () => { stop.abort(); return Promise.resolve() } }, stop.signal)).rejects.toThrow()
  })

  it('designs a table', async () => {
    const draft: TableDraft = {
      name: 'made', columns: [
        { ...newColumn('mssql'), name: 'id', type: 'int', nullable: false, primaryKey: true, autoIncrement: true }, { ...newColumn('mssql'), name: 'title', default: "N'new'", comment: "It's a title" },
        { ...newColumn('mssql'), name: 'old one', type: 'int', default: '7' }, { ...newColumn('mssql'), name: 'customer', type: 'int' },
      ], indexes: [{ id: 'i', from: null, name: '', columns: ['title'], unique: false }],
      keys: [{ id: 'k', from: null, name: 'made_customer', columns: ['customer'], refSchema: 'dbo', refTable: 'customers', refColumns: ['id'], onDelete: 'SET NULL' }],
    }
    await ws.applySchema('', createTableSql('dbo', draft, 'mssql'))
    await sets("INSERT INTO made (title) VALUES (N'5')")
    const detail = await describeTable('made')
    expect(detail.columns[1]).toMatchObject({ type: 'nvarchar(255)', default: "(N'new')", comment: "It's a title" })
    const before = draftFrom(detail, 'mssql', '')
    const after = structuredClone(before)
    after.name = 'remade'
    Object.assign(after.columns[1]!, { name: 'heading', type: 'nvarchar(50)', nullable: false, comment: 'Changed' })
    after.columns.splice(2, 1)
    after.columns.push({ ...newColumn('mssql'), name: 'extra', type: 'bit', nullable: false, default: '1' })
    after.indexes = []
    after.keys = []
    await ws.applySchema('', alterTableSql('dbo', before, after, 'mssql'))
    const now = await describeTable('remade')
    expect(now.columns.map((c) => [c.name, c.type, c.nullable, c.default, c.comment])).toEqual([
      ['id', 'int', false, null, ''], ['heading', 'nvarchar(50)', false, "(N'new')", 'Changed'], ['customer', 'int', true, null, ''], ['extra', 'bit', false, '((1))', ''],
    ])
    expect([now.foreignKeys, now.indexes.length]).toEqual([[], 1])
    // A failure undoes all of it.
    const bad = structuredClone(draftFrom(now, 'mssql', ''))
    const worse = structuredClone(bad)
    worse.columns.push({ ...newColumn('mssql'), name: 'fine', type: 'int' }, { ...newColumn('mssql'), name: 'broken', type: 'no_such_type' })
    await expect(ws.applySchema('', alterTableSql('dbo', bad, worse, 'mssql'))).rejects.toThrow(/no_such_type/)
    expect((await describeTable('remade')).columns).toHaveLength(4)
  })

  it('edits, runs and drops what is written in SQL', async () => {
    await sets(`CREATE PROCEDURE add_up @a int, @b decimal(9,2) = 1, @sum decimal(9,2) OUTPUT AS BEGIN SET @sum = @a + @b; SELECT @a AS a; END
GO
CREATE FUNCTION twice(@n int) RETURNS int AS BEGIN RETURN @n * 2; END
GO
CREATE FUNCTION upto(@n int) RETURNS TABLE AS RETURN SELECT id FROM customers WHERE id <= @n
GO
-- keeps names tidy
create   trigger tidy on customers after update as begin set nocount on; end`)
    const procedure = await find('add_up', 'procedure')
    expect(procedure.signature).toBe('@a int, @b decimal(9,2), @sum decimal(9,2) OUTPUT')
    const call = callScript('mssql', 'dbo', procedure).replace(':a', '2').replace(':b', '3.5')
    expect(await rows(call)).toEqual([['5.50']])
    const twice = await find('twice', 'function')
    expect(await rows(callScript('mssql', 'dbo', twice).replace(':n', '4'))).toEqual([['8']])
    const upto = await find('upto', 'function')
    expect(await rows(callScript('mssql', 'dbo', upto).replace(':n', '1'))).toEqual([['1']])
    await sets(editScript('mssql', 'dbo', twice, await definition(twice)).replace('* 2', '* 3'))
    expect(await rows('SELECT dbo.twice(2)')).toEqual([['6']])
    const tidy = await find('tidy', 'trigger')
    expect(tidy.table).toBe('customers')
    const script = editScript('mssql', 'dbo', tidy, await definition(tidy))
    expect(script).toContain('-- keeps names tidy\nCREATE OR ALTER trigger [dbo].[tidy] on customers')
    await sets(script)
    const view = await find('big_orders', 'view')
    await sets(editScript('mssql', 'dbo', view, await definition(view)).replace('> 10', '> 1'))
    expect(await rows('SELECT count(*) FROM big_orders')).toEqual([['2']])
    await ws.applySchema('', [tidy, procedure, twice, upto].map((o) => dropSql('mssql', 'dbo', o)))
    expect((await objects()).filter((o) => !['table', 'view'].includes(o.kind))).toEqual([])
    await sets('CREATE TABLE some_table (id bigint PRIMARY KEY, some_column nvarchar(20))')
    for (const kind of ['function', 'procedure', 'trigger'] as const) await sets(newScript('mssql', 'dbo', kind))
    await sets("INSERT INTO some_table VALUES (1, N'  a  ')")
    expect(await rows('SELECT some_column FROM some_table')).toEqual([['a']])
  })

  it('shows plans and never leaves the setting on', async () => {
    for (const analyze of [false, true]) {
      const [set] = await sets(explainSql('SELECT c.name, count(*) FROM customers c JOIN orders o ON o.customer_id = c.id GROUP BY c.name', 'mssql', analyze))
      const plan = readPlan(set!.columns.map((c) => c.name), set!.rows as (string | null)[][], 'mssql')
      const flat = (nodes: typeof plan): typeof plan => nodes.flatMap((x) => [x, ...flat(x.children)])
      expect(flat(plan).some((x) => /Scan|Seek/.test(x.title) && /on (?:customers|orders)/.test(x.title))).toBe(true)
      expect(flat(plan).some((x) => x.actualRows !== null)).toBe(analyze)
      expect(await rows('SELECT 1')).toEqual([['1']])
    }
    const { outcomes } = await report(explainSql('SELECT * FROM nothing_here', 'mssql', false))
    expect(outcomes[0]!.error!.message).toContain('nothing_here')
    expect(await rows('SELECT 1')).toEqual([['1']])
  })

  it('lists what the server runs', async () => {
    const other = new Workspace(profile(), secrets)
    await other.run('t', 'BEGIN TRAN; UPDATE customers SET name = name', { database: '', maxRows: 1, manualCommit: false })
    const waiting = report('UPDATE customers SET name = name', { tab: 'w' })
    await new Promise((r) => setTimeout(r, 700))
    const list = await ws.catalog('', (s) => listProcesses(s, 'mssql'))
    const blocked = list.find((p) => p.blockedBy.length)!
    expect(blocked).toMatchObject({ state: 'running', detail: 'Waiting for a lock', app: 'Storelight' })
    expect(list.find((p) => p.id === blocked.blockedBy[0])).toMatchObject({ state: 'transaction' })
    await other.close()
    expect((await waiting).outcomes[0]!.error).toBeUndefined()
  })

  it('reads once without keeping a change, and refuses changes when read-only', async () => {
    const set = await ws.readOnce('ai', '', 'SELECT count(*) FROM customers', 10, new AbortController().signal)
    expect(set.rows).toEqual([['2']])
    const only = new Workspace(profile({ readOnly: true }), secrets)
    for (const sql of ['DELETE FROM customers', 'SELECT 1 DELETE FROM customers', 'WITH x AS (SELECT 1 a) DELETE FROM customers', 'SELECT * INTO t2 FROM customers', "EXEC('DELETE FROM customers')", "SET NOCOUNT ON DROP TABLE customers", "SELECT * FROM OPENROWSET('x', 'y', 'z')", 'IF 1 = 1 DELETE FROM customers', "add_up 1, 2"]) {
      await expect(only.run('t', sql, { database: '', maxRows: 1, manualCommit: false }), sql).rejects.toThrow(/read-only/i)
    }
    await only.close()
  })

  it('makes a table for the rows of a file', async () => {
    const guess = new TableGuess(['id', 'price', 'ok', 'at', 'note'], 'mssql')
    const data = [['1', '1.25', 'true', '2024-01-01 10:00', 'a'], ['2', '100', 'false', '2024-01-02 11:00:00.123456', null]]
    guess.add(data)
    await ws.applySchema('', createTableSql('dbo', guess.draft('from_file'), 'mssql'))
    expect((await describeTable('from_file')).columns.map((c) => c.type)).toEqual(['bigint', 'decimal(9,2)', 'bit', 'datetime2(7)', 'nvarchar(255)'])
  })

  it('works through SSH, encrypted, and stops there too', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'pkcs1', format: 'pem' } })
    const server = new ssh2.Server({ hostKeys: [privateKey] }, (client) => {
      client.on('error', () => {}).on('authentication', (ctx) => ctx.accept()).on('ready', () => client.on('tcpip', (accept, _reject, info) => {
        const channel = accept()
        const socket = net.connect(info.destPort, info.destIP).on('error', () => channel.close())
        channel.on('error', () => socket.destroy())
        channel.pipe(socket).pipe(channel)
      }))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const ssh = { ...profile().ssh, enabled: true, host: '127.0.0.1', port: (server.address() as net.AddressInfo).port, user: 'me', auth: 'password' as const }
    const all = { ...secrets, sshPassword: 'x' }
    const error = await new Workspace(profile({ ssh }), all).connect().catch((e: { info: unknown }) => e.info)
    expect(error).toMatchObject({ code: 'SSH_HOST_KEY_UNKNOWN' })
    const { fingerprint } = (error as { data: { fingerprint: string } }).data
    const tunnelled = new Workspace(profile({ ssh: { ...ssh, trustedFingerprint: fingerprint } }), all)
    expect((await tunnelled.connect()).encrypted).toBe(true)
    const job = tunnelled.run('t', "WAITFOR DELAY '00:00:20'", { database: '', maxRows: 1, manualCommit: false })
    // Until the statement is on its way through the tunnel, there is nothing to stop.
    await new Promise((r) => setTimeout(r, 500))
    await tunnelled.cancel('t')
    expect((await job).outcomes[0]!.error).toMatchObject({ code: 'CANCELLED' })
    await tunnelled.close()
    server.close()
  })

  describe('copies', () => {
    const others = [{ name: 'MySQL', engine: 'mysql', port: 33061, user: 'root', schema: 'mssql_copy' }, { name: 'MariaDB', engine: 'mysql', port: 33062, user: 'root', schema: 'mssql_copy' }, { name: 'PostgreSQL', engine: 'postgres', port: 54321, user: 'postgres', schema: 'mssql_copy' }] as const
    const request = (table: string): CopyRequest => ({ jobId: 'j', tables: [table], target: { connectionId: 'x', database: '', schema: '' }, existing: 'add', structureOnly: false })
    it.each(others)('to $name and back, exactly', async ({ engine, port, user, schema }) => {
      const other = new Workspace(profile({ engine, port, user, database: engine === 'postgres' ? 'shop' : '' }), { password: 'testpw' })
      const there = async (sql: string) => {
        const { outcomes } = await other.run('t', sql, { database: '', maxRows: 100, manualCommit: false })
        expect(outcomes.map((o) => o.error)).toEqual(outcomes.map(() => undefined))
        return outcomes.at(-1)!.results[0]!.rows
      }
      await there(engine === 'mysql' ? `DROP DATABASE IF EXISTS ${schema}; CREATE DATABASE ${schema}` : `DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`)
      await sets(`DROP TABLE IF EXISTS every_type; CREATE TABLE every_type (id int IDENTITY(1,1) PRIMARY KEY, a bigint, b decimal(30,10), c money, d bit NOT NULL DEFAULT 1, e nvarchar(50) DEFAULT N'x', f nvarchar(max), g varbinary(max), h date, i datetime2(3), j datetimeoffset(0), k uniqueidentifier, l float, m tinyint);
SET IDENTITY_INSERT every_type ON; INSERT INTO every_type (id, a, b, c, d, e, f, g, h, i, j, k, l, m) VALUES (3, 9223372036854775807, 12345678901234567890.0123456789, -1.2345, 0, N'ñ 🎉', N'back\\slash', 0x00FF, '2024-02-29', '2024-01-01T10:00:00.123', '2024-01-01T01:30:00+05:30', '6F9619FF-8B86-D011-B42D-00C04FC964FF', 0.1, 255), (7, NULL, NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL); SET IDENTITY_INSERT every_type OFF`)
      const here = { workspace: ws, database: 'shop_test', schema: 'dbo' }
      const place = { workspace: other, database: engine === 'postgres' ? 'shop' : schema, schema }
      const out = await copyTables(here, place, request('every_type'), new AbortController().signal, () => {})
      expect(out).toMatchObject([{ status: 'copied', rows: 2 }])
      const copied = await there(`SELECT * FROM ${schema}.every_type ORDER BY id`)
      expect(copied[0]!.slice(0, 4)).toEqual(['3', '9223372036854775807', '12345678901234567890.0123456789', '-1.2345'])
      expect(String(copied[0]![10])).toContain('2023-12-31 20:00:00')
      await sets('CREATE SCHEMA back_' + port)
      const back = await copyTables(place, { ...here, schema: `back_${port}` }, request('every_type'), new AbortController().signal, () => {})
      expect(back).toMatchObject([{ status: 'copied', rows: 2 }])
      const columns = 'id, a, b, c, d, e, f, g, h, i, k, l, m'
      expect(await rows(`SELECT ${columns} FROM back_${port}.every_type ORDER BY id`)).toEqual(await rows(`SELECT ${columns} FROM every_type ORDER BY id`))
      await other.close()
    }, 60_000)
    it('refuses to round', async () => {
      const pg = new Workspace(profile({ engine: 'postgres', port: 54321, user: 'postgres', database: 'shop' }), { password: 'testpw' })
      await pg.run('t', 'DROP TABLE IF EXISTS public.long_numbers; CREATE TABLE public.long_numbers (id int PRIMARY KEY, n numeric); INSERT INTO public.long_numbers VALUES (1, 0.1234567890123456789012345)', { database: '', maxRows: 1, manualCommit: false })
      const [result] = await copyTables({ workspace: pg, database: 'shop', schema: 'public' }, { workspace: ws, database: 'shop_test', schema: 'dbo' }, request('long_numbers'), new AbortController().signal, () => {})
      expect(result).toMatchObject({ status: 'failed', error: expect.stringContaining('more decimals') })
      expect(await find('long_numbers', 'table')).toBeUndefined()
      await pg.run('t', 'DROP TABLE public.long_numbers', { database: '', maxRows: 1, manualCommit: false })
      await pg.close()
    })
  })
})
