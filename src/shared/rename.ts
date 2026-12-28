/**
 * Finds every place where a query uses a name that it gives itself: the short name of a table,
 * a query from WITH, or a column from AS. All of them change together, so the query means the same.
 */
import { bare, same, type Catalog } from './entities'
import { read } from './names'
import { statementAt } from './sql'
import { isSql, type Engine } from './types'

export type Rename = { name: string; places: { from: number; to: number }[] } | { problem: string }

const NOTHING = 'Put the cursor on a name that the query gives itself, such as the short name of a table, a name from WITH or one after AS.'

export function renameAt(script: string, at: number, engine: Engine, catalog: Catalog): Rename {
  const statement = isSql(engine) ? statementAt(script, engine, at) : null
  if (!statement) return { problem: NOTHING }
  const { tokens, sources, given, open } = read(statement.sql, statement.start, engine, catalog)
  const isName = (i: number): boolean => tokens[i]?.kind === 'word' || tokens[i]?.kind === 'ident'
  const text = (i: number): string => tokens[i]?.text ?? ''
  const word = (i: number): string => (tokens[i]?.kind === 'word' ? text(i).toLowerCase() : '')
  const here = tokens.findIndex((t, i) => isName(i) && t.start <= at && at <= t.end)
  if (here < 0) return { problem: NOTHING }
  const name = bare(text(here))
  const isIt = (i: number): boolean => isName(i) && same(bare(text(i)), name)
  const all = (keep: (i: number) => boolean): Rename => ({ name, places: tokens.flatMap((t, i) => (isIt(i) && keep(i) ? [{ from: t.start, to: t.end }] : [])) })

  const first = new Map(sources.map((s) => [s.token, s]))
  /** The short name of a table, or of a query in brackets: FROM orders o, FROM (…) AS o. */
  const isShort = (i: number): boolean => {
    const before = word(i - 1) === 'as' ? i - 2 : i - 1
    const source = tokens[before] && first.get(tokens[before]!)
    if (source) return same(source.as, bare(text(i))) && !same(source.as, source.path.at(-1)!)
    if (text(before) !== ')' || !isName(i)) return false
    const opened = tokens.findLastIndex((t, k) => k < before && t.text === '(' && t.depth === tokens[before]!.depth)
    return ['from', 'join', 'lateral'].includes(word(opened - 1)) || (text(opened - 1) === ',' && /^(?:select|with|values)$/.test(word(opened + 1)) && word(i - 1) !== 'as')
  }
  const isGiven = given.some((g) => same(g, name))
  if (isGiven || tokens.some((_, i) => isIt(i) && isShort(i))) {
    // A table without a short name can stand before its columns too, and it keeps its name.
    if (sources.some((s) => same(s.path.at(-1)!, name) && (s.path.length > 1 || !isGiven) && same(s.as, name))) return { problem: `${name} is a table of the database here too, so it cannot be renamed in the query alone.` }
    const places = all((i) => text(i - 1) !== '.' && (text(i + 1) === '.' || isShort(i) || (isGiven && (first.get(tokens[i]!)?.path.length === 1 || word(i + 1) === 'as' || (text(i + 1) === '(' && [',', 'with', 'recursive'].includes(word(i - 1) || text(i - 1)))))))
    return 'places' in places && places.places.some((p) => p.from <= at && at <= p.to) ? places : { problem: NOTHING }
  }

  const called = tokens.some((_, i) => isIt(i) && word(i - 1) === 'as' && text(i + 1) !== '(')
  if (!called) return { problem: NOTHING }
  // The same name can also be a column, which only shows when every table is known.
  if (open && !given.length && !sources.length) return { problem: NOTHING }
  const unknown = sources.find((s) => !s.table?.columns.length && !(s.path.length === 1 && given.some((g) => same(g, s.path[0]!))))
  if (unknown) return { problem: `The columns of ${unknown.path.at(-1)} are not known, and ${name} may be one of them.` }
  const owner = sources.find((s) => s.table?.columns.some((c) => same(c.name, name)))
  if (owner) return { problem: `${name} is also a column of ${owner.path.at(-1)}, so it is not clear which places to change.` }
  return all((i) => text(i + 1) !== '(' && text(i + 1) !== '.')
}
