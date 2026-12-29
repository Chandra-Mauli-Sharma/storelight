import { mssqlSignIn, signsInElsewhere } from './mssql'
import type { CustomKeys } from './keys'
import type { SheetPlace } from './sheets'
export type Engine = 'mysql' | 'postgres' | 'sqlite' | 'mssql' | 'mongodb' | 'redis' | 'clickhouse' | 'duckdb' | 'elastic' | 'cassandra' | 'dynamo' | 'cosmos' | 'oracle' | 'bigquery' | 'snowflake' | 'trino' | 'influx' | 'couch' | 'neo4j' | 'firestore' | 'qdrant' | 'kafka' | 'spanner' | 'redshift' | 'databricks' | 'hana' | 'db2'
/** MongoDB, Redis and Elasticsearch have commands of their own, and collections or groups of keys in place of tables. The languages of Cassandra, DynamoDB and InfluxDB look like SQL and lack most of it. */
export const isSql = (engine: Engine | undefined): engine is Exclude<Engine, 'mongodb' | 'redis' | 'elastic' | 'cassandra' | 'dynamo' | 'cosmos' | 'influx' | 'couch' | 'neo4j' | 'firestore' | 'qdrant' | 'kafka'> => engine !== 'mongodb' && engine !== 'redis' && engine !== 'elastic' && engine !== 'cassandra' && engine !== 'dynamo' && engine !== 'cosmos' && engine !== 'influx' && engine !== 'couch' && engine !== 'firestore' && engine !== 'neo4j' && engine !== 'qdrant' && engine !== 'kafka'
/** Speaks SQL, and also has transactions, foreign keys and rows with a unique key. ClickHouse, BigQuery, Snowflake and Trino have none of those that hold. Spanner has them, in ways of its own, and Redshift has transactions but does not check its keys. */
export const isRelational = (engine: Engine | undefined): boolean => isSql(engine) && engine !== 'clickhouse' && engine !== 'spanner' && engine !== 'redshift' && engine !== 'hana' && engine !== 'db2' && !isStateless(engine)
/** Can keep a transaction open between two statements. */
export const hasTransactions = (engine: Engine | undefined): boolean => isRelational(engine) || engine === 'spanner' || engine === 'redshift' || engine === 'hana' || engine === 'db2'
/** Is asked over the web and keeps nothing between two requests: no transaction, variable or temporary table. */
export const isStateless = (engine: Engine | undefined): boolean => engine === 'bigquery' || engine === 'snowflake' || engine === 'trino' || engine === 'databricks'
/** Names without quotes mean capitals there. */
export const inCapitals = (engine: Engine | undefined): boolean => engine === 'oracle' || engine === 'snowflake' || engine === 'hana' || engine === 'db2'
/** Whether tables can point at each other, even when the server does not check that they do. */
export const hasLinks = (engine: Engine | undefined): boolean => isRelational(engine) || engine === 'snowflake' || engine === 'neo4j' || engine === 'spanner' || engine === 'redshift' || engine === 'databricks' || engine === 'hana' || engine === 'db2'
/** MongoDB has no keys, but its documents show what belongs together. */
export const canDraw = (engine: Engine | undefined): boolean => hasLinks(engine) || engine === 'mongodb' || engine === 'clickhouse'
export const hasAccounts = (engine: Engine | undefined): boolean => (isRelational(engine) && !isFile(engine)) || engine === 'clickhouse'
/** Whose rows and structure can be compared, and filled with test data. */
export const canCompare = (engine: Engine | undefined): boolean => isRelational(engine) || engine === 'mongodb' || engine === 'clickhouse'
/** One file on this computer, without a server. */
export const isFile = (engine: Engine | undefined): boolean => engine === 'sqlite' || engine === 'duckdb'
/** What one row is called. */
export const rowNoun = (engine: Engine | undefined): string => (engine === 'mongodb' || engine === 'elastic' || engine === 'couch' || engine === 'firestore' ? 'document' : engine === 'redis' ? 'key' : engine === 'dynamo' || engine === 'cosmos' ? 'item' : engine === 'influx' || engine === 'qdrant' ? 'point' : engine === 'neo4j' ? 'node' : engine === 'kafka' ? 'message' : 'row')
/** Whether these servers can be used without a user name or password. */
export const canBeOpen = (profile: { engine: Engine; user: string; aws?: object; options?: string; before?: { use: string } }): boolean => profile.before?.use === 'password' || isFile(profile.engine) || profile.aws !== undefined || profile.engine === 'redis' || profile.engine === 'clickhouse' || profile.engine === 'bigquery' || profile.engine === 'spanner' || (profile.engine === 'snowflake' && new URLSearchParams(profile.options ?? '').has('key')) || profile.engine === 'elastic' || profile.engine === 'influx' || profile.engine === 'couch' || profile.engine === 'qdrant' || (profile.engine === 'kafka' && !profile.user) || profile.engine === 'neo4j' || profile.engine === 'firestore' || profile.engine === 'dynamo' || profile.engine === 'cosmos' || profile.engine === 'trino' || (profile.engine === 'mssql' && signsInElsewhere(mssqlSignIn(profile.options))) || ((profile.engine === 'mongodb' || profile.engine === 'cassandra') && !profile.user)
/** A database holds schemas, and each database needs a connection of its own. */
export const hasSchemas = (engine: Engine | undefined): boolean => engine === 'postgres' || engine === 'redshift' || engine === 'databricks' || engine === 'mssql' || engine === 'duckdb' || engine === 'oracle' || engine === 'snowflake' || engine === 'trino' || engine === 'neo4j' || engine === 'hana' || engine === 'db2'
/** In Oracle each user has a schema of their own, which is the first in the list. Trino's is put first by its connection. */
export const mainSchema = (engine: Engine, schemas: string[]): string => (engine === 'oracle' || engine === 'hana' || engine === 'db2' || engine === 'trino' || engine === 'neo4j' ? (schemas[0] ?? '') : engine === 'mssql' ? 'dbo' : engine === 'duckdb' ? 'main' : engine === 'databricks' ? (schemas.includes('default') ? 'default' : schemas[0] ?? '') : engine === 'snowflake' ? (schemas.includes('PUBLIC') ? 'PUBLIC' : schemas[0] ?? '') : 'public')
export type Environment = 'development' | 'staging' | 'production'
export type TlsMode = 'disable' | 'prefer' | 'require' | 'verify'

