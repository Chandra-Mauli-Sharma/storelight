/**
 * Redis has no tables and no query language. Commands are written as in redis-cli, one on each line.
 * Keys are shown in groups that share a pattern, such as user:*, with one row for each key.
 */
import type { Statement, StatementEffect } from './sql'
import type { Cell, RowChange, TableColumn, TableDetail } from './types'

export class RedisSyntaxError extends Error {
  constructor(message: string, readonly position: number) { super(message) }
}

/** Reads one command into its words, with the quotes and escapes of redis-cli. */
export function parseRedis(text: string): string[] {
  const words: string[] = []
  let i = 0
  for (;;) {
    while (i < text.length && /\s/.test(text[i]!)) i++
    if (i >= text.length) return words
    let word = ''
    while (i < text.length && !/\s/.test(text[i]!)) {
      const quote = text[i]!
      if (quote !== '"' && quote !== "'") { word += text[i++]; continue }
      const from = i++
      for (;;) {
        if (i >= text.length) throw new RedisSyntaxError(`A ${quote === '"' ? 'double' : 'single'} quote is not closed.`, from)
        const c = text[i++]!
        if (c === quote) break
        if (c !== '\\' || i >= text.length) { word += c; continue }
        const next = text[i++]!
        if (quote === "'") word += next === "'" ? "'" : `\\${next}`
        else if (next === 'x' && /^[0-9a-f]{2}/i.test(text.slice(i, i + 2))) {
          const code = parseInt(text.slice(i, i + 2), 16)
          // Bytes above 7f are only half a character, which a text cannot hold.
          if (code > 0x7f) throw new RedisSyntaxError('Bytes above \\x7f are not supported. Write the character itself.', i - 2)
          word += String.fromCharCode(code)
          i += 2
        } else word += ({ n: '\n', r: '\r', t: '\t', b: '\b', a: '\x07' } as Record<string, string>)[next] ?? next
      }
      if (i < text.length && !/\s/.test(text[i]!)) throw new RedisSyntaxError('Put a space after the closing quote.', i)
    }
    words.push(word)
  }
}

/** Writes a word so that it is read back as it is. */
export function redisWord(value: string): string {
  if (/^[\p{L}\p{N}_.:/@*?{}[\]+=,<>()$%&|~^!-]+$/u.test(value)) return value
  return `"${value.replace(/[\\"]/g, '\\$&').replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t').replace(/[\x00-\x1f\x7f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`)}"`
}
const line = (...words: string[]): string => words.map(redisWord).join(' ')

/** One command on each line. Lines that start with # are comments. */
export function splitRedis(script: string): Statement[] {
  const out: Statement[] = []
  let at = 0
  for (const raw of script.split('\n')) {
    // A semicolon at the end is a habit from SQL.
    const sql = raw.trim().replace(/\s*;$/, '')
    const start = at + raw.length - raw.trimStart().length
    if (sql && !sql.startsWith('#')) out.push({ sql, start, end: start + sql.length })
    at += raw.length + 1
  }
  return out
}

