import { setSqliteProcess } from '../src/core/sqlite'
import { checkUp } from '../src/core/checkup'
import { findPeople, findPerson } from '../src/core/people'
import { Rehearsals } from '../src/core/rehearse'
import { DbError, toErrorInfo } from '../src/core/errors'
import { testDataContext, testRows } from '../src/core/testData'
import { Workspace } from '../src/core/workspace'
import { FIRST_QUERY, SAMPLE } from '../src/main/sample'
import { DEFAULT_SETTINGS } from '../src/main/validate'
import { affectedSql } from '../src/shared/affected'
import { readDefinitions } from '../src/core/definitions'
import type { DataCheck } from '../src/shared/dataChecks'
import type { Bridge, MenuCommand, RequestName, Requests } from '../src/shared/api'
import { formatter, extensionOf } from '../src/shared/export'
import { commandFor, pressed } from '../src/shared/keys'
import { browseSql } from '../src/shared/rows'
import { withPlugin, type Plugin } from '../src/shared/plugins'
import { judge } from '../src/shared/sql'
import { LANGUAGES, type Affected, type AiStatus, type ApprovalRequest, type ConnectionProfile, type HistoryEntry, type ProfileSummary, type RowChange, type SavedTab, type Settings, type TableDetail, type TextFormat } from '../src/shared/types'

/** The whole of Storelight but its main process, with SQLite in the browser. Nothing is sent anywhere. */
const worker = new Worker(new URL('./sqliteWorker.ts', import.meta.url), { type: 'module' })
const listening = new Map<string, (message: never) => void>()
worker.onmessage = ({ data }: MessageEvent<{ host: string; reply: never }>) => listening.get(data.host)?.(data.reply)
setSqliteProcess(() => {
  const host = crypto.randomUUID()
  return {
    send: (request) => worker.postMessage({ host, request }),
    onMessage: (listener) => void listening.set(host, listener),
    onExit: () => {},
    kill: () => { listening.delete(host); worker.postMessage({ host }) },
  }
})

