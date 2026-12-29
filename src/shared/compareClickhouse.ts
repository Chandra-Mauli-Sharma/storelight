/** Reads how ClickHouse writes its tables, finds how two databases differ, and writes the SQL that makes the second like the first. */
import type { SchemaShape, TableDiff, TableShape } from './compare'
import { quoteIdent, tokenize, type Token } from './sql'

const q = (name: string): string => quoteIdent(name, 'clickhouse')
const nameOf = (t: Token): string => (t.kind === 'ident' ? t.text.slice(1, -1).replace(/\\(.)|``|""/gs, (all, e: string | undefined) => e ?? all[0]!) : t.text)

/** Takes the database out of a statement wherever it stands before something of its own, so that it can be made in another one. */
export function withoutDatabase(sql: string, database: string, own: Set<string>): string {
  const tokens = tokenize(sql, 'clickhouse')
  let out = ''
  let at = 0
  tokens.forEach((t, i) => {
    const [dot, next] = [tokens[i + 1], tokens[i + 2]]
    if ((t.kind !== 'ident' && t.kind !== 'word') || nameOf(t) !== database || dot?.text !== '.' || !next || !own.has(nameOf(next)) || tokens[i - 1]?.text === '.') return
    out += sql.slice(at, t.start)
    at = dot.end
  })
  return out + sql.slice(at)
}
/** The names of the same database that a statement uses. Only works before `withoutDatabase`. */
export function usedIn(sql: string, database: string, own: Set<string>): string[] {
  const tokens = tokenize(sql, 'clickhouse')
  return tokens.flatMap((t, i) => {
    const next = tokens[i + 2]
    return (t.kind === 'ident' || t.kind === 'word') && nameOf(t) === database && tokens[i + 1]?.text === '.' && next && own.has(nameOf(next)) ? [nameOf(next)] : []
  })
}

const AFTER = ['ENGINE', 'PARTITION BY', 'PRIMARY KEY', 'ORDER BY', 'SAMPLE BY', 'TTL', 'SETTINGS', 'COMMENT'] as const
/** Cuts CREATE TABLE into columns, indexes and what comes after them. */
export function parseClickhouseTable(name: string, create: string): TableShape {
  const tokens = tokenize(create, 'clickhouse')
  const open = tokens.findIndex((t) => t.text === '(')
  const base = tokens[open]?.depth ?? 0
  let close = open + 1
  for (let depth = 1; open >= 0 && close < tokens.length; close++) {
    if (tokens[close]!.text === '(') depth++
    else if (tokens[close]!.text === ')' && --depth === 0) break
  }
  const inside: Token[][] = [[]]
  let depth = 0
  for (const t of open < 0 ? [] : tokens.slice(open + 1, close)) {
    if (t.text === ',' && depth === 0) { inside.push([]); continue }
    if (t.text === '(') depth++
    if (t.text === ')') depth--
    inside.at(-1)!.push(t)
  }
  const table: TableShape = { name, columns: [], parts: [], options: create, partition: '', click: {} }
  for (const part of inside) {
    const [first, second] = part
    if (!first) continue
    const text = create.slice(first.start, part.at(-1)!.end)
    if (first.kind !== 'ident' && second && /^(?:INDEX|PROJECTION|CONSTRAINT)$/.test(first.text)) table.parts.push({ kind: first.text === 'INDEX' ? 'index' : 'constraint', name: nameOf(second), sql: text, options: first.text })
    else if (first.kind !== 'ident' && /^PRIMARY$/.test(first.text)) table.click!['PRIMARY KEY'] = text.replace(/^PRIMARY KEY\s*/, '')
    else table.columns.push({ name: nameOf(first), sql: create.slice(second?.start ?? first.end, part.at(-1)!.end) })
  }
  const rest = tokens.slice(open < 0 ? 0 : close + 1)
  const found: { word: string; from: number; at: number }[] = []
  rest.forEach((t, i) => {
    if (t.depth !== base) return
    const two = `${t.text} ${rest[i + 1]?.text ?? ''}`
    const word = AFTER.find((w) => w === t.text || w === two)
    // Each comes once, and in this order, so a word inside an expression is not mistaken for one.
    if (word && AFTER.indexOf(word) > (found.length ? AFTER.indexOf(found.at(-1)!.word as never) : -1)) found.push({ word, at: t.start, from: word.includes(' ') ? rest[i + 1]!.end : t.end })
  })
  found.forEach((f, i) => { table.click![f.word] = create.slice(f.from, found[i + 1]?.at ?? create.length).replace(/^\s*=\s*/, '').trim() })
  return table
}

/** Things that can be read in another place, but not with other words. */
const same = (a: string | undefined, b: string | undefined): boolean => (a ?? '') === (b ?? '')

