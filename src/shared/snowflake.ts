import { judge, tokenize, type Judgement, type Statement, type Token } from './sql'
import { judgeScript, splitBlocks } from './blocks'
import type { ColumnKind } from './types'

/** Where the accounts of Snowflake answer. Any other host is a server for testing, or one that stands in front. */
export const isSnowflake = (host: string): boolean => /\.snowflakecomputing\.(?:com|cn)$/i.test(host.trim())

/** What a connection to Snowflake needs besides its host. */
export interface SnowflakeOptions {
  /** The file with the private key. Empty means that the password is an access token. */
  key?: string
  /** What runs the queries, and is paid for while it does. */
  warehouse?: string
  role?: string
  schema?: string
  /** The name of the account, when it cannot be read from the host. */
  account?: string
}
const NAME = /^(?:[^"]{1,255}|"[^"]{1,255}")$/
const named = (what: string) => (v: string): string | null => (NAME.test(v) ? null : `"${v}" is not the name of a ${what}.`)
const CHECKS: Record<keyof SnowflakeOptions, (value: string) => string | null> = {
  key: (v) => (/^(?:\/|~\/|[a-z]:[\\/])/i.test(v) ? null : 'Give the full path of the key file, starting with / or ~/.'),
  warehouse: named('warehouse'),
  role: named('role'),
  schema: named('schema'),
  account: (v) => (/^[\w-]+(?:\.[\w-]+)*$/.test(v) ? null : `"${v}" is not the identifier of a Snowflake account.`),
}

export function snowflakeOptions(text: string): SnowflakeOptions {
  const out: SnowflakeOptions = {}
  for (const [name, raw] of new URLSearchParams(text)) {
    if (!(name in CHECKS)) throw new Error(`${name} is not a setting of a Snowflake connection. There are ${Object.keys(CHECKS).join(', ')}.`)
    const key = name as keyof SnowflakeOptions
    const value = raw.trim()
    if (!value) continue
    const wrong = CHECKS[key](value)
    if (wrong) throw new Error(wrong)
    out[key] = value
  }
  return out
}
export const writeSnowflakeOptions = (options: SnowflakeOptions): string =>
  new URLSearchParams(Object.entries(options).filter((e): e is [string, string] => Boolean(e[1]))).toString()

/**
 * The host of an account, from what people have at hand: its identifier, its host or the address of the web page.
 * The host has hyphens where the name of an account has underscores, so that name is kept too.
 */
export function snowflakeHost(text: string): { host: string; account?: string } {
  const given = text.trim().replace(/^https?:\/\//i, '').replace(/[/?#:].*$/, '')
  // app.snowflake.com/myorg/myaccount is what the browser shows.
  const page = /^(?:https?:\/\/)?app\.snowflake\.com\/([\w-]+)\/([\w-]+)/i.exec(text.trim())
  const name = page ? `${page[1]}-${page[2]}` : given.replace(/\.snowflakecomputing\.(?:com|cn)$/i, '')
  const whole = isSnowflake(given)
  if (!page && !whole && !/^(?:[a-z][\w]*-[\w-]+|[a-z]{2,3}\d{4,6}(?:\.[a-z\d-]+){0,2})$/i.test(name)) return { host: given }
  const end = whole && /\.cn$/i.test(given) ? 'cn' : 'com'
  return { host: `${name.replaceAll('_', '-').toLowerCase()}.snowflakecomputing.${end}`, ...(name.includes('_') ? { account: name.toUpperCase() } : {}) }
}

/** The account as a signed sign-in names it: in capitals, and without the region that can come after it. */
export function accountOf(host: string, options: SnowflakeOptions): string {
  const name = options.account ?? host.replace(/\.snowflakecomputing\.(?:com|cn)$/i, '')
  return (/\.global$/i.test(name) ? name.replace(/-[^-]*\.global$/i, '') : name.split('.')[0]!).toUpperCase()
}

/** A name as someone types it: plain ones mean capitals, and quotes keep a name as it is. */
export function typedName(text: string): string {
  const quoted = /^"(.+)"$/.exec(text.trim())
  return quoted ? quoted[1]! : /^[a-z_][\w$]*$/i.test(text.trim()) ? text.trim().toUpperCase() : text.trim()
}

/** A column of a result, as the server describes it. */
export interface SnowflakeField { name: string; type: string; length?: number | null; precision?: number | null; scale?: number | null; nullable?: boolean }

const LONGEST = 16_777_216
export function snowflakeType({ type, length, precision, scale }: Pick<SnowflakeField, 'type' | 'length' | 'precision' | 'scale'>): string {
  const plain = type.toUpperCase()
  if (plain === 'FIXED') return `NUMBER(${precision ?? 38},${scale ?? 0})`
  if (plain === 'REAL') return 'FLOAT'
  if (plain === 'TEXT') return length && length < LONGEST ? `VARCHAR(${length})` : 'VARCHAR'
  if (plain === 'BINARY') return length && length < LONGEST / 2 ? `BINARY(${length})` : 'BINARY'
  if (/^TIME/.test(plain) && scale !== undefined && scale !== null && scale !== 9) return `${plain}(${scale})`
  return plain
}
/** Leaves out what every column of a type has, so that a list of columns is easy to read. */
export const shortType = (type: string): string => type.replace(/^VARCHAR\((?:16777216|134217728)\)/, 'VARCHAR').replace(/^BINARY\((?:8388608|67108864)\)/, 'BINARY').replace(/^(TIME\w*)\(9\)/, '$1')

export function snowflakeKind(type: string): ColumnKind {
  if (/^(?:NUMBER|DECIMAL|NUMERIC|DECFLOAT|(?:BIG|SMALL|TINY|BYTE)?INT|INTEGER|FLOAT\d?|DOUBLE|REAL)\b/i.test(type)) return 'number'
  if (/^(?:VARCHAR|N?CHAR|CHARACTER|STRING|TEXT|NVARCHAR2?)\b/i.test(type)) return 'text'
  if (/^(?:VAR)?BINARY\b/i.test(type)) return 'binary'
  if (/^BOOLEAN\b/i.test(type)) return 'boolean'
  if (/^(?:DATE|TIME)/i.test(type)) return 'temporal'
  if (/^(?:VARIANT|OBJECT|ARRAY|MAP)\b/i.test(type)) return 'json'
  return 'other'
}

const two = (n: number): string => String(n).padStart(2, '0')
const day = (at: Date): string => {
  const year = at.getUTCFullYear()
  return `${year < 0 ? '-' : ''}${String(Math.abs(year)).padStart(4, '0')}-${two(at.getUTCMonth() + 1)}-${two(at.getUTCDate())}`
}
/** Seconds with their decimals become a time of day, and the day before it. The decimals before 1970 also count upwards. */
function moment(text: string, minutes = 0): { date: string; time: string } | null {
  const parts = /^(-?)(\d+)(?:\.(\d{1,9}))?$/.exec(text)
  if (!parts) return null
  let whole = BigInt(parts[2]!)
  let rest = BigInt((parts[3] ?? '').padEnd(9, '0'))
  if (parts[1]) { whole = -whole; if (rest) { whole -= 1n; rest = 1_000_000_000n - rest } }
  const at = new Date(Number(whole + BigInt(minutes * 60)) * 1000)
  if (Number.isNaN(at.getTime())) return null
  const fraction = rest ? `.${String(rest).padStart(9, '0').replace(/0+$/, '')}` : ''
  return { date: day(at), time: `${two(at.getUTCHours())}:${two(at.getUTCMinutes())}:${two(at.getUTCSeconds())}${fraction}` }
}

/** What the server sends for a value is always text, but dates and times are numbers in it. */
export function readSnowflake(type: string, value: string | null): string | null {
  if (value === null) return null
  switch (type.toUpperCase()) {
    case 'DATE': return /^-?\d+$/.test(value) ? day(new Date(Number(value) * 86_400_000)) : value
    case 'TIME': return moment(value)?.time ?? value
    case 'TIMESTAMP_NTZ': { const at = moment(value); return at ? `${at.date} ${at.time}` : value }
    case 'TIMESTAMP_LTZ': { const at = moment(value); return at ? `${at.date} ${at.time} +00:00` : value }
    case 'TIMESTAMP_TZ': {
      const [seconds = '', given = '1440'] = value.split(' ')
      const offset = Number(given) - 1440
      const at = moment(seconds, offset)
      return at ? `${at.date} ${at.time} ${offset < 0 ? '-' : '+'}${two(Math.floor(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)}` : value
    }
    case 'BINARY': return /^[\da-f]*$/i.test(value) ? `0x${value.toLowerCase()}` : value
    case 'BOOLEAN': return value === '1' ? 'true' : value === '0' ? 'false' : value.toLowerCase()
    default: return value
  }
}

/** Text in the way that the server reads it, whatever it holds. */
export const snowflakeText = (text: string): string => {
  if (text.includes('\0')) throw new Error('Text cannot contain a NUL character here.')
  return `'${text.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`
}

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i
export function snowflakeLiteral(value: string | null, kind: ColumnKind): string {
  if (value === null) return 'NULL'
  if (kind === 'number') {
    const v = value.trim()
    if (NUMBER.test(v)) return v
    if (/^(?:nan|-?inf(?:inity)?)$/i.test(v)) return `'${v.toLowerCase().replace('infinity', 'inf')}'::FLOAT`
    throw new Error(`"${value}" is not a number.`)
  }
  if (kind === 'boolean' && /^(?:true|false|0|1)$/i.test(value.trim())) return /^(?:true|1)$/i.test(value.trim()) ? 'TRUE' : 'FALSE'
  if (kind === 'binary') {
    if (!/^0x(?:[0-9a-f]{2})*$/i.test(value)) throw new Error('Binary values must be written as 0x followed by pairs of hex digits.')
    return `TO_BINARY('${value.slice(2)}', 'HEX')`
  }
  return snowflakeText(value)
}

/** A new row is given as VALUES, which take no functions for these types, so that they are read from text around it. */
export function fromText(name: string, type: string): string {
  if (/^VARIANT\b/i.test(type)) return `PARSE_JSON(${name})`
  if (/^OBJECT\b/i.test(type)) return `PARSE_JSON(${name})::OBJECT`
  if (/^ARRAY\b/i.test(type)) return `PARSE_JSON(${name})::ARRAY`
  if (/^MAP\b/i.test(type)) return `PARSE_JSON(${name})::${type}`
  if (/^(?:GEOGRAPHY|GEOMETRY)\b/i.test(type)) return `TO_${type.toUpperCase()}(${name})`
  if (/^VECTOR\b/i.test(type)) return `PARSE_JSON(${name})::${type}`
  return name
}

const word = (t: Token | undefined): string => (t?.kind === 'word' ? t.text.toUpperCase() : '')
const BEGINS_BLOCK = (words: string[]): boolean => words[0] === 'BEGIN' && Boolean(words[1]) && words[1] !== 'TRANSACTION' && words[1] !== 'WORK' && words[1] !== 'NAME'

/** Whether what follows this start needs what it makes, because the server keeps nothing between two requests. */
export function snowflakeHolds(words: string[]): boolean {
  const [first, second = ''] = words
  if (first === 'SET' || first === 'UNSET') return true
  if (first === 'ALTER') return second === 'SESSION'
  if (first === 'BEGIN') return !BEGINS_BLOCK(words)
  if (first === 'START') return second === 'TRANSACTION'
  if (first !== 'CREATE') return false
  const rest = second === 'OR' ? words.slice(3) : words.slice(1)
  return /^(?:TEMP|TEMPORARY|VOLATILE)$/.test(rest[0] ?? '') || (/^(?:LOCAL|GLOBAL)$/.test(rest[0] ?? '') && /^TEMP/.test(rest[1] ?? ''))
}
export const splitSnowflake = (script: string): Statement[] => splitBlocks(script, 'snowflake', snowflakeHolds)
/** Every statement of a script on its own, which is how the server answers it. */
export const piecesOf = (script: string): Statement[] => splitBlocks(script, 'snowflake', () => false)

const EFFECTS = ['read', 'session', 'transaction', 'write', 'schema', 'unknown'] as const
/** What only Snowflake has. Null leaves the statement to the rules that all databases share. */
export function judgeSnowflake(sql: string): Judgement | null {
  const tokens = tokenize(sql, 'snowflake').filter((t) => t.kind !== 'comment')
  while (tokens.at(-1)?.kind === 'semicolon') tokens.pop()
  const verb = word(tokens[0])
  // ->> runs one statement after the other, and each can be of any kind.
  const pipes = tokens.flatMap((t, i) => (t.text === '-' && t.depth === 0 && tokens[i + 1]?.text === '>' && tokens[i + 2]?.text === '>' ? [i] : []))
  if (pipes.length) {
    const parts = [0, ...pipes.map((p) => p + 3)].map((from, i) => judge(sql.slice(tokens[from]?.start ?? sql.length, pipes[i] === undefined ? undefined : tokens[pipes[i]!]!.start), 'snowflake'))
    const worst = parts.reduce((a, b) => (EFFECTS.indexOf(b.effect) > EFFECTS.indexOf(a.effect) ? b : a))
    return { verb: worst.verb, effect: worst.effect, dangers: [...new Set(parts.flatMap((p) => p.dangers))] }
  }
  const block = verb === 'DECLARE' || (verb === 'BEGIN' && tokens.length > 1 && BEGINS_BLOCK(tokens.slice(0, 2).map(word)))
  // The body of a routine has semicolons too, but only the routine is made.
  if (block || (verb !== 'CREATE' && tokens.some((t) => t.kind === 'semicolon'))) return judgeScript(sql, 'snowflake', tokens)
  switch (verb) {
    case 'LIST': case 'LS': return { verb, effect: 'read', dangers: [] }
    case 'COPY': case 'PUT': case 'GET': return { verb, effect: 'write', dangers: [] }
    case 'REMOVE': case 'RM': return { verb, effect: 'write', dangers: ['It deletes files, which cannot be undone.'] }
    case 'UNDROP': return { verb, effect: 'schema', dangers: [] }
    case 'UNSET': return { verb, effect: 'session', dangers: [] }
    case 'CALL': case 'EXECUTE': return { verb, effect: 'unknown', dangers: [] }
    case 'WITH': return tokens.some((t) => word(t) === 'CALL' && t.depth === 0) ? { verb: 'CALL', effect: 'unknown', dangers: [] } : null
    case 'ALTER': return word(tokens[1]) === 'SESSION' ? { verb, effect: 'session', dangers: [] } : null
    case 'INSERT': return word(tokens[1]) === 'OVERWRITE' ? { verb, effect: 'write', dangers: ['It empties the table before it adds the new rows.'] } : null
    case 'CREATE': return word(tokens[1]) === 'OR' && tokens.slice(3, 6).some((t) => word(t) === 'TABLE') ? { verb, effect: 'schema', dangers: ['A table of this name is replaced, with all of its rows.'] } : null
    default: return null
  }
}

/** Functions that act on the account, ask models or other servers, or show what others were answered. */
const OUT = /^(?:system\$(?!typeof$|clustering_|estimate_|last_change).*|ai_\w+|result_scan|get_presigned_url|build_(?:scoped|stage)_file_url|infer_schema|directory|identifier|search_preview|complete|embed_text\w*|classify_text|extract_answer|summarize|translate|sentiment|parse_document|finetune)$/i
export function snowflakeOutside(sql: string): string | null {
  const tokens = tokenize(sql, 'snowflake').filter((t) => t.kind !== 'comment')
  for (const [i, t] of tokens.entries()) {
    if (t.kind === 'word' && t.text.startsWith('@')) return `${t.text} would be read as files, which can hold more than this database does.`
    if (word(t) === 'TABLE' && tokens[i + 1]?.text === '(' && tokens[i + 2]?.kind === 'string') return 'Write the name of the table itself in place of TABLE(…).'
    if (tokens[i + 1]?.text !== '(' || (t.kind !== 'word' && t.kind !== 'ident')) continue
    const name = t.text.replace(/^"|"$/g, '')
    if (/^(?:summarize|translate|sentiment|complete)$/i.test(name) && !/^cortex$/i.test(tokens[i - 2]?.text.replace(/"/g, '') ?? '')) continue
    if (OUT.test(name)) return `${name} can affect or read more than this query, or cost money for every row.`
  }
  return null
}
