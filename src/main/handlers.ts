import { createWriteStream } from 'node:fs'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { basename, extname, join } from 'node:path'
import { app, clipboard, ClipboardItem, dialog, nativeTheme, Notification, shell, type FileFilter } from 'electron'
import { closeDuckdb, createDuckdb } from '../core/duckdb'
import { DbError, toErrorInfo } from '../core/errors'
import { compareRows } from '../core/compareRows'
import type { StreamSink } from '../core/driver'
import { bytesOf } from '../shared/picture'
import { tableName, type CombinedTable } from '../shared/combine'
import { fillFrom, joinOnce } from './combine'
import { MAX_CHECKS, sameTable, type TableChecks } from '../shared/dataChecks'
import { MAX_KEPT, type KeptShape, type SchemaShape } from '../shared/compare'
import { copyTables } from '../core/copy'
import { findPeople, findPerson } from '../core/people'
import { Debugging, readRoutine } from '../core/debugger'
import { Rehearsals } from '../core/rehearse'
import { writeSheet } from '../core/sheets'
import { pickSubset } from '../core/subset'
import { ClickhouseSession } from '../core/clickhouse'
import { clickhouseHighest, clickhouseTestContext } from '../core/clickhouseWhole'
import { mongoColumn, MongoSession } from '../core/mongo'
import { mongoTestContext, mongoTestRows } from '../core/mongoWhole'
import { readRights, readUsers } from '../core/users'
import { testDataContext, testRows } from '../core/testData'
import { Workspace } from '../core/workspace'
import type { Elsewhere, Requests } from '../shared/api'
import { createTableSql, draftProblem, type ColumnDraft } from '../shared/ddl'
import { TableGuess } from '../shared/guess'
import { standInRows, type PersonalNames } from '../shared/personal'
import { extensionOf } from '../shared/export'
import { readCodeTables } from '../core/codeTables'
import { readReplication } from '../core/replication'
import { SheetWriter } from '../core/xlsxWrite'
import { browseSql, type SqlEngine } from '../shared/rows'
import { changeRedis, rowToKey } from '../shared/redis'
import { isSheetUrl } from '../shared/sheets'
import { judge, quoteIdent, redact } from '../shared/sql'
import { dropSql } from '../shared/routines'
import { createHash } from 'node:crypto'
import { CARD_ROWS, MAX_CARDS, type Dashboard } from '../shared/dashboard'
import { MAX_CELLS, type Notebook } from '../shared/notebook'
import { missingName } from '../shared/sharing'
import { SharedFolder } from './sharedFolder'
import { MigrationFolders } from './migrationFolders'
import { PhoneServer } from './phone'
import { phoneAnswers } from './phoneAnswers'
import { readPlugins, withPlugin, type Plugin } from '../shared/plugins'
import { Migrator, readRuns } from '../core/migrations'
import { withHistory } from '../shared/migrations'
import { MAX_TEST_ROWS } from '../shared/testData'
import { checkUp } from '../core/checkup'
import { changeClient, clientStates, configFiles } from './aiClients'
import { bringFrom, findConnections } from './bring'
import { isMove, lock, MOST_BYTES, unlock } from './moving'
import { countsOf, joining, MOVE_EXTENSION, MOVE_KINDS, previewOf, readMove, type Here, type MoveContent } from '../shared/moving'
import { discover } from './discover'
import { profileOf } from '../shared/found'
import { canEncrypt } from './vault'
import type { Windows } from './windows'
import { shortProblem } from '../shared/snippets'
import { Assistant, type Tool } from './assistant'
import { ToolServers } from './askTools'
import { tidyMeanings, wordsIn, type Meaning, type Meanings } from '../shared/meanings'
import { describeSchema, instructions, instructionsTogether, JOIN_ROWS, joinReads, likelyTables, MOST_TOGETHER, namesApart, question, RUN_QUERY, runQueryOn, SCHEMA_CHARS, type AssistantPiece, type AssistantTurn } from '../shared/assistant'
import { cosmosColumn } from '../shared/cosmos'
import { dynamoColumn } from '../shared/dynamo'
import { couchColumn } from '../shared/couch'
import { qdrantColumn } from '../shared/qdrant'
import { fireColumn } from '../shared/firestore'
import { cypherFields } from '../shared/cypher'
import { influxFields } from '../shared/influx'
import type { BackupSink } from '../core/backup'
import { remoteOf } from '../shared/remoteSqlite'
import { canBeOpen, hasSchemas, isFile, mainSchema } from '../shared/types'
import type { Schedule } from '../shared/schedule'
import type { Timing } from '../shared/speedup'
import type { Branch, ConnectionProfile, ExportFormat, ExportProgress, ExportRequest, HistoryEntry, LiveBatch, LiveMessage, OpenedFiles, ResultSet, RowChange, SavedQuery, SavedTab, Secrets, Settings, TableDetail } from '../shared/types'
import { compactResult } from '../mcp/server'
import { AiAccessServer, type AiHost } from './ai'
import type { Profiles } from './profiles'
import { backupText, openBackup } from './backupFile'
import { shortNote, writeExport } from './exportFile'
import { fileRows, previewFile } from './importFile'
import { newDatabase, ownDatabase, readFiles, removeOwn } from './openFiles'
import { FIRST_QUERY, SAMPLE } from './sample'
import { inFolder, JsonFile } from './store'
import { readDefinitions } from '../core/definitions'
import type { PlaceMessage } from '../shared/places'
import { Places } from './places'
import { HealthKeeper } from './health'
import { Scheduler } from './scheduler'
import { newerVersion, pageUrl } from './updates'
import { DEFAULT_SETTINGS, parseProfile, parseSecrets, parseSettings } from './validate'

type Handlers = { [K in keyof Requests]: (...args: Parameters<Requests[K]>) => ReturnType<Requests[K]> | Promise<ReturnType<Requests[K]>> }

const HISTORY_LIMIT = 2000
/** Messages in a tenth of a second. A busy server can send more than anyone can read. */
const MOST_LIVE = 500
const DATA_FILES: FileFilter[] = [{ name: 'CSV, Excel or JSON', extensions: ['csv', 'tsv', 'txt', 'xlsx', 'xlsm', 'json', 'jsonl', 'ndjson'] }, { name: 'All files', extensions: ['*'] }]

const FORMAT_NAMES: Record<ExportFormat, string> = { csv: 'CSV', json: 'JSON', jsonl: 'JSON Lines', sql: 'SQL', markdown: 'Markdown', html: 'HTML', xml: 'XML', xlsx: 'Excel', parquet: 'Parquet' }

const byName = <T extends { name: string }>(items: T[]): T[] => items.sort((a, b) => a.name.localeCompare(b.name))

/** Puts made-up values in place of personal ones on their way to a file. */
function withStandIns(sink: StreamSink, key: string, names: PersonalNames, table = ''): StreamSink {
  let swap: ReturnType<typeof standInRows>
  return { columns: (columns) => { swap = standInRows(columns, key, names, table); return sink.columns(columns) }, rows: (rows) => sink.rows(swap(rows)) }
}

export class App {
  private readonly workspaces = new Map<string, Workspace>()
  private readonly exports = new Map<string, AbortController>()
  private readonly listeners = new Map<string, { connection: string; job: AbortController }>()
  /** Functions that are gone through line by line, each by the key of its tab. */
  private readonly debugs = new Map<string, { connection: string; run: Debugging }>()
  private readonly timers = new Map<string, AbortController>()
  private readonly historyFile: JsonFile<HistoryEntry[]>
  private readonly settingsFile: JsonFile<Settings>
  private readonly tabsFile: JsonFile<{ tabs: SavedTab[]; paths: string[] }>
  private readonly queriesFile: JsonFile<SavedQuery[]>
  private readonly dashboardsFile: JsonFile<Dashboard[]>
  private readonly notebooksFile: JsonFile<Notebook[]>
  private readonly pluginsFile: JsonFile<Plugin[]>
  /** What was kept of the structure of databases. Each one is a file of its own in the folder `structures`. */
  private readonly keptFile: JsonFile<KeptShape[]>
  private readonly branchesFile: JsonFile<Branch[]>
  private readonly migrationFolders: MigrationFolders
  private readonly checksFile: JsonFile<TableChecks[]>
  private readonly meaningsFile: JsonFile<Meanings[]>
  /** Where the tables come from that were copied to be joined. */
  private readonly combinedFile: JsonFile<CombinedTable[]>
  private readonly shared: SharedFolder
  /** CSV files picked in a dialog. The interface may read no others. */
  private readonly pickedImports = new Set<string>()
  private readonly pickedBackups = new Set<string>()
  private unsavedEdits = 0
  /** A file from another computer: picked, and then opened with its password. */
  private moving: { path: string; content?: MoveContent } | null = null
  /** What was found on this computer at the last look. */
  private found: Awaited<ReturnType<typeof discover>> | null = null
  /** Passwords typed for connections that are open now, for the ones not in the keychain. */
  private readonly openSecrets = new Map<string, Secrets>()
  readonly ai: AiAccessServer
  readonly schedules: Scheduler
  readonly health: HealthKeeper
  private readonly places: Places
  readonly phone: PhoneServer
  /** Folders picked in a dialog for the files of schedules. The interface may name no others. */
  private readonly pickedFolders = new Set<string>()
  private readonly notes = new Set<Notification>()
  private readonly assistant: Assistant
  private readonly toolServers: ToolServers

  /** Only for something in the list, so that no other file can be named. */
  private keptPath(id: string): string {
    if (!this.keptFile.get().some((k) => k.id === id)) throw new DbError('This kept structure is gone.')
    return inFolder(this.folder, `structures/${id}.json`)
  }

  constructor(
    private readonly folder: string,
    private readonly profiles: Profiles,
    private readonly windows: Windows,
    private readonly progress: (p: ExportProgress) => void,
    private readonly ui: Pick<AiHost, 'notify' | 'attention'>,
  ) {
    this.assistant = new Assistant(folder)
    this.toolServers = new ToolServers(folder, (channel, value) => this.ui.notify(channel, value))
    const secrets = async (id: string): Promise<Secrets | null> => {
      const found = this.openSecrets.get(id) ?? (await this.profiles.secrets(id, { quiet: true }))
      return found.password === undefined && !canBeOpen(this.profiles.get(id)) ? null : found
    }
    this.phone = new PhoneServer(folder, join(import.meta.dirname, '../renderer'), phoneAnswers({
      requests: () => [...this.ai.questions.values()], answer: (id, allow) => this.ai.answer(id, allow, false),
      dashboards: async () => this.handlers.dashboards(), queries: async () => this.handlers.savedQueries(), profiles: () => this.profiles.list(),
      open: async (id) => { if (!this.workspaces.has(id)) await this.handlers.connect(id, {}, false); return this.workspace(id) },
      cover: (set) => {
        const { veil, personalKey, personal } = this.settingsFile.get()
        return veil ? { ...set, rows: standInRows(set.columns, personalKey, personal)(set.rows) } : set
      },
      covers: () => this.settingsFile.get().veil,
    }), (name) => this.ui.notify('phone-changed', name ?? null))
    this.places = new Places(folder)
    this.schedules = new Scheduler(folder, {
      profile: (id) => this.profiles.get(id),
      secrets,
      tell: (title, body, to, file) => {
        const open = (): void => this.ui.notify('open-schedules', null)
        this.tell(title, body, open)
        this.sendAll(to, { title, body, ...(file ? { file } : {}) }, open)
      },
      changed: () => this.ui.notify('schedules-changed', null),
    })
    this.health = new HealthKeeper(folder, { profile: (id) => this.profiles.get(id), secrets, tell: (title, body) => this.tell(title, body, () => {}) }, Number(process.env['DB_CLIENT_HEALTH_MS']) || undefined)
    this.ai = new AiAccessServer(folder, {
      ...ui,
      profiles: () => this.profiles.list(),
      secrets,
      remember: (entries) => this.remember(entries),
      meanings: (id) => this.meaningsOf(id),
      savedQueries: () => [...this.queriesFile.get(), ...this.shared.last.queries],
      addNotebook: async (notebook) => { await this.handlers.saveNotebook(notebook); this.ui.notify('open-notebook', notebook.id) },
      addDashboard: async (dashboard) => { await this.handlers.saveDashboard(dashboard); this.ui.notify('open-dashboard', dashboard.id) },
    })
    const list = <T>(raw: unknown): T[] => {
      if (!Array.isArray(raw)) throw new Error('Expected a list')
      return raw as T[]
    }
    this.historyFile = new JsonFile<HistoryEntry[]>(inFolder(folder, 'history.json'), [], list<HistoryEntry>)
    this.settingsFile = new JsonFile(inFolder(folder, 'settings.json'), DEFAULT_SETTINGS, parseSettings)
    this.tabsFile = new JsonFile(inFolder(folder, 'tabs.json'), { tabs: [], paths: [] }, (raw) => {
      const r = raw as { tabs: unknown; paths: unknown }
      return { tabs: list<SavedTab>(r.tabs), paths: list<string>(r.paths) }
    })
    this.queriesFile = new JsonFile<SavedQuery[]>(inFolder(folder, 'queries.json'), [], list<SavedQuery>)
    this.dashboardsFile = new JsonFile<Dashboard[]>(inFolder(folder, 'dashboards.json'), [], list<Dashboard>)
    this.notebooksFile = new JsonFile<Notebook[]>(inFolder(folder, 'notebooks.json'), [], list<Notebook>)
    this.pluginsFile = new JsonFile<Plugin[]>(inFolder(folder, 'plugins.json'), [], readPlugins)
    this.checksFile = new JsonFile<TableChecks[]>(inFolder(folder, 'checks.json'), [], list<TableChecks>)
    this.meaningsFile = new JsonFile<Meanings[]>(inFolder(folder, 'words.json'), [], list<Meanings>)
    this.migrationFolders = new MigrationFolders(folder)
    this.branchesFile = new JsonFile<Branch[]>(inFolder(folder, 'branches.json'), [], list<Branch>)
    this.keptFile = new JsonFile<KeptShape[]>(inFolder(folder, 'structures.json'), [], list<KeptShape>)
    this.combinedFile = new JsonFile<CombinedTable[]>(inFolder(folder, 'combined.json'), [], list<CombinedTable>)
    this.shared = new SharedFolder(folder, () => this.profiles.list())
    void this.shared.read().catch(() => {})
    nativeTheme.themeSource = this.settingsFile.get().theme
    if (!this.settingsFile.get().personalKey) void this.settingsFile.set({ ...this.settingsFile.get(), personalKey: crypto.randomUUID() }).catch(() => {})
  }

