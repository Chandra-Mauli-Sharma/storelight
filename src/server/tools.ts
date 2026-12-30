import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createMcpHandler } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { checkUp } from '../core/checkup'
import { DbError, toErrorInfo } from '../core/errors'
import type { Workspace } from '../core/workspace'
import { log } from '../main/log'
import { JsonFile } from '../main/store'
import { compactResult, createServer, ENGINE_WORDS, placeOf, type Caller, type Gateway, type StillWaiting, type ValueSearch } from '../mcp/server'
import { CARD_ROWS, suggestShow, widthFor, type Dashboard, type DashboardCard } from '../shared/dashboard'
import { fromMarkdown, type Notebook } from '../shared/notebook'
import { explainSql, planStyle, readPlan } from '../shared/plan'
import { detailWithoutHidden, diagramWithoutHidden, isHiddenColumn, isHiddenTable, reportWithoutHidden, withoutHidden } from '../shared/privacy'
import { judge, splitStatements } from '../shared/sql'
import type { TeamKey, TeamPerson, TeamRequest, TeamTool } from '../shared/team'
import { hasSchemas, isClipped, isRelational, isSql, type Cell, type ResultSet, type SavedQuery } from '../shared/types'
import type { Forms } from './forms'
import type { Right, Team } from './team'
import { digest, newToken } from './vault'

type KeptTool = TeamTool & { person: string; digest: string }
interface Shelves { savedQueries(person: TeamPerson): SavedQuery[]; keepDashboard(person: TeamPerson, d: Dashboard): Promise<void>; keepNotebook(person: TeamPerson, n: Notebook): Promise<void> }

const MOST_TOOLS = 20
const READ_MS = 30_000
const SEARCH_MS = 45_000
/** AI tools give up on an answer after about a minute, and people take longer. */
const WAIT_MS = 45_000
/** Offered by the app, which can show something to the person who sits before it. */
const NOT_HERE = new Set(['open_query_in_app'])
const CHANGES = new Set(['execute_statement', 'execute_together'])
const list = <T>(raw: unknown): T[] => { if (!Array.isArray(raw)) throw new Error('Expected a list'); return raw as T[] }
const publicOf = ({ person: _person, digest: _digest, ...tool }: KeptTool): TeamTool => tool

/** What became of a change, in words for an AI tool. */
function outcome(r: TeamRequest): ResultSet[] | StillWaiting {
  if (r.state === 'waiting') return { waiting: true, request: r.id, note: 'A person has to say yes to this in Storelight. Nothing is saved yet. Do not send it again. Tell the user that it waits, and use request_status with this request to learn the answer.' }
  if (r.state === 'saved') return [{ statement: '', columns: [], rows: [], affected: r.report ? r.report.tables.filter((t) => !t.why).reduce((n, t) => n + t.changed + t.added + t.removed, 0) : null, insertId: null, truncated: false, cancelled: false, durationMs: 0, notices: [] }]
  if (r.state === 'failed') throw new DbError(`${r.byName ?? 'Someone'} said yes, but the change failed: ${r.error ?? ''}`)
  throw new DbError(`${r.state === 'withdrawn' ? 'The user took this back.' : `${r.byName ?? 'Someone'} declined this.`}${r.note ? ` They wrote: ${r.note}` : ''} Do not try again or work around it.`, { code: 'DECLINED' })
}

/** What one AI tool may do: never more than the person whose key it has, and only where AI tools are allowed. */
class ToolGateway implements Gateway {
  constructor(private readonly team: Team, private readonly forms: Forms, private readonly shelves: Shelves, private readonly person: TeamPerson, private readonly tool: KeptTool) {}

  isOff(name: string): boolean { return NOT_HERE.has(name) || (!this.tool.changes && CHANGES.has(name)) }
  allow(name: string): void { if (this.isOff(name)) throw new DbError(`${name} is not offered here.`) }
  as<T>(_client: string, work: () => T): T { return work() }

