/**
 * Runs a change inside a transaction, sees what became of every row, and takes it all back.
 * Later the same change can be made for real, but only if it then does exactly what was seen.
 */
import { undoableSql, type AffectedSql, type InsertedSql } from '../shared/affected'
import type { SqlEngine } from '../shared/rows'
import { judge, qualified, quoteIdent, splitStatements, tokenize } from '../shared/sql'
import { isClipped, type Cell, type Rehearsal, type RehearsedRow, type RehearsedTable, type ResultSet, type RowChange, type TableDetail } from '../shared/types'
import type { DbSession } from './driver'
import { DbError, toErrorInfo } from './errors'
import { conditionsFor } from './subset'

/** A table up to this size is read in full before and after, so that nothing can be missed in it. */
const WHOLE = 2000
/** Of a larger one, only the rows that a statement names are followed. */
const FOLLOWED = 2000
const STATEMENTS = 50
/** How many tables are looked at for what cascades and triggers do. */
const TABLES = 30
export const REHEARSAL_MS = 20_000

type Row = Record<string, string | null>
type Why = RehearsedTable['why']
interface Watched {
  detail: TableDetail
  whole: boolean
  why?: Why
  /** A trigger of another table writes into it. */
  byTrigger?: true
  /** What cannot be told about this table. */
  gap?: string
  before: Map<string, Row>
  /** Rows that a statement added to a large table. */
  fresh: Set<string>
}
export interface Rehearsed {
  /** When the transaction began, to tell a time of now from any other. */
  at: number
  ms: number
  statements: number
  /** Rows that each statement said it changed. */
  counts: (number | null)[]
  tables: (Watched & { rows: { kind: RehearsedRow['kind']; before: Row | null; after: Row | null }[] })[]
  notes: string[]
  kept: boolean
}
export interface Tools {
  engine: SqlEngine
  /** The table that a statement names, as the server knows it. */
  find: (names: string[]) => Promise<TableDetail | null>
  /** Runs an INSERT and gives what takes its rows out again, with their keys. */
  insert: (sql: string, look: InsertedSql, detail: TableDetail) => Promise<{ result: ResultSet; changes: RowChange[] | null }>
  /** Keeps the change when this says so. Without it, everything is taken back. */
  keep?: (now: Rehearsed) => boolean
}

const WAITS: Partial<Record<SqlEngine, string[]>> = {
  mysql: ['SET SESSION innodb_lock_wait_timeout = 3', 'SET SESSION lock_wait_timeout = 3'], postgres: ["SET lock_timeout = '3s'", "SET statement_timeout = '20s'"], mssql: ['SET LOCK_TIMEOUT 3000'],
}
const idOf = (row: Row, detail: TableDetail): string => JSON.stringify(detail.rowKey.map((k) => row[k] ?? null))
const nameOf = (t: { schema: string; name: string }): string => JSON.stringify([t.schema, t.name])

/** The tables that the text of a trigger writes into. */
export function writtenBy(sql: string, engine: SqlEngine): string[][] {
  const tokens = tokenize(sql, engine).filter((t) => t.kind !== 'comment')
  const out: string[][] = []
  const isName = (i: number): boolean => tokens[i]?.kind === 'ident' || tokens[i]?.kind === 'word'
  for (const [i, t] of tokens.entries()) {
    if (t.kind !== 'word') continue
    const [word, next] = [t.text.toUpperCase(), tokens[i + 1]?.text.toUpperCase()]
    let at = word === 'INTO' || (word === 'DELETE' && next === 'FROM') || (word === 'MERGE' && next === 'INTO') ? (word === 'INTO' ? i + 1 : i + 2) : word === 'UPDATE' && !/^(?:OF|ON|OR|SET|FOR)$/.test(next ?? '') ? i + 1 : -1
    if (at < 0 || !isName(at)) continue
    const names = [tokens[at]!]
    while (tokens[at + 1]?.text === '.' && isName(at + 2)) { at += 2; names.push(tokens[at]!) }
    out.push(names.map((n) => (n.kind === 'ident' ? n.text.slice(1, -1) : engine === 'postgres' ? n.text.toLowerCase() : engine === 'oracle' ? n.text.toUpperCase() : n.text)))
  }
  return out
}

