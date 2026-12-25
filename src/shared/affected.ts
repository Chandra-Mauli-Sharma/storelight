import { firstRows, quoteIdent, splitStatements, tokenize } from './sql'
import { isSql, type Engine, type TableColumn, type TableDetail } from './types'

/** A name as the server knows it. */
export function plainName(text: string, quoted: boolean, engine: Engine): string {
  if (!quoted) return engine === 'postgres' ? text.toLowerCase() : engine === 'oracle' ? text.toUpperCase() : text
  const close = text.at(-1)!
  return text.slice(1, -1).replaceAll(close + close, close)
}

/** Queries that show which rows an UPDATE or DELETE would change. Null when that cannot be said for sure from the statement alone. */
export interface AffectedSql {
  count: string
  rows: string
  verb: 'UPDATE' | 'DELETE'
  /** The table as it is written in the statement, one or more names without their quotes. */
  table: string[]
  /** Reads these columns of the same rows. */
  pick(columns: string[]): string
  /** Whether an UPDATE gives a new value to this column. */
  sets(column: string): boolean
  /** Reads the same rows with the values that an UPDATE would give them, after all their columns. Null when only running it would tell. */
  after(columns: Pick<TableColumn, 'name' | 'type' | 'kind'>[], sample?: number): { sql: string; set: number[] } | null
}

/** Gives something else each time, so that a second look finds other rows or values. */
const CHANCE = /^(?:rand|random|random_uuid|gen_random_uuid|newid|newsequentialid|uuid|uuid_short|uuidv\d|uuid_generate_v\d|sys_guid|dbms_random|setseed|nextval|sleep|pg_sleep|clock_timestamp)$/i
const byChance = (tokens: { kind: string; text: string }[]): boolean => tokens.some((t) => (t.kind === 'word' || t.kind === 'ident') && CHANCE.test(t.text)) || tokens.some((t) => t.text === ':=')

/** The value as the column would keep it, such as with two decimals. */
function kept(value: string, { type, kind }: Pick<TableColumn, 'type' | 'kind'>, engine: Engine): string {
  if (engine === 'sqlite') return `(${value})`
  if (engine !== 'mysql') return `CAST((${value}) AS ${type})`
  // MySQL casts to a few types only.
  const decimal = /^decimal(\(\d+(?:,\s*\d+)?\))/i.exec(type)?.[1]
  const to = decimal ? `DECIMAL${decimal}` : /^(?:tiny|small|medium|big)?int/i.test(type) ? (/unsigned/i.test(type) ? 'UNSIGNED' : 'SIGNED') : /^date$/i.test(type) ? 'DATE' : /^(?:datetime|timestamp)/i.test(type) ? `DATETIME${/\(\d\)/.exec(type)?.[0] ?? ''}` : null
  return to && kind !== 'boolean' ? `CAST((${value}) AS ${to})` : `(${value})`
}

