import { describe, expect, it } from 'vitest'
import { changeRedis, groupKeys, inPattern, parseRedis, patternOf, readRedis, rowToKey, redisColumns, redisText, redisWord } from '../../src/shared/redis'
import { aiReadObjection, judge, readOnlyObjection, redact, splitStatements } from '../../src/shared/sql'
import { parseConnectionUrl } from '../../src/shared/url'
import type { RowChange, TableDetail } from '../../src/shared/types'

const detail = (fields: string[] | null): TableDetail => ({ schema: 'db0', name: 'user:*', kind: 'table', columns: redisColumns(fields), indexes: [], foreignKeys: [], referencedBy: [], rowKey: ['key'] })
const update = (type: string, before: string, after: string): string =>
  changeRedis({ type: 'update', key: { key: 'k' }, set: { value: after }, before: { value: before, type } }, detail(null))

describe('rows of a file', () => {
  const text = (...args: Parameters<typeof rowToKey>): string => { const { change, detail: d } = rowToKey(...args); return changeRedis(change, d) }
  it('become hashes', () => {
    expect(text(['7', 'Asha Rao', null], ['id', 'name', 'city'], 0, 'user:')).toBe('HSET user:7 name "Asha Rao" id 7')
    expect(text(['7', 'Asha', '60'], [null, 'name', 'ttl'], 0, 'user:')).toBe('HSET user:7 name Asha\nEXPIRE user:7 60')
    expect(() => text([null, 'x'], ['id', 'name'], 0, '')).toThrow(/names the keys is empty/)
    expect(() => text(['7', null], [null, 'name'], 0, '')).toThrow(/empty hash/)
  })
  it('go back in as they were exported', () => {
    const columns = ['key', 'type', 'ttl', 'value']
    expect(text(['q', 'list', null, '["a", "b c"]'], columns, 0, '')).toBe('RPUSH q a "b c"')
    expect(text(['s', 'string', '9', 'x'], columns, 0, 'old:')).toBe('SET old:s x\nEXPIRE old:s 9')
    expect(text(['u:1', null, 'yes', 'Asha'], ['key', 'ttl', '.key', 'name'], 0, '')).toBe('HSET u:1 key yes name Asha')
  })
})

describe('reading commands', () => {
  it('reads words, quotes and escapes as redis-cli does', () => {
    expect(parseRedis(`SET  a "x \\"y\\"\\n\\x41"  'it\\'s \\n'`)).toEqual(['SET', 'a', 'x "y"\nA', "it's \\n"])
    expect(parseRedis('SET a ""')).toEqual(['SET', 'a', ''])
    expect(() => parseRedis('SET a "x')).toThrow(/not closed/)
    expect(() => parseRedis('SET "a"b')).toThrow(/space after/)
  })
  it('writes any word so that it is read back', () => {
    for (const w of ['', 'a', 'a b', '"', "'", '\\', 'a\\nb', 'x\ny\t\r\0', 'héllo 😀', '# x', '{"a": 1}', 'user:*', 'a;', ';']) expect(parseRedis(`SET ${redisWord(w)}`), w).toEqual(['SET', w])
  })
  it('takes one command from each line, and skips comments', () => {
    const script = '# first\nGET a;\n\n  SET b "x;y"\r\n'
    const found = splitStatements(script, 'redis')
    expect(found.map((s) => s.sql)).toEqual(['GET a', 'SET b "x;y"'])
    for (const s of found) expect(script.slice(s.start, s.end)).toBe(s.sql)
  })
  it('never loses a semicolon that belongs to a value', () => {
    expect(splitStatements(`SET a ${redisWord('b;')}`, 'redis').flatMap((s) => parseRedis(s.sql))).toEqual(['SET', 'a', 'b;'])
  })
})