export interface SshConfig {
  enabled: boolean
  host: string
  port: number
  user: string
  auth: 'password' | 'key' | 'agent'
  keyPath: string
  /** SHA256 fingerprint the user accepted on first connect. */
  trustedFingerprint?: string
}

/** What stands between this computer and the server, as in many offices. */
export interface ProxyConfig {
  type: 'socks5' | 'http'
  host: string
  port: number
  user: string
}

export interface BeforeCommand {
  command: string
  /** What it writes is the password, it runs once and ends, or it goes on for as long as the connection is open, as a tunnel does. */
  use: 'password' | 'once' | 'beside'
}

export interface ConnectionProfile {
  id: string
  name: string
  engine: Engine
  host: string
  port: number
  user: string
  database: string
  /** Groups connections in the sidebar. */
  folder?: string
  /** The database file. Only for SQLite and DuckDB, which have no server. */
  file?: string
  /** Only for MongoDB. The host is then a name whose DNS records say where the servers are, as in mongodb+srv:// */
  srv?: boolean
  /** For MongoDB what comes after the ? of its URL, such as authSource=admin&replicaSet=rs0. For DynamoDB the AWS profile and region, such as profile=work. For BigQuery the project, the key file and more, as in shared/bigquery.ts, for Firestore the first two of them, and for Snowflake the same in shared/snowflake.ts. For Trino the schema, such as schema=sales, and for CouchDB the only database to show, such as only=shop. For SQL Server the way to sign in and the instance, as in shared/mssql.ts */
  options?: string
  environment: Environment
  readOnly: boolean
  tls: { mode: TlsMode; caPath: string; certPath: string; keyPath: string }
  ssh: SshConfig
  proxy?: ProxyConfig
  /** Signs in to MySQL or PostgreSQL on Amazon RDS with the keys of an AWS profile, in place of a password. An empty region is read from the host. */
  aws?: { profile: string; region: string }
  /** A command of this computer that runs before connecting. */
  before?: BeforeCommand
  /** Statements that every new session runs first. */
  startSql?: string
  connectTimeoutMs: number
  /** 0 disables the server-side statement timeout. */
  statementTimeoutMs: number
}

