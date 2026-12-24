import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DynamoSession } from '../../src/core/dynamo'
import { Workspace } from '../../src/core/workspace'
import { createTableSql } from '../../src/shared/ddl'
import { formatter } from '../../src/shared/export'
import { TableGuess } from '../../src/shared/guess'
import { dropSql } from '../../src/shared/routines'
import type { BrowseRequest, Cell, ConnectionProfile, ResultColumn, RowChange } from '../../src/shared/types'

const profile = (extra: Partial<ConnectionProfile> = {}): ConnectionProfile => ({
  id: 'x', name: 'test', engine: 'dynamo', host: '127.0.0.1', port: 18000, user: 'test', database: '', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' },
  connectTimeoutMs: 8000, statementTimeoutMs: 0, ...extra,
})
const table = (name: string, keys: [string, string][], more = {}): string => `CreateTable ${JSON.stringify({
  TableName: name, BillingMode: 'PAY_PER_REQUEST', KeySchema: keys.map(([AttributeName], i) => ({ AttributeName, KeyType: i ? 'RANGE' : 'HASH' })), AttributeDefinitions: keys.map(([AttributeName, AttributeType]) => ({ AttributeName, AttributeType })), ...more,
})}`
const KINDS = `INSERT INTO "t-kinds" VALUE {'id': 1, 's': 'it''s', 'n': 12345678901234567890.123456789012345678, 'b': true, 'raw': \`{{AP8=}}\`, 'l': [1, 'x', null, {'deep': <<'z'>>}], 'm': {'a': {'b': 9007199254740993}}, 'ss': <<'p', 'q'>>, 'ns': <<1, 2.5>>, 'x': 'text', 'gone': null}`

