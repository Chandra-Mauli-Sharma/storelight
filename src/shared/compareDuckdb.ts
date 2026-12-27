/** Compares the tables of two DuckDB files. DuckDB writes the statement of each table in one way, and can change little about a table that has an index or a key. */
import type { ColumnShape, PartShape, SchemaShape, TableDiff, TableShape } from './compare'
import { cutSchema, type CodeShape } from './compareCode'
import { parseSqliteTable } from './compareSqlite'
import { dropSql } from './routines'
import { literal, quoteIdent, tokenize, type Token } from './sql'

const q = (name: string): string => quoteIdent(name, 'duckdb')
const text = (value: string): string => (value ? literal(value, 'text', 'duckdb') : 'NULL')
const fold = (name: string): string => name.toLowerCase()
const plain = (name: string): string => (name[0] === '"' ? name.slice(1, -1).replaceAll('""', '"') : name)
const short = (sql: string): string => { const one = sql.replace(/\s+/g, ' ').trim(); return one.length > 90 ? `${one.slice(0, 90)}…` : one }
/** Capitals of names do not count, and those of text do. */
const meaning = (sql: string): string => tokenize(sql, 'duckdb').map((t) => (t.kind === 'string' ? t.text : fold(plain(t.text)))).join(' ')

export interface SequenceShape { name: string; start: string; /** Everything about it apart from where it starts, which moves on as it is used. */ options: string }

interface Column { type: string; default: string; notNull: boolean; computed: boolean }
/** Takes what follows the name of a column apart. */
export function duckdbColumn(sql: string): Column & { primary: boolean; unique: boolean } {
  const top = tokenize(sql, 'duckdb').filter((t) => t.kind === 'word' && t.depth === 0)
  const find = (...words: string[]): Token | undefined => top.find((_t, i) => words.every((w, n) => top[i + n]?.text.toUpperCase() === w))
  const value = find('DEFAULT')
  const [notNull, primary, unique, computed] = [find('NOT', 'NULL'), find('PRIMARY', 'KEY'), find('UNIQUE'), find('GENERATED')]
  const marks = [value, notNull, primary, unique, computed].filter((t) => t !== undefined).map((t) => t.start).sort((a, b) => a - b)
  const upTo = (from: number): number => marks.find((m) => m > from) ?? sql.length
  return {
    type: sql.slice(0, marks[0] ?? sql.length).trim(), default: value ? sql.slice(value.end, upTo(value.start)).trim() : '',
    notNull: !!notNull, primary: !!primary, unique: !!unique, computed: !!computed,
  }
}

/** Reads what DuckDB says about a table, without the name of its schema. */
export function parseDuckdbTable(name: string, sql: string, schema: string, names: Set<string>): TableShape {
  const shape = parseSqliteTable(name, cutSchema(sql, 'duckdb', schema, names).join(''))
  const parts: PartShape[] = []
  const columns = shape.columns.map((c): ColumnShape => {
    const about = duckdbColumn(c.sql)
    // A key is written with its column or below, depending on how it was made.
    if (about.primary) parts.push({ kind: 'primary', name: '', sql: `PRIMARY KEY(${q(c.name)})` })
    if (about.unique) parts.push({ kind: 'constraint', name: '', sql: `UNIQUE(${q(c.name)})` })
    return { name: c.name, sql: about.computed ? c.sql : `${about.type}${about.default ? ` DEFAULT ${about.default}` : ''}${about.notNull ? ' NOT NULL' : ''}` }
  })
  return { ...shape, columns, parts: [...parts, ...shape.parts].map((p) => ({ ...p, name: '' })), partition: '' }
}

const words = (sql: string): Set<string> => new Set(tokenize(sql, 'duckdb').filter((t) => t.kind === 'word' || t.kind === 'ident').map((t) => fold(plain(t.text))))
const parentOf = (key: PartShape): string => { const all = tokenize(key.sql, 'duckdb'); const at = all.findIndex((t) => t.depth === 0 && /^references$/i.test(t.text)); return fold(plain(all[at + 1]?.text ?? '')) }
const parents = (t: TableShape): string[] => t.parts.filter((p) => p.kind === 'foreign').map(parentOf)

/** Tables that others refer to come first. */
function inOrder(tables: TableShape[]): TableShape[] {
  const by = new Map(tables.map((t) => [fold(t.name), t]))
  const out = new Set<TableShape>()
  const seen = new Set<TableShape>()
  const add = (t: TableShape): void => {
    if (seen.has(t)) return
    seen.add(t)
    for (const p of parents(t)) if (by.has(p)) add(by.get(p)!)
    out.add(t)
  }
  tables.forEach(add)
  return [...out]
}

