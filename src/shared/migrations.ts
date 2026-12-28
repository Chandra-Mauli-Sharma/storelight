/** Migration files: the changes to a database, one file for each, kept in a folder and run in order. The database remembers which ran. */
import { checkChange, CHANGE_ENGINES, type ChangeEngine, type ChangeFinding } from './changeCheck'
import { literal, quoteIdent, splitStatements, tokenize } from './sql'
import type { ColumnKind, Engine } from './types'

export const HISTORY = 'storelight_migrations'

export interface MigrationFile {
  /** The name of the file, or of the folder that holds a migration.sql. This is what the history keeps. */
  name: string
  up: string
  /** What takes the change back, when the file or a file beside it says so. */
  down: string | null
  /** Of the first part only, so that one can add the way back later. */
  checksum: string
}
/** A row of the history. */
export interface MigrationRun {
  name: string
  checksum: string
  at: string
  by: string
  ms: number
  /** `marked` was never run by Storelight, `running` was not finished, and `failed` stopped in the middle. */
  state: 'done' | 'marked' | 'running' | 'failed'
  note: string
}
export interface Migration extends MigrationFile {
  /** `changed` ran, and the file is another one now. `gone` ran, and there is no file any more. */
  state: 'waiting' | 'done' | 'changed' | 'gone' | 'failed'
  /** It waits, although one that comes after it has run. */
  late: boolean
  run: MigrationRun | null
  findings: ChangeFinding[]
}
export interface Migrations {
  folder: string | null
  all: Migration[]
  /** Another tool that kept a history here, and which of the waiting files it ran. */
  other: { tool: string; names: string[] } | null
}

/** Sorts 2 before 10, and V1.2 before V1.10. */
export function inOrder(a: string, b: string): number {
  const parts = (name: string): string[] => versionOf(name).split(/[._-]/)
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const [m, n] = [BigInt(x[i] || 0), BigInt(y[i] || 0)]
    if (m !== n) return m < n ? -1 : 1
  }
  return a < b ? -1 : a > b ? 1 : 0
}
/** The number that a name starts with, as each of the usual tools writes it. */
export const versionOf = (name: string): string => /^[VU]?(\d+(?:[._]\d+)*(?=__|[._-]|$)|\d+)/i.exec(name)?.[1] ?? ''
/** What the change is about, in words. */
export const titleOf = (name: string): string => {
  const version = versionOf(name)
  return name.slice(name.indexOf(version) + version.length).replace(/\.sql$/i, '').replace(/\.up$/i, '').replace(/[._-]+/g, ' ').trim() || name
}

/** A line that starts the way back, as dbmate, goose and sql-migrate write it. */
const DOWN = /^[ \t]*--[ \t]*(?:migrate:down|\+goose[ \t]+down|\+migrate[ \t]+down)\b.*$/im
/** What a file does, and what takes it back. */
export function splitWays(text: string): { up: string; down: string | null } {
  const plain = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const at = DOWN.exec(plain)
  if (!at) return { up: plain.trim(), down: null }
  const down = plain.slice(at.index + at[0].length).trim()
  // The words of a new file, which nobody has filled in, are no way back.
  return { up: plain.slice(0, at.index).trim(), down: down.replace(/^[ \t]*--.*$/gm, '').trim() ? down : null }
}

/** Puts the files of a folder together: `texts` holds each .sql file by its path, with / between folders. */
export function readMigrations(texts: Map<string, string>, checksum: (text: string) => string): MigrationFile[] {
  const downs = new Map<string, string>()
  const out: MigrationFile[] = []
  for (const [path, text] of texts) {
    const parts = path.split('/')
    const file = parts.at(-1)!
    if (parts.length === 1 && /\.down\.sql$/i.test(file)) downs.set(file.replace(/\.down\.sql$/i, ''), splitWays(text).up)
    else if (parts.length === 1 && /^U\d[\d._]*__/i.test(file)) downs.set(`V${file.slice(1).replace(/\.sql$/i, '')}`, splitWays(text).up)
  }
  for (const [path, text] of texts) {
    const parts = path.split('/')
    const file = parts.at(-1)!
    // Prisma keeps a folder for each one.
    const name = parts.length === 2 && file.toLowerCase() === 'migration.sql' ? parts[0]! : parts.length === 1 ? file : null
    // Without a number nobody could say when it is its turn. This leaves out a schema.sql and the like.
    if (!name || !versionOf(name) || /\.down\.sql$/i.test(name) || /^U\d[\d._]*__/i.test(name)) continue
    const { up, down } = splitWays(text)
    const beside = downs.get(name.replace(/(?:\.up)?\.sql$/i, '')) ?? downs.get(name.replace(/\.sql$/i, '').replace(/^v/, 'V'))
    out.push({ name, up, down: down ?? (beside || null), checksum: checksum(up) })
  }
  return out.sort((a, b) => inOrder(a.name, b.name))
}