export function affectedSql(sql: string, engine: Engine, sample = 5): AffectedSql | null {
  if (!isSql(engine) || engine === 'clickhouse') return null
  const [statement] = splitStatements(sql, engine)
  if (!statement) return null
  const text = statement.sql
  const tokens = tokenize(text, engine).filter((t) => t.kind !== 'comment')
  const word = (i: number): string => (tokens[i]?.kind === 'word' ? tokens[i].text.toUpperCase() : '')
  if (tokens.some((t) => t.kind === 'hint' || t.kind === 'semicolon')) return null
  const remove = word(0) === 'DELETE'
  if (!remove && word(0) !== 'UPDATE') return null
  // Oracle can do without the FROM.
  const from = word(1) === 'FROM'
  if (remove && !from && engine !== 'oracle') return null
  let i = remove && from ? 2 : 1
  const start = i
  const name = (at: number): boolean => tokens[at]?.kind === 'ident' || (tokens[at]?.kind === 'word' && !/^(?:LOW_PRIORITY|QUICK|IGNORE|ONLY|OR|TOP|SET|WHERE)$/.test(word(at)))
  if (!name(i)) return null
  while (tokens[i + 1]?.text === '.' && name(i + 2)) i += 2
  const names = tokens.slice(start, i + 1).filter((t) => t.text !== '.').map((t) => plainName(t.text, t.kind === 'ident', engine))
  if (word(i + 1) === 'AS') i++
  if (name(i + 1)) i++
  const table = text.slice(tokens[start]!.start, tokens[i]!.end)
  let where = i + 1
  const afterTable = where
  if (!remove) {
    if (word(where) !== 'SET') return null
    while (where < tokens.length && !(tokens[where]!.depth === 0 && word(where) === 'WHERE')) {
      // Another table takes part, or only some of the rows are changed.
      if (tokens[where]!.depth === 0 && /^(?:FROM|JOIN|ORDER|LIMIT|OPTION|OUTPUT|RETURNING)$/.test(word(where)) && word(where - 1) !== 'DISTINCT') { if (word(where) === 'RETURNING') break; return null }
      where++
    }
  }
  const given = tokens.slice(afterTable, where)
  /** What the SET gives to each column, or null when it is not a plain list of columns and values. */
  const assignments = (): Map<string, string> | null => {
    const found = new Map<string, string>()
    const parts: (typeof tokens)[] = [[]]
    for (const t of given.slice(1)) { if (t.text === ',' && t.depth === 0) parts.push([]); else parts.at(-1)!.push(t) }
    for (const part of parts) {
      const equals = part.findIndex((t) => t.text === '=')
      const value = part.slice(equals + 1)
      const target = part.slice(0, equals)
      if (equals < 1 || !value.length || !target.every((t, at) => (at % 2 ? t.text === '.' : t.kind === 'word' || t.kind === 'ident'))) return null
      if (value.length === 1 && value[0]!.kind === 'word' && value[0]!.text.toUpperCase() === 'DEFAULT') return null
      // Taking the next number of a sequence would use it up.
      if (byChance(value) || value.some((t) => t.kind === 'word' && /^NEXT$/i.test(t.text))) return null
      const last = target.at(-1)!
      // MySQL works from left to right, and uses the new values of the columns before.
      if (engine === 'mysql' && value.some((t) => (t.kind === 'word' || t.kind === 'ident') && found.has(plainName(t.text, t.kind === 'ident', engine).toLowerCase()))) return null
      found.set(plainName(last.text, last.kind === 'ident', engine).toLowerCase(), text.slice(value[0]!.start, value.at(-1)!.end))
    }
    return found
  }
  let condition = ''
  if (word(where) === 'WHERE') {
    let end = where + 1
    while (end < tokens.length && !(tokens[end]!.depth === 0 && /^(?:RETURNING|ORDER|LIMIT|OPTION)$/.test(word(end)))) end++
    if (/^(?:ORDER|LIMIT|OPTION)$/.test(word(end)) || word(where + 1) === 'CURRENT') return null
    if (byChance(tokens.slice(where + 1, end))) return null
    condition = ` WHERE ${text.slice(tokens[where + 1]!.start, tokens[end - 1]!.end)}`
  } else if (where < tokens.length && word(where) !== 'RETURNING') return null
  return {
    verb: remove ? 'DELETE' : 'UPDATE', table: names,
    pick: (columns) => `SELECT ${columns.map((c) => quoteIdent(c, engine)).join(', ')} FROM ${table}${condition}`,
    sets: (column) => given.some((t) => plainName(t.text, t.kind === 'ident', engine).toLowerCase() === column.toLowerCase()),
    after: (columns, limit = sample) => {
      const values = remove ? null : assignments()
      if (!values) return null
      const set = columns.flatMap((c, at) => (values.has(c.name.toLowerCase()) ? [at] : []))
      if (set.length !== values.size) return null
      const list = [...columns.map((c) => quoteIdent(c.name, engine)), ...set.map((at, n) => `${kept(values.get(columns[at]!.name.toLowerCase())!, columns[at]!, engine)} AS ${quoteIdent(`new_${n + 1}`, engine)}`)]
      return { set, sql: `SELECT ${engine === 'mssql' ? `TOP (${limit}) ` : ''}${list.join(', ')} FROM ${table}${condition}${engine === 'mssql' ? '' : firstRows(limit, engine)}` }
    },
    count: `SELECT COUNT(*) AS ${quoteIdent('rows', engine)} FROM ${table}${condition}`,
    rows: `SELECT ${engine === 'mssql' ? `TOP (${sample}) ` : ''}* FROM ${table}${condition}${engine === 'mssql' ? '' : firstRows(sample, engine)}`,
  }
}