  private rights(): Right[] { return this.team.rights(this.person).filter((r) => r.ai && (!this.tool.connections.length || this.tool.connections.includes(r.profile.id))) }
  private find(connection: string): Right {
    const all = this.rights()
    const named = all.filter((r) => r.profile.name.toLowerCase() === connection.trim().toLowerCase())
    const found = all.find((r) => r.profile.id === connection) ?? (named.length === 1 ? named[0] : undefined)
    if (!found) throw new DbError(named.length ? `Several connections are called ${connection}. Use the id from list_connections.` : `There is no connection ${connection}, or AI tools may not use it. Use list_connections.`, { code: 'NO_ACCESS' })
    return found
  }
  private workspace(r: Right): Workspace { return this.team.workspace(this.person.id, r.profile.id, false) }
  private place(r: Right, database: string, schema: string): Promise<string> { return placeOf(r.profile, database, schema, async () => (await this.workspace(r).info(database)).schemas) }
  private guardTable(r: Right, table: string): void { if (isHiddenTable(r.hidden, table)) throw new DbError(`An administrator keeps ${table} private.`, { code: 'PRIVATE' }) }
  private slot(): string { return `tool/${this.tool.id}` }

  /** Does something that is written down, whether it works or not. */
  private async noted<T>(r: Right, database: string, sql: string, work: () => Promise<T>, rows: (done: T) => number | null = () => null): Promise<T> {
    const from = performance.now()
    const note = (count: number | null, error?: string): Promise<string> => this.team.note(this.person, r, { database, sql, ms: performance.now() - from, ok: error === undefined, rows: count, change: false, tool: this.tool.name, ...(error === undefined ? {} : { error }) })
    try {
      const done = await work()
      await note(rows(done))
      return done
    } catch (error) {
      await note(null, toErrorInfo(error).message)
      throw error
    }
  }
  private async read(r: Right, database: string, sql: string, maxRows: number, signal: AbortSignal): Promise<ResultSet> {
    const objection = this.team.readObjection(r, sql)
    if (objection) throw this.tool.changes && r.access !== 'read' && toErrorInfo(objection).code !== 'PRIVATE' ? new DbError('run_query only reads. Use execute_statement, which a person says yes to.', { code: 'NOT_A_READ' }) : objection
    const set = await this.noted(r, database, sql, () => this.workspace(r).readOnce(this.slot(), database, splitStatements(sql, r.profile.engine)[0]!.sql, maxRows, AbortSignal.any([signal, AbortSignal.timeout(READ_MS)])), (s) => s.rows.length)
    return r.limited ? withoutHidden(set, r.hidden) : set
  }

