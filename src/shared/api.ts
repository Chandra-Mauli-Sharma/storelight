import type { Health } from './health'
import type { SlowReport } from './whySlow'
import type { Brought } from './bring'
import type { CodeTables } from './codeFrom'
import type { Replication } from './replication'
import type { MoveChoice, MoveCounts, MovePreview, MoveResult } from './moving'
import type { Discovered } from './found'
import type { Meaning } from './meanings'
import type { Embedder } from './nearest'
import type { AssistantPiece, AssistantRequest, AssistantSettings, AssistantStatus } from './assistant'
import type { ColumnSummary } from './columnSummary'
import type { Combined, CombinedAgain, CombinedTable, CombineRequest } from './combine'
import type { DebugAnswer, DebugRoutine, DebugStart, DebugStep, DebugStop } from './debug'
import type { Dashboard } from './dashboard'
import type { Notebook } from './notebook'
import type { Place, PlaceInput } from './places'
import type { PhoneCode, PhoneStatus } from './phone'
import type { Plugin } from './plugins'
import type { SharedKind } from './sharing'
import type { ToolQuestion, ToolServer, ToolServerState } from './askTools'
import type { DataCheck } from './dataChecks'
import type { Definition } from './lineage'
import type { Schedule, ScheduleRun } from './schedule'
import type { SheetResult } from './sheets'
import type { CheckReport } from './checkup'
import type { PeopleColumn, PeopleReport, PersonFound } from './people'
import type { KeptShape, SchemaShape } from './compare'
import type { Timing } from './speedup'
import type { ColumnPlan, TestDataContext } from './testData'
import type { RowsReport, RowsRequest } from './compareRows'
import type { Diagram } from './diagram'
import type { Migrations } from './migrations'
import type {
  Affected, AiStep, Rehearsal, AiClient, AiClientId, AiSettings, AiStatus, ApprovalRequest, BrowsePage, BrowseRequest, Cell, BackupTested, Branch, Branched, ConnectionProfile, CopyRequest, CopyResult, Subset, SubsetReport, DbObject, ExportProgress, ExportRequest, FileImport, FilePreview, ImportSource, OpenedFiles, FindRequest, Found, UndoLook, HistoryEntry, LiveBatch, Outcome, ProfileSummary,
  ResultColumn, ResultSource, RowChange, RunReport, SavedRows, SavedQuery, SavedTab, SecretName, Secrets, ServerInfo, ServerProcess, SlowQueries, Costs, SheetRequest, Settings, TableDetail,
  ResultSet,
} from './types'
import type { Account, Dialect, UserRights, UsersInfo } from './users'

export interface RunRequest {
  tab: string
  database: string
  script: string
  maxRows: number
  manualCommit: boolean
  /** Run again by a timer, so it is not kept in History. */
  repeated?: boolean
  /** A statement that fails does not stop the ones after it. */
  goOn?: boolean
}
export interface ExportResult {
  path: string
  rows: number
  /** What the file leaves out, when it does. */
  note?: string
}
/** A page about Storelight that the app can open. */
export type AboutPage = 'guide' | 'downloads' | 'news' | 'problem'

export type FileKind = 'key' | 'certificate' | 'database' | 'new-database' | 'duckdb' | 'new-duckdb' | 'backup'