export interface Secrets {
  password?: string
  sshPassword?: string
  sshPassphrase?: string
  proxyPassword?: string
}
export type SecretName = keyof Secrets

/** What the interface may know about a stored profile: never the secrets themselves. */
export interface ProfileSummary extends ConnectionProfile {
  savedSecrets: SecretName[]
}

/** A value too large to send to the interface. It is shown as a preview and cannot be edited. */
export interface ClippedCell {
  preview: string
  bytes: number
}
/** Values stay in the server's own text form, so BIGINT and DECIMAL never lose digits. */
export type Cell = string | null | ClippedCell

export type ColumnKind = 'number' | 'text' | 'binary' | 'temporal' | 'json' | 'boolean' | 'other'

export interface ResultColumn {
  name: string
  type: string
  kind: ColumnKind
  /** The table column that it comes from. PostgreSQL gives both as numbers. */
  origin?: { schema: string; table: string; column: string }
}

export interface ResultSet {
  statement: string
  columns: ResultColumn[]
  rows: Cell[][]
  /** Rows changed, for statements that return no columns. */
  affected: number | null
  insertId: string | null
  /** Where Oracle put a new row, from which its key can be read. */
  rowid?: string
  truncated: boolean
  cancelled: boolean
  durationMs: number
  notices: string[]
}

export interface DbErrorInfo {
  message: string
  code?: string
  detail?: string
  hint?: string
  /** Character offset into the failing statement. */
  position?: number
  data?: Record<string, string>
}

export interface StatementOutcome {
  sql: string
  /** Offset of the statement in the text that was run. */
  start: number
  results: ResultSet[]
  error?: DbErrorInfo
  /** Puts back the rows that this statement changed, when that is known. */
  undo?: StatementUndo
}
export interface StatementUndo {
  schema: string
  table: string
  changes: RowChange[]
}

export interface RunReport {
  outcomes: StatementOutcome[]
  /** Statements after a failure are not run. */
  skipped: number
  inTransaction: boolean
}

export type ObjectKind = 'table' | 'view' | 'materialized view' | 'procedure' | 'function' | 'package' | 'trigger' | 'event'
export interface DbObject {
  name: string
  kind: ObjectKind
  /** The arguments of a routine. Distinguishes overloaded PostgreSQL functions. */
  signature?: string
  /** A function that gives rows, such as a table does. */
  rows?: true
  /** What a trigger belongs to. */
  table?: string
  /** The catalog of a function of Trino, which needs all three parts of its name. */
  catalog?: string
  rowEstimate: number | null
  sizeBytes: number | null
}

export interface TableColumn {
  name: string
  type: string
  kind: ColumnKind
  nullable: boolean
  default: string | null
  primaryKey: boolean
  generated: boolean
  autoIncrement: boolean
  comment: string
}
export interface TableIndex {
  name: string
  columns: string[]
  unique: boolean
  primary: boolean
  method: string
  /** PostgreSQL made it for a constraint, so it goes away with the constraint. */
  constraint?: boolean
}
export interface ForeignKey {
  name: string
  columns: string[]
  refSchema: string
  refTable: string
  refColumns: string[]
  onUpdate: string
  onDelete: string
}
/** A rule that every row has to keep. */
export interface TableCheck {
  /** Empty when the rule has no name, as in SQLite. */
  name: string
  /** The condition, without CHECK and the brackets around it. */
  sql: string
  /** Why it cannot be removed by itself. */
  fixed?: string
}
/** Another table whose rows point at this one. */
export interface IncomingKey {
  schema: string
  table: string
  columns: string[]
  /** The columns of this table that they point at. */
  refColumns: string[]
}
export interface TableDetail {
  schema: string
  name: string
  kind: ObjectKind
  columns: TableColumn[]
  indexes: TableIndex[]
  foreignKeys: ForeignKey[]
  /** Only for the databases that have them. */
  checks?: TableCheck[]
  referencedBy: IncomingKey[]
  /** Columns that identify one row, or empty when the table has no usable key. */
  rowKey: string[]
  /** The order that the rows are stored in. Only for ClickHouse, whose tables have no unique key to sort pages by. */
  pageOrder?: string[]
}