/** An INSERT that writes out its rows, whose new keys can be asked for. */
export interface InsertedSql {
  verb: 'INSERT'
  table: string[]
  rows: number
  /** The statement, made to give back the key of each new row where the server can do that. */
  withKeys(detail: TableDetail): string
  /** The keys as they are written in the statement. Null when one is not a plain value, or is left to the server. */
  keys(detail: TableDetail): Record<string, string>[] | null
}
export const undoableSql = (sql: string, engine: Engine): AffectedSql | InsertedSql | null => affectedSql(sql, engine) ?? insertedSql(sql, engine)

export function insertedSql(sql: string, engine: Engine): InsertedSql | null {
  if (!isSql(engine) || engine === 'clickhouse') return null
  const found = splitStatements(sql, engine)
  if (found.length !== 1) return null
  const text = found[0]!.sql
  const tokens = tokenize(text, engine).filter((t) => t.kind !== 'comment')
  if (tokens.some((t) => t.kind === 'hint' || t.kind === 'semicolon')) return null
  const word = (i: number): string => (tokens[i]?.kind === 'word' ? tokens[i].text.toUpperCase() : '')
  if (word(0) !== 'INSERT' || word(1) !== 'INTO') return null
  let i = 2
  const name = (at: number): boolean => tokens[at]?.kind === 'ident' || (tokens[at]?.kind === 'word' && !/^(?:VALUES|SELECT|DEFAULT|SET|TABLE)$/.test(word(at)))
  if (!name(i)) return null
  while (tokens[i + 1]?.text === '.' && name(i + 2)) i += 2
  const table = tokens.slice(2, i + 1).filter((t) => t.text !== '.').map((t) => plainName(t.text, t.kind === 'ident', engine))
  i++
  /** What is between a bracket and the one that closes it, cut at its commas. */
  const list = (): string[] | null => {
    if (tokens[i]?.text !== '(') return null
    const parts: string[] = []
    let depth = 0
    let from = tokens[i]!.end
    for (; i < tokens.length; i++) {
      const t = tokens[i]!
      if (t.text === '(') depth++
      else if (t.text === ')') depth--
      if (depth === 0 || (depth === 1 && t.text === ',')) { parts.push(text.slice(from, t.start).trim()); from = t.end }
      if (depth === 0) { i++; return parts }
    }
    return null
  }
  let columns: string[] | null = null
  if (tokens[i]?.text === '(') {
    const given = list()
    if (!given) return null
    columns = given.map((c) => plainName(c, /^["`[]/.test(c), engine))
  }
  if (word(i) !== 'VALUES') return null
  const values = tokens[i]!.start
  const rows: string[][] = []
  do {
    i++
    const row = list()
    if (!row) return null
    rows.push(row)
  } while (tokens[i]?.text === ',')
  // Something else, such as ON CONFLICT or RETURNING, comes after the rows.
  if (i < tokens.length) return null
  const head = text.slice(0, values).trimEnd()
  const names = (detail: TableDetail, before = ''): string => detail.rowKey.map((k) => before + quoteIdent(k, engine)).join(', ')
  return {
    verb: 'INSERT', table, rows: rows.length,
    withKeys: (detail) => {
      if (engine === 'postgres' || engine === 'duckdb' || engine === 'sqlite') return `${text} RETURNING ${names(detail)}`
      if (engine !== 'mssql') return text
      // Without INTO this is refused on a table that has a trigger.
      const types = detail.rowKey.map((k) => `${quoteIdent(k, engine)} ${detail.columns.find((c) => c.name === k)!.type}`)
      return `DECLARE @storelight_keys TABLE (${types.join(', ')});\n${head} OUTPUT ${names(detail, 'INSERTED.')} INTO @storelight_keys ${text.slice(values)};\nSELECT ${names(detail)} FROM @storelight_keys`
    },
    keys: (detail) => {
      const order = (columns ?? detail.columns.map((c) => c.name)).map((c) => c.toLowerCase())
      const keys = rows.map((row) => Object.fromEntries(detail.rowKey.map((k) => [k, plainValue(row[order.indexOf(k.toLowerCase())])])))
      return keys.some((k) => Object.values(k).includes(null)) ? null : (keys as Record<string, string>[])
    },
  }
}
const plainValue = (text: string | undefined): string | null =>
  text === undefined ? null : /^-?\d+$/.test(text) ? text : /^'(?:[^'\\]|'')*'$/.test(text) ? text.slice(1, -1).replaceAll("''", "'") : null
