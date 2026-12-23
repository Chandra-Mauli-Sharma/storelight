import type { Engine } from './types'

export interface Snippet { short: string; name: string; text: string }

/** Typed names for what is written most. A place in ${} is selected, and Tab goes to the next one. */
const SQL: Snippet[] = [
  { short: 'sel', name: 'Rows of a table', text: 'SELECT *\nFROM ${table}\nWHERE ${condition}\nLIMIT 100;' },
  { short: 'cnt', name: 'Count by group', text: 'SELECT ${column}, count(*) AS n\nFROM ${table}\nGROUP BY ${column}\nORDER BY n DESC;' },
  { short: 'dup', name: 'Values that repeat', text: 'SELECT ${column}, count(*) AS n\nFROM ${table}\nGROUP BY ${column}\nHAVING count(*) > 1\nORDER BY n DESC;' },
  { short: 'ins', name: 'Add a row', text: 'INSERT INTO ${table} (${columns})\nVALUES (${values});' },
  { short: 'upd', name: 'Change rows', text: 'UPDATE ${table}\nSET ${column} = ${value}\nWHERE ${condition};' },
  { short: 'cte', name: 'Query with a named part', text: 'WITH ${name} AS (\n  ${query}\n)\nSELECT *\nFROM ${name};' },
]
export const builtIn = (engine: Engine): Snippet[] =>
  engine === 'mongodb' || engine === 'redis' ? [] : engine === 'mssql' ? SQL.map((s) => (s.short === 'sel' ? { ...s, text: 'SELECT TOP 100 *\nFROM ${table}\nWHERE ${condition};' } : s)) : SQL.filter((s) => engine !== 'clickhouse' || s.short !== 'upd')

/** Why a short name does not work, or null. */
export function shortProblem(short: string, others: string[]): string | null {
  if (!/^[\p{L}_][\p{L}\p{N}_]{1,29}$/u.test(short)) return 'A short name has 2 to 30 letters, digits or underscores, and starts with a letter.'
  return others.some((o) => o.toLowerCase() === short.toLowerCase()) ? 'Another query has this short name.' : null
}