const profile: ConnectionProfile = {
  id: 'shop', name: 'Sample shop', engine: 'sqlite', file: '/shop.sqlite', host: '', port: 1, user: '', database: '', environment: 'development', readOnly: false,
  tls: { mode: 'disable', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 10_000, statementTimeoutMs: 0,
}
const workspace = new Workspace(profile, {})
const mac = /Mac|iPhone|iPad/.test(navigator.platform)
const platform = mac ? 'darwin' : /Win/.test(navigator.platform) ? 'win32' : 'linux'
const languageOf = (kept: string | null): Settings['language'] => (kept && Object.hasOwn(LANGUAGES, kept) ? kept as Settings['language'] : 'en')
let settings: Settings = { ...DEFAULT_SETTINGS, checkUpdates: false, theme: 'light', language: languageOf(localStorage.getItem('language')) }

const heard = { menu: new Set<(command: MenuCommand) => void>(), approval: new Set<(r: ApprovalRequest) => void>() }
const on = <T>(set: Set<T>) => (listener: T): (() => void) => { set.add(listener); return () => void set.delete(listener) }

let history: HistoryEntry[] = []
const remember = (sql: string, at: number, ok: boolean, rows: number | null, more: Partial<HistoryEntry> = {}): string => {
  const id = crypto.randomUUID()
  history = [{ id, at, connectionId: profile.id, connectionName: profile.name, database: '', sql, durationMs: Date.now() - at, ok, rows, ...more }, ...history].slice(0, 500)
  return id
}
const describe = (schema: string, table: string): Promise<TableDetail> => workspace.describe('', schema, table)
async function plainTable(names: string[]): Promise<TableDetail | null> {
  try {
    const detail = await describe('main', names.at(-1)!)
    return detail.kind === 'table' && detail.rowKey.length ? detail : null
  } catch { return null }
}

async function affected(sql: string): Promise<Affected | null> {
  const look = affectedSql(sql, 'sqlite')
  if (!look) return null
  const signal = AbortSignal.timeout(4000)
  try {
    const rows = (await workspace.readOnce('preview', '', look.count, 1, signal)).rows[0]?.[0]
    if (typeof rows !== 'string') return null
    if (rows === '0') return { verb: look.verb, rows, columns: [], sample: [] }
    if (look.verb === 'UPDATE') {
      const { columns } = await describe('main', look.table.at(-1)!)
      const next = look.after(columns)
      if (next) {
        const set = (await workspace.readOnce('preview', '', next.sql, 5, signal)).rows
        return { verb: look.verb, rows, columns: columns.map((c) => c.name), sample: set.map((r) => r.slice(0, columns.length)), after: { columns: next.set, rows: set.map((r) => r.slice(columns.length)) } }
      }
    }
    const set = await workspace.readOnce('preview', '', look.rows, 5, signal)
    return { verb: look.verb, rows, columns: set.columns.map((c) => c.name), sample: set.rows }
  } catch { return null }
}

function download(name: string, parts: BlobPart[], type = 'text/plain'): string {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob(parts, { type }))
  link.download = name.replace(/[/\\:*?"<>|]/g, '_')
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000)
  return link.download
}

/** Kept for as long as the page is open. */
function shelf<T extends { id: string; name: string }>(): { all: () => T[]; put: (item: T) => void; drop: (id: string) => void } {
  let items: T[] = []
  return { all: () => items.toSorted((a, b) => a.name.localeCompare(b.name)), put: (item) => { items = [...items.filter((i) => i.id !== item.id), item] }, drop: (id) => { items = items.filter((i) => i.id !== id) } }
}
const [queries, boards, books] = [shelf<ReturnType<Requests['savedQueries']>[number]>(), shelf<ReturnType<Requests['dashboards']>[number]>(), shelf<ReturnType<Requests['notebooks']>[number]>()]
let plugins: Plugin[] = []
let tabs: SavedTab[] = [{ id: 'first', title: 'Sales by category', sql: FIRST_QUERY, connectionId: profile.id, filePath: null, database: '', active: true }]

const AI_SQL = "UPDATE products SET price = round(price * 1.1, 2) WHERE category = 'Kitchen'"
const AFTER_AI = "SELECT name, price FROM products WHERE category = 'Kitchen';"
/** Opens a query in a tab of its own. */
const show = async (sql: string, title: string): Promise<void> => (await import('../src/renderer/src/state')).newQuery({ connectionId: profile.id, database: '', sql, title })
/** What an AI tool asked for, until the person answers. */
const checks = new Map<string, DataCheck[]>()
const asked = new Map<string, ApprovalRequest>()
const rehearsals = new Rehearsals<Workspace>()
const ai: AiStatus = { enabled: false, access: {}, trusts: [], command: 'npx', args: ['storelight@latest', '--mcp'], clients: [], temporaryLocation: false }
const setUp = (async () => {
  const { outcomes } = await workspace.run('setup', SAMPLE, { database: '', maxRows: 1, manualCommit: false })
  const failed = outcomes.find((o) => o.error)?.error
  if (failed) throw new DbError(failed.message)
  await workspace.closeSlot('setup')
})()

type Async<T> = T | Promise<T>
const handlers: { [K in RequestName]?: (...args: Parameters<Requests[K]>) => Async<ReturnType<Requests[K]>> } = {
  listProfiles: (): ProfileSummary[] => [{ ...profile, savedSecrets: [] }],
  findConnections: () => [],
  discover: () => ({ servers: [], containers: false }),
  addFound: () => { throw new Error('Only in the app.') },
  connect: async () => { await setUp; return workspace.connect() },
  disconnect: () => {},
  info: (_id, database) => workspace.info(database),
  objects: (_id, database, schema) => workspace.catalog(database, (s) => s.listObjects(schema)),
  table: (_id, _database, schema, table) => describe(schema, table),
  columns: (_id, database, schema) => workspace.catalog(database, (s) => s.columnNames(schema)),
  definition: (_id, database, schema, object) => workspace.catalog(database, (s) => s.definition(schema, object)),
  resultSource: (_id, database, sql, columns) => workspace.resultSource(database, sql, columns),
  run: async (_id, r) => {
    await setUp
    const at = Date.now()
    const report = await workspace.run(r.tab, r.script, { database: '', maxRows: Math.min(Math.max(1, r.maxRows), 20_000), manualCommit: r.manualCommit, ...(r.repeated ? {} : { undoIn: plainTable }) })
    if (!r.repeated) for (const o of report.outcomes) remember(o.sql, at, !o.error, o.results.at(-1)?.affected ?? o.results.at(-1)?.rows.length ?? null, o.error ? { error: o.error.message } : {})
    return report
  },
  affected: (_id, _database, sql) => affected(sql),
  findPeople: (_id, _database, schema, _job) => workspace.apart('', new AbortController().signal, (s) => findPeople(s, 'sqlite', schema, settings.personal, new AbortController().signal)),
  findPerson: (_id, _database, schema, value, columns, _job) => workspace.apart('', new AbortController().signal, (s) => findPerson(s, 'sqlite', schema, value, columns, new AbortController().signal)),
  rehearse: (_id, _database, sql) => rehearsals.start(workspace, '', sql, plainTable),
  applyRehearsed: async (token) => {
    const { sql } = rehearsals.about(token)
    const at = Date.now()
    const done = await rehearsals.apply(token, true)
    if (done.applied) remember(sql, at, true, done.rows ?? null, {})
    return done
  },
  undoRehearsed: (token) => rehearsals.undo(token),
  rehearseApproval: (id) => rehearsals.start(workspace, '', asked.get(id)!.sql, plainTable),
  cancel: (_id, tab) => workspace.cancel(tab),
  endTransaction: (_id, tab, action) => workspace.endTransaction(tab, action),
  closeTab: (_id, tab) => workspace.closeSlot(tab),
  browse: async (_id, tab, database, request) => { await setUp; return workspace.browse(tab, database, request, await describe(request.schema, request.table)) },
  summarizeColumn: async (_id, tab, database, request, column) => workspace.summarizeColumn(tab, database, request, await describe(request.schema, request.table), column),
  count: async (_id, tab, database, request) => workspace.count(tab, database, request, await describe(request.schema, request.table)),
  applyChanges: async (_id, tab, database, schema, table, changes) => {
    let undo: RowChange[] | null = null
    const count = await workspace.applyChanges(tab, database, changes, await describe(schema, table), (back) => { undo = back })
    return { count, undo }
  },
  applySchema: (_id, database, statements) => workspace.applySchema(database, statements),
  diagram: (_id, database, schema) => workspace.catalog(database, (s) => s.diagram(schema)),
  checkUp: (_id, database, schema) => workspace.catalog(database, (s) => checkUp(s, 'sqlite', schema)),
  find: async (_id, tab, database, schema, table, request) => workspace.find(tab, database, await describe(schema, table), request),
  export: async (_id, database, { source, format, suggestedName }) => {
    if (format === 'xlsx') throw new DbError('Excel files are made by the app. Here, choose another format.')
    const table = 'browse' in source ? { schema: source.browse.schema, name: source.browse.table } : null
    const sql = 'sql' in source ? source.sql : browseSql(source.browse, await describe(source.browse.schema, source.browse.table), 'sqlite', false)
    const out = formatter(format as TextFormat, 'sqlite', table)
    const parts: string[] = []
    let rows = 0
    await workspace.export(database, sql, { columns: async (c) => { parts.push(out.open(c)) }, rows: async (r) => { parts.push(out.rows(r)); rows += r.length } }, new AbortController().signal)
    return { rows, path: download(`${suggestedName}.${extensionOf(format)}`, [...parts, out.close()]) }
  },
  cancelExport: () => {},
  definitions: (_id, database, schema) => workspace.catalog(database, (s) => readDefinitions(s, schema)),
  testData: (_id, database, schema, table) => workspace.catalog(database, async (s) => testDataContext(s, 'sqlite', await s.describeTable(schema, table), false)),
  fillTable: async (_id, database, schema, table, { plan, count }) => {
    if (!Number.isInteger(count) || count < 1 || count > 10_000) throw new DbError('Choose from 1 to 10,000 rows here. The app adds up to a million.')
    const context = await workspace.catalog(database, async (s) => testDataContext(s, 'sqlite', await s.describeTable(schema, table), true))
    const { columns, batches } = testRows(context, plan, 'sqlite', count, Math.random)
    return workspace.importRows(database, context.detail, columns, batches, new AbortController().signal, () => {})
  },
  copy: async (text, html) => {
    if (html) await navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob([text], { type: 'text/plain' }), 'text/html': new Blob([html], { type: 'text/html' }) })])
    else await navigator.clipboard.writeText(text)
  },
  copySelection: () => { document.execCommand('copy') },
  copyImage: async (url) => navigator.clipboard.write([new ClipboardItem({ 'image/png': await (await fetch(url)).blob() })]),
  saveText: (name, content) => download(name, [content]),
  saveSql: (_path, name, content) => download(name, [content]),
  dashboards: () => boards.all(), saveDashboard: (d) => boards.put(d), removeDashboard: (id) => boards.drop(id),
  plugins: () => plugins, savePlugin: (p) => { plugins = withPlugin(plugins, p) }, removePlugin: (id) => { plugins = plugins.filter((p) => p.id !== id) },
  notebooks: () => books.all(), saveNotebook: (n) => books.put(n), removeNotebook: (id) => books.drop(id),
  savedQueries: () => queries.all(), saveQuery: (q) => queries.put(q), removeQuery: (id) => queries.drop(id),
  dataChecks: (_id, database, schema, table) => checks.get(JSON.stringify([database, schema, table])) ?? [], saveDataChecks: (_id, database, schema, table, next) => { checks.set(JSON.stringify([database, schema, table]), next) },
  schedules: () => [], places: () => [], sharedFolder: () => null, keptShapes: () => [], branches: () => [], migrationFolder: () => null, combinedTables: () => [], newerVersion: () => null, toolServers: () => [], aiClients: () => [],
  history: (search) => { const word = search.trim().toLowerCase(); return history.filter((h) => h.sql.toLowerCase().includes(word)).slice(0, 300) },
  clearHistory: () => { history = [] },
  aiHistory: () => history.filter((h) => h.source), aiLog: () => history.filter((h) => h.source),
  getSettings: () => settings, saveSettings: (s) => { settings = { ...s, checkUpdates: false } },
  getTabs: () => tabs, saveTabs: (t) => { tabs = t }, setUnsavedEdits: () => {},
  openPage: (page) => { open(page === 'guide' ? '../../guide/' : page === 'news' ? '../../news/' : '../../download/', '_blank', 'noopener') },
  aiStatus: () => ai,
  assistant: () => ({ service: 'claude', url: '', model: '', hasKey: false, ready: false, explores: [] }),
  endTrust: () => ai,
  answerApproval: async (id, allow) => {
    const request = asked.get(id)
    asked.delete(id)
    if (!request) return
    const at = Date.now()
    if (!allow) { remember(request.sql, at, false, null, { source: request.client, decision: 'declined', reason: request.reason, error: 'Declined' }); return }
    const { outcomes } = await workspace.run('ai', request.sql, { database: '', maxRows: 100, manualCommit: false })
    remember(request.sql, at, !outcomes[0]?.error, outcomes[0]?.results[0]?.affected ?? null, { source: request.client, decision: 'approved', reason: request.reason })
    await show(AFTER_AI, 'Kitchen prices')
  },
}