const words = (list: string): Set<string> => new Set(list.trim().split(/\s+/))
const READS = words(`
  GET MGET GETRANGE SUBSTR STRLEN GETBIT BITCOUNT BITPOS BITFIELD_RO EXISTS TYPE TTL PTTL EXPIRETIME PEXPIRETIME KEYS SCAN RANDOMKEY DBSIZE DUMP LCS
  HGET HMGET HGETALL HKEYS HVALS HLEN HEXISTS HSTRLEN HSCAN HRANDFIELD HTTL HPTTL HEXPIRETIME HPEXPIRETIME LRANGE LLEN LINDEX LPOS SMEMBERS SISMEMBER SMISMEMBER SCARD SRANDMEMBER SSCAN SINTER SUNION SDIFF SINTERCARD
  ZRANGE ZRANGEBYSCORE ZRANGEBYLEX ZREVRANGE ZREVRANGEBYSCORE ZREVRANGEBYLEX ZRANK ZREVRANK ZSCORE ZMSCORE ZCARD ZCOUNT ZLEXCOUNT ZSCAN ZRANDMEMBER ZINTER ZUNION ZDIFF ZINTERCARD
  XRANGE XREVRANGE XLEN XREAD XINFO XPENDING GEOPOS GEODIST GEOHASH GEOSEARCH GEORADIUS_RO GEORADIUSBYMEMBER_RO PFCOUNT SORT_RO PING ECHO TIME INFO LASTSAVE LOLWUT ROLE
  JSON.GET JSON.MGET JSON.TYPE JSON.STRLEN JSON.ARRLEN JSON.ARRINDEX JSON.OBJKEYS JSON.OBJLEN JSON.RESP FT.SEARCH FT.AGGREGATE FT.INFO FT._LIST FT.EXPLAIN FT.TAGVALS TS.GET TS.MGET TS.RANGE TS.REVRANGE TS.MRANGE TS.INFO BF.EXISTS BF.MEXISTS BF.INFO CF.EXISTS CF.COUNT CF.INFO
`)
/** Commands whose second word says whether they read. */
const READ_PARTS: Record<string, Set<string>> = {
  OBJECT: words('ENCODING FREQ IDLETIME REFCOUNT HELP'), MEMORY: words('USAGE STATS DOCTOR HELP'), COMMAND: words('COUNT DOCS INFO LIST GETKEYS HELP'), CONFIG: words('GET HELP'), CLIENT: words('LIST INFO ID GETNAME HELP'),
  SLOWLOG: words('GET LEN HELP'), LATENCY: words('DOCTOR GRAPH HISTORY LATEST HELP'), CLUSTER: words('INFO NODES SLOTS SHARDS KEYSLOT MYID COUNTKEYSINSLOT GETKEYSINSLOT HELP'), PUBSUB: words('CHANNELS NUMSUB NUMPAT HELP'),
  ACL: words('WHOAMI CAT LIST USERS GETUSER HELP'), FUNCTION: words('LIST STATS DUMP HELP'), SCRIPT: words('EXISTS HELP'), MODULE: words('LIST HELP'), XINFO: words('STREAM GROUPS CONSUMERS HELP'),
}
const WRITES = words(`
  SET SETNX SETEX PSETEX MSET MSETNX GETSET GETDEL GETEX APPEND SETRANGE SETBIT BITOP BITFIELD INCR INCRBY INCRBYFLOAT DECR DECRBY DEL UNLINK EXPIRE PEXPIRE EXPIREAT PEXPIREAT PERSIST RENAME RENAMENX COPY MOVE RESTORE SORT
  HSET HSETNX HMSET HDEL HINCRBY HINCRBYFLOAT HEXPIRE HPEXPIRE HEXPIREAT HPEXPIREAT HPERSIST HGETDEL HGETEX HSETEX LPUSH RPUSH LPUSHX RPUSHX LPOP RPOP LSET LREM LTRIM LINSERT LMOVE RPOPLPUSH LMPOP BLPOP BRPOP BLMOVE BLMPOP BRPOPLPUSH
  SADD SREM SPOP SMOVE SINTERSTORE SUNIONSTORE SDIFFSTORE ZADD ZREM ZINCRBY ZPOPMIN ZPOPMAX ZMPOP BZPOPMIN BZPOPMAX BZMPOP ZREMRANGEBYSCORE ZREMRANGEBYRANK ZREMRANGEBYLEX ZRANGESTORE ZINTERSTORE ZUNIONSTORE ZDIFFSTORE
  XADD XDEL XTRIM XACK XCLAIM XAUTOCLAIM XGROUP XREADGROUP XSETID GEOADD GEOSEARCHSTORE GEORADIUS GEORADIUSBYMEMBER PFADD PFMERGE PUBLISH SPUBLISH FLUSHDB FLUSHALL SWAPDB
  JSON.SET JSON.MSET JSON.MERGE JSON.DEL JSON.FORGET JSON.NUMINCRBY JSON.STRAPPEND JSON.ARRAPPEND JSON.ARRINSERT JSON.ARRPOP JSON.ARRTRIM JSON.TOGGLE JSON.CLEAR TS.ADD TS.CREATE TS.INCRBY TS.DECRBY TS.DEL BF.ADD BF.MADD BF.RESERVE CF.ADD CF.DEL
`)
/** These take over the connection, change what it answers in, or never end. */
const NOT_HERE: Record<string, string> = {
  SUBSCRIBE: 'listens until it is stopped', PSUBSCRIBE: 'listens until it is stopped', SSUBSCRIBE: 'listens until it is stopped', MONITOR: 'listens until it is stopped', SYNC: 'copies the server', PSYNC: 'copies the server',
  HELLO: 'changes how the server answers', RESET: 'ends the session', QUIT: 'closes the connection', AUTH: 'changes the user. Edit the connection instead',
}

