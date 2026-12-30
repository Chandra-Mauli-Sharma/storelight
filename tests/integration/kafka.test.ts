import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { API, Reader, Wire, Writer } from '../../src/core/kafkaWire'
import { Workspace } from '../../src/core/workspace'
import type { BrowseRequest, ConnectionProfile, ResultSet } from '../../src/shared/types'

const profile: ConnectionProfile = {
  id: 'k', name: 'test', engine: 'kafka', host: '127.0.0.1', port: 19092, user: '', database: '', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 5000, statementTimeoutMs: 0,
}
const ws = new Workspace(profile, {})
const T = `orders.${process.pid}`
const run = async (sql: string, w = ws, maxRows = 1000): Promise<ResultSet> => {
  const { outcomes } = await w.run('t', sql, { database: 'cluster', maxRows, manualCommit: false })
  const failed = outcomes.find((o) => o.error)
  if (failed) throw new Error(failed.error!.message)
  return outcomes.at(-1)!.results[0]!
}
const rows = async (sql: string): Promise<unknown[][]> => (await run(sql)).rows
const start = promisify(execFile)
/** The programs that come with Kafka, to see that both understand each other. */
const kafka = async (script: string): Promise<string> => (await start('docker', ['exec', 'tests-kafka-1', 'bash', '-c', `cd /opt/kafka/bin && ${script.replaceAll('$B', '--bootstrap-server localhost:9092')}`], { maxBuffer: 1e8 })).stdout
const drop = async (): Promise<void> => { for (const [t] of await rows('SHOW TOPICS')) if (String(t).includes(String(process.pid))) await run(`DROP TOPIC "${String(t)}"`) }

// The messages carry old times, so the topic keeps them forever. Otherwise Kafka clears them away whenever it happens to look.
beforeAll(async () => { await drop(); await run(`CREATE TOPIC ${T} PARTITIONS 3 WITH (retention.ms = -1)`) }, 30_000)
afterAll(async () => { await drop(); await ws.close() })

it('sends messages, and finds them by what is in them', async () => {
  const values = Array.from({ length: 30 }, (_, i) => `('k${i % 5}', '{"id": ${i}, "city": "${['Pune', 'Goa', 'Delhi'][i % 3]}", "total": ${i * 10.5}}', '{"source": "shop"}', '2026-01-${String(i + 1).padStart(2, '0')} 10:00')`)
  expect((await run(`INSERT INTO ${T} (key, value, headers, time) VALUES ${values.join(', ')}`)).affected).toBe(30)
  const newest = await run(`SELECT * FROM ${T} LIMIT 3`)
  expect(newest.columns.map((c) => [c.name, c.kind])).toEqual([['partition', 'number'], ['offset', 'number'], ['time', 'temporal'], ['key', 'text'], ['value', 'json'], ['headers', 'json']])
  expect(newest.rows.map((r) => r[2])).toEqual(['2026-01-30 10:00:00.000', '2026-01-29 10:00:00.000', '2026-01-28 10:00:00.000'])
  expect(newest.rows[0]!.slice(3)).toEqual(['k4', '{"id": 29, "city": "Delhi", "total": 304.5}', '{"source":"shop"}'])
  expect(await rows(`SELECT value.id FROM ${T} WHERE value.city = 'Goa' AND value.total > 100 ORDER BY time LIMIT 2 OFFSET 1`)).toEqual([['13'], ['16']])
  expect(await rows(`SELECT value.id FROM ${T} WHERE time >= '2026-01-10' AND time < '2026-01-12' ORDER BY time`)).toEqual([['9'], ['10']])
  expect(await rows(`SELECT count(*) FROM ${T}`)).toEqual([['30']])
  expect(await rows(`SELECT count(*) FROM ${T} WHERE value.city = 'Pune'`)).toEqual([['10']])
  // The same key always goes to the same partition.
  expect(new Set((await rows(`SELECT partition FROM ${T} WHERE key = 'k1'`)).map(String)).size).toBe(1)
  expect((await run(`SELECT * FROM ${T}`, ws, 10)).truncated).toBe(true)
  await expect(run('SELECT * FROM nothing_here')).rejects.toThrow('There is no topic nothing_here.')
  expect((await rows('SHOW TOPICS')).some(([t]) => t === 'nothing_here')).toBe(false)
  await expect(run(`INSERT INTO ${T} (value, partition) VALUES ('a', 9)`)).rejects.toThrow('has no partition 9')
})

