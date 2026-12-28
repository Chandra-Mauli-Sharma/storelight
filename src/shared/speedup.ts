/** Finding faster ways to run a query: what the assistant is asked, how its answer is read, and how the times are compared. */
import { createIndexSql, dropIndexSql, indexNameOf } from './checkup'
import { judge, splitStatements } from './sql'
import type { Engine } from './types'

export interface Timing {
  /** The fastest of the runs. */
  ms: number
  rows: number
  /** There were more rows than were read, so the rows of two queries cannot be compared. */
  truncated: boolean
  /** The same for the same rows, in any order. */
  digest: string
}
export type FasterIdea = { title: string; why: string } & (
  | { kind: 'rewrite'; sql: string }
  | { kind: 'index'; sql: string; /** Removes the index again. */ undo: string }
)

const MAX_IDEAS = 4

export const fasterQuestion = (indexes: boolean, ms: number | null): string => `Make this query faster${ms === null ? '. It takes longer than the time there is to measure it' : `. It takes ${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms now`}. Answer with only a JSON array in one code block, with 1 to ${MAX_IDEAS} objects, the best one first. Each object has these keys:
- "kind": ${indexes ? '"rewrite" for the query written in another way, or "index" for a new index.' : '"rewrite".'}
- "title": what it does, in at most 8 words.
- "why": one or two plain sentences on why it helps with the plan you see${indexes ? ', and for an index also what it costs' : ''}.
- "sql": for a rewrite, the whole query as one statement that only reads.
${indexes ? '- "schema", "table" and "columns": for an index, where it goes and its columns in order, as they are written in the list of tables. Do not write the SQL of an index.\n' : ''}
A rewrite has to return exactly the same rows, columns and order as before. ${indexes ? 'Do not suggest an index that is there already, or whose work another index does already. ' : ''}Suggest only what is likely to help by a lot. If the query is as fast as it can be, say so in one sentence instead of the JSON.`

/** The ideas in an answer, without those that lack a part or do something else than was asked. */
export function fasterIdeas(answer: string, engine: Engine, schema: string, indexes: boolean): FasterIdea[] {
  const code = /```[^\n]*\n([\s\S]*?)```/.exec(answer)?.[1] ?? answer
  const start = code.indexOf('[')
  if (start < 0) return []
  let raw: unknown
  try { raw = JSON.parse(code.slice(start, code.lastIndexOf(']') + 1)) } catch { return [] }
  if (!Array.isArray(raw)) return []
  const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
  return raw.flatMap((item: Record<string, unknown> | null): FasterIdea[] => {
    const title = text(item?.['title']).slice(0, 200)
    if (!item || !title) return []
    const about = { title, why: text(item['why']).slice(0, 1000) }
    if (item['kind'] === 'index') {
      const columns = item['columns']
      const table = text(item['table'])
      if (!indexes || !table || !Array.isArray(columns) || !columns.length || !columns.every((c) => typeof c === 'string' && c.trim())) return []
      // The list of tables writes a name together with its schema.
      const [, before = '', after = ''] = /^([^.]+)\.([^.]+)$/.exec(table) ?? []
      const given = text(item['schema'])
      const place = given || before || schema
      const name = before === place ? after : table
      // The SQL is made here, so that an answer cannot bring any other statement along.
      const sql = createIndexSql(place, name, columns as string[], engine, false)
      const undo = dropIndexSql(place, { table: name, name: indexNameOf(name, columns as string[]) }, engine, false)
      return [{ ...about, kind: 'index', sql, undo }]
    }
    const found = splitStatements(text(item['sql']), engine)
    if (item['kind'] !== 'rewrite' || found.length !== 1 || judge(found[0]!.sql, engine).effect !== 'read') return []
    return [{ ...about, kind: 'rewrite', sql: found[0]!.sql }]
  }).slice(0, MAX_IDEAS)
}

export type Speed = 'faster' | 'same' | 'slower'
export function compareTimes(before: number | null, after: number): { speed: Speed; text: string } {
  if (before === null) return { speed: 'faster', text: 'It finishes now' }
  // Below this, the way to the server and back is most of the time.
  const [a, b] = [Math.max(before, 0.1), Math.max(after, 0.1)]
  const ratio = a / b
  if (Math.abs(before - after) < 1 || (ratio > 0.8 && ratio < 1.25)) return { speed: 'same', text: 'About as fast' }
  const times = ratio > 1 ? ratio : 1 / ratio
  return { speed: ratio > 1 ? 'faster' : 'slower', text: `${times >= 10 ? Math.round(times).toLocaleString('en') : times.toFixed(1)} times ${ratio > 1 ? 'faster' : 'slower'}` }
}
export function compareRows(before: Timing | null, after: Timing): { good: boolean | null; text: string } {
  if (!before) return { good: null, text: 'The rows could not be compared' }
  if (before.truncated || after.truncated) return before.truncated === after.truncated ? { good: null, text: 'Too many rows to compare' } : { good: false, text: 'Other rows than before' }
  return before.digest === after.digest && before.rows === after.rows ? { good: true, text: 'The same rows' } : { good: false, text: 'Other rows than before' }
}

export interface Race { /** The middle one of the runs after the first. */ ms: number; low: number; high: number; /** The first run, which often has to read from the disk. */ first: number }
/** The first run is left out when there are others, because it fills the caches of the server. */
export function raceOf(runs: number[]): Race | null {
  if (!runs.length) return null
  const warm = (runs.length > 2 ? runs.slice(1) : [...runs]).sort((a, b) => a - b)
  const middle = warm.length >> 1
  return { ms: warm.length % 2 ? warm[middle]! : (warm[middle - 1]! + warm[middle]!) / 2, low: warm[0]!, high: warm.at(-1)!, first: runs[0]! }
}
/** Which of two was faster, and whether that could be chance. */
export function winnerOf(a: Race, b: Race): { winner: 'a' | 'b' | null; text: string; sure: boolean } {
  const { speed, text } = compareTimes(a.ms, b.ms)
  if (speed === 'same') return { winner: null, text: 'Both are about as fast', sure: true }
  const [winner, times] = speed === 'faster' ? ['b' as const, text.replace(/ faster$/, '')] : ['a' as const, text.replace(/ slower$/, '')]
  const [fast, slow] = winner === 'a' ? [a, b] : [b, a]
  return { winner, text: `${times} faster`, sure: fast.high < slow.low }
}
