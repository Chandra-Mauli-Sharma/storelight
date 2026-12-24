import { chmodSync, rmSync } from 'node:fs'
import net from 'node:net'
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio'
import { app } from 'electron'
import { checkUp } from '../core/checkup'
import { DbError, toErrorInfo } from '../core/errors'
import { Workspace } from '../core/workspace'
import { socketPath } from '../mcp/bridge'
import { createServer, type Caller, type Gateway, type NewCard, type ValueSearch } from '../mcp/server'
import type { CheckReport } from '../shared/checkup'
import type { ColumnSummary } from '../shared/columnSummary'
import { CARD_ROWS, suggestShow, widthFor, type Dashboard, type DashboardCard } from '../shared/dashboard'
import type { Diagram } from '../shared/diagram'
import { explainSql, planStyle, readPlan, type PlanNode } from '../shared/plan'
import { affectedSql } from '../shared/affected'
import { detailWithoutHidden, hidesAnything, isHiddenColumn, isHiddenTable, NOTHING_HIDDEN, privacyObjection, readNames, withoutHidden } from '../shared/privacy'
import { aiReadObjection, judge, redact, splitStatements } from '../shared/sql'
import { hasSchemas, type Affected, isClipped, isSql, mainSchema, type AiAccess, type AiSettings, type AiStatus, type ApprovalRequest, type ConnectionProfile, type FindRequest, type Hidden, type HistoryEntry, type ResultSet, type SavedQuery, type Secrets } from '../shared/types'
import { log } from './log'
import { inFolder, JsonFile } from './store'

const READ_TIMEOUT_MS = 30_000
const SEARCH_TIMEOUT_MS = 50_000
const APPROVAL_TIMEOUT_MS = 5 * 60_000

export interface AiHost {
  profiles(): ConnectionProfile[]
  /** Secrets from the keychain, or from a connection that is open now. */
  secrets(id: string): Promise<Secrets | null>
  remember(entries: HistoryEntry[]): Promise<void>
  savedQueries(): SavedQuery[]
  addDashboard(dashboard: Dashboard): Promise<void>
  notify(channel: 'approval' | 'approval-ended' | 'open-query' | 'ai-changed' | 'assistant-text' | 'open-dashboard' | 'open-schedules' | 'schedules-changed', value: unknown): void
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
    if (hidesAnything(h)) hidden[id] = h
  }
  return { enabled: r?.enabled === true, access, ...(Object.keys(hidden).length ? { hidden } : {}) }
}

/** Serves MCP to local AI tools over a socket that only this user account can open. */
export class AiAccessServer implements Gateway {
  private readonly file: JsonFile<AiSettings>
  private readonly workspaces = new Map<string, Workspace>()
  private readonly sockets = new Map<net.Socket, string>()
  private readonly approvals = new Map<string, (allow: boolean) => void>()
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
    for (const answer of this.approvals.values()) answer(false)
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

  answer(id: string, allow: boolean): void {
    this.approvals.get(id)?.(allow)
  }

  private async closeWorkspaces(): Promise<void> {
    const all = [...this.workspaces.values()]
    this.workspaces.clear()
    await Promise.all(all.map((w) => w.close()))
  }

  private accept(socket: net.Socket): void {
    this.sockets.set(socket, '')
    socket.on('error', () => {})
    const handle = serveStdio(
      () => createServer(this, app.getVersion(), (name) => {
        if (!this.sockets.has(socket) || this.sockets.get(socket) === name) return
        this.sockets.set(socket, name)
        this.host.notify('ai-changed', this.status())
      }),
      { transport: new StdioServerTransport(socket, socket), onerror: (error) => log('warn', `AI access: ${error.message}`) },
    )
    socket.on('close', () => {
      void handle.close().catch(() => {})
      if (this.sockets.delete(socket)) this.host.notify('ai-changed', this.status())
    })
  }

