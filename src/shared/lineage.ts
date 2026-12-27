/** Finds where the columns of a query or a view come from, and what reads a table or a column. */
import { bare, same, type Catalog, type KnownTable } from './entities'
import { means, read } from './names'
import { splitStatements, tokenize, type Token } from './sql'
import type { Engine } from './types'

/** A column of a table or view that a value is made from. */
export interface Origin {
  schema: string
  table: string
  column: string
  type?: string
  view?: boolean
  /** What the column of a view is made from in turn. */
  through?: Made
}
export interface Made {
  /** How it is worked out, or null when the value is taken as it is. */
  how: string | null
  from: Origin[]
  /** Some of what it is made from could not be told. */
  unsure?: boolean
}
export interface Traced extends Made { name: string }
/** A view, routine or trigger with the text that made it. */
export interface Definition { schema: string; name: string; kind: string; sql: string }

/** What a part of FROM offers. A table that is not known offers null. */
interface Offer { as: string; schema?: string; columns: Traced[] | null }
interface Given { name: string; columns: Traced[] | null }

const word = (t: Token | undefined): string => (t?.kind === 'word' ? t.text.toLowerCase() : '')
const isName = (t: Token | undefined): t is Token => t?.kind === 'ident' || (t?.kind === 'word' && !/^[@$#]/.test(t.text))
const ENDS = new Set(['where', 'group', 'having', 'order', 'limit', 'offset', 'fetch', 'window', 'qualify', 'prewhere', 'connect', 'start', 'for', 'option', 'settings', 'with', 'sample', 'into'])
const AFTER_SOURCE = new Set([...ENDS, 'join', 'left', 'right', 'inner', 'outer', 'full', 'cross', 'natural', 'on', 'using', 'straight_join', 'asof', 'global', 'any', 'semi', 'anti', 'final', 'array', 'use', 'force', 'ignore', 'tablesample', 'partition'])
const DEEPEST = 12

class Tracer {
  constructor(private readonly tokens: Token[], private readonly text: string, private readonly engine: Engine, private readonly catalog: Catalog, private readonly views: Views, private readonly seen: string[]) {}

  /** Where the bracket that opens here closes. */
  private close(i: number): number {
    let open = 0
    for (let k = i; k < this.tokens.length; k++) {
      if (this.tokens[k]!.text === '(') open++
      else if (this.tokens[k]!.text === ')' && --open === 0) return k
    }
    return this.tokens.length
  }
  /** The places of what passes the test, outside of any brackets. */
  private at(from: number, to: number, test: (t: Token, i: number) => boolean): number[] {
    const out: number[] = []
    for (let i = from; i < to; i++) {
      if (this.tokens[i]!.text === '(') { if (test(this.tokens[i]!, i)) out.push(i); i = this.close(i) } else if (test(this.tokens[i]!, i)) out.push(i)
    }
    return out
  }

  query(from: number, to: number, given: Given[], outer: Offer[]): Traced[] | null {
    const { tokens } = this
    if (tokens[from]?.text === '(' && this.close(from) === to - 1) return this.query(from + 1, to - 1, given, outer)
    let i = from
    const names = [...given]
    if (word(tokens[i]) === 'with') {
      i++
      const recursive = word(tokens[i]) === 'recursive'
      if (recursive) i++
      for (;;) {
        if (!isName(tokens[i])) return null
        const name = bare(tokens[i]!.text)
        i++
        let listed: string[] | null = null
        if (tokens[i]?.text === '(') { listed = this.list(i); i = this.close(i) + 1 }
        if (word(tokens[i]) !== 'as') return null
        i++
        while (/^(?:not|materialized)$/.test(word(tokens[i]))) i++
        if (tokens[i]?.text !== '(') return null
        const end = this.close(i)
        // A part that reads itself is known by its first half.
        const columns = this.query(i + 1, end, names, outer)
        names.unshift({ name, columns: columns && listed ? columns.map((c, k) => ({ ...c, name: listed[k] ?? c.name })) : columns })
        i = end + 1
        if (tokens[i]?.text !== ',') break
        i++
      }
    }
    const splits = this.at(i, to, (t) => ['union', 'except', 'intersect', 'minus'].includes(word(t)))
    if (splits.length) {
      const starts = [i, ...splits.map((s) => s + (['all', 'distinct'].includes(word(tokens[s + 1])) ? 2 : 1))]
      const parts = starts.map((s, k) => this.query(s, splits[k] ?? to, names, outer))
      const [first] = parts
      if (!first) return null
      return first.map((c, k) => {
        const others = parts.slice(1).map((p) => p?.[k])
        const all = [c, ...others.filter((o) => o !== undefined)]
        const how = all.map((o) => o.how).filter((h) => h !== null)
        return { name: c.name, how: how.length ? [...new Set(how)].join(' / ') : null, from: unique(all.flatMap((o) => o.from)), ...(all.some((o) => o.unsure) || others.some((o) => !o) ? { unsure: true } : {}) }
      })
    }
    if (tokens[i]?.text === '(' && this.close(i) < to) return this.query(i + 1, this.close(i), names, outer)
    if (word(tokens[i]) !== 'select') return null
    i++
    if (word(tokens[i]) === 'all') i++
    if (word(tokens[i]) === 'distinct') { i++; if (word(tokens[i]) === 'on' && tokens[i + 1]?.text === '(') i = this.close(i + 1) + 1 }
    if (word(tokens[i]) === 'top') { i += 1; i = tokens[i]?.text === '(' ? this.close(i) + 1 : i + 1; if (word(tokens[i]) === 'percent') i++ }
    const start = this.at(i, to, (t, k) => word(t) === 'from' && word(tokens[k - 1]) !== 'distinct')[0] ?? to
    const stop = this.at(start + 1, to, (t, k) => ENDS.has(word(t)) && tokens[k - 1]?.text !== '.')[0] ?? to
    const offers = start < to ? this.sources(start + 1, stop, names, outer) : []
    const commas = this.at(i, start, (t) => t.text === ',')
    const out: Traced[] = []
    for (const [k, a] of [i, ...commas.map((c) => c + 1)].entries()) {
      const b = commas[k] ?? start
      if (a >= b) continue
      const star = tokens[b - 1]?.text === '*' && (b - a === 1 || tokens[b - 2]?.text === '.')
      if (star) {
        const owner = b - a > 1 ? bare(tokens[b - 3]!.text) : null
        const chosen = owner === null ? offers : offers.filter((o) => same(o.as, owner))
        if (!chosen.length || chosen.some((o) => !o.columns)) return null
        out.push(...chosen.flatMap((o) => o.columns!.map((c) => c)))
        continue
      }
      let end = b
      let name: string | null = null
      if (isName(tokens[b - 1]) && b - a > 1) {
        const before = tokens[b - 2]!
        if (word(before) === 'as') { name = bare(tokens[b - 1]!.text); end = b - 2 }
        else if (before.text !== '.' && (before.text === ')' || before.kind === 'string' || before.kind === 'ident' || before.kind === 'word' || /^\d/.test(before.text)) && word(tokens[b - 1]) !== 'end') { name = bare(tokens[b - 1]!.text); end = b - 1 }
      }
      const made = this.value(a, end, offers, names, outer)
      out.push({ ...made, name: name ?? (isName(tokens[end - 1]) && word(tokens[end - 1]) !== 'end' ? bare(tokens[end - 1]!.text) : this.text.slice(tokens[a]!.start, tokens[end - 1]!.end)) })
    }
    return out
  }

  private list(i: number): string[] {
    return this.tokens.slice(i + 1, this.close(i)).filter(isName).map((t) => bare(t.text))
  }

  private sources(from: number, to: number, given: Given[], outer: Offer[]): Offer[] {
    const { tokens } = this
    const out: Offer[] = []
    let i = from
    let wanted = true
    while (i < to) {
      const t = tokens[i]!
      if (!wanted) {
        if (t.text === '(') { i = this.close(i) + 1; continue }
        if (t.text === ',' || word(t) === 'join' || word(t) === 'straight_join' || word(t) === 'apply') wanted = true
        i++
        continue
      }
      if (['lateral', 'only', 'table'].includes(word(t)) && (isName(tokens[i + 1]) || tokens[i + 1]?.text === '(')) { i++; continue }
      wanted = false
      let offer: Offer
      if (t.text === '(') {
        const end = this.close(i)
        if (['select', 'with', '('].includes(word(tokens[i + 1]) || tokens[i + 1]?.text || '')) {
          const columns = this.query(i + 1, end, given, [...out, ...outer])
          offer = { as: '', columns }
        } else {
          const inner = this.sources(i + 1, end, given, outer)
          if (!isName(tokens[end + 1]) || AFTER_SOURCE.has(word(tokens[end + 1]))) { out.push(...inner); i = end + 1; continue }
          offer = { as: '', columns: null }
        }
        i = end + 1
      } else if (isName(t)) {
        const path = [t]
        while (tokens[i + 1]?.text === '.' && isName(tokens[i + 2])) { i += 2; path.push(tokens[i]!) }
        i++
        const name = bare(path.at(-1)!.text)
        if (tokens[i]?.text === '(') { i = this.close(i) + 1; offer = { as: name, columns: null } } else {
          const own = path.length === 1 ? given.find((g) => same(g.name, name)) : undefined
          const table = own ? undefined : this.table(path)
          offer = { as: name, ...(table ? { schema: table.schema } : {}), columns: own ? own.columns : table ? this.columnsOf(table) : null }
        }
      } else { i++; continue }
      if (word(tokens[i]) === 'as') i++
      if (i < to && isName(tokens[i]) && !AFTER_SOURCE.has(word(tokens[i]))) {
        offer.as = bare(tokens[i]!.text)
        i++
        if (tokens[i]?.text === '(' && offer.columns) { const names = this.list(i); offer.columns = offer.columns.map((c, k) => ({ ...c, name: names[k] ?? c.name })) }
      }
      out.push(offer)
    }
    return out
  }

  private table(path: Token[]): KnownTable | undefined {
    const all = this.catalog.tables.filter((t) => means(path.at(-1)!, t.name, this.engine) && (path.length < 2 || same(t.schema, bare(path.at(-2)!.text))))
    return all.find((t) => t.schema === this.catalog.main) ?? all[0]
  }
  /** Each column of a table stands for itself. For a view it is also said what it is made from. */
  private columnsOf(table: KnownTable): Traced[] {
    const key = `${table.schema}.${table.name}`
    const made = this.seen.includes(key) || this.seen.length >= DEEPEST ? null : this.views.columns(table, [...this.seen, key])
    return table.columns.map((c, i) => {
      const through = made && (made.find((m) => same(m.name, c.name)) ?? (made.length === table.columns.length ? made[i] : undefined))
      return { name: c.name, how: null, from: [{ schema: table.schema, table: table.name, column: c.name, ...(c.type ? { type: c.type } : {}), ...(table.view || this.views.has(table) ? { view: true } : {}), ...(through ? { through: { how: through.how, from: through.from, ...(through.unsure ? { unsure: true } : {}) } } : {}) }] }
    })
  }

  /** What the words of an expression refer to. */
  private value(from: number, to: number, offers: Offer[], given: Given[], outer: Offer[]): Made {
    const { tokens } = this
    const found: Traced[] = []
    let unsure = false
    let alone = true
    const look = (owner: Token | null, t: Token): boolean => {
      for (const list of [offers, outer]) {
        const mine = owner ? list.filter((o) => same(o.as, bare(owner.text))) : list
        const hits = mine.flatMap((o) => (o.columns ?? []).filter((c) => same(c.name, bare(t.text))))
        if (hits.length) { found.push(hits[0]!); return true }
        if (owner && mine.length) { if (mine.some((o) => !o.columns)) unsure = true; return true }
      }
      return false
    }
    for (let i = from; i < to; i++) {
      const t = tokens[i]!
      if (t.text === '(' && ['select', 'with'].includes(word(tokens[i + 1]))) {
        const end = this.close(i)
        const inner = this.query(i + 1, end, given, [...offers, ...outer])
        if (inner) found.push(...inner.map((c) => ({ ...c, name: '' })))
        else unsure = true
        alone = false
        i = end
        continue
      }
      if (!isName(t) || tokens[i + 1]?.text === '(' || (word(tokens[i - 1]) === 'as' && tokens[i - 1]!.depth > tokens[from]!.depth)) { alone = false; continue }
      let last = i
      while (tokens[last + 1]?.text === '.' && isName(tokens[last + 2])) last += 2
      const hit = look(last > i ? tokens[last - 2]! : null, tokens[last]!) || (last > i && look(null, tokens[i]!))
      // A plain word can be one of the server's own, unless there is a table whose columns are not known.
      if (!hit && last === i && offers.some((o) => !o.columns) && t.kind === 'ident') unsure = true
      if (i !== from || last !== to - 1) alone = false
      i = last
    }
    if (!found.length && from === to - 1 && isName(tokens[from]) && offers.some((o) => !o.columns)) unsure = true
    const text = this.text.slice(tokens[from]!.start, tokens[to - 1]!.end).replace(/\s+/g, ' ')
    const [only] = found
    if (alone && only && found.length === 1) return { how: only.how, from: only.from, ...(only.unsure ? { unsure: true } : {}) }
    return { how: text, from: unique(found.flatMap((f) => f.from)), ...(unsure || found.some((f) => f.unsure) ? { unsure: true } : {}) }
  }
}

const unique = (all: Origin[]): Origin[] => [...new Map(all.map((o) => [`${o.schema}.${o.table}.${o.column}`, o])).values()]

/** The views of a database, which are read when a query needs them. */
class Views {
  private readonly texts: Map<string, string>
  constructor(definitions: Definition[], private readonly engine: Engine, private readonly catalog: Catalog) {
    this.texts = new Map(definitions.filter((d) => d.kind.includes('view')).map((d) => [`${d.schema}.${d.name}`, d.sql]))
  }
  has(table: KnownTable): boolean { return this.texts.has(`${table.schema}.${table.name}`) }
  columns(table: KnownTable, seen: string[]): Traced[] | null {
    const sql = this.texts.get(`${table.schema}.${table.name}`)
    return sql === undefined ? null : traceText(sql, this.engine, this.catalog, this, seen)
  }
}

function traceText(sql: string, engine: Engine, catalog: Catalog, views: Views, seen: string[]): Traced[] | null {
  const statement = splitStatements(sql, engine)[0]
  if (!statement) return null
  const tokens = tokenize(statement.sql, engine).filter((t) => t.kind !== 'comment' && t.kind !== 'semicolon')
  let from = 0
  // CREATE VIEW name (a, b) AS SELECT …
  if (['create', 'alter', 'replace'].includes(word(tokens[0]))) {
    from = tokens.findIndex((t, i) => word(t) === 'as' && t.depth === 0 && (['select', 'with'].includes(word(tokens[i + 1])) || tokens[i + 1]?.text === '(')) + 1
    if (!from) return null
  } else if (!['select', 'with'].includes(word(tokens[0])) && tokens[0]?.text !== '(') return null
  return new Tracer(tokens, statement.sql, engine, catalog, views, seen).query(from, tokens.length, [], [])
}

/** For each column of a query, or of the text of a view, what it is made from. Null when it cannot be told. */
export const traceQuery = (sql: string, engine: Engine, catalog: Catalog, definitions: Definition[] = [], self?: string): Traced[] | null => traceText(sql, engine, catalog, new Views(definitions, engine, catalog), self ? [self] : [])

/** The statements inside a routine or a trigger. In PostgreSQL they stand in a text of their own. */
function bodies(sql: string, engine: Engine): { sql: string; start: number }[] {
  const quoted = /\$(\w*)\$([\s\S]*)\$\1\$/.exec(sql)
  if (quoted) return bodies(` ${quoted[2]}`, engine)
  const tokens = tokenize(sql, engine)
  return tokens.flatMap((t, i) => {
    if (!['select', 'insert', 'update', 'delete', 'merge', 'with'].includes(word(t))) return []
    const before = tokens.slice(0, i).findLast((x) => x.kind !== 'comment')
    if (before && before.kind !== 'semicolon' && before.text !== ';' && !['begin', 'then', 'else', 'do', 'loop', 'as', 'is', 'in', 'row', 'query', 'for', 'go', 'cursor'].includes(word(before)) && before.text !== '(') return []
    const end = tokens.slice(i).find((x) => x.kind === 'semicolon' || x.text === ';')
    return [{ sql: sql.slice(t.start, end?.start ?? sql.length), start: t.start }]
  })
}

/**
 * The columns of a table that a text reads, or null when it does not name the table.
 * A star, and a table that the text names in a way that hides its columns, count as every column.
 */
export function columnsRead(sql: string, engine: Engine, catalog: Catalog, table: { schema: string; name: string }): { columns: string[]; every: boolean } | null {
  const known = catalog.tables.find((t) => t.name === table.name && t.schema === table.schema)
  if (!known) return null
  const columns = new Set<string>()
  let named = false
  let every = false
  // A routine or trigger is read as one text, because its statements stand between words that are no SQL.
  const whole = /^\s*create\b/i.test(sql)
  // Each statement in it is read by itself, so that UPDATE stands at the start.
  const parts = whole ? [{ sql, start: 0 }, ...bodies(sql, engine)] : splitStatements(sql, engine)
  for (const s of parts) {
    const { tokens, sources } = read(s.sql, s.start, engine, catalog)
    const mine = sources.filter((x) => x.table === known)
    // A trigger belongs to its table: CREATE TRIGGER … ON orders.
    const on = whole && /^\s*create\b[\s\S]{0,200}?\btrigger\b/i.test(sql) && tokens.some((t, i) => word(t) === 'on' && i < 40 && tokens.slice(i + 1, i + 4).some((x) => isName(x) && means(x, known.name, engine)))
    if (!mine.length && !on) continue
    named = true
    const begin = tokens.findIndex((t) => ['select', 'insert', 'update', 'delete', 'merge', 'with', 'replace'].includes(word(t)))
    tokens.forEach((t, i) => {
      if (t.text === '*' && ['select', 'distinct', 'all'].includes(word(tokens[i - 1])) && mine.length) every = true
      if (t.text === '*' && tokens[i - 1]?.text === '.' && mine.some((m) => same(m.as, bare(tokens[i - 2]?.text ?? '')))) every = true
      if (!isName(t) || tokens[i + 1]?.text === '(' || tokens[i + 1]?.text === '.' || (i < begin && !on)) return
      const column = known.columns.find((c) => means(t, c.name, engine))
      if (!column) return
      const owner = tokens[i - 1]?.text === '.' ? bare(tokens[i - 2]?.text ?? '') : null
      if (owner === null ? !sources.some((x) => x.table && x.table !== known && x.table.columns.some((c) => means(t, c.name, engine))) || mine.length === sources.length : mine.some((m) => same(m.as, owner)) || (on && /^(?:new|old|inserted|deleted)$/i.test(owner))) columns.add(column.name)
    })
  }
  return named ? { columns: known.columns.map((c) => c.name).filter((c) => columns.has(c)), every } : null
}