  connections(): ReturnType<Gateway['connections']> {
    return this.rights().map((r) => ({
      id: r.profile.id, name: r.profile.name, engine: ENGINE_WORDS[r.profile.engine], environment: r.profile.environment, default_database: r.profile.database,
      access: r.access === 'read' || !this.tool.changes ? 'Reads only' : 'Reads run at once. A person has to say yes to each change.',
      ...(r.limited ? { note: 'Some tables or columns are kept private. Name the columns you need in every query.' } : {}),
    }))
  }
  async schemas(connection: string, database: string): ReturnType<Gateway['schemas']> {
    const r = this.find(connection)
    const info = await this.workspace(r).info(database)
    return { databases: info.databases, schemas: hasSchemas(r.profile.engine) ? info.schemas : [] }
  }
  async objects(connection: string, database: string, schema: string): ReturnType<Gateway['objects']> {
    const r = this.find(connection)
    const name = await this.place(r, database, schema)
    return { schema: name, objects: (await this.workspace(r).catalog(database, (s) => s.listObjects(name))).filter((o) => o.kind !== 'trigger' && o.kind !== 'event' && !isHiddenTable(r.hidden, o.name)) }
  }
  async describe(connection: string, database: string, schema: string, table: string): ReturnType<Gateway['describe']> {
    const r = this.find(connection)
    this.guardTable(r, table)
    return detailWithoutHidden(await this.workspace(r).describe(database, await this.place(r, database, schema), table), r.hidden)
  }
  async overview(connection: string, database: string, schema: string): ReturnType<Gateway['overview']> {
    const r = this.find(connection)
    if (['redis', 'couch', 'qdrant', 'kafka', 'firestore', 'elastic'].includes(r.profile.engine)) throw new DbError('get_schema is only for databases whose tables are linked. Use list_tables and describe_table.')
    const name = await this.place(r, database, schema)
    return { schema: name, diagram: diagramWithoutHidden(await this.workspace(r).catalog(database, (s) => s.diagram(name)), r.hidden) }
  }
  async checkUp(connection: string, database: string, schema: string): ReturnType<Gateway['checkUp']> {
    const r = this.find(connection)
    const { engine } = r.profile
    if (!isSql(engine)) throw new DbError('check_database is only for SQL databases.')
    const name = await this.place(r, database, schema)
    return { schema: name, engine, report: reportWithoutHidden(await this.workspace(r).catalog(database, (s) => checkUp(s, engine, name)), r.hidden) }
  }
  async summarize(connection: string, database: string, schema: string, table: string, column: string): ReturnType<Gateway['summarize']> {
    const r = this.find(connection)
    this.guardTable(r, table)
    if (r.hidden.cover || isHiddenColumn(r.hidden, column)) throw new DbError(`An administrator keeps ${column} private.`, { code: 'PRIVATE' })
    const name = await this.place(r, database, schema)
    const detail = await this.workspace(r).describe(database, name, table)
    return this.noted(r, database, `-- Counted the values of ${column} in ${table}`, () => this.workspace(r).summarizeColumn(this.slot(), database, { schema: name, table, filters: [], rawWhere: '', sort: null, limit: 1, offset: 0 }, detail, column))
  }
  query(connection: string, database: string, sql: string, maxRows: number, caller: Caller): Promise<ResultSet> { return this.read(this.find(connection), database, sql, maxRows, caller.signal) }

  async explain(connection: string, database: string, sql: string, caller: Caller): ReturnType<Gateway['explain']> {
    const r = this.find(connection)
    const { engine } = r.profile
    if (!isRelational(engine)) throw new DbError('explain_query is only for SQL databases here.')
    // Whatever stands first would otherwise become an option of EXPLAIN, and ANALYZE runs the query.
    if (!['SELECT', 'WITH'].includes(judge(sql, engine).verb)) throw new DbError('Send one SELECT, without EXPLAIN before it.', { code: 'NOT_A_READ' })
    const objection = this.team.readObjection(r, sql)
    if (objection) throw objection
    const info = await this.workspace(r).info(hasSchemas(engine) ? database : '')
    const style = planStyle(info.flavor, info.version)
    const plan = explainSql(splitStatements(sql, engine)[0]!.sql, style, false)
    const set = await this.noted(r, database, plan, () => this.workspace(r).readOnce(this.slot(), database, plan, 10_000, AbortSignal.any([caller.signal, AbortSignal.timeout(READ_MS)])))
    if (set.rows.some((row) => row.some(isClipped))) throw new DbError('This plan is too long to be shown.')
    return readPlan(set.columns.map((c) => c.name), set.rows as (string | null)[][], style)
  }

  async findValue(connection: string, database: string, schema: string, request: Parameters<Gateway['findValue']>[3], caller: Caller): Promise<ValueSearch> {
    const r = this.find(connection)
    if (!isRelational(r.profile.engine) && r.profile.engine !== 'mongodb') throw new DbError('find_value does not work for this kind of database. Use run_query.')
    if (r.hidden.cover) throw new DbError('An administrator keeps some of this private, so it cannot be searched.', { code: 'PRIVATE' })
    const workspace = this.workspace(r)
    const name = await this.place(r, database, schema)
    const result: ValueSearch = { schema: name, found: [], searched: 0, skipped: [] }
    const late = AbortSignal.any([caller.signal, AbortSignal.timeout(SEARCH_MS)])
    const cancel = (): void => void workspace.cancel(this.slot()).catch(() => {})
    return this.noted(r, database, `-- Searched ${name} for ${JSON.stringify(request.text)}`, async () => {
      const tables = (await workspace.catalog(database, (s) => s.listObjects(name))).filter((o) => o.kind === 'table' && !isHiddenTable(r.hidden, o.name)).sort((a, b) => (a.rowEstimate ?? 0) - (b.rowEstimate ?? 0))
      late.addEventListener('abort', cancel, { once: true })
      try {
        for (const { name: table } of tables) {
          if (late.aborted) { result.skipped.push({ table, reason: 'There was no time left' }); continue }
          try {
            result.found.push(...(await workspace.find(this.slot(), database, detailWithoutHidden(await workspace.describe(database, name, table), r.hidden), request)).map((f) => ({ ...f, table })))
            result.searched++
          } catch (error) { result.skipped.push({ table, reason: late.aborted ? 'There was no time left' : toErrorInfo(error).message }) }
        }
      } finally { late.removeEventListener('abort', cancel) }
      return result
    }, (done) => done.found.length)
  }

