/** Cleaning up a column: different spellings of the same value become one. */
import { replacesAll, textColumns } from './replace'
import { whereSql } from './rows'
import { literal, qualified, quoteIdent } from './sql'
import { isClipped, type BrowseRequest, type Cell, type Engine, type TableColumn, type TableDetail } from './types'

type Safe = Extract<Engine, 'mysql' | 'postgres' | 'mssql' | 'oracle' | 'sqlite' | 'duckdb'>
export interface Value { text: string; count: number }
/** Null as the new value empties the field. */
export interface Merge { to: string | null; from: Value[] }
type Only = Pick<BrowseRequest, 'filters' | 'rawWhere'>

export const MOST_VALUES = 2000
/** So many are sent to the AI service at most, the common ones first. */
export const SENT_VALUES = 500

/** Long texts are not values that repeat, and some servers cannot group them. */
export const cleanable = (detail: TableDetail, engine: Engine): TableColumn[] => (replacesAll(engine) ? textColumns(detail, engine).filter((c) => !/clob|^n?text$/i.test(c.type) || !['mssql', 'oracle'].includes(engine)) : [])

/** Compares every letter, capital and space. Left alone, some servers take A for a, or leave out spaces at the end. */
function exact(name: string, engine: Safe): string {
  if (engine === 'mysql') return `CAST(CONVERT(${name} USING utf8mb4) AS BINARY)`
  if (engine === 'mssql') return `(${name} COLLATE Latin1_General_100_BIN2 + N'|')`
  return engine === 'sqlite' ? `${name} COLLATE BINARY` : name
}
const exactly = (value: string, engine: Safe): string =>
  engine === 'mysql' ? `CAST(${literal(value, 'text', engine)} AS BINARY)` : literal(engine === 'mssql' ? `${value}|` : value, 'text', engine)

const only = (detail: TableDetail, request: Only, engine: Safe): string => {
  const where = whereSql({ schema: detail.schema, table: detail.name, sort: null, limit: 0, offset: 0, ...request }, detail, engine).trim()
  return where ? `${where}\n  AND` : 'WHERE'
}

/** The different values of a column, the common ones first. */
export function valuesSql(detail: TableDetail, column: string, request: Only, engine: Safe): string {
  const name = quoteIdent(column, engine)
  const most = MOST_VALUES + 1
  return `SELECT ${engine === 'mssql' ? `TOP ${most} ` : ''}MIN(${name}) AS ${quoteIdent('value', engine)}, COUNT(*) AS ${quoteIdent('times', engine)}\nFROM ${qualified(detail.schema, detail.name, engine)}\n${only(detail, request, engine)} ${name} IS NOT NULL\nGROUP BY ${exact(name, engine)}\nORDER BY 2 DESC, 1${engine === 'mssql' ? '' : engine === 'oracle' ? `\nFETCH FIRST ${most} ROWS ONLY` : `\nLIMIT ${most}`}`
}
export const valuesFrom = (rows: Cell[][]): Value[] => rows.flatMap(([text, count]) => (typeof text === 'string' && !isClipped(text) ? [{ text, count: Number(count) }] : []))

const tidy = (text: string): string => text.normalize('NFC').replace(/\s+/gu, ' ').trim()
/** Values that differ only in capitals and spaces. The most common spelling wins. */
export function obvious(values: Value[]): Merge[] {
  const groups = new Map<string, Value[]>()
  for (const v of values) {
    const key = tidy(v.text).toLowerCase()
    if (key) groups.set(key, [...(groups.get(key) ?? []), v])
  }
  return [...groups.values()].flatMap((all): Merge[] => {
    const votes = new Map<string, number>()
    for (const v of all) votes.set(tidy(v.text), (votes.get(tidy(v.text)) ?? 0) + v.count)
    const to = [...votes].reduce((best, next) => (next[1] > best[1] ? next : best))[0]
    const from = all.filter((v) => v.text !== to)
    return from.length ? [{ to, from }] : []
  }).sort(bySize)
}
export const rowsOf = (m: Merge): number => m.from.reduce((s, v) => s + v.count, 0)
const bySize = (a: Merge, b: Merge): number => rowsOf(b) - rowsOf(a)

