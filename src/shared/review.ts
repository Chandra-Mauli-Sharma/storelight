/**
 * Looks over a query before it runs, for mistakes that a server does not complain about.
 *
 * Like the check of names, it says nothing when it is not sure.
 */
import { bare, same, type Catalog } from './entities'
import { means, read, type Source } from './names'
import { judge, splitStatements, type Token } from './sql'
import { isSql, type Engine, type TableDetail } from './types'

export interface Finding {
  /** The part of the script that it is about. */
  from: number
  to: number
  /** `wrong` most likely gives another answer than was meant, `slow` reads more than it needs to, and `note` is good to know. */
  level: 'wrong' | 'slow' | 'note'
  title: string
  why: string
  /** What to put in place of a part. */
  fix?: { name: string; from: number; to: number; text: string }
}

type Clause = '' | 'select' | 'from' | 'where' | 'on' | 'having' | 'group' | 'order' | 'set' | 'values' | 'limit'
const CLAUSES: Record<string, Clause> = { select: 'select', from: 'from', join: 'from', where: 'where', on: 'on', having: 'having', group: 'group', order: 'order', set: 'set', values: 'values', limit: 'limit', offset: 'limit', fetch: 'limit', union: '', except: '', intersect: '', returning: 'select', using: 'from' }
interface Place { clause: Clause; /** The brackets around it. */ group: number; /** The query it belongs to. */ query: number }

