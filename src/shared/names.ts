/**
 * Finds the tables and columns that a query names, to say which of them the database does not have.
 *
 * It says nothing whenever it is not sure, because a wrong warning is worse than none: a table that
 * another statement makes, a schema that was not read, a function or a subquery all end the search.
 */
import { bare, BEFORE_VALUE, ENDS_FROM, RESERVED, same, SERVER_OWN, sqlName, type Catalog, type KnownTable } from './entities'
import { splitStatements, tokenize, type Token } from './sql'
import { hasSchemas, inCapitals, isSql, type Engine } from './types'

export interface UnknownName {
  from: number
  to: number
  message: string
  /** What was most likely meant, as it is written in SQL. */
  instead?: string
}
export interface Source { path: string[]; token: Token; as: string; table: KnownTable | null; from: number; to: number }
export interface Read {
  tokens: Token[]
  sources: Source[]
  /** Something after FROM has columns that are not known: a subquery, a function or a name from WITH. */
  open: boolean
  given: string[]
}

const CHECKED = new Set(['select', 'with', 'insert', 'update', 'delete', 'replace', 'merge', 'explain', 'from', '('])
/** Names that every table or every query has, and words that stand where a column can. */
const NO_COLUMN = new Set(`ctid oid xmin xmax cmin cmax tableoid rowid _rowid_ rownum level sysdate systimestamp current_date current_time current_timestamp current_user current_role current_schema current_catalog session_user system_user localtime localtimestamp
user uid nextval currval prior connect_by_isleaf connect_by_iscycle connect_by_root excluded inserted deleted old new true false null unknown default maxvalue minvalue infinity nan year quarter month week day hour minute second millisecond microsecond nanosecond
yy yyyy qq mm dd ww wk hh mi ss ms ns dayofyear dy weekday dw iso_week isoweek epoch dow doy isodow isoyear century decade millennium timezone timezone_hour timezone_minute year_month day_hour day_minute day_second hour_minute hour_second minute_second
leading trailing both binary signed unsigned char varchar nvarchar text int integer bigint smallint tinyint decimal numeric float real double date time datetime timestamp json jsonb xml uuid boolean interval array row rows range distinct all any some exists not case when then else end
nolock recompile rowlock updlock holdlock tablock paglock readpast first last next only following preceding unbounded current ties nulls separator collate escape similar glob regexp rlike match against div mod xor sounds columns struct map list lambda filename partition skip locked nowait sets separator format share mode lock`.split(/\s+/))
const WRITES_INTO = /^(?:insert|replace|merge|ignore|overwrite)$/
const QUOTES: Partial<Record<Engine, string>> = { postgres: 'PostgreSQL', oracle: 'Oracle', snowflake: 'Snowflake', hana: 'SAP HANA', db2: 'Db2' }

/** Letters that have to change to make one word of the other, where two swapped ones count once. */
export function distance(a: string, b: string): number {
  let before: number[] = []
  let row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) {
      const swap = i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1] ? before[j - 2]! + 1 : Infinity
      next.push(Math.min(next[j - 1]! + 1, row[j]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1), swap))
    }
    before = row
    row = next
  }
  return row[b.length]!
}
/** The name that was most likely meant, if one is close enough. */
export function closest(name: string, all: string[]): string | null {
  const plain = (text: string): string => text.toLowerCase().replaceAll('_', '')
  const wanted = plain(name)
  if (wanted.length < 3) return all.find((n) => plain(n) === wanted) ?? null
  const most = wanted.length < 5 ? 1 : wanted.length < 9 ? 2 : 3
  let best: string | null = null
  let least = most + 1
  for (const n of all) {
    if (Math.abs(plain(n).length - wanted.length) >= least) continue
    const away = distance(wanted, plain(n))
    if (away < least) { best = n; least = away }
  }
  return best
}

