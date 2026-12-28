/**
 * Writes a query for another kind of database.
 *
 * It follows fixed rules, so the same query always gives the same answer. What has no rule stays as it is
 * and is named in the notes, because a query that quietly means something else is worse than one that fails.
 */
import { literal, quoteIdent, splitStatements, tokenize } from './sql'
import type { Engine } from './types'

export type Dialect = 'mysql' | 'postgres' | 'mssql' | 'oracle' | 'sqlite' | 'duckdb'
const DIALECTS = new Set<Engine>(['mysql', 'postgres', 'mssql', 'oracle', 'sqlite', 'duckdb'])
export const translates = (engine: Engine | undefined): engine is Dialect => engine !== undefined && DIALECTS.has(engine)
export interface Translation { sql: string; notes: string[] }

/** A word, a sign, a text, a name, or what is between two brackets. `gap` is the space and the comments before it. */
interface Node { gap: string; kind: 'word' | 'symbol' | 'string' | 'ident' | 'group' | 'done'; text: string; items: Node[]; /** The space before the closing bracket. */ end: string }

const node = (kind: Node['kind'], text: string, gap = '', items: Node[] = [], end = ''): Node => ({ kind, text, gap, items, end })
/** Text that is finished, and is not looked at again. */
const done = (text: string, gap = ''): Node => node('done', text, gap)
const show = (nodes: Node[]): string => nodes.map((n) => n.gap + (n.kind === 'group' ? `(${show(n.items)}${n.end})` : n.text)).join('')
const plain = (nodes: Node[]): string => show(nodes).trim()
const is = (n: Node | undefined, ...words: string[]): boolean => n?.kind === 'word' && words.includes(n.text.toUpperCase())
const sign = (n: Node | undefined, text: string): boolean => n?.kind === 'symbol' && n.text === text

const SIGNS = ['<=>', '->>', '!~*', '||', '&&', '::', '<=', '>=', '<>', '!=', '==', '->', '~*', '!~', '@>', '<@', '#>', ':=']