export interface ServerInfo {
  version: string
  flavor: 'MySQL' | 'MariaDB' | 'PostgreSQL' | 'SQLite' | 'SQL Server' | 'MongoDB' | 'Redis' | 'Valkey' | 'Dragonfly' | 'ClickHouse' | 'DuckDB' | 'Elasticsearch' | 'OpenSearch' | 'Cassandra' | 'ScyllaDB' | 'DynamoDB' | 'Oracle' | 'BigQuery' | 'Spanner' | 'Redshift' | 'Databricks' | 'SAP HANA' | 'Db2' | 'Cosmos DB' | 'Snowflake' | 'Trino' | 'InfluxDB' | 'CouchDB' | 'Qdrant' | 'Kafka' | 'Neo4j' | 'Firestore'
  /** Who runs the SQLite that is reached over the web. */
  service?: string
  encrypted: boolean
  database: string
  databases: string[]
  schemas: string[]
  /** False when several changes cannot be saved as one. */
  atomic?: boolean
}

export type FilterOp =
  | '=' | '!=' | '<' | '<=' | '>' | '>=' | 'contains' | 'starts with' | 'in' | 'is null' | 'is not null'
export interface ColumnFilter {
  column: string
  op: FilterOp
  value: string
}
export interface BrowseRequest {
  schema: string
  table: string
  filters: ColumnFilter[]
  rawWhere: string
  sort: { column: string; descending: boolean } | null
  limit: number
  offset: number
}
export interface BrowsePage {
  result: ResultSet
  hasMore: boolean
  sql: string
  /** What the page leaves out, when it does. */
  note?: string
}

export type RowChange =
  | { type: 'insert'; values: Record<string, string | null> }
  | {
      type: 'update'
      key: Record<string, string>
      set: Record<string, string | null>
      /** Values the user saw, used to detect a change made by someone else. */
      before: Record<string, Cell>
    }
  | { type: 'delete'; key: Record<string, string>; /** Only when the row still has these values. */ before?: Record<string, Cell> }

export interface UndoLook {
  sql: string[]
  table: string
  /** Deleted rows come back without the rows of other tables that went with them. */
  cascades: boolean
  /** New rows are taken out. */
  removes: boolean
  /** Rows of other tables can point at those. */
  pointedAt: boolean
}

export interface SavedRows {
  count: number
  /** Changes that put the rows back as they were. Null when that cannot be done. */
  undo: RowChange[] | null
}

/** Excel files are made by src/core/xlsxWrite.ts, Parquet files by src/core/parquetWrite.ts, and the others by src/shared/export.ts. */
export type TextFormat = 'csv' | 'json' | 'jsonl' | 'sql' | 'markdown' | 'html' | 'xml'
export type ExportFormat = TextFormat | 'xlsx' | 'parquet'
export interface ExportRequest {
  jobId: string
  format: ExportFormat
  source: { sql: string } | { browse: BrowseRequest }
  suggestedName: string
  /** Puts made-up values in place of personal ones. */
  personal?: true
}
export interface SheetRequest {
  jobId: string
  source: ExportRequest['source'] | { columns: ResultColumn[]; rows: Cell[][] }
  place: SheetPlace
  /** Puts the rows in place of what the tab holds. Without it, a tab with this name is an error. */
  replace: boolean
  personal?: true
}
export interface ExportProgress {
  jobId: string
  rows: number
  /** What is being worked on now. */
  note?: string
}

export interface FilePreview {
  path: string
  format: 'csv' | 'excel' | 'json'
  separator: string
  /** The sheets of a workbook. */
  sheets: string[]
  sheet: number
  /** The first rows as they are in the file, header included. */
  rows: (string | null)[][]
  size: number
}
/** Which rows of which file. */
export interface ImportSource {
  path: string
  separator: string
  sheet: number
  header: boolean
}
export interface FileImport extends ImportSource {
  jobId: string
  /** The table column for each file column, or null to leave it out. */
  mapping: (string | null)[]
  /** For Redis: the file column that names each key. */
  keyColumn?: number
}

export interface SavedQuery {
  id: string
  name: string
  sql: string
  connectionId: string | null
  database: string
  /** Typing this in the editor offers the query. */
  short?: string
  /** It is a file in the shared folder. This tells which version of the file it was read from. */
  shared?: string
}

