/** What is special about Oracle's SQL and PL/SQL. */
import { qualified, tokenize, type Judgement, type StatementEffect, type Token } from './sql'
import type { ColumnKind } from './types'

const word = (t: Token | undefined): string => (t?.kind === 'word' ? t.text.toUpperCase() : '')
const code = (sql: string, engine: 'oracle' | 'spanner' | 'hana' | 'db2' = 'oracle'): Token[] => tokenize(sql, engine).filter((t) => t.kind !== 'comment')
/** The name that a word means: in capitals, unless it is in quotes. */
const nameOf = (t: Token): string => (t.kind === 'ident' ? t.text.slice(1, -1) : t.text.toUpperCase())
/** The name as it was written, for databases that find it in any case. */
const written = (t: Token): string => (t.kind === 'ident' ? t.text.slice(1, -1) : t.text)
/** A name that can be written without quotes. Others need them each time they are used. */
export const oracleWord = (name: string): string => (/^[a-z][a-z0-9_$#]*$/.test(name) ? name.toUpperCase() : name)

/** The kind of code that `CREATE` makes when it is something with PL/SQL inside, and where its name is. */
function unitAt(tokens: Token[], from = 0): { type: string; name: number } | null {
  let i = from
  if (word(tokens[i]) !== 'CREATE') return null
  i++
  if (word(tokens[i]) === 'OR' && word(tokens[i + 1]) === 'REPLACE') i += 2
  if (/^(?:NON)?EDITIONABLE$/.test(word(tokens[i]))) i++
  const type = word(tokens[i])
  if (!/^(?:FUNCTION|PROCEDURE|PACKAGE|TRIGGER|TYPE)$/.test(type)) return null
  i++
  const body = (type === 'PACKAGE' || type === 'TYPE') && word(tokens[i]) === 'BODY'
  if (body) i++
  if (word(tokens[i]) === 'IF') i += 3
  return { type: body ? `${type} BODY` : type, name: i }
}

/** What a `CREATE PROCEDURE` or the like makes. Without a schema, it is the current one. */
export function unitOf(sql: string): { schema: string | null; name: string; type: string } | null {
  const tokens = code(sql)
  const unit = unitAt(tokens)
  const first = unit && tokens[unit.name]
  if (!unit || !first) return null
  const second = tokens[unit.name + 1]?.text === '.' ? tokens[unit.name + 2] : undefined
  return second ? { schema: nameOf(first), name: nameOf(second), type: unit.type } : { schema: null, name: nameOf(first), type: unit.type }
}

/** Code as the server keeps it, made into a statement that names its schema. The server puts spaces where a schema was written. */
export function namedUnit(text: string, schema: string, name: string): string {
  const words = code(text)
  const first = words.findIndex((t) => t.kind === 'ident' || (t.kind === 'word' && !/^(?:EDITIONABLE|NONEDITIONABLE|PROCEDURE|FUNCTION|PACKAGE|BODY|TRIGGER)$/i.test(t.text)))
  const last = words[first + 1]?.text === '.' ? words[first + 2]! : words[first]!
  return `CREATE OR REPLACE ${words.slice(0, first).map((t) => `${t.text} `).join('')}${qualified(schema, name, 'oracle')}${text.slice(last.end)}`
}

/** Whether this is a block of PL/SQL that runs at once. `BEGIN` alone is how this app opens a transaction. */
export const isBlock = (sql: string): boolean => {
  const tokens = code(sql)
  return word(tokens[0]) === 'DECLARE' || (word(tokens[0]) === 'BEGIN' && tokens.length > 1) || (tokens[0]?.text === '<' && tokens[1]?.text === '<')
}

/** Lines that Oracle's own programs understand, and that end where the line does. */
const LINE = /^(?:set\s+(?:serverout\w*|echo|feed\w*|define|def|verify|ver|lin\w+|pages\w*|pagesize|head\w*|timing|term\w*|trims\w*|trimout|long|longchunksize|sqlbl\w*|sqlprompt|colsep|wrap|tab|autotrace|autocommit|scan|escape|numw\w*|numformat|arraysize|null|underline|space)\b|(?:prompt|rem|remark|spool|show|whenever|ttitle|btitle|col|column|clear|pause|exec|execute|desc|describe)(?=\s|$))[^\n]*/i
/** What one of those lines asks for, or null when it is SQL. */
export function lineCommand(sql: string): { run: string } | { describe: { schema: string | null; name: string } } | { ignored: true } | null {
  const text = sql.replace(/^(?:\s|--[^\n]*(?:\n|$)|\/\*[^]*?\*\/)+/, '').replace(/;?\s*$/, '')
  if (text.includes('\n') || LINE.exec(text)?.[0] !== text) return null
  const [, first = '', rest = ''] = /^(\w+)\s*(.*)$/s.exec(text) ?? []
  if (/^exec(?:ute)?$/i.test(first)) return { run: `BEGIN ${rest}; END;` }
  if (!/^desc(?:ribe)?$/i.test(first)) return { ignored: true }
  const names = code(rest).filter((t) => t.kind === 'word' || t.kind === 'ident').map(nameOf)
  return names.length === 1 ? { describe: { schema: null, name: names[0]! } } : names.length === 2 ? { describe: { schema: names[0]!, name: names[1]! } } : null
}

/**
 * Splits at semicolons, and at a line with only a slash as Oracle's own programs do. The semicolons inside PL/SQL
 * do not count. Where the end of such code cannot be told for sure, only the slash ends it.
 */
export function splitOracle(script: string, add: (start: number, end: number) => void): void {
  const tokens = tokenize(script, 'oracle')
  const alone = (t: Token): boolean => {
    if (t.text !== '/') return false
    const eol = script.indexOf('\n', t.end)
    return !script.slice(script.lastIndexOf('\n', t.start) + 1, t.start).trim() && !script.slice(t.end, eol < 0 ? undefined : eol).trim()
  }
  let start = 0
  /** `plain` ends at the next semicolon, `counted` when every BEGIN has its END, and `slash` only at a slash. */
  let mode: 'plain' | 'counted' | 'slash' | null = null
  let open = 0
  let began = false
  let header = 0
  let skip = 0
  const close = (end: number, next: number): void => { add(start, end); start = next; mode = null; open = 0; began = false }
  for (const [i, t] of tokens.entries()) {
    if (t.kind === 'comment' || t.start < skip) continue
    if (mode === null && !script.slice(script.lastIndexOf('\n', t.start) + 1, t.start).trim()) {
      const line = LINE.exec(script.slice(t.start, t.start + 2000))?.[0]
      if (line) { close(t.start + line.replace(/;\s*$/, '').length, skip = t.start + line.length); continue }
    }
    if (alone(t)) { close(t.start, t.end); continue }
    if (mode === null) {
      const next = tokens.slice(i, i + 24).filter((x) => x.kind !== 'comment')
      const unit = unitAt(next)
      const first = word(t)
      if (first === 'BEGIN' && next[1]?.kind !== 'semicolon') mode = 'counted'
      else if (first === 'DECLARE' || (t.text === '<' && next[1]?.text === '<')) mode = 'counted'
      else if (unit) mode = unit.type === 'TYPE' ? 'plain' : /^PACKAGE/.test(unit.type) || unit.type === 'TYPE BODY' ? 'slash' : 'counted'
      else if (first === 'WITH' && /^(?:FUNCTION|PROCEDURE)$/.test(word(next[1]))) mode = 'slash'
      else mode = 'plain'
      header = unit ? next[unit.name]!.start : t.start
    }
    if (t.kind === 'semicolon') {
      if (mode === 'plain') close(t.start, t.end)
      else if (mode === 'counted' && began && open === 0) close(t.end, t.end)
      continue
    }
    const w = word(t)
    if (mode !== 'counted' || !w) continue
    const before = word(tokens.slice(0, i).findLast((x) => x.kind !== 'comment'))
    if (!began && t.start > header && /^(?:PROCEDURE|FUNCTION|COMPOUND)$/.test(w)) mode = 'slash'
    else if (w === 'BEGIN') { open++; began = true }
    else if (began && /^(?:IF|LOOP|CASE)$/.test(w) && before !== 'END') open++
    else if (began && w === 'END') open = Math.max(0, open - 1)
  }
  add(start, script.length)
}

/** What is different from other servers, or null when the ordinary rules are right. */
export function judgeOracle(sql: string): Judgement | null {
  const tokens = code(sql)
  const words = tokens.map(word)
  const [verb = '', second = ''] = words
  const say = (effect: StatementEffect, dangers: string[] = []): Judgement => ({ verb: verb || 'BEGIN', effect, dangers })
  const line = lineCommand(sql)
  if (line && 'run' in line) return judgeOracle(line.run)
  if (line) return say('read')
  if (isBlock(sql)) {
    const dangers: string[] = []
    // Each piece of the block is looked at by itself, because a condition of one says nothing about another.
    for (const [i, w] of words.entries()) {
      if (w !== 'DELETE' && w !== 'UPDATE') continue
      if (words[i - 1] === 'FOR' || words[i - 1] === 'ON' || tokens[i - 1]?.text === '.') continue
      const end = tokens.findIndex((t, n) => n > i && t.kind === 'semicolon')
      if (!words.slice(i, end < 0 ? undefined : end).includes('WHERE')) dangers.push(w === 'UPDATE' ? 'It updates every row of a table, because it has no WHERE clause.' : 'It deletes every row of a table, because it has no WHERE clause.')
    }
    return say(words.includes('EXECUTE') || /\bdbms_sql\b/i.test(sql) ? 'unknown' : 'write', [...new Set(dangers)])
  }
  if (unitAt(tokens)) return say('schema')
  if (verb === 'WITH' && /^(?:FUNCTION|PROCEDURE)$/.test(second)) return say('unknown')
  if (verb === 'ALTER' && second === 'SESSION') return say('session')
  if (verb === 'LOCK') return say('transaction')
  if (verb === 'PURGE') return say('schema', ['It permanently removes what was dropped.'])
  if (verb === 'FLASHBACK') return say('schema', ['It puts a table back to how it was, and loses what changed since.'])
  if (/^(?:AUDIT|NOAUDIT|ASSOCIATE|DISASSOCIATE|ADMINISTER)$/.test(verb)) return say('schema')
  if (verb === 'DROP' && second === 'TABLE' && !words.includes('PURGE')) return say('schema', ['It drops a table.'])
  return null
}

/** The packages that a query can use without reaching out of the database. */
const HARMLESS = /^(?:dbms_(?:lob|random|crypto|utility|rowid|metadata|xplan|mview_stats|assert|output)|utl_(?:raw|i18n|match|encode|lms))$/i
/** What reaches files, other servers or other sessions, by calling a package or through a link to another database. */
export function oracleOutside(sql: string): string | null {
  const tokens = code(sql)
  const found = tokens.find((t) => (t.kind === 'word' || t.kind === 'ident') && /^"?(?:utl_|dbms_|(?:http|db|xdb)?uritype\b|sys_eval)/i.test(t.text) && !HARMLESS.test(t.text.replaceAll('"', '')))
  if (found) return `${found.text} can affect more than this query.`
  return tokens.some((t, i) => t.text === '@' && /^(?:word|ident)$/.test(tokens[i + 1]?.kind ?? '')) ? 'This asks another database, through a link.' : null
}

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i
const quoted = (text: string): string => `'${text.replaceAll("'", "''")}'`
/** A piece of text in a statement can have at most 4000 bytes. */
const MAX_TEXT = 4000

export function oracleLiteral(value: string | null, kind: ColumnKind, readable = false): string {
  if (value === null) return 'NULL'
  const v = value.trim()
  if (kind === 'number') {
    // Only a float holds a number as large or as small as that.
    if (NUMBER.test(v)) return Math.abs(Number(/e([+-]?\d+)$/i.exec(v)?.[1] ?? 0)) > 120 ? `${v}d` : v
    if (/^nan$/i.test(v)) return 'BINARY_DOUBLE_NAN'
    if (/^[+-]?inf(?:inity)?$/i.test(v)) return `${v.startsWith('-') ? '-' : ''}BINARY_DOUBLE_INFINITY`
    throw new Error(`"${value}" is not a number.`)
  }
  if (kind === 'boolean' && /^(?:true|false|0|1)$/i.test(v)) return /^(?:true|1)$/i.test(v) ? 'TRUE' : 'FALSE'
  if (kind === 'binary') {
    if (!/^0x(?:[0-9a-f]{2})*$/i.test(value)) throw new Error('Binary values must be written as 0x followed by pairs of hex digits.')
    if (value.length > MAX_TEXT + 2 && !readable) throw new Error('Oracle takes at most 2000 bytes of binary data in a statement, and this value is longer.')
    return `HEXTORAW('${value.slice(2)}')`
  }
  if (kind === 'temporal') {
    const at = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d)?)(\.\d{1,9})?)?\s*(Z|[+-]\d\d:?\d\d)?$/.exec(v)
    if (at) {
      const [, day, time, fraction = '', zone] = at
      if (!time && !zone) return `DATE '${day}'`
      const full = `${day} ${time ? (time.length === 5 ? `${time}:00` : time) : '00:00:00'}`
      if (zone) return `TIMESTAMP '${full}${fraction} ${zone === 'Z' ? '+00:00' : zone.replace(/^(...)(\d\d)$/, '$1:$2')}'`
      return Number(fraction || 0) ? `TIMESTAMP '${full}${fraction}'` : `TO_DATE('${full}', 'YYYY-MM-DD HH24:MI:SS')`
    }
  }
  if (readable || value.length * 3 <= MAX_TEXT || new TextEncoder().encode(value).length <= MAX_TEXT) return value.includes('\0') && !readable ? `(${value.split('\0').map(quoted).join(' || CHR(0) || ')})` : quoted(value)
  const parts: string[] = []
  for (let i = 0; i < value.length;) {
    let end = Math.min(i + 1300, value.length)
    // Never between the two halves of one character.
    if (/[\uD800-\uDBFF]/.test(value[end - 1]!) && end < value.length) end--
    parts.push(`TO_CLOB(${quoted(value.slice(i, end))})`)
    i = end
  }
  return parts.join(' || ')
}

