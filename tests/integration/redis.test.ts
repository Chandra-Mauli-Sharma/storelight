import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import { redisWord, rowToKey } from '../../src/shared/redis'
import type { BrowseRequest, Cell, ConnectionProfile, RowChange, Secrets } from '../../src/shared/types'

const profileOf = (port: number, more: Partial<ConnectionProfile> = {}): ConnectionProfile => ({
  id: randomUUID(), name: 'test', engine: 'redis', host: '127.0.0.1', port, user: '', database: '', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 5000, statementTimeoutMs: 0, ...more,
})
const ask = (table: string, more: Partial<BrowseRequest> = {}): BrowseRequest => ({ schema: 'db3', table, filters: [], rawWhere: '', sort: null, limit: 50, offset: 0, ...more })

describe.each([['Redis', 63791, {}], ['Valkey', 63792, { password: 'testpw' }]] as [string, number, Secrets][])('%s', (flavor, port, secrets) => {
  const db = new Workspace(profileOf(port, { database: 'db3' }), secrets)
  const run = async (script: string, tab = 't', database = 'db3') => (await db.run(tab, script, { database, maxRows: 1000, manualCommit: false })).outcomes
  const one = async (sql: string) => { const o = (await run(sql)).at(-1)!; if (o.error) throw new Error(o.error.message); return o.results[0]! }
  const detail = (table: string) => db.describe('db3', 'db3', table)
  const page = async (table: string, more: Partial<BrowseRequest> = {}) => db.browse('b', 'db3', ask(table, more), await detail(table))
  const rows = async (table: string, more: Partial<BrowseRequest> = {}): Promise<Record<string, Cell>[]> => { const { result } = await page(table, more); return result.rows.map((r) => Object.fromEntries(result.columns.map((c, i) => [c.name, r[i]!]))) }
  const save = async (table: string, ...changes: RowChange[]) => db.applyChanges('b', 'db3', changes, await detail(table))

  beforeAll(async () => {
    await one('FLUSHDB')
    await run(`
      HSET user:1 name "Asha Rao" city Pune age 31
      HSET user:2 name Ben age 9
      HSET user:10 name "Mei Lin" city Taipei age 27
      EXPIRE user:2 5000
      SET user:1:token "a\\nb" EX 100
      RPUSH queue:mail one "two words" three
      SADD tag:red apple cherry
      ZADD board:game 10.5 ada 7 bob
      XADD event:log 1-1 kind start
      SET counter 41
      SET empty ""
      SET config:theme dark
      SET config:lang en`)
  })
  afterAll(async () => { await one('FLUSHDB').catch(() => {}); await db.close() })

  it('says what it is connected to', async () => {
    const info = await db.connect()
    expect(info).toMatchObject({ flavor, encrypted: false, database: 'db3' })
    expect(info.version).toMatch(/^8\./)
    expect(info.databases).toEqual(expect.arrayContaining(['db0', 'db3']))
  })
  it('adds keys from a file, and nothing when one exists', async () => {
    const add = (rows: string[][], stop = new AbortController().signal) => db.importKeys('db3', async function* () { for (let i = 0; i < rows.length; i += 700) yield rows.slice(i, i + 700).map((r) => rowToKey(r, ['id', 'name'], 0, 'fresh:')) }, stop, () => {})
    const many = Array.from({ length: 1500 }, (_, i) => [String(i), `Name ${i}`])
    expect(await add(many)).toBe(1500)
    expect((await one('HGETALL fresh:1499')).rows).toEqual([['name', 'Name 1499'], ['id', '1499']])
    await expect(add([['2000', 'a'], ['7', 'b']])).rejects.toThrow(/already a key fresh:7. Nothing was added/)
    await expect(add([['2000', 'a'], ['2000', 'b']])).rejects.toThrow(/more than once/)
    await expect(add([['2000', 'a']], AbortSignal.abort())).rejects.toThrow(/Import stopped. Nothing was added/)
    expect((await one('EXISTS fresh:2000')).rows).toEqual([['0']])
    for (let i = 0; i < 1500; i += 500) await one(`UNLINK ${many.slice(i, i + 500).map(([id]) => `fresh:${id}`).join(' ')}`)
  })
  it('shows who is connected, and stops a command that waits', async () => {
    const other = new Workspace(profileOf(port, { database: 'db3' }), secrets)
    try {
      const waiting = other.run('t', 'BLPOP queue:none 0', { database: 'db3', maxRows: 10, manualCommit: false })
      const find = async () => (await db.processes('a')).find((p) => p.sql === 'BLPOP')
      await expect.poll(find).toMatchObject({ user: 'default', from: expect.stringMatching(/^\d/), database: 'db3', app: 'Storelight', state: 'running', detail: 'Waiting for data' })
      await db.stopProcess('a', (await find())!, 'query')
      expect((await waiting).outcomes[0]!.error?.message).toMatch(/UNBLOCKED/)
      const idle = (await db.processes('a')).find((p) => p.app === 'Storelight' && p.sql === 'BLPOP')!
      expect(idle.state).toBe('idle')
      await expect(db.stopProcess('a', idle, 'query')).rejects.toThrow(/already finished/)
      await db.stopProcess('a', idle, 'connection')
      expect((await db.processes('a')).map((p) => p.id)).not.toContain(idle.id)
      await expect(db.stopProcess('a', idle, 'connection')).rejects.toThrow(/already ended/)
    } finally { await other.close() }
  })
  it('works for a user who may only read some keys', async () => {
    await one('ACL SETUSER limited on >limitedpw resetkeys ~config:* resetchannels -@all +get +strlen +type +pttl +scan +select')
    const limited = new Workspace(profileOf(port, { database: 'db3', user: 'limited' }), { password: 'limitedpw' })
    try {
      expect(await limited.connect()).toMatchObject({ database: 'db3' })
      const ran = async (script: string) => (await limited.run('t', script, { database: 'db3', maxRows: 10, manualCommit: false })).outcomes[0]!
      expect((await ran('GET config:theme')).results[0]!.rows).toEqual([['dark']])
      expect((await ran('SET config:theme light')).error?.message).toMatch(/not allowed to do that/)
      expect((await ran('GET counter')).error?.message).toMatch(/not allowed to do that/)
      expect((await limited.catalog('db3', (s) => s.listObjects('db3'))).map((o) => `${o.name} ${o.rowEstimate}`)).toEqual(expect.arrayContaining(['* 12', 'config:* 2', 'user:* 3']))
      const open = async (group: string) => (await limited.browse('b', 'db3', ask(group), await limited.describe('db3', 'db3', group))).result.rows
      const hidden = { preview: '(This user is not allowed to see this key.)', bytes: 0 }
      expect(await open('config:*')).toEqual([['config:lang', 'string', null, 'en'], ['config:theme', 'string', null, 'dark']])
      expect(await open('user:*')).toContainEqual(['user:1', '', null, hidden])
      expect(await open('*')).toEqual(expect.arrayContaining([['config:theme', 'string', null, 'dark'], ['counter', '', null, hidden]]))
    } finally { await limited.close(); await one('ACL DELUSER limited') }
  })
  it('shows keys in groups', async () => {
    const found = await db.catalog('db3', (s) => s.listObjects('db3'))
    expect(found.map((o) => `${o.name} ${o.rowEstimate}`)).toEqual(['* 12', 'board:* 1', 'config:* 2', 'event:* 1', 'queue:* 1', 'tag:* 1', 'user:* 3', 'user:*:token 1'])
  })
  it('gives hashes a column for each field, in the order of the numbers in their keys', async () => {
    const all = await rows('user:*')
    expect(all.map((r) => r['key'])).toEqual(['user:1', 'user:2', 'user:10'])
    expect(all[0]).toMatchObject({ name: 'Asha Rao', city: 'Pune', age: '31', ttl: null })
    expect(all[1]!['city']).toBeNull()
    expect(Number(all[1]!['ttl'])).toBeGreaterThan(4900)
  })
  it('shows what every other type holds', async () => {
    const all = Object.fromEntries((await rows('*')).map((r) => [r['key'], r]))
    expect(all['queue:mail']).toMatchObject({ type: 'list', value: '["one", "two words", "three"]' })
    expect(all['tag:red']).toMatchObject({ type: 'set', value: '["apple", "cherry"]' })
    expect(all['board:game']).toMatchObject({ type: 'zset', value: '{"bob": 7, "ada": 10.5}' })
    expect(all['user:1']).toMatchObject({ type: 'hash', value: expect.stringContaining('"name": "Asha Rao"') as string })
    expect(all['user:1:token']!['value']).toBe('a\nb')
    expect(all['empty']!['value']).toBe('')
    expect(all['event:log']!['value']).toMatchObject({ preview: '[{"id":"1-1","kind":"start"}]' })
  })
  it('filters, sorts, pages and counts', async () => {
    const keys = async (more: Partial<BrowseRequest>, table = 'user:*') => (await rows(table, more)).map((r) => r['key'])
    expect(await keys({ filters: [{ column: 'age', op: '>', value: '10' }] })).toEqual(['user:1', 'user:10'])
    expect(await keys({ filters: [{ column: 'name', op: 'contains', value: 'MEI' }] })).toEqual(['user:10'])
    expect(await keys({ filters: [{ column: 'city', op: 'is null', value: '' }] })).toEqual(['user:2'])
    expect(await keys({ filters: [{ column: 'key', op: 'in', value: 'user:2, user:9' }] })).toEqual(['user:2'])
    expect(await keys({ sort: { column: 'age', descending: false } })).toEqual(['user:2', 'user:10', 'user:1'])
    expect(await keys({ sort: { column: 'city', descending: true } })).toEqual(['user:10', 'user:1', 'user:2'])
    expect(await keys({ rawWhere: 'user:1*' })).toEqual(['user:1', 'user:10'])
    expect(await keys({ filters: [{ column: 'type', op: '=', value: 'string' }] }, '*')).toEqual(['config:lang', 'config:theme', 'counter', 'empty', 'user:1:token'])
    const first = await page('user:*', { limit: 2 })
    expect([first.result.rows.length, first.hasMore]).toEqual([2, true])
    expect((await page('user:*', { limit: 2, offset: 2 })).hasMore).toBe(false)
    expect(await db.count('b', 'db3', ask('user:*'), await detail('user:*'))).toBe('3')
    expect(await db.count('b', 'db3', ask('*'), await detail('*'))).toBe('12')
  })
  it('saves fields, times to live and new names, and all at once', async () => {
    expect(await save('user:*',
      { type: 'delete', key: { key: 'user:10' } },
      { type: 'update', key: { key: 'user:1' }, set: { name: 'Asha "R"', city: null, ttl: '900' }, before: { name: 'Asha Rao', city: 'Pune', ttl: null } },
      { type: 'update', key: { key: 'user:2' }, set: { key: 'user:22' }, before: { key: 'user:2' } },
      { type: 'insert', values: { key: 'user:10', name: 'New', city: 'Oslo' } })).toBe(4)
    const all = await rows('user:*')
    expect(all.map((r) => [r['key'], r['name'], r['city']])).toEqual([['user:1', 'Asha "R"', null], ['user:10', 'New', 'Oslo'], ['user:22', 'Ben', null]])
    expect(Number(all[0]!['ttl'])).toBeGreaterThan(890)
  })
  it('changes lists, sets and sorted sets in place', async () => {
    const change = async (key: string, type: string, value: string) => save('*', { type: 'update', key: { key }, set: { value }, before: { value: (await rows('*')).find((r) => r['key'] === key)!['value']!, type } })
    await one('EXPIRE tag:red 500')
    await change('tag:red', 'set', '["cherry", "plum"]')
    await change('queue:mail', 'list', '["one", "2"]')
    await change('board:game', 'zset', '{"ada": 11}')
    await change('counter', 'string', '42')
    const all = Object.fromEntries((await rows('*')).map((r) => [r['key'], r]))
    expect([all['tag:red']!['value'], all['queue:mail']!['value'], all['board:game']!['value'], all['counter']!['value']]).toEqual(['["cherry", "plum"]', '["one", "2"]', '{"ada": 11}', '42'])
    expect(Number(all['tag:red']!['ttl'])).toBeGreaterThan(400)
  })
  it('saves nothing when a key was changed, taken or deleted by someone else', async () => {
    const good: RowChange = { type: 'update', key: { key: 'user:1' }, set: { name: 'Lost' }, before: { name: 'Asha "R"' } }
    await expect(save('user:*', good, { type: 'update', key: { key: 'user:22' }, set: { name: 'X' }, before: { name: 'Not Ben' } })).rejects.toThrow(/user:22 was changed.*Nothing was saved/)
    await expect(save('user:*', good, { type: 'insert', values: { key: 'user:22', name: 'X' } })).rejects.toThrow(/already a key user:22/)
    await expect(save('user:*', good, { type: 'delete', key: { key: 'user:99' } })).rejects.toThrow(/user:99 was changed or deleted/)
    expect((await rows('user:*'))[0]!['name']).toBe('Asha "R"')
  })
  it('lays out what commands answer', async () => {
    const shape = async (sql: string) => { const r = await one(sql); return [r.columns.map((c) => c.name), r.rows] }
    expect(await shape('GET counter')).toEqual([['result'], [['42']]])
    expect(await shape('GET nothing')).toEqual([['result'], [[null]]])
    expect(await shape('HGETALL user:22')).toEqual([['field', 'value'], [['name', 'Ben'], ['age', '9']]])
    expect(await shape('MGET counter nothing')).toEqual([['key', 'value'], [['counter', '42'], ['nothing', null]]])
    expect(await shape('ZRANGE board:game 0 -1 WITHSCORES')).toEqual([['member', 'score'], [['ada', '11']]])
    expect(await shape('LRANGE queue:mail 0 -1')).toEqual([['value'], [['one'], ['2']]])
    expect(await shape('XRANGE event:log - +')).toEqual([['id', 'fields'], [['1-1', '{"kind":"start"}']]])
    expect((await one('SCAN 0 MATCH config:* COUNT 1000')).rows.map((r) => r[0]).sort()).toEqual(['config:lang', 'config:theme'])
    expect((await one('INFO server')).rows.some((r) => r[1] === 'redis_version')).toBe(true)
    expect((await one('CONFIG GET databases')).rows).toEqual([['databases', '16']])
  })
  it('stops at an error and says what it means', async () => {
    const out = await db.run('t', 'SET a 1\nLPUSH a x\nSET a 2', { database: 'db3', maxRows: 10, manualCommit: false })
    expect([out.outcomes.length, out.skipped, out.outcomes[1]!.error?.code]).toEqual([2, 1, 'WRONGTYPE'])
    expect((await run('GET "a'))[0]!.error).toMatchObject({ code: 'SYNTAX', position: 4 })
    expect((await run('SUBSCRIBE x'))[0]!.error?.message).toMatch(/listens until it is stopped/)
    expect((await run('GET a'))[0]!.results[0]!.rows).toEqual([['1']])
    await one('DEL a')
  })
  it('runs transactions, and undoes them', async () => {
    await run('MULTI\nSET t 1', 'x')
    expect(db.hasOpenTransaction('x')).toBe(true)
    await db.endTransaction('x', 'rollback')
    expect((await one('EXISTS t')).rows).toEqual([['0']])
    expect((await run('MULTI\nINCR t\nINCR t\nEXEC', 'x')).at(-1)!.results[0]!.rows).toEqual([['1'], ['2']])
    expect(db.hasOpenTransaction('x')).toBe(false)
    await one('DEL t')
  })
  it('stops a command that waits, and goes on afterwards', async () => {
    const waiting = run('BLPOP never 0', 'w')
    await new Promise((r) => setTimeout(r, 200))
    await db.cancel('w')
    expect((await waiting)[0]!.results[0]!.cancelled).toBe(true)
    expect((await run('PING', 'w'))[0]!.results[0]!.rows).toEqual([['PONG']])
  })
  it('keeps values that are not text, or too large, from being edited by accident', async () => {
    await one('SETBIT raw 0 1')
    await one(`EVAL "for i = 1, 1500 do redis.call('RPUSH', 'long', i) end" 0`)
    const all = Object.fromEntries((await rows('*')).map((r) => [r['key'], r['value']]))
    expect(all['raw']).toEqual({ preview: '\\x80', bytes: 1 })
    expect(all['long']).toMatchObject({ preview: expect.stringContaining('1,500 in all') as string })
    await one('DEL raw long')
  })
  it('switches to whole values when a group turns out to be mixed', async () => {
    await detail('user:*')
    await one('SET user:5 text')
    expect((await page('user:*')).result.columns.map((c) => c.name)).toEqual(['key', 'type', 'ttl', 'value'])
    expect((await detail('user:*')).columns.map((c) => c.name)).toEqual(['key', 'type', 'ttl', 'value'])
    await one('DEL user:5')
  })
  it('writes every key that passes a filter to a file', async () => {
    const out: Cell[][] = []
    await db.exportKeys('db3', ask('*', { filters: [{ column: 'type', op: '=', value: 'string' }], limit: 1 }), await detail('*'), { columns: (c) => { out.push(c.map((x) => x.name)) }, rows: async (r) => { out.push(...r) } }, new AbortController().signal)
    expect(out.map((r) => r[0])).toEqual(['key', 'config:lang', 'config:theme', 'counter', 'empty', 'user:1:token'])
  })
  it('goes through many keys', async () => {
    await one(`EVAL "for i = 1, 30000 do redis.call('SET', 'many:' .. i, i) end" 0`)
    const p = await page('many:*', { offset: 29_990 })
    expect([p.result.rows.length, p.result.rows.at(-1)![0], p.hasMore]).toEqual([10, 'many:30000', false])
    const s = await page('many:*', { sort: { column: 'value', descending: true } })
    expect(s.note).toMatch(/first 10,000 keys/)
    await one(`EVAL "for i = 1, 30000 do redis.call('DEL', 'many:' .. i) end" 0`)
  })
  it('refuses changes on a read-only connection', async () => {
    const reader = new Workspace(profileOf(port, { readOnly: true, database: 'db3' }), secrets)
    await expect(reader.run('t', 'GET counter\nSET counter 1', { database: '', maxRows: 1, manualCommit: false })).rejects.toThrow(/read-only/)
    expect((await reader.run('t', 'GET counter', { database: '', maxRows: 1, manualCommit: false })).outcomes[0]!.results[0]!.rows).toEqual([['42']])
    await reader.close()
  })
})

