import { coverCell, personalColumns } from '../shared/personal'
import { AsyncLocalStorage } from 'node:async_hooks'
import { chmodSync, rmSync } from 'node:fs'
import net from 'node:net'
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio'
import { app } from 'electron'
import { checkUp } from '../core/checkup'
import { DbError, toErrorInfo } from '../core/errors'
import { backOf, countOf, reportOf, sameOutcome, type Rehearsed } from '../core/rehearse'
import { UNDO_ROWS, Workspace, type RowsBack } from '../core/workspace'
import { socketPath } from '../mcp/bridge'
import { createServer, type Caller, type Gateway, type NewCard, type ValueSearch } from '../mcp/server'
import type { CheckReport } from '../shared/checkup'
import type { ColumnSummary } from '../shared/columnSummary'
import { CARD_ROWS, suggestShow, widthFor, type Dashboard, type DashboardCard } from '../shared/dashboard'
import { fromMarkdown, type Notebook } from '../shared/notebook'
import type { Diagram } from '../shared/diagram'
import { explainSql, planStyle, readPlan, type PlanNode } from '../shared/plan'
import { affectedSql, undoableSql, type AffectedSql } from '../shared/affected'
import { detailWithoutHidden, hidesAnything, isHiddenColumn, isHiddenTable, NOTHING_HIDDEN, plainStar, privacyObjection, readNames, withoutHidden } from '../shared/privacy'
import { unknownNames } from '../shared/names'
import { hoursText, inHours, joinHidden, parseRules, ruleFor } from '../shared/aiRules'
import { limitsAnything, NO_LIMITS, TOOLS_TO_CHOOSE } from '../shared/aiLimits'
import { changeSql } from '../shared/rows'
import { aiReadObjection, judge, outsideObjection, redact, splitStatements, tokenize } from '../shared/sql'
import { dynamoPlace } from '../shared/dynamo'
import { hasSchemas, type AiStep, type Cell, type RehearsedRow, type RehearsedTable, type Affected, isClipped, isRelational, isSql, mainSchema, TRUST_MINUTES, TRUST_ROWS, type AiAccess, type AiLimits, type AiRule, type AiSettings, type UndoLook, type TableDetail, type Trust, type AiStatus, type ApprovalRequest, type ConnectionProfile, type FindRequest, type Hidden, type HistoryEntry, type Rehearsal, type ResultSet, type SavedQuery, type Secrets } from '../shared/types'
import { log } from './log'
import { inFolder, JsonFile } from './store'

const READ_TIMEOUT_MS = 30_000
const SEARCH_TIMEOUT_MS = 50_000
const APPROVAL_TIMEOUT_MS = 5 * 60_000
/** How many changes are kept so that they can be put back. */
const MAX_UNDOS = 100
/** What AI tools got to see is kept for a replay: this many answers, with so many rows each. */
const MAX_SEEN = 300
const SEEN_ROWS = 20

export interface AiHost {
  profiles(): ConnectionProfile[]
  /** Secrets from the keychain, or from a connection that is open now. */
  secrets(id: string): Promise<Secrets | null>
  remember(entries: HistoryEntry[]): Promise<void>
  savedQueries(): SavedQuery[]
  addDashboard(dashboard: Dashboard): Promise<void>
  addNotebook(notebook: Notebook): Promise<void>
  notify(channel: 'approval' | 'approval-ended' | 'open-query' | 'ai-changed' | 'assistant-text' | 'open-dashboard' | 'open-notebook' | 'open-schedules' | 'tool-question' | 'tool-question-ended' | 'schedules-changed' | 'live', value: unknown): void
  /** Brings the app to the front so that an approval is seen. */
  attention(): void
}

function parseAi(raw: unknown): AiSettings {
  const r = raw as Partial<AiSettings> | null
  const access: Record<string, AiAccess> = {}
  for (const [id, value] of Object.entries(r?.access ?? {})) if (value === 'read' || value === 'approve') access[id] = value
  const hidden: Record<string, Hidden> = {}
  const names = (value: unknown): string[] => (Array.isArray(value) ? value.filter((n): n is string => typeof n === 'string') : [])
  for (const [id, value] of Object.entries(r?.hidden ?? {})) {
    const h = { tables: readNames(names(value?.tables).join('\n')), columns: readNames(names(value?.columns).join('\n')) }
    if (hidesAnything(h) || value?.cover === true) hidden[id] = { ...h, ...(value?.cover === true ? { cover: true } : {}) }
  }
  const l = r?.limits
  const within = (value: unknown, low: number, high: number, usual: number): number => (typeof value === 'number' && Number.isInteger(value) ? Math.min(high, Math.max(low, value)) : usual)
  const limits: AiLimits = { rows: within(l?.rows, 1, NO_LIMITS.rows, NO_LIMITS.rows), seconds: within(l?.seconds, 1, NO_LIMITS.seconds, NO_LIMITS.seconds), // A tool that came later goes with the ones it is listed with.
    off: TOOLS_TO_CHOOSE.filter((t) => t.names.some((name) => names(l?.off).includes(name))).flatMap((t) => t.names) }
  const rules = parseRules(r?.rules)
  return { enabled: r?.enabled === true, access, ...(rules.length ? { rules } : {}), ...(Object.keys(hidden).length ? { hidden } : {}), ...(limitsAnything(limits) ? { limits } : {}) }
}