export function cleanQuestion(column: string, values: Value[], words: string, canEmpty: boolean): string {
  return `The column ${JSON.stringify(column)} was filled in by hand, so the same thing is written in different ways. Find the values that mean exactly the same: other spellings, typing mistakes, short forms, old names and other languages. Below is each value with its number and how many rows have it.
Answer with only a JSON array in one code block. Each object has "to", the one way to write it, and "from", a list with the numbers of the values that become it. Choose the most common correct spelling for "to".${canEmpty ? ' Use null for "to" when values only say that there is none, such as "N/A" or "-".' : ''}
Leave out every value that is fine as it is, and never merge things that are only similar, such as two cities, two sizes or two versions. When you are not sure, leave it out. If nothing has to change, answer with an empty array.
${words.trim() ? `What the person wants: ${words.trim()}\n` : ''}<values>
${values.slice(0, SENT_VALUES).map((v, i) => `${i}: ${JSON.stringify(v.text.slice(0, 200))} (${v.count})`).join('\n')}
</values>`
}

/** Reads an answer that names values by their numbers. Null when it is no such answer. */
export function mergesFrom(answer: string, values: Value[], canEmpty: boolean): Merge[] | null {
  const code = /```[^\n]*\n([\s\S]*?)```/.exec(answer)?.[1] ?? answer
  let raw: unknown
  try { raw = JSON.parse(code.slice(code.indexOf('['), code.lastIndexOf(']') + 1)) } catch { return null }
  if (!Array.isArray(raw)) return null
  const used = new Set<number>()
  const out = new Map<string | null, Value[]>()
  for (const item of raw as ({ to?: unknown; from?: unknown } | null)[]) {
    const to = item?.to === null && canEmpty ? null : typeof item?.to === 'string' && item.to.trim() ? item.to.trim() : undefined
    if (to === undefined || !Array.isArray(item!.from)) continue
    for (const n of item!.from as unknown[]) {
      const value = typeof n === 'number' && n < SENT_VALUES ? values[n] : undefined
      if (!value || used.has(n as number) || value.text === to) continue
      used.add(n as number)
      out.set(to, [...(out.get(to) ?? []), value])
    }
  }
  return [...out].map(([to, from]) => ({ to, from })).sort(bySize)
}

/** Puts what the AI found together with the obvious ones, so that each value has one place to go. */
export function join(plain: Merge[], found: Merge[]): Merge[] {
  const goes = new Map<string, string | null>()
  for (const m of found) for (const v of m.from) goes.set(v.text, m.to)
  const out = new Map<string | null, Map<string, Value>>()
  const add = (to: string | null, v: Value): void => { if (v.text !== to) out.set(to, (out.get(to) ?? new Map<string, Value>()).set(v.text, v)) }
  for (const m of found) for (const v of m.from) add(m.to, v)
  // "bombay " follows Bombay to Mumbai.
  for (const m of plain) for (const v of m.from) if (!goes.has(v.text)) add(m.to !== null && goes.has(m.to) ? goes.get(m.to)! : m.to, v)
  return [...out].map(([to, from]) => ({ to, from: [...from.values()] })).filter((m) => m.from.length).sort(bySize)
}

/** One statement that writes every value the chosen way. */
export function cleanSql(detail: TableDetail, column: string, merges: Merge[], request: Only, engine: Safe): string {
  const name = quoteIdent(column, engine)
  const at = exact(name, engine)
  const list = (values: Value[]): string => values.map((v) => exactly(v.text, engine)).join(', ')
  // Oracle takes at most a thousand in a list, and MOST_VALUES is more.
  const among = (values: Value[]): string => {
    const lists: string[] = []
    for (let i = 0; i < values.length; i += 900) lists.push(`${at} IN (${list(values.slice(i, i + 900))})`)
    return lists.length > 1 ? `(${lists.join(' OR ')})` : lists[0]!
  }
  return `UPDATE ${qualified(detail.schema, detail.name, engine)}\nSET ${name} = CASE\n${merges.map((m) => `    WHEN ${among(m.from)} THEN ${m.to === null ? 'NULL' : literal(m.to, 'text', engine)}`).join('\n')}\n    ELSE ${name} END\n${only(detail, request, engine)} ${among(merges.flatMap((m) => m.from))}`
}
