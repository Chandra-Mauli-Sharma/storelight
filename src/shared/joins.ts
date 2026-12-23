import type { DiagramKey } from './diagram'
import { sqlName } from './entities'
import { tokenize } from './sql'
import type { Engine } from './types'

export interface JoinHint {
  /** What to write from `from` on. */
  text: string
  from: number
}

interface Named { table: string; as: string }

const NOT_A_NAME = new Set(['on', 'using', 'where', 'join', 'inner', 'left', 'right', 'full', 'cross', 'outer', 'natural', 'group', 'order', 'having', 'limit', 'union', 'set', 'values', 'select', 'with', 'final', 'as'])

/** What fits after JOIN, or after its ON, going by the foreign keys. `sql` ends at the cursor. */
export function joinHints(sql: string, engine: Engine, keys: DiagramKey[]): JoinHint[] {
  const all = tokenize(sql, engine).filter((t) => t.kind !== 'comment')
  const tokens = all.slice(all.findLastIndex((t) => t.text === ';') + 1)
  const name = (text: string): string => sqlName(text, engine)
  const bare = (text: string): string => text.replace(/^["`[]|["`\]]$/g, '')
  const isName = (i: number): boolean => tokens[i] !== undefined && (tokens[i].kind === 'ident' || (tokens[i].kind === 'word' && !NOT_A_NAME.has(tokens[i].text.toLowerCase())))
  const is = (i: number, word: string): boolean => tokens[i]?.kind === 'word' && tokens[i].text.toLowerCase() === word

  const tables: Named[] = []
  let join = -1
  let on = -1
  for (let i = 0; i < tokens.length; i++) {
    if (is(i, 'on') && join >= 0) on = i
    if (!is(i, 'from') && !is(i, 'join')) continue
    if (is(i, 'join')) { join = i; on = -1 } else { join = -1; on = -1; tables.length = 0 }
    let at = i + 1
    if (!isName(at)) continue
    while (tokens[at + 1]?.text === '.' && isName(at + 2)) at += 2
    const table = bare(tokens[at]!.text)
    if (is(at + 1, 'as')) at++
    tables.push({ table, as: isName(at + 1) ? bare(tokens[at + 1]!.text) : table })
  }
  if (join < 0) return []
  const gap = /\s$/.test(sql)
  const last = tokens.length - 1
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
  const pairs = (key: DiagramKey, child: string, parent: string): string => key.columns.map((c, i) => `${name(parent)}.${name(key.refColumns[i]!)} = ${name(child)}.${name(c)}`).join(' AND ')

  // Right after JOIN, or in the first word after it.
  if (on < 0 && ((last === join && gap) || (last === join + 1 && !gap && tokens[last]!.kind === 'word'))) {
    const known = last === join ? tables : tables.slice(0, -1)
    const from = last === join ? sql.length : tokens[last]!.start
    // A table that is in the statement already is rarely joined once more.
    const fresh = (table: string): boolean => !known.some((t) => same(t.table, table))
    const out = known.toReversed().flatMap((t) => keys.flatMap((k) => {
      if (!k.refColumns.length) return []
      if (same(k.table, t.table) && fresh(k.refTable)) return [`${name(k.refTable)} ON ${pairs(k, t.as, k.refTable)}`]
      return same(k.refTable, t.table) && fresh(k.table) ? [`${name(k.table)} ON ${pairs(k, k.table, t.as)}`] : []
    }))
    return [...new Set(out)].map((text) => ({ text, from }))
  }
  // Right after ON, or in the first word after it.
  if (on > 0 && ((last === on && gap) || (last === on + 1 && !gap && tokens[last]!.kind === 'word'))) {
    const added = tables.at(-1)
    const from = last === on ? sql.length : tokens[last]!.start
    if (!added) return []
    return [...new Set(tables.slice(0, -1).toReversed().flatMap((t) => keys.flatMap((k) => {
      if (!k.refColumns.length || same(t.as, added.as)) return []
      return [
        ...(same(k.table, added.table) && same(k.refTable, t.table) ? [pairs(k, added.as, t.as)] : []),
        ...(same(k.refTable, added.table) && same(k.table, t.table) ? [pairs(k, t.as, added.as)] : []),
      ]
    })))].map((text) => ({ text, from }))
  }
  return []
}