  /** Set by whoever has to know that the settings are different. */
  get language(): string { return this.settingsFile.get().language }
  settingsChanged = (): void => {}
  keysChanged = (): void => {}
  get keys(): Settings['keys'] {
    return this.settingsFile.get().keys
  }
  get keepRunning(): boolean {
    return this.settingsFile.get().keepRunning
  }

  forgetTabs(ids: string[]): void {
    const kept = this.tabsFile.get()
    void this.tabsFile.set({ ...kept, tabs: kept.tabs.filter((t) => !ids.includes(t.id)) }).catch(() => {})
  }

  /** What would be lost by closing now, in words, or null. */
  pendingWork(): string | null {
    const parts: string[] = []
    if (this.unsavedEdits > 0) parts.push(`${this.unsavedEdits} unsaved ${this.unsavedEdits === 1 ? 'change' : 'changes'}`)
    if ([...this.workspaces.values()].some((w) => w.hasOpenTransaction())) parts.push('an open transaction')
    if (this.exports.size > 0) parts.push('a running export, import or backup')
    return parts.length ? parts.join(' and ') : null
  }

  async shutdown(): Promise<void> {
    for (const job of this.exports.values()) job.abort()
    for (const { job } of this.listeners.values()) job.abort()
    this.assistant.stopAll()
    await this.endDebugs(() => true)
    await Promise.all([this.ai.stop().catch(() => {}), this.schedules.stop().catch(() => {}), this.health.stop().catch(() => {}), this.phone.stop().catch(() => {}), this.toolServers.stop().catch(() => {})])
    await Promise.all([...this.workspaces.values()].map((w) => w.close().catch(() => {})))
    this.workspaces.clear()
    await closeDuckdb()
    await Promise.all([this.meaningsFile.settled(), this.historyFile.settled(), this.settingsFile.settled(), this.tabsFile.settled(), this.queriesFile.settled(), this.dashboardsFile.settled(), this.notebooksFile.settled(), this.pluginsFile.settled(), this.keptFile.settled(), this.checksFile.settled(), this.combinedFile.settled(), this.shared.settled(), this.ai.settled(), this.assistant.settled()])
  }

  private workspace(id: string): Workspace {
    const found = this.workspaces.get(id)
    if (!found) throw new DbError('Not connected.', { code: 'NOT_CONNECTED' })
    return found
  }

  /** The table that a statement names, or null when it is not a plain table with a key. */
  /** Work on a connection of its own that `cancelExport` stops. */
  private async asJob<T>(jobId: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const job = new AbortController()
    this.exports.set(jobId, job)
    try { return await work(job.signal) } catch (error) {
      if (job.signal.aborted) throw new DbError('Stopped.', { code: 'STOPPED' })
      throw error
    } finally { this.exports.delete(jobId) }
  }
  private readonly rehearsals = new Rehearsals<Workspace>()
  private async tableNamed(id: string, database: string, names: string[]): Promise<TableDetail | null> {
    try {
      const { engine, database: own } = this.workspace(id).profile
      // A name with more parts could be in another database.
      if (names.length > 2) return null
      const place = hasSchemas(engine) ? database : ''
      const main = hasSchemas(engine) ? mainSchema(engine, engine === 'oracle' ? (await this.workspace(id).info(place)).schemas : []) : engine === 'sqlite' ? 'main' : database || own
      const detail = await this.describe(id, place, names.length === 2 ? names[0]! : main, names.at(-1)!)
      return detail.kind === 'table' && detail.rowKey.length ? detail : null
    } catch {
      return null
    }
  }
  private describe(id: string, database: string, schema: string, table: string): Promise<TableDetail> {
    return this.workspace(id).describe(database, schema, table)
  }

  /** Reads every row of a table with its filters, or of a query. */
  private async reader(id: string, database: string, source: ExportRequest['source']): Promise<(sink: StreamSink, signal: AbortSignal) => Promise<void>> {
    const workspace = this.workspace(id)
    if ('sql' in source) return (sink, signal) => workspace.export(database, source.sql, sink, signal)
    const { browse } = source
    const detail = await this.describe(id, database, browse.schema, browse.table)
    if (workspace.profile.engine === 'redis') return (sink, signal) => workspace.exportKeys(database, browse, detail, sink, signal)
    const sql = browseSql(browse, detail, workspace.profile.engine, false)
    return (sink, signal) => workspace.export(database, sql, sink, signal)
  }

  /** Makes a database with a table for each file, and connects to it. */
  async openFiles(filePaths: string[], jobId: string): Promise<OpenedFiles> {
    const job = new AbortController()
    this.exports.set(jobId, job)
    this.progress({ jobId, rows: 0 })
    const profile = await newDatabase(this.folder, filePaths.length === 1 ? basename(filePaths[0]!) : `${basename(filePaths[0]!)} and ${filePaths.length - 1} more`)
    const saved = await this.profiles.save(profile, {}, [])
    let part = 0
    let before = 0
    try {
      await this.handlers.connect(profile.id, {}, false)
      const { tables, problems } = await readFiles(filePaths, {
        signal: job.signal,
        read: async (table, request) => {
          this.pickedImports.add(request.path)
          const child = `${jobId}/${part++}`
          const stop = (): void => this.exports.get(child)?.abort()
          job.signal.addEventListener('abort', stop, { once: true })
          try {
            const rows = await this.handlers.importFile(profile.id, '', 'main', table, { ...request, jobId: child }, true)
            before += rows
            this.progress({ jobId, rows: before })
            return rows
          } finally {
            job.signal.removeEventListener('abort', stop)
          }
        },
      })
      if (!tables.length) throw new DbError(problems[0]?.message ?? 'There is nothing in these files.', problems[0] ? { detail: problems.map((p) => p.file).join(', ') } : {})
      return { profile: saved, tables, problems }
    } catch (error) {
      await this.handlers.removeProfile(profile.id)
      throw job.signal.aborted ? new DbError('Stopped. Nothing was opened.', { code: 'CANCELLED' }) : error
    } finally {
      this.exports.delete(jobId)
    }
  }

  /** Copies rows into a table of a database for combining. */
  private async copyInto(target: string, table: string, from: CombinedTable['from'], jobId: string, signal: AbortSignal, before = 0): Promise<{ rows: number; cut: boolean }> {
    const { engine } = this.workspace(from.connectionId).profile
    if ('sql' in from.source && judge(from.source.sql, engine).effect !== 'read') throw new DbError('Only a query that reads can be combined with others.')
    const read = await this.reader(from.connectionId, from.database, from.source)
    const into = this.workspace(target)
    let reported = 0
    return fillFrom(into, table, `${into.profile.file}.${crypto.randomUUID()}.rows`, signal, (sink) => read(sink, signal), (rows) => {
      if (Date.now() - reported < 200) return
      reported = Date.now()
      this.progress({ jobId, rows: before + rows })
    })
  }

  private aiEntries(): HistoryEntry[] {
    return this.historyFile.get().filter((h) => h.source && h.source !== 'Ask AI').map((h) => { const undo = h.undone ? 'done' : this.ai.undoState(h.id); return undo ? { ...h, undo } : h })
  }

  private debugging(key: string): Debugging {
    const found = this.debugs.get(key)
    if (!found) throw new DbError('This has ended already. Start it again.')
    return found.run
  }
  /** Lets functions go that wait at a line, because the server would hold them for good. */
  private async endDebugs(which: (debug: { connection: string }) => boolean): Promise<void> {
    const ending = [...this.debugs].filter(([, d]) => which(d))
    for (const [key] of ending) this.debugs.delete(key)
    await Promise.all(ending.map(([, d]) => d.run.end().catch(() => {})))
  }

  private async remember(entries: HistoryEntry[]): Promise<void> {
    if (!entries.length) return
    const all = [...entries.reverse(), ...this.historyFile.get()]
    // What was decided about AI tools is kept longer, for the report.
    await this.historyFile.set([...all.slice(0, HISTORY_LIMIT), ...all.slice(HISTORY_LIMIT).filter((h) => h.decision).slice(0, HISTORY_LIMIT)])
  }

  private async approve(path: string): Promise<void> {
    const state = this.tabsFile.get()
    if (!state.paths.includes(path)) await this.tabsFile.set({ ...state, paths: [path, ...state.paths].slice(0, 200) })
  }

  private importPath(path: string): string {
    if (!this.pickedImports.has(path)) throw new DbError('Choose the file again.')
    return path
  }