/** A change of a few rows outside production, which a person may choose not to be asked about for a while. */
/** Turns what puts rows back into what was done to them. */
function changedBy(back: RowsBack[]): RehearsedTable[] {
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

function isSmall(sql: string, profile: ConnectionProfile, dangers: string[], affects: Affected | undefined): boolean {
  if (profile.environment === 'production' || dangers.length || !isSql(profile.engine)) return false
  const { effect, verb } = judge(sql, profile.engine)
  if (effect !== 'write' || outsideObjection(sql, profile.engine)) return false
  // Only new rows that are written out, and that cannot replace others.
  if (verb === 'INSERT') return sql.length <= 20_000 && !tokenize(sql, profile.engine).some((t) => t.kind === 'word' && /^(?:SELECT|ON|TABLE|REPLACE|EXEC|EXECUTE)$/i.test(t.text))
  return (verb === 'UPDATE' || verb === 'DELETE') && affects !== undefined && Number(affects.rows) <= TRUST_ROWS
}

/** Serves MCP to local AI tools over a socket that only this user account can open. */
export class AiAccessServer implements Gateway {
  private readonly file: JsonFile<AiSettings>
  private readonly workspaces = new Map<string, Workspace>()
  private readonly sockets = new Map<net.Socket, string>()
  /** The AI tool whose request is being answered. */
  private readonly tool = new AsyncLocalStorage<string>()
  private readonly approvals = new Map<string, (allow: boolean, trust: boolean) => void>()
  private readonly trusts = new Map<string, Trust & { session: string }>()
  /** By the id in the history. They hold rows, so they are never written to disk. */
  /** Changes that wait for an answer, and what they did when the person rehearsed them. */
  private readonly waiting = new Map<string, { profile: ConnectionProfile; database: string; sql: string; seen?: Rehearsed }>()
  private readonly seen = new Map<string, { columns: string[]; rows: Cell[][] }>()
  private readonly undos = new Map<string, { connectionId: string; database: string; back: RowsBack[]; done: boolean }>()
  private server: net.Server | null = null
  private error: string | undefined

  constructor(
    private readonly folder: string,
    private readonly host: AiHost,
  ) {
    this.file = new JsonFile<AiSettings>(inFolder(folder, 'ai-access.json'), { enabled: false, access: {} }, parseAi)
  }

  status(): AiStatus {
    const status: AiStatus = {
      ...this.file.get(),
      trusts: this.trustsNow().map(({ session: _session, ...t }) => t),
      command: process.execPath,
      args: app.isPackaged ? ['--mcp'] : [app.getAppPath(), '--mcp'],
      clients: [...new Set([...this.sockets.values()].filter(Boolean))],
      temporaryLocation: process.execPath.includes('/AppTranslocation/') || process.execPath.startsWith('/Volumes/'),
    }
    if (this.error) status.error = this.error
    return status
  }

  async save(raw: AiSettings): Promise<AiStatus> {
    const next = parseAi(raw)
    await this.file.set(next)
    // Open sessions may hold more access than is now allowed.
    this.trusts.clear()
    await this.closeWorkspaces()
    if (next.enabled) await this.start()
    else await this.stop()
    return this.status()
  }

  async start(): Promise<void> {
    if (!this.file.get().enabled || this.server) return
    const path = socketPath(this.folder)
    // Only one copy of the app runs, so a socket found here is left over from a crash.
    if (process.platform !== 'win32') rmSync(path, { force: true })
    const server = net.createServer((socket) => this.accept(socket))
    const mask = process.umask(0o077)
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(path, resolve)
      })
      if (process.platform !== 'win32') chmodSync(path, 0o600)
      server.on('error', (error) => log('error', `AI access: ${error.message}`))
      this.server = server
      this.error = undefined
    } catch (error) {
      server.close()
      this.error = `MCP could not start. ${(error as Error).message}`
      log('error', this.error)
    } finally {
      process.umask(mask)
    }
  }

  async stop(): Promise<void> {
    for (const answer of this.approvals.values()) answer(false, false)
    for (const socket of this.sockets.keys()) socket.destroy()
    this.sockets.clear()
    const { server } = this
    this.server = null
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
    await this.closeWorkspaces()
  }

  async settled(): Promise<void> {
    await this.file.settled()
  }

  /** Called when a connection is edited or removed. */
  async forget(id: string, removed: boolean): Promise<void> {
    for (const key of [`${id}/read`, `${id}/write`]) {
      const workspace = this.workspaces.get(key)
      this.workspaces.delete(key)
      await workspace?.close()
    }
    if (removed && (this.file.get().access[id] || this.file.get().hidden?.[id])) {
      const { access: { [id]: _gone, ...access }, hidden: { [id]: _too, ...hidden } = {}, ...rest } = this.file.get()
      await this.file.set({ ...rest, access, hidden })
    }
  }

  answer(id: string, allow: boolean, trust: boolean): void {
    this.approvals.get(id)?.(allow, trust)
  }

  isOff(tool: string): boolean {
    return this.file.get().limits?.off.includes(tool) === true
  }
  allow(tool: string): void {
    if (this.isOff(tool)) throw new DbError(`The user turned ${tool} off in Storelight.`, { code: 'TURNED_OFF' })
  }
  private limits(): AiLimits {
    const all = this.file.get().limits ?? NO_LIMITS
    return { ...all, rows: Math.min(all.rows, this.rule()?.rows ?? all.rows) }
  }

  as<T>(client: string, work: () => T): T {
    return this.tool.run(client, () => { this.mayWork(); return work() })
  }
  /** What the person set for the tool that is being answered. Nothing, when the person does something here themselves. */
  private rule(): AiRule | undefined {
    return ruleFor(this.file.get().rules, this.tool.getStore())
  }
  private mayWork(): void {
    const rule = this.rule()
    if (rule?.blocked) throw new DbError('The user does not let this AI tool use Storelight.', { code: 'NOT_ALLOWED' })
    if (rule && !inHours(rule, new Date())) throw new DbError(`The user lets this AI tool work only ${hoursText(rule)}. Try again then.`, { code: 'NOT_NOW' })
  }
  /** Changes of a tool with a limit are counted while they run, and taken back when they reach further. */
  private guardChange(rule: AiRule | undefined, profile: ConnectionProfile, sql: string[], affects: (Affected | undefined)[]): void {
    if (rule?.changes === undefined) return
    const limit = `${rule.changes.toLocaleString('en-US')} ${rule.changes === 1 ? 'row' : 'rows'}`
    if (!isRelational(profile.engine)) throw new DbError(`The user lets this AI tool change at most ${limit} at once, which cannot be made sure of on ${profile.name}. Ask the user to do it.`, { code: 'TOO_MANY_ROWS' })
    if (sql.some((s) => judge(s, profile.engine).effect !== 'write')) throw new DbError(`The user lets this AI tool change only rows, at most ${limit} at once, and nothing else.`, { code: 'NOT_ALLOWED' })
    const known = affects.reduce((sum, a) => sum + Number(a?.rows ?? 0), 0)
    if (known > rule.changes) throw new DbError(`This would change ${known.toLocaleString('en-US')} rows. The user lets this AI tool change at most ${limit} at once.`, { code: 'TOO_MANY_ROWS' })
  }

  private trustsNow(): (Trust & { session: string })[] {
    for (const [id, t] of this.trusts) if (t.until <= Date.now()) this.trusts.delete(id)
    return [...this.trusts.values()]
  }
  /** Runs a change that waits for an answer, shows what becomes of every row, and takes it back. */
  async rehearse(id: string): Promise<Rehearsal> {
    const waits = this.waiting.get(id)
    if (!waits) throw new DbError('This question has ended.')
    waits.seen = await this.rehearsing(waits)
    return reportOf(waits.seen, id)
  }
  private async rehearsing({ profile, database, sql }: { profile: ConnectionProfile; database: string; sql: string }, keep?: (now: Rehearsed) => boolean): Promise<Rehearsed> {
    const workspace = await this.workspace(profile, 'write')
    return workspace.rehearse(database, sql, (names) => this.tableOf(workspace, profile, database, names), new AbortController().signal, keep)
  }
  /** Saves what the person saw, or nothing. */
  private async asSeen(seen: Rehearsed | undefined, most: number | undefined, request: ApprovalRequest, profile: ConnectionProfile, database: string, caller: Caller, asked: string, started: number, decision: 'approved' | 'trusted' = 'approved'): Promise<ResultSet[]> {
    const about = { decision, reason: request.reason }
    let tooMany = ''
    try {
      const done = await this.rehearsing({ profile, database, sql: request.sql }, (now) => {
        if (most !== undefined) {
          const reached = Math.max(countOf(now), now.tables.reduce((sum, t) => sum + t.rows.length, 0))
          if (reached > most) tooMany = `This changed ${reached.toLocaleString('en-US')} rows, with those that go along with it.`
          else if (now.notes.length || now.tables.some((t) => t.gap && t.why)) tooMany = 'How many rows this changes in all could not be told.'
          if (tooMany) return false
        }
        return !seen || sameOutcome(seen, now)
      })
      if (tooMany) throw new DbError(`${tooMany} The user lets this AI tool change at most ${most!.toLocaleString('en-US')} at once, so it was taken back and nothing was saved.`, { code: 'TOO_MANY_ROWS' })
      if (!done.kept) throw new DbError('The user looked at what this would change and allowed it, but the data has changed since then, so it would now do something else. Nothing was saved. You may ask again.', { code: 'CHANGED_SINCE' })
      const results = splitStatements(request.sql, profile.engine).map((s, i): ResultSet => ({ statement: s.sql, columns: [], rows: [], affected: done.counts[i] ?? null, insertId: null, durationMs: done.ms, truncated: false, cancelled: false, notices: [] }))
      const id = this.record(profile, request.database, asked, caller, started, { ...results.at(-1)!, affected: countOf(done) }, undefined, about)
      const back = backOf(done)
      if (back) this.keepUndo(id, profile, database, back)
      return results
    } catch (error) {
      this.record(profile, request.database, asked, caller, started, undefined, error, about)
      throw error
    }
  }
  endTrust(id: string): AiStatus {
    this.trusts.delete(id)
    return this.status()
  }

  /** What is still known about one entry of the history. */
  stepOf(id: string): Pick<AiStep, 'seen' | 'changed'> {
    const [seen, undo] = [this.seen.get(id), this.undos.get(id)]
    return { ...(seen ? { seen } : {}), ...(undo ? { changed: changedBy(undo.back) } : {}) }
  }
  undoState(id: string): HistoryEntry['undo'] {
    const found = this.undos.get(id)
    return found && (found.done ? 'done' : 'possible')
  }
  /** The statements that put the rows back. */
  undoSql(id: string): UndoLook {
    const u = this.undos.get(id)
    if (!u || u.done) throw new DbError('This change can no longer be undone.')
    const engine = this.engineOf(u.connectionId)
    const some = (type: 'insert' | 'delete', all: RowsBack[]): boolean => all.some((b) => b.changes.some((c) => c.type === type))
    return {
      sql: u.back.flatMap((b) => b.changes.map((c) => changeSql(c, b.detail, engine, true))), table: [...new Set(u.back.map((b) => b.detail.name))].join(', '),
      cascades: some('insert', u.back.filter((b) => b.detail.referencedBy.length > 0)), removes: some('delete', u.back), pointedAt: some('delete', u.back.filter((b) => b.detail.referencedBy.length > 0)),
    }
  }
  private engineOf(id: string): ConnectionProfile['engine'] {
    return this.host.profiles().find((p) => p.id === id)?.engine ?? 'mysql'
  }
  async undo(id: string): Promise<number> {
    const u = this.undos.get(id)
    const profile = this.host.profiles().find((p) => p.id === u?.connectionId)
    if (!u || u.done || !profile) throw new DbError('This change can no longer be undone.')
    const count = await (await this.workspace(profile, 'write')).applyAll('ai-undo', u.database, u.back)
    u.done = true
    return count
  }

  private async closeWorkspaces(): Promise<void> {
    const all = [...this.workspaces.values()]
    this.workspaces.clear()
    await Promise.all(all.map((w) => w.close()))
  }

  private accept(socket: net.Socket): void {
    this.sockets.set(socket, '')
    const session = crypto.randomUUID()
    socket.on('error', () => {})
    const handle = serveStdio(
      () => createServer(this, app.getVersion(), session, (name) => {
        if (!this.sockets.has(socket) || this.sockets.get(socket) === name) return
        this.sockets.set(socket, name)
        this.host.notify('ai-changed', this.status())
      }),
      { transport: new StdioServerTransport(socket, socket), onerror: (error) => log('warn', `AI access: ${error.message}`) },
    )
    socket.on('close', () => {
      void handle.close().catch(() => {})
      for (const [id, t] of this.trusts) if (t.session === session) this.trusts.delete(id)
      if (this.sockets.delete(socket)) this.host.notify('ai-changed', this.status())
    })
  }

  private shared(): { profile: ConnectionProfile; access: AiAccess }[] {
    const { access } = this.file.get()
    this.mayWork()
    const rule = this.rule()
    return this.host.profiles().flatMap((profile) => (access[profile.id] && (rule?.connections?.includes(profile.id) ?? true) ? [{ profile, access: rule?.readOnly ? 'read' as const : access[profile.id]! }] : []))
  }

  private find(connection: string): { profile: ConnectionProfile; access: AiAccess } {
    const all = this.shared()
    const byId = all.find((c) => c.profile.id === connection)
    const byName = all.filter((c) => c.profile.name.toLowerCase() === connection.trim().toLowerCase())
    if (byId) return byId
    if (byName.length > 1) throw new DbError(`More than one connection is called ${connection}. Use the id from list_connections.`)
    if (!byName[0]) throw new DbError(`No shared connection is called ${connection}. Use list_connections to see them.`)
    return byName[0]
  }

  private async workspace(profile: ConnectionProfile, mode: 'read' | 'write'): Promise<Workspace> {
    const key = `${profile.id}/${mode}`
    const existing = this.workspaces.get(key)
    if (existing) return existing
    const secrets = await this.host.secrets(profile.id)
    if (!secrets) {
      throw new DbError(`${profile.name} has no saved password. Ask the user to open this connection in Storelight, then try again.`, { code: 'PASSWORD_NEEDED' })
    }
    const raced = this.workspaces.get(key)
    if (raced) return raced
    const limit = profile.statementTimeoutMs || READ_TIMEOUT_MS
    const workspace = new Workspace(
      mode === 'read' ? { ...profile, readOnly: true, statementTimeoutMs: Math.min(limit, READ_TIMEOUT_MS) } : profile,
      secrets,
    )
    this.workspaces.set(key, workspace)
    return workspace
  }

  private record(profile: ConnectionProfile, database: string, sql: string, caller: Caller, started: number, set: ResultSet | undefined, error?: unknown, about?: Pick<HistoryEntry, 'decision' | 'reason'>): string {
    const entry: HistoryEntry = {
      id: crypto.randomUUID(), at: Date.now(), connectionId: profile.id, connectionName: profile.name, database, source: caller.client,
      sql: redact(sql, profile.engine).slice(0, 20_000), durationMs: performance.now() - started, ok: error === undefined, rows: set ? (set.affected ?? (set.columns.length ? set.rows.length : null)) : null,
    }
    if (caller.session) entry.session = caller.session
    if (set?.columns.length) {
      const shown = withoutHidden({ ...set, rows: set.rows.slice(0, SEEN_ROWS) }, this.hiddenOn(profile.id))
      this.seen.set(entry.id, { columns: shown.columns.map((c) => c.name), rows: shown.rows })
      for (const old of [...this.seen.keys()].slice(0, -MAX_SEEN)) this.seen.delete(old)
    }
    if (error !== undefined) entry.error = toErrorInfo(error).message
    Object.assign(entry, about)
    void this.host.remember([entry]).catch(() => {})
    return entry.id
  }

  hiddenOn(id: string): Hidden {
    return joinHidden(this.file.get().hidden?.[id] ?? NOTHING_HIDDEN, this.rule()?.hidden)
  }

  /** Stops a statement that mentions something private, or that could show it without a mention. */
  guard(profile: ConnectionProfile, sql: string): void {
    const objection = privacyObjection(sql, profile.engine, this.hiddenOn(profile.id))
    if (objection) throw new DbError(objection, { code: 'PRIVATE' })
  }

  private guardTable(profile: ConnectionProfile, table: string): void {
    if (isHiddenTable(this.hiddenOn(profile.id), table)) throw new DbError(`The user keeps ${table} private.`, { code: 'PRIVATE' })
  }

  /** Names the columns that a query may show in place of `*`. What comes out is checked like any other statement. */
  private async withoutStar(profile: ConnectionProfile, database: string, sql: string): Promise<string> {
    const hidden = this.hiddenOn(profile.id)
    const star = hidden.columns.length ? plainStar(sql, profile.engine) : null
    if (!star || star.table.length > 2) return sql
    try {
      const workspace = await this.workspace(profile, 'read')
      const { columns } = await workspace.describe(database, star.table.length === 2 ? star.table[0]! : await this.schemaFor(profile, database, ''), star.table.at(-1)!)
      const seen = columns.filter((c) => !isHiddenColumn(hidden, c.name))
      return seen.length ? star.naming(seen.map((c) => c.name)) : sql
    } catch {
      return sql
    }
  }

  /** Reads for an AI tool, which must not see what is private. */
  async readGuarded(profile: ConnectionProfile, database: string, sql: string, maxRows: number, caller: Caller): Promise<ResultSet> {
    const named = await this.withoutStar(profile, database, sql)
    this.guard(profile, named)
    return withoutHidden(await this.read(profile, database, named, maxRows, caller), this.hiddenOn(profile.id))
  }

  connections(): ReturnType<Gateway['connections']> {
    return this.shared().map(({ profile: p, access }) => ({
      id: p.id, name: p.name, engine: { mysql: 'MySQL or MariaDB', postgres: 'PostgreSQL', sqlite: 'SQLite', mssql: 'Microsoft SQL Server', mongodb: 'MongoDB', redis: 'Redis', clickhouse: 'ClickHouse', duckdb: 'DuckDB', elastic: 'Elasticsearch or OpenSearch', cassandra: 'Cassandra or ScyllaDB', dynamo: 'DynamoDB', influx: 'InfluxDB, asked in InfluxQL', neo4j: 'Neo4j, asked in Cypher', couch: 'CouchDB, asked with requests such as POST /orders/_find', oracle: 'Oracle Database', bigquery: 'BigQuery, which is paid for by what a query reads, so name only the columns you need', snowflake: 'Snowflake, whose warehouse is paid for while it runs, so name only the columns you need', trino: 'Trino, which reads several databases and files through one server, each as a catalog' }[p.engine], environment: p.environment, default_database: p.database,
      access: access === 'approve' && !p.readOnly ? 'Reads run at once. Changes need the user to approve them.' : 'Reads only',
      ...(hidesAnything(this.hiddenOn(p.id)) ? { note: 'The user keeps some tables or columns private. Name the columns you need in every query. SELECT * works on one table, and leaves them out.' } : {}),
    }))
  }

  async schemas(connection: string, database: string): ReturnType<Gateway['schemas']> {
    const { profile } = this.find(connection)
    const info = await (await this.workspace(profile, 'read')).info(database)
    return { databases: info.databases, schemas: hasSchemas(profile.engine) ? info.schemas : [] }
  }

  private async schemaFor(profile: ConnectionProfile, database: string, schema: string): Promise<string> {
    if (hasSchemas(profile.engine)) return schema || mainSchema(profile.engine, profile.engine === 'oracle' ? (await (await this.workspace(profile, 'read')).info(database)).schemas : [])
    if (profile.engine === 'sqlite') return 'main'
    if (profile.engine === 'couch') return 'server'
    if (profile.engine === 'elastic') return schema || database || 'cluster'
    if (profile.engine === 'dynamo') return dynamoPlace(profile.host)
    const name = database || schema || profile.database
    if (!name) throw new DbError('Name a database. Use list_schemas to see them.')
    return name
  }

  async objects(connection: string, database: string, schema: string): ReturnType<Gateway['objects']> {
    const { profile } = this.find(connection)
    const name = await this.schemaFor(profile, database, schema)
    return { schema: name, objects: (await (await this.workspace(profile, 'read')).catalog(database, (s) => s.listObjects(name))).filter((o) => o.kind !== 'trigger' && o.kind !== 'event' && !isHiddenTable(this.hiddenOn(profile.id), o.name)) }
  }

  async describe(connection: string, database: string, schema: string, table: string): ReturnType<Gateway['describe']> {
    const { profile } = this.find(connection)
    const name = await this.schemaFor(profile, database, schema)
    this.guardTable(profile, table)
    return detailWithoutHidden(await (await this.workspace(profile, 'read')).describe(database, name, table), this.hiddenOn(profile.id))
  }

  async overview(connection: string, database: string, schema: string): Promise<{ schema: string; diagram: Diagram }> {
    const { profile } = this.find(connection)
    if (profile.engine === 'redis') throw new DbError('get_schema does not work for Redis. Use list_tables to see its groups of keys.')
    if (profile.engine === 'couch') throw new DbError('get_schema does not work for CouchDB, whose databases have no links. Use list_tables and describe_table.')
    if (profile.engine === 'elastic') throw new DbError('get_schema does not work for Elasticsearch, whose indices have no links. Use list_tables and describe_table.')
    const name = await this.schemaFor(profile, database, schema)
    const { tables, keys } = await (await this.workspace(profile, 'read')).catalog(database, (s) => s.diagram(name))
    const hidden = this.hiddenOn(profile.id)
    const seen = (table: string, columns: string[]): boolean => !isHiddenTable(hidden, table) && !columns.some((c) => isHiddenColumn(hidden, c))
    return { schema: name, diagram: {
      tables: tables.filter((t) => seen(t.name, [])).map((t) => ({ ...t, columns: t.columns.filter((c) => !isHiddenColumn(hidden, c.name)) })),
      keys: keys.filter((k) => seen(k.table, k.columns) && seen(k.refTable, k.refColumns)),
    } }
  }

  async checkUp(connection: string, database: string, schema: string): Promise<{ schema: string; engine: ConnectionProfile['engine']; report: CheckReport }> {
    const { profile } = this.find(connection)
    if (!isSql(profile.engine)) throw new DbError('check_database is only for SQL databases.')
    const name = await this.schemaFor(profile, database, schema)
    const report = await (await this.workspace(profile, 'read')).catalog(database, (s) => checkUp(s, profile.engine, name))
    const seen = (table: string): boolean => !isHiddenTable(this.hiddenOn(profile.id), table)
    return { schema: name, engine: profile.engine, report: { ...report, tables: report.tables.filter((t) => seen(t.name)), indexes: report.indexes.filter((i) => seen(i.table)), keys: report.keys.filter((k) => seen(k.table) && seen(k.refTable)), counters: report.counters.filter((c) => seen(c.table)) } }
  }

  async summarize(connection: string, database: string, schema: string, table: string, column: string, caller: Caller): Promise<ColumnSummary> {
    const { profile } = this.find(connection)
    const workspace = await this.workspace(profile, 'read')
    const name = await this.schemaFor(profile, database, schema)
    this.guardTable(profile, table)
    if (isHiddenColumn(this.hiddenOn(profile.id), column)) throw new DbError(`The user keeps ${column} private.`, { code: 'PRIVATE' })
    const detail = await workspace.describe(database, name, table)
    const started = performance.now()
    const cancel = (): void => void workspace.cancel('ai-summary').catch(() => {})
    caller.signal.addEventListener('abort', cancel, { once: true })
    const note = `-- Counted the values of ${column} in ${name}.${table}`
    try {
      const summary = await workspace.summarizeColumn('ai-summary', database, { schema: name, table, filters: [], rawWhere: '', sort: null, limit: 1, offset: 0 }, detail, column)
      this.record(profile, database || profile.database, note, caller, started, undefined)
      if (!this.hiddenOn(profile.id).cover) return summary
      // Judged as the column of a result, whose rows are its values.
      const about = detail.columns.filter((c) => c.name === column)
      const [kind = null] = personalColumns(about, summary.top.map((t) => [t.value]), undefined, table)
      const text = (value: string | null): string | null => value === null ? null : String(coverCell(value, kind))
      return { ...summary, low: text(summary.low), high: text(summary.high), average: kind ? null : summary.average, top: summary.top.map((t) => ({ ...t, value: text(t.value)! })) }
    } catch (error) {
      this.record(profile, database || profile.database, note, caller, started, undefined, error)
      throw error
    } finally {
      caller.signal.removeEventListener('abort', cancel)
    }
  }

  /** Only the queries of shared connections, because the others would show what the person kept back. */
  savedQueries(): ReturnType<Gateway['savedQueries']> {
    const shared = new Map(this.shared().map(({ profile }) => [profile.id, profile.name]))
    return this.host.savedQueries().flatMap((q) => (q.connectionId && shared.has(q.connectionId) ? [{ name: q.name, connection: shared.get(q.connectionId)!, database: q.database, sql: q.sql }] : []))
  }

  async createDashboard(connection: string, database: string, name: string, cards: NewCard[], caller: Caller): Promise<{ name: string; cards: { title: string; shown_as: string }[] }> {
    const { profile } = this.find(connection)
    const made: DashboardCard[] = []
    for (const card of cards) {
      try {
        const set = await this.readGuarded(profile, database, card.sql, CARD_ROWS, caller)
        const show = card.show ?? suggestShow(set.columns, set.rows)
        made.push({ id: crypto.randomUUID(), title: card.title, connectionId: profile.id, database, sql: card.sql, show, width: widthFor(show) })
      } catch (error) {
        throw new DbError(`No dashboard was made, because the query of “${card.title}” did not work. ${toErrorInfo(error).message}`)
      }
    }
    await this.host.addDashboard({ id: crypto.randomUUID(), name, cards: made, every: null })
    return { name, cards: made.map((c) => ({ title: c.title, shown_as: c.show })) }
  }

  /** The queries in it are not run, so nothing in it can do harm before the person runs it. */
  async createNotebook(connection: string, database: string, name: string, markdown: string): Promise<{ name: string; queries: number }> {
    const { profile } = this.find(connection)
    const { cells } = fromMarkdown(markdown, profile.engine)
    const queries = cells.filter((c) => c.kind === 'query').length
    if (!queries) throw new DbError(`There is no query in it. Put each one in a code block that starts with \`\`\`${profile.engine === 'mongodb' ? 'js' : profile.engine === 'redis' ? 'redis' : profile.engine === 'elastic' ? 'es' : profile.engine === 'cassandra' ? 'cql' : profile.engine === 'neo4j' ? 'cypher' : profile.engine === 'couch' ? 'http' : profile.engine === 'influx' ? 'influxql' : profile.engine === 'dynamo' ? 'partiql' : 'sql'}.`)
    await this.host.addNotebook({ id: crypto.randomUUID(), name, connectionId: profile.id, database, cells })
    return { name, queries }
  }

  async query(connection: string, database: string, sql: string, maxRows: number, caller: Caller): Promise<ResultSet> {
    const limits = this.limits()
    const late = AbortSignal.timeout(limits.seconds * 1000)
    try {
      return await this.readGuarded(this.find(connection).profile, database, sql, Math.min(maxRows, limits.rows), { ...caller, signal: limits.seconds < NO_LIMITS.seconds ? AbortSignal.any([caller.signal, late]) : caller.signal })
    } catch (error) {
      if (late.aborted && limits.seconds < NO_LIMITS.seconds && !caller.signal.aborted) throw new DbError(`It took longer than ${limits.seconds} ${limits.seconds === 1 ? 'second' : 'seconds'}, which is the limit that the user set.`, { code: 'TOO_SLOW' })
      throw error
    }
  }

  /** Runs one read on a connection that the caller is allowed to use. */
  async read(profile: ConnectionProfile, database: string, sql: string, maxRows: number, caller: Caller): Promise<ResultSet> {
    const objection = aiReadObjection(sql, profile.engine)
    if (objection) throw new DbError(`${objection} run_query only accepts plain reads.`, { code: 'NOT_A_READ' })
    const [statement] = splitStatements(sql, profile.engine)
    const workspace = await this.workspace(profile, 'read')
    const started = performance.now()
    try {
      const set = await workspace.readOnce('ai', database, statement!.sql, maxRows, caller.signal)
      this.record(profile, database, sql, caller, started, set)
      return set
    } catch (error) {
      this.record(profile, database, sql, caller, started, undefined, error)
      throw await this.withNames(error, workspace, profile, database, sql)
    }
  }

  /** Adds the names that were most likely meant to an error about one that does not exist, so that a tool need not look around first. */
  private async withNames(error: unknown, workspace: Workspace, profile: ConnectionProfile, database: string, sql: string): Promise<unknown> {
    const { message, ...rest } = toErrorInfo(error)
    if (!isSql(profile.engine) || !/exist|unknown|invalid|no such|not found|cannot find|no table|ORA-009(?:04|42)/i.test(message)) return error
    try {
      const main = await this.schemaFor(profile, database, '')
      const hidden = this.hiddenOn(profile.id)
      const tables = Object.entries(await workspace.catalog(database, (s) => s.columnNames(main))).filter(([name]) => !isHiddenTable(hidden, name))
        .map(([name, columns]) => ({ schema: main, name, columns: columns.filter((c) => !isHiddenColumn(hidden, c)).map((c) => ({ name: c })) }))
      const meant = [...new Set(unknownNames(sql, profile.engine, { main, schemas: [main], tables, routines: [] }).flatMap((u) => (u.instead === undefined ? [] : [`${u.instead} instead of ${sql.slice(u.from, u.to)}`])))].slice(0, 5)
      return meant.length ? new DbError(`${message.replace(/[.\s]*$/, '')}. Did you mean ${meant.join(', or ')}?`, rest) : error
    } catch {
      return error // The first error says enough.
    }
  }

  async explain(connection: string, database: string, sql: string, caller: Caller): Promise<PlanNode[]> {
    const { profile } = this.find(connection)
    const { engine } = profile
    if (engine === 'cassandra') throw new DbError('explain_query does not work for Cassandra. A query is fast when it names the whole partition key.')
    if (engine === 'dynamo') throw new DbError('explain_query does not work for DynamoDB. A query is fast and cheap when it names the partition key of the table or of an index.')
    if (engine === 'couch') throw new DbError('explain_query does not work for CouchDB. Use run_query with POST /database/_explain and the body of the _find.')
    if (engine === 'influx') throw new DbError('explain_query does not work for InfluxDB. Use run_query with EXPLAIN before the SELECT.')
    if (!isSql(engine) && engine !== 'neo4j') throw new DbError('explain_query is only for SQL databases. For MongoDB, add .explain() to the command and use run_query.')
    const [statement] = splitStatements(sql, engine)
    // Whatever stands first would otherwise become an option of EXPLAIN, and ANALYZE runs the query.
    if (engine === 'neo4j' ? judge(sql, engine).effect !== 'read' || /^\s*(?:explain|profile|cypher|show)\b/i.test(sql) : !['SELECT', 'WITH'].includes(judge(sql, engine).verb)) throw new DbError(`Send one ${engine === 'neo4j' ? 'query that reads' : 'SELECT'}, without EXPLAIN before it.`, { code: 'NOT_A_READ' })
    const info = await (await this.workspace(profile, 'read')).info(hasSchemas(engine) ? database : '')
    const style = planStyle(info.flavor, info.version)
    const objection = aiReadObjection(sql, engine)
    if (objection) throw new DbError(objection, { code: 'NOT_A_READ' })
    this.guard(profile, sql)
    const set = await this.read(profile, database, explainSql(statement!.sql, style, false), 10_000, caller)
    if (set.rows.some((row) => row.some(isClipped))) throw new DbError('This plan is too long to be shown.')
    return readPlan(set.columns.map((c) => c.name), set.rows as (string | null)[][], style)
  }

  async findValue(connection: string, database: string, schema: string, request: FindRequest, caller: Caller): Promise<ValueSearch> {
    const { profile } = this.find(connection)
    if (profile.engine === 'redis') throw new DbError('find_value does not work for Redis. Use run_query with SCAN.')
    if (profile.engine === 'dynamo') throw new DbError('find_value does not work for DynamoDB, because AWS charges for every item it looks at. Use run_query with the column you expect.')
    if (profile.engine === 'cassandra') throw new DbError('find_value does not work for Cassandra, which cannot look inside every column. Use run_query with the column you expect, and ALLOW FILTERING if the table is small.')
    if (profile.engine === 'influx') throw new DbError('find_value does not work for InfluxDB. Use run_query with SHOW TAG VALUES, or a SELECT on the field you expect.')
    const workspace = await this.workspace(profile, 'read')
    const name = await this.schemaFor(profile, database, schema)
    const started = performance.now()
    const tables = (await workspace.catalog(database, (s) => s.listObjects(name))).filter((o) => o.kind === 'table' && !isHiddenTable(this.hiddenOn(profile.id), o.name)).sort((a, b) => (a.rowEstimate ?? 0) - (b.rowEstimate ?? 0))
    const result: ValueSearch = { schema: name, found: [], searched: 0, skipped: [] }
    const late = AbortSignal.timeout(SEARCH_TIMEOUT_MS)
    const cancel = (): void => void workspace.cancel('ai-find').catch(() => {})
    for (const signal of [late, caller.signal]) signal.addEventListener('abort', cancel, { once: true })
    try {
      for (const { name: table } of tables) {
        caller.signal.throwIfAborted()
        if (late.aborted) { result.skipped.push({ table, reason: 'There was no time left' }); continue }
        try {
          const found = await workspace.find('ai-find', database, detailWithoutHidden(await workspace.describe(database, name, table), this.hiddenOn(profile.id)), request)
          result.found.push(...found.map((f) => ({ ...f, table })))
          result.searched++
        } catch (error) {
          caller.signal.throwIfAborted()
          result.skipped.push({ table, reason: late.aborted ? 'There was no time left' : toErrorInfo(error).message })
        }
      }
    } finally {
      for (const signal of [late, caller.signal]) signal.removeEventListener('abort', cancel)
      this.record(profile, database || profile.database, `-- Searched ${result.searched} tables of ${name} for ${JSON.stringify(request.text)}`, caller, started, undefined)
    }
    return result
  }

  async execute(connection: string, database: string, sql: string, reason: string, caller: Caller): Promise<ResultSet[]> {
    const { profile, access } = this.find(connection)
    if (access !== 'approve' || profile.readOnly) {
      throw new DbError(`${profile.name} is shared for reading only. The user can change that on the MCP page of Storelight.`, { code: 'READ_ONLY' })
    }
    const statements = splitStatements(sql, profile.engine)
    if (statements.length !== 1) throw new DbError('Send exactly one statement at a time.')
    const { effect, dangers } = judge(sql, profile.engine)
    if (effect === 'transaction' || effect === 'session') throw new DbError('Transaction and session statements are not accepted. Each statement is saved on its own.')

    this.guard(profile, sql)

    const affects = await this.preview(profile, database, statements[0]!.sql)
    const request: ApprovalRequest = {
      id: crypto.randomUUID(), client: caller.client, connectionId: profile.id, connectionName: profile.name, environment: profile.environment,
      database: database || profile.database, sql: statements[0]!.sql, reason, dangers, ...(affects ? { affects } : {}),
      canTrust: isSmall(statements[0]!.sql, profile, dangers, affects),
    }
    const most = this.rule()?.changes
    this.guardChange(this.rule(), profile, [request.sql], [affects])
    const started = performance.now()
    const trusted = request.canTrust && this.trustsNow().some((t) => t.session === caller.session && t.connectionId === profile.id)
    const waits: { profile: ConnectionProfile; database: string; sql: string; seen?: Rehearsed } = { profile, database, sql: request.sql }
    if (!trusted && !(await this.approve(request, caller, waits))) {
      const refusal = new DbError('The user did not approve this statement. It was not run. Do not try it again unless they ask.', { code: 'NOT_APPROVED' })
      this.record(profile, request.database, sql, caller, started, undefined, refusal, { decision: 'declined', reason })
      throw refusal
    }
    // Access can be withdrawn while the question is open.
    if (this.find(profile.id).access !== 'approve') throw new DbError('The user has withdrawn access.')
    if (waits.seen || most !== undefined) return this.asSeen(waits.seen, most, request, profile, database, caller, sql, started, trusted ? 'trusted' : 'approved')
    const about = { decision: trusted ? 'trusted' : 'approved', reason } as const
    const workspace = await this.workspace(profile, 'write')
    let results: ResultSet[]
    try {
      const look = undoableSql(request.sql, profile.engine)
      const detail = look && await this.tableOf(workspace, profile, database, look.table)
      if (look && detail) {
        const done = await workspace.runWithUndo('ai', database, request.sql, look, detail, UNDO_ROWS)
        results = done.results
        const id = this.record(profile, request.database, sql, caller, started, results.at(-1), undefined, about)
        if (done.undo) this.keepUndo(id, profile, database, [{ detail, changes: done.undo }])
      } else {
        const { outcomes } = await workspace.run('ai', request.sql, { database, maxRows: 100, manualCommit: false })
        results = outcomes[0]!.results
        if (outcomes[0]!.error) throw new DbError(outcomes[0]!.error.message, outcomes[0]!.error)
        this.record(profile, request.database, sql, caller, started, results.at(-1), undefined, about)
      }
    } catch (error) {
      this.record(profile, request.database, sql, caller, started, undefined, error, about)
      throw await this.withNames(error, workspace, profile, database, sql)
    }
    return results.map((set) => withoutHidden(set, this.hiddenOn(profile.id)))
  }

  private keepUndo(id: string, profile: ConnectionProfile, database: string, back: RowsBack[]): void {
    this.undos.set(id, { connectionId: profile.id, database, back, done: false })
    for (const old of [...this.undos.keys()].slice(0, -MAX_UNDOS)) this.undos.delete(old)
  }

  async executeTogether(connection: string, database: string, list: string[], reason: string, caller: Caller): Promise<ResultSet[]> {
    const { profile, access } = this.find(connection)
    const { engine } = profile
    if (access !== 'approve' || profile.readOnly) throw new DbError(`${profile.name} is shared for reading only. The user can change that on the MCP page of Storelight.`, { code: 'READ_ONLY' })
    if (!isRelational(engine)) throw new DbError('execute_together is only for SQL databases with transactions. Use execute_statement for each change.')
    const statements: string[] = []
    const dangers = new Set<string>()
    for (const [i, sql] of list.entries()) {
      const found = splitStatements(sql, engine)
      const { effect, dangers: risks } = judge(sql, engine)
      const words = tokenize(sql, engine).filter((t) => t.kind === 'word').map((t) => t.text.toUpperCase())
      if (found.length !== 1) throw new DbError(`Statement ${i + 1} holds ${found.length ? 'more than one' : 'nothing'}. Put each in a string of its own.`)
      // Changes to the structure would save everything before them on MySQL and Oracle.
      if (effect !== 'write' || !/^(?:INSERT|UPDATE|DELETE|WITH|MERGE|REPLACE)$/.test(words[0] ?? '') || (engine === 'mssql' && words.some((w) => /^(?:COMMIT|ROLLBACK|TRAN|TRANSACTION|EXEC|EXECUTE)$/.test(w)))) throw new DbError(`Statement ${i + 1} is not an INSERT, UPDATE or DELETE. Use execute_statement for it.`)
      this.guard(profile, sql)
      statements.push(found[0]!.sql)
      for (const risk of risks) dangers.add(statements.length > 1 || list.length > 1 ? `Statement ${i + 1}: ${risk}` : risk)
    }
    const parts: NonNullable<ApprovalRequest['parts']> = []
    for (const sql of statements) {
      const affects = await this.preview(profile, database, sql)
      parts.push({ sql, ...(affects ? { affects } : {}) })
    }
    const most = this.rule()?.changes
    this.guardChange(this.rule(), profile, statements, parts.map((p) => p.affects))
    const sql = statements.map((s) => `${s};`).join('\n')
    const where = database || profile.database
    const started = performance.now()
    const request: ApprovalRequest = { id: crypto.randomUUID(), client: caller.client, connectionId: profile.id, connectionName: profile.name, environment: profile.environment, database: where, sql, reason, dangers: [...dangers], parts, canTrust: false }
    const waits: { profile: ConnectionProfile; database: string; sql: string; seen?: Rehearsed } = { profile, database, sql }
    if (!(await this.approve(request, caller, waits))) {
      const refusal = new DbError('The user did not approve these statements. None was run. Do not try them again unless they ask.', { code: 'NOT_APPROVED' })
      this.record(profile, where, sql, caller, started, undefined, refusal, { decision: 'declined', reason })
      throw refusal
    }
    // Access can be withdrawn while the question is open.
    if (this.find(profile.id).access !== 'approve') throw new DbError('The user has withdrawn access.')
    if (waits.seen || most !== undefined) return this.asSeen(waits.seen, most, request, profile, database, caller, sql, started)
    try {
      const workspace = await this.workspace(profile, 'write')
      const items = await Promise.all(statements.map(async (one) => { const look = undoableSql(one, engine); return { sql: one, look, detail: look && (await this.tableOf(workspace, profile, database, look.table)) } }))
      const { results, undo } = await workspace.runTogether('ai', database, items, UNDO_ROWS)
      const all = results.reduce((sum, r) => sum + (r.affected ?? 0), 0)
      const id = this.record(profile, where, sql, caller, started, { ...results.at(-1)!, affected: all }, undefined, { decision: 'approved', reason })
      if (undo) this.keepUndo(id, profile, database, undo)
      return results.map((set) => withoutHidden(set, this.hiddenOn(profile.id)))
    } catch (error) {
      this.record(profile, where, sql, caller, started, undefined, error, { decision: 'approved', reason })
      throw error
    }
  }

  /** The table that a statement names, or null when it is not a plain table that is known by that name. */
  private async tableOf(workspace: Workspace, profile: ConnectionProfile, database: string, names: string[]): Promise<TableDetail | null> {
    const table = names.at(-1)!
    try {
      // A name with more parts could be in another database.
      if (names.length > 2) return null
      const detail = await workspace.describe(database, names.length === 2 ? names[0]! : await this.schemaFor(profile, database, ''), table)
      return detail.kind === 'table' && detail.rowKey.length ? detail : null
    } catch {
      return null
    }
  }

  /** What the statement would change now, for the person who decides. It never holds up the question for long. */
  async preview(profile: ConnectionProfile, database: string, sql: string): Promise<Affected | undefined> {
    const look = affectedSql(sql, profile.engine)
    if (!look || aiReadObjection(look.count, profile.engine)) return undefined
    try {
      const workspace = await this.workspace(profile, 'read')
      const signal = AbortSignal.timeout(4000)
      const count = await workspace.readOnce('ai-preview', database, look.count, 1, signal)
      const rows = count.rows[0]?.[0]
      if (typeof rows !== 'string') return undefined
      const { verb } = look
      if (rows === '0') return { verb, rows, columns: [], sample: [] }
      const after = verb === 'UPDATE' ? await this.afterwards(workspace, profile, database, look, signal) : null
      if (after) return { verb, rows, ...after }
      const set = await workspace.readOnce('ai-preview', database, look.rows, 5, signal)
      return { verb, rows, columns: set.columns.map((c) => c.name), sample: set.rows }
    } catch {
      // The statement itself will say what is wrong with it.
      return undefined
    }
  }

  /** The first rows with what they would become. The values are worked out by a query, so nothing is changed. */
  private async afterwards(workspace: Workspace, profile: ConnectionProfile, database: string, look: AffectedSql, signal: AbortSignal): Promise<Pick<Affected, 'columns' | 'sample' | 'after'> | null> {
    try {
      if (look.table.length > 2) return null
      const { columns } = await workspace.describe(database, look.table.length === 2 ? look.table[0]! : await this.schemaFor(profile, database, ''), look.table.at(-1)!)
      const next = look.after(columns)
      if (!next || aiReadObjection(next.sql, profile.engine)) return null
      const { rows } = await workspace.readOnce('ai-preview', database, next.sql, 5, signal)
      return { columns: columns.map((c) => c.name), sample: rows.map((r) => r.slice(0, columns.length)), after: { columns: next.set, rows: rows.map((r) => r.slice(columns.length)) } }
    } catch {
      return null
    }
  }

  private approve(request: ApprovalRequest, { signal, session }: Caller, waits: { profile: ConnectionProfile; database: string; sql: string; seen?: Rehearsed }): Promise<boolean> {
    this.waiting.set(request.id, waits)
    return new Promise((resolve) => {
      const done = (allow: boolean, trust = false): void => {
        if (allow && trust && request.canTrust && session) {
          const id = crypto.randomUUID()
          this.trusts.set(id, { id, session, client: request.client, connectionId: request.connectionId, connectionName: request.connectionName, until: Date.now() + TRUST_MINUTES * 60_000 })
          this.host.notify('ai-changed', this.status())
        }
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        this.approvals.delete(request.id)
        this.waiting.delete(request.id)
        this.host.notify('approval-ended', request.id)
        resolve(allow)
      }
      const cancel = (): void => done(false)
      const timer = setTimeout(cancel, APPROVAL_TIMEOUT_MS)
      signal.addEventListener('abort', cancel, { once: true })
      this.approvals.set(request.id, done)
      if (signal.aborted) return cancel()
      this.host.notify('approval', request)
      this.host.attention()
    })
  }

  openInApp(connection: string, database: string, sql: string, title: string): void {
    const { profile } = this.find(connection)
    this.host.notify('open-query', { connectionId: profile.id, database: database || profile.database, sql, title })
  }
}
