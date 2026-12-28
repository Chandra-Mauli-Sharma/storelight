import { join } from 'node:path'
import type { StreamSink } from '../core/driver'
import { DbError, toErrorInfo } from '../core/errors'
import { writeSheet } from '../core/sheets'
import { Workspace } from '../core/workspace'
import { CARD_ROWS, numberOf } from '../shared/dashboard'
import { announce, dueAt, fileNameFor, MAX_SCHEDULES, scheduleProblem, wrongText, type Schedule, type ScheduleRun } from '../shared/schedule'
import { splitStatements } from '../shared/sql'
import type { Cell, ConnectionProfile, ResultColumn, Secrets } from '../shared/types'
import { writeExport } from './exportFile'
import { inFolder, JsonFile } from './store'

const TICK_MS = 10_000
const RUN_LIMIT_MS = 10 * 60_000

export interface ScheduleHost {
  profile(id: string): ConnectionProfile
  /** The password from the keychain or from a connection that is open, or null when there is none. */
  secrets(id: string): Promise<Secrets | null>
  /** `to` are the places that hear it too, and `file` goes along where that is wanted. */
  tell(title: string, body: string, to?: string[], file?: string): void
  changed(): void
}

/** Runs queries at their times while the app is open. One that was missed runs when the app opens again. */
export class Scheduler {
  private readonly file: JsonFile<Schedule[]>
  private readonly running = new Map<string, { job: AbortController; done: Promise<ScheduleRun> }>()
  private timer: NodeJS.Timeout | null = null

  constructor(folder: string, private readonly host: ScheduleHost) {
    this.file = new JsonFile<Schedule[]>(inFolder(folder, 'schedules.json'), [], (raw) => {
      if (!Array.isArray(raw)) throw new Error('Expected a list')
      return raw as Schedule[]
    })
  }

  start(): void {
    // Looks at the clock often, because a timer for the next run would be late after the computer slept.
    this.timer ??= setInterval(() => this.tick(), TICK_MS)
  }

  list(): (Schedule & { running: boolean })[] {
    return this.file.get().map((s) => ({ ...s, running: this.running.has(s.id) }))
  }
  get(id: string): Schedule | undefined {
    return this.file.get().find((s) => s.id === id)
  }

  async save(raw: Schedule): Promise<void> {
    const { id, name, connectionId, database, sql, repeat, tell, limit, save, checks, on, send, attach, sheet } = raw
    const problem = scheduleProblem(raw, this.host.profile(connectionId).engine)
    if (problem) throw new DbError(problem)
    const all = this.file.get()
    const before = all.find((s) => s.id === id)
    if (!before && all.length >= MAX_SCHEDULES) throw new DbError(`There can be up to ${MAX_SCHEDULES} schedules.`)
    const next: Schedule = {
      id, name: name.trim().slice(0, 200), connectionId, database, sql, repeat: 'minutes' in repeat ? { minutes: repeat.minutes } : { time: repeat.time, days: [...repeat.days].sort() },
      tell, ...(send?.length ? { send: [...new Set(send.map(String))] } : {}), ...(attach && save ? { attach: true } : {}), ...(tell === 'above' || tell === 'below' ? { limit: limit!.trim() } : {}), save: save && { folder: save.folder, format: save.format, replace: save.replace }, ...(sheet && !save ? { sheet: { link: sheet.link.trim(), key: sheet.key.trim(), tab: sheet.tab.trim() } } : {}), ...(checks ? { checks: { schema: checks.schema, table: checks.table } } : {}), on, since: Date.now(), ...(before?.last ? { last: before.last } : {}),
    }
    await this.file.set([...all.filter((s) => s.id !== id), next].sort((a, b) => a.name.localeCompare(b.name)))
    this.host.changed()
  }

  async remove(id: string): Promise<void> {
    await this.file.set(this.file.get().filter((s) => s.id !== id))
    this.running.get(id)?.job.abort()
    this.host.changed()
  }

  tick(now = Date.now()): void {
    for (const s of this.file.get()) if (dueAt(s) <= now) void this.run(s.id)
  }

  /** Runs one now. A second call while it runs gives the same answer. */
  run(id: string): Promise<ScheduleRun> {
    const busy = this.running.get(id)
    if (busy) return busy.done
    const s = this.get(id)
    if (!s) return Promise.reject(new DbError('This schedule no longer exists.'))
    const job = new AbortController()
    const done = this.perform(s, job).then(async (run) => {
      this.running.delete(id)
      const now = this.get(id)
      if (now) {
        const { body, told } = announce(now, run)
        const { told: _old, ...rest } = now
        await this.file.set(this.file.get().map((x) => (x.id === id ? { ...rest, last: run, ...(told === undefined ? {} : { told }) } : x))).catch(() => {})
        if (body) this.host.tell(now.name, body, now.send, now.attach ? run.file : undefined)
      }
      this.host.changed()
      return run
    })
    this.running.set(id, { job, done })
    this.host.changed()
    return done
  }

  private async perform(s: Schedule, job: AbortController): Promise<ScheduleRun> {
    const at = Date.now()
    const started = performance.now()
    let rows = 0
    let columns: ResultColumn[] = []
    let first: Cell[] | undefined
    const late = setTimeout(() => job.abort(), RUN_LIMIT_MS)
    let workspace: Workspace | null = null
    const result = (more: Partial<ScheduleRun> = {}): ScheduleRun => ({ at, ms: Math.round(performance.now() - started), rows, value: first ? numberOf(columns, [first]) : null, ...more })
    try {
      const profile = this.host.profile(s.connectionId)
      const problem = scheduleProblem(s, profile.engine)
      if (problem) throw new DbError(problem)
      const secrets = await this.host.secrets(s.connectionId)
      if (!secrets) throw new DbError(`${profile.name} has no saved password. Open the connection, or save its password.`)
      workspace = new Workspace({ ...profile, readOnly: true, statementTimeoutMs: Math.min(profile.statementTimeoutMs || RUN_LIMIT_MS, RUN_LIMIT_MS) }, secrets)
      const sql = splitStatements(s.sql, profile.engine)[0]!.sql
      const open = workspace
      if (!s.save && !s.sheet) {
        const set = await open.readOnce('schedule', s.database, sql, CARD_ROWS, job.signal)
        rows = set.rows.length
        columns = set.columns
        first = set.rows[0]
        return result(s.checks && rows ? { wrong: wrongText(set.rows) } : {})
      }
      const read = (sink: StreamSink): Promise<void> => open.export(s.database, sql, {
        columns: (c) => { columns = c; return sink.columns(c) },
        rows: (batch) => { first ??= batch[0]; rows += batch.length; return sink.rows(batch) },
      }, job.signal)
      if (!s.save) return result({ sheet: (await writeSheet(s.sheet!, true, job.signal, read)).url })
      const path = join(s.save.folder, fileNameFor(s, at))
      await writeExport({ path, format: s.save.format, engine: profile.engine, table: null, jobId: crypto.randomUUID() }, job, read)
      return result({ file: path })
    } catch (error) {
      const { message } = toErrorInfo(error)
      return result({ error: job.signal.aborted && performance.now() - started >= RUN_LIMIT_MS - 1000 ? 'It took more than 10 minutes.' : message })
    } finally {
      clearTimeout(late)
      await workspace?.close().catch(() => {})
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    for (const { job } of this.running.values()) job.abort()
    await Promise.all([...this.running.values()].map((r) => r.done.catch(() => {})))
    await this.file.settled()
  }
}
