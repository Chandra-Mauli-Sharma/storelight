/**
 * Goes through a function of PostgreSQL one line at a time, with the extension pldbgapi. The statement runs on one
 * connection, where the server holds it at each line. A second connection tells the server when to go on.
 */
import { canDebug, type DebugAnswer, type DebugEnd, type DebugRoutine, type DebugStart, type DebugStep, type DebugStop } from '../shared/debug'
import { literal, quoteIdent, readOnlyObjection, splitStatements } from '../shared/sql'
import type { Cell, DbObject, ResultSet } from '../shared/types'
import type { DbSession } from './driver'
import { DbError, toErrorInfo } from './errors'
import { PostgresSession } from './postgres'
import type { Workspace } from './workspace'

const ROWS = 200
const text = (cell: Cell | undefined): string => (typeof cell === 'string' ? cell : '')
const whole = (value: unknown): number => { const n = Number(value); if (!Number.isInteger(n)) throw new DbError('That is not a line.'); return n }
const rowsOf = async (session: DbSession, sql: string): Promise<Cell[][]> => (await session.execute(sql, { maxRows: 5000 }))[0]!.rows
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

/** The schema that holds the functions of the extension. */
const HOME = `(SELECT n.nspname FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pldbgapi')`

/** The name of a connection whose function is gone through, and the number of the lock that says that someone still does. */
const NAME = 'Storelight debugger'
const LOCK = 1_936_945_012

/**
 * Ends the functions that wait at a line for someone who is gone, such as an app that was killed. The server holds
 * them for good, with all of their locks, and ignores every request to stop them that does not come from a debugger.
 */
async function endForgotten(guide: PostgresSession, home: string): Promise<void> {
  const left = await guide.ask(`SELECT i FROM pg_catalog.pg_stat_get_backend_idset() i JOIN pg_catalog.pg_stat_activity a ON a.pid = pg_catalog.pg_stat_get_backend_pid(i)
    WHERE a.application_name = '${NAME}' AND a.datname = pg_catalog.current_database() AND a.state = 'active'
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_locks l WHERE l.locktype = 'advisory' AND l.classid = ${LOCK} AND l.objid = a.pid)`)
  if (!left.length) return
  // One that runs, instead of waiting, does not answer.
  await guide.execute("SET statement_timeout = '3s'", { maxRows: 0 })
  for (const [port] of left) await guide.ask(`SELECT ${home}.pldbg_abort_target(${home}.pldbg_attach_to_port(${whole(port)}))`).catch(() => {})
  await guide.execute('SET statement_timeout = 0', { maxRows: 0 })
}

/** Reads a function and says whether this server can go through it. */
export async function readRoutine(session: DbSession, schema: string, object: Pick<DbObject, 'name' | 'signature'>): Promise<DebugRoutine> {
  const [row] = await rowsOf(session, `SELECT p.oid::text, p.prosrc, l.lanname, p.prorettype = 'pg_catalog.trigger'::regtype, ${HOME},
      EXISTS (SELECT 1 FROM pg_catalog.pg_available_extensions WHERE name = 'pldbgapi'), (SELECT setting FROM pg_catalog.pg_settings WHERE name = 'shared_preload_libraries')
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace JOIN pg_catalog.pg_language l ON l.oid = p.prolang
    WHERE n.nspname = ${literal(schema, 'text', 'postgres')} AND p.proname = ${literal(object.name, 'text', 'postgres')}
      AND pg_catalog.pg_get_function_identity_arguments(p.oid) = ${literal(object.signature ?? '', 'text', 'postgres')}`)
  if (!row) throw new DbError(`${object.name} is not there any more.`)
  const [oid, source, language, trigger, home, available, loaded] = row
  const set = 'Whoever runs the server adds plugin_debugger to shared_preload_libraries and starts it again. A hosted database has this among its settings.'
  const problem = language !== 'plpgsql' ? { why: `Only code in PL/pgSQL can be gone through line by line. This is written in ${text(language)}.`, sql: '' }
    // Null when this account may not see the setting. Then the server says it itself.
    : typeof loaded === 'string' && !/\bplugin_debugger\b/.test(loaded) ? { why: `The debugger of PostgreSQL is not loaded on this server. ${available === 'true' ? '' : 'It is called pldebugger, and is installed first. '}${set}`, sql: '' }
    : !home && available === 'true' ? { why: 'This server has the debugger, but it is not added to this database.', sql: 'CREATE EXTENSION pldbgapi;' }
    : !home ? { why: `The debugger of PostgreSQL, called pldebugger, is not installed on this server. ${set}`, sql: '' } : null
  return { oid: text(oid), source: text(source), trigger: trigger === 'true', problem }
}

