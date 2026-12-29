import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { crc32c, lz4, murmur2, readBatches, snappy, writeBatch, Writer } from '../../src/core/kafkaWire'
import { testOf } from '../../src/core/kafka'
import { browseKafka, changeKafka, insertKafka, judgeKafka, kafkaAiObjection, kafkaColumns, kafkaLine, parseKafka, timeOf, type Condition } from '../../src/shared/kafka'
import { privacyObjection } from '../../src/shared/privacy'
import { parseConnectionUrl } from '../../src/shared/url'

const where = (sql: string): Condition => { const c = parseKafka(`SELECT * FROM t WHERE ${sql}`); return c.type === 'select' ? c.where! : (() => { throw new Error('no') })() }
const message = (value: string | null, more: object = {}) => ({ partition: 0, offset: 5n, time: Date.UTC(2026, 0, 31, 10), key: Buffer.from('k1'), value: value === null ? null : Buffer.from(value), headers: [['source', Buffer.from('shop')]] as [string, Buffer][], ...more })
const fits = (sql: string, value: string | null, more: object = {}): boolean => testOf(where(sql))(message(value, more), new Map())

describe('the language', () => {
  it('reads each statement', () => {
    expect(parseKafka(`select key, value.total from "odd topic" where partition in (0, 1) order by offset limit 5 offset 2;`)).toMatchObject({ type: 'select', topic: 'odd topic', columns: ['key', 'value.total'], newest: false, limit: 5, offset: 2 })
    expect(parseKafka("INSERT INTO shop.orders-v1 (key, value) VALUES ('a', '{\"it''s\": 1}'), (NULL, 'b')")).toMatchObject({ topic: 'shop.orders-v1', rows: [['a', '{"it\'s": 1}'], [null, 'b']] })
    expect(parseKafka("CREATE TOPIC t PARTITIONS 3 REPLICATION 2 WITH (retention.ms = 1000, cleanup.policy = 'compact')")).toEqual({ type: 'create', topic: 't', partitions: 3, copies: 2, settings: [['retention.ms', '1000'], ['cleanup.policy', 'compact']] })
    expect(parseKafka("ALTER GROUP g MOVE TO '2026-01-31' IN t")).toMatchObject({ type: 'move group', to: '2026-01-31', partition: null })
    expect(parseKafka('DELETE FROM t WHERE partition = 1 AND offset < 10')).toEqual({ type: 'delete', topic: 't', partition: 1, before: '10' })
  })
  it('says what is wrong, and where', () => {
    for (const [sql, said] of [['SELECT * FROM t WHERE total > 1', 'value.total'], ['SELECT * FROM t WHERE key = "a"', "'a'"], ['SELECT * FROM t ORDER BY key', 'order that they came in'], ['DELETE FROM t WHERE offset < 5', 'say which'], ['UPDATE t SET a = 1', 'Start with SELECT'], ["SELECT * FROM t WHERE key = 'a", 'no end'], ['ALTER GROUP g MOVE TO 5 IN t', 'PARTITION'], ['INSERT INTO t (offset) VALUES (1)', 'by itself']] as const) expect(() => parseKafka(sql), sql).toThrow(said)
  })
  it('knows what changes something', () => {
    expect(judgeKafka('SELECT * FROM t').effect).toBe('read')
    expect(judgeKafka('SHOW GROUPS').effect).toBe('read')
    expect(judgeKafka("INSERT INTO t VALUES ('a', 'b')")).toMatchObject({ effect: 'write', dangers: [] })
    expect(judgeKafka('DROP TOPIC t').dangers[0]).toContain('permanently deletes the topic t')
    expect(judgeKafka('DELETE FROM t').dangers[0]).toContain('every message')
    expect(judgeKafka('nonsense').effect).toBe('unknown')
    expect(kafkaAiObjection('SHOW GROUPS')).toBeNull()
    expect(kafkaAiObjection('DROP TOPIC t')).not.toBeNull()
  })
  it('keeps private names private', () => {
    const hidden = { tables: ['salaries'], columns: ['email'] }
    expect(privacyObjection('SELECT * FROM t', 'kafka', hidden)).not.toBeNull()
    expect(privacyObjection('SELECT value FROM t', 'kafka', hidden)).toContain('as a whole')
    expect(privacyObjection('SELECT value.email FROM t', 'kafka', hidden)).not.toBeNull()
    expect(privacyObjection('SELECT key FROM salaries', 'kafka', hidden)).not.toBeNull()
    expect(privacyObjection('SELECT value.status, time FROM t', 'kafka', hidden)).toBeNull()
  })
})

it('finds messages by what is in them', () => {
  const value = '{"total": 120.5, "id": 9007199254740993, "customer": {"city": "Pune"}, "a.b": 1, "paid": true, "gone": null}'
  for (const yes of ['value.total > 100', "value.customer.city = 'Pune'", "value LIKE '%pune%'", 'value.id = 9007199254740993', 'value.a.b = 1', 'value.paid = true', 'value.gone IS NULL', 'value.missing IS NULL', "headers.source = 'shop'", "key IN ('k1', 'k2')", "time >= '2026-01-31 10:00'", "time < '2026-01-31 16:00+05:30' OR key = 'k1'", 'NOT (offset > 5)', 'value.total BETWEEN 120 AND 121', "value.customer.city NOT LIKE 'G%'"]) expect(fits(yes, value), yes).toBe(true)
  for (const no of ['value.id = 9007199254740992', 'value.total > 1000', 'value.missing != 1', "value LIKE 'Pune'", 'value IS NULL']) expect(fits(no, value), no).toBe(false)
  expect(fits('value IS NULL', null)).toBe(true)
  expect(fits('value.x = 1', 'not json')).toBe(false)
  expect(fits("value LIKE '50\\%%'", '50% off')).toBe(true)
  expect(fits("value LIKE '50\\%%'", '500')).toBe(false)
})