  private async waited(request: TeamRequest, signal: AbortSignal): Promise<ResultSet[] | StillWaiting> {
    return outcome((await this.team.answered(this.person, request.id, AbortSignal.any([signal, AbortSignal.timeout(WAIT_MS)]))) ?? request)
  }
  async execute(connection: string, database: string, sql: string, reason: string, caller: Caller): Promise<ResultSet[] | StillWaiting> {
    const r = this.find(connection)
    return this.waited(await this.team.ask(this.person, r.profile.id, database, sql, reason, { tool: this.tool.name }), caller.signal)
  }
  executeTogether(connection: string, database: string, statements: string[], reason: string, caller: Caller): Promise<ResultSet[] | StillWaiting> {
    if (!isRelational(this.find(connection).profile.engine)) throw new DbError('execute_together is only for SQL databases.')
    return this.execute(connection, database, statements.map((s) => s.trim().replace(/;$/, '')).join(';\n'), reason, caller)
  }
  status(id: string, signal: AbortSignal): Promise<ResultSet[] | StillWaiting> {
    const request = this.team.request(this.person, id)
    if (!request?.mine || request.tool !== this.tool.name) throw new DbError('There is no such request.')
    return this.waited(request, signal)
  }

  listForms(): { name: string; about: string; changes_data: boolean; values: object[] }[] {
    return this.forms.forTools(this.person, this.tool.connections).filter((f) => this.tool.changes || !f.changes).map((f) => ({
      name: f.name, about: f.about, changes_data: f.changes,
      values: f.fields.map((v) => ({ name: v.name, means: v.label, kind: { text: 'text', number: 'number', date: 'date as YYYY-MM-DD', choice: 'one of choices', yesno: 'yes or no' }[v.kind], ...(v.kind === 'choice' ? { choices: v.choices } : {}), ...(v.optional ? { optional: true } : {}) })),
    }))
  }
  async runForm(name: string, values: Record<string, string>, reason: string, signal: AbortSignal): Promise<Record<string, unknown> | ResultSet[] | StillWaiting> {
    const form = this.forms.forTools(this.person, this.tool.connections).find((f) => f.name.toLowerCase() === name.trim().toLowerCase())
    if (!form || (form.changes && !this.tool.changes)) throw new DbError(`There is no form ${name}. Use list_forms.`)
    const done = await this.forms.run(this.person, form.id, values, reason, this.slot(), this.tool.name)
    return done.request ? this.waited(done.request, signal) : compactResult(done.set!)
  }