/** One run of a function that is gone through. */
export class Debugging {
  private readonly stopping = new AbortController()
  private target!: PostgresSession
  private guide!: PostgresSession
  private home = ''
  private session = 0
  private port = 0
  private frame = 0
  private busy = false
  /** Whether the function runs now, instead of waiting at a line. */
  private moving = false
  private over: DebugEnd | null = null
  private ended!: Promise<DebugEnd>
  private notices: string[] = []
  private readonly sources = new Map<string, string>()
  private readonly breaks = new Map<string, Set<number>>()
  /** The first statement of each function, which the server knows by the number -1 and not by its line. */
  private readonly firsts = new Map<string, number>()
  private depth = 1
  /** Ends once both connections are closed. */
  private closed: Promise<void> = Promise.resolve()
  private letGo = (): void => {}

  constructor(private readonly workspace: Workspace, private readonly database: string, private readonly plan: DebugStart) {}

  /** Runs the statement up to the first line of the function. */
  async start(): Promise<DebugAnswer> {
    const { engine, readOnly } = this.workspace.profile
    if (!canDebug(engine)) throw new DbError('Only functions of PostgreSQL can be gone through line by line.', { code: 'NOT_SUPPORTED' })
    const statements = splitStatements(this.plan.call, engine).map((s) => s.sql)
    if (!statements.length) throw new DbError('Write the statement that runs the function first.')
    const objection = readOnly ? statements.map((s) => readOnlyObjection(s, engine)).find((o) => o !== null) : null
    if (objection) throw new DbError(objection, { code: 'READ_ONLY' })
    return this.alone(async () => {
      await this.connect()
      try {
        const [home] = await this.guide.ask(`SELECT ${HOME}`)
        this.home = quoteIdent(text(home?.[0]), 'postgres')
        // The functions of the extension name its types without saying where they are.
        await this.guide.execute(`SET search_path = ${this.home}, pg_catalog`, { maxRows: 0 })
        await endForgotten(this.guide, this.home)
        const [mine] = await this.target.ask('SELECT pg_catalog.pg_backend_pid()')
        await this.guide.ask(`SELECT pg_catalog.pg_advisory_lock(${LOCK}, ${whole(mine?.[0])})`)
        await this.target.execute(`SET application_name = '${NAME}'`, { maxRows: 0 })
        for (const line of this.plan.lines) this.linesOf(this.plan.oid).add(whole(line))
        let found!: (port: number) => void
        const reached = new Promise<number>((done) => { found = done })
        this.target.heard = (message) => {
          const port = /^PLDBGBREAK:(\d+)$/.exec(message)
          if (port) found(Number(port[1]))
          else if (this.notices.length < 500) this.notices.push(message)
        }
        if (!this.plan.keep) await this.target.execute('BEGIN', { maxRows: 0 })
        await this.target.ask(`SELECT ${this.home}.pldbg_oid_debug(${whole(this.plan.oid)})`)
        this.ended = this.runAll(statements)
        const port = await Promise.race([reached, this.ended])
        if (typeof port !== 'number') return { end: port }
        this.port = port
        await this.attach()
        await this.tell(`SELECT * FROM ${this.home}.pldbg_wait_for_breakpoint(${this.session})`)
        const at = await this.look()
        const first = at.frames[0]!.line
        this.firsts.set(this.plan.oid, first)
        for (const line of at.lines) if (line !== first) await this.tell(this.breakSql('set', this.plan.oid, line))
        // Otherwise it would stop at the start of each later call too, such as for the next row of a trigger.
        if (!at.lines.includes(first)) await this.tell(this.breakSql('drop', this.plan.oid, first))
        return { at }
      } catch (error) {
        await this.end()
        throw error
      }
    })
  }

  /** Goes on to the next line, into the function that this line calls, or to the next line that is marked. */
  step(how: DebugStep): Promise<DebugAnswer> {
    return this.alone(async () => {
      const verb = { over: 'pldbg_step_over', into: 'pldbg_step_into', continue: 'pldbg_continue' }[how]
      if (!verb) throw new DbError('That is not a step.')
      if (this.frame) await this.choose(0)
      for (;;) {
        this.moving = true
        const going = this.tell(`SELECT * FROM ${this.home}.${verb}(${this.session})`).then(() => null)
        going.catch(() => {})
        // The server says nothing more to the second connection once the statement has ended.
        const end = await Promise.race([going.catch(async (error: unknown) => { const late = await Promise.race([this.ended, wait(500)]); if (late) return late; throw error }), this.ended])
        this.moving = false
        if (end) return { end }
        const at = await this.look()
        const [top] = at.frames
        if (how === 'into' && at.frames.length > this.depth && !this.firsts.has(top!.oid)) this.firsts.set(top!.oid, top!.line)
        this.depth = at.frames.length
        // A function that was stepped out of stops once more by itself.
        if (how !== 'continue' || at.lines.includes(top!.line)) return { at }
      }
    })
  }

