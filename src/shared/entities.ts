import { optionsOf } from './options'
import { ORACLE_RESERVED } from './oracle'
import { quoteIdent, tokenize } from './sql'
import { inCapitals, type Engine } from './types'

export interface KnownTable {
  schema: string
  name: string
  view?: boolean
  columns: { name: string; type?: string }[]
}
/** What the editor knows of a database. */
export interface Catalog {
  /** Tables here are written without their schema. */
  main: string
  /** Schemas, or databases where an engine has no schemas. */
  schemas: string[]
  tables: KnownTable[]
  routines: { name: string; detail: string; table?: boolean }[]
}
export interface EntityHint {
  label: string
  kind: 'column' | 'table' | 'view' | 'schema' | 'routine' | 'value'
  /** What is written, when that is not the label. */
  apply?: string
  detail?: string
  boost: number
}
interface Source { schema: string | null; name: string; as: string }

const PLACES = new Set(['from', 'join', 'into', 'update', 'table', 'truncate', 'describe', 'desc', 'references'])
/** Words that a column, a function or a table can follow. After any other word comes a keyword or a new name. */
export const BEFORE_VALUE = new Set(['select', 'distinct', 'all', 'where', 'on', 'and', 'or', 'not', 'by', 'set', 'having', 'when', 'then', 'else', 'case', 'between', 'like', 'ilike', 'in', 'is', 'returning', 'using', 'any', 'exists', 'qualify', 'prewhere', 'call', 'exec', 'execute', 'interval', 'values', 'top'])
export const ENDS_FROM = new Set(['where', 'group', 'order', 'having', 'limit', 'offset', 'union', 'except', 'intersect', 'set', 'select', 'values', 'returning', 'window', 'on', 'using', 'prewhere', 'qualify', 'fetch', 'for', 'option', 'settings', 'format', 'when', 'left', 'right', 'inner', 'full', 'cross', 'natural', 'outer', 'join', 'straight_join', 'lateral', 'as', 'final', 'with', 'use', 'force', 'ignore', 'tablesample', 'global', 'any', 'array'])
export const SERVER_OWN = new Set(['information_schema', 'performance_schema', 'mysql', 'sys', 'system', 'pg_catalog'])
export const RESERVED = new Set(['add', 'all', 'and', 'any', 'as', 'asc', 'between', 'by', 'case', 'check', 'column', 'condition', 'constraint', 'create', 'cross', 'database', 'default', 'delete', 'desc', 'describe', 'distinct', 'drop', 'else', 'end', 'except', 'exists', 'false', 'fetch', 'for', 'foreign', 'from', 'full', 'function', 'grant', 'group', 'having', 'in', 'index', 'inner', 'insert', 'interval', 'into', 'is', 'join', 'key', 'keys', 'left', 'like', 'limit', 'not', 'null', 'offset', 'on', 'or', 'order', 'outer', 'primary', 'procedure', 'range', 'rank', 'references', 'right', 'row', 'rows', 'select', 'set', 'table', 'then', 'to', 'trigger', 'true', 'union', 'unique', 'update', 'use', 'user', 'using', 'values', 'when', 'where', 'window', 'with'])