describe('DynamoDB', () => {
  let ws: Workspace
  let place: string
  const run = async (sql: string, manualCommit = false) => {
    const report = await ws.run('tab', sql, { database: place, maxRows: 1000, manualCommit })
    const bad = report.outcomes.find((o) => o.error)
    if (bad) throw Object.assign(new Error(bad.error!.message), { info: bad.error })
    return report.outcomes.at(-1)!.results
  }
  const one = async (sql: string) => (await run(sql))[0]!
  const objects = ({ columns, rows }: { columns: ResultColumn[]; rows: Cell[][] }) => rows.map((r) => Object.fromEntries(columns.map((c, i) => [c.name, r[i]])))
  const request = (name: string, extra: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema: place, table: name, filters: [], rawWhere: '', sort: null, limit: 50, offset: 0, ...extra })
  const open = async (name: string, extra: Partial<BrowseRequest> = {}) => {
    const detail = await ws.describe(place, place, name)
    const page = await ws.browse('t', place, request(name, extra), detail)
    return { detail, page, rows: objects(page.result) }
  }
  const save = async (name: string, changes: RowChange[]) => ws.applyChanges('t', place, changes, await ws.describe(place, place, name))
  const names = async () => (await ws.catalog(place, (s) => s.listObjects(place))).map((o) => o.name).filter((n) => /^(?:t-|Made)/.test(n))

  beforeAll(async () => {
    ws = new Workspace(profile(), { password: 'test' })
    place = (await ws.connect()).database
    for (const name of await names()) await run(`DeleteTable { "TableName": "${name}" }`)
    await run([
      table('t-kinds', [['id', 'N']]), table('t-many', [['n', 'N']]), table('t-copied', [['n', 'N']]), table('t-bytes', [['k', 'B']]),
      table('t-orders', [['customer', 'S'], ['placed', 'S']], {
        AttributeDefinitions: ['customer', 'placed', 'status'].map((AttributeName) => ({ AttributeName, AttributeType: 'S' })),
        GlobalSecondaryIndexes: [{ IndexName: 'by-status', KeySchema: [{ AttributeName: 'status', KeyType: 'HASH' }], Projection: { ProjectionType: 'ALL' } }],
      }),
      KINDS, `INSERT INTO "t-kinds" VALUE {'id': 2, 'x': 5}`,
      `INSERT INTO "t-orders" VALUE {'customer': 'asha', 'placed': '2024-01-01', 'status': 'paid', 'total': 10.5}`, `INSERT INTO "t-orders" VALUE {'customer': 'asha', 'placed': '2024-01-02', 'status': 'new', 'total': 20}`,
      `INSERT INTO "t-orders" VALUE {'customer': 'ben', 'placed': '2024-01-03', 'status': 'paid', 'total': 30, 'note': 'call'}`,
      ...Array.from({ length: 5 }, (_, i) => `BatchWriteItem ${JSON.stringify({ RequestItems: { 't-many': Array.from({ length: 24 }, (_x, n) => ({ PutRequest: { Item: { n: { N: String(i * 24 + n) }, word: { S: `word ${(i * 24 + n) % 7}` } } } })) } })}`),
    ].join(';\n'))
  }, 60_000)
  afterAll(async () => { for (const name of await names()) await run(`DeleteTable { "TableName": "${name}" }`); await ws.close() }, 30_000)

  it('says what it is connected to, and what is not DynamoDB', async () => {
    expect(await ws.connect()).toMatchObject({ flavor: 'DynamoDB', encrypted: false, databases: [place] })
    for (const [extra, said] of [[{ port: 1 }, 'ECONNREFUSED'], [{ port: 19200 }, 'This is not DynamoDB'], [{ tls: { ...profile().tls, mode: 'require' as const } }, 'does not support encrypted']] as const) {
      const wrong = new Workspace(profile(extra), {})
      await expect(wrong.connect()).rejects.toThrow(said)
      await wrong.close()
    }
  }, 30_000)

  it('lists and describes tables, and makes them again', async () => {
    expect(await names()).toEqual(['t-bytes', 't-copied', 't-kinds', 't-many', 't-orders'])
    const orders = await ws.describe(place, place, 't-orders')
    expect(orders.columns.map((c) => [c.name, c.type, c.primaryKey, c.comment])).toEqual([['customer', 'string', true, 'Partition key'], ['placed', 'string', true, 'Sort key'], ['note', 'string', false, ''], ['status', 'string', false, 'Key of the index by-status'], ['total', 'number', false, '']])
    expect(orders).toMatchObject({ rowKey: ['customer', 'placed'], indexes: [{ name: 'Primary key', columns: ['customer', 'placed'] }, { name: 'by-status', columns: ['status'], method: 'Global' }] })
    const definition = await ws.catalog(place, (s) => s.definition(place, { name: 't-orders', kind: 'table' }))
    await run(definition.replace('"t-orders"', '"t-again"'))
    expect((await ws.describe(place, place, 't-again')).indexes).toEqual(orders.indexes)
    await ws.applySchema(place, [dropSql('dynamo', place, { name: 't-again', kind: 'table' })])
    expect(await names()).not.toContain('t-again')
    expect((await ws.catalog(place, (s) => s.columnNames(place)))['t-orders']).toEqual(['customer', 'placed', 'note', 'status', 'total'])
    await expect(ws.describe(place, place, 't-nothing')).rejects.toThrow('no such table')
  })

  it('shows every kind of value, and writes it back', async () => {
    const { rows, page } = await open('t-kinds', { filters: [{ column: 'id', op: '=', value: '1' }] })
    const shown = { b: 'true', gone: null, l: '[1, "x", null, {"deep": {"$set": ["z"]}}]', m: '{"a": {"b": 9007199254740993}}', n: '12345678901234567890.123456789012345678', ns: '[1, 2.5]', raw: '0x00ff', s: "it's", ss: '["p","q"]', x: '"text"' }
    expect(rows).toEqual([{ id: '1', ...shown }])
    expect(page.result.columns.find((c) => c.name === 'x')!.type).toBe('mixed')
    expect(await save('t-kinds', [{ type: 'insert', values: { id: '3', ...shown } }, { type: 'update', key: { id: '2' }, set: shown, before: Object.fromEntries(Object.keys(shown).map((k) => [k, k === 'x' ? '5' : null])) }])).toBe(2)
    expect((await open('t-kinds', { filters: [{ column: 'id', op: 'in', value: '2, 3' }] })).rows.map(({ id: _, ...r }) => r)).toEqual([shown, shown])
    // Longer than a statement can be, with a quote in it.
    const long = "it's ".repeat(5000)
    await save('t-kinds', [{ type: 'update', key: { id: '2' }, set: { s: long, m: JSON.stringify({ a: long }) }, before: { s: "it's" } }])
    const [read] = (await open('t-kinds', { filters: [{ column: 'id', op: '=', value: '2' }] })).rows
    expect(read!['s']).toBe(long)
    expect(JSON.parse(read!['m'] as string)).toEqual({ a: long })
    expect(await save('t-bytes', [{ type: 'insert', values: { k: '0x0001' } }])).toBe(1)
    expect(await save('t-bytes', [{ type: 'delete', key: { k: '0x0001' } }])).toBe(1)
    expect((await open('t-bytes')).rows).toEqual([])
  })

  it('goes through a table page by page', async () => {
    for (const rawWhere of ['', 'n >= 0']) {
      const seen: Cell[] = []
      for (let offset = 0; offset < 120; offset += 50) {
        const { page, rows } = await open('t-many', { offset, rawWhere })
        expect(page.hasMore).toBe(offset < 100)
        seen.push(...rows.map((r) => r['n']!))
      }
      expect(new Set(seen).size).toBe(120)
      expect((await open('t-many', { offset: 50, rawWhere })).rows.map((r) => r['n'])).toEqual(seen.slice(50, 100))
      // A tab that opens at a later page has nothing to go on from.
      const detail = await ws.describe(place, place, 't-many')
      const fresh = await ws.browse(`other${rawWhere}`, place, request('t-many', { offset: 100, rawWhere }), detail)
      expect(fresh.result.rows.map((r) => r[0])).toEqual(seen.slice(100))
      expect((await open('t-many', { limit: 60, offset: 60, rawWhere })).page.hasMore).toBe(false)
      expect(await ws.count('t', place, request('t-many', { rawWhere }), detail)).toBe('120')
    }
  })

  it('filters and sorts where DynamoDB can', async () => {
    const totals = async (extra: Partial<BrowseRequest>) => (await open('t-orders', extra)).rows.map((r) => r['total'])
    const asha = [{ column: 'customer', op: '=' as const, value: 'asha' }]
    expect(await totals({ filters: asha, sort: { column: 'placed', descending: true } })).toEqual(['20', '10.5'])
    expect(await totals({ filters: [{ column: 'note', op: 'is not null', value: '' }] })).toEqual(['30'])
    expect(await totals({ filters: [{ column: 'note', op: 'is null', value: '' }, { column: 'status', op: '!=', value: 'new' }] })).toEqual(['10.5'])
    expect(await totals({ rawWhere: '"total" > 25 -- large ones' })).toEqual(['30'])
    expect((await open('t-kinds', { filters: [{ column: 'ss', op: 'contains', value: 'p' }, { column: 'id', op: '=', value: '1' }] })).rows).toHaveLength(1)
    await expect(totals({ sort: { column: 'total', descending: true } })).rejects.toThrow('cannot sort by total')
  })

  it('saves all changes or none, and sees when someone else was faster', async () => {
    await run(`INSERT INTO "t-orders" VALUE {'customer': 'edit', 'placed': '1', 'total': 1}; INSERT INTO "t-orders" VALUE {'customer': 'edit', 'placed': '2', 'total': 2}`)
    const key = (placed: string) => ({ customer: 'edit', placed })
    const read = async () => objects(await one(`SELECT placed, total FROM "t-orders" WHERE customer = 'edit'`))
    const stale: RowChange[] = [{ type: 'update', key: key('1'), set: { total: '5' }, before: { total: '1' } }, { type: 'update', key: key('2'), set: { total: '6' }, before: { total: '9' } }]
    await expect(save('t-orders', stale)).rejects.toMatchObject({ message: expect.stringMatching(/changed or deleted by someone else[\s\S]*Nothing was saved/), info: { code: 'ROW_CONFLICT' } })
    await expect(save('t-orders', stale.slice(1))).rejects.toMatchObject({ info: { code: 'ROW_CONFLICT' } })
    expect(await read()).toEqual([{ placed: '1', total: '1' }, { placed: '2', total: '2' }])
    // An item that is gone does not come back, and one that is there is not written over.
    await expect(save('t-orders', [{ type: 'update', key: key('3'), set: { total: '6' }, before: { total: null } }])).rejects.toMatchObject({ info: { code: 'ROW_CONFLICT' } })
    await expect(save('t-orders', [{ type: 'insert', values: { ...key('1'), total: '7' } }])).rejects.toThrow('already an item with this key')
    await expect(save('t-orders', [{ type: 'insert', values: { ...key('1'), total: '7' } }, { type: 'delete', key: key('2') }])).rejects.toThrow('already an item with this key')
    expect(await save('t-orders', [{ type: 'delete', key: key('1') }, { type: 'insert', values: { ...key('4'), total: '4' } }, { type: 'update', key: key('2'), set: { total: null }, before: { total: '2' } }])).toBe(3)
    expect(await read()).toEqual([{ placed: '2', total: null }, { placed: '4', total: '4' }])
    const many = Array.from({ length: 101 }, (_, i): RowChange => ({ type: 'insert', values: { n: String(5000 + i) } }))
    await expect(save('t-many', many)).rejects.toThrow('at most 100 changes together')
    expect(await save('t-many', many.slice(1))).toBe(100)
    await save('t-many', many.slice(1).map((c): RowChange => ({ type: 'delete', key: { n: c.type === 'insert' ? c.values['n']! : '' } })))
  })

  it('runs statements and operations', async () => {
    expect((await one(`SELECT total, "customer" FROM "t-orders"."by-status" WHERE status = 'new'`))).toMatchObject({ columns: [{ name: 'total' }, { name: 'customer' }], rows: [['20', 'asha']], affected: null })
    expect((await one(`SELECT total, nope FROM "t-orders" WHERE customer = 'ben'`))).toMatchObject({ columns: [{ name: 'total' }, { name: 'nope' }], rows: [['30', null]] })
    expect((await ws.run('tab', 'SELECT * FROM "t-many"', { database: place, maxRows: 30, manualCommit: false })).outcomes[0]!.results[0]).toMatchObject({ truncated: true, rows: { length: 30 } })
    expect((await ws.run('tab', 'SELECT * FROM "t-many"', { database: place, maxRows: 120, manualCommit: false })).outcomes[0]!.results[0]).toMatchObject({ truncated: false, rows: { length: 120 } })
    expect((await one('Scan { "TableName": "t-many", "Select": "COUNT" }')).rows).toEqual([['120']])
    expect((await one('Scan { "TableName": "t-many", "Limit": 3 }')).rows).toHaveLength(3)
    expect(objects(await one('GetItem { "TableName": "t-many", "Key": { "n": { "N": "8" } } }'))).toEqual([{ n: '8', word: 'word 1' }])
    expect(objects(await one('ListTables')).map((r) => r['table'])).toContain('t-many')
    expect((await one('DescribeTable { "TableName": "t-many" }')).rows[0]![0]).toContain('"TableStatus": "ACTIVE"')
    expect(await one(`UPDATE "t-many" SET word = 'x' WHERE n = 1`)).toMatchObject({ affected: 1, columns: [] })
    expect(objects(await one(`UPDATE "t-many" SET word = 'word 1' WHERE n = 1 RETURNING ALL OLD *`))).toEqual([{ word: 'x', n: '1' }])
    expect(await one('DELETE FROM "t-many" WHERE n = 999')).toMatchObject({ affected: 0 })
    await run('PutItem { "TableName": "t-many", "Item": { "n": { "N": "999" } } }')
    expect(await one('DELETE FROM "t-many" WHERE n = 999;')).toMatchObject({ affected: 1, columns: [] })
    await expect(run('SELECT * FORM "t-many"')).rejects.toThrow("Statement wasn't well formed")
    await expect(run('Scan { TableName }')).rejects.toMatchObject({ info: { code: 'SYNTAX' } })
    await expect(run(`UPDATE "t-many" SET word = 'x' WHERE n = 998`)).rejects.toThrow('no item with this key')
  })

  it('makes several changes together between BEGIN and COMMIT', async () => {
    const there = async () => (await one('SELECT n FROM "t-many" WHERE n >= 700')).rows.length
    await run('BEGIN; INSERT INTO "t-many" VALUE {\'n\': 700}; INSERT INTO "t-many" VALUE {\'n\': 701}; ROLLBACK')
    expect(await there()).toBe(0)
    const report = await ws.run('tab', 'BEGIN; INSERT INTO "t-many" VALUE {\'n\': 700}; INSERT INTO "t-many" VALUE {\'n\': 701}', { database: place, maxRows: 10, manualCommit: false })
    expect(report.inTransaction).toBe(true)
    expect(report.outcomes.at(-1)!.results[0]!.notices[0]).toContain('waits for COMMIT')
    expect(await there()).toBe(0)
    await ws.endTransaction('tab', 'commit')
    expect(await there()).toBe(2)
    await expect(run('BEGIN; DELETE FROM "t-many" WHERE n = 700; INSERT INTO "t-many" VALUE {\'n\': 701}; COMMIT')).rejects.toThrow('already an item')
    expect(await there()).toBe(2)
    await run('DELETE FROM "t-many" WHERE n = 700; DELETE FROM "t-many" WHERE n = 701')
  })

  it('exports, and imports again', async () => {
    const detail = await ws.describe(place, place, 't-copied')
    const typed = { ...detail, columns: [...detail.columns, { ...detail.columns[0]!, name: 'word', type: 'string', kind: 'text' as const, primaryKey: false }] }
    const batches = async function* () { for (let i = 0; i < 2; i++) yield Array.from({ length: 500 }, (_, n) => [String(i * 500 + n), n % 2 ? `w${n}` : null]) }
    expect(await ws.importRows(place, typed, ['n', 'word'], batches(), new AbortController().signal, () => {})).toBe(1000)
    const rows: Cell[][] = []
    let columns: ResultColumn[] = []
    await ws.export(place, 'SELECT * FROM "t-copied"', { columns: (c) => { columns = c }, rows: async (r) => { rows.push(...r) } }, new AbortController().signal)
    expect(columns.map((c) => c.name)).toEqual(['n', 'word'])
    expect(rows).toHaveLength(1000)
    expect(rows.find((r) => r[0] === '1')).toEqual(['1', 'w1'])
    const bad = async function* () { yield [['2000', 'a'], ['2001', 'b'], ['5', 'b']] }
    await expect(ws.importRows(place, typed, ['n', 'word'], bad(), new AbortController().signal, () => {})).rejects.toThrow(/2 items were imported\. There is already an item/)
    const twice = async function* () { yield [['3000', 'a'], ['3000', 'b']] }
    await expect(ws.importRows(place, typed, ['n', 'word'], twice(), new AbortController().signal, () => {})).rejects.toThrow(/1 items were imported\. There is already an item/)
    const script = formatter('sql', 'dynamo', { schema: place, name: 't-copied' })
    const again = script.open(columns) + script.rows(rows.slice(0, 20).map((r) => [String(10_000 + Number(r[0])), r[1]!])) + script.close()
    await run(again)
    expect((await one('SELECT n FROM "t-copied" WHERE n >= 10000')).rows).toHaveLength(20)

    const given = ['name', 'n', 'price', 'at', 'ok', 'tags']
    const data = [['a', '1', '1.50', '2024-01-02 10:00:00', 'true', '["x"]'], ['b', '2', '2', '2024-01-03 10:00:00', 'false', null]]
    const guess = new TableGuess(given, 'dynamo')
    guess.add(data)
    const draft = guess.draft('Made')
    expect(draft.columns.map((c) => c.type)).toEqual(['string', 'string', 'number', 'number', 'string', 'boolean', 'map'])
    await ws.applySchema(place, createTableSql(place, draft, 'dynamo'))
    expect((await ws.describe(place, place, 'Made')).rowKey).toEqual(['id'])
  }, 60_000)

  it('stops, and stops by itself after the limit', async () => {
    const slow = ws.run('slow', Array(500).fill('SELECT * FROM "t-copied"').join(';\n'), { database: place, maxRows: 10_000, manualCommit: false })
    await new Promise((r) => setTimeout(r, 200))
    await ws.cancel('slow')
    const report = await slow
    expect(report.outcomes.length).toBeLessThan(500)
    expect(report.outcomes.at(-1)!.results[0]?.cancelled).toBe(true)
    const brief = new Workspace(profile({ statementTimeoutMs: 1 }), {})
    expect((await brief.run('b', 'SELECT * FROM "t-copied"', { database: '', maxRows: 10_000, manualCommit: false })).outcomes[0]!.error).toMatchObject({ code: 'TIMEOUT' })
    await brief.close()
  })

  it('refuses changes on a read-only connection', async () => {
    const only = new Workspace(profile({ readOnly: true }), {})
    for (const sql of ['DELETE FROM "t-many" WHERE n = 1', 'PutItem {}', 'DeleteTable { "TableName": "t-many" }', 'ExecuteStatement { "Statement": "DELETE FROM t" }']) await expect(only.run('r', sql, { database: place, maxRows: 1, manualCommit: false })).rejects.toThrow('read-only')
    expect((await only.readOnce('r', place, 'Scan { "TableName": "t-many", "Select": "COUNT" }', 10, new AbortController().signal)).rows).toEqual([['120']])
    await only.close()
  })
})