describe('judging commands', () => {
  it.each([
    ['get a', 'read'], ['HGETALL a', 'read'], ['SCAN 0', 'read'], ['CONFIG GET maxmemory', 'read'], ['SORT a', 'read'], ['CLIENT LIST', 'read'], ['XINFO STREAM s', 'read'],
    ['SET a 1', 'write'], ['SORT a STORE b', 'write'], ['GETDEL a', 'write'], ['GETEX a', 'write'], ['XREADGROUP GROUP a b STREAMS s >', 'write'], ['FLUSHALL', 'write'],
    ['CONFIG SET a b', 'unknown'], ['EVAL "return 1" 0', 'unknown'], ['SHUTDOWN', 'unknown'], ['NEWCOMMAND', 'unknown'], ['SET "a', 'unknown'], ['MULTI', 'transaction'], ['SELECT 2', 'session'],
  ])('%s is %s', (sql, effect) => expect(judge(sql, 'redis').effect).toBe(effect))
  it('warns about emptying a database', () => {
    expect(judge('flushdb', 'redis').dangers[0]).toMatch(/every key of this database/)
    expect(judge('SHUTDOWN', 'redis').dangers[0]).toMatch(/stops the server/)
  })
  it('keeps a read-only connection from changing anything', () => {
    for (const sql of ['SET a 1', 'EVAL "x" 0', 'CONFIG SET a b', 'SORT a STORE b', 'NEWCOMMAND']) expect(readOnlyObjection(sql, 'redis'), sql).not.toBeNull()
    for (const sql of ['GET a', 'SELECT 1', 'MULTI']) expect(readOnlyObjection(sql, 'redis'), sql).toBeNull()
  })
  it('keeps AI tools to reads that show no passwords and do not hold up the server', () => {
    for (const sql of ['SET a 1', 'KEYS *', 'CONFIG GET requirepass', 'ACL LIST', 'XREAD BLOCK 0 STREAMS s $', 'MULTI', 'SELECT 1', 'GET a\nDEL a', 'CLIENT LIST']) expect(aiReadObjection(sql, 'redis'), sql).not.toBeNull()
    for (const sql of ['GET a', 'SCAN 0 MATCH user:*', 'HGETALL user:1', 'INFO']) expect(aiReadObjection(sql, 'redis'), sql).toBeNull()
  })
  it('hides passwords in the history', () => {
    expect(redact('CONFIG SET requirepass secret', 'redis')).toBe('CONFIG SET requirepass ***')
    expect(redact('ACL SETUSER bob on >secret ~* +@all', 'redis')).toBe('ACL SETUSER bob on >*** "~*" +@all'.replace('"~*"', redisWord('~*')))
    expect(redact('AUTH bob secret', 'redis')).not.toContain('secret')
    expect(redact('MIGRATE h 1 k 0 5 AUTH2 bob secret', 'redis')).not.toContain('secret')
  })
})

describe('groups of keys', () => {
  it.each([
    ['user:42', 'user:*'], ['user:ada', 'user:*'], ['user:42:cart', 'user:*:cart'], ['app:session:9f8e7d6c5b4a', 'app:session:*'], ['config', null], ['1:2', null],
    ['order:0b7c1a52-1d4e-4c7e-9d6e-2a4a3f1b2c3d:items', 'order:*:items'], ['cache:page:v2', 'cache:page:*'], ['a*b:1', 'a\\*b:*'],
  ])('%s belongs to %s', (key, pattern) => {
    expect(patternOf(key)).toBe(pattern)
    if (pattern) expect(inPattern(pattern)(key)).toBe(true)
  })
  it('lets a star stand for one part only', () => {
    const inside = inPattern('user:*')
    expect(['user:1', 'user:1:cart', 'users:1', 'xuser:1'].map(inside)).toEqual([true, false, false, false])
    expect(inPattern('a.b:*')('axb:1')).toBe(false)
  })
  it('counts the largest groups', () => {
    expect([...groupKeys(['b:1', 'b:2', 'a:1', 'lone'], 1)]).toEqual([['b:*', 2]])
  })
})