/**
 * Which column of the table each column of a result is, for a query that only names columns. Null where it is something else.
 * The server itself does not say.
 */
export function plainColumns(sql: string, all: string[], engine: 'oracle' | 'spanner' | 'hana' | 'db2' = 'oracle'): (string | null)[] | null {
  const tokens = code(sql, engine)
  if (word(tokens[0]) !== 'SELECT' || /^(?:DISTINCT|UNIQUE)$/.test(word(tokens[1]))) return null
  const from = tokens.findIndex((t) => t.depth === 0 && word(t) === 'FROM')
  if (from < 0) return null
  const items: Token[][] = [[]]
  for (const t of tokens.slice(word(tokens[1]) === 'ALL' ? 2 : 1, from)) {
    if (t.depth === 0 && t.text === ',') items.push([])
    else items.at(-1)!.push(t)
  }
  return items.flatMap((item): (string | null)[] => {
    const rest = item[1]?.text === '.' ? item.slice(2) : item
    const [first] = rest
    if (!first) return [null]
    if (first.text === '*') return rest.length === 1 ? all : [null]
    if (first.kind !== 'word' && first.kind !== 'ident') return [null]
    // What follows can only be another name for it.
    const alias = rest.slice(word(rest[1]) === 'AS' ? 2 : 1)
    if (alias.length > 1 || (alias[0] && alias[0].kind !== 'word' && alias[0].kind !== 'ident')) return [null]
    // Spanner finds a name in any case, also in quotes.
    if (engine === 'spanner') return [all.find((c) => c.toLowerCase() === written(first).toLowerCase()) ?? null]
    const name = nameOf(first)
    return [all.includes(name) ? name : null]
  })
}