/** Every request the interface can make. Each one is a method in src/main/handlers.ts. */
export interface Requests {
  listProfiles(): ProfileSummary[]
  saveProfile(profile: ConnectionProfile, secrets: Secrets, forget: SecretName[]): ProfileSummary
  removeProfile(id: string): void
  /** The connections that other database programs keep on this computer, without their passwords. */
  /** Database servers that run on this computer, by themselves or in Docker. */
  discover(): Discovered
  /** Adds one of them as a connection, with the password if its container shows one. */
  addFound(key: string): { profile: ProfileSummary; /** There is no place to keep the password. */ unsaved?: true }
  findConnections(): Brought[]
  /** How much there is to take to another computer. */
  moveCounts(): MoveCounts
  /** Writes it to one file that only the password opens. Null when nobody chose a place for it. */
  moveOut(password: string, secrets: boolean, layouts: string): string | null
  /** Asks for such a file. Returns its name. */
  pickMove(): string | null
  /** Opens the picked file and says what is in it. Nothing is changed yet. */
  openMove(password: string): MovePreview
  /** Adds what was chosen of the opened file. */
  moveIn(choice: MoveChoice): MoveResult
  /** Asks for a file of such a program and reads it. */
  openConnections(): Brought | null
  /** Moves connections into a folder, or out of any with an empty name. They stay connected. */
  setFolder(ids: string[], folder: string): void
  trustHost(id: string, fingerprint: string): void
  testProfile(profile: ConnectionProfile, secrets: Secrets): ServerInfo
  connect(id: string, secrets: Secrets, remember: boolean): ServerInfo
  disconnect(id: string): void

  info(id: string, database: string): ServerInfo
  objects(id: string, database: string, schema: string): DbObject[]
  table(id: string, database: string, schema: string, table: string): TableDetail
  columns(id: string, database: string, schema: string): Record<string, string[]>
  definition(id: string, database: string, schema: string, object: Pick<DbObject, 'name' | 'kind' | 'signature' | 'table'>): string

  /** The text of the views, routines and triggers of a schema, and how many could not be read. */
  definitions(id: string, database: string, schema: string): { all: Definition[]; left: number }
  /** One table, or all of a schema, with what is needed to write them as code. */
  /** Publications, subscriptions and replication slots of a PostgreSQL database. */
  replication(id: string, database: string): Replication
  codeTables(id: string, database: string, schema: string, table: string | null): CodeTables
  resultSource(id: string, database: string, sql: string, columns: ResultColumn[]): ResultSource
  run(id: string, request: RunRequest): RunReport
  /** The rows that an UPDATE or DELETE would change now, or null when that cannot be told. */
  affected(id: string, database: string, sql: string): Affected | null
  /** Runs a change, sees what became of every row, and takes it back. */
  rehearse(id: string, database: string, sql: string): Rehearsal
  /** Makes a rehearsed change for real, if it still does the same. Otherwise nothing is saved, and the answer is what it would do now. */
  applyRehearsed(token: string): Rehearsal
  /** Puts back the rows of a change that was made that way. */
  undoRehearsed(token: string): number
  /** The same look at a change that an AI tool waits for. Allowing it then saves exactly that. */
  rehearseApproval(id: string): Rehearsal
  cancel(id: string, tab: string): void
  endTransaction(id: string, tab: string, action: 'commit' | 'rollback'): void
  closeTab(id: string, tab: string): void
  browse(id: string, tab: string, database: string, request: BrowseRequest): BrowsePage
  /** Counts what a column holds, in the rows that pass the filters. */
  summarizeColumn(id: string, tab: string, database: string, request: BrowseRequest, column: string): ColumnSummary
  count(id: string, tab: string, database: string, request: BrowseRequest): string
  /** One value of the row that passes the filters, however large it is. */
  wholeValue(id: string, database: string, request: BrowseRequest, column: string): string | null
  applyChanges(id: string, tab: string, database: string, schema: string, table: string, changes: RowChange[]): SavedRows