  /** Looks at a function further out, which waits for the one that it called. */
  private async look(frame = 0): Promise<DebugStop> {
    if (frame !== this.frame) await this.choose(whole(frame))
    const frames = (await this.tell(`SELECT func::text, targetname, linenumber, args FROM ${this.home}.pldbg_get_stack(${this.session}) ORDER BY level`))
      .map(([oid, name, line, args]) => ({ oid: text(oid), name: text(name), line: Number(line), args: text(args) }))
    const here = frames[this.frame]!
    if (!this.sources.has(here.oid)) {
      const [source] = await this.tell(`SELECT ${this.home}.pldbg_get_source(${this.session}, ${whole(here.oid)})`)
      this.sources.set(here.oid, text(source?.[0]))
    }
    const variables = await this.tell(`SELECT name, pg_catalog.format_type(dtype, NULL), value, varclass, isconst, linenumber FROM ${this.home}.pldbg_get_variables(${this.session})`)
    return {
      frames, frame: this.frame, source: this.sources.get(here.oid)!, lines: [...this.linesOf(here.oid)], notices: this.notices,
      variables: variables.map(([name, type, value, kind, constant, line]) => ({ name: text(name), type: text(type), value: text(value), argument: kind === 'A', constant: constant === 'true', line: Number(line) })),
    }
  }

  lookAt(frame: number): Promise<DebugStop> { return this.alone(() => this.look(frame)) }

  mark(oid: string, line: number, on: boolean): Promise<void> {
    return this.alone(async () => {
      await this.tell(this.breakSql(on ? 'set' : 'drop', oid, whole(line)))
      if (on) this.linesOf(oid).add(line)
      else this.linesOf(oid).delete(line)
    })
  }

  /** Gives a variable another value, which may be an expression. */
  change(name: string, line: number, value: string): Promise<DebugStop> {
    return this.alone(async () => {
      const [done] = await this.tell(`SELECT ${this.home}.pldbg_deposit_value(${this.session}, ${literal(name, 'text', 'postgres')}, ${whole(line)}, ${literal(value, 'text', 'postgres')})`)
      if (done?.[0] !== 'true') throw new DbError(`${name} cannot have this value.`)
      return this.look(this.frame)
    })
  }

  /** Ends the statement where it is, takes back what it did unless that is to stay, and closes both connections. */
  async end(): Promise<void> {
    if (!this.over && this.port) {
      // The server would hold the function for good if both connections just went away.
      if (this.moving) await this.target.cancel().catch(() => {})
      else await this.tell(`SELECT ${this.home}.pldbg_abort_target(${this.session})`).catch(() => {})
      await Promise.race([this.ended, wait(3000)])
      if (!this.over && this.home) {
        this.guide.abandon()
        await this.workspace.apart(this.database, AbortSignal.timeout(8000), async (other) => {
          await (other as PostgresSession).ask(`SET search_path = ${this.home}, pg_catalog`)
          await endForgotten(other as PostgresSession, this.home)
        }).catch(() => {})
      }
    } else if (!this.over) await this.target?.cancel().catch(() => {})
    this.letGo()
    this.stopping.abort()
    await Promise.race([this.closed, wait(3000)])
  }

  private async alone<T>(work: () => Promise<T>): Promise<T> {
    if (this.over) throw new DbError('This has ended already. Start it again.')
    if (this.busy) throw new DbError('It is still running to the next line.', { code: 'BUSY' })
    this.busy = true
    try { return await work() } finally { this.busy = false }
  }

  /** Opens both connections, which stay until `letGo`. */
  private connect(): Promise<void> {
    const hold = new Promise<void>((done) => { this.letGo = done })
    return new Promise<void>((ready, failed) => {
      const { signal } = this.stopping
      // The one that waits for the other is closed last, or it would not hear that it can end.
      this.closed = this.workspace.apart(this.database, signal, (guide) => this.workspace.apart(this.database, signal, async (target) => {
        this.guide = guide as PostgresSession
        this.target = target as PostgresSession
        ready()
        await hold
      })).then(() => {}, failed)
    })
  }

  private async attach(): Promise<void> {
    const [row] = await this.tell(`SELECT ${this.home}.pldbg_attach_to_port(${this.port})`)
    this.session = whole(row?.[0])
  }

  private async runAll(statements: string[]): Promise<DebugEnd> {
    let result: ResultSet | null = null
    let error: DebugEnd['error'] = null
    try {
      for (const sql of statements) {
        const [set] = await this.target.execute(sql, { maxRows: ROWS })
        if (set!.columns.length || !result) result = set!
      }
    } catch (e) {
      error = toErrorInfo(e)
    }
    if (!this.plan.keep) await this.target.execute('ROLLBACK', { maxRows: 0 }).catch(() => {})
    this.over = { result, error, notices: this.notices, kept: this.plan.keep, reached: this.port > 0 }
    this.letGo()
    return this.over
  }

  private tell(sql: string): Promise<(string | null)[][]> { return this.guide.ask(sql) }
  private breakSql(what: 'set' | 'drop', oid: string, line: number): string { return `SELECT ${this.home}.pldbg_${what}_breakpoint(${this.session}, ${whole(oid)}, ${this.firsts.get(oid) === line ? -1 : line})` }
  private async choose(frame: number): Promise<void> {
    await this.tell(`SELECT * FROM ${this.home}.pldbg_select_frame(${this.session}, ${frame})`)
    this.frame = frame
  }
  private linesOf(oid: string): Set<number> {
    let lines = this.breaks.get(oid)
    if (!lines) this.breaks.set(oid, lines = new Set())
    return lines
  }
}
