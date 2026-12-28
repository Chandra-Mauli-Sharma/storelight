import { judge, tokenize, type Judgement, type Statement, type Token } from './sql'
import type { Engine } from './types'

/** Scripts of BigQuery, Snowflake, Trino, Databricks, HANA and Db2, which have blocks of statements. */
const word = (t: Token | undefined): string => (t?.kind === 'word' ? t.text.toUpperCase() : '')
const LOOPS = new Set(['IF', 'LOOP', 'WHILE', 'REPEAT', 'FOR'])

/**
 * Splits a script into statements. Whatever a later statement could use, such as a variable, a temporary table
 * or a transaction, makes the rest of the script one request. `holds` tells that from the first words.
 */
export function splitBlocks(script: string, engine: Engine, holds: (words: string[]) => boolean): Statement[] {
  const tokens = tokenize(script, engine).filter((t) => t.kind !== 'comment')
  const snow = engine === 'snowflake'
  const hana = engine === 'hana' || engine === 'db2'
  const out: Statement[] = []
  const add = (from: number, to: number): void => {
    const [first, last] = [tokens[from], tokens[to - 1]]
    if (first && last && from < to) out.push({ sql: script.slice(first.start, last.end), start: first.start, end: last.end })
  }
  /** What is open: a block of statements, or a CASE inside an expression. */
  const open: ('block' | 'case')[] = []
  let from = 0
  /** How many are open where the variables of a block are named, before its BEGIN. */
  let declared = 0
  let starts = true
  for (const [i, t] of tokens.entries()) {
    const w = word(t)
    if (t.kind === 'semicolon') {
      if (!open.length) { add(from, i); from = i + 1 }
      starts = true
      continue
    }
    if (from === i && holds(tokens.slice(i, i + 5).map(word))) {
      let end = tokens.length
      while (end > i && tokens[end - 1]!.kind === 'semicolon') end--
      add(i, end)
      return out
    }
    const began = starts
    starts = false
    if (word(tokens[i - 1]) === 'END' && (LOOPS.has(w) || w === 'CASE')) continue
    if (w === 'END') open.pop()
    else if (snow && w === 'DECLARE' && t.depth === 0 && (began || word(tokens[i - 1]) === 'AS')) { open.push('block'); declared = open.length; starts = true }
    else if (snow && w === 'BEGIN' && declared && declared === open.length) { declared = 0; starts = true }
    else if (snow && w === 'BEGIN' && (!tokens[i + 1] || tokens[i + 1]!.kind === 'semicolon' || /^(?:TRANSACTION|WORK|NAME)$/.test(word(tokens[i + 1])))) continue
    else if (hana && w === 'BEGIN' && !open.length && (!tokens[i + 1] || tokens[i + 1]!.kind === 'semicolon')) continue
    else if (w === 'CASE') open.push(began ? 'block' : 'case')
    else if (w === 'BEGIN' && t.depth === 0 && (began || ['CREATE', 'WITH', ...(hana ? ['ALTER', 'DO'] : [])].includes(word(tokens[from])))) { open.push('block'); starts = true }
    else if (began && LOOPS.has(w)) { open.push('block'); starts = w === 'LOOP' || w === 'REPEAT' }
    else if (w === 'THEN' || w === 'ELSE' || w === 'DO') starts = open.at(-1) === 'block'
    else if (t.text === ':' && open.length === 0) starts = true
  }
  let end = tokens.length
  while (end > from && tokens[end - 1]!.kind === 'semicolon') end--
  add(from, end)
  return out
}

const TABLES = new Set(['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'GRANT', 'REVOKE', 'UNDROP'])
const ROWS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'EXPORT', 'LOAD', 'COPY', 'PUT', 'REMOVE'])
const HIDDEN = new Set(['CALL', 'EXECUTE'])

/** What the statements of a script do together. */
export function judgeScript(sql: string, engine: Engine, tokens: Token[]): Judgement {
  const found = new Set<string>()
  const dangers = new Set<string>()
  let merging = false
  for (const [i, t] of tokens.entries()) {
    if (t.kind === 'semicolon') merging = false
    const w = word(t)
    const before = tokens[i - 1]?.text
    if (t.depth > 0 || before === '.' || (before === '>' && engine === 'bigquery') || tokens[i + 1]?.text === '(' || tokens[i + 1]?.text === '.') continue
    if (!TABLES.has(w) && !ROWS.has(w) && !HIDDEN.has(w)) continue
    found.add(w)
    if (merging || HIDDEN.has(w)) continue
    if (w === 'MERGE') merging = true
    const end = tokens.findIndex((x, n) => n > i && x.kind === 'semicolon')
    for (const d of judge(sql.slice(t.start, end < 0 ? undefined : tokens[end]!.start), engine).dangers) dangers.add(d)
  }
  const any = (set: Set<string>): boolean => [...found].some((w) => set.has(w))
  return { verb: word(tokens[0]) || 'SCRIPT', effect: any(HIDDEN) ? 'unknown' : any(TABLES) ? 'schema' : any(ROWS) ? 'write' : 'read', dangers: [...dangers] }
}