  export(id: string, database: string, request: ExportRequest): ExportResult | null
  /** Saves a whole database to a file the person picks. Null when they pick none. */
  backup(id: string, database: string, jobId: string, schema?: string): ExportResult | null
  /** Runs a backup into a database. Returns the number of statements, or null when that is not known. */
  restore(id: string, database: string, path: string, jobId: string, schema?: string): number | null
  /** Restores a backup into a database made for this, compares it with `database`, and deletes it again. */
  testBackup(id: string, database: string, path: string, jobId: string): BackupTested
  branches(): Branch[]
  /** Copies a database into a new one with this name, on the same server. */
  branch(id: string, database: string, name: string, jobId: string): Branched
  /** Deletes a branch. Databases that are not a branch are refused. */
  dropBranch(id: string, database: string): void
  /** The files of the folder that belongs to a database, and what each of them is to it. */
  migrations(id: string, database: string, schema: string): Migrations
  migrationFolder(id: string, database: string, schema: string): string | null
  /** Asks for the folder. Returns false when nobody chose one. */
  pickMigrationFolder(id: string, database: string, schema: string): boolean
  /** Writes a new file after the last one, and returns its name. With `ran`, the database has the change already. */
  newMigration(id: string, database: string, schema: string, title: string, up: string, down: string, ran: boolean): string
  /** Runs these files in order, or takes them back. Each is refused when it is not the one that was looked at. Returns how many are done. */
  runMigrations(id: string, database: string, schema: string, files: { name: string; checksum: string }[], back: boolean, jobId: string): number
  /** Only changes the history. With false it is forgotten that the files ran. */
  markMigrations(id: string, database: string, schema: string, names: string[], ran: boolean): void
  showMigration(id: string, database: string, schema: string, name: string): void
  cancelExport(jobId: string): void
  openImport(): FilePreview | null
  /** Makes a small database to try the app with, and a first query for it. */
  openSample(): { profile: ProfileSummary; sql: string }
  /** Asks for data files, and makes a database with a table for each. */
  queryFiles(jobId: string): OpenedFiles | null
  /** Where every table comes from that was read into one database with others. */
  combinedTables(): CombinedTable[]
  /** Copies the rows of a table or query to a database on this computer, next to those of other databases. */
  combine(id: string, database: string, request: CombineRequest): Combined
  /** Reads all tables of such a database again. */
  combineAgain(connection: string, jobId: string): CombinedAgain
  previewImport(path: string, choice: Partial<ImportSource>): FilePreview
  /** Every table of a schema with its columns and links. */
  diagram(id: string, database: string, schema: string): Diagram
  /** Every table of a schema in full, for comparing two of them. */
  shape(id: string, database: string, schema: string): SchemaShape
  /** What schemas looked like before, newest first. */
  keptShapes(): KeptShape[]
  keptShape(kept: string): SchemaShape
  /** Reads a schema and keeps what it looks like now. No rows are kept. */
  keepShape(id: string, database: string, schema: string, name: string): KeptShape
  removeKeptShape(kept: string): void
  /** Finds how the rows of another table differ from those of this one. Null when it was stopped. */
  compareRows(id: string, database: string, schema: string, table: string, request: RowsRequest): RowsReport | null
  /** The rules that a person wrote for the rows of a table. */
  dataChecks(id: string, database: string, schema: string, table: string): DataCheck[]
  saveDataChecks(id: string, database: string, schema: string, table: string, checks: DataCheck[]): void
  users(id: string, database: string): UsersInfo
  /** For PostgreSQL, an empty name gives what everyone has. */
  userRights(id: string, database: string, account: Account, dialect: Dialect): UserRights
  checkUp(id: string, database: string, schema: string): CheckReport
  /** Which columns hold something about people, and who can read them. `job` can be stopped. */
  findPeople(id: string, database: string, schema: string, job: string): PeopleReport
  /** Every row that belongs to the person with this value. */
  findPerson(id: string, database: string, schema: string, value: string, columns: Pick<PeopleColumn, 'table' | 'column' | 'kind'>[], job: string): PersonFound
  activity(id: string, tab: string): ServerProcess[]
  /** The statements that a server spent the most time on. */
  slowest(id: string, tab: string, database: string): SlowQueries
  costs(id: string, tab: string): Costs
  /** What makes the server slow at this moment. Takes a few seconds. */
  whySlow(id: string, tab: string, database: string): SlowReport
  /** What was seen of a server that is looked at once a minute. */
  health(id: string): Health
  /** Begins to look at it, or stops and deletes what was seen. */
  watchHealth(id: string, on: boolean): void
  /** Stays open until `stopListening`, and what comes in arrives through onLive. */
  listen(id: string, listener: string, database: string, channels: string[]): void
  stopListening(listener: string): void
  /** Reads a function or procedure that is to be gone through line by line. */
  debugOpen(id: string, database: string, schema: string, object: Pick<DbObject, 'name' | 'signature'>): DebugRoutine
  /** Each run has a key of its own, which the other calls name. */
  debugStart(id: string, key: string, database: string, start: DebugStart): DebugAnswer
  debugStep(key: string, how: DebugStep): DebugAnswer
  debugLook(key: string, frame: number): DebugStop
  debugMark(key: string, oid: string, line: number, on: boolean): void
  debugChange(key: string, name: string, line: number, value: string): DebugStop
  debugEnd(key: string): void
  stopProcess(id: string, tab: string, process: ServerProcess, what: 'query' | 'connection'): void
  /** Changes the structure of the database. */
  applySchema(id: string, database: string, statements: string[]): void
  /** Looks for a value in every column of one table. */
  find(id: string, tab: string, database: string, schema: string, table: string, request: FindRequest): Found[]
  /** Counts the rows that a small piece would take. `cancelExport` stops it. */
  pickSubset(id: string, database: string, schema: string, subset: Subset, jobId: string): SubsetReport
  /** Copies tables with their rows to another place, one after the other. */
  copyTables(id: string, database: string, schema: string, request: CopyRequest): CopyResult[]
  /** Adds every row or none, and returns how many. */
  /** Adds the rows of a file to a table. With `create`, it makes the table first, with columns named as in the mapping. */
  importFile(id: string, database: string, schema: string, table: string, request: FileImport, create: boolean): number
  /** What made-up rows for this table have to fit in with. */
  testData(id: string, database: string, schema: string, table: string): TestDataContext
  /** Adds made-up rows, all of them or none. Returns how many. */
  fillTable(id: string, database: string, schema: string, table: string, request: { jobId: string; plan: ColumnPlan[]; count: number }): number
  /** Saves rows that are here already as an Excel file. */
  saveSheet(suggestedName: string, columns: ResultColumn[], rows: Cell[][], format?: 'xlsx' | 'parquet'): ExportResult | null
  /** Writes a table, a query or rows that are here already to a tab of a Google spreadsheet. `cancelExport` stops it. */
  toSheet(id: string, database: string, request: SheetRequest): SheetResult
  /** Opens a spreadsheet that was written to in the browser, or an empty one. */
  openSheet(url: string | null): void
  saveText(suggestedName: string, content: string): string | null
  /** Saves a binary value that is given as text. */
  saveBytes(suggestedName: string, value: string): string | null
  openSql(): { path: string; content: string } | null
  saveSql(path: string | null, suggestedName: string, content: string): string | null
  pickFile(kind: FileKind): string | null
  /** With `html`, programs that take tables or styled text get that instead. */
  copy(text: string, html?: string): void
  /** Copies as the keys for it would, so that the page can say what goes on the clipboard. */
  copySelection(): void
  /** Puts a PNG, given as a data URL, on the clipboard. */
  copyImage(dataUrl: string): void