/** What each file is to this database. */
export function withHistory(files: MigrationFile[], history: MigrationRun[], engine: Engine): Migration[] {
  const runs = new Map(history.map((r) => [r.name, r]))
  const ran = files.filter((f) => runs.has(f.name))
  const last = ran.at(-1)?.name
  const checked = (CHANGE_ENGINES as readonly string[]).includes(engine)
  const out = files.map((f): Migration => {
    const run = runs.get(f.name) ?? null
    const state = !run ? 'waiting' : run.state === 'failed' || run.state === 'running' ? 'failed' : run.checksum !== f.checksum ? 'changed' : 'done'
    return { ...f, run, state, late: state === 'waiting' && last !== undefined && inOrder(f.name, last) < 0, findings: checked && (state === 'waiting' || state === 'failed') ? checkChange(f.up, engine as ChangeEngine) : [] }
  })
  const there = new Set(files.map((f) => f.name))
  for (const run of history) if (!there.has(run.name)) out.push({ name: run.name, up: '', down: null, checksum: run.checksum, run, state: 'gone', late: false, findings: [] })
  return out.sort((a, b) => inOrder(a.name, b.name))
}

/** The name for a new file, in the way of the ones that are there. `at` is written as a time when there are none, so that two people do not take the same number. */
export function nextName(names: string[], title: string, at: Date): { name: string; folder: boolean } {
  const words = title.trim().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s-]+/g, '_').toLowerCase().slice(0, 80) || 'change'
  const last = names.filter((n) => versionOf(n)).sort(inOrder).at(-1)
  const time = at.toISOString().replace(/\D/g, '').slice(0, 14)
  if (!last) return { name: `${time}_${words}.sql`, folder: false }
  const [, lead = '', first = '', gap = '_'] = /^([VU]?)(\d+)(?:[._]\d+)*(__|[_.-])?/i.exec(last) ?? []
  const number = first.length >= 12 ? time.slice(0, Math.max(12, Math.min(14, first.length))) : String(BigInt(first) + 1n).padStart(first.length, '0')
  const folder = !/\.sql$/i.test(last)
  return { name: `${lead}${number}${gap}${words}${folder ? '' : /\.up\.sql$/i.test(last) ? '.up.sql' : '.sql'}`, folder }
}
export const newFile = (up: string, down = ''): string => `${up.trim() || '-- Write the change here.'}\n\n-- migrate:down\n${down.trim() || '-- Write here what takes it back, or leave this out.'}\n`

/** What cannot be part of a transaction, or already handles one. */
const ALONE: Partial<Record<Engine, RegExp>> = {
  postgres: /^\s*(?:begin|start\s+transaction|commit|end|rollback|abort|vacuum|cluster\s*$|reindex\b.*\bconcurrently|(?:create|drop)\s+(?:unique\s+)?(?:index\s+concurrently|database|tablespace|subscription)|alter\s+(?:system|database\b.*\btablespace|subscription)|refresh\s+materialized\s+view\s+concurrently|alter\s+table\b[\s\S]*\bdetach\s+partition\b[\s\S]*\bconcurrently|call)\b/i,
  sqlite: /^\s*(?:begin|commit|end|rollback|savepoint|release|vacuum|attach|detach|pragma)\b/i,
  duckdb: /^\s*(?:begin|start\s+transaction|commit|end|rollback|abort|checkpoint|vacuum|attach|detach)\b/i,
  mssql: /^\s*(?:begin\s+(?:distributed\s+)?tran|commit|rollback|use\b|(?:create|alter|drop)\s+(?:database|fulltext)|backup|restore|reconfigure)/i,
}
/** Whether a file is saved as a whole or not at all. MySQL and Oracle save each change to a table at once, whatever one does. */
export function isWhole(sql: string, engine: Engine): boolean {
  const alone = ALONE[engine]
  if (!alone || /^[ \t]*--[ \t]*(?:storelight:[ \t]*no transaction|\+goose[ \t]+no transaction|.*\btransaction:false\b)/im.test(sql)) return false
  return !splitStatements(sql, engine).some((s) => alone.test(withoutComments(s.sql, engine)))
}
const withoutComments = (sql: string, engine: Engine): string => {
  let out = ''
  let at = 0
  for (const t of tokenize(sql, engine)) if (t.kind === 'comment') { out += `${sql.slice(at, t.start)} `; at = t.end }
  return out + sql.slice(at)
}
/** The statements of a part, without places where only a comment stands. */
export const statementsOf = (sql: string, engine: Engine): ReturnType<typeof splitStatements> => splitStatements(sql, engine).filter((s) => withoutComments(s.sql, engine).trim() !== '')