/** Tells the page around this one what was done, so that it can tick off its tasks. */
const tell = (did: string, detail: Record<string, unknown> = {}): void => { if (parent !== window) parent.postMessage({ storelight: did, ...detail }, location.origin) }
function report(name: RequestName, args: unknown[], value: unknown): void {
  if (name === 'browse') { const r = args[3] as Parameters<Requests['browse']>[3]; tell('browse', { table: r.table, filtered: r.filters.length > 0 || r.rawWhere !== '' }) }
  else if (name === 'run') { const { outcomes } = value as ReturnType<Requests['run']>; tell('run', { sql: (args[1] as Parameters<Requests['run']>[1]).script, failed: outcomes.some((o) => o.error), rows: outcomes.at(-1)?.results.at(-1)?.rows.length ?? 0 }) }
  else if (name === 'answerApproval') tell('answer', { allow: args[1] })
  else if (name === 'applyChanges' || name === 'copy' || name === 'copySelection' || name === 'saveDashboard') tell(name)
}
addEventListener('copy', () => tell('copy'))

export const bridge: Bridge = {
  ready: () => tell('ready'),
  request: async (name, args) => {
    const handler = handlers[name] as ((...args: unknown[]) => unknown) | undefined
    try {
      if (!handler) throw new DbError('This needs the app. Here, everything works on the sample shop only.')
      const value = await handler(...args)
      report(name, args, value)
      return { ok: true, value }
    } catch (error) {
      return { ok: false, error: toErrorInfo(error) }
    }
  },
  onMenu: on(heard.menu), onApproval: on(heard.approval), onOpenQuery: () => () => {},
  onExportProgress: () => () => {}, onApprovalEnded: () => () => {}, onOpenDashboard: () => () => {}, onOpenNotebook: () => () => {}, onToolQuestion: () => () => {}, onToolQuestionEnded: () => () => {},
  onPhoneChanged: () => () => {}, onOpenSchedules: () => () => {}, onSchedulesChanged: () => () => {}, onAiChanged: () => () => {}, onAssistantText: () => () => {}, onLive: () => () => {},
  platform,
}

// In the app, the menu of the system listens to these.
addEventListener('keydown', (e) => {
  const keys = pressed(e, mac)
  const command = keys && commandFor(keys, settings.keys, mac)
  if (!command) return
  e.preventDefault()
  for (const listener of heard.menu) listener(command)
})

addEventListener('message', async (e: MessageEvent<{ ask?: string; sql?: string; title?: string }>) => {
  if (e.origin !== location.origin || e.source !== parent) return
  if (e.data.ask === 'query' && e.data.sql) await show(e.data.sql, e.data.title ?? 'Query')
  if (e.data.ask === 'ai') {
    await setUp
    const affects = await affected(AI_SQL)
    const request: ApprovalRequest = { id: crypto.randomUUID(), client: 'A pretend AI tool', connectionId: profile.id, connectionName: profile.name, environment: profile.environment, database: '', sql: AI_SQL, reason: 'You asked me to raise the kitchen prices by 10%.', dangers: judge(AI_SQL, 'sqlite').dangers, canTrust: false, ...(affects ? { affects } : {}) }
    asked.set(request.id, request)
    for (const listener of heard.approval) listener(request)
  }
})