export interface HistoryEntry {
  id: string
  at: number
  connectionId: string
  connectionName: string
  database: string
  sql: string
  durationMs: number
  ok: boolean
  rows: number | null
  error?: string
  /** The AI tool that ran this, when a person did not. */
  source?: string
  /** One connection of that tool to the app, from when it starts until it is closed. */
  session?: string
  /** The rows that it changed can be put back. Known only until the app closes. */
  undo?: 'possible' | 'done'
  /** The rows were put back later. */
  undone?: true
  /** What the person said to a change that an AI tool wanted to make, and the reason that the tool gave. */
  decision?: 'approved' | 'trusted' | 'declined'
  reason?: string
}

/** What AI tools may do with one connection. A connection that is not listed is hidden from them. */
export type AiAccess = 'read' | 'approve'
export interface AiSettings {
  enabled: boolean
  access: Record<string, AiAccess>
  /** What AI tools may not see on a connection, by its id. */
  hidden?: Record<string, Hidden>
  limits?: AiLimits
  rules?: AiRule[]
}
/** What one AI tool may do, on top of what counts for all of them. */
export interface AiRule {
  /** The name that the tool gives itself, or `*` for every tool without a rule. */
  tool: string
  blocked?: true
  /** The only connections it sees, by id. Without this, all that are shared. */
  connections?: string[]
  readOnly?: true
  /** The most rows that one approved change may reach. */
  changes?: number
  /** The most rows in one answer. */
  rows?: number
  hidden: Hidden
  /** Times of the day, such as 18:00. */
  from?: string
  until?: string
}
export interface AiLimits {
  /** The most rows that one answer holds. */
  rows: number
  /** The longest that one query may take. */
  seconds: number
  /** Tools that are turned off, by name. */
  off: string[]
}
/** Names of tables, and of columns in any table. */
export interface Hidden {
  tables: string[]
  columns: string[]
  /** Covers what looks like personal data in the rows that AI tools read. */
  cover?: true
}
export interface AiStatus extends AiSettings {
  /** Tools that may make small changes without a question for now. */
  trusts: Trust[]
  /** The command that an AI tool runs to reach this app. */
  command: string
  args: string[]
  clients: string[]
  /** macOS is running the app from a temporary place, so the command would stop working. */
  temporaryLocation: boolean
  error?: string
}
/** An AI tool whose settings the app can change. */
export type AiClientId = 'claude-desktop' | 'cursor'
export interface AiClient {
  id: AiClientId
  file: string
  /** Outdated means that it would start another copy of the app. */
  state: 'missing' | 'none' | 'added' | 'outdated'
}
/** Something that a server said while the app was listening. */
export interface LiveMessage { at: number; channel: string; text: string }
/** What came in since the last one of these. `ready` is sent once, when the server listens. */
export interface LiveBatch { id: string; ready?: true; messages: LiveMessage[]; /** Too many came at once to show them all. */ missed: number }
export const canListen = (engine: Engine): boolean => engine === 'redis' || engine === 'postgres' || engine === 'mongodb' || engine === 'kafka'

export interface Affected {
  verb: 'UPDATE' | 'DELETE'
  rows: string
  columns: string[]
  sample: Cell[][]
  /** What an UPDATE makes of the sample, when that can be told before it runs. `columns` are the places of the values it sets. */
  after?: { columns: number[]; rows: Cell[][] }
}
/** An AI tool is waiting for a person to allow a change. */
export interface ApprovalRequest {
  id: string
  client: string
  connectionId: string
  connectionName: string
  environment: Environment
  database: string
  sql: string
  reason: string
  /** The rows that the statement would change now, when that can be told before it runs. */
  affects?: Affected
  dangers: string[]
  /** Several statements that are saved together or not at all. `sql` holds them all. */
  parts?: { sql: string; affects?: Affected }[]
  /** Whether the person may let the next small changes through as well, for a while. */
  canTrust: boolean
}
/** What an AI tool may change without a question until `until`. */
export interface Trust {
  id: string
  client: string
  connectionId: string
  connectionName: string
  until: number
}
/** How long a person can let changes through, in minutes. */
export const TRUST_MINUTES = 15
/** A change of more rows than this is always asked about. */
export const TRUST_ROWS = 100

/** Languages of the interface. What nobody has translated yet stays in English. */
export const LANGUAGES = { en: 'English', de: 'Deutsch', es: 'Español', fr: 'Français', hi: 'हिन्दी', pt: 'Português (Brasil)', zh: '简体中文' } as const

/** The colours of buttons, marks and what is chosen. */
export const COLORS = { teal: 'Teal', blue: 'Blue', violet: 'Violet', rose: 'Rose', amber: 'Amber', gray: 'Gray' } as const

