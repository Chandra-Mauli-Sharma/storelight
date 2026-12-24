import { firstRows, quoteIdent, splitStatements, tokenize } from './sql'
import { isSql, type Engine } from './types'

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
  let condition = ''
  if (word(where) === 'WHERE') {
    let end = where + 1
    while (end < tokens.length && !(tokens[end]!.depth === 0 && /^(?:RETURNING|ORDER|LIMIT|OPTION)$/.test(word(end)))) end++
    if (/^(?:ORDER|LIMIT|OPTION)$/.test(word(end)) || word(where + 1) === 'CURRENT') return null
    condition = ` WHERE ${text.slice(tokens[where + 1]!.start, tokens[end - 1]!.end)}`
  } else if (where < tokens.length && word(where) !== 'RETURNING') return null
  return {
    verb: remove ? 'DELETE' : 'UPDATE', table: names,
    pick: (columns) => `SELECT ${columns.map((c) => quoteIdent(c, engine)).join(', ')} FROM ${table}${condition}`,
    sets: (column) => given.some((t) => plainName(t.text, t.kind === 'ident', engine).toLowerCase() === column.toLowerCase()),
    count: `SELECT COUNT(*) AS ${quoteIdent('rows', engine)} FROM ${table}${condition}`,
    rows: `SELECT ${engine === 'mssql' ? `TOP (${sample}) ` : ''}* FROM ${table}${condition}${engine === 'mssql' ? '' : firstRows(sample, engine)}`,
  }
}
