import { userInfo } from 'node:os'
import { addRun, changeRun, createHistory, HISTORY, historyFrom, historyTable, isWhole, OTHER_TOOLS, ranBefore, readHistory, removeRun, statementsOf, type MigrationFile, type MigrationRun } from '../shared/migrations'
import { literal, quoteIdent } from '../shared/sql'
import type { ConnectionProfile, Engine } from '../shared/types'
import type { DbSession } from './driver'
import { DbError, toErrorInfo } from './errors'

type Rows = { columns: string[]; rows: unknown[][] }
const read = async (session: DbSession, sql: string): Promise<Rows> => {
  const sets = await session.execute(sql, { maxRows: 100_000 })
  return { columns: sets[0]?.columns.map((c) => c.name) ?? [], rows: sets[0]?.rows ?? [] }
}

/** Where names without a schema go, which is where the history is kept. A file can change this, so the history is always named in full. */
async function placeOf(session: DbSession, engine: Engine, schema: string): Promise<string> {
  if (engine === 'oracle') { await session.execute(`ALTER SESSION SET CURRENT_SCHEMA = ${quoteIdent(schema, engine)}`, { maxRows: 0 }); return schema }
  if (engine === 'sqlite') return 'main'
  const sql = engine === 'mysql' ? 'SELECT DATABASE()' : engine === 'mssql' ? 'SELECT SCHEMA_NAME()' : 'SELECT current_schema()'
  const place = (await read(session, sql)).rows[0]?.[0]
  if (typeof place !== 'string' || !place) throw new DbError('This connection has no schema that new tables go into, so there is no place for the history.')
  return place
}
/** Which of the tables that hold a history are there. */
async function historiesIn(session: DbSession, engine: Engine, place: string): Promise<string[]> {
  const names = [HISTORY, ...Object.keys(OTHER_TOOLS)]
  const list = names.map((n) => literal(n, 'text', engine)).join(', ')
  const sql = engine === 'sqlite' ? `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${list})`
    : engine === 'oracle' ? `SELECT table_name FROM all_tables WHERE owner = ${literal(place, 'text', engine)} AND LOWER(table_name) IN (${list})`
      : `SELECT table_name FROM information_schema.tables WHERE table_schema = ${literal(place, 'text', engine)} AND table_name IN (${list})`
  return (await read(session, sql)).rows.map((r) => String(r[0]))
}

export interface History { runs: MigrationRun[]; other: { tool: string; names: string[] } | null }
/** What ran on this database, and what another tool says it ran before that. */
export async function readRuns(session: DbSession, engine: Engine, schema: string, files: string[]): Promise<History> {
  const place = await placeOf(session, engine, schema)
  const tables = await historiesIn(session, engine, place)
  const runs = tables.some((t) => t.toLowerCase() === HISTORY) ? historyFrom((await read(session, readHistory(historyTable(place, engine)))).rows) : []
  const known = new Set(runs.map((r) => r.name))
  for (const table of tables) {
    const tool = OTHER_TOOLS[table.toLowerCase()]
    if (!tool) continue
    const order = table.toLowerCase() === 'goose_db_version' ? ' ORDER BY id' : ''
    const { columns, rows } = await read(session, `SELECT * FROM ${quoteIdent(place, engine)}.${quoteIdent(table, engine)}${order}`)
    const names = ranBefore(table.toLowerCase(), columns, rows, files).filter((n) => !known.has(n))
    if (names.length) return { runs, other: { tool, names } }
  }
  return { runs, other: null }
}

/** Changes the history and the database of one connection. The session belongs to this alone, because a file can leave settings behind. */
export class Migrator {
  private constructor(private readonly session: DbSession, private readonly engine: Engine, private readonly place: string, private readonly by: string) {}
  static async open(session: DbSession, profile: ConnectionProfile, schema: string): Promise<Migrator> {
    const { engine } = profile
    const place = await placeOf(session, engine, schema)
    let by = profile.user
    if (!by) try { by = userInfo().username } catch { by = '' }
    const own = new Migrator(session, engine, place, by.slice(0, 100))
    if (!(await historiesIn(session, engine, place)).some((t) => t.toLowerCase() === HISTORY)) {
      try { await own.send(createHistory(own.table, engine)) } catch (error) {
        // Someone else can have made it in the same moment.
        if (!(await historiesIn(session, engine, place)).some((t) => t.toLowerCase() === HISTORY)) throw error
      }
    }
    return own
  }
  private get table(): string { return historyTable(this.place, this.engine) }
  private async send(sql: string): Promise<void> { await this.session.execute(sql, { maxRows: 0 }) }
  private run(file: Pick<MigrationFile, 'name' | 'checksum'>, state: MigrationRun['state'], ms = 0, note = ''): MigrationRun {
    return { name: file.name, checksum: file.checksum, at: new Date().toISOString(), by: this.by, ms: Math.round(ms), state, note }
  }
  private async find(name: string): Promise<MigrationRun | undefined> {
    return historyFrom((await read(this.session, `${readHistory(this.table)} WHERE name = ${literal(name, 'text', this.engine)}`)).rows)[0]
  }