it('says when a password is missing or wrong', async () => {
  const fails = async (port: number, secrets: Secrets) => { const w = new Workspace(profileOf(port), secrets); try { await w.connect(); return 'connected' } catch (e) { return (e as { info: { code: string } }).info.code } finally { await w.close() } }
  expect(await fails(63792, {})).toBe('NOAUTH')
  expect(await fails(63792, { password: 'no' })).toBe('WRONGPASS')
  // A server without a password takes any.
  expect(await fails(63791, { password: 'x' })).toBe('connected')
})

it('edits JSON documents', async () => {
  const db = new Workspace(profileOf(63791, { database: 'db4' }), {})
  const go = (sql: string) => db.run('t', sql, { database: 'db4', maxRows: 10, manualCommit: false })
  try {
    await go(`FLUSHDB\nJSON.SET doc:1 $ ${redisWord('{"a": 1}')}`)
    const detail = await db.describe('db4', 'db4', 'doc:*')
    await db.applyChanges('b', 'db4', [{ type: 'update', key: { key: 'doc:1' }, set: { value: '{"a": [2]}' }, before: { value: '{"a":1}', type: 'json' } }], detail)
    expect((await db.browse('b', 'db4', { ...ask('doc:*'), schema: 'db4' }, detail)).result.rows).toEqual([['doc:1', 'json', null, '{"a":[2]}']])
  } finally { await go('FLUSHDB'); await db.close() }
})