  dashboards(): Dashboard[]
  saveDashboard(dashboard: Dashboard): void
  removeDashboard(id: string): void
  notebooks(): Notebook[]
  saveNotebook(notebook: Notebook): void
  removeNotebook(id: string): void
  /** The page for a phone on the same Wi-Fi. */
  phoneStatus(): PhoneStatus
  setPhone(on: boolean): PhoneStatus
  newPhoneCode(): PhoneCode
  removePhone(id: string): PhoneStatus
  /** The code of plugins is only kept here. It runs in a page of its own, see plugin.html. */
  plugins(): Plugin[]
  savePlugin(plugin: Plugin): void
  removePlugin(id: string): void
  /** Asks for a Markdown file and reads it. */
  openMarkdown(): { name: string; content: string } | null
  /** Saves what is on the page as a PDF, with one page of this size in pixels. Returns the file, or null. */
  savePdf(name: string, width: number, height: number): string | null
  /** Tells of an alert: with a notification of the system, unless the person is looking, and at each of the places. A click opens the dashboard. */
  notify(title: string, body: string, dashboard: string, seen?: boolean, send?: string[]): void
  /** The channels and mailboxes that alerts can go to. */
  places(): Place[]
  savePlace(place: PlaceInput): Place
  removePlace(id: string): void
  /** Sends a message there to try it. */
  tryPlace(id: string): void
  schedules(): (Schedule & { running: boolean })[]
  /** Adds one, or changes the one with this id. */
  saveSchedule(schedule: Schedule): void
  removeSchedule(id: string): void
  runSchedule(id: string): ScheduleRun
  pickFolder(): string | null
  /** Shows the file of its last run in the file manager. */
  showScheduleFile(id: string): void
  /** Runs a query that the assistant wrote for a card, only if it is a plain read. The rows stay in the app. */
  /** Runs a query that only reads up to three times. Fails with TOO_SLOW when it does not end in time. `job` is for stopAssistant. */
  timeQuery(job: string, connection: string, database: string, sql: string, once?: boolean): Timing
  tryCard(connection: string, database: string, sql: string): ResultSet
  /** The folder where queries, notebooks and dashboards are kept as files for others, or null. */
  sharedFolder(): string | null
  /** Asks for the folder. Returns the one in use after that. */
  pickSharedFolder(): string | null
  /** Its files stay as they are. */
  leaveSharedFolder(): void
  /** Moves something to the shared folder, or back to this computer only. */
  share(kind: SharedKind, id: string, on: boolean): void
  savedQueries(): SavedQuery[]
  saveQuery(query: SavedQuery): void
  removeQuery(id: string): void
  history(search: string): HistoryEntry[]
  clearHistory(): void
  getSettings(): Settings
  saveSettings(settings: Settings): void
  /** The version that is out, if it is newer than this one. */
  newerVersion(): string | null
  /** Opens a page about Storelight in the browser. */
  openPage(page: AboutPage): void
  getTabs(): SavedTab[]
  saveTabs(tabs: SavedTab[]): void
  setUnsavedEdits(count: number): void
  /** Opens a window of its own for these tabs, which are the ones of the page as they are. */
  openWindow(tabs: unknown[], connected: Record<string, ServerInfo>): void
  /** What a window that was opened that way starts with. Null in the main window. */
  windowStart(): WindowStart | null
  /** Notes the tabs of this window, and the connections it has unfinished work on. */
  keepWindow(tabs: unknown[], busy: string[]): void
  /** Whether another window has unfinished work on this connection. */
  busyElsewhere(connection: string): boolean

