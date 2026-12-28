/**
 * SQLite cannot change a column, a key or the primary key of a table that exists. The table is made again with the changed text, takes the
 * rows of the old one, and gets its name, as SQLite's own documentation describes. What the text says besides, such as COLLATE, stays as it is.
 */
import type { ColumnDraft, KeyDraft, TableDraft } from './ddl'
import { quoteIdent, splitStatements, tokenize, type Token } from './sql'

const q = (name: string): string => quoteIdent(name, 'sqlite')
const plain = (text: string): string => {
  const end = text[0] === '[' ? ']' : text[0]!
  return /^["'`[]/.test(text) ? text.slice(1, -1).replaceAll(end + end, end) : text
}
const is = (t: Token | undefined, word: RegExp): boolean => t?.kind === 'word' && word.test(t.text)
const CLAUSE = /^(?:constraint|primary|not|null|unique|check|default|collate|references|generated|as)$/i

interface Part { /** The name of a column, or null for a rule of the whole table. */ column: string | null; tokens: Token[] }
interface Clause { kind: string; tokens: Token[]; start: number; end: number }

/** The columns and rules between the brackets of a CREATE TABLE. */
export function partsOf(sql: string): { parts: Part[] } | null {
  const tokens = tokenize(sql, 'sqlite').filter((t) => t.kind !== 'comment')
  const open = tokens.findIndex((t) => t.text === '(')
  if (open < 0 || tokens.slice(0, open).some((t) => is(t, /^(?:virtual|as)$/i))) return null
  const parts: Part[] = []
  let level = 0
  let now: Token[] = []
  const done = (): void => {
    const [first] = now
    if (first) parts.push({ column: is(first, /^(?:constraint|primary|unique|check|foreign)$/i) ? null : plain(first.text), tokens: now })
    now = []
  }
  for (const t of tokens.slice(open)) {
    if (t.text === '(' && ++level === 1) continue
    if (t.text === ')' && --level === 0) { done(); return { parts } }
    if (t.text === ',' && level === 1) done()
    else now.push(t)
  }
  return null
}

/** What stands behind the type of a column, clause by clause. The name of a rule belongs to its clause. */
function clausesOf(tokens: Token[]): { type: Token[]; clauses: Clause[] } {
  const clauses: Clause[] = []
  let at = 1
  let level = 0
  while (at < tokens.length && (level > 0 || !is(tokens[at], CLAUSE))) { if (tokens[at]!.text === '(') level++; else if (tokens[at]!.text === ')') level--; at++ }
  const type = tokens.slice(1, at)
  let from = at
  let kind = ''
  const done = (to: number): void => { if (kind) clauses.push({ kind, tokens: tokens.slice(from, to), start: tokens[from]!.start, end: tokens[to - 1]!.end }); kind = '' }
  for (level = 0; at < tokens.length; at++) {
    const t = tokens[at]!
    if (t.text === '(') level++
    else if (t.text === ')') level--
    else if (level === 0 && is(t, CLAUSE)) {
      const word = t.text.toLowerCase()
      const before = tokens[at - 1]
      // DEFAULT NULL, ON DELETE SET NULL, NOT NULL, SET DEFAULT, NOT DEFERRABLE and GENERATED ALWAYS AS are one clause each.
      if (word === 'null' && is(before, /^(?:default|set|not)$/i)) continue
      if (word === 'default' && is(before, /^set$/i)) continue
      if (word === 'not' && is(tokens[at + 1], /^deferrable$/i)) continue
      if (word === 'as' && kind === 'generated') continue
      if (kind === 'constraint') { kind = word; continue }
      done(at)
      from = at
      kind = word
      // A name can be any word.
      if (word === 'constraint' || word === 'collate') at++
    }
  }
  done(tokens.length)
  return { type, clauses }
}

const namesIn = (tokens: Token[]): string[] => {
  const open = tokens.findIndex((t) => t.text === '(')
  const close = tokens.findIndex((t, i) => i > open && t.text === ')')
  return open < 0 ? [] : tokens.slice(open + 1, close).filter((t) => t.text !== ',').map((t) => plain(t.text))
}
const alike = (a: string[], b: string[]): boolean => a.length === b.length && a.every((n, i) => n.toLowerCase() === b[i]!.toLowerCase())
/** Whether a foreign key in the text is the one that `key` stands for. */
function points(tokens: Token[], columns: string[], key: KeyDraft): boolean {
  const at = tokens.findIndex((t) => is(t, /^references$/i))
  if (at < 0 || !alike(columns, key.columns) || plain(tokens[at + 1]!.text).toLowerCase() !== key.refTable.toLowerCase()) return false
  const target = tokens[at + 2]?.text === '(' ? namesIn(tokens.slice(at + 2)) : null
  return target === null || alike(target, key.refColumns)
}

/** Whether the text of a table can be changed here. */
export const canRebuild = (source: string): boolean => partsOf(splitStatements(source, 'sqlite')[0]?.sql ?? '') !== null

export interface Rebuild {
  /** Of columns that exist, with what they become. */
  changed: { was: ColumnDraft; now: ColumnDraft }[]
  /** The columns of the primary key, by the names they have in the new text, or null when it stays. */
  primary: string[] | null
  goneKeys: KeyDraft[]
  /** Written out, without a comma. */
  added: string[]
}

/** The changed text of a CREATE TABLE, for a table with another name. */
export function rebuiltSql(sql: string, name: string, { changed, primary, goneKeys, added }: Rebuild, defaultSql: (value: string) => string): string {
  const read = partsOf(sql)
  if (!read) throw new Error('The text of this table could not be read.')
  const { parts } = read
  const edits: { start: number; end: number; text: string }[] = []
  const lost = new Set<Part>()
  const cut = (c: Clause): void => void edits.push({ start: c.start, end: c.end, text: '' })
  for (const part of parts) {
    if (part.column === null) {
      const named = is(part.tokens[0], /^constraint$/i) ? 2 : 0
      if (primary && is(part.tokens[named], /^primary$/i)) lost.add(part)
      if (is(part.tokens[named], /^foreign$/i) && goneKeys.some((k) => points(part.tokens, namesIn(part.tokens), k))) lost.add(part)
      continue
    }
    const { type, clauses } = clausesOf(part.tokens)
    const [first] = part.tokens
    const last = part.tokens.at(-1)!
    if (primary) clauses.filter((c) => c.kind === 'primary').forEach(cut)
    clauses.filter((c) => c.kind === 'references' && goneKeys.some((k) => points(c.tokens, [part.column!], k))).forEach(cut)
    const change = changed.find((c) => c.was.from!.toLowerCase() === part.column!.toLowerCase())
    let tail = ''
    if (change) {
      const { was, now } = change
      if (now.type.trim() !== was.type.trim()) edits.push(type.length ? { start: type[0]!.start, end: type.at(-1)!.end, text: now.type.trim() } : { start: first!.end, end: first!.end, text: ` ${now.type.trim()}` })
      const [not] = clauses.filter((c) => c.kind === 'not')
      if (now.nullable) { if (not) cut(not) } else if (!not) tail += ' NOT NULL'
      if (now.default.trim() !== was.default.trim()) {
        const [had] = clauses.filter((c) => c.kind === 'default')
        const text = now.default.trim() ? `DEFAULT ${defaultSql(now.default.trim())}` : ''
        if (had) edits.push({ start: had.start, end: had.end, text })
        else if (text) tail += ` ${text}`
      }
    }
    if (tail) edits.push({ start: last.end, end: last.end, text: tail })
  }
  const kept = parts.filter((p) => !lost.has(p))
  // A rule goes with the comma before it. The first part of a table is always a column.
  for (const part of lost) edits.push({ start: parts[parts.indexOf(part) - 1]!.tokens.at(-1)!.end, end: part.tokens.at(-1)!.end, text: '' })
  const more = [...added, ...(primary?.length ? [`PRIMARY KEY (${primary.map(q).join(', ')})`] : [])]
  // Columns come before the rules of the table.
  const columns = more.filter((m) => !/^(?:CONSTRAINT|FOREIGN KEY|PRIMARY KEY|CHECK)\b/.test(m))
  const rules = more.filter((m) => !columns.includes(m))
  const lastColumn = kept.findLast((p) => p.column !== null)!.tokens.at(-1)!.end
  const lastPart = kept.at(-1)!.tokens.at(-1)!.end
  if (columns.length) edits.push({ start: lastColumn, end: lastColumn, text: columns.map((c) => `,\n  ${c}`).join('') })
  if (rules.length) edits.push({ start: lastPart, end: lastPart, text: rules.map((c) => `,\n  ${c}`).join('') })
  let out = ''
  let at = 0
  // At one place, what is put in comes before what is cut out behind it.
  for (const e of edits.map((x, i) => ({ ...x, i })).sort((a, b) => a.start - b.start || Number(a.end > a.start) - Number(b.end > b.start) || a.i - b.i)) {
    if (e.start < at) continue
    let start = e.start
    // Nor is a second space left where a clause was.
    if (!e.text && sql[start - 1] === ' ') start--
    out += sql.slice(at, Math.max(at, start)) + e.text
    at = e.end
  }
  out += sql.slice(at)
  return `CREATE TABLE ${q(name)} ${out.slice(out.indexOf('(', headEnd(out)))}`
}
/** Where the name of the table ends, which can hold a bracket itself. */
function headEnd(sql: string): number {
  const open = tokenize(sql, 'sqlite').find((t) => t.text === '(')
  return open?.start ?? 0
}

/** Everything that makes the table again. The first statement only counts outside a transaction. */
export function rebuildSql(before: TableDraft, rebuild: Rebuild, defaultSql: (value: string) => string): string[] {
  const [table, ...others] = splitStatements(before.source ?? '', 'sqlite').map((s) => s.sql.replace(/;\s*$/, ''))
  const old = q(before.name)
  const name = `storelight_new_${before.name}`
  const sql = rebuiltSql(table!, name, rebuild, defaultSql)
  const columns = before.columns.filter((c) => !c.locked).map((c) => q(c.from!)).join(', ')
  const text = (value: string): string => `'${value.replaceAll("'", "''")}'`
  return [
    'PRAGMA foreign_keys = OFF',
    // Otherwise views and triggers that name the table would stop it.
    'PRAGMA legacy_alter_table = ON',
    sql,
    `INSERT INTO ${q(name)} (${columns}) SELECT ${columns} FROM ${old}`,
    // The highest number that was ever given goes along, so that none is given twice.
    ...(/\bautoincrement\b/i.test(sql) ? [`DELETE FROM sqlite_sequence WHERE name = ${text(name)}`, `INSERT INTO sqlite_sequence (name, seq) SELECT ${text(name)}, seq FROM sqlite_sequence WHERE name = ${text(before.name)}`] : []),
    `DROP TABLE ${old}`,
    `ALTER TABLE ${q(name)} RENAME TO ${old}`,
    'PRAGMA legacy_alter_table = OFF',
    ...others,
  ]
}