describe('a server that answers like AWS', () => {
  let server: Server
  let folder: string
  let answers: [number, object][] = []
  const seen: { authorization: string; token: string; target: string }[] = []
  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), 'dynamo-'))
    server = createServer((req, res) => {
      seen.push({ authorization: String(req.headers['authorization']), token: String(req.headers['x-amz-security-token'] ?? ''), target: String(req.headers['x-amz-target']) })
      const [status, body] = answers.shift() ?? [200, { TableNames: [] }]
      req.resume().on('end', () => res.writeHead(status, { 'content-type': 'application/x-amz-json-1.0' }).end(JSON.stringify(body)))
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  })
  afterAll(async () => { server.close(); server.closeAllConnections(); delete process.env['AWS_SHARED_CREDENTIALS_FILE']; delete process.env['AWS_CONFIG_FILE']; await rm(folder, { recursive: true, force: true }) })
  const open = (extra: Partial<ConnectionProfile> = {}) => DynamoSession.open({ profile: profile({ port: (server.address() as AddressInfo).port, tls: { ...profile().tls, mode: 'disable' }, ...extra }), secrets: { password: 's' }, database: '' })

  it('waits when it is asked for too much, and tries again', async () => {
    const session = await open()
    seen.length = 0
    answers = [[400, { __type: 'x#ProvisionedThroughputExceededException', message: 'slow' }], [400, { __type: 'x#ThrottlingException', message: 'slow' }], [200, { Items: [{ a: { N: '1' } }] }]]
    expect((await session.execute('SELECT a FROM t', { maxRows: 5 }))[0]!.rows).toEqual([['1']])
    expect(seen.map((s) => s.target)).toEqual(Array(3).fill('DynamoDB_20120810.ExecuteStatement'))
    answers = [[400, { __type: 'x#UnrecognizedClientException', message: 'The security token included in the request is invalid.' }]]
    await expect(session.execute('SELECT a FROM t', { maxRows: 5 })).rejects.toMatchObject({ info: { code: 'AUTHENTICATION_FAILED' } })
    await session.close()
  })

  it('signs in with a profile of the AWS tools', async () => {
    await writeFile(join(folder, 'credentials'), '[work]\naws_access_key_id = WORKKEY\naws_secret_access_key = x\naws_session_token = tok\n')
    await writeFile(join(folder, 'config'), '[profile work]\nregion = x\n[profile sso]\nsso_session = my\n')
    process.env['AWS_SHARED_CREDENTIALS_FILE'] = join(folder, 'credentials')
    process.env['AWS_CONFIG_FILE'] = join(folder, 'config')
    seen.length = 0
    const session = await open({ user: '', options: 'profile=work&region=eu-west-1' })
    expect(seen[0]).toMatchObject({ token: 'tok', authorization: expect.stringMatching(/Credential=WORKKEY\/\d{8}\/eu-west-1\/dynamodb/) })
    await session.close()
    await expect(open({ user: '', options: 'profile=nobody' })).rejects.toThrow('no AWS profile nobody')
    // The tool is not there, or knows nothing about it.
    await expect(open({ user: '', options: 'profile=sso' })).rejects.toThrow(/AWS command line tool|sign-in of the AWS profile sso/)
  })
})