  openInApp(): void { this.allow('open_query_in_app') }
  savedQueries(): ReturnType<Gateway['savedQueries']> {
    const names = new Map(this.rights().map((r) => [r.profile.id, r.profile.name]))
    return this.shelves.savedQueries(this.person).flatMap((q) => (q.connectionId && names.has(q.connectionId) ? [{ name: q.name, connection: names.get(q.connectionId)!, database: q.database, sql: q.sql }] : []))
  }
  async createDashboard(connection: string, database: string, name: string, cards: Parameters<Gateway['createDashboard']>[3], caller: Caller): ReturnType<Gateway['createDashboard']> {
    const r = this.find(connection)
    const made: DashboardCard[] = []
    for (const card of cards) {
      try {
        const set = await this.read(r, database, card.sql, CARD_ROWS, caller.signal)
        const show = card.show ?? suggestShow(set.columns, set.rows)
        made.push({ id: crypto.randomUUID(), title: card.title, connectionId: r.profile.id, database, sql: card.sql, show, width: widthFor(show) })
      } catch (error) { throw new DbError(`No dashboard was made, because the query of “${card.title}” did not work. ${toErrorInfo(error).message}`) }
    }
    await this.shelves.keepDashboard(this.person, { id: crypto.randomUUID(), name, cards: made, every: null })
    return { name, cards: made.map((c) => ({ title: c.title, shown_as: c.show })) }
  }
  async createNotebook(connection: string, database: string, name: string, markdown: string): ReturnType<Gateway['createNotebook']> {
    const { profile } = this.find(connection)
    const { cells } = fromMarkdown(markdown, profile.engine)
    const queries = cells.filter((c) => c.kind === 'query').length
    if (!queries) throw new DbError('There is no query in it. Put each one in a code block of its own that starts with ```sql.')
    await this.shelves.keepNotebook(this.person, { id: crypto.randomUUID(), name, connectionId: profile.id, database, cells })
    return { name, queries }
  }
}

/** The keys that people give to their AI tools, and the address that those tools use. */
export class Tools {
  private readonly file: JsonFile<KeptTool[]>
  shelves: Shelves | null = null

  constructor(folder: string, private readonly team: Team, private readonly forms: Forms, private readonly version: string) {
    this.file = new JsonFile(join(folder, 'tools.json'), [], list<KeptTool>)
  }
  all(person: TeamPerson): TeamTool[] { return this.file.get().filter((t) => t.person === person.id).map(publicOf) }
  async make(person: TeamPerson, name: string, changes: boolean, connections: string[]): Promise<{ tool: TeamTool; token: string }> {
    const called = String(name).trim().slice(0, 60)
    if (!called) throw new DbError('Enter a name.')
    const own = this.file.get().filter((t) => t.person === person.id)
    if (own.some((t) => t.name.toLowerCase() === called.toLowerCase())) throw new DbError('You already have an AI tool with this name.')
    if (own.length >= MOST_TOOLS) throw new DbError(`You can have up to ${MOST_TOOLS} AI tools. Remove one first.`)
    const token = `sl_${newToken()}`
    const kept: KeptTool = { id: crypto.randomUUID(), person: person.id, digest: digest(token), name: called, made: Date.now(), used: null, changes: changes === true, connections: list<string>(connections).map(String).slice(0, 500) }
    await this.file.set([...this.file.get(), kept])
    return { tool: publicOf(kept), token }
  }
  remove(person: TeamPerson, id: string): Promise<void> { return this.file.set(this.file.get().filter((t) => t.id !== id || t.person !== person.id)) }
  /** The keys of the whole team, those used last first. */
  everyones(): TeamKey[] {
    return this.file.get().flatMap((t) => {
      const person = this.team.people.get(t.person)
      return person ? [{ ...publicOf(t), person: person.id, personName: person.name, works: person.state === 'active' }] : []
    }).sort((a, b) => (b.used ?? b.made) - (a.used ?? a.made))
  }
  /** Ends keys, whoever they belong to. */
  async end(which: (key: { id: string; person: string }) => boolean): Promise<void> { await this.file.set(this.file.get().filter((t) => !which(t))) }
  settled(): Promise<void> { return this.file.settled() }

  /** Whose key this is. A person who may no longer sign in takes their tools with them. */
  private visitor(header: string): { person: TeamPerson; tool: KeptTool } | null {
    const token = /^Bearer (sl_[\w-]{20,100})$/i.exec(header.trim())?.[1]
    const mark = token ? digest(token) : ''
    const tool = this.file.get().find((t) => t.digest === mark)
    const person = tool ? this.team.people.get(tool.person) : undefined
    if (!tool || person?.state !== 'active') return null
    if ((tool.used ?? 0) < Date.now() - 60_000) void this.file.set(this.file.get().map((t) => (t.id === tool.id ? { ...t, used: Date.now() } : t))).catch(() => {})
    return { person, tool }
  }