/** Whether a name in a query is this one. PostgreSQL, Oracle and Snowflake change the letters of a name without quotes. */
export const means = (token: Token, name: string, engine: Engine): boolean => {
  const text = bare(token.text)
  if (engine === 'postgres') return (token.kind === 'ident' ? text : text.toLowerCase()) === name
  if (inCapitals(engine)) return (token.kind === 'ident' ? text : text.toUpperCase()) === name
  return same(text, name)
}
const isName = (t: Token | undefined): t is Token => t?.kind === 'ident' || (t?.kind === 'word' && !ENDS_FROM.has(t.text.toLowerCase()) && !/^[@$#]/.test(t.text))
const lower = (t: Token | undefined): string => (t?.kind === 'word' ? t.text.toLowerCase() : '')

/** Reads which tables a statement names. */
export function read(sql: string, start: number, engine: Engine, catalog: Catalog): Read {
  const tokens = tokenize(sql, engine).filter((t) => t.kind !== 'comment').map((t) => ({ ...t, start: t.start + start, end: t.end + start }))
  const out: Read = { tokens, sources: [], open: false, given: [] }
  /** For every open bracket, whether a query stands in it. In extract(year FROM x) none does. */
  const queries = [true]
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t.text === '(') { queries.push(['select', 'with', 'from', 'values', '('].includes(lower(tokens[i + 1]) || tokens[i + 1]?.text || '')); continue }
    if (t.text === ')') { if (queries.length > 1) queries.pop(); continue }
    if (lower(t) === 'as' && (tokens[i + 1]?.text === '(' || /^(?:not|materialized)$/.test(lower(tokens[i + 1]))) && isName(tokens[i - 1])) out.given.push(bare(tokens[i - 1]!.text))
    // WITH name (a, b) AS (…)
    if (lower(t) === 'as' && tokens[i + 1]?.text === '(' && tokens[i - 1]?.text === ')') {
      const opened = tokens.findLastIndex((o, at) => at < i && o.text === '(' && o.depth === tokens[i - 1]!.depth)
      if (isName(tokens[opened - 1])) out.given.push(bare(tokens[opened - 1]!.text))
    }
    const word = lower(t)
    const previous = lower(tokens[i - 1])
    const listed = word === 'from' && queries.at(-1)! && previous !== 'distinct'
    if (!(listed || word === 'join' || (word === 'using' && /^(?:merge|delete)$/.test(lower(tokens[0]))) || (word === 'into' && WRITES_INTO.test(previous)) || (word === 'update' && i === 0))) continue
    let p = i + 1
    // FROM (a JOIN b ON …), as MySQL and DuckDB write the views that they keep.
    while (tokens[p]?.text === '(' && (tokens[p + 1]?.text === '(' || (isName(tokens[p + 1]) && !/^(?:select|with|values|from|table)$/.test(lower(tokens[p + 1]))))) p++
    for (;;) {
      if (/^(?:only|ignore|low_priority|table)$/.test(lower(tokens[p])) && isName(tokens[p + 1])) p++
      if (!isName(tokens[p])) { out.open = true; break }
      const first = p
      while (tokens[p + 1]?.text === '.' && (tokens[p + 2]?.kind === 'ident' || tokens[p + 2]?.kind === 'word')) p += 2
      const token = tokens[p]!
      const path = tokens.slice(first, p + 1).filter((x) => x.text !== '.').map((x) => bare(x.text))
      p++
      // A function that returns rows, a temporary table of SQL Server, or a table of another server.
      const odd = (tokens[p]?.text === '(' && word !== 'into') || tokens[p]?.text === '@' || tokens[p]?.text === '.' || tokens[first - 1]?.text === '#' || tokens[p]?.text === ':'
      if (lower(tokens[p]) === 'as') p++
      const alias = isName(tokens[p]) ? bare(tokens[p]!.text) : null
      if (odd) out.open = true
      else {
        const table = path.length > 2 ? null : tableOf(token, path, engine, catalog)
        out.sources.push({ path, token, as: alias ?? path.at(-1)!, table, from: tokens[first]!.start, to: token.end })
      }
      if (alias !== null) p++
      if (!(listed || word === 'update' || word === 'using') || tokens[p]?.text !== ',') break
      p++
    }
  }
  // UPDATE o SET … FROM orders o: the first name is the short one of a table that comes later.
  out.sources = out.sources.filter((x) => x.table || x.path.length > 1 || lower(tokens[tokens.indexOf(x.token) - 1]) !== 'update' || !out.sources.some((o) => o !== x && same(o.as, x.path[0]!)))
  return out
}

function tableOf(token: Token, path: string[], engine: Engine, catalog: Catalog): KnownTable | null {
  const all = catalog.tables.filter((t) => means(token, t.name, engine) && (path.length < 2 || same(t.schema, path[0]!)))
  return all.find((t) => t.schema === catalog.main) ?? all[0] ?? null
}

/** Names that the script itself makes, which the database cannot have yet. */
function made(sql: string, engine: Engine): (name: string) => boolean {
  const names = new Set<string>()
  for (const s of splitStatements(sql, engine)) {
    const tokens = tokenize(s.sql, engine).filter((t) => t.kind !== 'comment')
    const all = /^(?:create|alter|rename|attach|declare|begin|exec|execute|call|do|use|set)$/.test(lower(tokens[0]))
    tokens.forEach((t, i) => { if ((all || (lower(tokens[i - 1]) === 'into' && !WRITES_INTO.test(lower(tokens[i - 2])))) && (t.kind === 'word' || t.kind === 'ident')) names.add(bare(t.text).toLowerCase()) })
  }
  return (name) => names.has(name.toLowerCase())
}