function read(sql: string, engine: Dialect): Node[] {
  const tokens = tokenize(sql, engine)
  const root: Node[] = []
  const open: Node[] = []
  let gap = ''
  let last = 0
  const into = (): Node[] => open.at(-1)?.items ?? root
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!
    gap += sql.slice(last, t.start)
    last = t.end
    if (t.kind === 'comment' || t.kind === 'hint') { gap += engine === 'mysql' && t.text.startsWith('#') ? `--${t.text.slice(1).replace(/^(?! )/, ' ')}` : t.text; continue }
    if (t.kind === 'symbol' && t.text === '(') { const g = node('group', '', gap); into().push(g); open.push(g) }
    else if (t.kind === 'symbol' && t.text === ')' && open.length) open.pop()!.end = gap
    else if (t.kind === 'symbol') {
      const joined = SIGNS.find((s) => sql.startsWith(s, t.start) && tokens.slice(i, i + s.length).every((x, k) => x.kind === 'symbol' && x.start === t.start + k && x.text.length === 1))
      if (joined && joined.length > t.text.length) { i += joined.length - 1; last = t.start + joined.length }
      into().push(node('symbol', joined && joined.length > t.text.length ? joined : t.text, gap))
    } else if (t.kind === 'string' && !gap && into().at(-1)?.kind === 'word' && /^(?:n|e|q|nq|_utf8mb4)$/i.test(into().at(-1)!.text)) {
      const before = into().pop()!
      into().push(node('string', (/^_/.test(before.text) ? '' : before.text) + t.text, before.gap))
    } else into().push(node(t.kind === 'semicolon' ? 'symbol' : t.kind, t.text, gap))
    gap = ''
  }
  if (gap.trim()) root.push(done('', gap))
  return root
}

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', 0: '\0', Z: '\x1a' }
/** What a text in quotes says. */
function textOf(raw: string, engine: Dialect): string {
  const dollar = /^\$(\w*)\$([\s\S]*)\$\1\$$/.exec(raw)
  if (dollar) return dollar[2]!
  const own = /^[nN]?[qQ]'(.)([\s\S]*).'$/.exec(raw)
  if (engine === 'oracle' && own) return own[2]!
  const at = raw.search(/['"]/)
  const quote = raw[at]!
  const inside = raw.slice(at + 1, -1).replaceAll(quote + quote, quote)
  // MySQL keeps the backslash before % and _, where it means the sign itself in LIKE.
  return engine === 'mysql' || (engine === 'postgres' && /^e/i.test(raw)) ? inside.replace(/\\([\s\S])/g, (all, c: string) => (c === '%' || c === '_' ? all : ESCAPES[c] ?? c)) : inside
}
const nameOf = (raw: string): string => { const close = raw[0] === '[' ? ']' : raw[0]!; return raw.slice(1, -1).replaceAll(close + close, close) }

const RESERVED = new Set('ACCESS ADD ALL ALTER AND ANY AS ASC BETWEEN BY CASE CHECK COLUMN COMMENT CREATE CURRENT DATE DEFAULT DELETE DESC DISTINCT DROP ELSE END EXISTS FILE FOR FROM GRANT GROUP HAVING IN INDEX INSERT INTO IS KEY LEVEL LIKE LIMIT MODE NOT NULL NUMBER OF ON OPTION OR ORDER PUBLIC RESOURCE ROW ROWS SELECT SESSION SET SIZE START TABLE THEN TO TRIGGER UNION UNIQUE UPDATE USER VALUES VIEW WHEN WHERE WITH'.split(' '))
const PARTS = ['YEAR', 'QUARTER', 'MONTH', 'WEEK', 'DAY', 'HOUR', 'MINUTE', 'SECOND'] as const
type Part = (typeof PARTS)[number]
const SHORT: Record<string, Part> = { YY: 'YEAR', YYYY: 'YEAR', QQ: 'QUARTER', Q: 'QUARTER', MM: 'MONTH', M: 'MONTH', WK: 'WEEK', WW: 'WEEK', DD: 'DAY', D: 'DAY', DAYOFMONTH: 'DAY', HH: 'HOUR', MI: 'MINUTE', N: 'MINUTE', SS: 'SECOND', S: 'SECOND' }
const partOf = (text: string): Part | null => { const t = text.replace(/^'|'$/g, '').toUpperCase(); return PARTS.find((p) => p === t || `${p}S` === t) ?? SHORT[t] ?? null }

/** How each database writes the pieces of a date. The order matters: the longest comes first. */
const FORMATS: Record<'percent' | 'letters' | 'dotnet', [string, string][]> = {
  percent: [['year', '%Y'], ['yy', '%y'], ['month', '%m'], ['day', '%d'], ['hour', '%H'], ['minute', '%M'], ['second', '%S'], ['monthName', '%B'], ['monthShort', '%b'], ['dayName', '%A'], ['dayShort', '%a'], ['hour12', '%I'], ['half', '%p']],
  letters: [['year', 'YYYY'], ['monthName', 'FMMonth'], ['dayName', 'FMDay'], ['monthName', 'Month'], ['monthShort', 'Mon'], ['minute', 'MI'], ['month', 'MM'], ['dayName', 'Day'], ['hour', 'HH24'], ['hour12', 'HH12'], ['second', 'SS'], ['day', 'DD'], ['dayShort', 'Dy'], ['half', 'AM'], ['yy', 'YY']],
  dotnet: [['year', 'yyyy'], ['monthName', 'MMMM'], ['monthShort', 'MMM'], ['month', 'MM'], ['dayName', 'dddd'], ['dayShort', 'ddd'], ['day', 'dd'], ['hour', 'HH'], ['minute', 'mm'], ['second', 'ss'], ['hour12', 'hh'], ['half', 'tt'], ['yy', 'yy']],
}
const MYSQL_FORMAT: [string, string][] = FORMATS.percent.map(([k, v]) => [k, ({ minute: '%i', second: '%s', monthName: '%M', dayName: '%W', hour12: '%h' } as Record<string, string>)[k] ?? v])
const formatsOf = (engine: Dialect): [string, string][] => (engine === 'mysql' ? MYSQL_FORMAT : engine === 'mssql' ? FORMATS.dotnet : engine === 'postgres' || engine === 'oracle' ? FORMATS.letters : FORMATS.percent)
/** A pattern such as %Y-%m as another database writes it, or null when a piece is not known there. */
function pattern(text: string, from: Dialect, to: Dialect): string | null {
  const [mine, theirs] = [formatsOf(from), formatsOf(to)]
  let out = ''
  for (let i = 0; i < text.length;) {
    const rest = text.slice(i)
    const same = from === 'mysql' ? /^%([TeHkS])/.exec(rest) : null
    if (same) {
      const time = same[1] === 'T' ? ['hour', ':', 'minute', ':', 'second'] : same[1] === 'S' ? ['second'] : same[1] === 'H' ? ['hour'] : null
      if (!time) return null
      out += time.map((p) => (p === ':' ? p : theirs.find(([k]) => k === p)![1])).join('')
      i += 2
      continue
    }
    const found = mine.find(([, v]) => (from === 'postgres' || from === 'oracle' ? rest.toUpperCase().startsWith(v.toUpperCase()) : rest.startsWith(v)))
    if (found) {
      const there = theirs.find(([k]) => k === found[0])
      // SQLite has no names of months and days.
      if (!there || (to === 'sqlite' && /Name|Short|yy|12|half/.test(found[0]))) return null
      out += there[1]
      i += found[1].length
    } else if (/[%a-z]/i.test(rest[0]!)) return null
    else { out += rest[0]; i++ }
  }
  return out
}

const SAME = new Set('COUNT SUM AVG MIN MAX COALESCE NULLIF UPPER LOWER TRIM LTRIM RTRIM REPLACE ABS ROUND FLOOR SIGN SQRT EXP ROW_NUMBER RANK DENSE_RANK LAG LEAD FIRST_VALUE LAST_VALUE NTILE PERCENT_RANK CUME_DIST'.split(' '))
/** Words that can stand before a bracket without calling anything. */
const KEYWORDS = new Set('SELECT DISTINCT ALL FROM JOIN INNER LEFT RIGHT FULL OUTER CROSS NATURAL ON USING WHERE AND OR NOT IN EXISTS ANY SOME BETWEEN LIKE ILIKE IS NULL AS CASE WHEN THEN ELSE END GROUP BY HAVING ORDER ASC DESC LIMIT OFFSET FETCH TOP UNION EXCEPT MINUS INTERSECT WITH RECURSIVE VALUES INSERT INTO UPDATE SET DELETE OVER PARTITION FILTER WITHIN ROWS RANGE SEPARATOR INTERVAL RETURNING ESCAPE REGEXP RLIKE KEY CONFLICT LATERAL TABLE ROLLUP CUBE DECIMAL NUMERIC VARCHAR NVARCHAR VARCHAR2 CHAR FLOAT TIME TIMESTAMP DATETIME2'.split(' '))
/** Words after which a name or a value cannot go on. */
const ENDS = new Set([...KEYWORDS].filter((w) => !['NULL', 'LEFT', 'RIGHT'].includes(w)))
/** Whether a condition comes after this. */
const CONDITION = (n: Node | undefined): boolean => is(n, 'WHERE', 'AND', 'OR', 'NOT', 'WHEN', 'ON', 'HAVING')
const SETS = ['UNION', 'EXCEPT', 'INTERSECT', 'MINUS']
/** Databases that find `PUNE` with LIKE 'pune', unless somebody told them not to. */
const LOOSE = new Set<Dialect>(['mysql', 'mssql', 'sqlite'])

const MONTH_ENDS = 'ADD_MONTHS in Oracle goes from the last day of a month to the last day of the other one. The others keep the number of the day.'

export const DIALECT_NAMES: Record<Dialect, string> = { mysql: 'MySQL', postgres: 'PostgreSQL', mssql: 'SQL Server', oracle: 'Oracle', sqlite: 'SQLite', duckdb: 'DuckDB' }

/** What stands between the commas. */
const listed = (nodes: Node[]): string[] => nodes.reduce<Node[][]>((all, n) => { if (sign(n, ',')) all.push([]); else all.at(-1)!.push(n); return all }, [[]]).map(plain)

class Translator {
  readonly notes = new Set<string>()
  private readonly there: string
  constructor(private readonly from: Dialect, private readonly to: Dialect) { this.there = DIALECT_NAMES[to] }

  private text(value: string): string { return literal(value, 'text', this.to) }
  private group(items: Node[], gap = ''): Node { return node('group', '', gap, items) }

  /** Everything between two brackets, or a whole statement. */
  level(nodes: Node[]): Node[] {
    let out = nodes.map((n) => n)
    out = this.casts(out)
    out = this.concat(out)
    out = this.calls(out)
    out = this.dates(out)
    out = this.signs(out)
    if (this.to === 'mssql' || this.to === 'oracle') out = out.map((n, i) => (is(n, 'TRUE', 'FALSE') && (i === 0 ? out.length === 1 || is(out[1], 'AND', 'OR') : CONDITION(out[i - 1])) && !/^[=<>!]/.test(out[i + 1]?.text ?? '') ? done(is(n, 'TRUE') ? '(1 = 1)' : '(1 = 0)', n.gap) : n))
    out = out.map((n) => (n.kind === 'group' ? { ...n, items: this.level(n.items) } : n))
    out = this.clauses(out)
    return out.map((n) => this.leaf(n))
  }

  private leaf(n: Node): Node {
    if (n.kind === 'string') return done(this.text(textOf(n.text, this.from)), n.gap)
    if (n.kind === 'ident') return done(this.name(nameOf(n.text)), n.gap)
    if (n.kind === 'word' && /^(?:TRUE|FALSE)$/i.test(n.text) && (this.to === 'mssql' || this.to === 'oracle')) return done(/^t/i.test(n.text) ? '1' : '0', n.gap)
    if (n.kind === 'word' && /^@/.test(n.text)) this.notes.add(`The variable ${n.text} has to be filled in by hand.`)
    return n
  }

  private name(name: string): string {
    // Oracle keeps names in capitals, unless they were made with quotes.
    if (this.to === 'oracle' && this.from !== 'oracle' && /^[a-z][a-z0-9_]*$/.test(name)) return RESERVED.has(name.toUpperCase()) ? quoteIdent(name.toUpperCase(), 'oracle') : name
    if (this.from === 'oracle' && this.to !== 'oracle' && /^[A-Z][A-Z0-9_]*$/.test(name)) return RESERVED.has(name) ? quoteIdent(name.toLowerCase(), this.to) : name.toLowerCase()
    return quoteIdent(name, this.to)
  }

  /** The value that ends before `at`, as the place where it begins. */
  private before(nodes: Node[], at: number): number {
    let i = at - 1
    if (i < 0) return at
    if (is(nodes[i], 'END')) { let deep = 0; for (; i >= 0; i--) { if (is(nodes[i], 'END')) deep++; if (is(nodes[i], 'CASE') && --deep === 0) return i } return at }
    if (nodes[i]!.kind === 'group' && nodes[i - 1]?.kind === 'word' && !ENDS.has(nodes[i - 1]!.text.toUpperCase())) i--
    while (sign(nodes[i - 1], '.') || sign(nodes[i], '.')) i--
    // A cast belongs to the value before it.
    if (sign(nodes[i - 1], '::')) return this.before(nodes, i - 1)
    return i
  }
  /** The value that begins at `at`, as the place after its end. */
  private after(nodes: Node[], at: number): number {
    let i = at
    if (is(nodes[i], 'CASE')) { let deep = 0; for (; i < nodes.length; i++) { if (is(nodes[i], 'CASE')) deep++; if (is(nodes[i], 'END') && --deep === 0) return i + 1 } return i }
    if (sign(nodes[i], '-') || sign(nodes[i], '+')) i++
    if (!nodes[i]) return i
    i++
    while (sign(nodes[i], '.')) i += 2
    if (nodes[i]?.kind === 'group' && nodes[i - 1]!.kind === 'word' && !ENDS.has(nodes[i - 1]!.text.toUpperCase())) i++
    while (sign(nodes[i], '::')) { i += 2; if (nodes[i]?.kind === 'group') i++ }
    return i
  }

  /** `a::int` */
  private casts(nodes: Node[]): Node[] {
    if (this.to === 'postgres' || this.to === 'duckdb') {
      return nodes.map((n, i) => (sign(nodes[i - 1], '::') && n.kind === 'word' ? done(this.type([n]), n.gap) : n))
    }
    const out = [...nodes]
    for (let i = 0; i < out.length; i++) {
      if (!sign(out[i], '::')) continue
      const start = this.before(out, i)
      const end = out[i + 2]?.kind === 'group' ? i + 3 : is(out[i + 1], 'DOUBLE') && is(out[i + 2], 'PRECISION') ? i + 3 : i + 2
      const value = out.slice(start, i)
      const gap = value[0]?.gap ?? ''
      if (value[0]) value[0] = { ...value[0], gap: '' }
      out.splice(start, end - start, node('word', 'CAST', gap), this.group([...value, node('word', 'AS', ' '), ...out.slice(i + 1, end).map((n, k) => (k ? n : { ...n, gap: ' ' }))]))
      i = start
    }
    return out
  }

  private type(nodes: Node[]): string {
    const text = plain(nodes)
    const name = text.replace(/\s*\(.*$/s, '').toUpperCase()
    const size = /\(\s*(.*?)\s*\)/s.exec(text)?.[1]
    const kind = /^(?:SIGNED(?: INTEGER)?|UNSIGNED(?: INTEGER)?|BIGINT|INT8)$/.test(name) ? 'big' : /^(?:INT|INTEGER|INT4|SMALLINT|TINYINT)$/.test(name) ? 'int' : /^(?:DECIMAL|NUMERIC|NUMBER)$/.test(name) ? 'exact'
      : /^(?:FLOAT|DOUBLE|DOUBLE PRECISION|REAL|FLOAT8|BINARY_DOUBLE)$/.test(name) ? 'real' : /^(?:TEXT|CHAR|VARCHAR|NVARCHAR|NCHAR|VARCHAR2|CHARACTER VARYING|STRING|CLOB)$/.test(name) ? 'text'
      : name === 'DATE' ? 'date' : /^(?:DATETIME|DATETIME2|TIMESTAMP|TIMESTAMP WITHOUT TIME ZONE)$/.test(name) ? 'time' : /^(?:BOOLEAN|BOOL|BIT)$/.test(name) ? 'bool' : null
    if (!kind) { this.notes.add(`Check the type ${text} in ${this.there}.`); return text }
    const wide = size && /^\d/.test(size) ? size : null
    const all: Record<NonNullable<typeof kind>, Record<Dialect, string>> = {
      big: { mysql: 'SIGNED', postgres: 'bigint', mssql: 'bigint', oracle: 'NUMBER(19)', sqlite: 'INTEGER', duckdb: 'BIGINT' },
      int: { mysql: 'SIGNED', postgres: 'integer', mssql: 'int', oracle: 'NUMBER(10)', sqlite: 'INTEGER', duckdb: 'INTEGER' },
      exact: { mysql: `DECIMAL${wide ? `(${wide})` : '(38,10)'}`, postgres: `numeric${wide ? `(${wide})` : ''}`, mssql: `decimal${wide ? `(${wide})` : '(38,10)'}`, oracle: `NUMBER${wide ? `(${wide})` : ''}`, sqlite: 'NUMERIC', duckdb: `DECIMAL${wide ? `(${wide})` : '(38,10)'}` },
      real: { mysql: 'DOUBLE', postgres: 'double precision', mssql: 'float', oracle: 'BINARY_DOUBLE', sqlite: 'REAL', duckdb: 'DOUBLE' },
      text: { mysql: `CHAR${wide ? `(${wide})` : ''}`, postgres: wide ? `varchar(${wide})` : 'text', mssql: `nvarchar(${wide ?? 'max'})`, oracle: `VARCHAR2(${wide ?? 4000})`, sqlite: 'TEXT', duckdb: 'VARCHAR' },
      date: { mysql: 'DATE', postgres: 'date', mssql: 'date', oracle: 'DATE', sqlite: 'TEXT', duckdb: 'DATE' },
      time: { mysql: 'DATETIME', postgres: 'timestamp', mssql: 'datetime2', oracle: 'TIMESTAMP', sqlite: 'TEXT', duckdb: 'TIMESTAMP' },
      bool: { mysql: 'SIGNED', postgres: 'boolean', mssql: 'bit', oracle: 'NUMBER(1)', sqlite: 'INTEGER', duckdb: 'BOOLEAN' },
    }
    return all[kind][this.to]
  }

  /** `a || b` joins texts, but not in MySQL, where it means OR. */
  private concat(nodes: Node[]): Node[] {
    if (this.from === 'mysql') return nodes.map((n) => (sign(n, '||') ? done('OR', n.gap || ' ') : sign(n, '&&') ? done('AND', n.gap || ' ') : n))
    if (this.to !== 'mysql' && this.to !== 'mssql') return nodes
    const out = [...nodes]
    for (let i = 0; i < out.length; i++) {
      if (!sign(out[i], '||')) continue
      const start = this.before(out, i)
      const parts = [out.slice(start, i)]
      let end = i
      while (sign(out[end], '||')) { const next = this.after(out, end + 1); parts.push(out.slice(end + 1, next)); end = next }
      const gap = parts[0]![0]?.gap ?? ''
      out.splice(start, end - start, node('word', 'CONCAT', gap), this.group(parts.flatMap((p, k) => [...(k ? [node('symbol', ',')] : []), ...p.map((n, j) => (j ? n : { ...n, gap: k ? ' ' : '' }))])))
      if (this.from !== 'oracle') this.notes.add(`CONCAT in ${this.there} ${this.to === 'mysql' ? 'gives NULL when one part is NULL, as before' : 'takes NULL as an empty text, where || gave NULL'}.`)
      i = start
    }
    if (this.to === 'mysql') for (const n of this.notes) if (n.includes('as before')) this.notes.delete(n)
    return out
  }

  /** What is between the commas of a call, translated. */
  private args(group: Node): Node[][] {
    const all: Node[][] = [[]]
    for (const n of group.items) { if (sign(n, ',')) all.push([]); else all.at(-1)!.push(n) }
    return all.length === 1 && !all[0]!.length ? [] : all
  }
  private value(nodes: Node[]): string { return plain(this.level(nodes)) }
  /** In brackets, when it is more than one value. */
  private tight(nodes: Node[]): string { const v = this.value(nodes); return this.after(nodes, 0) >= nodes.length ? v : `(${v})` }

  private calls(nodes: Node[]): Node[] {
    const out: Node[] = []
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]!
      const next = nodes[i + 1]
      const name = n.kind === 'word' ? n.text.toUpperCase() : ''
      const member = sign(nodes[i - 1], '.')
      if (name && !member && next?.kind !== 'group' && !sign(next, '.')) {
        const now = name === 'CURRENT_TIMESTAMP' || name === 'LOCALTIMESTAMP' || (this.from === 'oracle' && /^SYS(?:DATE|TIMESTAMP)$/.test(name)) ? this.now() : name === 'CURRENT_DATE' ? this.today() : null
        if (now) { out.push(done(now, n.gap)); continue }
      }
      if (!name || next?.kind !== 'group') { out.push(n); continue }
      if (member || (KEYWORDS.has(name) && name !== 'LEFT' && name !== 'RIGHT')) { out.push(n); continue }
      // `INSERT INTO orders (…)` and `WITH big (…) AS` name columns.
      if (is(nodes[i - 1], 'INTO', 'WITH', 'RECURSIVE', 'TABLE', 'FROM', 'JOIN', 'UPDATE', 'AS') || is(nodes[i + 2], 'AS') && nodes[i + 3]?.kind === 'group') { out.push(n); continue }
      const tail = this.tail(nodes, i + 2)
      const made = name === 'ISNULL' && this.from === 'mysql' ? { text: CONDITION(nodes[i - 1]) ? `(${this.value(next.items)} IS NULL)` : `CASE WHEN ${this.value(next.items)} IS NULL THEN 1 ELSE 0 END` } : this.call(name, next, tail)
      if (made === null) { out.push(n); continue }
      out.push(done(made.text, n.gap))
      i += 1 + ('tail' in made && made.tail ? tail.length : 0)
    }
    return out
  }
  /** `WITHIN GROUP (ORDER BY …)` after a call. */
  private tail(nodes: Node[], at: number): Node[] {
    return is(nodes[at], 'WITHIN') && is(nodes[at + 1], 'GROUP') && nodes[at + 2]?.kind === 'group' ? nodes.slice(at, at + 3) : []
  }

  private now(): string { return 'CURRENT_TIMESTAMP' }
  private today(): string { return this.to === 'mssql' ? 'CAST(GETDATE() AS date)' : this.to === 'oracle' ? 'TRUNC(SYSDATE)' : this.to === 'sqlite' ? "DATE('now', 'localtime')" : 'CURRENT_DATE' }

  private call(name: string, group: Node, tail: Node[]): { text: string; tail?: boolean } | null {
    const { from, to } = this
    const a = this.args(group)
    const v = (i: number): string => this.value(a[i] ?? [])
    const t = (i: number): string => this.tight(a[i] ?? [])
    const all = (): string => a.map((_, i) => v(i)).join(', ')
    const give = (text: string): { text: string } => ({ text })
    const string = (i: number): string | null => (a[i]?.length === 1 && a[i]![0]!.kind === 'string' ? textOf(a[i]![0]!.text, from) : null)

    switch (name) {
      case 'NOW': case 'GETDATE': case 'SYSDATETIME': case 'SYSDATE': if (!a.length) return give(this.now()); break
      case 'CURDATE': case 'TODAY': if (!a.length) return give(this.today()); break
      case 'IFNULL': case 'NVL': return give(`COALESCE(${all()})`)
      case 'ISNULL':
        if (a.length === 2) return give(`COALESCE(${all()})`)
        break
      case 'IF': case 'IIF': if (a.length === 3) return give(`CASE WHEN ${v(0)} THEN ${v(1)} ELSE ${v(2)} END`); break
      case 'NVL2': if (a.length === 3) return give(`CASE WHEN ${t(0)} IS NOT NULL THEN ${v(1)} ELSE ${v(2)} END`); break
      case 'DECODE': if (from === 'oracle' && a.length > 2) {
        const pairs: string[] = []
        for (let i = 1; i + 1 < a.length; i += 2) pairs.push(`WHEN ${v(i) === 'NULL' ? `${t(0)} IS NULL` : `${t(0)} = ${t(i)}`} THEN ${v(i + 1)}`)
        return give(`CASE ${pairs.join(' ')}${a.length % 2 === 0 ? ` ELSE ${v(a.length - 1)}` : ''} END`)
      } break
      case 'CONCAT': return give(to === 'oracle' || to === 'sqlite' ? (from === 'mysql' ? `(${a.map((_, i) => t(i)).join(' || ')})` : `(${a.map((_, i) => `COALESCE(${v(i)}, '')`).join(' || ')})`) : from === 'mysql' && (to === 'postgres' || to === 'duckdb') ? `(${a.map((_, i) => (string(i) === null ? `CAST(${v(i)} AS ${to === 'duckdb' ? 'VARCHAR' : 'text'})` : t(i))).join(' || ')})` : `CONCAT(${all()})`)
      case 'GROUP_CONCAT': case 'STRING_AGG': case 'LISTAGG': return this.list(a, tail)
      case 'LENGTH': case 'CHAR_LENGTH': case 'CHARACTER_LENGTH': case 'LEN': return give(`${to === 'mssql' ? 'LEN' : to === 'mysql' ? 'CHAR_LENGTH' : 'LENGTH'}(${all()})`)
      case 'UCASE': return give(`UPPER(${all()})`)
      case 'LCASE': return give(`LOWER(${all()})`)
      case 'SUBSTRING': case 'SUBSTR': case 'MID': {
        let parts = a
        const inner = group.items
        const at = inner.findIndex((n) => is(n, 'FROM'))
        if (a.length === 1 && at > 0) { const until = inner.findIndex((n) => is(n, 'FOR')); parts = [inner.slice(0, at), inner.slice(at + 1, until < 0 ? undefined : until), ...(until < 0 ? [] : [inner.slice(until + 1)])] }
        const text = parts.map((p) => this.value(p))
        return give(`${to === 'oracle' || to === 'sqlite' ? 'SUBSTR' : 'SUBSTRING'}(${[...text, ...(to === 'mssql' && text.length === 2 ? ['2147483647'] : [])].join(', ')})`)
      }
      case 'LEFT': return give(to === 'oracle' || to === 'sqlite' ? `SUBSTR(${v(0)}, 1, ${v(1)})` : `LEFT(${all()})`)
      case 'RIGHT': return give(to === 'oracle' || to === 'sqlite' ? `SUBSTR(${v(0)}, -${t(1)})` : `RIGHT(${all()})`)
      case 'LOCATE': case 'CHARINDEX': if (a.length === 2) return give(this.position(v(1), v(0))); break
      case 'INSTR': case 'STRPOS': if (a.length === 2) return give(this.position(v(0), v(1))); break
      case 'POSITION': { const at = group.items.findIndex((n) => is(n, 'IN')); if (at > 0) return give(this.position(this.value(group.items.slice(at + 1)), this.value(group.items.slice(0, at)))); break }
      case 'CEIL': case 'CEILING': return give(`${to === 'mssql' ? 'CEILING' : 'CEIL'}(${all()})`)
      case 'POW': case 'POWER': return give(`POWER(${all()})`)
      case 'LN': return give(`${to === 'mssql' ? 'LOG' : 'LN'}(${all()})`)
      case 'MOD': if (a.length === 2) return give(to === 'oracle' ? `MOD(${all()})` : `(${t(0)} % ${t(1)})`); break
      case 'TRUNCATE': if (a.length === 2) return give(this.cut(v(0), v(1))); break
      case 'TRUNC': {
        const unit = { YYYY: 'YEAR', YEAR: 'YEAR', YY: 'YEAR', Q: 'QUARTER', MM: 'MONTH', MONTH: 'MONTH', MON: 'MONTH', DD: 'DAY', HH24: 'HOUR', HH: 'HOUR', MI: 'MINUTE' }[string(1)?.toUpperCase() ?? ''] as Part | undefined
        if (unit) return give(this.start(unit, v(0)))
        if (from === 'oracle' && a.length === 1) { this.notes.add('TRUNC without a second value was read as the day of a date. For a number, use ROUND or FLOOR.'); return give(this.day(v(0))) }
        return give(this.cut(v(0), a.length > 1 ? v(1) : '0'))
      }
      case 'RAND': case 'RANDOM': if (!a.length) { if (to === 'sqlite' || from === 'sqlite') this.notes.add(`RANDOM in SQLite gives a whole number, and in the others one from 0 to 1.`); if (to === 'mssql') this.notes.add('RAND in SQL Server is the same for every row. To mix the rows, use ORDER BY NEWID().'); return give(to === 'oracle' ? 'DBMS_RANDOM.VALUE' : to === 'mysql' || to === 'mssql' ? 'RAND()' : 'RANDOM()') } break
      case 'NEWID': return give({ mysql: 'RAND()', postgres: 'RANDOM()', mssql: 'NEWID()', oracle: 'DBMS_RANDOM.VALUE', sqlite: 'RANDOM()', duckdb: 'RANDOM()' }[to])
      case 'GREATEST': return give(`${to === 'sqlite' ? 'MAX' : 'GREATEST'}(${all()})`)
      case 'LEAST': return give(`${to === 'sqlite' ? 'MIN' : 'LEAST'}(${all()})`)
      case 'MAX': case 'MIN': if (from === 'sqlite' && a.length > 1) return give(`${name === 'MAX' ? 'GREATEST' : 'LEAST'}(${all()})`); break
      case 'CAST': case 'TRY_CAST': {
        const at = group.items.findLastIndex((n) => is(n, 'AS'))
        if (at < 1) break
        const type = group.items.slice(at + 1)
        const value = this.value(group.items.slice(0, at))
        if (is(type[0], 'DATE') && type.length === 1 && from !== 'oracle') return give(this.day(value))
        if (to === 'sqlite' && /^(?:TIMESTAMP|DATETIME)/i.test(plain(type))) return give(`DATETIME(${value})`)
        if (name === 'TRY_CAST' && to !== 'duckdb' && to !== 'mssql') this.notes.add(`TRY_CAST gave NULL for a value that does not fit. CAST in ${this.there} ${to === 'sqlite' || to === 'mysql' ? 'gives 0' : 'fails'}.`)
        return give(`${name === 'TRY_CAST' && (to === 'duckdb' || to === 'mssql') ? 'TRY_CAST' : 'CAST'}(${value} AS ${this.type(type)})`)
      }
      case 'CONVERT':
        if (from === 'mssql' && a.length === 2) return give(plain(a[0]!).toLowerCase() === 'date' ? this.day(v(1)) : `CAST(${v(1)} AS ${this.type(a[0]!)})`)
        if (from === 'mysql' && a.length === 2) return give(`CAST(${v(0)} AS ${this.type(a[1]!)})`)
        break
      case 'DATE': if (a.length === 1) return string(0)?.toLowerCase() === 'now' ? give(this.today()) : give(this.day(v(0))); break
      case 'DATETIME': if (from === 'sqlite' && string(0)?.toLowerCase() === 'now') return give(this.now()); break
      case 'YEAR': case 'MONTH': case 'DAY': case 'HOUR': case 'MINUTE': case 'SECOND': case 'QUARTER': case 'DAYOFMONTH': if (a.length === 1) return give(this.part(partOf(name)!, v(0))); break
      case 'EXTRACT': { const at = group.items.findIndex((n) => is(n, 'FROM')); const unit = at > 0 && partOf(plain(group.items.slice(0, at))); if (unit && unit !== 'WEEK') return give(this.part(unit, this.value(group.items.slice(at + 1)))); break }
      case 'DATEPART': case 'DATE_PART': { const unit = a.length === 2 && partOf(plain(a[0]!)); if (unit && unit !== 'WEEK') return give(this.part(unit, v(1))); break }
      case 'DATE_TRUNC': case 'DATETRUNC': { const unit = a.length === 2 && partOf(plain(a[0]!)); if (unit && unit !== 'WEEK') return give(this.start(unit, v(1))); break }
      case 'DATE_FORMAT': case 'TO_CHAR': case 'FORMAT': case 'STRFTIME': {
        const flipped = from === 'sqlite' || (from === 'duckdb' && string(0) !== null)
        const [value, text] = flipped ? [a[1], string(0)] : [a[0], string(1)]
        const made = a.length === 2 && text !== null ? pattern(text, from, to) : null
        if (made === null || !value) break
        const date = this.value(value)
        return give(to === 'mysql' ? `DATE_FORMAT(${date}, ${this.text(made)})` : to === 'mssql' ? `FORMAT(${date}, ${this.text(made)})` : to === 'sqlite' ? `STRFTIME(${this.text(made)}, ${date})` : to === 'duckdb' ? `STRFTIME(${date}, ${this.text(made)})` : `TO_CHAR(${date}, ${this.text(made)})`)
      }
      case 'DATE_ADD': case 'DATE_SUB': case 'ADDDATE': case 'SUBDATE': {
        const by = a[1] && is(a[1][0], 'INTERVAL') ? this.interval(a[1], 0) : null
        if (by && by.end === a[1]!.length) return give(this.add(v(0), by.count, by.unit, /SUB/.test(name)))
        break
      }
      case 'DATEADD': { const unit = a.length === 3 && partOf(plain(a[0]!)); if (unit) return give(this.add(v(2), t(1), unit, false)); break }
      case 'ADD_MONTHS': if (to !== 'oracle') this.notes.add(MONTH_ENDS); if (a.length === 2) return give(this.add(v(0), t(1), 'MONTH', false)); break
      case 'DATEDIFF': case 'DATE_DIFF':
        if (from === 'mysql' && a.length === 2) return give(this.days(v(0), v(1)))
        if (a.length === 3 && partOf(plain(a[0]!)) === 'DAY') return give(this.days(v(2), v(1)))
        break
    }
    if (!SAME.has(name)) this.notes.add(`Check ${name} in ${this.there}. There is no rule for it here.`)
    return null
  }

  private list(a: Node[][], tail: Node[]): { text: string; tail: boolean } | null {
    const { to } = this
    // The order and the separator of MySQL are inside the last value.
    const flat = a.flatMap((p, i) => (i ? [node('symbol', ','), ...p] : p))
    let items = flat
    let order: Node[] = tail.length ? tail[2]!.items.slice(2) : []
    let by = ','
    const sep = items.findIndex((n) => is(n, 'SEPARATOR'))
    if (sep >= 0) { by = textOf(items[sep + 1]!.text, this.from); items = items.slice(0, sep) }
    const at = items.findIndex((n) => is(n, 'ORDER'))
    if (at >= 0) { order = items.slice(at + 2); items = items.slice(0, at) }
    if (sep < 0 && this.from !== 'mysql') {
      const comma = items.findLastIndex((n) => sign(n, ','))
      if (comma >= 0) { if (items[comma + 1]?.kind !== 'string') return null; by = textOf(items[comma + 1]!.text, this.from); items = items.slice(0, comma) }
    }
    const distinct = is(items[0], 'DISTINCT')
    const value = this.value(distinct ? items.slice(1) : items)
    const sorted = order.length ? this.value(order) : ''
    const one = distinct ? 'DISTINCT ' : ''
    const inside = sorted ? ` ORDER BY ${sorted}` : ''
    if (distinct && (to === 'mssql' || to === 'sqlite')) this.notes.add(`${this.there} cannot leave out what comes twice in a list with a separator. Take the values from a query with DISTINCT first.`)
    const text = to === 'mysql' ? `GROUP_CONCAT(${one}${value}${inside} SEPARATOR ${this.text(by)})` : to === 'postgres' ? `STRING_AGG(${one}CAST(${value} AS text), ${this.text(by)}${inside})` : to === 'duckdb' ? `STRING_AGG(${one}${value}, ${this.text(by)}${inside})`
      : to === 'sqlite' ? `GROUP_CONCAT(${one}${value}, ${this.text(by)}${inside})` : to === 'mssql' ? `STRING_AGG(${one}CAST(${value} AS nvarchar(max)), ${this.text(by)})${sorted ? ` WITHIN GROUP (ORDER BY ${sorted})` : ''}` : `LISTAGG(${one}${value}, ${this.text(by)}) WITHIN GROUP (ORDER BY ${sorted || (distinct ? value : 'NULL')})`
    return { text, tail: true }
  }

  private position(text: string, what: string): string {
    const { to } = this
    if ((to === 'mysql' || to === 'mssql') && this.from !== 'mysql' && this.from !== 'mssql') this.notes.add(`${to === 'mysql' ? 'LOCATE' : 'CHARINDEX'} in ${this.there} does not tell capitals from small letters.`)
    if (to !== 'mysql' && to !== 'mssql' && (this.from === 'mysql' || this.from === 'mssql')) this.notes.add(`${to === 'postgres' || to === 'duckdb' ? 'STRPOS' : 'INSTR'} in ${this.there} tells capitals from small letters.`)
    return to === 'mysql' ? `LOCATE(${what}, ${text})` : to === 'mssql' ? `CHARINDEX(${what}, ${text})` : to === 'postgres' || to === 'duckdb' ? `STRPOS(${text}, ${what})` : `INSTR(${text}, ${what})`
  }
  private cut(value: string, places: string): string {
    if (this.to === 'sqlite') this.notes.add('TRUNC in SQLite only takes off everything after the point.')
    return this.to === 'mysql' ? `TRUNCATE(${value}, ${places})` : this.to === 'mssql' ? `ROUND(${value}, ${places}, 1)` : this.to === 'sqlite' || (this.to === 'duckdb' && places === '0') ? `TRUNC(${value})` : `TRUNC(${value}, ${places})`
  }
  private day(value: string): string { return this.to === 'mysql' || this.to === 'sqlite' ? `DATE(${value})` : this.to === 'oracle' ? `TRUNC(${value})` : `CAST(${value} AS date)` }
  private part(unit: Part, value: string): string {
    const { to } = this
    if (to === 'sqlite') return unit === 'QUARTER' ? `((CAST(STRFTIME('%m', ${value}) AS INTEGER) + 2) / 3)` : `CAST(STRFTIME('${{ YEAR: '%Y', MONTH: '%m', WEEK: '%W', DAY: '%d', HOUR: '%H', MINUTE: '%M', SECOND: '%S' }[unit]}', ${value}) AS INTEGER)`
    if (to === 'mssql') return /^(?:YEAR|MONTH|DAY)$/.test(unit) ? `${unit}(${value})` : `DATEPART(${unit.toLowerCase()}, ${value})`
    if (to === 'mysql') return `${unit}(${value})`
    if (to === 'oracle') return unit === 'QUARTER' ? `TO_NUMBER(TO_CHAR(${value}, 'Q'))` : /^(?:HOUR|MINUTE|SECOND)$/.test(unit) ? `EXTRACT(${unit} FROM CAST(${value} AS TIMESTAMP))` : `EXTRACT(${unit} FROM ${value})`
    return `EXTRACT(${unit} FROM ${value})`
  }
  /** The first moment of the month, the hour and so on. */
  private start(unit: Part, value: string): string {
    const { to } = this
    if (to === 'postgres' || to === 'duckdb') return `DATE_TRUNC('${unit.toLowerCase()}', ${value})`
    if (unit === 'DAY') return this.day(value)
    if (to === 'mssql') return `DATEADD(${unit.toLowerCase()}, DATEDIFF(${unit.toLowerCase()}, 0, ${value}), 0)`
    if (to === 'oracle') return `TRUNC(${value}, '${{ YEAR: 'YYYY', QUARTER: 'Q', MONTH: 'MM', WEEK: 'IW', HOUR: 'HH24', MINUTE: 'MI', SECOND: 'SS' }[unit]}')`
    if (unit === 'QUARTER') return to === 'mysql' ? `MAKEDATE(YEAR(${value}), 1) + INTERVAL QUARTER(${value}) - 1 QUARTER` : `DATE(${value}, 'start of month', '-' || ((CAST(STRFTIME('%m', ${value}) AS INTEGER) - 1) % 3) || ' months')`
    const my = to === 'mysql'
    const form = { YEAR: '%Y-01-01', MONTH: '%Y-%m-01', HOUR: '%Y-%m-%d %H:00:00', MINUTE: my ? '%Y-%m-%d %H:%i:00' : '%Y-%m-%d %H:%M:00', SECOND: my ? '%Y-%m-%d %H:%i:%s' : '%Y-%m-%d %H:%M:%S' }[unit as 'YEAR']
    return my ? `CAST(DATE_FORMAT(${value}, '${form}') AS ${unit === 'YEAR' || unit === 'MONTH' ? 'DATE' : 'DATETIME'})` : `STRFTIME('${form}', ${value})`
  }
  private days(late: string, early: string): string {
    return { mysql: `DATEDIFF(${late}, ${early})`, postgres: `(CAST(${late} AS date) - CAST(${early} AS date))`, mssql: `DATEDIFF(day, ${early}, ${late})`, oracle: `(TRUNC(${late}) - TRUNC(${early}))`, sqlite: `CAST(JULIANDAY(DATE(${late})) - JULIANDAY(DATE(${early})) AS INTEGER)`, duckdb: `DATE_DIFF('day', CAST(${early} AS date), CAST(${late} AS date))` }[this.to]
  }
  private add(value: string, count: string, unit: Part, less: boolean): string {
    const { to } = this
    const flat = /^-?\d+$/.test(count)
    const n = less ? (flat ? String(-Number(count)) : `-${count}`) : count
    const sum = (what: string): string => `${value} ${less ? '-' : '+'} ${what}`
    if (to === 'mssql') return `DATEADD(${unit.toLowerCase()}, ${n}, ${value})`
    if (to === 'mysql') return sum(`INTERVAL ${count} ${unit}`)
    if (to === 'sqlite') {
      const [times, name] = unit === 'QUARTER' ? [3, 'months'] : unit === 'WEEK' ? [7, 'days'] : [1, `${unit.toLowerCase()}s`]
      // A plain date stays one, as far as can be told from here.
      const [call, first] = /^DATE\((?!'now')/.test(value) || /^DATE\('now', 'localtime'\)$/.test(value) ? ['DATE', value] : ['DATETIME', value]
      // Without the last word, a month after 31 January is 3 March.
      const last = name === 'months' || name === 'years' ? ", 'floor'" : ''
      return flat ? `${call}(${first}, '${Number(n) * times >= 0 ? '+' : ''}${Number(n) * times} ${name}'${last})` : `${call}(${first}, (${n}${times > 1 ? ` * ${times}` : ''}) || ' ${name}'${last})`
    }
    if (to === 'oracle') {
      if (unit === 'YEAR' || unit === 'QUARTER' || unit === 'MONTH') { this.notes.add(MONTH_ENDS); const times = { YEAR: 12, QUARTER: 3, MONTH: 1 }[unit]; return `ADD_MONTHS(${value}, ${flat ? Number(n) * times : times > 1 ? `${n} * ${times}` : n})` }
      return sum(unit === 'WEEK' ? `NUMTODSINTERVAL(${count} * 7, 'DAY')` : `NUMTODSINTERVAL(${count}, '${unit}')`)
    }
    const [times, name] = unit === 'QUARTER' ? [3, 'month'] : [1, unit.toLowerCase()]
    if (flat) return sum(`INTERVAL '${Number(count) * times} ${name}${Math.abs(Number(count) * times) === 1 ? '' : 's'}'`)
    return sum(`${times > 1 ? `${count} * ${times}` : count} * INTERVAL '1 ${name}'`)
  }

  /** `INTERVAL 7 DAY`, `INTERVAL '7' DAY` or `INTERVAL '7 days'` */
  private interval(nodes: Node[], at: number): { count: string; unit: Part; end: number } | null {
    const next = nodes[at + 1]
    if (!next) return null
    if (next.kind === 'string') {
      const said = /^\s*([+-]?\d+)(?:\s+([a-z]+))?\s*$/i.exec(textOf(next.text, this.from))
      if (!said) return null
      const inside = said[2] ? partOf(said[2]) : null
      const outside = !inside && nodes[at + 2]?.kind === 'word' ? partOf(nodes[at + 2]!.text) : null
      return inside ? { count: said[1]!, unit: inside, end: at + 2 } : outside ? { count: said[1]!, unit: outside, end: at + 3 } : null
    }
    const end = this.after(nodes, at + 1)
    const unit = nodes[end]?.kind === 'word' ? partOf(nodes[end]!.text) : null
    return unit ? { count: this.tight(nodes.slice(at + 1, end)), unit, end: end + 1 } : null
  }
  /** `day + INTERVAL …` */
  private dates(nodes: Node[]): Node[] {
    const out = [...nodes]
    for (let i = 0; i < out.length; i++) {
      if (!is(out[i], 'INTERVAL') || !(sign(out[i - 1], '+') || sign(out[i - 1], '-'))) continue
      const by = this.interval(out, i)
      const start = this.before(out, i - 1)
      if (!by || start >= i - 1) { this.notes.add(`Check INTERVAL in ${this.there}. There is no rule for this one.`); continue }
      const gap = out[start]!.gap
      out.splice(start, by.end - start, done(this.add(this.value(out.slice(start, i - 1)), by.count, by.unit, sign(out[i - 1], '-')), gap))
      i = start
    }
    return out
  }

  private signs(nodes: Node[]): Node[] {
    const { from, to } = this
    const out = [...nodes]
    for (let i = 0; i < out.length; i++) {
      const n = out[i]!
      // The databases on one side find 'Pune' when somebody looks for 'pune'.
      const sided = (e: Dialect): boolean => e === 'mysql' || e === 'mssql'
      if (sided(from) !== sided(to) && (sign(n, '=') || sign(n, '==')) && [out[i - 1], out[i + 1]].some((x) => x?.kind === 'string' && /\p{L}/u.test(textOf(x.text, from)))) this.notes.add(sided(from) ? `= in ${this.there} tells capitals from small letters, and ${DIALECT_NAMES[from]} mostly does not.` : `= in ${this.there} mostly does not tell capitals from small letters.`)
      if (sign(n, '==')) out[i] = done('=', n.gap)
      else if (sign(n, '<=>') || (is(n, 'IS') && is(out[i + (is(out[i + 1], 'NOT') ? 2 : 1)], 'DISTINCT'))) {
        // Whether two values are the same, or both NULL.
        const words = sign(n, '<=>') ? 1 : is(out[i + 1], 'NOT') ? 4 : 3
        const differ = words === 3
        const start = this.before(out, i)
        const end = this.after(out, i + words)
        const gap = out[start]!.gap
        const [x, y] = [this.value(out.slice(start, i)), this.value(out.slice(i + words, end))]
        out.splice(start, end - start, done(to === 'oracle' ? `DECODE(${x}, ${y}, 1, 0) = ${differ ? 0 : 1}` : to === 'mysql' ? (differ ? `NOT (${x} <=> ${y})` : `${x} <=> ${y}`) : to === 'sqlite' ? `${x} IS ${differ ? 'NOT ' : ''}${y}` : `${x} IS ${differ ? '' : 'NOT '}DISTINCT FROM ${y}`, gap))
        i = start
      }
      else if (is(n, 'LIKE', 'ILIKE')) {
        const loose = is(n, 'ILIKE') || LOOSE.has(from)
        const what = out[i + 1]
        // Only MySQL and PostgreSQL take a backslash before % and _ without being told.
        const marked = (from === 'mysql' || from === 'postgres') && to !== 'mysql' && to !== 'postgres' && what?.kind === 'string' && /\\[%_\\]/.test(textOf(what.text, from)) && !is(out[i + 2], 'ESCAPE')
        if (marked) out.splice(i + 2, 0, done("ESCAPE '\\'", ' '))
        if (loose && (to === 'postgres' || to === 'duckdb')) out[i] = done('ILIKE', n.gap)
        else if (is(n, 'ILIKE') && to !== 'oracle') out[i] = done('LIKE', n.gap)
        else if (loose && to === 'oracle') {
          const negated = is(out[i - 1], 'NOT') ? 1 : 0
          const start = this.before(out, i - negated)
          const end = this.after(out, i + 1)
          const gap = out[start]!.gap
          out.splice(start, end - start, done(`UPPER(${this.value(out.slice(start, i - negated))}) ${negated ? 'NOT ' : ''}LIKE UPPER(${this.value(out.slice(i + 1, end))})`, gap))
          i = start
        } else if (!loose && LOOSE.has(to)) this.notes.add(`LIKE in ${this.there} does not tell capitals from small letters.`)
      } else if (is(n, 'REGEXP', 'RLIKE') || sign(n, '~') || sign(n, '~*')) {
        const wanted = sign(n, '~') ? 'exact' : 'loose'
        if (to === 'postgres') out[i] = done(wanted === 'loose' ? '~*' : '~', n.gap || ' ')
        else if (to === 'mysql') out[i] = done('REGEXP', n.gap || ' ')
        else this.notes.add(`Write the search with a pattern (${n.text}) by hand for ${this.there}.`)
      } else if (sign(n, '->') || sign(n, '->>') || sign(n, '@>') || sign(n, '#>')) this.notes.add(`Check how ${this.there} reads JSON. ${n.text} stays as it is.`)
      else if (is(n, 'MINUS') && to !== 'oracle') out[i] = done('EXCEPT', n.gap)
      else if (is(n, 'EXCEPT') && to === 'oracle') out[i] = done('MINUS', n.gap)
      else if (is(n, 'NULLS') && is(out[i + 1], 'FIRST', 'LAST') && (to === 'mysql' || to === 'mssql')) { this.notes.add(`${this.there} has no NULLS ${out[i + 1]!.text.toUpperCase()}. NULL comes first there, or last with DESC.`); out.splice(i--, 2) }
    }
    return out
  }

  /** The parts of a SELECT that stand in another place, or have another name. */
  private clauses(nodes: Node[]): Node[] {
    const { from, to } = this
    let out = [...nodes]
    if (is(out[0], 'WITH')) {
      const marked = is(out[1], 'RECURSIVE')
      if (marked && (to === 'mssql' || to === 'oracle')) out.splice(1, 1)
      else if (!marked && (from === 'mssql' || from === 'oracle') && to !== 'mssql' && to !== 'oracle') {
        const own = out.some((n, i) => is(n, 'AS') && out[i + 1]?.kind === 'group' && (() => { const name = (out[i - 1]!.kind === 'group' ? out[i - 2] : out[i - 1])?.text.toLowerCase(); return name !== undefined && show(out[i + 1]!.items).toLowerCase().split(/[^\p{L}\p{N}_]+/u).includes(name) })())
        if (own) out.splice(1, 0, done('RECURSIVE', ' '))
      }
    }
    if (is(out[0], 'CREATE', 'ALTER', 'DROP')) this.notes.add('Only queries and changes of rows are translated. To take tables along, use Move to another database.')
    for (let i = 0; i < out.length; i++) {
      if (is(out[i], 'ON') && is(out[i + 1], 'DUPLICATE', 'CONFLICT') || is(out[i], 'MERGE')) this.notes.add(`Adding or changing rows in one statement is written another way in ${this.there}. Do that part by hand.`)
      if (is(out[i], 'RETURNING', 'OUTPUT')) this.notes.add(`Check ${out[i]!.text.toUpperCase()} in ${this.there}.`)
      if (is(out[i], 'ROWNUM')) this.notes.add('Put LIMIT at the end in place of ROWNUM.')
    }
    if (!out.some((n) => is(n, 'SELECT', 'UPDATE', 'DELETE'))) return out

    // How many rows.
    let count: Node[] | null = null
    let skip: Node[] | null = null
    const top = out.findIndex((n, i) => is(n, 'TOP') && (is(out[i - 1], 'SELECT', 'DISTINCT', 'ALL')))
    if (from === 'mssql' && top > 0 && out[top + 1]) {
      if (is(out[top + 2], 'PERCENT', 'WITH')) this.notes.add(`TOP with ${out[top + 2]!.text.toUpperCase()} has to be written by hand.`)
      count = out[top + 1]!.kind === 'group' ? out[top + 1]!.items : [out[top + 1]!]
      out.splice(top, 2)
    }
    const limit = out.findLastIndex((n) => is(n, 'LIMIT'))
    const offset = out.findLastIndex((n, i) => is(n, 'OFFSET') && i > 0)
    const fetch = out.findLastIndex((n, i) => is(n, 'FETCH') && is(out[i + 1], 'FIRST', 'NEXT'))
    const cuts: [number, number][] = []
    if (limit > 0) {
      const end = this.after(out, limit + 1)
      count = out.slice(limit + 1, end)
      if (sign(out[end], ',')) { skip = count; const last = this.after(out, end + 1); count = out.slice(end + 1, last); cuts.push([limit, last]) } else cuts.push([limit, end])
    }
    if (offset > 0) { let end = this.after(out, offset + 1); skip = out.slice(offset + 1, end); if (is(out[end], 'ROW', 'ROWS')) end++; cuts.push([offset, end]) }
    if (fetch > 0) { let end = this.after(out, fetch + 2); count = out.slice(fetch + 2, end); if (is(out[end], 'ROW', 'ROWS')) end++; if (is(out[end], 'ONLY')) end++; else this.notes.add('FETCH … WITH TIES has to be written by hand.'); cuts.push([fetch, end]) }
    let at = out.findLastIndex((n) => n.kind !== 'done' || n.text !== '') + 1
    let gap = '\n'
    if (cuts.length) {
      const first = Math.min(...cuts.map(([s]) => s))
      gap = out[first]!.gap || ' '
      at = first
      for (const [s, e] of cuts.sort((x, y) => y[0] - x[0])) out.splice(s, e - s)
    } else if (sign(out[at - 1], ';')) at--
    const [n, m] = [count && plain(count), skip && plain(skip)]
    if (n !== null || m !== null) {
      const sets = out.some((x) => is(x, ...SETS))
      const select = out.findIndex((x) => is(x, 'SELECT'))
      if (select < 0) this.notes.add(`Check how many rows this changes. ${this.there} may not take a limit here.`)
      if (to === 'mssql' && m === null && !sets && select >= 0) out.splice(is(out[select + 1], 'DISTINCT', 'ALL') ? select + 2 : select + 1, 0, done(`TOP (${n})`, ' '))
      else if (to === 'mssql' || to === 'oracle') {
        const sorted = out.some((x, i) => is(x, 'ORDER') && is(out[i + 1], 'BY'))
        if (to === 'mssql' && !sorted && sets) this.notes.add('SQL Server needs an ORDER BY here before it can take only some rows.')
        const order = to === 'mssql' && !sorted && !sets ? 'ORDER BY (SELECT NULL) ' : ''
        const skipped = m !== null || to === 'mssql' ? `OFFSET ${m ?? 0} ROWS` : ''
        out.splice(at, 0, done(`${order}${[skipped, n === null ? '' : `FETCH ${skipped ? 'NEXT' : 'FIRST'} ${n} ROWS ONLY`].filter(Boolean).join(' ')}`, gap))
      } else out.splice(at, 0, done(`LIMIT ${n ?? (to === 'mysql' ? '18446744073709551615' : to === 'sqlite' ? '-1' : 'ALL')}${m === null ? '' : ` OFFSET ${m}`}`, gap))
    }

    if (to === 'mysql') {
      const by = out.findIndex((x, i) => is(x, 'GROUP') && is(out[i + 1], 'BY'))
      const [select, table] = [out.findIndex((x) => is(x, 'SELECT')), out.findIndex((x) => is(x, 'FROM'))]
      const last = by < 0 ? -1 : out.findIndex((x, i) => i > by && (is(x, 'HAVING', 'ORDER', 'LIMIT', ...SETS) || sign(x, ';')))
      const grouped = by < 0 ? [] : listed(out.slice(by + 2, last < 0 ? undefined : last)).filter((g) => g.includes('('))
      const shown = select < 0 || table < 0 ? [] : listed(out.slice(select + 1, table))
      if (grouped.some((g) => shown.some((x) => x !== g && x.replace(/\sAS\s\S+$/i, '').trim() !== g && x.includes(g)))) this.notes.add('MySQL wants each value in SELECT to be in GROUP BY just as it is written. Group by the whole of it.')
    }

    // Oracle asks for a table, and gives one with one row.
    out = out.filter((x, i) => to === 'oracle' || to === 'mysql' || !((is(x, 'FROM') && is(out[i + 1], 'DUAL')) || (is(x, 'DUAL') && is(out[i - 1], 'FROM'))))
    if (to === 'oracle' && is(out[0], 'SELECT') && !out.some((x) => is(x, 'FROM'))) out.splice(sign(out.at(-1), ';') ? -1 : out.length, 0, done('FROM dual', ' '))
    if (to === 'oracle') {
      let inFrom = false
      out = out.filter((x, i) => {
        if (is(x, 'FROM', 'JOIN')) inFrom = true
        else if (is(x, 'WHERE', 'ON', 'USING', 'GROUP', 'ORDER', 'HAVING', 'SELECT', 'SET', 'FETCH', ...SETS)) inFrom = false
        return !(inFrom && is(x, 'AS') && i > 0)
      })
    }
    return out
  }
}

/** Every statement of a script, written for another database. What could not be carried over is in the notes. */
export function translate(sql: string, from: Dialect, to: Dialect): Translation {
  if (from === to) return { sql, notes: [] }
  const work = new Translator(from, to)
  let text = ''
  let last = 0
  for (const s of splitStatements(sql, from)) {
    text += sql.slice(last, s.start) + show(work.level(read(sql.slice(s.start, s.end), from)))
    last = s.end
  }
  text += sql.slice(last)
  const mixed = to === 'postgres' && [...new Set(tokenize(sql, from).filter((t) => t.kind === 'word' && /[a-z][A-Z]/.test(t.text)).map((t) => t.text))]
  if (mixed && mixed.length) work.notes.add(`PostgreSQL reads names without quotes in small letters. If a name was made with capitals, put it in quotes: ${mixed.slice(0, 5).join(', ')}.`)
  return { sql: text, notes: [...work.notes] }
}