function wordsOf(sql: string): string[] {
  try { return parseRedis(sql) } catch { return [] }
}

/** Why a command cannot be used here, or null when it can. */
export function redisObjection(command: string[]): string | null {
  const name = command[0]?.toUpperCase() ?? ''
  if (NOT_HERE[name]) return `${name} ${NOT_HERE[name]}, so it is not supported here.`
  if (name === 'CLIENT' && /^(?:REPLY|TRACKING|KILL|PAUSE|SETINFO)$/i.test(command[1] ?? '')) return `CLIENT ${command[1]!.toUpperCase()} is not supported here.`
  return null
}

export function judgeRedis(sql: string): { verb: string; effect: StatementEffect; dangers: string[] } {
  const command = wordsOf(sql)
  const name = command[0]?.toUpperCase() ?? ''
  const part = command[1]?.toUpperCase() ?? ''
  const options = command.slice(1).map((w) => w.toUpperCase())
  const is = (effect: StatementEffect, ...dangers: string[]) => ({ verb: READ_PARTS[name] && part ? `${name} ${part}` : name, effect, dangers })
  if (READ_PARTS[name]) {
    if (READ_PARTS[name].has(part)) return is('read')
    return is('unknown', ...(name === 'CONFIG' && part === 'SET' ? ['It changes a setting of the whole server.'] : []))
  }
  if (name === 'SELECT') return is('session')
  if (['MULTI', 'EXEC', 'DISCARD', 'WATCH', 'UNWATCH'].includes(name)) return is('transaction')
  if (READS.has(name)) return is('read')
  if (WRITES.has(name)) {
    if (name === 'SORT' && !options.includes('STORE')) return is('read')
    if (name === 'FLUSHALL') return is('write', 'It deletes every key of every database on the server.')
    if (name === 'FLUSHDB') return is('write', 'It deletes every key of this database.')
    if (name === 'SWAPDB') return is('write', 'It swaps two whole databases.')
    return is('write')
  }
  if (name === 'SHUTDOWN') return is('unknown', 'It stops the server.')
  return is('unknown')
}

/** Why an AI tool may not run a command as a plain read, or null when it may. */
export function redisAiObjection(sql: string): string | null {
  const [name = '', part = ''] = wordsOf(sql).map((w) => w.toUpperCase())
  if (name === 'CONFIG' || name === 'ACL') return `${name} can show passwords.`
  if (name === 'KEYS') return 'KEYS stops the server while it looks at every key. Use SCAN.'
  if (name === 'XREAD' && /\bBLOCK\b/i.test(sql)) return 'XREAD with BLOCK waits for new entries.'
  if (name === 'CLIENT' && part === 'LIST') return 'CLIENT LIST shows the addresses of other people.'
  return null
}

