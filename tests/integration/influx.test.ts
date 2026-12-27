import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import { dropSql } from '../../src/shared/routines'
import type { BrowseRequest, ConnectionProfile, ResultColumn } from '../../src/shared/types'

/** The same is expected of all three kinds of server, which only share InfluxQL. */
describe.each([
  { major: 1, port: 18086, user: 'root', password: 'testpw' },
  { major: 2, port: 18087, user: '', password: 'testtoken' },
  { major: 3, port: 18088, user: '', password: '' },
])('InfluxDB $major', ({ major, port, user, password }) => {
  const spaces: Workspace[] = []
  const open = (more: Partial<ConnectionProfile> = {}, secret = password): Workspace => {
    const space = new Workspace({
      id: randomUUID(), name: 'test', engine: 'influx', host: '127.0.0.1', port, user, database: 'shop', environment: 'development', readOnly: false,
      tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 5000, statementTimeoutMs: 0, ...more,
    }, secret ? { password: secret } : {})
    spaces.push(space)
    return space
  }
  const db = open()
  const M = `temp ${process.pid}`
  const Q = `"${M}"`
  const run = async (script: string, on = db, maxRows = 1000) => (await on.run('t', script, { database: 'shop', maxRows, manualCommit: false })).outcomes
  const one = async (sql: string, on = db, maxRows = 1000) => { const o = (await run(sql, on, maxRows)).at(-1)!; if (o.error) throw new Error(o.error.message); return o.results[0]! }
  const ask = (more: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema: 'shop', table: M, filters: [], rawWhere: '', sort: null, limit: 2, offset: 0, ...more })
  const page = async (more: Partial<BrowseRequest> = {}) => db.browse('b', 'shop', ask(more), await db.describe('shop', 'shop', M))
  const line = M.replaceAll(' ', '\\ ')

  beforeAll(async () => {
    // Version 3 has no setting for a first database, and makes one with the first point.
    if (major === 3) expect((await fetch(`http://127.0.0.1:${port}/api/v3/write_lp?db=shop`, { method: 'POST', body: 'seed v=1' })).ok).toBe(true)
    expect((await one(`INSERT ${line},room=kitchen,city=Pune value=21.5,ok=true,note="it's; \\"warm\\" 100%",n=9007199254740993i 1767225600000000001\n${line},room=hall value=19 1767225660000000000\n${line},room=attic value=5,n=2i 1767225720000000000`)).affected).toBe(3)
  })
  afterAll(async () => {
    await run(dropSql('influx', 'shop', { name: M, kind: 'table' }))
    await Promise.all(spaces.map((s) => s.close()))
  })

  it('connects and looks around', async () => {
    const info = await db.connect()
    expect(info).toMatchObject({ flavor: 'InfluxDB', database: 'shop' })
    expect(info.version.startsWith(`${major}.`)).toBe(true)
    expect(info.databases).toContain('shop')
    expect((await db.catalog('shop', (s) => s.listObjects('shop'))).map((o) => o.name)).toContain(M)
    const detail = await db.describe('shop', 'shop', M)
    expect(detail.columns.map((c) => `${c.name} ${c.type}`)).toEqual(['time time', 'city tag', 'room tag', 'n integer', 'note string', 'ok boolean', 'value float'])
    expect((await db.catalog('shop', (s) => s.columnNames('shop')))[M]).toContain('room')
    await expect(db.describe('shop', 'shop', 'nothing')).rejects.toThrow('no longer exists')
    await expect(open({ database: 'nothing' }).connect()).rejects.toThrow('no database')
    if (password) await expect(open({}, 'wrong').connect()).rejects.toMatchObject({ info: { code: 'AUTHENTICATION_FAILED' } })
  })

  it('browses, filters and counts', async () => {
    const first = await page()
    expect(first.hasMore).toBe(true)
    expect(first.result.rows.map((r) => r[2])).toEqual(['attic', 'hall'])
    const last = await page({ offset: 2 })
    expect(last.hasMore).toBe(false)
    expect(last.result.rows[0]!.slice(1)).toEqual(['Pune', 'kitchen', '9007199254740993', `it's; "warm" 100%`, 'true', '21.5'])
    expect(last.result.rows[0]![0]).toContain('2026-01-01T00:00:00.000000001')
    const rooms = async (more: Partial<BrowseRequest>) => (await page({ limit: 10, ...more })).result.rows.map((r) => r[2])
    expect(await rooms({ sort: { column: 'time', descending: false } })).toEqual(['kitchen', 'hall', 'attic'])
    expect(await rooms({ filters: [{ column: 'room', op: 'contains', value: 'IT' }] })).toEqual(['kitchen'])
    expect(await rooms({ filters: [{ column: 'note', op: 'contains', value: '100%' }] })).toEqual(['kitchen'])
    expect(await rooms({ filters: [{ column: 'note', op: '=', value: `it's; "warm" 100%` }] })).toEqual(['kitchen'])
    expect(await rooms({ filters: [{ column: 'room', op: 'in', value: 'hall, attic' }, { column: 'value', op: '>', value: '10' }] })).toEqual(['hall'])
    expect(await rooms({ filters: [{ column: 'city', op: 'is null', value: '' }] })).toEqual(['attic', 'hall'])
    expect(await rooms({ filters: [{ column: 'ok', op: '=', value: 'true' }] })).toEqual(['kitchen'])
    expect(await rooms({ filters: [{ column: 'time', op: '>=', value: '2026-01-01 00:01:00' }] })).toEqual(['attic', 'hall'])
    expect(await rooms({ filters: [{ column: 'time', op: 'starts with', value: '2026-01-01' }] })).toHaveLength(3)
    expect(await rooms({ rawWhere: `value > 10 AND room = 'hall'` })).toEqual(['hall'])
    const detail = await db.describe('shop', 'shop', M)
    expect(await db.count('b', 'shop', ask(), detail)).toBe('3')
    expect(await db.count('b', 'shop', ask({ filters: [{ column: 'room', op: '=', value: 'nowhere' }] }), detail)).toBe('0')
  })

  it('runs queries', async () => {
    const mean = await one(`SELECT mean(value) FROM ${Q} WHERE time >= '2026-01-01T00:00:00Z' AND time < '2026-01-01T00:05:00Z' GROUP BY time(1m), room fill(none)`)
    expect(mean.columns.map((c: ResultColumn) => [c.name, c.kind])).toEqual([['room', 'text'], ['time', 'temporal'], ['mean', 'number']])
    expect(mean.rows).toHaveLength(3)
    expect((await one(`SELECT value, room FROM ${Q} WHERE time > 0 ORDER BY time`)).rows).toHaveLength(3)
    const cut = await one(`SELECT value FROM ${Q}`, db, 2)
    expect([cut.rows.length, cut.truncated]).toEqual([2, true])
    expect((await one('SHOW TAG KEYS')).columns[0]!.name).toBe('measurement')
    expect((await one(`EXPLAIN SELECT value FROM ${Q}`)).rows.length).toBeGreaterThan(0)
    expect((await run('SELECT value FRM x'))[0]!.error!.message).not.toContain('{')
    const two = await run(`SELECT value FROM ${Q} WHERE room =~ /^(hall|';)$/; SHOW DATABASES`)
    expect(two.map((o) => o.results[0]!.rows.length > 0)).toEqual([true, true])
  })

  it('edits, adds and deletes points', async () => {
    const detail = await db.describe('shop', 'shop', M)
    const [attic] = (await page({ limit: 1 })).result.rows as string[][]
    const key = Object.fromEntries(detail.rowKey.map((k) => [k, attic![detail.columns.findIndex((c) => c.name === k)]!]))
    await db.applyChanges('e', 'shop', [{ type: 'update', key, set: { value: '6.5', note: 'a\nb' }, before: { value: '5', note: null } }], detail)
    expect((await page({ limit: 1 })).result.rows[0]!.slice(1)).toEqual(['', 'attic', '2', major === 3 ? 'a\nb' : expect.stringMatching(/^a(\n|\\n)b$/), null, '6.5'])
    await db.applyChanges('e', 'shop', [{ type: 'insert', values: { room: 'shed, old', value: '1' } }], detail)
    expect((await page({ limit: 1 })).result.rows[0]![2]).toBe('shed, old')
    if (major === 3) return expect(db.applyChanges('e', 'shop', [{ type: 'delete', key }], detail)).rejects.toThrow('cannot delete points')
    if (major === 2) return
    const [shed] = (await page({ limit: 1 })).result.rows as string[][]
    await db.applyChanges('e', 'shop', [{ type: 'delete', key: { time: shed![0]!, city: '', room: 'shed, old' } }], detail)
    expect(await db.count('b', 'shop', ask(), detail)).toBe('3')
    await expect(db.applyChanges('e', 'shop', [{ type: 'delete', key: { time: shed![0]!, city: '', room: 'shed, old' } }], detail)).rejects.toMatchObject({ info: { code: 'ROW_CONFLICT' } })
  })

  it('imports and exports many points', async () => {
    const detail = { ...(await db.describe('shop', 'shop', M)), name: `${M} many`, rowKey: [] }
    const rows = Array.from({ length: 25_000 }, (_, i) => [String(1767225600000000000n + BigInt(i)), `r${i % 3}`, String(i)])
    async function* batches() { for (let i = 0; i < rows.length; i += 1000) yield rows.slice(i, i + 1000) }
    expect(await db.importRows('shop', detail, ['time', 'room', 'value'], batches(), new AbortController().signal, () => {})).toBe(25_000)
    let seen = 0
    let names: string[] = []
    await db.catalog('shop', (s) => s.stream(`SELECT * FROM "${M} many"`, { columns: async (c) => { names = c.map((x) => x.name) }, rows: async (r) => { seen += r.length } }, new AbortController().signal))
    expect([seen, names.sort()]).toEqual([25_000, ['room', 'time', 'value']])
    if (major === 1) expect((await one(`DELETE FROM "${M} many" WHERE time < 1767225600000000010`)).affected).toBe(10)
    const dropped = (await run(dropSql('influx', 'shop', { name: `${M} many`, kind: 'table' })))[0]!
    expect(dropped.error).toBeUndefined()
    expect((await db.catalog('shop', (s) => s.listObjects('shop'))).map((o) => o.name)).not.toContain(`${M} many`)
  })

  it('only reads when it is told to', async () => {
    const careful = open({ readOnly: true })
    for (const sql of [`INSERT ${line} value=1`, `DROP MEASUREMENT ${Q}`, `SELECT * INTO x FROM ${Q}`]) await expect(run(sql, careful)).rejects.toThrow('read-only')
    await expect(db.readOnce('ai', 'shop', `DROP MEASUREMENT ${Q}`, 10, new AbortController().signal)).rejects.toThrow()
    expect((await db.readOnce('ai', 'shop', `SELECT count(value) FROM ${Q}`, 10, new AbortController().signal)).rows).toHaveLength(1)
  })

  if (major === 2) it('runs Flux', async () => {
    const set = await one(`from(bucket: "shop")\n  |> range(start: 2026-01-01T00:00:00Z, stop: 2026-01-02T00:00:00Z)\n  |> filter(fn: (r) => r._measurement == "${M}" and r._field == "value")\n  |> group()\n  |> sort(columns: ["_time"])`)
    expect(set.columns.map((c) => c.name)).toEqual(expect.arrayContaining(['_time', '_value', 'room']))
    expect(set.rows).toHaveLength(3)
    expect((await run('from(bucket: "shop") |> rang(start: -1h)'))[0]!.error!.message).toContain('rang')
  })

  if (major === 3) it('runs SQL with columns in their order', async () => {
    const set = await one(`SELECT room, count(*) AS n, max(value) AS b, NULL AS a FROM ${Q} GROUP BY room ORDER BY room`)
    expect(set.columns.map((c) => c.name)).toEqual(['room', 'n', 'b', 'a'])
    expect(set.rows[0]).toEqual(['attic', '1', '6.5', null])
    expect((await one('SHOW TABLES')).rows.length).toBeGreaterThan(0)
  })
})