  aiStatus(): AiStatus
  saveAi(settings: AiSettings): AiStatus
  aiClients(): AiClient[]
  /** Adds the app to the settings of an AI tool, or takes it out. */
  changeAiClient(id: AiClientId, add: boolean): AiClient[]
  /** Asks VS Code to add the app, which shows what it is first. */
  addToVsCode(): void
  /** The newest statements that AI tools ran through MCP. */
  aiHistory(): HistoryEntry[]
  /** The same with everything that is kept, for a report. */
  aiLog(): HistoryEntry[]
  /** `trust` also lets the next small changes of this tool through for a while. */
  answerApproval(id: string, allow: boolean, trust: boolean): void
  endTrust(id: string): AiStatus
  /** The statements that would put back the rows that an AI tool changed. */
  aiUndoSql(id: string): UndoLook
  undoAi(id: string): number
  /** What an AI tool did in one go, oldest first. */
  aiSteps(session: string): AiStep[]
  /** Undoes this change of an AI tool and every later one that it made in the same go, newest first. */
  undoAiFrom(id: string): { rows: number; changes: number }

  assistant(): AssistantStatus
  /** With an empty key, the saved one stays. */
  saveAssistant(settings: AssistantSettings, key: string): AssistantStatus
  forgetAssistant(): AssistantStatus
  /** Lets the assistant run queries that only read on a connection, or not. */
  setExploring(connection: string, allow: boolean): AssistantStatus
  assistantModels(settings: AssistantSettings, key: string): string[]
  /** Models that turn a text into numbers, to search by meaning. */
  embedders(from: Embedder['from']): string[]
  /** The numbers of one text. `size` is how many the column holds, for models that can give fewer. */
  embed(by: Embedder, text: string, size: number | null): number[]
  /** What words mean to the person on a connection. AI is told with every question. */
  meanings(connection: string): Meaning[]
  saveMeanings(connection: string, words: Meaning[]): Meaning[]
  /** Gives the whole answer. Its pieces come through onAssistantText before that. */
  askAssistant(connection: string, request: AssistantRequest): string
  stopAssistant(id: string): void
  /** Other MCP servers that Ask AI may use. */
  toolServers(): ToolServerState[]
  /** Connects to it first. Returns the names of its tools. */
  saveToolServer(server: ToolServer, secret: string): string[]
  removeToolServer(id: string): void
  answerTool(id: string, allow: boolean, always: boolean): void
}
export type RequestName = keyof Requests