it('understands the programs of Kafka, and they understand it', async () => {
  const seen = await kafka(`./kafka-console-consumer.sh $B --topic ${T} --from-beginning --max-messages 30 --property print.key=true --property print.headers=true --property print.partition=true`)
  expect(seen.trim().split('\n')).toHaveLength(30)
  expect(seen).toContain('source:shop\tk4\t{"id": 29,')
  // Where a key goes is the same for both.
  const where = new Map((await rows(`SELECT key, partition FROM ${T} LIMIT 5`)).map(([k, p]) => [k, p]))
  const other = `${T}.packed`
  await run(`CREATE TOPIC ${other} PARTITIONS 3`)
  await Promise.all(['none', 'gzip', 'snappy', 'lz4', 'zstd'].map((how) => kafka(`(for i in $(seq 1 400); do echo "k$((i % 5)):${how} message $i with some words that come again and again and again"; done) | ./kafka-console-producer.sh $B --topic ${other} --property parse.key=true --property key.separator=: --compression-codec ${how}`)))
  for (const how of ['none', 'gzip', 'snappy', 'lz4', 'zstd']) expect(await rows(`SELECT count(*) FROM ${other} WHERE value LIKE '${how} message % again'`), how).toEqual([['400']])
  for (const [key, partition] of await rows(`SELECT key, partition FROM ${other} LIMIT 50`)) expect(where.get(key), String(key)).toBe(partition)
}, 90_000)

it('shows who reads, how far they are, and moves them', async () => {
  const group = `billing-${process.pid}`
  await kafka(`./kafka-console-consumer.sh $B --topic ${T} --group ${group} --from-beginning --max-messages 30 >/dev/null 2>&1`)
  await run(`INSERT INTO ${T} (key, value) VALUES ('k1', '{"id": 30}'), ('k2', '{"id": 31}')`)
  const [found] = (await rows('SHOW GROUPS')).filter(([g]) => g === group)
  expect(found).toEqual([group, 'Empty', '0', T, '2'])
  const lag = await run(`SHOW GROUPS FROM ${T}`)
  expect(lag.columns.map((c) => c.name)).toEqual(['group', 'partition', 'read up to', 'next offset', 'behind', 'state'])
  expect(lag.rows).toHaveLength(3)
  expect((await run(`ALTER GROUP ${group} MOVE TO EARLIEST IN ${T}`)).affected).toBe(3)
  expect((await rows(`SHOW GROUP ${group}`)).reduce((n, r) => n + Number(r[4]), 0)).toBe(32)
  await run(`ALTER GROUP ${group} MOVE TO '2026-01-29' IN ${T}`)
  expect((await rows(`SHOW GROUP ${group}`)).reduce((n, r) => n + Number(r[4]), 0)).toBe(4)
  await expect(run(`ALTER GROUP ${group} MOVE TO 5000 IN ${T} PARTITION 0`)).rejects.toThrow('has the offsets')
  await run(`DROP GROUP ${group}`)
  await expect(run(`SHOW GROUP ${group}`)).rejects.toThrow('no group')
}, 60_000)

it('asks again when a partition has just moved to another server, and sends no message twice', async () => {
  const name = `${T}.moved`
  await run(`CREATE TOPIC ${name} PARTITIONS 2`)
  const ask = Wire.prototype.ask
  const refused = { produce: 0, offsets: 0 }
  const spy = vi.spyOn(Wire.prototype, 'ask').mockImplementation(async function (this: Wire, api, body, signal) {
    if (api === API.listOffsets && refused.offsets++ < 2) {
      const w = new Writer()
      return new Reader(w.list([name], (t) => w.text(t).list([0], (p) => w.i32(p).i16(6).i64(-1n).i64(-1n))).done())
    }
    const answer = await ask.call(this, api, body, signal)
    if (api !== API.produce || refused.produce++ > 0) return answer
    // The server took both partitions. It says that it does not lead the second one, so only that one may come again.
    const w = new Writer()
    return new Reader(w.list([name], (t) => w.text(t).list([0, 1], (p) => w.i32(p).i16(p ? 6 : 0).i64(0n).i64(-1n))).i32(0).done())
  })
  try {
    expect((await run(`INSERT INTO ${name} (value, partition) VALUES ('a', 0), ('b', 1)`)).affected).toBe(2)
    expect(refused.produce).toBe(2)
    expect((await rows(`SELECT partition, value FROM ${name}`)).map(String).sort()).toEqual(['0,a', '1,b', '1,b'])
    expect(refused.offsets).toBeGreaterThan(2)
  } finally { spy.mockRestore() }
})

