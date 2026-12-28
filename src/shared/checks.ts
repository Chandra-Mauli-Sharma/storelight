/** Check constraints: the rules that a table keeps for its rows, such as a price above zero. */
import { tokenize } from './sql'
import type { Engine, TableCheck } from './types'

/** The kinds of databases whose rules can be read, and be written with a new table. */
export const hasChecks = (engine: Engine | undefined): boolean => !!engine && ['mysql', 'postgres', 'mssql', 'oracle', 'sqlite', 'duckdb', 'spanner', 'hana', 'db2'].includes(engine)

/** Leaves out brackets around the whole condition, which most servers add. */
export function withoutBrackets(sql: string, engine: Engine): string {
  let text = sql.trim()
  while (text.startsWith('(') && text.endsWith(')')) {
    let level = 0
    const tokens = tokenize(text, engine)
    const closes = tokens.find((t) => (t.text === '(' ? (level++, false) : t.text === ')' ? --level === 0 : false))
    if (!closes || closes.end !== text.length) break
    text = text.slice(1, -1).trim()
  }
  return text
}

const plain = (name: string): string => {
  const end = name[0] === '[' ? ']' : name[0]!
  return /^["`[]/.test(name) ? name.slice(1, -1).replaceAll(end + end, end) : name
}

/** Finds the rules in a CREATE TABLE, for the databases that keep that text. `column` is set when a rule is written behind a column. */
export function checksIn(sql: string, engine: Engine): { name: string | null; column: string | null; sql: string }[] {
  const tokens = tokenize(sql, engine).filter((t) => t.kind !== 'comment')
  const out: { name: string | null; column: string | null; sql: string }[] = []
  let level = 0
  let first = true
  let column: string | null = null
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t.text === '(') { if (++level === 1) continue }
    else if (t.text === ')') { if (--level === 0) break }
    if (level !== 1) continue
    if (t.text === ',') { first = true; column = null; continue }
    if (first) {
      first = false
      if (!(t.kind === 'word' && /^(?:constraint|primary|unique|check|foreign|key|index|fulltext|spatial)$/i.test(t.text))) { column = plain(t.text); continue }
    }
    if (t.kind !== 'word' || !/^check$/i.test(t.text) || tokens[i + 1]?.text !== '(') continue
    let depth = 0
    let end = i + 1
    for (; end < tokens.length; end++) if (tokens[end]!.text === '(') depth++; else if (tokens[end]!.text === ')' && --depth === 0) break
    if (end >= tokens.length) break
    const named = tokens[i - 2]
    out.push({
      name: named?.kind === 'word' && /^constraint$/i.test(named.text) ? plain(tokens[i - 1]!.text) : null,
      column, sql: withoutBrackets(sql.slice(tokens[i + 1]!.start, tokens[end]!.end), engine),
    })
    i = end
  }
  return out
}

/** The rule that an error message names, so that it can be shown in full. */
export const brokenCheck = (message: string, checks: TableCheck[] | undefined): TableCheck | undefined =>
  checks?.filter((c) => c.name && /check|ORA-02290|constraint/i.test(message) && message.includes(c.name)).sort((a, b) => b.name.length - a.name.length)[0]