/** The schema that a query on one table names, or null when it names only the table. */
export function schemaRead(sql: string, engine: 'oracle' | 'spanner' | 'hana' | 'db2' = 'oracle'): string | null {
  const tokens = code(sql, engine)
  const from = tokens.findIndex((t) => t.depth === 0 && word(t) === 'FROM')
  return tokens[from + 2]?.text === '.' ? (engine === 'spanner' ? written : nameOf)(tokens[from + 1]!) : null
}

/** A value as text, so that it can be compared or searched. With `whole`, it can be longer than text that is grouped or sorted. */
export function oracleValue(name: string, type: string, whole: boolean): string {
  const cut = (lob: string): string => (whole ? lob : `DBMS_LOB.SUBSTR(${lob}, 1000, 1)`)
  if (/clob$/.test(type)) return cut(name)
  if (type === 'json') return whole ? `JSON_SERIALIZE(${name} RETURNING CLOB)` : `JSON_SERIALIZE(${name} RETURNING VARCHAR2(4000) TRUNCATE)`
  // On its own, the server writes 0.1 as .1 and a float with digits that nobody gave it.
  if (/^binary_/.test(type)) return `JSON_VALUE(JSON_ARRAY(${name}), '$[0]')`
  if (/^(?:number|integer|float)/.test(type)) return `REGEXP_REPLACE(TO_CHAR(${name}, 'TM9'), '^(-?)\\.', '\\10.')`
  return type === 'xmltype' ? cut(`XMLSERIALIZE(CONTENT ${name} AS CLOB)`) : `TO_CHAR(${name})`
}

/** Words that cannot be a name without quotes, next to those of every database. */
export const ORACLE_RESERVED = new Set('access audit cluster comment compress connect current date decimal exclusive file float identified immediate increment initial integer level lock long maxextents minus mlslabel mode modify noaudit nocompress nowait number of offline online option pctfree prior public raw rename resource revoke rowid rownum session set share size smallint start successful synonym sysdate table then to trigger uid union unique update user validate values varchar varchar2 view whenever where with'.split(' '))