export function clickhouseDiff(source: SchemaShape, target: SchemaShape): TableDiff[] {
  const out: TableDiff[] = []
  const add = (d: Pick<TableDiff, 'name' | 'status'> & Partial<TableDiff>): void => void out.push({ kind: 'table', notes: [], loses: false, first: [], main: [], last: [], ...d })
  for (const want of source.tables) {
    const have = target.tables.find((t) => t.name === want.name)
    const table = q(want.name)
    if (!have) { add({ name: want.name, status: 'missing', main: [want.options] }); continue }
    const notes: string[] = []
    const main: string[] = []
    const first: string[] = []
    const last: string[] = []
    let loses = false
    const alter = (what: string): string => `ALTER TABLE ${table} ${what}`
    for (const c of have.columns) if (!want.columns.some((w) => w.name === c.name)) { notes.push(`Column ${c.name} is extra`); main.push(alter(`DROP COLUMN ${q(c.name)}`)); loses = true }
    want.columns.forEach((c, i) => {
      const old = have.columns.find((h) => h.name === c.name)
      const place = i ? ` AFTER ${q(want.columns[i - 1]!.name)}` : ' FIRST'
      if (!old) { notes.push(`Column ${c.name} is missing`); main.push(alter(`ADD COLUMN ${q(c.name)} ${c.sql}${place}`)); return }
      if (old.sql === c.sql) return
      notes.push(`Column ${c.name} is ${old.sql}, not ${c.sql}`)
      // What is only on the old one stays unless it is taken away.
      const has = (sql: string, word: string): boolean => new RegExp(` ${word}\\b`).test(sql.replace(/'(?:[^'\\]|\\.)*'/g, "''"))
      for (const word of ['DEFAULT', 'MATERIALIZED', 'ALIAS', 'CODEC', 'TTL', 'COMMENT']) if (has(old.sql, word) && !has(c.sql, word) && !(word.length > 4 && word !== 'CODEC' && word !== 'COMMENT' && ['DEFAULT', 'MATERIALIZED', 'ALIAS'].some((w) => has(c.sql, w)))) main.push(alter(`MODIFY COLUMN ${q(c.name)} REMOVE ${word}`))
      main.push(alter(`MODIFY COLUMN ${q(c.name)} ${c.sql}`))
    })
    const drop = (p: { name: string; options?: string }): void => void first.push(alter(`DROP ${p.options} ${q(p.name)}`))
    for (const p of want.parts) {
      const old = have.parts.find((h) => h.name === p.name && h.options === p.options)
      if (old?.sql === p.sql) continue
      const what = p.options!.toLowerCase().replace(/^./, (x) => x.toUpperCase())
      notes.push(`${what} ${p.name} ${old ? 'differs' : 'is missing'}`)
      if (old) drop(old)
      last.push(alter(`ADD ${p.sql}`))
      // Without this, only rows that come later have it.
      if (p.options !== 'CONSTRAINT') last.push(alter(`MATERIALIZE ${p.options} ${q(p.name)}`))
    }
    for (const p of have.parts) if (!want.parts.some((w) => w.name === p.name && w.options === p.options)) { notes.push(`${p.options!.toLowerCase().replace(/^./, (x) => x.toUpperCase())} ${p.name} is extra`); drop(p) }
    const [now, then] = [have.click!, want.click!]
    if (!same(now['TTL'], then['TTL'])) { notes.push(`TTL is ${now['TTL'] || 'not set'}, not ${then['TTL'] || 'set'}`); main.push(alter(then['TTL'] ? `MODIFY TTL ${then['TTL']}` : 'REMOVE TTL')); loses ||= Boolean(then['TTL']) }
    if (!same(now['COMMENT'], then['COMMENT'])) { notes.push('The comment differs'); main.push(alter(`MODIFY COMMENT ${then['COMMENT'] || "''"}`)) }
    for (const [word, what] of [['ENGINE', 'engine'], ['PARTITION BY', 'partitions'], ['ORDER BY', 'sorting key'], ['PRIMARY KEY', 'primary key'], ['SAMPLE BY', 'sampling key'], ['SETTINGS', 'settings']] as const) {
      if (!same(now[word], then[word])) notes.push(`Its ${what}: ${now[word] || 'none'}, not ${then[word] || 'none'}, which is left for you`)
    }
    if (notes.length) add({ name: want.name, status: 'different', notes, loses, first, main, last })
  }
  for (const have of target.tables) if (!source.tables.some((t) => t.name === have.name)) add({ name: have.name, status: 'extra', loses: true, main: [`DROP TABLE ${q(have.name)}`] })

  const [wanted, views] = [source.code ?? [], target.code ?? []]
  for (const v of wanted) {
    const have = views.find((x) => x.name === v.name)
    const sql = v.parts![0]!
    if (have?.parts![0] === sql) continue
    const keeps = have?.kind === 'materialized view' && have.form === 'own'
    add({
      name: v.name, kind: v.kind, status: have ? 'different' : 'missing', loses: keeps, notes: keeps ? ['It is made again, and starts without the rows that it holds now'] : [],
      first: have ? [`DROP TABLE ${q(v.name)}`] : [], last: [sql],
    })
  }
  for (const v of views) if (!wanted.some((w) => w.name === v.name)) add({ name: v.name, kind: v.kind, status: 'extra', loses: true, first: [`DROP TABLE ${q(v.name)}`] })
  return out
}