export async function rehearse(session: DbSession, script: string, tools: Tools): Promise<Rehearsed> {
  const { engine, find } = tools
  const statements = splitStatements(script, engine).map((s) => s.sql)
  if (!statements.length) throw new DbError('There is no statement to rehearse.')
  if (statements.length > STATEMENTS) throw new DbError(`Up to ${STATEMENTS} statements can be rehearsed at once.`)
  for (const [i, sql] of statements.entries()) {
    const { effect, verb } = judge(sql, engine)
    // SQL Server needs nothing between two statements, so another one can follow.
    const ends = engine === 'mssql' && tokenize(sql, engine).some((t) => t.kind === 'word' && /^(?:COMMIT|ROLLBACK|TRAN|TRANSACTION|EXEC|EXECUTE|CREATE|ALTER|DROP|TRUNCATE)$/i.test(t.text))
    if (!ends && (effect === 'read' || (effect === 'write' && /^(?:INSERT|UPDATE|DELETE|MERGE|REPLACE|WITH)$/.test(verb)))) continue
    throw new DbError(`Statement ${i + 1} of ${statements.length} cannot be rehearsed. Only INSERT, UPDATE, DELETE and MERGE can be taken back for sure.`, { code: 'NOT_REHEARSABLE', detail: sql.slice(0, 200) })
  }

  const watched = new Map<string, Watched>()
  const notes = new Set<string>()
  const read = async (detail: TableDetail, condition: string, most: number): Promise<Row[] | null> => {
    const names = detail.columns.map((c) => c.name)
    const [set] = await session.execute(`SELECT ${names.map((n) => quoteIdent(n, engine)).join(', ')} FROM ${qualified(detail.schema, detail.name, engine)}${condition ? ` WHERE ${condition}` : ''}`, { maxRows: most + 1 })
    if (set!.cancelled) throw new DbError('Stopped.', { code: 'STOPPED' })
    if (set!.truncated || set!.rows.length > most) return null
    // A value that is too long is known by its beginning and its size.
    return set!.rows.map((r) => Object.fromEntries(names.map((n, i) => { const cell = r[i] ?? null; return [n, isClipped(cell) ? `${cell.preview}… (${cell.bytes} bytes)` : cell] })))
  }
  const triggers = new Map<string, Promise<{ name: string; table: string; sql: string }[]>>()
  const triggersOf = (schema: string): Promise<{ name: string; table: string; sql: string }[]> => {
    const known = triggers.get(schema) ?? (async () => {
      const objects = await session.listObjects(schema).catch(() => [])
      const out: { name: string; table: string; sql: string }[] = []
      for (const o of objects.filter((x) => x.kind === 'trigger').slice(0, 100)) {
        let sql = await session.definition(schema, o).catch(() => '')
        // In PostgreSQL the trigger only names a function.
        const calls = /EXECUTE (?:FUNCTION|PROCEDURE) (?:[\w"]+\.)?"?(\w+)"?\s*\(/i.exec(sql)?.[1]
        const body = calls ? objects.find((x) => x.name === calls && x.kind === 'function') : undefined
        if (body) sql += `\n${/\$(\w*)\$([\s\S]*)\$\1\$/.exec(await session.definition(schema, body).catch(() => ''))?.[2] ?? ''}`
        out.push({ name: o.name, table: o.table ?? '', sql })
      }
      return out
    })()
    triggers.set(schema, known)
    return known
  }

  const small = new Set<string>()
  /** Begins to follow a table, with those that change along with it. */
  const watch = async (detail: TableDetail, why?: Why): Promise<Watched | null> => {
    const id = nameOf(detail)
    const known = watched.get(id)
    if (known) { if (!why) delete known.why; return known }
    if (watched.size >= TABLES) { notes.add('This change reaches many tables, and only some of them are shown.'); return null }
    if (engine === 'mysql') {
      const [set] = await session.execute(`SELECT ENGINE, (SELECT TRANSACTIONS FROM information_schema.ENGINES e WHERE e.ENGINE = t.ENGINE) FROM information_schema.TABLES t WHERE TABLE_SCHEMA = '${detail.schema.replaceAll("'", "''").replaceAll('\\', '\\\\')}' AND TABLE_NAME = '${detail.name.replaceAll("'", "''").replaceAll('\\', '\\\\')}'`, { maxRows: 1 })
      if (set!.rows[0]?.[1] !== 'YES') throw new DbError(`${detail.name} is a ${String(set!.rows[0]?.[0] ?? 'special')} table, whose changes cannot be taken back. It cannot be rehearsed.`, { code: 'NOT_REHEARSABLE' })
    }
    const one: Watched = { detail, whole: false, ...(why ? { why } : {}), before: new Map(), fresh: new Set() }
    watched.set(id, one)
    if (!detail.rowKey.length) one.gap = 'It has no primary key, so its rows cannot be told apart.'
    else {
      const all = await read(detail, '', WHOLE)
      if (all) { one.whole = true; small.add(id); for (const r of all) one.before.set(idOf(r, detail), r) }
    }
    for (const t of (await triggersOf(detail.schema)).filter((x) => x.table === detail.name)) {
      for (const names of writtenBy(t.sql, engine)) {
        const other = await find(names.length > 1 ? names : [detail.schema, names[0]!]).catch(() => null)
        const to = other && await watch(other, 'trigger')
        if (to) to.byTrigger = true
      }
    }
    for (const child of detail.referencedBy) {
      const other = nameOf({ schema: child.schema, name: child.table }) === id ? null : await session.describeTable(child.schema, child.table).catch(() => null)
      if (other?.foreignKeys.some((k) => k.refTable === detail.name && k.refSchema === detail.schema && [k.onDelete, k.onUpdate].some((r) => /cascade|set/i.test(r)))) await watch(other, 'cascade')
    }
    return one
  }
  /** Reads the rows of a large table that are about to change, and those in other tables that go with them. */
  const follow = async (one: Watched, conditions: string[]): Promise<void> => {
    if (one.whole || one.gap) return
    const found: Row[] = []
    for (const condition of conditions) {
      const rows = await read(one.detail, condition, FOLLOWED - one.before.size)
      if (!rows) { one.gap = `More than ${FOLLOWED.toLocaleString('en-US')} of its rows change, so they are not shown one by one.`; return }
      for (const r of rows) {
        const id = idOf(r, one.detail)
        if (one.before.has(id) || one.fresh.has(id)) continue
        one.before.set(id, r)
        found.push(r)
      }
    }
    if (!found.length) return
    for (const child of watched.values()) {
      if (child.whole || child === one) continue
      for (const k of child.detail.foreignKeys.filter((x) => x.refTable === one.detail.name && x.refSchema === one.detail.schema && /cascade|set/i.test(`${x.onDelete} ${x.onUpdate}`))) {
        await follow(child, conditionsFor({ columns: k.columns, keys: found.map((r) => k.refColumns.map((c) => r[c] ?? null)) }, child.detail, engine))
      }
    }
  }

  for (const sql of WAITS[engine] ?? []) await session.execute(sql, { maxRows: 0 }).catch(() => {})
  const at = Date.now()
  const counts: (number | null)[] = []
  let kept = false
  await session.execute('BEGIN', { maxRows: 0 })
  try {
    for (const [i, sql] of statements.entries()) {
      try {
        const writes = judge(sql, engine).effect !== 'read'
        const look = writes ? undoableSql(sql, engine) : null
        const names = look ? [look.table] : writes ? writtenBy(sql, engine) : []
        const details = (await Promise.all(names.map((n) => find(n).catch(() => null)))).filter((d) => d !== null)
        if (writes && !details.length) notes.add(`Statement ${i + 1} changes a table without a primary key, or something that is not a plain table, so its rows are not shown.`)
        const followed: Watched[] = []
        for (const d of details) { const one = await watch(d); if (one) followed.push(one) }
        const [one] = followed
        if (look && one && look.verb !== 'INSERT') {
          if (one.detail.rowKey.some((c) => (look as AffectedSql).sets(c)) && !one.whole) one.gap = 'The statement changes the primary key itself, so old and new rows cannot be matched.'
          await follow(one, [conditionOf(look)])
        } else if (one && !look) for (const f of followed) if (!f.whole) f.gap ??= 'It is large, and the statement takes its rows from somewhere else, so they are not shown one by one.'
        if (look?.verb === 'INSERT' && one && !one.whole && !one.gap) {
          const { result, changes } = await tools.insert(sql, look, one.detail)
          if (changes) for (const c of changes) { if (c.type === 'delete') one.fresh.add(JSON.stringify(one.detail.rowKey.map((k) => c.key[k] ?? null))) } else one.gap = 'The server does not say which keys the new rows got.'
          counts.push(result.affected)
          continue
        }
        const sets = await session.execute(sql, { maxRows: 100 })
        if (sets.some((s) => s.cancelled)) throw new DbError('Stopped.', { code: 'STOPPED' })
        if (!session.inTransaction) throw new DbError('A statement ended the transaction, so what came before it may be saved.', { code: 'TRANSACTION_ENDED' })
        counts.push(sets.find((s) => s.affected !== null)?.affected ?? null)
      } catch (error) {
        if (statements.length === 1) throw error
        const { position: _position, message, ...rest } = toErrorInfo(error)
        throw new DbError(`Statement ${i + 1} of ${statements.length}: ${message}`, rest)
      }
    }
    const tables: Rehearsed['tables'] = []
    for (const one of watched.values()) {
      const rows: Rehearsed['tables'][number]['rows'] = []
      const now = new Map<string, Row>()
      if (!one.gap && one.whole) {
        const all = await read(one.detail, '', WHOLE + 20_000)
        if (all) for (const r of all) now.set(idOf(r, one.detail), r)
        else one.gap = 'It has become very large, so its rows are not shown one by one.'
      } else if (!one.gap) {
        const keys = [...one.before.keys(), ...one.fresh].map((k) => JSON.parse(k) as (string | null)[])
        for (const condition of keys.length ? conditionsFor({ columns: one.detail.rowKey, keys }, one.detail, engine) : []) for (const r of (await read(one.detail, condition, 10_000)) ?? []) now.set(idOf(r, one.detail), r)
      }
      if (!one.gap) {
        for (const [id, before] of one.before) {
          const after = now.get(id) ?? null
          if (!after) rows.push({ kind: 'removed', before, after })
          else if (one.detail.columns.some((c) => before[c.name] !== after[c.name])) rows.push({ kind: 'changed', before, after })
        }
        for (const [id, after] of now) if (!one.before.has(id)) rows.push({ kind: 'added', before: null, after })
      }
      if (rows.length || one.gap || !one.why) tables.push({ ...one, rows })
    }
    if (engine === 'postgres') {
      // The server itself counts what this transaction wrote, also from triggers that call other functions.
      const [set] = await session.execute('SELECT schemaname, relname, n_tup_ins + n_tup_upd + n_tup_del FROM pg_catalog.pg_stat_xact_user_tables WHERE n_tup_ins + n_tup_upd + n_tup_del > 0', { maxRows: 100 })
      for (const [schema, name, n] of set!.rows) if (!watched.has(JSON.stringify([schema, name]))) notes.add(`A trigger or function also wrote ${String(n)} ${n === '1' ? 'row' : 'rows'} in ${String(name)}, which are not shown.`)
    }
    const done: Rehearsed = { at, ms: Date.now() - at, statements: statements.length, counts, tables, notes: [...notes], kept: false }
    kept = tools.keep?.(done) ?? false
    await session.execute(kept ? 'COMMIT' : 'ROLLBACK', { maxRows: 0 })
    return { ...done, kept }
  } finally {
    if (session.alive && session.inTransaction) await session.execute('ROLLBACK', { maxRows: 0 }).catch(() => session.close())
  }
}

/** What comes after WHERE in the statement. */
function conditionOf(look: AffectedSql): string {
  const at = look.count.indexOf(' WHERE ')
  return at < 0 ? '' : look.count.slice(at + 7)
}

/** Whether a change did the same as when it was rehearsed. The time of now moves on, and new numbers are never the same twice. */
export function sameOutcome(a: Rehearsed, b: Rehearsed): boolean {
  if (a.tables.length !== b.tables.length || JSON.stringify(a.counts) !== JSON.stringify(b.counts)) return false
  const later = b.at - a.at
  const alike = (x: string | null, y: string | null): boolean => {
    if (x === y) return true
    if (x === null || y === null || !/^\d{4}-\d\d-\d\d[ T]\d\d:/.test(x)) return false
    const moved = Date.parse(y.replace(' ', 'T')) - Date.parse(x.replace(' ', 'T'))
    return Math.abs(moved - later) < 5000
  }
  return a.tables.every((t) => {
    const other = b.tables.find((o) => nameOf(o.detail) === nameOf(t.detail))
    if (!other || other.gap !== t.gap || other.rows.length !== t.rows.length) return false
    const { columns } = t.detail
    const old = new Map(other.rows.filter((r) => r.kind !== 'added').map((r) => [idOf(r.before!, t.detail), r]))
    for (const r of t.rows) {
      if (r.kind === 'added') continue
      const o = old.get(idOf(r.before!, t.detail))
      if (!o || o.kind !== r.kind || columns.some((c) => o.before![c.name] !== r.before![c.name])) return false
      if (r.kind === 'changed' && columns.some((c) => !alike(r.after![c.name] ?? null, o.after![c.name] ?? null))) return false
    }
    // The server fills in some columns of a new row by itself.
    const told = columns.filter((c) => !c.autoIncrement && !c.generated && c.default === null)
    const news = (x: typeof t): Row[] => x.rows.filter((r) => r.kind === 'added').map((r) => r.after!)
    const [mine, theirs] = [news(t), news(other)]
    if (mine.length !== theirs.length) return false
    return mine.every((r) => { const i = theirs.findIndex((o) => told.every((c) => alike(r[c.name] ?? null, o[c.name] ?? null))); if (i < 0) return false; theirs.splice(i, 1); return true })
  })
}

/** What puts every row back. Null when some of it cannot be told, or a trigger would act once more. */
export function backOf(done: Rehearsed): { detail: TableDetail; changes: RowChange[] }[] | null {
  if (done.notes.length || done.tables.some((t) => t.gap || (t.byTrigger && t.rows.length) || t.rows.some((r) => Object.values(r.before ?? {}).some((v) => v !== null && /… \(\d+ bytes\)$/.test(v))))) return null
  const keyOf = (r: Row, d: TableDetail): Record<string, string> | null => { const e = d.rowKey.map((k) => [k, r[k]] as const); return e.every(([, v]) => typeof v === 'string') ? Object.fromEntries(e) as Record<string, string> : null }
  const parts = { delete: [] as { detail: TableDetail; changes: RowChange[] }[], insert: [] as { detail: TableDetail; changes: RowChange[] }[], update: [] as { detail: TableDetail; changes: RowChange[] }[] }
  for (const { detail, rows } of done.tables) {
    const own = detail.columns.filter((c) => !c.generated || c.autoIncrement).map((c) => c.name)
    const changes = { delete: [] as RowChange[], insert: [] as RowChange[], update: [] as RowChange[] }
    for (const { kind, before, after } of rows) {
      const key = keyOf(after ?? before!, detail)
      if (!key) return null
      if (kind === 'added') changes.delete.push({ type: 'delete', key, before: after! })
      else if (kind === 'removed') changes.insert.push({ type: 'insert', values: Object.fromEntries(own.map((n) => [n, before![n]!])) })
      else {
        const names = own.filter((n) => before![n] !== after![n])
        if (names.length) changes.update.push({ type: 'update', key, set: Object.fromEntries(names.map((n) => [n, before![n]!])), before: Object.fromEntries(names.map((n) => [n, after![n]!])) })
      }
    }
    for (const what of ['delete', 'insert', 'update'] as const) if (changes[what].length) parts[what].push({ detail, changes: changes[what] })
  }
  // Tables are listed with those that others point at first. New rows go the other way round.
  const all = [...parts.delete.toReversed(), ...parts.insert, ...parts.update]
  return all.length ? all : null
}

/** Turns what puts rows back into what was done to them. */
export function changedBy(back: { detail: TableDetail; changes: RowChange[] }[]): RehearsedTable[] {
  const tables = new Map<string, RehearsedTable>()
  for (const { detail, changes } of back) {
    const names = detail.columns.map((c) => c.name).filter((n) => changes.some((c) => (c.type === 'insert' ? n in c.values : n in c.key || (c.type === 'update' && n in c.set) || (c.type === 'delete' && n in (c.before ?? {})))))
    const cells = (row: Record<string, Cell | undefined>): (string | null)[] => names.map((n) => { const v = row[n]; return v === undefined || v === null ? null : isClipped(v) ? v.preview : v })
    const rows = changes.map((c): RehearsedRow => (c.type === 'insert' ? { kind: 'removed', before: cells(c.values), after: null } : c.type === 'delete' ? { kind: 'added', before: null, after: cells({ ...c.key, ...c.before }) } : { kind: 'changed', before: cells({ ...c.key, ...c.set }), after: cells({ ...c.key, ...c.before }) }))
    const count = (kind: RehearsedRow['kind']): number => rows.filter((r) => r.kind === kind).length
    const at = JSON.stringify([detail.schema, detail.name, names])
    const old = tables.get(at)
    tables.set(at, {
      schema: detail.schema, name: detail.name, columns: names, changed: count('changed') + (old?.changed ?? 0), added: count('added') + (old?.added ?? 0), removed: count('removed') + (old?.removed ?? 0),
      rows: [...(old?.rows ?? []), ...rows].slice(0, 200),
    })
  }
  return [...tables.values()]
}

const SHOWN = 200
/** What the person sees of it. */
export function reportOf(done: Rehearsed, token: string): Rehearsal {
  return {
    token, ms: done.ms, statements: done.statements, notes: done.notes,
    tables: done.tables.map(({ detail, rows, why, gap }) => {
      const count = (kind: RehearsedRow['kind']): number => rows.filter((r) => r.kind === kind).length
      const cells = (row: Row | null): (string | null)[] | null => row && detail.columns.map((c) => row[c.name] ?? null)
      return {
        schema: detail.schema, name: detail.name, columns: detail.columns.map((c) => c.name), changed: count('changed'), added: count('added'), removed: count('removed'),
        rows: rows.slice(0, SHOWN).map((r) => ({ kind: r.kind, before: cells(r.before), after: cells(r.after) })), ...(why ? { why } : {}), ...(gap ? { gap } : {}),
      }
    }),
  }
}

type Find = Tools['find']
interface Kept { workspace: Changes; database: string; sql: string; find: Find; done: Rehearsed; back?: { detail: TableDetail; changes: RowChange[] }[] }
interface Changes {
  rehearse(database: string, sql: string, find: Find, signal: AbortSignal, keep?: (now: Rehearsed) => boolean): Promise<Rehearsed>
  applyAll(key: string, database: string, groups: { detail: TableDetail; changes: RowChange[] }[]): Promise<number>
}
/** The newest rehearsals, so that one can be made for real. They hold rows, so only a few are kept. */
export class Rehearsals<W extends Changes> {
  private readonly kept = new Map<string, Kept & { workspace: W }>()
  private keep(one: Kept & { workspace: W }): Rehearsal {
    const token = crypto.randomUUID()
    this.kept.set(token, one)
    for (const old of [...this.kept.keys()].slice(0, -10)) this.kept.delete(old)
    return reportOf(one.done, token)
  }
  async start(workspace: W, database: string, sql: string, find: Find): Promise<Rehearsal> {
    return this.keep({ workspace, database, sql, find, done: await workspace.rehearse(database, sql, find, new AbortController().signal) })
  }
  /** What a rehearsal was about. */
  about(token: string): { workspace: W; database: string; sql: string } {
    const one = this.kept.get(token)
    if (!one || one.done.kept) throw new DbError('This rehearsal is too old. Rehearse the change once more.')
    return one
  }
  async apply(token: string, undoable: boolean): Promise<Rehearsal> {
    this.about(token)
    const { done: seen, back: _back, ...one } = this.kept.get(token)!
    const done = await one.workspace.rehearse(one.database, one.sql, one.find, new AbortController().signal, (now) => sameOutcome(seen, now))
    this.kept.delete(token)
    if (!done.kept) return { ...this.keep({ ...one, done }), differs: true }
    const back = undoable ? backOf(done) : null
    return { ...this.keep({ ...one, done, ...(back ? { back } : {}) }), applied: true, rows: countOf(done), ...(back ? { canUndo: true } : {}) }
  }
  /** What puts the rows of a saved change back. */
  back(token: string): { detail: TableDetail; changes: RowChange[] }[] | null { return this.kept.get(token)?.back ?? null }
  /** Where a rehearsal or a saved change was made. */
  place(token: string): W {
    const one = this.kept.get(token)
    if (!one) throw new DbError('This change can no longer be undone.')
    return one.workspace
  }
  async undo(token: string): Promise<number> {
    const one = this.kept.get(token)
    if (!one?.back) throw new DbError('This change can no longer be undone.')
    const count = await one.workspace.applyAll('rehearsal', one.database, one.back)
    this.kept.delete(token)
    return count
  }
}
/** How many rows the statements said they changed. */
export const countOf = (done: Rehearsed): number => done.counts.reduce<number>((sum, n) => sum + (n ?? 0), 0)