export interface WindowStart { tabs: unknown[]; connected: Record<string, ServerInfo> }
/** Something that another window did. */
export interface Elsewhere { settings?: Settings; profiles?: true; connected?: [id: string, info: ServerInfo]; gone?: string }

export type MenuCommand =
  | 'bring-connections' | 'move-out' | 'move-in' | 'find-servers' | 'new-query' | 'close-tab' | 'open-file' | 'query-files' | 'save-file' | 'new-connection' | 'settings' | 'history' | 'go-to' | 'refresh'
  | 'sidebar' | 'beside' | 'own-window' | 'next-tab' | 'previous-tab' | 'reopen-tab' | 'shortcuts'
  | 'ai-access' | 'saved-queries' | 'save-query' | 'dashboards' | 'notebooks' | 'schedules' | 'plugins' | 'phone'
  | 'ask-ai' | 'write-query' | 'run' | 'run-all' | 'explain' | 'cancel' | 'format' | 'rename' | 'translate' | 'race'

export interface Bridge {
  /** The interface has something to show, so the splash screen can go. */
  ready(): void
  request(name: RequestName, args: unknown[]): Promise<Outcome<unknown>>
  onExportProgress(listener: (progress: ExportProgress) => void): () => void
  onApproval(listener: (request: ApprovalRequest) => void): () => void
  /** The request was cancelled or timed out, so its dialog should close. */
  onApprovalEnded(listener: (id: string) => void): () => void
  onOpenQuery(listener: (query: { connectionId: string; database: string; sql: string; title: string }) => void): () => void
  onOpenDashboard(listener: (id: string) => void): () => void
  onOpenNotebook(listener: (id: string) => void): () => void
  onToolQuestion(listener: (question: ToolQuestion) => void): () => void
  onToolQuestionEnded(listener: (id: string) => void): () => void
  /** A phone was paired, with its name. */
  onPhoneChanged(listener: (name: string | null) => void): () => void
  onOpenSchedules(listener: () => void): () => void
  onSchedulesChanged(listener: () => void): () => void
  onAiChanged(listener: (status: AiStatus) => void): () => void
  onAssistantText(listener: (piece: AssistantPiece) => void): () => void
  onLive(listener: (batch: LiveBatch) => void): () => void
  onMenu(listener: (command: MenuCommand) => void): () => void
  /** Only in the app, which can have several windows. */
  onElsewhere?(listener: (what: Elsewhere) => void): () => void
  /** The tabs of a window that was closed. */
  onTabsBack?(listener: (tabs: unknown[]) => void): () => void
  readonly platform: string
  /** Only on the page of a team server: people, connections or requests have changed. */
  onTeam?(listener: () => void): () => void
  /** Signs out of a team server. */
  leaveTeam?(): void
}

declare global {
  interface Window {
    bridge: Bridge
  }
}