  /** Says that a file is done without running it, for a database that has the change already. */
  async mark(files: Pick<MigrationFile, 'name' | 'checksum'>[]): Promise<void> {
    for (const file of files) await this.send(await this.find(file.name) ? changeRun(this.table, this.run(file, 'marked'), this.engine) : addRun(this.table, this.run(file, 'marked'), this.engine))
  }
  /** Forgets that a file ran, without taking its change back. */
  async forget(names: string[]): Promise<void> { for (const name of names) await this.send(removeRun(this.table, name, this.engine)) }

  /** Runs a file, or takes it back. What fails is undone where the database can do that, and is otherwise kept in the history with the place where it stopped. */
  async apply(file: MigrationFile, back: boolean): Promise<void> {
    const { engine } = this
    const sql = back ? file.down : file.up
    const statements = sql === null ? [] : statementsOf(sql, engine)
    if (back && !statements.length) throw new DbError(`${file.name} does not say how to take it back. Write that below a line with -- migrate:down.`)
    const before = await this.find(file.name)
    if (!back && (before?.state === 'done' || before?.state === 'marked')) throw new DbError(`${file.name} has run already, ${before.by ? `by ${before.by}, ` : ''}at ${before.at}. Refresh to see it.`, { code: 'ALREADY_RUN' })
    if (back && !before) throw new DbError(`${file.name} has not run here, so there is nothing to take back. Refresh to see it.`, { code: 'NOT_RUN' })
    const whole = isWhole(sql!, engine) && !(engine === 'sqlite' && this.session.atomic === false)
    const started = performance.now()
    let done = 0
    if (whole) await this.send('BEGIN')
    try {
      // Written first, so that of two people who start the same file at the same time only one goes on.
      const now = this.run(file, 'running')
      try { await this.send(before ? changeRun(this.table, now, engine) : addRun(this.table, now, engine)) } catch (error) {
        if (!before && /duplicate|unique|primary key/i.test(toErrorInfo(error).message)) throw new DbError(`Someone else is running ${file.name}, or has just done so. Refresh to see it.`, { code: 'ALREADY_RUN' })
        throw error
      }
      for (const s of statements) {
        const sets = await this.session.execute(s.sql, { maxRows: 1 })
        if (sets.some((r) => r.cancelled)) throw new DbError('Stopped.', { code: 'CANCELLED' })
        done++
      }
      if (!whole && this.session.inTransaction) await this.send('COMMIT')
      await this.send(back ? removeRun(this.table, file.name, engine) : changeRun(this.table, this.run(file, 'done', performance.now() - started), engine))
      if (whole) await this.send('COMMIT')
    } catch (error) {
      if (error instanceof DbError && error.info.code === 'ALREADY_RUN') { if (whole && this.session.alive) await this.send('ROLLBACK').catch(() => {}); throw error }
      const { position, message, ...info } = toErrorInfo(error)
      const place = done < statements.length ? `statement ${done + 1} of ${statements.length}` : 'the end'
      const own = this.session.inTransaction || whole
      if (own && this.session.alive) await this.send('ROLLBACK').catch(() => {})
      const kept = whole ? 'Nothing of it was saved.' : done ? `${done === 1 ? 'The statement' : `The ${done} statements`} before it may have been saved, because ${engine === 'mysql' ? 'MySQL and MariaDB save' : engine === 'oracle' ? 'Oracle saves' : engine === 'sqlite' && this.session.atomic === false ? 'Cloudflare D1 saves' : 'this file saves'} each change at once.` : 'Nothing before it was changed.'
      if (!whole && this.session.alive) await this.send(changeRun(this.table, this.run(file, 'failed', performance.now() - started, `${back ? 'Taking it back stopped' : 'Stopped'} at ${place}: ${message}`), engine)).catch(() => {})
      const line = position === undefined || !statements[done] ? '' : ` Line ${sql!.slice(0, statements[done]!.start + position).split('\n').length} of the ${back ? 'way back' : 'file'}.`
      throw new DbError(`${file.name} stopped at ${place}. ${message}`, { ...info, detail: [`${kept}${line}`, info.detail, statements[done]?.sql.slice(0, 500)].filter(Boolean).join('\n') })
    }
  }
}