  /**
   * Forms as addresses for programs: `GET /v1/forms` lists them, and `GET` or `POST /v1/forms/<id>` answers with the rows of one.
   * The key of an AI tool says who asks. Only forms that read are answered here, because a change needs a person who sees it first.
   */
  async api(request: IncomingMessage, response: ServerResponse, from: string, headers: Record<string, string>): Promise<void> {
    const say = (status: number, body: unknown, type = 'application/json'): void => {
      response.writeHead(status, { ...headers, 'content-type': type, 'cache-control': 'no-store', ...(status === 401 ? { 'www-authenticate': 'Bearer' } : {}) })
      response.end(typeof body === 'string' ? body : JSON.stringify(body))
    }
    const who = this.visitor(request.headers.authorization ?? '')
    if (!who) {
      try { this.team.people.guard(`tool from ${from}`) } catch (error) { return say(429, { error: toErrorInfo(error).message }) }
      if (request.headers.authorization) this.team.people.failed(`tool from ${from}`)
      return say(401, { error: 'Send a key as "Authorization: Bearer sl_…". Make one in Storelight, under Team, You.' })
    }
    const url = new URL(request.url ?? '/', 'http://server')
    const forms = this.forms.forTools(who.person, who.tool.connections)
    if (url.pathname === '/v1/forms') {
      if (request.method !== 'GET') return say(405, { error: 'Use GET here.' })
      return say(200, { forms: forms.map((f) => ({ id: f.id, name: f.name, about: f.about, reads_only: !f.changes, values: f.fields.map((v) => ({ name: v.name, means: v.label, kind: v.kind, ...(v.kind === 'choice' ? { choices: v.choices } : {}), ...(v.optional ? { optional: true } : {}) })) })) })
    }
    const form = forms.find((f) => `/v1/forms/${f.id}` === url.pathname)
    if (!form) return say(404, { error: 'There is no such form, or this key may not use it.' })
    if (request.method !== 'GET' && request.method !== 'POST') return say(405, { error: 'Use GET or POST.' })
    if (form.changes) return say(403, { error: 'This form changes data, so a person has to see the change first. Fill it in on the page, or let an AI tool ask.' })
    try {
      const values: Record<string, string> = {}
      for (const [name, value] of url.searchParams) if (name !== 'format') values[name] = value
      if (request.method === 'POST') {
        const parts: Buffer[] = []
        let size = 0
        for await (const part of request as AsyncIterable<Buffer>) { size += part.length; if (size > 100_000) return say(413, { error: 'That is too much to send.' }); parts.push(part) }
        const sent: unknown = parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}
        if (!sent || typeof sent !== 'object' || Array.isArray(sent)) return say(400, { error: 'Send the values as one JSON object, such as {"city": "Pune"}.' })
        for (const [name, value] of Object.entries(sent)) values[name] = value === null ? '' : String(value)
      }
      const done = await this.forms.run(who.person, form.id, values, '', `api/${who.tool.id}`, who.tool.name)
      const set = done.set!
      const names = set.columns.map((c) => c.name)
      const plain = (cell: Cell): string | null => (isClipped(cell) ? cell.preview : cell)
      if (url.searchParams.get('format') === 'csv') {
        const field = (text: string | null): string => (text === null ? '' : /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text)
        return say(200, [names, ...set.rows.map((row) => row.map(plain))].map((row) => row.map(field).join(',')).join('\r\n') + '\r\n', 'text/csv; charset=utf-8')
      }
      return say(200, { form: form.name, columns: names, rows: set.rows.map((row) => Object.fromEntries(row.map((cell, i) => [names[i]!, plain(cell)]))), more: set.truncated })
    } catch (error) {
      if (error instanceof SyntaxError) return say(400, { error: 'The body is not JSON.' })
      const { message, code } = toErrorInfo(error)
      return say(code === 'READ_ONLY' ? 403 : 400, { error: message })
    }
  }

  async answer(request: IncomingMessage, response: ServerResponse, from: string, headers: Record<string, string>): Promise<void> {
    const refuse = (status: number, message: string): void => {
      response.writeHead(status, { ...headers, 'content-type': 'application/json', 'cache-control': 'no-store', ...(status === 401 ? { 'www-authenticate': 'Bearer' } : {}) })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message } }))
    }
    const who = this.visitor(request.headers.authorization ?? '')
    if (!who) {
      try { this.team.people.guard(`tool from ${from}`) } catch (error) { return refuse(429, toErrorInfo(error).message) }
      if (request.headers.authorization) this.team.people.failed(`tool from ${from}`)
      return refuse(401, 'Send the key of an AI tool as "Authorization: Bearer sl_…". Make one in Storelight, under Team, You.')
    }
    const gateway = new ToolGateway(this.team, this.forms, this.shelves!, who.person, who.tool)
    const handler = createMcpHandler(() => serverFor(gateway, this.version, who.tool), { onerror: (error) => log('warn', `MCP: ${error.message}`) })
    const gone = new AbortController()
    response.on('close', () => gone.abort())
    const { method = 'GET' } = request
    const given = new Headers()
    for (const [name, value] of Object.entries(request.headers)) if (typeof value === 'string' && name !== 'authorization' && name !== 'cookie') given.set(name, value)
    const asked = new Request('http://storelight/mcp', { method, headers: given, signal: gone.signal, ...(method === 'GET' || method === 'HEAD' ? {} : { body: Readable.toWeb(request) as ReadableStream<Uint8Array>, duplex: 'half' }) } as RequestInit)
    const answered = await handler.fetch(asked)
    response.writeHead(answered.status, { ...headers, ...Object.fromEntries(answered.headers), 'cache-control': 'no-store', 'x-accel-buffering': 'no' })
    if (!answered.body) { response.end(); return }
    try { for await (const part of answered.body as unknown as AsyncIterable<Uint8Array>) if (!response.write(part)) await new Promise((next) => { response.once('drain', next); response.once('close', next) }) } catch { /* The tool has gone. */ }
    response.end()
  }
}