/** Hides passwords in a command that is kept in the history. */
export function redactRedis(sql: string): string {
  const command = wordsOf(sql)
  const [name, part] = command.map((w) => w.toUpperCase())
  if (name === 'CONFIG' && part === 'SET') return command.map((w, i) => redisWord(i > 2 && /pass|auth|user/i.test(command[i - 1]!) ? '***' : w)).join(' ')
  if (name === 'ACL' && part === 'SETUSER') return command.map((w) => redisWord(/^[><#!]/.test(w) ? `${w[0]}***` : w)).join(' ')
  if (name === 'AUTH') return 'AUTH ***'
  if (name === 'MIGRATE') return command.map((w, i) => redisWord(command.slice(0, i).some((x) => /^AUTH2?$/i.test(x)) ? '***' : w)).join(' ')
  return sql
}

// Groups of keys.

export const ALL_KEYS = '*'
/** Whether a part of a key names one thing, such as 42 or a UUID, and not a kind of thing. */
const isId = (part: string): boolean => /^\d+$/.test(part) || /^[0-9a-f-]{8,}$/i.test(part) && /\d/.test(part) || (part.length >= 6 && /\d/.test(part) && !/^[a-z]+[-_]?v?\d$/i.test(part)) || part.includes('@') || part.length > 40
const escapeGlob = (text: string): string => text.replace(/[\\*?[\]]/g, '\\$&')

/** The pattern of the group that a key belongs to, or null for a key without parts. */
export function patternOf(key: string): string | null {
  const parts = key.split(':')
  if (parts.length < 2) return null
  const shape = parts.map((p) => (isId(p) ? '*' : escapeGlob(p)))
  if (shape.every((p) => p === '*')) return null
  // The last part is the name of one thing when nothing before it is.
  if (!shape.includes('*')) shape[shape.length - 1] = '*'
  return shape.join(':')
}

/** A star in the name of a group stands for one part, and not for several as it does for the server. */
export function inPattern(pattern: string): (key: string) => boolean {
  if (pattern === ALL_KEYS) return () => true
  const source = pattern.replace(/\\([\s\S])|(\*)|([.+?^${}()|[\]/])/g, (_all, escaped: string | undefined, star: string | undefined, special: string | undefined) => (escaped !== undefined ? escaped.replace(/[\\.*+?^${}()|[\]/]/g, '\\$&') : star ? '[^:]*' : `\\${special}`))
  const test = new RegExp(`^${source}$`, 's')
  return (key) => test.test(key)
}

/** The groups that a sample of keys falls into, the largest first and at most `max`. */
export function groupKeys(keys: Iterable<string>, max: number): Map<string, number> {
  const counts = new Map<string, number>()
  for (const key of keys) {
    const pattern = patternOf(key)
    if (pattern !== null) counts.set(pattern, (counts.get(pattern) ?? 0) + 1)
  }
  return new Map([...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, max).sort((a, b) => a[0].localeCompare(b[0])))
}

const column = (name: string, type: string, more: Partial<TableColumn> = {}): TableColumn => ({ name, type, kind: 'text', nullable: false, default: null, primaryKey: false, generated: false, autoIncrement: false, comment: '', ...more })
const KEY = column('key', 'key', { primaryKey: true })
const TTL = column('ttl', 'seconds', { kind: 'number', nullable: true, comment: 'Seconds until the key is deleted. Empty when it stays' })

/** The column of a hash field. A field that is called key or ttl gets a dot, to keep it apart from those two. */
export const fieldColumn = (field: string): string => (/^\.*(?:key|ttl)$/.test(field) ? `.${field}` : field)
const fieldOf = (name: string): string => (/^\.+(?:key|ttl)$/.test(name) ? name.slice(1) : name)

/** How a group is shown: hashes get a column for each field, and everything else one for its value. */
export function redisColumns(fields: string[] | null): TableColumn[] {
  if (!fields) return [KEY, column('type', 'type', { comment: 'What the key holds' }), TTL, column('value', 'value', { comment: 'Lists, sets, sorted sets and hashes are written as JSON' })]
  return [KEY, TTL, ...fields.map((name) => column(fieldColumn(name), 'field', { nullable: true }))]
}
export const isHashTable = (detail: Pick<TableDetail, 'columns'>): boolean => !detail.columns.some((c) => c.name === 'type' && c.type === 'type')

export const NEW_TYPES = ['string', 'hash', 'list', 'set', 'zset', 'json'] as const

// Values as they are shown and edited.

const jsonText = (value: unknown): string => JSON.stringify(value)
export type RedisValue =
  | { type: 'string' | 'json'; value: string }
  | { type: 'list' | 'set'; value: string[] }
  | { type: 'hash' | 'zset'; value: [string, string][] }

/** Score texts such as inf are not JSON numbers, so those stay in quotes. */
const pairsText = (pairs: [string, string][], numbers: boolean): string => `{${pairs.map(([k, v]) => `${jsonText(k)}: ${numbers && /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/.test(v) ? v : jsonText(v)}`).join(', ')}}`
export function redisText(value: RedisValue): string {
  switch (value.type) {
    case 'string': case 'json': return value.value
    case 'list': case 'set': return `[${value.value.map(jsonText).join(', ')}]`
    default: return pairsText(value.value, value.type === 'zset')
  }
}

/** Reads an edited value back. Numbers and other plain JSON values count as their text. */
export function readRedis(type: string, text: string): RedisValue {
  if (type === 'string') return { type, value: text }
  const what: Record<string, string> = { json: 'JSON', list: 'a JSON list, such as ["a", "b"]', set: 'a JSON list, such as ["a", "b"]', hash: 'a JSON object, such as {"name": "Ada"}', zset: 'a JSON object with scores, such as {"ada": 10}' }
  if (!what[type]) throw new Error(`A ${type || 'key of this type'} cannot be edited here. Use a command in a query tab.`)
  const wrong = new Error(`The value of a ${type === 'zset' ? 'sorted set' : type} has to be ${what[type]}.`)
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { throw wrong }
  if (type === 'json') return { type, value: text }
  const plain = (v: unknown): string => { if (v === null || typeof v === 'object') throw wrong; return String(v) }
  if (type === 'list' || type === 'set') {
    if (!Array.isArray(parsed)) throw wrong
    const list = parsed.map(plain)
    return { type, value: type === 'set' ? [...new Set(list)] : list }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw wrong
  const pairs = Object.entries(parsed).map(([k, v]): [string, string] => [k, plain(v)])
  if (type === 'zset' && pairs.some(([, v]) => !/^[+-]?(?:inf(?:inity)?|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)$/i.test(v))) throw new Error('The scores of a sorted set have to be numbers.')
  return { type: type as 'hash' | 'zset', value: pairs }
}

const isEmpty = (value: RedisValue): boolean => Array.isArray(value.value) && value.value.length === 0

/** The commands that make a new key. */
function create(key: string, value: RedisValue): string[] {
  if (isEmpty(value)) throw new Error(`Redis cannot hold an empty ${value.type === 'zset' ? 'sorted set' : value.type}.`)
  switch (value.type) {
    case 'string': return [line('SET', key, value.value)]
    case 'json': return [line('JSON.SET', key, '$', value.value)]
    case 'list': return [line('RPUSH', key, ...value.value)]
    case 'set': return [line('SADD', key, ...value.value)]
    case 'hash': return [line('HSET', key, ...value.value.flat())]
    case 'zset': return [line('ZADD', key, ...value.value.flatMap(([m, s]) => [s, m]))]
  }
}

/** The commands that turn one value into another. Only what differs is touched, and the time to live stays. */
function alter(key: string, before: RedisValue, after: RedisValue): string[] {
  if (isEmpty(after)) throw new Error(`Redis cannot hold an empty ${after.type === 'zset' ? 'sorted set' : after.type}. Delete the key instead.`)
  if (after.type === 'string') return [`${line('SET', key, after.value)} KEEPTTL`]
  if (after.type === 'json') return create(key, after)
  const out: string[] = []
  if (after.type === 'set' && before.type === 'set') {
    const gone = before.value.filter((v) => !after.value.includes(v))
    const fresh = after.value.filter((v) => !before.value.includes(v))
    // Adding goes first, because a key that is empty for a moment loses its time to live.
    if (fresh.length) out.push(line('SADD', key, ...fresh))
    if (gone.length) out.push(line('SREM', key, ...gone))
  } else if ((after.type === 'hash' || after.type === 'zset') && before.type === after.type) {
    const old = new Map(before.value)
    const now = new Map(after.value)
    const fresh = after.value.filter(([k, v]) => old.get(k) !== v)
    const gone = [...old.keys()].filter((k) => !now.has(k))
    if (fresh.length) out.push(after.type === 'hash' ? line('HSET', key, ...fresh.flat()) : line('ZADD', key, ...fresh.flatMap(([m, s]) => [s, m])))
    if (gone.length) out.push(line(after.type === 'hash' ? 'HDEL' : 'ZREM', key, ...gone))
  } else if (after.type === 'list' && before.type === 'list') {
    const same = Math.min(before.value.length, after.value.length)
    for (let i = 0; i < same; i++) if (before.value[i] !== after.value[i]) out.push(line('LSET', key, String(i), after.value[i]!))
    if (after.value.length > same) out.push(line('RPUSH', key, ...after.value.slice(same)))
    else if (before.value.length > same) out.push(line('LTRIM', key, '0', String(same - 1)))
  }
  return out
}

function ttlCommand(key: string, ttl: string | null): string {
  if (ttl === null || ttl.trim() === '') return line('PERSIST', key)
  if (!/^[1-9]\d{0,14}$/.test(ttl.trim())) throw new Error('Time to live is a whole number of seconds, or empty to keep the key.')
  return line('EXPIRE', key, ttl.trim())
}

/** What a hash row holds in its field columns. */
const fieldsIn = <T extends Cell>(values: Record<string, T>): [string, T][] => Object.entries(values).filter(([name]) => name !== 'key' && name !== 'ttl').map(([name, v]) => [fieldOf(name), v])

/** The commands for one changed row, one on each line. */
export function changeRedis(change: RowChange, detail: TableDetail): string {
  const hashes = isHashTable(detail)
  if (change.type === 'insert') {
    const key = change.values['key']
    if (!key) throw new Error('A new key needs a name.')
    const type = hashes ? 'hash' : (change.values['type'] || 'string').trim().toLowerCase()
    if (!(NEW_TYPES as readonly string[]).includes(type)) throw new Error(`The type of a new key is one of ${NEW_TYPES.join(', ')}.`)
    const value: RedisValue = hashes ? { type: 'hash', value: fieldsIn(change.values).filter((f): f is [string, string] => f[1] !== null) } : readRedis(type, change.values['value'] ?? '')
    const ttl = change.values['ttl']
    return [...create(key, value), ...(ttl ? [ttlCommand(key, ttl)] : [])].join('\n')
  }
  const key = change.key['key']
  if (key === undefined) throw new Error('The key is missing.')
  if (change.type === 'delete') return line('UNLINK', key)
  const { set, before } = change
  if (!Object.keys(set).length) throw new Error('There is nothing to update.')
  const out: string[] = []
  if (hashes) {
    const fields = fieldsIn(set)
    const fresh = fields.filter((f): f is [string, string] => f[1] !== null)
    const gone = fields.filter(([, v]) => v === null).map(([name]) => name)
    if (fresh.length) out.push(line('HSET', key, ...fresh.flat()))
    if (gone.length) out.push(line('HDEL', key, ...gone))
  } else if (set['value'] !== undefined) {
    const type = before['type']
    const old = before['value']
    if (typeof type !== 'string' || typeof old !== 'string') throw new Error('This value is too large to edit here. Use a command in a query tab.')
    out.push(...alter(key, readRedis(type, old), readRedis(type, set['value'] ?? '')))
  }
  if (set['type'] !== undefined) throw new Error('The type of a key cannot change. Delete the key and add it again.')
  if (set['ttl'] !== undefined) out.push(ttlCommand(key, set['ttl']))
  if (set['key'] !== undefined) {
    if (!set['key']) throw new Error('A key needs a name.')
    out.push(line('RENAMENX', key, set['key']))
  }
  // Such as a list that was only written differently, such as with other spaces.
  if (!out.length) throw new Error(`The value of ${key} is still the same.`)
  return out.join('\n')
}

/** The key and values for a row of a file. An export of keys goes back in as it was, and any other row becomes a hash. */
export function rowToKey(row: (string | null)[], mapping: (string | null)[], keyColumn: number, prefix: string): { change: RowChange; detail: TableDetail } {
  const name = row[keyColumn]
  if (!name) throw new Error('The column that names the keys is empty here.')
  const values: Record<string, string | null> = Object.create(null) as Record<string, string | null>
  mapping.forEach((column, i) => { if (column !== null && i !== keyColumn) values[column] = row[i] ?? null })
  // The key column can also be a field of its own, such as an id.
  const own = mapping[keyColumn]
  if (own !== null && own !== undefined && own !== 'key') values[own] = name
  values['key'] = prefix + name
  const fields = holdsWholeKeys(mapping) ? null : Object.keys(values)
  return { change: { type: 'insert', values }, detail: { schema: '', name: ALL_KEYS, kind: 'table', columns: redisColumns(fields), foreignKeys: [], referencedBy: [], indexes: [], rowKey: ['key'] } }
}
/** The group of the keys that start with this. */
export const groupOf = (prefix: string): string => (prefix.endsWith(':') ? `${prefix}*` : ALL_KEYS)
/** True for a file with what each key holds in one column, as in an export of several kinds of keys. */
export const holdsWholeKeys = (columns: (string | null)[]): boolean => ['key', 'type', 'value'].every((c) => columns.includes(c))

/** Every command the editor offers. */
export const REDIS_COMMANDS = [...READS, ...WRITES, ...Object.entries(READ_PARTS).flatMap(([name, parts]) => [...parts].filter((p) => p !== 'HELP').map((p) => `${name} ${p}`)), 'SELECT', 'MULTI', 'EXEC', 'DISCARD', 'EVAL'].sort()