it('writes what the tab of a topic asks', () => {
  const detail = { name: 'orders', columns: kafkaColumns({ key: false, value: true }) }
  const asked = { schema: 'cluster', table: 'orders', filters: [], rawWhere: '', sort: null, limit: 100, offset: 0 }
  expect(browseKafka(asked, detail)).toBe('SELECT * FROM orders ORDER BY time DESC LIMIT 100')
  const own = browseKafka({ ...asked, filters: [{ column: 'value', op: 'contains', value: "50%'s" }, { column: 'partition', op: 'in', value: '1, 2' }], rawWhere: 'value.total > 5' }, detail)
  expect(own).toBe("SELECT * FROM orders WHERE value LIKE '%50\\%''s%' AND partition IN (1, 2) AND (value.total > 5) ORDER BY time DESC LIMIT 100")
  expect(parseKafka(own)).toMatchObject({ type: 'select' })
  expect(changeKafka({ type: 'insert', values: { key: 'a', value: '{}', partition: '', headers: null } }, detail)).toBe("INSERT INTO orders (key, value) VALUES\n('a', '{}')")
  expect(() => changeKafka({ type: 'delete', key: {} }, detail)).toThrow('stays as it is')
  const columns = ['key', 'total', 'note']
  expect(insertKafka([kafkaLine(['a', '1.50', null], columns, (n) => (n === 'total' ? 'number' : 'text'))], columns, detail)).toBe(`INSERT INTO orders (key, value) VALUES\n('a', '{"total":1.50,"note":null}')`)
  expect(timeOf('2026-01-31 10:00+05:30')).toBe(Date.UTC(2026, 0, 31, 4, 30))
})

it('reads addresses', () => {
  expect(parseConnectionUrl('kafka://me:p%40ss@broker.example.com:9094,other:9094')).toMatchObject({ engine: 'kafka', host: 'broker.example.com', port: 9094, user: 'me', password: 'p@ss' })
  expect(parseConnectionUrl('SASL_SSL://pkc-1.confluent.cloud:9092')).toMatchObject({ engine: 'kafka', tls: { mode: 'verify' } })
})

describe('batches', () => {
  const one = { time: 1000, key: Buffer.from('k'), value: Buffer.from('v'.repeat(300)), headers: [['h', null]] as [string, null][] }
  it('come back as they were written', () => {
    const batch = writeBatch([one, { ...one, time: 900, key: null, value: null, headers: [] }])
    expect(readBatches(batch)).toMatchObject({ next: 2n, messages: [{ ...one, offset: 0n }, { offset: 1n, time: 900, key: null, value: null }] })
    // One that is cut off waits for the next request.
    expect(readBatches(Buffer.concat([batch, batch.subarray(0, 80)])).messages).toHaveLength(2)
    expect(crc32c(Buffer.from('123456789'))).toBe(0xe3069283)
  })
  it('leave out what a transaction took back', () => {
    const mark = (batch: Buffer, base: bigint, attributes: number, producer: bigint): Buffer => { const b = Buffer.from(batch); b.writeBigInt64BE(base, 0); b.writeInt16BE(attributes, 21); b.writeBigInt64BE(producer, 43); return b }
    const plain = writeBatch([one])
    const end = writeBatch([{ time: 1000, key: new Writer().i16(0).i16(0).done(), value: Buffer.alloc(6), headers: [] }])
    const all = Buffer.concat([mark(plain, 0n, 16, 7n), mark(plain, 1n, 16, 8n), mark(end, 2n, 48, 7n), mark(plain, 3n, 16, 7n)])
    expect(readBatches(all, [{ producer: 7n, first: 0n }])).toMatchObject({ next: 4n, messages: [{ offset: 1n }, { offset: 3n }] })
  })
  it('are opened when they are compressed', () => {
    const plain = writeBatch([one])
    const body = gzipSync(plain.subarray(61))
    const packed = Buffer.concat([plain.subarray(0, 61), body])
    packed.writeInt16BE(1, 21)
    packed.writeInt32BE(packed.length - 12, 8)
    expect(readBatches(packed).messages[0]!.value!.toString()).toBe('v'.repeat(300))
    expect(snappy(Buffer.from([10, 0x04, 97, 98, 0x11, 2])).toString()).toBe('ababababab')
    expect(() => snappy(Buffer.from([10, 0x04, 97, 98, 0x11, 9]))).toThrow('damaged')
    expect(() => lz4(Buffer.alloc(20))).toThrow('damaged')
  })
  it('go where the Java clients put them', () => {
    // From the tests of Kafka itself.
    for (const [key, hash] of [['21', -973932308], ['foobar', -790332482], ['a-little-bit-long-string', -985981536], ['a-little-bit-longer-string', -1486304829], ['lkjh234lh9fiuh90y23oiuhsafujhadof229phr9h19h89h8', -58897971]] as const) expect(murmur2(Buffer.from(key)), key).toBe(hash & 0x7fffffff)
  })
})
