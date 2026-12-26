/** Tables that were read from several databases into one, so that a query can join them. */
import { quoteIdent } from './sql'
import type { ExportRequest, ProfileSummary } from './types'

/** More rows than this are left out, so that a copy never fills the disk by accident. */
export const MOST_COMBINED = 1_000_000

export interface CombinedTable {
  /** The connection of the database that holds the copies. */
  connection: string
  table: string
  from: { connectionId: string; name: string; database: string; source: ExportRequest['source'] }
  at: number
  rows: number
  /** There were more rows than can be copied. */
  cut?: true
}
export interface CombineRequest {
  jobId: string
  source: ExportRequest['source']
  /** What the copy is called. */
  table: string
  /** Where it goes. Without it, a new place with this name is made. */
  into: string | null
  name: string
}
export interface Combined { profile: ProfileSummary; made: CombinedTable; tables: { name: string; columns: string[] }[] }
export interface CombinedAgain { tables: number; rows: number; problems: { table: string; message: string }[] }

/** A name that can be written in a query without quotes. */
export const tableName = (wanted: string): string => {
  const plain = wanted.replace(/[^\p{L}\p{N}_]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 60).toLowerCase().replace(/^sqlite_/, 'table_')
  return !plain ? 'data' : /^\d/.test(plain) ? `t_${plain}` : plain
}

const plain = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
const singular = (name: string): string => name.replace(/ies$/, 'y').replace(/(?<=ss|sh|ch|x)es$/, '').replace(/(?<!s)s$/, '')
/** Names that many tables have for different things. */
const COMMON = new Set(['id', 'rowid', 'name', 'type', 'status', 'state', 'title', 'description', 'notes', 'comment', 'createdat', 'updatedat', 'created', 'updated', 'date', 'value', 'count', 'total'])

/** The columns through which two tables most likely belong together. */
export function likelyLink(a: { name: string; columns: string[] }, b: { name: string; columns: string[] }): [string, string] | null {
  const key = (t: typeof a): string | undefined => t.columns.find((c) => /^_?id$/i.test(c))
  const pointing = (from: typeof a, to: typeof a): string | undefined => {
    const what = singular(plain(to.name))
    return from.columns.find((c) => plain(c) === `${what}id` || plain(c) === what)
  }
  const [ab, ba] = [pointing(a, b), pointing(b, a)]
  const same = (from: string, to: typeof a): string | undefined => to.columns.find((c) => plain(c) === plain(from))
  if (ab && (same(ab, b) ?? key(b))) return [ab, (same(ab, b) ?? key(b))!]
  if (ba && (same(ba, a) ?? key(a))) return [(same(ba, a) ?? key(a))!, ba]
  const shared = a.columns.filter((c) => !COMMON.has(plain(c)) && same(c, b))
  const best = shared.find((c) => /id$/i.test(c)) ?? shared.find((c) => /mail|code|sku|uuid|key|number|phone|slug/i.test(c)) ?? shared[0]
  return best ? [best, same(best, b)!] : null
}

/** A first query over the table that was just added and one that it belongs to. */
export function firstJoin(tables: { name: string; columns: string[] }[], added: string): string {
  const name = (text: string): string => (/^[a-z_][a-z\d_]*$/.test(text) ? text : quoteIdent(text, 'sqlite'))
  const mine = tables.find((t) => t.name === added)
  for (const other of mine ? tables.filter((t) => t !== mine) : []) {
    const link = likelyLink(other, mine!)
    if (link) return `SELECT *\nFROM ${name(other.name)}\nJOIN ${name(added)} ON ${name(added)}.${name(link[1])} = ${name(other.name)}.${name(link[0])}\nLIMIT 100;\n`
  }
  return `SELECT *\nFROM ${name(added)}\nLIMIT 100;\n`
}
