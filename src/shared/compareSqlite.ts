/** Compares two SQLite files. SQLite keeps the statement that made each thing, and can change little about a table without making it again. */
import type { ColumnShape, PartShape, SchemaShape, TableDiff, TableShape } from './compare'
import type { CodeShape } from './compareCode'
import { literal, quoteIdent, tokenize, type Token } from './sql'

const q = (name: string): string => quoteIdent(name, 'sqlite')
const fold = (name: string): string => name.toLowerCase()
const text = (value: string): string => literal(value, 'text', 'sqlite')
const plain = (name: string): string => {
  const end = name[0] === '[' ? ']' : name[0]!
  return /^["`[]/.test(name) ? name.slice(1, -1).replaceAll(end + end, end) : name
}
const tokensOf = (sql: string): Token[] => tokenize(sql, 'sqlite').filter((t) => t.kind !== 'comment' && t.kind !== 'semicolon')
/** The same for two statements that mean the same: spaces, comments, quotes and capitals of names do not count. */
export const meaningOf = (sql: string): string => tokensOf(sql).map((t, i, all) => (t.kind === 'string' || (t.kind === 'ident' && /^default$/i.test(all[i - 1]?.text ?? '')) ? t.text : fold(plain(t.text)))).join(' ')
const short = (sql: string): string => { const one = sql.replace(/\s+/g, ' ').trim(); return one.length > 90 ? `${one.slice(0, 90)}…` : one }
const words = (sql: string): Token[] => tokensOf(sql).filter((t) => t.kind === 'word' && t.depth === 0)
const has = (sql: string, word: RegExp): boolean => words(sql).some((t) => word.test(t.text))
/** A comment to the end of the line would swallow what is written after it. */
const bare = (sql: string): string => tokenize(sql, 'sqlite').reduceRight((left, t) => (t.kind === 'comment' ? `${left.slice(0, t.start).trimEnd()} ${left.slice(t.end).trimStart()}` : left), sql).trim()
/** Its values come from other columns, so they are never copied. */
const computed = (c: ColumnShape): boolean => has(c.sql, /^as$/i)

/** Takes a CREATE TABLE apart. `options` is what follows the columns, such as STRICT, and `partition` says what cannot be changed here. */
export function parseSqliteTable(name: string, sql: string): TableShape {
  const table: TableShape = { name, columns: [], parts: [], options: '', partition: '' }
  const tokens = tokenize(sql, 'sqlite')
  const from = tokens.findIndex((t) => t.text === '(')
  if (/^\s*CREATE\s+VIRTUAL\b/i.test(sql) || from < 0) return { ...table, options: sql, partition: 'virtual' }
  let level = 0
  let start = tokens[from]!.end
  let checks = 0
  const take = (end: number): void => {
    const item = bare(sql.slice(start, end))
    const [first, second, third] = tokensOf(item)
    if (!first) return
    if (first.kind === 'word' && /^(?:constraint|primary|unique|check|foreign)$/i.test(first.text)) {
      const named = /^constraint$/i.test(first.text)
      const kind = (named ? third : first)?.text.toLowerCase()
      table.parts.push({ kind: kind === 'primary' ? 'primary' : kind === 'foreign' ? 'foreign' : 'constraint', name: named ? plain(second!.text) : `${++checks}`, sql: item, ...(named ? {} : { auto: true }) })
    } else table.columns.push({ name: plain(first.text), sql: item.slice(first.end).trim() })
  }
  for (const t of tokens.slice(from)) {
    if (t.text === '(') level++
    else if (t.text === ')' && --level === 0) {
      take(t.start)
      table.options = bare(sql.slice(t.end)).replace(/[;\s]+$/, '')
      break
    } else if (t.text === ',' && level === 1) { take(t.start); start = t.end }
  }
  return table
}

/** Whether ALTER TABLE can add it. Otherwise the table has to be made again. */
function canAdd(c: ColumnShape): boolean {
  if (has(c.sql, /^(?:primary|unique|stored)$/i)) return false
  const all = tokensOf(c.sql)
  const at = all.findIndex((t) => t.depth === 0 && /^default$/i.test(t.text))
  const value = at < 0 ? 'null' : all[at + 1]?.text.toLowerCase() ?? 'null'
  if (value === '(' || /^current_/.test(value)) return false
  const required = all.some((t, i) => t.depth === 0 && /^not$/i.test(t.text) && /^null$/i.test(all[i + 1]?.text ?? ''))
  return !(required && value === 'null' && !computed(c)) && !(has(c.sql, /^references$/i) && value !== 'null')
}

/** The parts of the statement up to the name of what it makes are left out, because a file writes them in its own way. */
const createCode = (c: CodeShape): string => c.parts!.join('').replace(/[;\s]+$/, '')
const body = (sql: string): string => meaningOf(sql).replace(/^create (?:temp |temporary )?(\w+) (?:if not exists )?/, '$1 ')
const indexSql = (p: PartShape): string => p.sql.replace(/[;\s]+$/, '')

export function sqliteDiff(source: SchemaShape, target: SchemaShape): TableDiff[] {
  const byName = <T extends { name: string }>(list: T[]): Map<string, T> => new Map(list.map((x) => [fold(x.name), x]))
  const sources = byName(source.tables)
  const targets = byName(target.tables)
  const indexes = (t: TableShape): PartShape[] => t.parts.filter((p) => p.kind === 'index')
  const inside = (t: TableShape): PartShape[] => t.parts.filter((p) => p.kind !== 'index')
  const lines = (t: TableShape): string => [...t.columns.map((c) => `${q(c.name)} ${c.sql}`.trimEnd()), ...inside(t).map((p) => p.sql)].join(',\n  ')
  const create = (t: TableShape, name: string): string => (t.partition ? t.options : `CREATE TABLE ${q(name)} (\n  ${lines(t)}\n)${t.options ? ` ${t.options}` : ''}`)
  const wantedCode = new Map((source.code ?? []).map((c) => [`${c.kind}/${fold(c.name)}`, c]))
  const thereCode = new Map((target.code ?? []).map((c) => [`${c.kind}/${fold(c.name)}`, c]))
  /** Triggers go with their table or view, so they have to be made again. */
  const triggers = (owner: string): string[] => (target.code ?? []).filter((c) => c.kind === 'trigger' && fold(c.table ?? '') === fold(owner)).map(createCode)
  const out: TableDiff[] = []

  for (const want of source.tables) {
    const have = targets.get(fold(want.name))
    if (!have) {
      out.push({ name: want.name, kind: 'table', status: 'missing', notes: [], loses: false, first: [], main: [create(want, want.name), ...indexes(want).map(indexSql)], last: [] })
      continue
    }
    if (want.partition || have.partition) {
      if (meaningOf(want.options) !== meaningOf(have.options) || want.partition !== have.partition) out.push({ name: want.name, kind: 'table', status: 'different', notes: ['It is a virtual table, which is left for you to change'], loses: false, first: [], main: [], last: [] })
      continue
    }
    const notes: string[] = []
    const now = byName(have.columns)
    const wanted = byName(want.columns)
    const extra = have.columns.filter((c) => !wanted.has(fold(c.name)))
    const missing = want.columns.filter((c) => !now.has(fold(c.name)))
    let again = extra.length > 0 || missing.some((c) => !canAdd(c))
    notes.push(...extra.map((c) => `Column ${c.name} is extra`), ...missing.map((c) => `Column ${c.name} is missing`))
    for (const c of want.columns) {
      const old = now.get(fold(c.name))
      if (!old || meaningOf(old.sql) === meaningOf(c.sql)) continue
      notes.push(`Column ${c.name} is ${short(old.sql) || 'without a type'}, not ${short(c.sql) || 'without a type'}`)
      again = true
    }
    const rules = (t: TableShape): Map<string, PartShape> => new Map(inside(t).map((p) => [meaningOf(p.sql), p]))
    const [mine, theirs] = [rules(want), rules(have)]
    for (const [key, p] of mine) if (!theirs.has(key)) { notes.push(`${short(p.sql)} is missing`); again = true }
    for (const [key, p] of theirs) if (!mine.has(key)) { notes.push(`${short(p.sql)} is extra`); again = true }
    if (meaningOf(want.options) !== meaningOf(have.options)) {
      notes.push(`Table options are ${have.options || 'the defaults'}, not ${want.options || 'the defaults'}`)
      again = true
    }
    const main: string[] = []
    const goal = byName(indexes(want))
    const old = byName(indexes(have))
    const drop: string[] = []
    const add: string[] = []
    for (const [key, p] of goal) {
      const same = old.has(key) && body(old.get(key)!.sql) === body(p.sql)
      if (!same) notes.push(`Index ${p.name} ${old.has(key) ? 'differs' : 'is missing'}`)
      if (!same && old.has(key)) drop.push(`DROP INDEX ${q(old.get(key)!.name)}`)
      if (!same || again) add.push(indexSql(p))
    }
    for (const [key, p] of old) if (!goal.has(key)) { notes.push(`Index ${p.name} is extra`); drop.push(`DROP INDEX ${q(p.name)}`) }
    if (!notes.length) continue
    const diff: TableDiff = { name: want.name, kind: 'table', status: 'different', notes, loses: extra.some((c) => !computed(c)), first: [], main, last: [] }
    out.push(diff)
    if (!again) {
      main.push(...drop, ...missing.map((c) => `ALTER TABLE ${q(have.name)} ADD COLUMN ${q(c.name)} ${c.sql}`.trimEnd()), ...add)
      continue
    }
    // What the SQLite documentation asks for: a new table, the rows copied over, and the old one replaced by it.
    let name = `new_${want.name}`
    while (sources.has(fold(name)) || targets.has(fold(name))) name = `_${name}`
    const both = want.columns.filter((c) => !computed(c) && now.has(fold(c.name)))
    const risky = missing.filter((c) => !computed(c) && /\bnot null\b/.test(meaningOf(c.sql)) && !/\bdefault\b/.test(meaningOf(c.sql)))
    notes.push('SQLite cannot change this in place, so the table is made again and its rows are copied')
    if (risky.length) notes.push(`${risky.map((c) => c.name).join(', ')} must have a value and has no default, so this fails if there are rows`)
    main.push(create(want, name))
    if (both.length) main.push(`INSERT INTO ${q(name)} (${both.map((c) => q(c.name)).join(', ')}) SELECT ${both.map((c) => q(now.get(fold(c.name))!.name)).join(', ')} FROM ${q(have.name)}`)
    // Numbers that were used once must not come back.
    if ([want, have].every((t) => t.columns.some((c) => has(c.sql, /^autoincrement$/i)))) main.push(`DELETE FROM sqlite_sequence WHERE name = ${text(name)}`, `INSERT INTO sqlite_sequence (name, seq) SELECT ${text(name)}, seq FROM sqlite_sequence WHERE name = ${text(have.name)}`)
    main.push(`DROP TABLE ${q(have.name)}`, `ALTER TABLE ${q(name)} RENAME TO ${q(want.name)}`, ...add)
    diff.code = triggers(have.name)
  }
  for (const have of target.tables) if (!sources.has(fold(have.name))) out.push({ name: have.name, kind: 'table', status: 'extra', notes: [], loses: true, first: [], main: [`DROP TABLE ${q(have.name)}`], last: [] })

  const dropCode = (c: CodeShape): string => `DROP ${c.kind.toUpperCase()} IF EXISTS ${q(c.name)}`
  for (const [key, want] of wantedCode) {
    const have = thereCode.get(key)
    if (have && body(createCode(have)) === body(createCode(want))) continue
    out.push({ name: want.name, kind: want.kind, status: have ? 'different' : 'missing', notes: have ? ['Its definition differs'] : [], loses: false, first: [], main: [], last: [], code: [createCode(want), ...(have && want.kind === 'view' ? triggers(have.name) : [])], ...(have ? { drops: [dropCode(have)], remade: createCode(have) } : {}) })
  }
  for (const [key, have] of thereCode) {
    if (wantedCode.has(key) || (have.kind === 'trigger' && targets.has(fold(have.table ?? '')) && !sources.has(fold(have.table ?? '')))) continue
    out.push({ name: have.name, kind: have.kind, status: 'extra', notes: [], loses: true, first: [], main: [], last: [], drops: [dropCode(have)], remade: createCode(have) })
  }
  return out
}

/** Everything happens or nothing does. Making a table again must not touch the rows and views that refer to it. */
export function sqliteScript(statements: string[]): string {
  if (!statements.length) return ''
  const again = statements.some((s) => /^DROP TABLE /.test(s))
  const list = [
    ...(again ? ['PRAGMA foreign_keys = OFF', 'PRAGMA legacy_alter_table = ON'] : []), 'BEGIN IMMEDIATE', ...statements, 'COMMIT',
    ...(again ? ['PRAGMA legacy_alter_table = OFF', 'PRAGMA foreign_keys = ON'] : []),
  ].map((s) => `${s};\n`).join('\n')
  return again ? `-- All of it happens or none of it. If a statement fails, roll back, and then run the two lines after COMMIT, so that foreign keys are checked again.\n${list}\n-- Lists rows that point at a row that is not there. It should be empty.\nPRAGMA foreign_key_check;\n` : list
}