it('changes topics', async () => {
  const name = `${T}.changed`
  await run(`CREATE TOPIC ${name} WITH (cleanup.policy = compact)`)
  await expect(run(`CREATE TOPIC ${name}`)).rejects.toThrow('already a topic')
  await expect(run(`INSERT INTO ${name} (value) VALUES ('no key')`)).rejects.toThrow('needs a key')
  await run(`ALTER TOPIC ${name} PARTITIONS 2`)
  await expect(run(`ALTER TOPIC ${name} PARTITIONS 1`)).rejects.toThrow('never fewer')
  await run(`ALTER TOPIC ${name} SET (cleanup.policy = 'delete', retention.ms = 1000000)`)
  await expect(run(`ALTER TOPIC ${name} SET (no.such = 1)`)).rejects.toThrow('does not take this setting')
  expect(await ws.catalog('cluster', (s) => s.definition('cluster', { name, kind: 'table' }))).toBe(`CREATE TOPIC ${name} PARTITIONS 2 REPLICATION 1\nWITH (cleanup.policy = 'delete', retention.ms = '1000000')`)
  await run(`ALTER TOPIC ${name} RESET (retention.ms)`)
  await run(`INSERT INTO ${name} (value, partition) VALUES ('a', 1), ('b', 1), ('c', 1)`)
  expect((await run(`DELETE FROM ${name} WHERE partition = 1 AND offset < 2`)).affected).toBe(2)
  expect(await rows(`SELECT value, offset FROM ${name}`)).toEqual([['c', '2']])
  await run(`DELETE FROM ${name}`)
  expect(await rows(`SELECT * FROM ${name}`)).toEqual([])
  expect((await rows(`SHOW PARTITIONS FROM ${name}`)).map((r) => r.slice(0, 4))).toEqual([['0', '0', '0', '0'], ['1', '3', '3', '0']])
  await run(`DROP TOPIC ${name}`)
  expect((await rows('SHOW TOPICS')).some(([t]) => t === name)).toBe(false)
})

it('fills the tab of a topic, and takes a new message there', async () => {
  const detail = await ws.describe('cluster', 'cluster', T)
  expect(detail.columns.find((c) => c.name === 'value')?.type).toBe('json')
  const asked: BrowseRequest = { schema: 'cluster', table: T, filters: [], rawWhere: '', sort: null, limit: 10, offset: 0 }
  const page = await ws.browse('b', 'cluster', asked, detail)
  expect(page).toMatchObject({ hasMore: true })
  const next = await ws.browse('b', 'cluster', { ...asked, offset: 30 }, detail)
  expect([next.hasMore, next.result.rows.length]).toEqual([false, 2])
  expect(await ws.count('b', 'cluster', asked, detail)).toBe('32')
  const objects = await ws.catalog('cluster', (s) => s.listObjects('cluster'))
  expect(objects.find((o) => o.name === T)?.rowEstimate).toBe(32)
  expect(objects.some((o) => o.name === '__consumer_offsets')).toBe(false)
  const lines: unknown[][] = []
  await ws.catalog('cluster', (s) => s.stream(`SELECT key, value.id FROM ${T}`, { columns: () => {}, rows: async (r) => { lines.push(...r) } }, new AbortController().signal))
  expect(lines).toHaveLength(32)
})

it('tells new messages as they come in', async () => {
  const stop = new AbortController()
  const heard: string[] = []
  await new Promise<void>((done, failed) => {
    ws.listen('cluster', [`orders.${process.pid}*`], stop.signal, () => { void run(`INSERT INTO ${T} (key, value) VALUES ('live', 'hello')`).catch(failed) }, (channel, text) => { heard.push(`${channel} ${text}`); done() }).catch((e: unknown) => { if (!stop.signal.aborted) failed(e as Error) })
  })
  stop.abort()
  expect(heard).toEqual([`${T} live: hello`])
}, 20_000)

it('signs in, and says what is wrong when it cannot', async () => {
  const other = (more: Partial<ConnectionProfile>, password = 'testpw') => new Workspace({ ...profile, ...more }, { password })
  const known = other({ port: 19093, user: 'reader' })
  expect((await run('SHOW BROKERS', known)).rows).toHaveLength(1)
  await known.close()
  const problem = async (w: Workspace): Promise<string> => { try { await run('SHOW TOPICS', w); return '' } catch (e) { return (e as Error).message } finally { await w.close() } }
  expect(await problem(other({ port: 19093, user: 'reader' }, 'wrong'))).toContain('did not accept this user')
  expect(await problem(other({ port: 19093 }))).toContain('may need a user')
  expect(await problem(other({ user: 'reader' }))).toMatch(/takes no user|may take no user/)
  expect(await problem(other({ port: 33061 }))).not.toBe('')
  const read = other({ readOnly: true })
  await expect(run(`INSERT INTO ${T} (value) VALUES ('a')`, read)).rejects.toThrow()
  await read.close()
  // SCRAM needs a user that the cluster itself knows.
  await kafka("./kafka-configs.sh $B --alter --entity-type users --entity-name scram --add-config 'SCRAM-SHA-512=[password=long-secret-1]'")
  const scram = other({ port: 19093, user: 'scram' }, 'long-secret-1')
  expect((await run('SHOW BROKERS', scram)).rows).toHaveLength(1)
  await scram.close()
  expect(await problem(other({ port: 19093, user: 'scram' }, 'long-secret-2'))).toContain('did not accept this user')
}, 60_000)