/** The columns of the tables that a statement reads, for when the server does not know one of its columns. */
export function columnsOfTables(sql: string, engine: Engine, catalog: Catalog): { table: string; columns: string[] }[] {
  const out = new Map<string, string[]>()
  for (const s of splitStatements(sql, engine)) for (const { table } of read(s.sql, s.start, engine, catalog).sources) if (table?.columns.length) out.set(table.name, table.columns.map((c) => c.name))
  return [...out].map(([table, columns]) => ({ table, columns }))
}

/** The tables and columns in a script that the database does not have. The word at the cursor is still being written. */
export function unknownNames(sql: string, engine: Engine, catalog: Catalog, cursor = -1): UnknownName[] {
  if (!isSql(engine) || !catalog.tables.length || sql.length > 100_000) return []
  const isMade = made(sql, engine)
  const out: UnknownName[] = []
  const say = (token: Token, message: string, instead: string | null, from = token.start): void => {
    if (cursor >= from && cursor <= token.end) return
    out.push({ from, to: token.end, message, ...(instead === null ? {} : { instead }) })
  }
  /** Explains a name that is right but for its capitals, which matter to PostgreSQL, Oracle and Snowflake. */
  const capitals = (token: Token, right: string): string | null => {
    const server = QUOTES[engine]
    if (!server || !same(bare(token.text), right)) return null
    const seen = token.kind === 'ident' ? bare(token.text) : inCapitals(engine) ? token.text.toUpperCase() : token.text.toLowerCase()
    return `${server} looks for ${seen} here, and the name is ${right}.`
  }
  const loaded = new Set(catalog.tables.map((t) => t.schema.toLowerCase()))
  /** Schemas that were not read can hold a table that is named without its schema. */
  const partly = hasSchemas(engine) && catalog.schemas.some((s) => !SERVER_OWN.has(s.toLowerCase()) && !/^pg_/i.test(s) && !loaded.has(s.toLowerCase()))

  for (const s of splitStatements(sql, engine)) {
    const head = /^\s*(?:--[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*(\(|[a-z]+)/i.exec(s.sql)?.[1]?.toLowerCase()
    if (!head || !CHECKED.has(head)) continue
    const { tokens, sources, open, given } = read(s.sql, s.start, engine, catalog)
    const isGiven = (name: string): boolean => given.some((g) => same(g, name))

    for (const { path, token, table, from } of sources) {
      const name = path.at(-1)!
      if (table || path.length > 2 || isMade(name) || (path.length < 2 && isGiven(name))) continue
      const schema = path.length > 1 ? path[0]!.toLowerCase() : null
      if (schema !== null ? !loaded.has(schema) || SERVER_OWN.has(schema) : /^(?:pg_|sqlite_|duckdb_|sys|dual$|dba_|all_|user_|v\$|gv\$|information_schema)/i.test(name)) continue
      const near = catalog.tables.filter((t) => (schema !== null ? t.schema.toLowerCase() === schema : t.schema === catalog.main))
      const meant = closest(name, near.map((t) => t.name))
      if (meant === null && schema === null && partly) continue
      say(token, (meant !== null && capitals(token, meant)) || `There is no table ${name}${schema === null ? '' : ` in ${path[0]}`}.`, meant === null ? null : sqlName(meant, engine), path.length > 1 ? token.start : from)
    }

    const known = sources.every((x) => x.table?.columns.length && !isMade(x.table.name) && !(x.path.length < 2 && isGiven(x.table.name)))
    const columnsOf = (list: Source[]): string[] => [...new Set(list.flatMap((x) => x.table!.columns.map((c) => c.name)))]
    const aliases = new Set(tokens.flatMap((t, i) => {
      const before = tokens[i - 1]
      if (!before || (t.kind !== 'word' && t.kind !== 'ident')) return []
      return lower(before) === 'as' || before.text === ')' || before.text === ']' || before.kind === 'string' || before.kind === 'ident' || /^\d/.test(before.text) || (before.kind === 'word' && !BEFORE_VALUE.has(lower(before))) ? [bare(t.text).toLowerCase()] : []
    }))
    const begins = tokens.findIndex((t) => /^(?:select|insert|update|delete|replace|merge|with|from)$/.test(lower(t)))
    const places = new Set(sources.map((x) => x.token))

    tokens.forEach((t, i) => {
      if (i < begins || (t.kind !== 'word' && t.kind !== 'ident') || places.has(t) || /^[@$#]/.test(t.text)) return
      const before = tokens[i - 1]
      const after = tokens[i + 1]
      const name = bare(t.text)
      if (after?.text === '(' || after?.text === '.' || after?.text === '#') return
      if (t.kind === 'word' && NO_COLUMN.has(name.toLowerCase())) return
      if (before?.text === '.') {
        const owner = tokens[i - 2]
        if (!owner || tokens[i - 3]?.text === '.' || !['word', 'ident'].includes(owner.kind)) return
        const as = sources.filter((x) => same(x.as, bare(owner.text)))
        if (!as.length || isGiven(bare(owner.text)) || !as.every((x) => x.table?.columns.length && !isMade(x.table.name) && !(x.path.length < 2 && isGiven(x.path[0]!)))) return
        // Another source with the same name, such as a subquery, cannot be ruled out.
        if (open && [...tokens.keys()].some((k) => tokens[k - 1]?.text === ')' && same(bare(tokens[k]!.text), bare(owner.text)))) return
        const columns = columnsOf(as)
        if (columns.some((c) => means(t, c, engine))) return
        const meant = closest(name, columns)
        say(t, (meant !== null && capitals(t, meant)) || `${as[0]!.path.at(-1)} has no column ${name}.`, meant === null ? null : sqlName(meant, engine))
        return
      }
      if (open || !known || !sources.length || given.length || aliases.has(name.toLowerCase())) return
      if (t.kind === 'word' && (RESERVED.has(name.toLowerCase()) || ENDS_FROM.has(name.toLowerCase()) || BEFORE_VALUE.has(name.toLowerCase()))) return
      // In SQLite and DuckDB a text in double quotes that is no column can be a value.
      if (engine === 'sqlite' && t.text.startsWith('"')) return
      const placed = before && (before.kind === 'word' ? BEFORE_VALUE.has(lower(before)) : /^[,(=<>+\-*/%|]$/.test(before.text))
      if (!placed || after?.kind === 'string' || (after?.text === '=' && tokens[i + 2]?.text === '>') || after?.text === ':') return
      if (before.text === '(' && ['with', 'option', 'index', 'key', 'partition'].includes(lower(tokens[i - 2]))) return
      const columns = columnsOf(sources)
      if (columns.some((c) => means(t, c, engine))) return
      if (sources.some((x) => same(x.as, name) || same(x.path.at(-1)!, name))) return
      const meant = closest(name, columns)
      // A word that is not close to any column can be one of the server's own. When it is compared with something, it is meant as a column.
      const compared = (after && /^[=<>!]$/.test(after.text)) || ['in', 'like', 'ilike', 'between', 'is'].includes(lower(after))
      if (meant === null && t.kind === 'word' && !(compared && ['where', 'and', 'or', 'not', 'on'].includes(lower(before)))) return
      const tables = [...new Set(sources.map((x) => x.path.at(-1)!))]
      say(t, (meant !== null && capitals(t, meant)) || (tables.length === 1 ? `${tables[0]} has no column ${name}.` : `None of these tables has a column ${name}.`), meant === null ? null : sqlName(meant, engine))
    })
  }
  return out.toSorted((a, b) => a.from - b.from)
}

/** The table, and the column of it, that is named at a place in a script. */
export function nameAt(sql: string, at: number, engine: Engine, catalog: Catalog): { from: number; to: number; table: KnownTable; column?: KnownTable['columns'][number] } | null {
  if (!isSql(engine)) return null
  const statement = splitStatements(sql, engine).find((s) => s.start <= at && s.end >= at)
  if (!statement) return null
  const { tokens, sources, given } = read(statement.sql, statement.start, engine, catalog)
  const i = tokens.findIndex((t) => t.start <= at && t.end >= at && (t.kind === 'word' || t.kind === 'ident'))
  const t = tokens[i]
  if (!t) return null
  const place = { from: t.start, to: t.end }
  const real = sources.filter((x) => x.table && !(x.path.length < 2 && given.some((g) => same(g, x.path[0]!))))
  const source = real.find((x) => at >= x.from && at <= x.to)
  if (source) return { ...place, table: source.table! }
  if (tokens[i + 1]?.text === '(') return null
  const owner = tokens[i - 1]?.text === '.' ? bare(tokens[i - 2]?.text ?? '') : null
  for (const x of owner === null ? real : real.filter((r) => same(r.as, owner))) {
    const column = x.table!.columns.find((c) => means(t, c.name, engine))
    if (column) return { ...place, table: x.table!, column }
  }
  const alias = owner === null && real.find((x) => same(x.as, bare(t.text)))
  return alias ? { ...place, table: alias.table! } : null
}