describe('values and changes', () => {
  it('reads back what it shows', () => {
    for (const v of [{ type: 'list', value: ['a', '"', '\n'] }, { type: 'hash', value: [['a b', '1'], ['c', '']] }, { type: 'zset', value: [['x', '1.5'], ['y', 'inf']] }] as Parameters<typeof redisText>[0][]) expect(readRedis(v.type, redisText(v))).toEqual(v)
  })
  it('only touches what differs, and keeps the time to live', () => {
    expect(update('string', 'a', 'b c')).toBe('SET k "b c" KEEPTTL')
    expect(update('hash', '{"a": "1", "b": "2"}', '{"a": "1", "c": 3}')).toBe('HSET k c 3\nHDEL k b')
    expect(update('set', '["a", "b"]', '["b", "c"]')).toBe('SADD k c\nSREM k a')
    expect(update('zset', '{"a": 1, "b": 2}', '{"a": 5}')).toBe('ZADD k 5 a\nZREM k b')
    expect(update('list', '["a", "b", "c"]', '["a", "x"]')).toBe('LSET k 1 x\nLTRIM k 0 1')
    expect(update('list', '["a"]', '["a", "b"]')).toBe('RPUSH k b')
    expect(update('json', '{"a":1}', '{"a": 2}')).toBe(`JSON.SET k $ ${redisWord('{"a": 2}')}`)
  })
  it('explains values that cannot be saved', () => {
    expect(() => update('list', '["a"]', '[]')).toThrow(/empty list. Delete/)
    expect(() => update('hash', '{"a": "1"}', '[1]')).toThrow(/JSON object/)
    expect(() => update('zset', '{"a": 1}', '{"a": "x"}')).toThrow(/numbers/)
    expect(() => update('stream', '[]', '[1]')).toThrow(/cannot be edited/)
    expect(() => update('list', '["a"]', '[ "a" ]')).toThrow(/still the same/)
  })
  it('turns rows into commands', () => {
    const plain = (c: RowChange) => changeRedis(c, detail(null))
    const hashes = (c: RowChange) => changeRedis(c, detail(['name', 'key']))
    expect(plain({ type: 'insert', values: { key: 'a', value: 'x y', ttl: '60' } })).toBe('SET a "x y"\nEXPIRE a 60')
    expect(plain({ type: 'insert', values: { key: 'a', type: 'list', value: '["x"]' } })).toBe('RPUSH a x')
    expect(plain({ type: 'delete', key: { key: 'a b' } })).toBe('UNLINK "a b"')
    expect(plain({ type: 'update', key: { key: 'a' }, set: { ttl: null, key: 'b' }, before: {} })).toBe('PERSIST a\nRENAMENX a b')
    expect(hashes({ type: 'insert', values: { key: 'user:3', name: 'Mei', '.key': 'k' } })).toBe('HSET user:3 name Mei key k')
    expect(hashes({ type: 'update', key: { key: 'user:3' }, set: { name: null, '.key': 'z' }, before: {} })).toBe('HSET user:3 key z\nHDEL user:3 name')
    expect(() => plain({ type: 'insert', values: { value: 'x' } })).toThrow(/needs a name/)
    expect(() => plain({ type: 'insert', values: { key: 'a', type: 'stream', value: '[]' } })).toThrow(/one of/)
    expect(() => plain({ type: 'update', key: { key: 'a' }, set: { ttl: '-1' }, before: {} })).toThrow(/whole number/)
  })
})

describe('URLs', () => {
  it('reads Redis and Valkey URLs', () => {
    expect(parseConnectionUrl('REDIS_URL="redis://localhost:6380/2"')).toEqual({ engine: 'redis', host: 'localhost', port: 6380, database: 'db2', user: '', tls: { mode: 'disable' } })
    expect(parseConnectionUrl('rediss://default:p%40ss@cache.example.com')).toEqual({ engine: 'redis', host: 'cache.example.com', port: 6379, database: '', user: '', password: 'p@ss', tls: { mode: 'verify' } })
    expect(parseConnectionUrl('redis://:se/cr@t@h:1')).toMatchObject({ host: 'h', port: 1, password: 'se/cr@t' })
    expect(parseConnectionUrl('valkey://bob:x@[::1]:7000/0?db=1')).toMatchObject({ host: '::1', user: 'bob', port: 7000, database: 'db0' })
    expect(parseConnectionUrl('redis://h/name')).toBeNull()
  })
})