const word = (t: Token | undefined): string => (t?.kind === 'word' ? t.text.toLowerCase() : '')
const isName = (t: Token | undefined): t is Token => t?.kind === 'ident' || (t?.kind === 'word' && !/^[\d@$#]/.test(t.text))
const isNumber = (t: Token | undefined): boolean => t?.kind === 'symbol' && /^\d/.test(t.text)
const COMPARES = /^[=<>!]$/
const CONDITION = new Set<Clause>(['where', 'on', 'having'])
/** Work on a column that hides it from an ordinary index. */
const HIDES = new Set(['year', 'month', 'day', 'hour', 'date', 'date_trunc', 'trunc', 'date_format', 'to_char', 'to_date', 'datepart', 'convert', 'cast', 'lower', 'upper', 'trim', 'ltrim', 'rtrim', 'substring', 'substr', 'left', 'right', 'strftime', 'ifnull', 'isnull', 'coalesce', 'nvl', 'unix_timestamp', 'concat', 'length', 'replace', 'abs', 'round'])
const AGGREGATES = new Set(['count', 'sum', 'avg', 'min', 'max', 'string_agg', 'group_concat', 'array_agg', 'listagg'])

/** Where every word stands. */
function places(tokens: Token[]): Place[] {
  const out: Place[] = []
  let count = 0
  const stack: Place[] = [{ clause: '', group: 0, query: 0 }]
  tokens.forEach((t, i) => {
    let now = stack.at(-1)!
    const w = word(t)
    // A date, the end of a value (CASE … END) and SET NULL change nothing here. UPDATE … ON DUPLICATE KEY does.
    if (w in CLAUSES && !(w === 'from' && word(tokens[i - 1]) === 'distinct') && tokens[i - 1]?.text !== '.') { now = { ...now, clause: CLAUSES[w]!, ...(['union', 'except', 'intersect'].includes(w) ? { query: ++count } : {}) }; stack[stack.length - 1] = now }
    if (t.text === ')' && stack.length > 1) { stack.pop(); now = stack.at(-1)! }
    out.push(now)
    if (t.text === '(') {
      const asks = ['select', 'with', 'values', 'from'].includes(word(tokens[i + 1]))
      count++
      stack.push(asks ? { clause: '', group: count, query: count } : { clause: now.clause, group: count, query: now.query })
    }
  })
  return out
}

interface Compared { at: number; owner: string | null; name: Token; /** The place of what comes after the name. */ next: number }
/** The columns that stand before a comparison in a condition, such as o.id in WHERE o.id = 1. */
function compared(tokens: Token[], at: Place[]): Compared[] {
  const out: Compared[] = []
  tokens.forEach((t, i) => {
    if (!CONDITION.has(at[i]!.clause) || !isName(t)) return
    const next = tokens[i + 1]
    if (!next || !(COMPARES.test(next.text) || ['like', 'ilike', 'in', 'between', 'is', 'not'].includes(word(next)))) return
    const owned = tokens[i - 1]?.text === '.' && isName(tokens[i - 2])
    const before = tokens[owned ? i - 3 : i - 1]
    if (!before || !(before.text === '(' || ['where', 'and', 'or', 'on', 'having', 'not'].includes(word(before)))) return
    out.push({ at: i, owner: owned ? bare(tokens[i - 2]!.text) : null, name: t, next: i + 1 })
  })
  return out
}
/** The table that a column belongs to, when that is certain. */
function ownerOf(c: Compared, sources: Source[], open: boolean, engine: Engine): { source: Source; column: { name: string; type?: string } } | null {
  const fits = (c.owner === null ? sources : sources.filter((s) => same(s.as, c.owner!))).filter((s) => s.table)
  const found = fits.flatMap((source) => source.table!.columns.filter((column) => means(c.name, column.name, engine)).map((column) => ({ source, column })))
  return found.length === 1 && (c.owner !== null || (!open && fits.length === sources.length)) ? found[0]! : null
}

export function reviewSql(sql: string, engine: Engine, catalog: Catalog): Finding[] {
  if (!isSql(engine) || sql.length > 100_000) return []
  const out: Finding[] = []
  for (const s of splitStatements(sql, engine)) {
    const { effect, dangers } = judge(s.sql, engine)
    if (effect !== 'read' && effect !== 'write') continue
    const { tokens, sources, open } = read(s.sql, s.start, engine, catalog)
    const at = places(tokens)
    const add = (level: Finding['level'], first: Token, last: Token, title: string, why: string, fix?: { name: string; from: number; to: number; text: string }): void => { out.push({ from: first.start, to: last.end, level, title, why, ...(fix ? { fix } : {}) }) }
    const verb = word(tokens[0])
    if (['explain', 'describe', 'show', 'pragma'].includes(verb)) continue

    const every = dangers.find((d) => /every row/.test(d))
    if (every) add('wrong', tokens[0]!, tokens[0]!, 'There is no WHERE', every)

    // The AND of BETWEEN joins no conditions.
    const joins = new Set<number>()
    const between = new Map<number, number>()
    tokens.forEach((t, i) => {
      const { group } = at[i]!
      if (word(t) === 'between') between.set(group, i)
      else if (word(t) === 'and') { if (!between.delete(group)) joins.add(i) } else if (word(t) === 'or') joins.add(i)
    })

    tokens.forEach((t, i) => {
      const place = at[i]!
      const next = tokens[i + 1]
      const w = word(t)
      if (CONDITION.has(place.clause) && w === 'null' && COMPARES.test(tokens[i - 1]?.text ?? '')) {
        let first = i - 1
        while (COMPARES.test(tokens[first - 1]?.text ?? '')) first--
        const operator = tokens.slice(first, i).map((x) => x.text).join('')
        if (['=', '!=', '<>'].includes(operator)) {
          const text = operator === '=' ? 'IS NULL' : 'IS NOT NULL'
          add('wrong', tokens[first]!, t, `Nothing is ever ${operator} NULL`, `A comparison with NULL is never true, so this finds no rows. ${text} is what looks for ${operator === '=' ? 'an empty value' : 'a value'}.`, { name: `Change to ${text}`, from: tokens[first]!.start, to: t.end, text: /\s/.test(sql[tokens[first]!.start - 1] ?? ' ') ? text : ` ${text}` })
        }
      }
      // UPDATE t SET a = 1 AND b = 2 puts the answer of a comparison into a.
      if (verb === 'update' && place.clause === 'set' && place.group === at[0]!.group && w === 'and' && joins.has(i) && isName(next) && tokens[i + 2]?.text === '=' && !tokens.slice(0, i).some((x) => word(x) === 'case'))
        add('wrong', t, t, 'AND does not separate the new values', `This puts the answer of a comparison, true or false, into one column and leaves ${bare(next.text)} as it is. A comma sets both.`, { name: 'Change to a comma', from: tokens[i - 1]!.end, to: t.end, text: ',' })
      if (CONDITION.has(place.clause) && w === 'or' && next && (next.kind === 'string' || isNumber(next)) && (!tokens[i + 2] || tokens[i + 2]!.text === ')' || ['and', 'or', 'group', 'order', 'limit'].includes(word(tokens[i + 2]))))
        add('wrong', t, next, 'This value is not compared with anything', `What stands after OR is a condition of its own. Use IN to allow several values, such as status IN ('new', ${next.text}).`)
      if (CONDITION.has(place.clause) && w === 'not' && word(next) === 'in' && tokens[i + 2]?.text === '(' && word(tokens[i + 3]) === 'select') {
        const inner = at[i + 3]!.query
        const guarded = tokens.some((x, k) => at[k]!.query === inner && word(x) === 'not' && word(tokens[k + 1]) === 'null')
        if (!guarded) add('note', t, tokens[i + 3]!, 'NOT IN finds nothing when the list holds a NULL', 'One empty value in what the inner query returns is enough. NOT EXISTS does not have this problem, and neither does an inner query that leaves empty values out.')
      }
      if (CONDITION.has(place.clause) && ['like', 'ilike'].includes(w) && next?.kind === 'string' && /^\w?'[%]/.test(next.text) && next.text.length > 3)
        add('slow', t, next, 'The text can start with anything', 'An ordinary index finds values by how they begin, so the server has to look at every row. For a large table, look at full text search.')
      if (CONDITION.has(place.clause) && HIDES.has(w) && next?.text === '(' && ['where', 'and', 'or', 'on', '('].includes(word(tokens[i - 1]) || tokens[i - 1]?.text || '')) {
        const end = tokens.findIndex((x, k) => k > i + 1 && x.text === ')' && x.depth === next.depth)
        const inner = end < 0 ? [] : tokens.slice(i + 2, end)
        const column = inner.findLast((x, k) => isName(x) && inner[k + 1]?.text !== '(' && sources.some((q) => q.table?.columns.some((c) => means(x, c.name, engine))))
        if (column && (COMPARES.test(tokens[end + 1]?.text ?? '') || ['in', 'like', 'between'].includes(word(tokens[end + 1])))) add('slow', t, tokens[end]!, `${bare(column.text)} is hidden inside ${t.text}()`, `The server works this out for every row, and an ordinary index on ${bare(column.text)} is of no use. Compare the column itself if you can${/^(?:year|month|date|date_trunc|trunc|date_format|to_char|strftime)$/.test(w) ? `, such as ${bare(column.text)} >= the first day AND ${bare(column.text)} < the day after the last` : ''}.`)
      }
      if (w === 'union' && word(next) !== 'all' && word(next) !== 'distinct' && place.query !== undefined)
        add('note', t, t, 'UNION takes out rows that are the same', 'That also costs time. UNION ALL keeps every row and is faster, when there can be no doubles or they should stay.')
    })

    // AND and OR side by side, without brackets to say what belongs together.
    const mixed = new Map<string, { and?: number; or?: number }>()
    for (const i of joins) {
      const { clause, group } = at[i]!
      if (!CONDITION.has(clause)) continue
      const key = `${clause}/${group}/${at[i]!.query}`
      const seen = mixed.get(key) ?? {}
      mixed.set(key, { ...seen, [word(tokens[i])]: seen[word(tokens[i]) as 'and'] ?? i })
    }
    for (const { and, or } of mixed.values()) if (and !== undefined && or !== undefined) add('note', tokens[Math.max(and, or)]!, tokens[Math.max(and, or)]!, 'AND goes before OR', 'Without brackets, a AND b OR c means (a AND b) OR c. Put brackets around the part with OR if you meant the other.')

    const conditions = compared(tokens, at)
    /** Which of the tables a LEFT JOIN brings in. */
    const optional = sources.filter((q) => {
      let i = tokens.findIndex((t) => t.start === q.from) - 1
      if (word(tokens[i]) !== 'join') return false
      i--
      if (word(tokens[i]) === 'outer') i--
      return word(tokens[i]) === 'left'
    })
    const queryOf = (q: Source): number => at[tokens.findIndex((t) => t.start === q.from)]?.query ?? -1
    for (const c of conditions) {
      const place = at[c.at]!
      const following = tokens[c.next]!
      const value = tokens[c.next + (COMPARES.test(tokens[c.next + 1]?.text ?? '') ? 2 : 1)]
      const joined = c.owner !== null && place.clause === 'where' ? optional.find((q) => same(q.as, c.owner!) && queryOf(q) === place.query) : undefined
      if (joined && word(following) !== 'is' && word(following) !== 'not' && word(value) !== 'null' && word(tokens[c.at - 3]) !== 'not') {
        const top = tokens.findIndex((t, k) => word(t) === 'where' && at[k]!.query === place.query)
        // Only when the condition has to hold by itself. OR lets other rows through.
        if (at[top]!.group === place.group && ![...joins].some((k) => word(tokens[k]) === 'or' && at[k]!.group === place.group && at[k]!.clause === 'where'))
          add('wrong', tokens[c.at - 2]!, c.name, 'This undoes the LEFT JOIN', `Rows without a match in ${joined.path.at(-1)} have no ${bare(c.name.text)}, so WHERE leaves them out, as an INNER JOIN would. Move the condition behind ON to keep them.`)
      }
      const owner = ownerOf(c, sources, open, engine)
      const type = owner?.column.type ?? ''
      if (/^(?:timestamp|datetime|smalldatetime)/i.test(type)) {
        const end = word(following) === 'between' ? tokens.findIndex((t, k) => k > c.next && word(t) === 'and' && at[k]!.group === place.group) + 1 : following.text === '<' && tokens[c.next + 1]?.text === '=' ? c.next + 2 : 0
        const day = tokens[end]?.kind === 'string' ? /^'(\d{4})-(\d\d)-(\d\d)'$/.exec(tokens[end]!.text) : null
        if (day && end > 0) {
          const after = new Date(Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]) + 1)).toISOString().slice(0, 10)
          add('wrong', tokens[end]!, tokens[end]!, 'This leaves out most of the last day', `${owner!.column.name} has a time, and a date without one means midnight. ${owner!.column.name} < '${after}' takes the whole day.`,
            word(following) === 'between' ? undefined : { name: `Change to < '${after}'`, from: following.start, to: tokens[end]!.end, text: `< '${after}'` })
        }
      }
      if (['mysql', 'mssql', 'oracle'].includes(engine) && /^(?:var|n|nvar)?char|^(?:tiny|medium|long)?text|^varchar2|^nvarchar2/i.test(type) && COMPARES.test(following.text) && isNumber(value))
        add('wrong', c.name, value!, `${owner!.column.name} is text`, `Compared with a number, every value is turned into a number first. That is slow, ${engine === 'mysql' ? 'and text such as 12abc counts as 12' : 'and fails when one of them is no number'}.`, { name: `Change to '${value!.text}'`, from: value!.start, to: value!.end, text: `'${value!.text}'` })
    }

    if (!open) {
      for (const query of new Set(sources.map(queryOf))) {
        const mine = sources.filter((q) => queryOf(q) === query)
        if (mine.length < 2 || tokens.some((t, k) => at[k]!.query === query && ['where', 'natural', 'cross', 'on', 'using', 'lateral', 'array', 'set', 'prewhere', 'qualify'].includes(word(t)))) continue
        const last = mine.at(-1)!
        const token = tokens.find((t) => t.start === last.from)!
        add('wrong', token, last.token, `Nothing says how ${last.path.at(-1)} belongs to ${mine[0]!.path.at(-1)}`, 'Every row of one is put together with every row of the other. Write JOIN … ON, or CROSS JOIN if that is what you want.')
      }
    }

    const outer = (k: number): boolean => at[k]!.query === 0 && at[k]!.group === 0
    const limit = tokens.findIndex((t, k) => outer(k) && (word(t) === 'limit' || (word(t) === 'top' && word(tokens[k - 1]) === 'select')))
    if (verb === 'select' && limit >= 0 && !tokens.some((t, k) => outer(k) && ['order', 'group'].includes(word(t))) && !tokens.some((t, k) => at[k]!.clause === 'select' && AGGREGATES.has(word(t)) && tokens[k + 1]?.text === '('))
      add('note', tokens[limit]!, tokens[limit]!, 'Which rows come first can change', 'Without ORDER BY the server may return any of them, and others the next time.')
  }
  return out.toSorted((a, b) => a.from - b.from)
}