/** The tools that the app offers too, and what only a team has. */
function serverFor(gateway: ToolGateway, version: string, tool: KeptTool): ReturnType<typeof createServer> {
  const server = createServer(gateway, version, tool.id, () => {})
  const reply = async (work: () => unknown): Promise<{ content: { type: 'text'; text: string }[]; isError?: true }> => {
    try { return { content: [{ type: 'text', text: JSON.stringify(await work()) }] } } catch (error) {
      const { message, code } = toErrorInfo(error)
      return { content: [{ type: 'text', text: [message, code && `(${code})`].filter(Boolean).join(' ') }], isError: true }
    }
  }
  const said = (done: Awaited<ReturnType<ToolGateway['runForm']>>): unknown => (Array.isArray(done) ? { saved: true, rows_changed: done[0]?.affected ?? null } : done)
  server.registerTool('list_forms', { title: 'List forms', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: z.object({}), description: 'List the forms of the team: queries that are ready to use, with the values each one needs. Look here first, because a form counts and changes things the way the team wants.' }, () => reply(() => ({ forms: gateway.listForms() })))
  server.registerTool('run_form', {
    title: 'Fill in a form', annotations: { readOnlyHint: !tool.changes, destructiveHint: tool.changes, idempotentHint: !tool.changes, openWorldHint: false },
    inputSchema: z.object({ form: z.string().describe('The name from list_forms'), values: z.record(z.string(), z.string()).describe('A value for each name of the form'), reason: z.string().max(500).optional().describe('Why, in plain words. Needed when it changes data') }),
    description: `Run a form with its values.${tool.changes ? ' One that changes data waits until a person says yes in Storelight.' : ''}`,
  }, (a, ctx) => reply(async () => said(await gateway.runForm(a.form, a.values, a.reason ?? '', ctx.mcpReq.signal))))
  if (tool.changes) server.registerTool('request_status', { title: 'Ask about a change', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: z.object({ request: z.string() }), description: 'Learn whether a person has said yes to a change that was waiting. Waits up to 45 seconds for the answer.' }, (a, ctx) => reply(async () => said(await gateway.status(a.request, ctx.mcpReq.signal))))
  return server
}