  private shared(): { profile: ConnectionProfile; access: AiAccess }[] {
    const { access } = this.file.get()
    return this.host.profiles().flatMap((profile) => (access[profile.id] ? [{ profile, access: access[profile.id]! }] : []))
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

  private record(profile: ConnectionProfile, database: string, sql: string, caller: Caller, started: number, set: ResultSet | undefined, error?: unknown): void {
    const entry: HistoryEntry = {
      id: crypto.randomUUID(), at: Date.now(), connectionId: profile.id, connectionName: profile.name, database, source: caller.client,
      sql: redact(sql, profile.engine).slice(0, 20_000), durationMs: performance.now() - started, ok: error === undefined, rows: set ? (set.affected ?? set.rows.length) : null,
    }
    if (error !== undefined) entry.error = toErrorInfo(error).message
    void this.host.remember([entry]).catch(() => {})
  }

  hiddenOn(id: string): Hidden {
    return this.file.get().hidden?.[id] ?? NOTHING_HIDDEN
  }

  /** Stops a statement that mentions something private, or that could show it without a mention. */
  guard(profile: ConnectionProfile, sql: string): void {
    const objection = privacyObjection(sql, profile.engine, this.hiddenOn(profile.id))
    if (objection) throw new DbError(objection, { code: 'PRIVATE' })
  }

  private guardTable(profile: ConnectionProfile, table: string): void {
    if (isHiddenTable(this.hiddenOn(profile.id), table)) throw new DbError(`The user keeps ${table} private.`, { code: 'PRIVATE' })
  }

  /** Reads for an AI tool, which must not see what is private. */
  async readGuarded(profile: ConnectionProfile, database: string, sql: string, maxRows: number, caller: Caller): Promise<ResultSet> {
    this.guard(profile, sql)
    return withoutHidden(await this.read(profile, database, sql, maxRows, caller), this.hiddenOn(profile.id))
  }

  connections(): ReturnType<Gateway['connections']> {
    return this.shared().map(({ profile: p, access }) => ({
      id: p.id, name: p.name, engine: { mysql: 'MySQL or MariaDB', postgres: 'PostgreSQL', sqlite: 'SQLite', mssql: 'Microsoft SQL Server', mongodb: 'MongoDB', redis: 'Redis', clickhouse: 'ClickHouse' }[p.engine], environment: p.environment, default_database: p.database,
      access: access === 'approve' && !p.readOnly ? 'Reads run at once. Changes need the user to approve them.' : 'Reads only',
      ...(hidesAnything(this.hiddenOn(p.id)) ? { note: 'The user keeps some tables or columns private. Name the columns you need in every query.' } : {}),
    }))
  }

  async schemas(connection: string, database: string): ReturnType<Gateway['schemas']> {
    const { profile } = this.find(connection)
    const info = await (await this.workspace(profile, 'read')).info(database)
    return { databases: info.databases, schemas: hasSchemas(profile.engine) ? info.schemas : [] }
  }

  private schemaFor(profile: ConnectionProfile, database: string, schema: string): string {
    if (hasSchemas(profile.engine)) return schema || mainSchema(profile.engine)
    if (profile.engine === 'sqlite') return 'main'
    const name = database || schema || profile.database
    if (!name) throw new DbError('Name a database. Use list_schemas to see them.')
    return name
  }

  async objects(connection: string, database: string, schema: string): ReturnType<Gateway['objects']> {
    const { profile } = this.find(connection)
    const name = this.schemaFor(profile, database, schema)
    return { schema: name, objects: (await (await this.workspace(profile, 'read')).catalog(database, (s) => s.listObjects(name))).filter((o) => o.kind !== 'trigger' && o.kind !== 'event' && !isHiddenTable(this.hiddenOn(profile.id), o.name)) }
  }

  async describe(connection: string, database: string, schema: string, table: string): ReturnType<Gateway['describe']> {
    const { profile } = this.find(connection)
    const name = this.schemaFor(profile, database, schema)
    this.guardTable(profile, table)
    return detailWithoutHidden(await (await this.workspace(profile, 'read')).describe(database, name, table), this.hiddenOn(profile.id))
  }

  async overview(connection: string, database: string, schema: string): Promise<{ schema: string; diagram: Diagram }> {
    const { profile } = this.find(connection)
    if (profile.engine === 'redis') throw new DbError('get_schema does not work for Redis. Use list_tables to see its groups of keys.')
    const name = this.schemaFor(profile, database, schema)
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
    const name = this.schemaFor(profile, database, schema)
    const report = await (await this.workspace(profile, 'read')).catalog(database, (s) => checkUp(s, profile.engine, name))
    const seen = (table: string): boolean => !isHiddenTable(this.hiddenOn(profile.id), table)
    return { schema: name, engine: profile.engine, report: { ...report, tables: report.tables.filter((t) => seen(t.name)), indexes: report.indexes.filter((i) => seen(i.table)), keys: report.keys.filter((k) => seen(k.table) && seen(k.refTable)), counters: report.counters.filter((c) => seen(c.table)) } }
  }

  async summarize(connection: string, database: string, schema: string, table: string, column: string, caller: Caller): Promise<ColumnSummary> {
    const { profile } = this.find(connection)
    const workspace = await this.workspace(profile, 'read')
    const name = this.schemaFor(profile, database, schema)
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
      return summary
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

  async query(connection: string, database: string, sql: string, maxRows: number, caller: Caller): Promise<ResultSet> {
    return this.readGuarded(this.find(connection).profile, database, sql, maxRows, caller)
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
      throw error
    }
  }

  async explain(connection: string, database: string, sql: string, caller: Caller): Promise<PlanNode[]> {
    const { profile } = this.find(connection)
    const { engine } = profile
    if (!isSql(engine)) throw new DbError('explain_query is only for SQL databases. For MongoDB, add .explain() to the command and use run_query.')
    const [statement] = splitStatements(sql, engine)
    // Whatever stands first would otherwise become an option of EXPLAIN, and ANALYZE runs the query.
    if (!['SELECT', 'WITH'].includes(judge(sql, engine).verb)) throw new DbError('Send one SELECT, without EXPLAIN before it.', { code: 'NOT_A_READ' })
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
    const workspace = await this.workspace(profile, 'read')
    const name = this.schemaFor(profile, database, schema)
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
    }
    const started = performance.now()
    if (!(await this.approve(request, caller.signal))) {
      const refusal = new DbError('The user did not approve this statement. It was not run. Do not try it again unless they ask.', { code: 'NOT_APPROVED' })
      this.record(profile, request.database, sql, caller, started, undefined, refusal)
      throw refusal
    }
    // Access can be withdrawn while the question is open.
    if (this.find(profile.id).access !== 'approve') throw new DbError('The user has withdrawn access.')
    const report = await (await this.workspace(profile, 'write')).run('ai', request.sql, { database, maxRows: 100, manualCommit: false })
    const outcome = report.outcomes[0]!
    this.record(profile, request.database, sql, caller, started, outcome.results.at(-1), outcome.error && new DbError(outcome.error.message))
    if (outcome.error) throw new DbError(outcome.error.message, outcome.error)
    return outcome.results.map((set) => withoutHidden(set, this.hiddenOn(profile.id)))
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
      const set = rows === '0' ? null : await workspace.readOnce('ai-preview', database, look.rows, 5, signal)
      return { rows, columns: set?.columns.map((c) => c.name) ?? [], sample: set?.rows ?? [] }
    } catch {
      // The statement itself will say what is wrong with it.
      return undefined
    }
  }

  private approve(request: ApprovalRequest, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const done = (allow: boolean): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        this.approvals.delete(request.id)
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