/** Below this, reading a whole table takes no time. */
const LARGE = 5000
/** Tables that a query reads from start to end, because no index begins with a column that it compares. */
export function withoutIndex(sql: string, engine: Engine, catalog: Catalog, tables: { detail: TableDetail; rows: number | null }[]): Finding[] {
  const out: Finding[] = []
  for (const s of splitStatements(sql, engine)) {
    const { tokens, sources, open } = read(s.sql, s.start, engine, catalog)
    const at = places(tokens)
    const conditions = compared(tokens, at).flatMap((c) => { const o = ownerOf(c, sources, open, engine); return o ? [{ ...c, ...o }] : [] })
    // The other side of a join: ON o.customer_id = c.id.
    const others = tokens.flatMap((t, i) => {
      if (!CONDITION.has(at[i]!.clause) || !isName(t)) return []
      const start = tokens[i - 1]?.text === '.' ? i - 3 : i - 1
      if (!COMPARES.test(tokens[start]?.text ?? '')) return []
      const o = ownerOf({ at: i, owner: start === i - 3 ? bare(tokens[i - 2]!.text) : null, name: t, next: i + 1 }, sources, open, engine)
      return o ? [{ name: t, ...o }] : []
    })
    for (const source of sources) {
      const about = tables.find((t) => source.table && t.detail.name === source.table.name && t.detail.schema === source.table.schema)
      if (!about || about.rows === null || about.rows < LARGE) continue
      const names = [...new Set([...conditions, ...others].filter((c) => c.source === source).map((c) => c.column.name))]
      const filters = conditions.filter((c) => c.source === source)
      if (!filters.length) continue
      const leading = new Set([...about.detail.indexes.map((i) => i.columns[0]), about.detail.rowKey[0]])
      if (names.some((n) => leading.has(n))) continue
      const first = filters[0]!
      out.push({ from: first.name.start, to: first.name.end, level: 'slow', title: `No index of ${about.detail.name} helps here`, why: `The server reads all of its ${about.rows.toLocaleString('en-US')} rows or so, because no index begins with ${names.join(' or ')}.` })
    }
  }
  return out
}