/** A name as it is written in SQL, with quotes only where it needs them. */
export function sqlName(name: string, engine: Engine): string {
  const plain = engine === 'postgres' ? /^[a-z_][a-z0-9_]*$/ : inCapitals(engine) ? /^[A-Z][A-Z0-9_$#]*$/ : /^[A-Za-z_][A-Za-z0-9_]*$/
  return plain.test(name) && !RESERVED.has(name.toLowerCase()) && !(engine === 'oracle' && ORACLE_RESERVED.has(name.toLowerCase())) ? name : quoteIdent(name, engine)
}

export const bare = (text: string): string => {
  const quote = { '"': '"', '`': '`', '[': ']' }[text[0]!]
  if (!quote) return text
  const inside = text.endsWith(quote) && text.length > 1 ? text.slice(1, -1) : text.slice(1)
  return inside.replaceAll(quote + quote, quote)
}
export const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** Reads the statement around the cursor: its tables, the names that WITH gives, and what stands right before the word at the cursor. */
export function readScope(sql: string, at: number, engine: Engine) {
  const all = tokenize(sql, engine)
  const open = all.find((t) => t.start < at && (t.end > at || (t.end === at && ((t.kind === 'comment' && !t.text.endsWith('*/')) || (t.kind === 'string' && (t.text.length === 1 || !/['"]$/.test(t.text)))))) && (t.kind === 'comment' || t.kind === 'string'))
  const every = all.filter((t) => t.kind !== 'comment')
  const first = every.findLastIndex((t) => t.kind === 'semicolon' && t.end <= at) + 1
  const next = every.findIndex((t) => t.kind === 'semicolon' && t.start >= at)
  const tokens = every.slice(first, next < 0 ? undefined : next)

  const word = (i: number): string => (tokens[i]?.kind === 'word' ? tokens[i].text.toLowerCase() : '')
  const isName = (i: number): boolean => tokens[i]?.kind === 'ident' || (tokens[i]?.kind === 'word' && !ENDS_FROM.has(word(i)) && !/^\d/.test(word(i)))
  const sources: Source[] = []
  const given: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.kind === 'word' && word(i) === 'as' && tokens[i + 1]?.text === '(' && isName(i - 1) && word(0) === 'with') given.push(bare(tokens[i - 1]!.text))
    if (!['from', 'join', 'into', 'update'].includes(word(i))) continue
    const listed = word(i) === 'from'
    let p = i + 1
    for (;;) {
      if (tokens[p]?.text === '(' && listed) {
        // The tables inside a subquery are read when its own FROM comes.
        const depth = tokens[p]!.depth
        do p++; while (p < tokens.length && !(tokens[p]!.text === ')' && tokens[p]!.depth <= depth + 1 && tokens[p + 1]?.depth !== depth + 1))
        while (p < tokens.length && tokens[p]!.text !== ',' && !ENDS_FROM.has(word(p))) p++
      } else {
        // The word at the cursor is not a table yet.
        if (!isName(p) || tokens[p]!.end === at) break
        const path = [bare(tokens[p]!.text)]
        while (tokens[p + 1]?.text === '.' && isName(p + 2)) { p += 2; path.push(bare(tokens[p]!.text)) }
        p++
        if (word(p) === 'as') p++
        const alias = isName(p) && tokens[p]!.end !== at ? bare(tokens[p]!.text) : null
        if (alias !== null) p++
        sources.push({ schema: path.at(-2) ?? null, name: path.at(-1)!, as: alias ?? path.at(-1)! })
      }
      if (!listed || tokens[p]?.text !== ',') break
      p++
    }
  }

  const before = tokens.filter((t) => t.start < at)
  const last = before.at(-1)
  const typing = !!last && last.end >= at && (last.kind === 'word' || (last.kind === 'ident' && last.end - last.start > 0 && (last.end > at || !/["`\]]$/.test(last.text) || last.text.length === 1)))
  const from = typing ? last.start : at
  const left = typing ? before.slice(0, -1) : before
  const path: string[] = []
  let p = left.length - 1
  while (left[p]?.text === '.' && left[p]!.end === (path.length ? left[p + 1]!.start : from) && left[p - 1] && ['word', 'ident'].includes(left[p - 1]!.kind)) { path.unshift(bare(left[p - 1]!.text)); p -= 2 }
  return { sources, given, inside: open ? { kind: open.kind, start: open.start } : null, from, quote: typing && last.kind === 'ident' ? last.text[0]! : '', path, left: left.slice(0, p + 1) }
}

/** Schemas that are written at the cursor and are not read yet. */
export function missingSchemas(sql: string, at: number, engine: Engine, catalog: Catalog): string[] {
  const { sources, path } = readScope(sql, at, engine)
  const wanted = [...sources.flatMap((s) => s.schema ?? []), ...(path.length ? [path[0]!] : [])]
  return catalog.schemas.filter((s) => wanted.some((w) => same(w, s)) && !catalog.tables.some((t) => t.schema === s))
}

/** The tables, columns and other things of the database that fit at the cursor. */
export function entityHints(sql: string, at: number, engine: Engine, catalog: Catalog, explicit = false): { from: number; hints: EntityHint[] } | null {
  const scope = readScope(sql, at, engine)
  const { sources, given, path, left } = scope
  const find = (schema: string | null, name: string): KnownTable | undefined => {
    const all = catalog.tables.filter((t) => same(t.name, name) && (schema === null || same(t.schema, schema)))
    return all.find((t) => t.schema === catalog.main) ?? all[0]
  }
  const used = sources.flatMap((s) => { const table = find(s.schema, s.name); return table ? [{ ...s, table }] : [] })

  if (scope.inside) {
    if (scope.inside.kind !== 'string') return null
    // A value: only the ones that the type of the column names are known.
    const start = scope.inside.start
    const [, owner, name] = /(?:([\w$]+)["`\]]?\.)?["`[]?([\w$]+)["`\]]?\s*(?:=|<>|!=|\bnot\s+in\s*\(|\bin\s*\()\s*(?:'[^']*'\s*,\s*)*$/i.exec(sql.slice(0, start)) ?? []
    if (!name || sql[start] !== "'") return null
    const column = used.filter((u) => !owner || same(u.as, owner)).flatMap((u) => u.table.columns).find((c) => same(c.name, name))
    const options = column?.type ? optionsOf(column.type)?.filter((o) => !/^(?:true|false)$/.test(o)) : null
    return options?.length ? { from: start + 1, hints: options.map((o, i) => ({ label: o, kind: 'value', detail: column!.name, apply: o.replaceAll("'", "''"), boost: 90 - Math.min(i, 80) })) } : null
  }

  const write = (name: string): string => {
    if (!scope.quote) return sqlName(name, engine)
    const quoted = quoteIdent(name, engine)
    // The opening quote is there already, and an editor adds the closing one with it.
    return quoted.slice(1, sql[at] === quoted.at(-1) ? -1 : undefined)
  }
  const hint = (kind: EntityHint['kind'], name: string, boost: number, detail?: string, prefix = ''): EntityHint => {
    const apply = (scope.quote ? '' : prefix) + write(name)
    return { label: name, kind, boost, ...(apply !== name ? { apply } : {}), ...(detail ? { detail } : {}) }
  }
  const done = (hints: EntityHint[]): { from: number; hints: EntityHint[] } | null => (hints.length ? { from: scope.from + scope.quote.length, hints } : null)
  const columnsOf = (table: KnownTable): EntityHint[] => table.columns.map((c, i) => hint('column', c.name, 90 - Math.min(i, 60), c.type))
  const tablesOf = (schema: string, boost: number, prefix = ''): EntityHint[] => catalog.tables.filter((t) => t.schema === schema).map((t) => hint(t.view ? 'view' : 'table', t.name, boost, t.view ? 'view' : 'table', prefix))

  if (path.length) {
    const owner = path.at(-1)!
    const source = path.length === 1 ? used.find((u) => same(u.as, owner)) : undefined
    const table = source?.table ?? find(path.at(-2) ?? null, owner)
    const place = PLACES.has(left.at(-1)?.text.toLowerCase() ?? '')
    const schema = catalog.schemas.find((s) => same(s, owner))
    if (table && !(place && schema)) return done(columnsOf(table))
    return schema ? done(tablesOf(schema, 60)) : null
  }

  const last = left.at(-1)
  const word = last?.kind === 'word' ? last.text.toLowerCase() : ''
  const typed = scope.from < at
  // A comma goes on with the list that it is in.
  let place = PLACES.has(word)
  if (last?.text === ',') {
    const clause = left.findLast((t) => t.depth === last.depth && t.kind === 'word' && (PLACES.has(t.text.toLowerCase()) || BEFORE_VALUE.has(t.text.toLowerCase())))
    place = clause?.text.toLowerCase() === 'from'
  }
  if (!typed && !explicit && !(place && last?.text !== ',')) return null
  const everywhere = [
    ...given.map((g) => hint('table', g, 70, 'WITH')),
    ...tablesOf(catalog.main, place ? 60 : 20),
    ...catalog.tables.filter((t) => t.schema !== catalog.main && !catalog.tables.some((o) => o.schema === catalog.main && o.name === t.name)).map((t) => hint(t.view ? 'view' : 'table', t.name, place ? 30 : 0, t.schema, `${sqlName(t.schema, engine)}.`)),
    ...catalog.schemas.map((s) => hint('schema', s, SERVER_OWN.has(s.toLowerCase()) ? -80 : place ? 10 : -10, engine === 'postgres' || engine === 'mssql' || inCapitals(engine) ? 'schema' : 'database')),
  ]
  if (place) return done([...everywhere, ...catalog.routines.filter((r) => r.table).map((r) => ({ ...hint('routine', r.name, 20, r.detail), apply: `${write(r.name)}(` }))])
  if (last && (last.kind === 'word' ? !BEFORE_VALUE.has(word) : ['ident', 'string'].includes(last.kind) || /[)\]\d]$/.test(last.text))) return null
  if (!last) return null

  const shared = new Set(used.flatMap((u) => u.table.columns.map((c) => c.name)).filter((n, i, all) => all.indexOf(n) !== i))
  const columns = used.length
    // A name that two tables have must say which one is meant.
    ? used.flatMap((u) => u.table.columns.map((c, i) => hint('column', c.name, 90 - Math.min(i, 50), [used.length > 1 ? u.as : '', c.type ?? ''].filter(Boolean).join(' '), shared.has(c.name) ? `${sqlName(u.as, engine)}.` : '')))
    : anyColumn(catalog).map(([name, detail]) => hint('column', name, 10, detail))
  return done([
    ...columns,
    ...used.filter((u) => !same(u.as, u.name)).map((u) => hint('table', u.as, 40, u.name)),
    ...catalog.routines.map((r) => ({ ...hint('routine', r.name, 25, r.detail), apply: `${write(r.name)}(` })),
    ...everywhere,
  ])
}

/** Before FROM is written, any column can be meant. */
function anyColumn(catalog: Catalog): [string, string][] {
  const owners = new Map<string, string[]>()
  for (const t of catalog.tables) if (t.schema === catalog.main) for (const c of t.columns) (owners.get(c.name) ?? owners.set(c.name, []).get(c.name)!).push(t.name)
  return [...owners].slice(0, 3000).map(([name, tables]) => [name, tables[0]! + (tables.length > 1 ? ` and ${tables.length - 1} more` : '')])
}