export function duckdbDiff(source: SchemaShape, target: SchemaShape): TableDiff[] {
  const byName = <T extends { name: string }>(list: T[]): Map<string, T> => new Map(list.map((x) => [fold(x.name), x]))
  const sources = byName(source.tables)
  const targets = byName(target.tables)
  const indexes = (t: TableShape): PartShape[] => t.parts.filter((p) => p.kind === 'index')
  const rules = (t: TableShape): PartShape[] => t.parts.filter((p) => p.kind !== 'index')
  const create = (t: TableShape, name: string): string => `CREATE TABLE ${q(name)} (\n  ${[...t.columns.map((c) => `${q(c.name)} ${c.sql}`), ...rules(t).map((p) => p.sql)].join(',\n  ')}\n)`
  const remarks = (t: TableShape, all = false): string[] => [
    ...(t.options || all ? [`COMMENT ON TABLE ${q(t.name)} IS ${text(t.options)}`] : []),
    ...t.columns.filter((c) => c.comment).map((c) => `COMMENT ON COLUMN ${q(t.name)}.${q(c.name)} IS ${text(c.comment!)}`),
  ]
  /** Triggers hold on to their own table and to every table that they write to. */
  const triggers = (name: string): CodeShape[] => (target.code ?? []).filter((c) => c.kind === 'trigger' && words(c.parts!.join('')).has(fold(name)))
  const release = (d: TableDiff, name: string): void => {
    d.drops = triggers(name).map((c) => dropSql('duckdb', target.schema!, c))
    d.code = triggers(name).filter((c) => sources.has(fold(c.table!))).map((c) => c.parts!.join(`${q(target.schema!)}.`))
  }
  const out: TableDiff[] = []

  const sequences = byName(target.sequences ?? [])
  for (const s of source.sequences ?? []) {
    const have = sequences.get(fold(s.name))
    if (have?.options === s.options) continue
    out.push({ name: s.name, kind: 'sequence', status: have ? 'different' : 'missing', notes: have ? [`It counts with ${have.options}, not ${s.options}, which is left for you to change`] : [], loses: false, first: have ? [] : [`CREATE SEQUENCE ${q(s.name)} ${s.options} START ${s.start}`], main: [], last: [] })
  }

  for (const want of inOrder(source.tables)) {
    const have = targets.get(fold(want.name))
    if (!have) {
      out.push({ name: want.name, kind: 'table', status: 'missing', notes: [], loses: false, first: [], main: [create(want, want.name), ...indexes(want).map((p) => p.sql), ...remarks(want)], last: [] })
      continue
    }
    const table = q(have.name)
    const notes: string[] = []
    const now = byName(have.columns)
    const wanted = byName(want.columns)
    const extra = have.columns.filter((c) => !wanted.has(fold(c.name)))
    const missing = want.columns.filter((c) => !now.has(fold(c.name)))
    notes.push(...extra.map((c) => `Column ${c.name} is extra`), ...missing.map((c) => `Column ${c.name} is missing`))
    /** What DuckDB does at any time, and what it only does while nothing else depends on the table. */
    const easy: string[] = []
    const hard: string[] = extra.map((c) => `ALTER TABLE ${table} DROP COLUMN ${q(c.name)}`)
    let again = extra.some((c) => duckdbColumn(c.sql).computed)
    const touched = new Set(extra.map((c) => fold(c.name)))
    for (const c of missing) {
      if (duckdbColumn(c.sql).computed) again = true
      else easy.push(`ALTER TABLE ${table} ADD COLUMN ${q(c.name)} ${c.sql}`)
    }
    for (const c of want.columns) {
      const old = now.get(fold(c.name))
      if (!old || meaning(old.sql) === meaning(c.sql)) continue
      notes.push(`Column ${c.name} is ${short(old.sql)}, not ${short(c.sql)}`)
      const [a, b] = [duckdbColumn(old.sql), duckdbColumn(c.sql)]
      const column = `ALTER TABLE ${table} ALTER COLUMN ${q(old.name)}`
      if (a.computed || b.computed) { again = true; continue }
      if (meaning(a.type) !== meaning(b.type)) {
        // A default of the old type may not fit the new one.
        if (a.default) hard.push(`${column} DROP DEFAULT`)
        hard.push(`${column} TYPE ${b.type}`, ...(b.default ? [`${column} SET DEFAULT ${b.default}`] : []))
        touched.add(fold(c.name))
      } else if (meaning(a.default) !== meaning(b.default)) easy.push(b.default ? `${column} SET DEFAULT ${b.default}` : `${column} DROP DEFAULT`)
      if (a.notNull !== b.notNull) { hard.push(`${column} ${b.notNull ? 'SET' : 'DROP'} NOT NULL`); touched.add(fold(c.name)) }
    }
    const [mine, theirs] = [want, have].map((t) => new Map(rules(t!).map((p) => [meaning(p.sql), p]))) as [Map<string, PartShape>, Map<string, PartShape>]
    for (const [key, p] of mine) if (!theirs.has(key)) { notes.push(`${short(p.sql)} is missing`); again = true }
    for (const [key, p] of theirs) if (!mine.has(key)) { notes.push(`${short(p.sql)} is extra`); again = true }

    const goal = byName(indexes(want))
    const old = byName(indexes(have))
    for (const [key, p] of goal) if (!old.has(key)) notes.push(`Index ${p.name} is missing`); else if (meaning(old.get(key)!.sql) !== meaning(p.sql)) notes.push(`Index ${p.name} differs`)
    for (const [key, p] of old) if (!goal.has(key)) notes.push(`Index ${p.name} is extra`)
    const said: string[] = []
    if (want.options !== have.options) { notes.push(want.options ? `Its comment is not ${short(want.options)}` : 'It has a comment'); said.push(`COMMENT ON TABLE ${table} IS ${text(want.options)}`) }
    for (const c of want.columns) {
      const before = now.get(fold(c.name))
      if ((before?.comment ?? '') === (c.comment ?? '')) continue
      if (before) notes.push(c.comment ? `The comment of ${c.name} is not ${short(c.comment)}` : `${c.name} has a comment`)
      said.push(`COMMENT ON COLUMN ${table}.${q(c.name)} IS ${text(c.comment ?? '')}`)
    }
    if (!notes.length) continue

    const diff: TableDiff = { name: want.name, kind: 'table', status: 'different', notes, loses: extra.some((c) => !duckdbColumn(c.sql).computed), first: [], main: [], last: [] }
    out.push(diff)
    const risky = missing.filter((c) => { const about = duckdbColumn(c.sql); return about.notNull && !about.default })
    if (risky.length) notes.push(`${risky.map((c) => c.name).join(', ')} must have a value and has no default, so this fails if there are rows`)
    const incoming = target.tables.filter((t) => t !== have && parents(t).includes(fold(have.name)))
    const held = rules(have).some((p) => [...words(p.sql)].some((w) => touched.has(w)))
    if (hard.length && (held || indexes(have).length > 0 || triggers(have.name).length > 0 || incoming.length > 0 || have.columns.some((c) => duckdbColumn(c.sql).computed))) again = true
    if (!again) {
      // Even an index that stays is in the way of adding a column.
      const all = easy.length > 0
      const drop = [...old].filter(([key, p]) => all || meaning(goal.get(key)?.sql ?? '') !== meaning(p.sql)).map(([, p]) => p)
      const add = [...goal].filter(([key, p]) => all || meaning(old.get(key)?.sql ?? '') !== meaning(p.sql)).map(([, p]) => p)
      diff.main.push(...drop.map((p) => `DROP INDEX ${q(p.name)}`), ...hard, ...easy, ...add.map((p) => p.sql), ...said)
      continue
    }
    if (incoming.length) {
      notes.push(`${incoming.map((t) => t.name).join(', ')} ${incoming.length === 1 ? 'refers' : 'refer'} to it, and DuckDB cannot make such a change until ${incoming.length === 1 ? 'that table is' : 'those tables are'} gone. This is left for you`)
      diff.loses = false
      continue
    }
    let name = `new_${want.name}`
    while (sources.has(fold(name)) || targets.has(fold(name))) name = `_${name}`
    const both = want.columns.filter((c) => !duckdbColumn(c.sql).computed && now.has(fold(c.name)))
    notes.push('DuckDB cannot change this in place, so the table is made again and its rows are copied')
    diff.main.push(create(want, name))
    if (both.length) diff.main.push(`INSERT INTO ${q(name)} (${both.map((c) => q(c.name)).join(', ')}) SELECT ${both.map((c) => q(now.get(fold(c.name))!.name)).join(', ')} FROM ${table}`)
    diff.main.push(`DROP TABLE ${table}`, `ALTER TABLE ${q(name)} RENAME TO ${q(want.name)}`, ...indexes(want).map((p) => p.sql), ...remarks(want))
    release(diff, have.name)
  }
  for (const have of inOrder(target.tables).reverse()) {
    if (sources.has(fold(have.name))) continue
    const diff: TableDiff = { name: have.name, kind: 'table', status: 'extra', notes: [], loses: true, first: [], main: [], last: [`DROP TABLE ${q(have.name)}`] }
    release(diff, have.name)
    diff.code = [] // A trigger that writes to this table is of no use without it.
    out.push(diff)
  }
  const kept = byName(source.sequences ?? [])
  for (const s of target.sequences ?? []) if (!kept.has(fold(s.name))) out.push({ name: s.name, kind: 'sequence', status: 'extra', notes: [], loses: true, first: [], main: [], last: [], after: [`DROP SEQUENCE ${q(s.name)}`] })
  return out
}