export interface Settings {
  language: keyof typeof LANGUAGES
  theme: 'system' | 'light' | 'dark'
  color: keyof typeof COLORS
  maxRows: number
  pageSize: number
  fontSize: number
  /** Shows long lines of a query on several rows. */
  wrapLines: boolean
  /** Fits more rows on the screen. */
  compactRows: boolean
  /** Asks npm once a day whether there is a newer version. */
  checkUpdates: boolean
  /** Closing the window leaves the app in the menu bar or the tray, for schedules and for AI tools. */
  keepRunning: boolean
  /** Remembers the rows that an UPDATE or DELETE in a query tab changes, so that they can be put back. */
  keepUndo: boolean
  /** Marks table and column names in a query that the database does not have. */
  checkNames: boolean
  /** Covers names, email addresses and other personal data in every result. */
  veil: boolean
  /** Columns that a person marked, by their names in small letters. */
  personal: { hide: string[]; show: string[] }
  /** Makes the stand-ins for personal data on this computer different from those on any other. */
  personalKey: string
  /** The keys of Vim, in every place where queries are written. */
  vim: boolean
  /** Keyboard shortcuts that are not the usual ones. */
  keys: CustomKeys
}

export interface SavedTab {
  id: string
  title: string
  sql: string
  connectionId: string | null
  filePath: string | null
  /** Tabs that an older version saved have neither of these. */
  database?: string
  whole?: true
  /** Set for a tab that shows a table rather than a query. */
  table?: { schema: string; name: string; filters: ColumnFilter[] }
  /** Set to its id for a tab that shows a dashboard. */
  dashboard?: string
  /** Set to its id for a tab that shows a notebook. */
  notebook?: string
  active?: true
  /** It stays at the right, next to the others. */
  beside?: true
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: DbErrorInfo }

export function isClipped(cell: Cell | undefined): cell is ClippedCell {
  return typeof cell === 'object' && cell !== null
}

/** One connection to the server, as the server reports it. */
export interface ServerProcess {
  id: string
  user: string
  from: string
  database: string
  /** The program, when it gives a name. */
  app: string
  state: 'running' | 'transaction' | 'idle'
  detail: string
  /** How long it has been in this state. */
  seconds: number
  /** The running query, or the last one if the server remembers it. */
  sql: string
  blockedBy: string[]
}

/** One thing that an AI tool did, with what it got to see and what it changed. */
export interface AiStep extends HistoryEntry {
  /** The first rows of its answer. Known only until the app closes. */
  seen?: { columns: string[]; rows: Cell[][] }
  changed?: RehearsedTable[]
}

/** One row that a rehearsed change reaches. Values are in the order of the columns of its table. */
export interface RehearsedRow {
  kind: 'changed' | 'added' | 'removed'
  before: (string | null)[] | null
  after: (string | null)[] | null
}
export interface RehearsedTable {
  schema: string
  name: string
  columns: string[]
  changed: number
  added: number
  removed: number
  /** The first of them. */
  rows: RehearsedRow[]
  /** It changes along with another table. */
  why?: 'cascade' | 'trigger'
  /** Why its rows are not shown. */
  gap?: string
}
/** What a change did inside a transaction that was taken back. */
export interface Rehearsal {
  /** Names it when it is made for real. */
  token: string
  ms: number
  statements: number
  tables: RehearsedTable[]
  notes: string[]
  /** It was made for real just now, and did the same. */
  applied?: true
  /** How many rows the statements changed then. */
  rows?: number
  /** It would do something else by now, so nothing was saved. */
  differs?: true
  canUndo?: true
}