/* The history in the database */

const text = (engine: Engine, size: number): string => ({ oracle: `varchar2(${size} char)`, mssql: `nvarchar(${size})`, sqlite: 'text', duckdb: 'varchar' } as Partial<Record<Engine, string>>)[engine] ?? `varchar(${size})`
export const historyTable = (place: string, engine: Engine): string => `${place ? `${quoteIdent(place, engine)}.` : ''}${quoteIdent(engine === 'oracle' ? HISTORY.toUpperCase() : HISTORY, engine)}`
const COLUMNS = ['name', 'checksum', 'ran_at', 'ran_by', 'took_ms', 'state', 'note'] as const
/** The names of its columns are plain words, so that every kind of database can have the same ones. */
export const createHistory = (table: string, engine: Engine): string => `CREATE TABLE ${table} (name ${text(engine, 190)} NOT NULL PRIMARY KEY, checksum ${text(engine, 64)} NOT NULL, ran_at ${text(engine, 40)} NOT NULL, ran_by ${text(engine, 200)}, took_ms ${engine === 'oracle' ? 'number(12)' : 'bigint'} NOT NULL, state ${text(engine, 20)} NOT NULL, note ${text(engine, 1000)})`
export const readHistory = (table: string): string => `SELECT ${COLUMNS.join(', ')} FROM ${table}`
export const historyFrom = (rows: unknown[][]): MigrationRun[] => rows.map((r) => { const [name, checksum, at, by, ms, state, note] = r.map((v) => String(v ?? '')); return { name: name!, checksum: checksum!, at: at!, by: by!, ms: Number(ms) || 0, state: (['done', 'marked', 'running'].includes(state!) ? state : 'failed') as MigrationRun['state'], note: note === '-' ? '' : note! } })
const value = (v: string | number, engine: Engine, kind: ColumnKind = 'text'): string => literal(String(v), kind, engine)
export const addRun = (table: string, run: MigrationRun, engine: Engine): string => `INSERT INTO ${table} (${COLUMNS.join(', ')}) VALUES (${[value(run.name, engine), value(run.checksum, engine), value(run.at, engine), value(run.by || '?', engine), value(run.ms, engine, 'number'), value(run.state, engine), value(run.note || '-', engine)].join(', ')})`
export const changeRun = (table: string, run: MigrationRun, engine: Engine): string => `UPDATE ${table} SET checksum = ${value(run.checksum, engine)}, ran_at = ${value(run.at, engine)}, ran_by = ${value(run.by || '?', engine)}, took_ms = ${value(run.ms, engine, 'number')}, state = ${value(run.state, engine)}, note = ${value((run.note || '-').slice(0, 900), engine)} WHERE name = ${value(run.name, engine)}`
export const removeRun = (table: string, name: string, engine: Engine): string => `DELETE FROM ${table} WHERE name = ${value(name, engine)}`

/** Other tools that keep a history in the database, by its table. */
export const OTHER_TOOLS: Record<string, string> = { flyway_schema_history: 'Flyway', _prisma_migrations: 'Prisma', goose_db_version: 'goose', schema_migrations: 'dbmate, Rails or golang-migrate' }

/** Which of these files the history of another tool says it ran. */
export function ranBefore(table: string, columns: string[], rows: unknown[][], files: string[]): string[] {
  const all = rows.map((r) => Object.fromEntries(columns.map((c, i) => [c.toLowerCase(), r[i] === null || r[i] === undefined ? '' : String(r[i])])) as Record<string, string>)
  const yes = (v: string | undefined): boolean => /^(?:1|t|true)$/i.test(v ?? '')
  const plain = (v: string): string => v.split(/[._]/).map((p) => p.replace(/^0+(?=\d)/, '')).join('.')
  if (table === '_prisma_migrations') {
    const there = new Set(all.filter((r) => r['finished_at'] && !r['rolled_back_at']).map((r) => r['migration_name']))
    return files.filter((f) => there.has(f))
  }
  // golang-migrate only keeps the number it has reached.
  if (all.length && 'dirty' in all[0]!) return files.filter((f) => /^\d+$/.test(versionOf(f)) && !yes(all[0]!['dirty']) && BigInt(versionOf(f)) <= BigInt(all[0]!['version'] || 0))
  const there = new Set<string>()
  // goose adds a row for each step in either direction, and the last one counts.
  for (const r of all) {
    const version = plain(r['version'] ?? r['version_id'] ?? '')
    if (!version) continue
    if (('success' in r && !yes(r['success'])) || ('is_applied' in r && !yes(r['is_applied']))) there.delete(version)
    else there.add(version)
  }
  return files.filter((f) => there.has(plain(versionOf(f))))
}