  private async askWhereToSave(name: string, filters: FileFilter[]): Promise<string | null> {
    const defaultPath = name.replace(/[/\\:*?"<>|\0]/g, '_').slice(0, 120)
    const { canceled, filePath } = await dialog.showSaveDialog(this.windows.current(), { defaultPath, filters })
    return canceled || !filePath ? null : filePath
  }

  /** The tables of a database as the assistant gets to see them: names, types and comments, and no rows. */
  private async schemaFor(id: string, database: string, about: string, sql: string, among = 1): Promise<{ version: string; database: string; schema: string }> {
    const workspace = this.workspace(id)
    const { engine } = workspace.profile
    const info = await workspace.info(hasSchemas(engine) ? database : '')
    const name = database || info.database
    const system = /^(?:pg_catalog|pg_toast|information_schema|sys|INFORMATION_SCHEMA|SYS|SYSTEM)$/
    const schemas = hasSchemas(engine) ? info.schemas.filter((s) => !system.test(s)).slice(0, 8) : name || engine === 'sqlite' ? [engine === 'sqlite' ? 'main' : name] : []
    const all: Record<string, string[]> = {}
    const places = new Map<string, { schema: string; table: string }>()
    for (const schema of schemas) {
      for (const [table, columns] of Object.entries(await workspace.catalog(database, (s) => s.columnNames(schema)))) {
        const key = schemas.length > 1 ? `${schema}.${table}` : table
        all[key] = columns
        places.set(key, { schema, table })
      }
    }
    const details: TableDetail[] = []
    for (const key of likelyTables(about, sql, all)) {
      const { schema, table } = places.get(key)!
      // Without the right to see one table, the others still help.
      const detail = await this.describe(id, database, schema, table).catch(() => null)
      if (detail) details.push(detail)
    }
    return { version: `${info.flavor} ${info.version}`, database: name, schema: describeSchema(all, details, engine, Math.floor(SCHEMA_CHARS / among)) }
  }

  private meaningsOf(id: string): Meaning[] {
    const kept = this.meaningsFile.get().find((m) => m?.connectionId === id)?.words
    return Array.isArray(kept) ? kept : []
  }

  /** Databases that are a file of this app stay behind, because only their address would arrive. */
  private movable(): ConnectionProfile[] {
    return this.profiles.list().map((p) => this.profiles.get(p.id)).filter((p) => !ownDatabase(this.folder, p))
  }
  private have(): Here {
    return {
      profiles: this.profiles.list(), queries: this.queriesFile.get(), dashboards: this.dashboardsFile.get(), notebooks: this.notebooksFile.get(), schedules: this.schedules.list(),
      checks: this.checksFile.get(), words: this.meaningsFile.get(), plugins: this.pluginsFile.get(), places: this.places.list(),
    }
  }

  readonly handlers: Handlers = {
    moveCounts: () => {
      const { profiles: _, ...here } = this.have()
      const movable = new Set(this.movable().map((p) => p.id))
      const passwords = this.profiles.list().filter((p) => movable.has(p.id) && p.savedSecrets.length > 0).length
      return { ...countsOf({ ...here, connections: [] }), connections: movable.size, passwords }
    },
    moveOut: async (password, withSecrets, layouts) => {
      const { profiles: _, ...here } = this.have()
      const connections: MoveContent['connections'] = []
      for (const profile of this.movable()) connections.push({ profile, secrets: withSecrets === true ? await this.profiles.secrets(profile.id) : {} })
      const { personalKey: _key, ...settings } = this.settingsFile.get()
      const content = { version: 1, at: Date.now(), ...here, schedules: here.schedules.map(({ running: _running, ...s }: Schedule & { running?: boolean }) => s), places: await this.places.toMove(withSecrets === true), connections, settings, layouts: String(layouts).slice(0, 5_000_000) }
      const bytes = await lock(content, password)
      const day = new Date()
      const name = `Storelight ${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}.${MOVE_EXTENSION}`
      const path = await this.askWhereToSave(name, [{ name: 'Storelight', extensions: [MOVE_EXTENSION] }])
      if (path) await writeFile(path, bytes, { mode: 0o600 })
      return path
    },
    pickMove: async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog(this.windows.current(), { properties: ['openFile'], filters: [{ name: 'Storelight', extensions: [MOVE_EXTENSION] }, { name: 'All files', extensions: ['*'] }] })
      const path = filePaths[0]
      if (canceled || !path) return null
      const { size } = await stat(path)
      if (size > MOST_BYTES || !isMove(await readFile(path))) throw new DbError('This is not a file that Storelight made to move to another computer.')
      this.moving = { path }
      return basename(path)
    },
    openMove: async (password) => {
      if (!this.moving) throw new DbError('Choose the file again.')
      const { path } = this.moving
      const raw = await unlock(await readFile(path), password)
      let content: MoveContent
      try { content = readMove(raw, { profile: parseProfile, secrets: parseSecrets, plugins: readPlugins, settings: parseSettings }) } catch (error) { throw new DbError((error as Error).message) }
      this.moving = { path, content }
      return previewOf(content, this.have())
    },
    moveIn: async (choice) => {
      const content = this.moving?.content
      if (!content) throw new DbError('Choose the file again.')
      const joined = joining(content, this.have(), { connections: Array.isArray(choice.connections) ? choice.connections : [], kinds: MOVE_KINDS.filter((k) => choice.kinds.includes(k)), settings: choice.settings === true })
      const keeps = await canEncrypt()
      const failed: string[] = []
      let unsaved = 0
      let withPassword = 0
      const added: typeof joined.connections = []
      for (const c of joined.connections) {
        const some = Object.keys(c.secrets).length > 0
        try {
          await this.profiles.save(c.profile, keeps ? c.secrets : {}, [])
          if (some && keeps) withPassword++
          else if (some) unsaved++
          added.push(c)
        } catch (error) { failed.push(`${c.profile.name}: ${toErrorInfo(error).message}`) }
      }
      await this.queriesFile.set(byName([...this.queriesFile.get(), ...joined.queries]))
      await this.dashboardsFile.set(byName([...this.dashboardsFile.get(), ...joined.dashboards]))
      await this.notebooksFile.set(byName([...this.notebooksFile.get(), ...joined.notebooks]))
      await this.checksFile.set([...this.checksFile.get(), ...joined.checks])
      await this.meaningsFile.set([...this.meaningsFile.get(), ...joined.words])
      const counts = { ...countsOf(joined), connections: added.length, passwords: withPassword }
      const each = async <T extends { name: string }>(kind: 'plugins' | 'places' | 'schedules', items: T[], save: (item: T) => Promise<unknown>): Promise<void> => {
        for (const item of items) try { await save(item) } catch (error) { counts[kind]--; failed.push(`${item.name}: ${error instanceof Error ? error.message : String(error)}`) }
      }
      await each('plugins', joined.plugins, async (p) => this.pluginsFile.set(withPlugin(this.pluginsFile.get(), p)))
      await each('places', joined.places, (p) => this.places.take(p))
      await each('schedules', joined.schedules, (s) => this.schedules.save(s))
      if (joined.settings) await this.handlers.saveSettings({ ...joined.settings, personalKey: this.settingsFile.get().personalKey })
      this.moving = null
      this.windows.tellOthers({ profiles: true } satisfies Elsewhere)
      return { counts, unsaved, layouts: joined.layouts, failed }
    },
    embedders: (from) => this.assistant.embedders(from === 'ollama' ? 'ollama' : 'assistant'),
    embed: (by, text, size) => this.assistant.embed({ from: by.from === 'ollama' ? 'ollama' : 'assistant', model: String(by.model) }, String(text).slice(0, 20_000), typeof size === 'number' ? size : null),
    meanings: (id) => this.meaningsOf(id),
    saveMeanings: async (id, raw) => {
      this.profiles.get(id)
      const { words, problem } = tidyMeanings(raw)
      if (problem) throw new DbError(problem)
      await this.meaningsFile.set([...this.meaningsFile.get().filter((m) => m.connectionId !== id), ...(words.length ? [{ connectionId: id, words }] : [])])
      return words
    },
    assistant: () => this.assistant.status(),
    saveAssistant: (settings, key) => this.assistant.save(settings, String(key).trim()),
    forgetAssistant: () => this.assistant.forget(),
    setExploring: (id, allow) => { this.profiles.get(id); return this.assistant.setExploring(id, allow === true) },
    assistantModels: (settings, key) => this.assistant.models(settings, String(key).trim()),
    stopAssistant: (id) => { this.assistant.stop(id); this.timers.get(id)?.abort() },
    askAssistant: async (id, request) => {
      const { engine } = this.workspace(id).profile
      const last = request.turns.at(-1)
      if (!last?.text.trim()) throw new DbError('Write a question first.')
      const allowed = (connection: string): boolean => this.assistant.status().explores.includes(connection)
      const explores = !request.direct && allowed(id)
      const also = request.direct ? [] : (request.also ?? []).filter((a, i, all) => a.connection !== id && all.findIndex((b) => b.connection === a.connection) === i).slice(0, MOST_TOGETHER - 1)
      if (also.length && ![id, ...also.map((a) => a.connection)].every(allowed)) throw new DbError('Allow Ask AI to run queries on each of these databases first.')
      const asked = [{ connection: id, database: request.database }, ...also]
      const about = request.turns.filter((t) => t.role === 'user').map((t) => t.text).join('\n')
      const names = namesApart(asked.map((a) => this.profiles.get(a.connection).name))
      const places = await Promise.all(asked.map(async (a, i) => ({ ...a, name: names[i]!, engine: this.workspace(a.connection).profile.engine, words: this.meaningsOf(a.connection), ...(await this.schemaFor(a.connection, a.database, [about, ...wordsIn(about, this.meaningsOf(a.connection)).map((w) => w.means)].join('\n'), a.connection === id ? request.sql : '', asked.length)) })))
      const place = places[0]!
      const turns: AssistantTurn[] = [...request.turns.slice(0, -1), { role: 'user', text: question(last.text, request.sql, request.error, request.extra, engine), ...(last.pictures ? { pictures: last.pictures } : {}) }]
      const tell = (piece: Omit<AssistantPiece, 'id'>): void => this.ui.notify('assistant-text', { id: request.id, ...piece } satisfies AssistantPiece)
      const placeNamed = (name: unknown): number => {
        const at = also.length ? names.indexOf(String(name)) : 0
        if (at < 0) throw new DbError(`There is no database called ${String(name)}. There are ${names.join(', ')}.`)
        return at
      }
      const readOn = async (at: number, sql: unknown, rows: number, signal: AbortSignal, kept = false): Promise<ResultSet> => {
        if (typeof sql !== 'string' || !sql.trim()) throw new DbError('Send the statement as sql.')
        const { connection, database } = asked[at]!
        const step = { sql, ...(also.length ? { on: names[at]! } : {}), ...(kept ? { kept: true as const } : {}) }
        // Asked each time, because it can be withdrawn while an answer is written.
        if (!allowed(connection)) throw new DbError('The person no longer allows queries.')
        try {
          const set = await this.ai.readGuarded(this.profiles.get(connection), database, sql, rows, { client: 'Ask AI', signal })
          tell({ step: { ...step, rows: set.rows.length } })
          return set
        } catch (error) {
          if (!signal.aborted) tell({ step: { ...step, rows: 0, error: toErrorInfo(error).message } })
          throw error
        }
      }
      const read = async (input: unknown, signal: AbortSignal): Promise<string> => {
        const { sql, database } = (input ?? {}) as { sql?: unknown; database?: unknown }
        return JSON.stringify(compactResult(await readOn(placeNamed(database), sql, 100, signal)))
      }
      const joined = async (input: unknown, signal: AbortSignal): Promise<string> => {
        const { reads, sql } = (input ?? {}) as { reads?: { table?: unknown; database?: unknown; sql?: unknown }[]; sql?: unknown }
        if (!Array.isArray(reads) || !reads.length || reads.length > 8 || typeof sql !== 'string' || !sql.trim()) throw new DbError('Send one to eight reads, and the query that joins them as sql.')
        const named = reads.map((r) => ({ ...r, table: String(r?.table ?? ''), at: placeNamed(r?.database) }))
        if (named.some((r) => tableName(r.table) !== r.table) || new Set(named.map((r) => r.table)).size < named.length) throw new DbError('Give each read its own table name, in small letters, digits and _.')
        const tables: { name: string; set: ResultSet }[] = []
        for (const r of named) tables.push({ name: r.table, set: await readOn(r.at, r.sql, JOIN_ROWS, signal, true) })
        const step = { sql, on: 'Joined on this computer' }
        try {
          const set = await joinOnce(tables, sql, 100, signal)
          tell({ step: { ...step, rows: set.rows.length } })
          return JSON.stringify({ ...compactResult(set), reads: tables.map((t) => ({ table: t.name, columns: t.set.columns.map((c) => c.name), rows: t.set.rows.length, ...(t.set.truncated ? { cut: `Only the first ${JOIN_ROWS} rows were used, so sums and counts over it are too low.` } : {}) })) })
        } catch (error) {
          if (!signal.aborted) tell({ step: { ...step, rows: 0, error: toErrorInfo(error).message } })
          throw error
        }
      }
      const others = request.direct ? [] : (await this.toolServers.tools((server, error) => tell({ step: { tool: server, sql: '', rows: 0, error: toErrorInfo(error).message } }))).map((tool): Tool => ({
        ...tool,
        run: async (input, signal) => {
          const step = { tool: tool.label, sql: JSON.stringify(input, null, 2), rows: 0 }
          try {
            const text = await tool.run(input, signal)
            tell({ step })
            return text
          } catch (error) {
            if (!signal.aborted) tell({ step: { ...step, error: toErrorInfo(error).message } })
            throw error
          }
        },
      }))
      const system = also.length ? instructionsTogether(places, others.length > 0) : instructions(engine, place.version, place.database, place.schema, explores, others.length > 0, place.words)
      const own = also.length ? [{ ...runQueryOn(places), run: read }, { ...joinReads(places), run: joined }] : explores ? [{ ...RUN_QUERY, run: read }] : []
      return this.assistant.ask(request.id, system, turns, (text) => tell({ text }), [...own, ...others])
    },
    toolServers: () => this.toolServers.list(),
    saveToolServer: (server, secret) => this.toolServers.save(server, secret),
    removeToolServer: (id) => this.toolServers.remove(id),
    answerTool: (id, allow, always) => this.toolServers.answer(id, allow === true, always === true),
    listProfiles: () => this.profiles.list(),
    saveProfile: async (raw, secrets, forget) => {
      const profile = parseProfile(raw)
      const saved = await this.profiles.save(profile, parseSecrets(secrets), forget)
      // The old settings must not stay in use.
      await this.handlers.disconnect(profile.id)
      await this.ai.forget(profile.id, false)
      await this.health.renew(profile.id)
      this.windows.tellOthers({ profiles: true } satisfies Elsewhere)
      return saved
    },
    removeProfile: async (id) => {
      await this.handlers.disconnect(id)
      await this.ai.forget(id, true)
      await this.health.forget(id)
      await this.assistant.setExploring(id, false)
      const own = ownDatabase(this.folder, this.profiles.get(id))
      await this.profiles.remove(id)
      this.windows.tellOthers({ profiles: true } satisfies Elsewhere)
      for (const k of this.keptFile.get().filter((k) => k.connectionId === id)) await this.handlers.removeKeptShape(k.id)
      await this.migrationFolders.forget(id)
      if (this.branchesFile.get().some((b) => b.connectionId === id)) await this.branchesFile.set(this.branchesFile.get().filter((b) => b.connectionId !== id))
      if (this.checksFile.get().some((c) => c.connectionId === id)) await this.checksFile.set(this.checksFile.get().filter((c) => c.connectionId !== id))
      if (this.meaningsFile.get().some((m) => m.connectionId === id)) await this.meaningsFile.set(this.meaningsFile.get().filter((m) => m.connectionId !== id))
      if (own) await removeOwn(own)
      if (this.combinedFile.get().some((c) => c.connection === id)) await this.combinedFile.set(this.combinedFile.get().filter((c) => c.connection !== id))
    },
    discover: async () => {
      this.found = await discover()
      const here = this.profiles.list().filter((p) => !p.ssh.enabled && /^(?:localhost|127\.|::1|\[::1\])/.test(p.host))
      return {
        containers: this.found.containers,
        servers: this.found.servers.map((s) => { const known = s.closed ? undefined : here.find((p) => p.engine === s.engine && p.port === s.port); return known ? { ...s, known: known.id } : s }),
      }
    },
    addFound: async (key) => {
      const server = this.found?.servers.find((s) => s.key === key)
      if (!server || server.closed) throw new DbError('This server is not there any more. Look again.')
      const password = this.found!.passwords.get(key)
      const saves = password !== undefined && (await canEncrypt())
      const profile = await this.profiles.save(parseProfile(profileOf(server, crypto.randomUUID())), saves ? { password } : {}, [])
      return { profile, ...(password !== undefined && !saves ? { unsaved: true as const } : {}) }
    },
    findConnections: () => findConnections(),
    openConnections: async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog(this.windows.current(), { properties: ['openFile', 'showHiddenFiles'], filters: [{ name: 'Connections', extensions: ['json', 'plist', 'xml', 'conf'] }, { name: 'All files', extensions: ['*'] }] })
      return canceled || !filePaths[0] ? null : bringFrom(filePaths[0])
    },
    setFolder: async (ids, folder) => {
      for (const id of ids) await this.profiles.save(parseProfile({ ...this.profiles.get(id), folder }), {}, [])
      this.windows.tellOthers({ profiles: true } satisfies Elsewhere)
    },
    trustHost: async (id, fingerprint) => {
      const profile = this.profiles.get(id)
      await this.profiles.save(parseProfile({ ...profile, ssh: { ...profile.ssh, trustedFingerprint: fingerprint } }), {}, [])
    },
    testProfile: async (raw, secrets) => {
      const profile = parseProfile(raw)
      const workspace = new Workspace(profile, await this.profiles.secrets(profile.id, { typed: parseSecrets(secrets) }))
      try {
        return await workspace.connect()
      } finally {
        await workspace.close()
      }
    },
    connect: async (id, rawSecrets, remember) => {
      const existing = this.workspaces.get(id)
      if (existing) return existing.connect()
      const secrets = parseSecrets(rawSecrets)
      const all = await this.profiles.secrets(id, { typed: secrets })
      const workspace = new Workspace(this.profiles.get(id), all)
      try {
        const info = await workspace.connect()
        if (remember) await this.profiles.save(this.profiles.get(id), secrets, [])
        const raced = this.workspaces.get(id)
        if (raced) {
          await workspace.close()
          return info
        }
        this.workspaces.set(id, workspace)
        this.openSecrets.set(id, all)
        this.windows.tellOthers({ connected: [id, info], profiles: true } satisfies Elsewhere)
        return info
      } catch (error) {
        await workspace.close()
        throw error
      }
    },
    disconnect: async (id) => {
      const workspace = this.workspaces.get(id)
      for (const l of this.listeners.values()) if (l.connection === id) l.job.abort()
      await this.endDebugs((d) => d.connection === id)
      this.workspaces.delete(id)
      this.openSecrets.delete(id)
      if (workspace) this.windows.tellOthers({ gone: id } satisfies Elsewhere)
      await workspace?.close()
    },

    info: (id, database) => this.workspace(id).info(database),
    objects: (id, database, schema) => this.workspace(id).catalog(database, (s) => s.listObjects(schema)),
    table: (id, database, schema, table) => this.describe(id, database, schema, table),
    columns: (id, database, schema) => this.workspace(id).catalog(database, (s) => s.columnNames(schema)),
    definition: (id, database, schema, object) => this.workspace(id).catalog(database, (s) => s.definition(schema, object)),

    definitions: (id, database, schema) => this.workspace(id).catalog(database, (s) => readDefinitions(s, schema)),
    replication: (id, database) => this.workspace(id).catalog(database, readReplication),
    codeTables: (id, database, schema, table) => readCodeTables(this.workspace(id), database, schema, table),
    resultSource: (id, database, sql, columns) => this.workspace(id).resultSource(database, sql, columns),
    run: async (id, request) => {
      const workspace = this.workspace(id)
      const at = Date.now()
      const report = await workspace.run(request.tab, request.script, {
        database: request.database,
        maxRows: Math.min(Math.max(1, request.maxRows), 100_000),
        manualCommit: request.manualCommit,
        ...(request.goOn ? { goOn: true } : {}),
        ...(this.settingsFile.get().keepUndo && !request.repeated ? { undoIn: (names) => this.tableNamed(id, request.database, names) } : {}),
      })
      if (!request.repeated) await this.remember(
        report.outcomes.slice(0, 200).map((o): HistoryEntry => {
          const last = o.results.at(-1)
          const entry: HistoryEntry = {
            id: crypto.randomUUID(), at, connectionId: id, connectionName: workspace.profile.name, database: request.database,
            sql: redact(o.sql, workspace.profile.engine).slice(0, 20_000), durationMs: last?.durationMs ?? 0, ok: !o.error,
            rows: last ? (last.affected ?? (last.columns.length ? last.rows.length : null)) : null,
          }
          if (o.error) entry.error = o.error.message
          return entry
        }),
      )
      return report
    },
    // The database is the one that the query is in, which can be another one than the connection opens with.
    rehearse: (id, database, sql) => this.rehearsals.start(this.workspace(id), database, sql, (names) => this.tableNamed(id, database, names)),
    applyRehearsed: async (token) => {
      const { workspace: { profile }, database, sql } = this.rehearsals.about(token)
      const at = Date.now()
      const entry = (ok: boolean, rows: number | null, error?: string): HistoryEntry => ({
        id: crypto.randomUUID(), at, connectionId: profile.id, connectionName: profile.name, database: database || profile.database, sql: redact(sql, profile.engine).slice(0, 20_000), durationMs: Date.now() - at, ok, rows, ...(error ? { error } : {}),
      })
      try {
        const done = await this.rehearsals.apply(token, this.settingsFile.get().keepUndo)
        if (done.applied) await this.remember([entry(true, done.rows ?? null)])
        return done
      } catch (error) {
        await this.remember([entry(false, null, toErrorInfo(error).message)])
        throw error
      }
    },
    undoRehearsed: (token) => this.rehearsals.undo(token),
    rehearseApproval: (id) => this.ai.rehearse(id),
    affected: async (id, database, sql) => (await this.ai.preview(this.profiles.get(id), database, sql)) ?? null,
    cancel: (id, tab) => this.workspace(id).cancel(tab),
    endTransaction: (id, tab, action) => this.workspace(id).endTransaction(tab, action),
    closeTab: async (id, tab) => {
      await this.workspaces.get(id)?.closeSlot(tab)
    },
    browse: async (id, tab, database, request) =>
      this.workspace(id).browse(tab, database, request, await this.describe(id, database, request.schema, request.table)),
    summarizeColumn: async (id, tab, database, request, column) =>
      this.workspace(id).summarizeColumn(tab, database, request, await this.describe(id, database, request.schema, request.table), column),
    count: async (id, tab, database, request) =>
      this.workspace(id).count(tab, database, request, await this.describe(id, database, request.schema, request.table)),
    applyChanges: async (id, tab, database, schema, table, changes) => {
      let undo: RowChange[] | null = null
      const count = await this.workspace(id).applyChanges(tab, database, changes, await this.describe(id, database, schema, table), (back) => { undo = back })
      return { count, undo }
    },

    export: async (id, database, request) => {
      const workspace = this.workspace(id)
      const { engine } = workspace.profile
      const table = 'browse' in request.source ? { schema: request.source.browse.schema, name: request.source.browse.table } : null
      const read = await this.reader(id, database, request.source)
      const path = await this.askWhereToSave(`${request.suggestedName}.${extensionOf(request.format)}`, [
        { name: FORMAT_NAMES[request.format], extensions: [extensionOf(request.format)] },
      ])
      if (!path) return null

      const job = new AbortController()
      this.exports.set(request.jobId, job)
      try {
        const { personal, personalKey } = this.settingsFile.get()
        const done = await writeExport({ path, format: request.format, engine, table, jobId: request.jobId }, job,
          (sink) => read(request.personal ? withStandIns(sink, personalKey, personal, table?.name) : sink, job.signal),
          (rows) => this.progress({ jobId: request.jobId, rows }))
        return { path, ...done }
      } finally {
        this.exports.delete(request.jobId)
      }
    },
    backup: async (id, database, jobId, schema) => {
      const workspace = this.workspace(id)
      const { engine, name } = workspace.profile
      const remote = engine === 'sqlite' && remoteOf(workspace.profile.file) !== null
      const extension = isFile(engine) && !remote ? engine : engine === 'mongodb' ? 'js' : 'sql'
      const stamp = new Date().toISOString().slice(0, 10)
      const path = await this.askWhereToSave(`${isFile(engine) ? name.replace(/\.\w+$/, '') : schema || database}-${stamp}.${extension}`, [{ name: { sql: 'SQL', js: 'MongoDB', sqlite: 'SQLite', duckdb: 'DuckDB' }[extension as 'sql' | 'js' | 'sqlite' | 'duckdb'], extensions: [extension] }])
      if (!path) return null
      const job = new AbortController()
      this.exports.set(jobId, job)
      const partial = `${path}.${jobId.slice(0, 8)}.partial`
      let rows = 0
      let reported = 0
      try {
        if (engine === 'sqlite' && !remote) await workspace.backupSqlite(partial, job.signal)
        else if (engine === 'duckdb') await workspace.backupDuckdb(partial, job.signal)
        else {
          const file = createWriteStream(partial, { mode: 0o600 })
          if (engine === 'postgres') await workspace.backupPostgres(database, file, job.signal)
          else {
            const failed = new Promise<never>((_, reject) => file.on('error', (error) => { job.abort(); reject(error) }))
            failed.catch(() => {})
            const sink: BackupSink = {
              write: async (text) => { if (!file.write(text)) await once(file, 'drain', { signal: job.signal }) },
              progress: (n, table) => {
                if (Date.now() - reported < 200) return
                reported = Date.now()
                this.progress({ jobId, rows: n, note: table })
              },
            }
            const work = remote ? workspace.backupRemote(database, sink, job.signal) : workspace.backupScript(database, sink, job.signal, schema)
            work.catch(() => {})
            rows = await Promise.race([work, failed])
            await Promise.race([new Promise<void>((resolve) => file.end(resolve)), failed])
          }
        }
        await rename(partial, path)
        return { path, rows }
      } catch (error) {
        await rm(partial, { force: true })
        const { code } = error as NodeJS.ErrnoException
        if (code === 'ENOSPC') throw new DbError('The disk is full, so the backup was not saved.')
        if (job.signal.aborted && !(typeof code === 'string' && code.startsWith('E'))) throw new DbError('Backup stopped. Nothing was saved.', { code: 'CANCELLED' })
        throw error
      } finally {
        this.exports.delete(jobId)
      }
    },
    restore: async (id, database, path, jobId, schema) => {
      if (!this.pickedBackups.has(path)) throw new DbError('Choose the file again.')
      const workspace = this.workspace(id)
      const { engine } = workspace.profile
      const job = new AbortController()
      this.exports.set(jobId, job)
      const at = Date.now()
      const remember = (error?: string): Promise<void> => this.remember([{
        id: crypto.randomUUID(), at, connectionId: id, connectionName: workspace.profile.name, database,
        sql: `-- Restored ${basename(path)} into ${schema || database}`, durationMs: Date.now() - at, ok: error === undefined, rows: null, ...(error === undefined ? {} : { error }),
      }])
      try {
        let done: number | null = null
        if (engine === 'postgres') await workspace.restorePostgres(database, openBackup(path), job.signal)
        else {
          let reported = 0
          done = await workspace.restoreScript(database, backupText(path), job.signal, (n) => {
            if (Date.now() - reported < 200) return
            reported = Date.now()
            this.progress({ jobId, rows: n })
          }, schema)
        }
        await remember()
        return done
      } catch (error) {
        const stopped = job.signal.aborted
        await remember(stopped ? 'Stopped' : toErrorInfo(error).message)
        if (stopped) throw new DbError(engine === 'mysql' || engine === 'oracle' || engine === 'mongodb' || engine === 'clickhouse' ? 'Stopped. What ran before that stays in the database.' : 'Stopped. Nothing was changed.', { code: 'STOPPED' })
        throw error
      } finally {
        this.exports.delete(jobId)
      }
    },
    testBackup: async (id, database, path, jobId) => {
      if (!this.pickedBackups.has(path)) throw new DbError('Choose the file again.')
      const workspace = this.workspace(id)
      const job = new AbortController()
      this.exports.set(jobId, job)
      let reported = 0
      try {
        return await workspace.testBackup(database, { bytes: () => openBackup(path), text: () => backupText(path) }, job.signal, (n) => {
          if (Date.now() - reported < 200) return
          reported = Date.now()
          this.progress({ jobId, rows: n })
        })
      } catch (error) {
        if (job.signal.aborted) throw new DbError('Stopped. The database that was made for the test is deleted.', { code: 'STOPPED' })
        throw error
      } finally {
        this.exports.delete(jobId)
      }
    },
    branches: () => this.branchesFile.get(),
    branch: async (id, database, name, jobId) => {
      const workspace = this.workspace(id)
      const job = new AbortController()
      this.exports.set(jobId, job)
      let reported = 0
      try {
        const made = await workspace.branch(database, name, job.signal, (rows, table) => {
          if (Date.now() - reported < 200) return
          reported = Date.now()
          this.progress({ jobId, rows, note: table })
        })
        const others = this.branchesFile.get().filter((b) => b.connectionId !== id || b.database !== made.database)
        await this.branchesFile.set([...others, { connectionId: id, database: made.database, origin: made.origin, at: Date.now() }])
        return made
      } catch (error) {
        if (job.signal.aborted) throw new DbError('Stopped. The unfinished branch is deleted.', { code: 'STOPPED', ...(error instanceof DbError && error.info.detail ? { detail: error.info.detail } : {}) })
        throw error
      } finally {
        this.exports.delete(jobId)
      }
    },
    dropBranch: async (id, database) => {
      const branch = this.branchesFile.get().find((b) => b.connectionId === id && b.database === database)
      if (!branch) throw new DbError('This database is not a branch that Storelight made, so it is not deleted here.')
      const workspace = this.workspace(id)
      if (workspace.profile.readOnly) throw new DbError('This connection is read-only.', { code: 'READ_ONLY' })
      // Someone may have deleted it elsewhere already.
      const { databases } = await workspace.info('')
      if (databases.includes(database)) {
        const left = await workspace.dropDatabase(database, branch.origin)
        if (left) throw new DbError(left)
      }
      await this.branchesFile.set(this.branchesFile.get().filter((b) => b !== branch))
    },
    migrations: async (id, database, schema) => {
      const workspace = this.workspace(id)
      const { engine } = workspace.profile
      const folder = this.migrationFolders.of(id, database, schema)
      const files = folder ? await this.migrationFolders.read(folder) : []
      const { runs, other } = await workspace.apart(database, new AbortController().signal, (session) => readRuns(session, engine, schema, files.map((f) => f.name)))
      return { folder, all: withHistory(files, runs, engine), other }
    },
    migrationFolder: (id, database, schema) => this.migrationFolders.of(id, database, schema),
    pickMigrationFolder: async (id, database, schema) => {
      const { canceled, filePaths } = await dialog.showOpenDialog(this.windows.current(), { properties: ['openDirectory', 'createDirectory'] })
      if (canceled || !filePaths[0]) return false
      await this.migrationFolders.use(id, database, schema, filePaths[0])
      return true
    },
    newMigration: async (id, database, schema, title, up, down, ran) => {
      const file = await this.migrationFolders.add(this.migrationFolders.need(id, database, schema), title, up, down)
      if (ran) await this.handlers.markMigrations(id, database, schema, [file], true)
      return file
    },
    runMigrations: async (id, database, schema, chosen, back, jobId) => {
      const workspace = this.workspace(id)
      if (workspace.profile.readOnly) throw new DbError('This connection is read-only.', { code: 'READ_ONLY' })
      const files = new Map((await this.migrationFolders.read(this.migrationFolders.need(id, database, schema))).map((f) => [f.name, f]))
      const list = chosen.map(({ name, checksum }) => {
        const file = files.get(name)
        if (!file) throw new DbError(`${name} is not in the folder any more. Nothing was run.`)
        if (file.checksum !== checksum) throw new DbError(`${name} has changed since you looked at it. Nothing was run. Refresh and look again.`)
        return file
      })
      const job = new AbortController()
      this.exports.set(jobId, job)
      let done = 0
      try {
        for (const file of list) {
          job.signal.throwIfAborted()
          this.progress({ jobId, rows: done, note: file.name })
          await workspace.apart(database, job.signal, async (session) => (await Migrator.open(session, workspace.profile, schema)).apply(file, back))
          done++
        }
        return done
      } catch (error) {
        const { message, ...info } = toErrorInfo(error)
        const before = done ? ` ${done === 1 ? 'The file before it is' : `The ${done} files before it are`} ${back ? 'taken back' : 'done'}.` : ''
        throw job.signal.aborted ? new DbError(`Stopped.${before} Refresh to see what is left.`, { code: 'STOPPED' }) : new DbError(`${message}${before}`, info)
      } finally {
        this.exports.delete(jobId)
      }
    },
    markMigrations: async (id, database, schema, names, ran) => {
      const workspace = this.workspace(id)
      if (workspace.profile.readOnly) throw new DbError('This connection is read-only.', { code: 'READ_ONLY' })
      const files = ran ? (await this.migrationFolders.read(this.migrationFolders.need(id, database, schema))).filter((f) => names.includes(f.name)) : []
      if (ran && files.length !== names.length) throw new DbError('One of these files is not in the folder any more. Refresh and look again.')
      await workspace.apart(database, new AbortController().signal, async (session) => {
        const own = await Migrator.open(session, workspace.profile, schema)
        await (ran ? own.mark(files) : own.forget(names))
      })
    },
    showMigration: (id, database, schema, name) => shell.showItemInFolder(this.migrationFolders.path(this.migrationFolders.need(id, database, schema), name)),
    cancelExport: (jobId) => this.exports.get(jobId)?.abort(),
    diagram: (id, database, schema) => this.workspace(id).catalog(database, (s) => s.diagram(schema)),
    shape: (id, database, schema) => this.workspace(id).shape(database, schema),
    keptShapes: () => [...this.keptFile.get()].sort((a, b) => b.at - a.at),
    keptShape: async (kept) => JSON.parse(await readFile(this.keptPath(kept), 'utf8')) as SchemaShape,
    keepShape: async (id, database, schema, name) => {
      if (this.keptFile.get().length >= MAX_KEPT) throw new DbError(`Storelight keeps up to ${MAX_KEPT} structures. Delete some of the old ones first.`)
      const workspace = this.workspace(id)
      const shape = await workspace.shape(hasSchemas(workspace.profile.engine) ? database : '', schema)
      const kept: KeptShape = { id: crypto.randomUUID(), connectionId: id, database, schema, name: name.trim().slice(0, 100), at: Date.now(), tables: shape.tables.length }
      await mkdir(inFolder(this.folder, 'structures'), { recursive: true })
      await writeFile(inFolder(this.folder, `structures/${kept.id}.json`), JSON.stringify(shape), { mode: 0o600 })
      await this.keptFile.set([...this.keptFile.get(), kept])
      return kept
    },
    removeKeptShape: async (kept) => {
      const path = this.keptPath(kept)
      await this.keptFile.set(this.keptFile.get().filter((k) => k.id !== kept))
      await rm(path, { force: true })
    },
    dataChecks: (id, database, schema, table) => this.checksFile.get().find((c) => sameTable(c, { connectionId: id, database, schema, table }))?.checks ?? [],
    saveDataChecks: async (id, database, schema, table, checks) => {
      this.profiles.get(id)
      if (checks.length > MAX_CHECKS) throw new DbError(`A table can have up to ${MAX_CHECKS} checks.`)
      const entry: TableChecks = { connectionId: id, database, schema, table, checks }
      await this.checksFile.set([...this.checksFile.get().filter((c) => !sameTable(c, entry)), ...(checks.length ? [entry] : [])])
    },
    users: (id, database) => { const w = this.workspace(id); return w.catalog(database, (s) => readUsers(s, w.profile.engine)) },
    userRights: (id, database, account, dialect) => { const w = this.workspace(id); return w.catalog(database, (s) => readRights(s, w.profile.engine, account, dialect)) },
    checkUp: (id, database, schema) => { const w = this.workspace(id); return w.catalog(database, (s) => checkUp(s, w.profile.engine, schema)) },
    activity: (id, tab) => this.workspace(id).processes(tab),
    slowest: (id, tab, database) => this.workspace(id).slowest(tab, database),
    costs: (id, tab) => this.workspace(id).costs(tab),
    health: (id) => this.health.get(id),
    watchHealth: (id, on) => this.health.watch(id, on === true),
    whySlow: (id, tab, database) => this.workspace(id).whySlow(tab, database),
    listen: async (id, listener, database, channels) => {
      const names = [...new Set(channels.map((c) => c.trim()).filter(Boolean))].slice(0, 100)
      if (!names.length) throw new DbError('Say what to listen to first.')
      const workspace = this.workspace(id)
      this.listeners.get(listener)?.job.abort()
      const job = new AbortController()
      this.listeners.set(listener, { connection: id, job })
      let batch: LiveMessage[] = []
      let missed = 0
      let timer: ReturnType<typeof setTimeout> | null = null
      const send = (): void => {
        timer = null
        if (!job.signal.aborted) this.ui.notify('live', { id: listener, messages: batch, missed } satisfies LiveBatch)
        batch = []
        missed = 0
      }
      try {
        await workspace.listen(database, names, job.signal, () => this.ui.notify('live', { id: listener, ready: true, messages: [], missed: 0 } satisfies LiveBatch), (channel, text) => {
          if (batch.length < MOST_LIVE) batch.push({ at: Date.now(), channel, text: text.length > 20_000 ? `${text.slice(0, 20_000)}…` : text })
          else missed++
          timer ??= setTimeout(send, 100)
        })
      } finally {
        if (timer) { clearTimeout(timer); send() }
        if (this.listeners.get(listener)?.job === job) this.listeners.delete(listener)
      }
    },
    stopListening: (listener) => this.listeners.get(listener)?.job.abort(),
    debugOpen: (id, database, schema, object) => this.workspace(id).catalog(database, (s) => readRoutine(s, schema, object)),
    debugStart: async (id, key, database, start) => {
      const workspace = this.workspace(id)
      await this.debugs.get(key)?.run.end()
      const run = new Debugging(workspace, database, start)
      this.debugs.set(key, { connection: id, run })
      const at = Date.now()
      const answer = await run.start().catch((error: unknown) => { this.debugs.delete(key); throw error })
      await this.remember([{
        id: crypto.randomUUID(), at, connectionId: id, connectionName: workspace.profile.name, database,
        sql: redact(`-- Went through it line by line${start.keep ? '' : ', and took back what it did'}\n${start.call}`), durationMs: Date.now() - at, ok: !answer.end?.error, rows: null,
      }])
      return answer
    },
    debugStep: (key, how) => this.debugging(key).step(how),
    debugLook: (key, frame) => this.debugging(key).lookAt(frame),
    debugMark: (key, oid, line, on) => this.debugging(key).mark(oid, line, on),
    debugChange: (key, name, line, value) => this.debugging(key).change(name, line, value),
    debugEnd: async (key) => {
      const debug = this.debugs.get(key)
      this.debugs.delete(key)
      await debug?.run.end()
    },
    stopProcess: async (id, tab, process, what) => {
      const workspace = this.workspace(id)
      const at = Date.now()
      await workspace.stopProcess(tab, process, what)
      await this.remember([{
        id: crypto.randomUUID(), at, connectionId: id, connectionName: workspace.profile.name, database: process.database,
        sql: redact(`-- ${what === 'query' ? 'Stopped the query of' : 'Closed'} connection ${process.id}, ${process.user} from ${process.from}\n${process.sql}`), durationMs: Date.now() - at, ok: true, rows: null,
      }])
    },
    applySchema: async (id, database, statements) => {
      const workspace = this.workspace(id)
      const at = Date.now()
      const entry = (ok: boolean, error?: string): HistoryEntry => ({
        id: crypto.randomUUID(), at, connectionId: id, connectionName: workspace.profile.name, database,
        sql: redact(statements.map((s) => `${s};`).join('\n')).slice(0, 20_000), durationMs: Date.now() - at, ok, rows: null, ...(error ? { error } : {}),
      })
      try {
        await workspace.applySchema(database, statements)
      } catch (error) {
        await this.remember([entry(false, toErrorInfo(error).message)])
        throw error
      }
      await this.remember([entry(true)])
    },
    openImport: async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog(this.windows.current(), {
        properties: ['openFile'], filters: DATA_FILES,
      })
      const path = filePaths[0]
      if (canceled || !path) return null
      const preview = await previewFile(path)
      this.pickedImports.add(path)
      return preview
    },
    openSample: async () => {
      const profile = await newDatabase(this.folder, 'Sample shop')
      const saved = await this.profiles.save(profile, {}, [])
      try {
        await this.handlers.connect(profile.id, {}, false)
        const { outcomes } = await this.workspace(profile.id).run('sample', SAMPLE, { database: '', maxRows: 1, manualCommit: false })
        const failed = outcomes.find((o) => o.error)?.error
        if (failed) throw new DbError(failed.message)
        await this.handlers.closeTab(profile.id, 'sample')
        return { profile: saved, sql: FIRST_QUERY }
      } catch (error) {
        await this.handlers.removeProfile(profile.id)
        throw error
      }
    },
    queryFiles: async (jobId) => {
      const { canceled, filePaths } = await dialog.showOpenDialog(this.windows.current(), { properties: ['openFile', 'multiSelections'], filters: DATA_FILES })
      return canceled || !filePaths.length ? null : this.openFiles(filePaths, jobId)
    },
    combinedTables: () => this.combinedFile.get(),
    combine: async (id, database, request) => {
      const { name: fromName } = this.workspace(id).profile
      const job = new AbortController()
      this.exports.set(request.jobId, job)
      this.progress({ jobId: request.jobId, rows: 0 })
      let fresh: string | null = null
      try {
        if (request.into !== null && !ownDatabase(this.folder, this.profiles.get(request.into))) throw new DbError('Choose a place that Storelight made for combined data.')
        let target = request.into
        if (target === null) {
          const profile = await newDatabase(this.folder, request.name.trim().slice(0, 100) || 'Combined data')
          await this.profiles.save(profile, {}, [])
          target = fresh = profile.id
        }
        await this.handlers.connect(target, {}, false)
        const into = this.workspace(target)
        const table = tableName(request.table)
        const taken = (await into.catalog('', (s) => s.listObjects('main'))).some((o) => o.name.toLowerCase() === table)
        if (taken) throw new DbError(`There is already a table called ${table}. Choose another name.`, { code: 'TAKEN' })
        const from: CombinedTable['from'] = { connectionId: id, name: fromName, database, source: request.source }
        const { rows, cut } = await this.copyInto(target, table, from, request.jobId, job.signal)
        const made: CombinedTable = { connection: target, table, from, at: Date.now(), rows, ...(cut ? { cut } : {}) }
        await this.combinedFile.set([...this.combinedFile.get(), made])
        const columns = await into.catalog('', (s) => s.columnNames('main'))
        return { profile: this.profiles.list().find((p) => p.id === target)!, made, tables: Object.entries(columns).map(([name, all]) => ({ name, columns: all })) }
      } catch (error) {
        if (fresh) await this.handlers.removeProfile(fresh)
        throw job.signal.aborted ? new DbError('Stopped. Nothing was added.', { code: 'CANCELLED' }) : error
      } finally {
        this.exports.delete(request.jobId)
      }
    },
    combineAgain: async (connection, jobId) => {
      const into = this.workspace(connection)
      const there = new Set((await into.catalog('', (s) => s.listObjects('main'))).filter((o) => o.kind === 'table').map((o) => o.name))
      const mine = this.combinedFile.get().filter((c) => c.connection === connection && there.has(c.table))
      if (!mine.length) throw new DbError('No table here was read from another database.')
      const job = new AbortController()
      this.exports.set(jobId, job)
      const done = new Map<CombinedTable, CombinedTable>()
      const problems: { table: string; message: string }[] = []
      let rows = 0
      try {
        for (const c of mine) {
          // The table stays as it is until its rows are all there.
          const next = `storelight_next_${crypto.randomUUID().slice(0, 8)}`
          const [now, later] = [quoteIdent(c.table, 'sqlite'), quoteIdent(next, 'sqlite')]
          try {
            const read = await this.copyInto(connection, next, c.from, jobId, job.signal, rows)
            const [old, made] = [await into.describe('', 'main', c.table), await into.describe('', 'main', next)]
            const same = JSON.stringify(old.columns.map((x) => [x.name, x.type])) === JSON.stringify(made.columns.map((x) => [x.name, x.type]))
            // A view on the table would not outlive it, so the table itself is only replaced when it has to be.
            await into.applySchema('', same ? [`DELETE FROM ${now}`, `INSERT INTO ${now} SELECT * FROM ${later}`, `DROP TABLE ${later}`] : [`DROP TABLE ${now}`, `ALTER TABLE ${later} RENAME TO ${now}`])
              .catch(async (error: unknown) => { await into.applySchema('', [`DROP TABLE ${later}`]).catch(() => {}); throw error })
            rows += read.rows
            const { cut: _cut, ...rest } = c
            done.set(c, { ...rest, at: Date.now(), rows: read.rows, ...(read.cut ? { cut: true } : {}) })
          } catch (error) {
            if (job.signal.aborted) throw new DbError('Stopped. The tables that were not read again stay as they were.', { code: 'CANCELLED' })
            problems.push({ table: c.table, message: toErrorInfo(error).message })
          }
        }
        return { tables: done.size, rows, problems }
      } finally {
        await this.combinedFile.set(this.combinedFile.get().map((c) => done.get(c) ?? c))
        this.exports.delete(jobId)
      }
    },
    wholeValue: async (id, database, request, column) => {
      const workspace = this.workspace(id)
      const sql = browseSql({ ...request, limit: 2, offset: 0 }, await this.describe(id, database, request.schema, request.table), workspace.profile.engine)
      let at = -1
      const found: (string | null)[] = []
      await workspace.export(database, sql, {
        columns: (columns) => { at = columns.findIndex((c) => c.name === column) },
        rows: async (rows) => { for (const row of rows) found.push(row[at] as string | null) },
      }, AbortSignal.timeout(60_000))
      if (at < 0 || found.length !== 1) throw new DbError('This row is no longer there as it was. Refresh, and try again.')
      return found[0]!
    },
    previewImport: (path, choice) => previewFile(this.importPath(path), {
      ...(choice.separator === undefined ? {} : { separator: String(choice.separator).slice(0, 1) }), ...(choice.sheet === undefined ? {} : { sheet: Number(choice.sheet) }),
    }),
    importFile: async (id, database, schema, table, request, create) => {
      const workspace = this.workspace(id)
      const { engine } = workspace.profile
      const path = this.importPath(request.path)
      if (workspace.profile.readOnly) throw new DbError('This connection is read-only.', { code: 'READ_ONLY' })
      const used = request.mapping.flatMap((name, i) => (name === null ? [] : [{ name, i }]))
      if (!used.length) throw new DbError('Choose at least one column to import.')
      if (new Set(used.map((u) => (create ? u.name.toLowerCase() : u.name))).size !== used.length) throw new DbError('Two file columns go into the same table column.')
      const job = new AbortController()
      this.exports.set(request.jobId, job)
      const read = fileRows({ ...request, path }, job.signal)
      let booleans: boolean[] = []
      let fields: ColumnDraft[] | null = null
      const batches = async function* () {
        let line = 0
        for await (const rows of read()) {
          if (job.signal.aborted) throw new DbError('Import stopped. Nothing was added.', { code: 'CANCELLED' })
          yield rows.map((row) => {
            line++
            if (row.length > request.mapping.length) throw new DbError(`Nothing was imported. Data row ${line} has ${row.length} values, but the file has ${request.mapping.length} columns.`)
            return used.map((u, n) => {
              const value = row[u.i] ?? null
              return booleans[n] && value !== null ? (/^true$/i.test(value) ? '1' : '0') : value
            })
          })
        }
      }
      const at = Date.now()
      let reported = 0
      const count = (n: number): void => {
        if (Date.now() - reported < 200) return
        reported = Date.now()
        this.progress({ jobId: request.jobId, rows: n })
      }
      const remember = (rows: number, into: string): Promise<void> => this.remember([{
        id: crypto.randomUUID(), at, connectionId: id, connectionName: workspace.profile.name, database,
        sql: `${engine === 'firestore' ? '//' : engine === 'redis' || engine === 'elastic' || engine === 'couch' || engine === 'qdrant' ? '#' : '--'} Imported ${basename(path)} into ${into}`, durationMs: Date.now() - at, ok: true, rows,
      }])
      if (engine === 'redis') {
        const keyColumn = Number(request.keyColumn)
        if (!(keyColumn >= 0 && keyColumn < request.mapping.length)) throw new DbError('Choose the column that names the keys.')
        const keys = async function* () {
          let line = 0
          for await (const rows of read()) {
            yield rows.map((row) => {
              line++
              // Everything is looked at before the first key is added.
              try {
                const made = rowToKey(row, request.mapping, keyColumn, table)
                changeRedis(made.change, made.detail)
                return made
              } catch (error) { throw new DbError(`Nothing was added. ${(error as Error).message}`, { detail: `The problem is in data row ${line}.` }) }
            })
          }
        }
        try {
          const rows = await workspace.importKeys(database, keys, job.signal, count)
          await remember(rows, database)
          return rows
        } finally {
          this.exports.delete(request.jobId)
        }
      }
      let made = false
      try {
        if (create) {
          const guess = new TableGuess(used.map((u) => u.name), engine)
          for await (const rows of batches()) guess.add(rows)
          const draft = guess.draft(table)
          const problem = draftProblem(draft)
          if (problem) throw new DbError(problem)
          const statements = createTableSql(schema, draft, engine)
          if (statements.length) await workspace.applySchema(database, statements)
          made = statements.length > 0
          booleans = guess.booleans
          fields = draft.columns
        }
        let detail: TableDetail = (engine === 'influx' || engine === 'neo4j') && fields ? { schema, name: table, kind: 'table', indexes: [], foreignKeys: [], referencedBy: [], rowKey: [], columns: engine === 'influx' ? influxFields({ columns: fields }) : cypherFields({ columns: fields }) } : await this.describe(id, database, schema, table)
        if (engine === 'firestore' && fields) detail = { ...detail, columns: fields.map((f) => fireColumn(f.name, f.type)) }
        if (engine === 'kafka' && fields) detail = { ...detail, columns: fields.map((f) => ({ ...detail.columns[0]!, name: f.name, type: f.type, kind: (['number', 'boolean', 'json'] as const).find((k) => k === f.type) ?? 'text' })) }
        if (engine === 'qdrant' && fields) detail = { ...detail, columns: fields.map((f) => qdrantColumn(f.name, f.type)) }
        if (engine === 'couch' && fields) detail = { ...detail, columns: fields.map((f) => couchColumn(f.name, f.type)) }
        // An empty collection cannot say what its fields hold, so the file does.
        if (engine === 'mongodb' && fields) detail = { ...detail, columns: fields.map((f) => mongoColumn(f.name, f.type, '')) }
        if (engine === 'cosmos' && fields) detail = { ...detail, columns: fields.map((f) => cosmosColumn(f.name, f.type, { primaryKey: f.primaryKey, autoIncrement: f.autoIncrement })) }
        if (engine === 'dynamo' && fields) detail = { ...detail, columns: fields.map((f) => dynamoColumn(f.name, f.type, { primaryKey: f.primaryKey, autoIncrement: f.autoIncrement })) }
        const rows = await workspace.importRows(database, detail, used.map((u) => u.name), batches(), job.signal, count)
        await remember(rows, `${create ? 'the new table ' : ''}${schema}.${table}`)
        return rows
      } catch (error) {
        // The table was made a moment ago for this file, and nothing was added to it.
        if (made) await workspace.applySchema(database, [dropSql(engine, schema, { name: table, kind: 'table' })]).catch(() => {})
        throw error
      } finally {
        this.exports.delete(request.jobId)
      }
    },
    testData: async (id, database, schema, table) => {
      const workspace = this.workspace(id)
      return workspace.catalog(database, async (s) => {
        if (!(s instanceof ClickhouseSession)) return s instanceof MongoSession ? mongoTestContext(s, schema, table, false) : testDataContext(s, workspace.profile.engine, await s.describeTable(schema, table), false)
        const detail = await s.describeTable(schema, table)
        return clickhouseTestContext(detail, await clickhouseHighest(s, detail))
      })
    },
    fillTable: async (id, database, schema, table, { jobId, plan, count }) => {
      const workspace = this.workspace(id)
      const { engine, name, readOnly } = workspace.profile
      if (readOnly) throw new DbError('This connection is read-only.', { code: 'READ_ONLY' })
      if (!Number.isInteger(count) || count < 1 || count > MAX_TEST_ROWS) throw new DbError(`Choose from 1 to ${MAX_TEST_ROWS.toLocaleString('en')} rows.`)
      const job = new AbortController()
      this.exports.set(jobId, job)
      const at = Date.now()
      let reported = 0
      try {
        const real = engine === 'clickhouse' ? await this.describe(id, database, schema, table) : null
        const context = await workspace.catalog(database, async (s) => (s instanceof ClickhouseSession ? clickhouseTestContext(real!, await clickhouseHighest(s, real!)) : s instanceof MongoSession ? mongoTestContext(s, schema, table, true) : testDataContext(s, engine, await s.describeTable(schema, table), true)))
        const { columns, batches, detail } = engine === 'mongodb' ? mongoTestRows(context, plan, count, Math.random) : { ...testRows(context, plan, engine, count, Math.random), detail: real ?? context.detail }
        const rows = await workspace.importRows(database, detail, columns, batches, job.signal, (n) => {
          if (Date.now() - reported < 200) return
          reported = Date.now()
          this.progress({ jobId, rows: n })
        })
        await this.remember([{ id: crypto.randomUUID(), at, connectionId: id, connectionName: name, database, sql: `-- Filled ${schema}.${table} with test data`, durationMs: Date.now() - at, ok: true, rows }])
        return rows
      } finally {
        this.exports.delete(jobId)
      }
    },
    saveSheet: async (name, columns, rows, format = 'xlsx') => {
      const path = await this.askWhereToSave(`${name}.${format}`, [{ name: FORMAT_NAMES[format], extensions: [format] }])
      if (!path) return null
      if (format === 'parquet') return { path, ...(await writeExport({ path, format, engine: 'postgres', table: null, jobId: crypto.randomUUID() }, new AbortController(), async (sink) => { await sink.columns(columns); await sink.rows(rows) })) }
      const sheet = new SheetWriter()
      await writeFile(path, Buffer.concat([sheet.open(columns), sheet.rows(rows), sheet.close()]), { mode: 0o600 })
      return { path, rows: rows.length, ...shortNote(sheet) }
    },
    toSheet: async (id, database, { source, place, replace, jobId, personal }) => {
      const table = 'browse' in source ? source.browse.table : ''
      const read = 'rows' in source
        ? async (sink: StreamSink) => { await sink.columns(source.columns); await sink.rows(source.rows) }
        : await this.reader(id, database, source)
      const settings = this.settingsFile.get()
      return this.asJob(jobId, (signal) => writeSheet(place, replace, signal, (sink) => read(personal ? withStandIns(sink, settings.personalKey, settings.personal, table) : sink, signal), (rows) => this.progress({ jobId, rows })))
    },
    openSheet: async (url) => {
      if (url !== null && !isSheetUrl(url)) throw new DbError('This is not the address of a Google spreadsheet.')
      await shell.openExternal(url ?? 'https://sheets.new')
    },
    saveText: async (name, content) => {
      const extension = extname(name).slice(1) || 'txt'
      const path = await this.askWhereToSave(name, [{ name: extension.toUpperCase(), extensions: [extension] }])
      if (path) await writeFile(path, content, { mode: 0o600 })
      return path
    },
    saveBytes: async (name, value) => {
      const bytes = bytesOf(String(value)) ?? Buffer.from(/^data:[^,]*;base64,(.*)$/s.exec(String(value))?.[1] ?? '', 'base64')
      if (!bytes.length) throw new DbError('This value holds no file.')
      const extension = extname(name).slice(1) || 'bin'
      const path = await this.askWhereToSave(name, [{ name: extension.toUpperCase(), extensions: [extension] }])
      if (path) await writeFile(path, bytes, { mode: 0o600 })
      return path
    },
    openSql: async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog(this.windows.current(), {
        properties: ['openFile'], filters: [{ name: 'SQL', extensions: ['sql', 'txt'] }],
      })
      const path = filePaths[0]
      if (canceled || !path) return null
      if ((await stat(path)).size > 20_000_000) throw new DbError('This file is over 20 MB, which is too large for the editor.')
      const content = await readFile(path, 'utf8')
      await this.approve(path)
      return { path, content }
    },
    saveSql: async (path, name, content) => {
      // The interface may only overwrite files the user picked in a dialog.
      const target = path && this.tabsFile.get().paths.includes(path) ? path : await this.askWhereToSave(name, [{ name: 'SQL', extensions: ['sql'] }])
      if (!target) return null
      await writeFile(target, content)
      await this.approve(target)
      return target
    },
    pickFile: async (kind) => {
      if (kind === 'new-database') {
        const { canceled, filePath } = await dialog.showSaveDialog(this.windows.current(), { message: 'Create a SQLite database', defaultPath: 'database.sqlite' })
        if (canceled || !filePath) return null
        // An empty file is a valid empty database. The dialog may have offered to replace a real one, which is refused.
        await writeFile(filePath, '', { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
          throw error.code === 'EEXIST' ? new DbError('There is already a file with that name. Choose it to open it, or pick another name.') : error
        })
        return filePath
      }
      if (kind === 'new-duckdb') {
        const { canceled, filePath } = await dialog.showSaveDialog(this.windows.current(), { message: 'Create a DuckDB database', defaultPath: 'database.duckdb' })
        if (canceled || !filePath) return null
        await createDuckdb(filePath)
        return filePath
      }
      const { canceled, filePaths } = await dialog.showOpenDialog(this.windows.current(), {
        properties: ['openFile', 'showHiddenFiles'], message: { key: 'Choose a private key', certificate: 'Choose a certificate', database: 'Choose a SQLite database', duckdb: 'Choose a DuckDB database', backup: 'Choose a backup to restore' }[kind],
        ...(kind === 'backup' ? { filters: [{ name: 'SQL', extensions: ['sql', 'js', 'gz', 'txt'] }] } : {}),
      })
      if (kind === 'backup' && !canceled && filePaths[0]) this.pickedBackups.add(filePaths[0])
      return canceled ? null : (filePaths[0] ?? null)
    },
    copy: async (text, html) => {
      if (!html) return clipboard.writeText(text)
      await clipboard.write([new ClipboardItem({ 'text/plain': new Blob([text], { type: 'text/plain' }), 'text/html': new Blob([html], { type: 'text/html' }) })])
    },
    copySelection: () => this.windows.current().webContents.copy(),
    copyImage: async (url) => {
      const [, data] = /^data:image\/png;base64,([\w+/=]+)$/.exec(url) ?? []
      if (!data) throw new DbError('The picture could not be made.')
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([Buffer.from(data, 'base64')], { type: 'image/png' }) })])
    },
    find: async (id, tab, database, schema, table, request) => this.workspace(id).find(tab, database, await this.describe(id, database, schema, table), request),
    findPeople: (id, database, schema, jobId) => this.asJob(jobId, (signal) => this.workspace(id).apart(database, signal, (s) => findPeople(s, this.workspace(id).profile.engine as SqlEngine, schema, this.settingsFile.get().personal, signal))),
    findPerson: (id, database, schema, value, columns, jobId) => this.asJob(jobId, (signal) => this.workspace(id).apart(database, signal, (s) => findPerson(s, this.workspace(id).profile.engine as SqlEngine, schema, String(value), columns, signal))),
    pickSubset: async (id, database, schema, subset, jobId) => {
      const workspace = this.workspace(id)
      const job = new AbortController()
      this.exports.set(jobId, job)
      try {
        return (await workspace.apart(database, job.signal, (s) => pickSubset(s, workspace.profile.engine as SqlEngine, schema, subset, job.signal))).report
      } catch (error) {
        if (job.signal.aborted) throw new DbError('Stopped.', { code: 'STOPPED' })
        throw error
      } finally { this.exports.delete(jobId) }
    },
    copyTables: async (id, database, schema, request) => {
      const [source, target] = [this.workspace(id), this.workspace(request.target.connectionId)]
      const job = new AbortController()
      this.exports.set(request.jobId, job)
      const at = Date.now()
      let reported = 0
      try {
        const results = await copyTables({ workspace: source, database, schema }, { workspace: target, database: request.target.database, schema: request.target.schema }, { ...request, ...(request.personal ? { standIns: { key: this.settingsFile.get().personalKey, names: this.settingsFile.get().personal } } : {}) }, job.signal, (table, rows) => {
          if (Date.now() - reported < 200) return
          reported = Date.now()
          this.progress({ jobId: request.jobId, rows, note: table })
        })
        if (!request.plan) await this.remember(results.filter((r) => r.status !== 'skipped').map((r): HistoryEntry => ({
          id: crypto.randomUUID(), at, connectionId: request.target.connectionId, connectionName: target.profile.name, database: request.target.database,
          sql: `-- Copied ${schema}.${r.table} from ${source.profile.name} into ${request.target.schema}`, durationMs: Date.now() - at, ok: r.status === 'copied', rows: r.rows, ...(r.error ? { error: r.error } : {}),
        })))
        return results
      } finally {
        this.exports.delete(request.jobId)
      }
    },

    compareRows: async (id, database, schema, table, { jobId, target, ignore }) => {
      const job = new AbortController()
      this.exports.set(jobId, job)
      let reported = 0
      try {
        return await compareRows({ workspace: this.workspace(id), database, schema, table }, { ...target, workspace: this.workspace(target.connectionId) }, ignore, job.signal, (note, rows) => {
          if (Date.now() - reported < 200) return
          reported = Date.now()
          this.progress({ jobId, rows, note })
        })
      } catch (error) {
        if (job.signal.aborted) return null
        throw error
      } finally {
        this.exports.delete(jobId)
      }
    },

    dashboards: async () => byName([...this.dashboardsFile.get(), ...(await this.shared.read()).dashboards]),
    saveDashboard: async (dashboard) => {
      const { id, name, cards, every, filters } = dashboard
      if (!name.trim()) throw new DbError('Enter a name.')
      if (cards.length > MAX_CARDS) throw new DbError(`A dashboard holds up to ${MAX_CARDS} cards.`)
      const saved: Dashboard = { id, name: name.trim().slice(0, 200), cards, every, ...(filters ? { filters } : {}) }
      if (dashboard.shared || this.shared.has('dashboards', id)) return this.shared.write('dashboards', { ...saved, ...(dashboard.shared ? { shared: dashboard.shared } : {}) })
      await this.dashboardsFile.set(byName([...this.dashboardsFile.get().filter((d) => d.id !== id), saved]))
    },
    notebooks: async () => byName([...this.notebooksFile.get(), ...(await this.shared.read()).notebooks]),
    phoneStatus: () => this.phone.status(),
    setPhone: async (on) => { await this.phone.set(on === true); return this.phone.status() },
    newPhoneCode: () => this.phone.newCode(),
    removePhone: async (id) => { await this.phone.remove(id); return this.phone.status() },
    plugins: () => this.pluginsFile.get(),
    savePlugin: (plugin) => this.pluginsFile.set(withPlugin(this.pluginsFile.get(), plugin)),
    removePlugin: (id) => this.pluginsFile.set(this.pluginsFile.get().filter((p) => p.id !== id)),
    saveNotebook: async (notebook) => {
      const { id, name, connectionId, database, cells } = notebook
      if (!name.trim()) throw new DbError('Enter a name.')
      if (cells.length > MAX_CELLS) throw new DbError(`A notebook holds up to ${MAX_CELLS} cells.`)
      const saved: Notebook = { id, name: name.trim().slice(0, 200), connectionId, database, cells }
      if (notebook.shared || this.shared.has('notebooks', id)) return this.shared.write('notebooks', { ...saved, ...(notebook.shared ? { shared: notebook.shared } : {}) })
      await this.notebooksFile.set(byName([...this.notebooksFile.get().filter((n) => n.id !== id), saved]))
    },
    removeNotebook: (id) => this.shared.has('notebooks', id) ? this.shared.remove('notebooks', id) : this.notebooksFile.set(this.notebooksFile.get().filter((n) => n.id !== id)),
    openMarkdown: async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog(this.windows.current(), { properties: ['openFile'], filters: [{ name: 'Markdown', extensions: ['md', 'markdown', 'txt'] }] })
      const path = filePaths[0]
      if (canceled || !path) return null
      if ((await stat(path)).size > 5_000_000) throw new DbError('This file is over 5 MB, which is too large for a notebook.')
      return { name: basename(path, extname(path)), content: await readFile(path, 'utf8') }
    },
    savePdf: async (name, width, height) => {
      const inches = (pixels: number): number => Math.min(190, Math.max(2, Number(pixels) / 96))
      const path = await this.askWhereToSave(`${name}.pdf`, [{ name: 'PDF', extensions: ['pdf'] }])
      if (!path) return null
      await writeFile(path, await this.windows.current().webContents.printToPDF({ printBackground: true, pageSize: { width: inches(width), height: inches(height) }, margins: { top: 0, bottom: 0, left: 0, right: 0 } }), { mode: 0o600 })
      return path
    },
    notify: (title, body, dashboard, seen, send) => {
      const open = (): void => this.ui.notify('open-dashboard', dashboard)
      if (!seen) this.tell(title, body, open)
      this.sendAll(send, { title, body }, open)
    },
    places: () => this.places.list(),
    savePlace: (place) => this.places.save(place),
    removePlace: (id) => this.places.remove(id),
    tryPlace: (id) => this.places.send(id, { title: 'Storelight', body: 'This is a test. Alerts and reports will arrive here.' }),
    schedules: () => this.schedules.list(),
    saveSchedule: async (schedule) => {
      const folder = schedule.save?.folder
      if (folder !== undefined && !this.pickedFolders.has(folder) && this.schedules.get(schedule.id)?.save?.folder !== folder) throw new DbError('Choose the folder again.')
      await this.schedules.save(schedule)
    },
    removeSchedule: (id) => this.schedules.remove(id),
    runSchedule: (id) => this.schedules.run(id),
    pickFolder: async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog(this.windows.current(), { properties: ['openDirectory', 'createDirectory'] })
      const path = canceled ? undefined : filePaths[0]
      if (path) this.pickedFolders.add(path)
      return path ?? null
    },
    showScheduleFile: (id) => {
      const { file, sheet } = this.schedules.get(id)?.last ?? {}
      if (sheet && isSheetUrl(sheet)) void shell.openExternal(sheet)
      if (file) shell.showItemInFolder(file)
    },
    timeQuery: async (job, id, database, sql, once) => {
      const stopped = new AbortController()
      this.timers.set(job, stopped)
      const late = AbortSignal.timeout(32_000)
      let best: Timing | null = null
      let spent = 0
      try {
        // The first run also fills the caches of the server. A slow query is run only once.
        for (let run = 0; run < (once ? 1 : 3) && spent < 2000; run++) {
          const started = performance.now()
          let set: ResultSet
          try {
            set = await this.ai.read(this.profiles.get(id), database, sql, CARD_ROWS, { client: once ? 'Speed test' : 'Ask AI', signal: AbortSignal.any([stopped.signal, late]) })
          } catch (error) {
            if (stopped.signal.aborted) throw new DbError('Stopped')
            const limit = Math.min(this.profiles.get(id).statementTimeoutMs || 30_000, 30_000)
            if (performance.now() - started > limit * 0.95) throw new DbError('The query takes too long to be timed.', { code: 'TOO_SLOW' })
            throw error
          }
          spent += set.durationMs
          if (best && best.ms <= set.durationMs) continue
          const rows = set.rows.map((r) => JSON.stringify(r)).sort()
          best = { ms: set.durationMs, rows: rows.length, truncated: set.truncated, digest: createHash('sha256').update(`${set.columns.length}\n${rows.join('\n')}`).digest('hex') }
        }
        return best!
      } finally {
        this.timers.delete(job)
      }
    },
    tryCard: async (id, database, sql) => {
      try {
        return await this.ai.read(this.profiles.get(id), database, sql, CARD_ROWS, { client: 'Ask AI', signal: AbortSignal.timeout(35_000) })
      } catch (error) {
        throw error instanceof DbError && toErrorInfo(error).code === 'NOT_A_READ' ? new DbError('This is not a plain read, so it was not run.', { code: 'NOT_A_READ' }) : error
      }
    },
    removeDashboard: (id) => this.shared.has('dashboards', id) ? this.shared.remove('dashboards', id) : this.dashboardsFile.set(this.dashboardsFile.get().filter((d) => d.id !== id)),
    sharedFolder: () => this.shared.folder,
    pickSharedFolder: async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog(this.windows.current(), { properties: ['openDirectory', 'createDirectory'] })
      if (!canceled && filePaths[0]) await this.shared.use(filePaths[0])
      return this.shared.folder
    },
    leaveSharedFolder: () => this.shared.use(null),
    share: async (kind, id, on) => {
      await this.shared.read()
      const file = { queries: this.queriesFile, notebooks: this.notebooksFile, dashboards: this.dashboardsFile }[kind] as JsonFile<{ id: string; name: string }[]>
      const from = (on ? file.get() : this.shared.last[kind]).find((x) => x.id === id)
      if (!from) throw new DbError('It is not there any more.')
      // It is written to the new place first, so that it is never in neither.
      if (on) {
        await this.shared.write(kind, from as never)
        return file.set(file.get().filter((x) => x.id !== id))
      }
      const { shared: _shared, ...own } = from as { id: string; name: string; shared?: string }
      await file.set(byName([...file.get(), own]))
      return this.shared.remove(kind, id)
    },
    savedQueries: async () => byName([...this.queriesFile.get(), ...(await this.shared.read()).queries]),
    saveQuery: async (query) => {
      const { id, name, sql, connectionId, database } = query
      if (!name.trim()) throw new DbError('Enter a name.')
      const all = [...this.queriesFile.get(), ...this.shared.last.queries]
      const others = all.filter((q) => q.id !== id)
      const before = all.find((q) => q.id === id)
      // Saving a query again from its tab says nothing about its short name, which then stays.
      const short = (query.short ?? before?.short ?? '').trim()
      const problem = short ? shortProblem(short, others.flatMap((q) => q.short ?? [])) : null
      if (problem) throw new DbError(problem)
      // A connection that is not on this computer stays in the file, for the others.
      const place = connectionId ?? (missingName(before?.connectionId ?? null) === null ? null : before!.connectionId)
      const saved: SavedQuery = { id, name: name.trim().slice(0, 200), sql, connectionId: place, database, ...(short ? { short } : {}) }
      if (query.shared || before?.shared) return this.shared.write('queries', { ...saved, ...(query.shared ? { shared: query.shared } : {}) })
      await this.queriesFile.set(byName([...this.queriesFile.get().filter((q) => q.id !== id), saved]))
    },
    removeQuery: (id) => this.shared.has('queries', id) ? this.shared.remove('queries', id) : this.queriesFile.set(this.queriesFile.get().filter((q) => q.id !== id)),
    history: (search) => {
      const needle = search.trim().toLowerCase()
      const all = this.historyFile.get()
      return (needle ? all.filter((h) => h.sql.toLowerCase().includes(needle) || h.connectionName.toLowerCase().includes(needle)) : all).slice(0, 300)
    },
    clearHistory: () => this.historyFile.set([]),
    getSettings: () => this.settingsFile.get(),
    // A copy that is being worked on has no newer version to install.
    openPage: async (page) => { await shell.openExternal(pageUrl(page)) },
    newerVersion: async () => (this.settingsFile.get().checkUpdates && (app.isPackaged || process.env['DB_CLIENT_CHECK_UPDATES']) ? newerVersion() : null),
    saveSettings: async (raw) => {
      const settings = parseSettings(raw)
      nativeTheme.themeSource = settings.theme
      await this.settingsFile.set(settings)
      this.settingsChanged()
      this.keysChanged()
      this.windows.tellOthers({ settings } satisfies Elsewhere)
    },
    getTabs: () => this.tabsFile.get().tabs,
    saveTabs: (tabs) => this.tabsFile.set({ ...this.tabsFile.get(), tabs: this.windows.saved(tabs, this.tabsFile.get().tabs).map((t) => ({ ...t, title: t.title || basename(t.filePath ?? 'Query') })) }),
    aiStatus: () => this.ai.status(),
    saveAi: (settings) => this.ai.save(settings),
    aiClients: () => clientStates(this.clientFiles(), this.ai.status()),
    changeAiClient: async (id, add) => {
      const files = this.clientFiles()
      if (!Object.hasOwn(files, id)) throw new DbError('Unknown AI tool.')
      const { command, args, temporaryLocation } = this.ai.status()
      if (add && temporaryLocation) throw new DbError('Move Storelight to your Applications folder first.')
      await changeClient(files[id], add ? { command, args } : null)
      return clientStates(files, { command, args })
    },
    addToVsCode: async () => {
      const { command, args } = this.ai.status()
      await shell.openExternal(`vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: 'storelight', command, args }))}`)
    },
    aiHistory: () => this.aiEntries().slice(0, 50),
    aiLog: () => this.aiEntries(),
    answerApproval: (id, allow, trust) => this.ai.answer(id, allow === true, trust === true),
    endTrust: (id) => this.ai.endTrust(id),
    aiUndoSql: (id) => this.ai.undoSql(id),
    aiSteps: (session) => this.aiEntries().filter((h) => h.session === session).toReversed().map((h) => ({ ...h, ...this.ai.stepOf(h.id) })),
    undoAiFrom: async (id) => {
      const all = this.aiEntries()
      const first = all.find((h) => h.id === id)
      if (!first?.session) throw new DbError('This change can no longer be undone.')
      const later = all.slice(0, all.indexOf(first) + 1).filter((h) => h.session === first.session && h.undo === 'possible')
      const undone = new Set<string>()
      let rows = 0
      try {
        for (const h of later) { rows += await this.ai.undo(h.id); undone.add(h.id) }
      } catch (error) {
        const { message, ...info } = toErrorInfo(error)
        throw new DbError(undone.size ? `${undone.size} of ${later.length} changes were undone. The next one could not be: ${message}` : message, info)
      } finally {
        await this.historyFile.set(this.historyFile.get().map((h) => (undone.has(h.id) ? { ...h, undone: true } : h)))
      }
      return { rows, changes: undone.size }
    },
    undoAi: async (id) => {
      const count = await this.ai.undo(id)
      await this.historyFile.set(this.historyFile.get().map((h) => (h.id === id ? { ...h, undone: true } : h)))
      return count
    },
    setUnsavedEdits: (count) => {
      this.unsavedEdits = this.windows.edits(Number(count) || 0)
    },
    openWindow: (tabs, connected) => this.windows.open(tabs, connected),
    windowStart: () => this.windows.start(),
    keepWindow: (tabs, busy) => this.windows.keep(tabs, busy),
    busyElsewhere: (connection) => this.windows.busyElsewhere(connection),
  }

  /** Alerts to a channel or a mailbox. That one did not arrive must not go unnoticed. */
  private sendAll(to: string[] | undefined, message: PlaceMessage, open: () => void): void {
    if (Array.isArray(to) && to.length) void this.places.sendAll(to, message, (place, why) => this.tell(`${message.title} did not reach ${place}`, why, open))
  }

  private tell(title: string, body: string, open: () => void): void {
    if (!Notification.isSupported()) return
    const note = new Notification({ title: String(title).slice(0, 200), body: String(body).slice(0, 400) })
    note.on('click', () => { this.notes.delete(note); this.ui.attention(); open() })
    note.on('close', () => this.notes.delete(note))
    // One that nothing refers to could be cleaned up before it is clicked.
    this.notes.add(note)
    note.show()
  }

  private clientFiles(): ReturnType<typeof configFiles> {
    return configFiles(app.getPath('home'), app.getPath('appData'))
  }

  async handle(name: string, args: unknown[]): Promise<{ ok: true; value: unknown } | { ok: false; error: ReturnType<typeof toErrorInfo> }> {
    try {
      if (!Object.hasOwn(this.handlers, name) || !Array.isArray(args)) throw new DbError('Unknown request.')
      const handler = this.handlers[name as keyof Handlers] as (...a: unknown[]) => unknown
      return { ok: true, value: await handler(...args) }
    } catch (error) {
      return { ok: false, error: toErrorInfo(error) }
    }
  }
}