/** A statement that a server has run, with all its runs added up. Values may be left out as ? or $1. */
export interface SlowQuery {
  sql: string
  database: string
  user: string
  calls: number
  /** Milliseconds of all runs together. */
  ms: number
  longest: number | null
  /** Rows, or pages of memory where the server does not count rows. */
  read: number
  readsPages: boolean
  given: number
  /** It ran without any index. */
  noIndex?: true
}
/** Services that charge for each query, and tell what it was. */
export const chargesByQuery = (engine: Engine | undefined): boolean => engine === 'bigquery' || engine === 'snowflake'
export interface CostlyQuery { sql: string; user: string; amount: number; runs: number }
export interface Costs {
  /** Bytes that BigQuery charged for, or credits of Snowflake. */
  unit: 'bytes' | 'credits'
  days: { day: string; amount: number }[]
  people: { name: string; amount: number; runs: number }[]
  /** Warehouses, where there are any. */
  places: { name: string; amount: number }[]
  queries: CostlyQuery[]
  total: number
  /** Only the queries of the person who asks, because the others may not be seen. */
  own?: true
  missing?: { message: string; sql?: string }
}
/** Servers that add up how long every statement took. */
export const countsQueries = (engine: Engine | undefined): boolean => engine !== undefined && ['mysql', 'postgres', 'mssql', 'oracle', 'clickhouse'].includes(engine)
export interface SlowQueries {
  queries: SlowQuery[]
  /** Milliseconds of every statement, also of those that are not listed. */
  total?: number
  since?: string
  /** Why the server cannot tell, and what turns it on. */
  missing?: { message: string; sql?: string }
}

export interface FindRequest {
  text: string
  /** The whole value has to be the same, which lets the server use an index. */
  exact: boolean
}
/** One column of a table in which a value was found. */
export interface Found {
  column: string
  /** Rows seen, up to FIND_LIMIT for the whole table. */
  rows: number
  more: boolean
  samples: string[]
}
export const FIND_LIMIT = 200

/** Some rows of a table, with those that they belong to. */
export interface Subset {
  table: string
  /** The newest this many, by their key. */
  count: number
  /** A condition in SQL. */
  where?: string
  /** Takes the rows along that point at the picked ones, such as the items of an order. */
  children: boolean
}
export interface SubsetReport { tables: { name: string; rows: number; /** Found by the name of a column, not by a foreign key. */ guessed?: true }[] }
export interface CopyRequest {
  jobId: string
  tables: string[]
  target: { connectionId: string; database: string; schema: string }
  /** What to do with a table that is already there. */
  existing: 'skip' | 'add'
  /** Leaves the new tables empty. */
  structureOnly: boolean
  /** Puts made-up values in place of personal ones. */
  personal?: true
  /** Takes a small piece in place of whole tables. `tables` is not used then. */
  subset?: Subset
  /** Makes the views as well, after the tables. */
  views?: true
  /** Counts the rows and adds up the numbers on both sides afterwards. */
  check?: true
  /** Changes nothing, and only says what would be made and what cannot be carried over. */
  plan?: true
}
/** Servers where a whole database can be copied into a new one. */
export const canBranch = (engine: Engine): boolean => engine === 'mysql' || engine === 'postgres' || engine === 'mssql'
export const BRANCH_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/
export interface Branched {
  database: string
  origin: string
  ms: number
}
/** A copy of a database to try changes on, which Storelight made and may delete again. */
export interface Branch {
  connectionId: string
  database: string
  /** The database it was copied from. */
  origin: string
  at: number
}
/** What a trial restore of a backup found. */
export interface BackupTested {
  /** The database that was made for the trial, and deleted again. */
  trial: string
  tables: number
  views: number
  rows: number
  ms: number
  /** Tables whose number of rows in the backup is not the number in the database now. `now` is null when the database has no such table. */
  differs: { table: string; backup: number; now: number | null }[]
  /** Tables of the database now that the backup does not have. */
  missing: string[]
  /** Set when the trial database could not be deleted, with the reason. */
  left?: string
}

export interface CopyResult {
  table: string
  kind?: 'view'
  status: 'copied' | 'skipped' | 'failed'
  rows: number
  created: boolean
  /** What could not be carried over. */
  notes: string[]
  error?: string
  /** Columns whose type has another name there, such as `price: decimal(20,4) to numeric(20,4)`. Only for a plan. */
  types?: string[]
  /** What a comparison of both sides found: nothing when they are the same. */
  differs?: string[]
  /** The statement of a view that the other database did not take. */
  sql?: string
}

/** The table behind a query result, when its rows can be edited, or why they cannot. */
export type ResultSource =
  /** For each column of the result, the table column that it shows. */
  | { detail: TableDetail; columns: (string | null)[] }
  | { why: string }

/** What became of the files that were opened to be queried. */
export interface OpenedFiles {
  /** The connection to the database that was made for them. */
  profile: ProfileSummary
  tables: { name: string; rows: number }[]
  problems: { file: string; message: string }[]
}
