import { KafkaSession } from './kafka'
import { cosmosCell, cosmosColumn, cosmosKind } from '../shared/cosmos'
import { cellText, dynamoColumn, dynamoKind, joinTypes } from '../shared/dynamo'
import { createServer, type AddressInfo, type Server } from 'node:net'
import { PassThrough, type Duplex, type Readable, type Writable } from 'node:stream'
import { columnSummarySql, readColumnSummary, type ColumnSummary } from '../shared/columnSummary'
import { browseSql, changeSql, chunkRows, countSql, findSql, insertSql, rowValues, type SqlEngine } from '../shared/rows'
import { undoableSql, type AffectedSql, type InsertedSql } from '../shared/affected'
import type { SchemaShape } from '../shared/compare'
import { singleTable } from '../shared/routines'
import { restoreObjection, ScriptReader } from '../shared/script'
import { isHashTable, redisColumns, redisWord } from '../shared/redis'
import { judge, literal, quoteIdent, readOnlyObjection, aiReadObjection, splitStatements } from '../shared/sql'
import type { BackupTested, Branched,
  BrowsePage, BrowseRequest, Cell, ConnectionProfile, Engine, FindRequest, Found, ResultColumn, ResultSet, ResultSource, RowChange, RunReport, Secrets, ServerInfo, ServerProcess, SlowQueries, Costs, StatementOutcome, TableColumn, TableDetail,
} from '../shared/types'
import { elasticColumn, jsonText } from '../shared/elastic'
import { BRANCH_NAME, canBranch, FIND_LIMIT, hasSchemas, hasTransactions, isClipped, isRelational, isSql, isStateless, rowNoun } from '../shared/types'
import { MAX_UNDO, Undo } from './undo'
import { backupMysql, type BackupSink } from './backup'
import { backupMssql } from './backupMssql'
import { backupOracle } from './backupOracle'
import { clip, emptyResult, type DbSession, type OpenOptions, type StreamSink } from './driver'
import { listProcesses, stopProcess } from './activity'
import type { SlowReport } from '../shared/whySlow'
import { whySlow } from './whySlow'
import type { Look } from '../shared/health'
import { lookAt } from './health'
import { slowestQueries } from './slowest'
import { costs } from './costs'
import { bigqueryOptions } from '../shared/bigquery'
import { rehearse, REHEARSAL_MS, type Rehearsed } from './rehearse'
import { cosmosAt, cosmosColumns, CosmosSession } from './cosmos'
import { columnsFor, dynamoServer, DynamoSession } from './dynamo'
import { DuckdbSession, duckdbOrigins } from './duckdb'
import { CassandraSession } from './cassandra'
import { couchColumns, CouchSession } from './couch'
import { qdrantColumns, QdrantSession } from './qdrant'
import { fireColumns, fireRow, FirestoreSession } from './firestore'
import { Neo4jSession } from './neo4j'
import { cypherSource } from '../shared/cypher'
import { InfluxSession } from './influx'
import { columnsIn, ElasticSession } from './elastic'
import { DbError, PartlySaved, toErrorInfo, whyNotConnected } from './errors'
import { BigquerySession } from './bigquery'
import { SnowflakeSession } from './snowflake'
import { AthenaSession } from './athena'
import { DatabricksSession } from './databricks'
import { Db2Session } from './db2'
import { HanaSession } from './hana'
import { RedshiftSession } from './redshift'
import { SpannerSession } from './spanner'
import { TrinoSession } from './trino'
import { ClickhouseSession } from './clickhouse'
import { backupClickhouse, clickhouseShape } from './clickhouseWhole'
import { MongoSession, mongoColumn } from './mongo'
import { backupMongo, mongoShape, restoreMongo } from './mongoWhole'
import { RedisSession } from './redis'
import { cellOf, gatherFields, mainType, namesOf, rowOf } from './mongoValues'
import { MssqlSession } from './mssql'
import { MysqlSession } from './mysql'
import { pgBackup, pgRestore, type PgJob } from './pgTools'
import { OracleSession } from './oracle'
import { plainColumns, schemaRead } from '../shared/oracle'
import { PostgresSession } from './postgres'
import { readShape } from './shape'
import { SqliteSession } from './sqlite'
import { backupRemote } from './backupRemote'
import { athenaOf } from '../shared/athena'
import { remoteOf } from '../shared/remoteSqlite'
import { asSocket, SshTunnel } from './tunnel'
import { Before } from './before'
import { dialThrough } from './proxy'
import { awsProfileKeys, rdsRegion, rdsToken } from './aws'

interface Slot {
  session: DbSession | null
  database: string
  /** Serialises work on the slot. */
  tail: Promise<unknown>
  /** The connection dropped while a transaction was open. */
  lostTransaction: boolean
  /** The person pressed Stop during the work that is going on. */
  stopped: boolean
  /** A statement changed when the server saves, so the app cannot add a transaction of its own. */
  ownSaving: boolean
  /** How much work uses the slot or waits for it. */
  busy: number
  /** When the last work ended. */
  usedAt: number
  /** The person set something that lives as long as the connection, such as a variable or a temporary table. */
  keeps: boolean
  /** Gives the connection back when it was not used for a while. */
  idle: NodeJS.Timeout | null
}

/** A MySQL connection that nobody used for this long is given back, because servers often allow a user only a few. */
export const IDLE_MS = 2 * 60_000
/** How long to wait for other work on the same server to end, when it allows no further connection. */
const ROOM_MS = 5000
/** All that have MySQL connections open: the tabs, MCP, the watch over a server and jobs. They share what the server allows. */
const sharing = new Set<Workspace>()

/** Changes that put the rows of one table back. */
export interface RowsBack { detail: TableDetail; changes: RowChange[] }

export interface RunOptions {
  database: string
  maxRows: number
  manualCommit: boolean
  /** A statement that fails does not stop the ones after it, unless the connection or an open transaction is lost with it. */
  goOn?: boolean
  /** Called before each statement. */
  onStatement?: (index: number, total: number) => void
  /** Finds the table of an UPDATE or DELETE whose rows should be remembered. */
  undoIn?: (names: string[]) => Promise<TableDetail | null>
}

/** An UPDATE or DELETE of more rows than this cannot be undone. */
export const UNDO_ROWS = 1000
const UNDO_LOOK_MS = 2000
/** A longer script is not slowed down by looking at the rows of each statement. */
const MOST_WITH_UNDO = 10

/** The part of a long value that surrounds what was searched for. */
function around(value: string, text: string): string {
  const at = value.toLowerCase().indexOf(text.toLowerCase())
  if (value.length <= 120) return value
  const from = Math.max(0, at - 40)
  return `${from ? '…' : ''}${value.slice(from, from + 120)}${from + 120 < value.length ? '…' : ''}`
}

/**
 * Everything one saved connection has open: the SSH tunnel, a session for reading
 * the catalog, and a separate session for each tab, so that a transaction or a slow
 * query in one tab never affects another.
 */
/** ClickHouse stores each insert as a file of its own, so a few large ones are far better than many small ones. */
async function* together(batches: AsyncIterable<(string | null)[][]>): AsyncGenerator<(string | null)[][]> {
  let held: (string | null)[][] = []
  let size = 0
  for await (const rows of batches) {
    for (const row of rows) { held.push(row); for (const v of row) size += v?.length ?? 4 }
    if (held.length >= 50_000 || size >= 20_000_000) { yield held; held = []; size = 0 }
  }
  if (held.length) yield held
}

/** Whether a statement is one that a transaction should be opened for. */
function needsTransaction(sql: string, engine: Engine): boolean {
  if (engine === 'oracle') return !/^\s*(?:begin\s*$|start\b|commit|rollback|set\s+transaction|alter\s+session|explain)/i.test(sql)
  if (engine !== 'mssql') return !/^\s*(?:begin|start|commit|rollback|end|abort|set|use|pragma|vacuum|attach|detach)\b/i.test(sql)
  // A block starts with BEGIN too, and more statements can follow a SET without a semicolon.
  return !/^\s*(?:begin\s+(?:distributed\s+)?tran|commit|rollback|use)/i.test(sql) && !(/^\s*set\b/i.test(sql) && judge(sql, engine).effect === 'session')
}

/** Whether a MySQL connection is the same after this statement as before it, so that a new one can take its place. */
export function leavesNothing(sql: string): boolean {
  return /^(?:SELECT|WITH|TABLE|VALUES|SHOW|DESC|DESCRIBE|EXPLAIN|UPDATE|DELETE)$/.test(judge(sql, 'mysql').verb) && !/@|_lock\w*\s*\(|\binto\b|sql_calc_found_rows|last_insert_id/i.test(sql)
}

export class Workspace {
  private readonly slots = new Map<string, Slot>()
  private tunnel: Promise<SshTunnel> | null = null
  private closed = false
  private before: { command: Before; ready: Promise<string | undefined>; at: number } | null = null
  /** The fields of MongoDB collections, DynamoDB tables, Elasticsearch indices and Redis hashes that have been seen, so that a column keeps its place and type while the connection is open. */
  private readonly fields = new Map<string, TableColumn[]>()

  /** SQLite that is asked over the web, and not a file. */
  private get remote(): boolean { return this.profile.engine === 'sqlite' && remoteOf(this.profile.file) !== null }

  constructor(
    readonly profile: ConnectionProfile,
    private readonly secrets: Secrets,
  ) {}

  private async dial(to?: { host: string; port: number }): Promise<Duplex> {
    const { ssh, proxy, connectTimeoutMs, engine } = this.profile
    const { host, port } = to ?? (engine === 'dynamo' ? dynamoServer(this.profile) : this.profile)
    const goal = { ...this.profile, host, port }
    const through = (host: string, port: number): Promise<Duplex> => dialThrough(proxy!, this.secrets.proxyPassword ?? '', host, port, connectTimeoutMs)
    if (!ssh.enabled) return asSocket(await through(host, port))
    const current = await this.tunnel?.catch(() => null)
    if (!current?.alive) this.tunnel = proxy ? through(ssh.host, ssh.port).then((socket) => SshTunnel.open(goal, this.secrets, socket)) : SshTunnel.open(goal, this.secrets)
    return (await this.tunnel!).dial(goal)
  }
  /** Whether the server is reached in another way than straight. */
  private get around(): boolean {
    return this.profile.ssh.enabled || this.profile.proxy !== undefined
  }

  /** Runs the command of this connection once for all its sessions, and again when it failed or a tunnel ended. */
  private runBefore(): Promise<string | undefined> {
    const { before, host, port, ssh } = this.profile
    if (!before) return Promise.resolve(undefined)
    if (!this.before || this.before.command.gone) {
      const command = new Before(before, ssh.enabled ? ssh : { host, port })
      const made = { command, ready: command.run(), at: Date.now() }
      this.before = made
      made.ready.catch(() => { if (this.before === made) this.before = null })
    }
    return this.before.ready
  }

  /** The profile and the secrets to sign in with. AWS wants neither a saved password nor a connection that others can read. */
  private async signIn(): Promise<{ profile: ConnectionProfile; secrets: Secrets }> {
    const { profile } = this
    const password = await this.runBefore()
    const secrets = password === undefined ? this.secrets : { ...this.secrets, password }
    if (!profile.aws) return { profile, secrets }
    const region = profile.aws.region || rdsRegion(profile.host)
    if (!region) throw new DbError('The region cannot be told from this host. Enter it below the AWS profile, such as ap-south-1.', { code: 'NO_REGION' })
    const keys = await awsProfileKeys(profile.aws.profile || 'default')
    const { host, port, user, tls } = profile
    return {
      profile: { ...profile, tls: { ...tls, mode: tls.mode === 'verify' ? 'verify' : 'require' } },
      // Made anew each time, because a session can connect again long after it was opened.
      secrets: { ...secrets, get password() { return rdsToken(keys, { host, port, user, region }) } },
    }
  }

  private async open(database: string): Promise<DbSession> {
    const options: OpenOptions = { ...(await this.signIn()), database }
    if (this.around) options.dial = (to) => this.dial(to)
    if (this.profile.engine === 'mysql') options.makeRoom = (since) => this.makeRoom(since)
    const session = { mysql: MysqlSession, postgres: PostgresSession, sqlite: SqliteSession, mssql: MssqlSession, mongodb: MongoSession, redis: RedisSession, clickhouse: ClickhouseSession, duckdb: DuckdbSession, elastic: ElasticSession, cassandra: CassandraSession, dynamo: DynamoSession, cosmos: CosmosSession, oracle: OracleSession, bigquery: BigquerySession, snowflake: SnowflakeSession, trino: athenaOf(this.profile) ? AthenaSession : TrinoSession, influx: InfluxSession, couch: CouchSession, qdrant: QdrantSession, kafka: KafkaSession, neo4j: Neo4jSession, firestore: FirestoreSession, spanner: SpannerSession, redshift: RedshiftSession, databricks: DatabricksSession, hana: HanaSession, db2: Db2Session }[this.profile.engine]
    const opened: DbSession = await session.open(options).catch(async (error: unknown) => {
      // Such passwords may be good for a few minutes only, so an older one is asked for anew.
      if (this.profile.before?.use !== 'password' || !this.before || Date.now() - this.before.at < 60_000) throw error
      this.before = null
      return session.open({ ...options, ...(await this.signIn()) })
    }).catch((error: unknown) => { throw whyNotConnected(error, this.profile.engine, this.profile.port) })
    try {
      await this.prepare(opened)
      return opened
    } catch (error) {
      await opened.close()
      throw error
    }
  }

  private async prepare(session: DbSession): Promise<void> {
    const { startSql, engine, readOnly } = this.profile
    if (!startSql) return
    for (const { sql } of splitStatements(startSql, engine)) {
      const objection = readOnly ? readOnlyObjection(sql, engine) : null
      try {
        if (objection) throw new DbError(objection)
        await session.execute(sql, { maxRows: 1 })
      } catch (error) {
        const { position: _position, message, ...info } = toErrorInfo(error)
        throw new DbError(`The start-up SQL of this connection failed. ${message}`, { ...info, code: 'START_SQL', detail: sql.slice(0, 300) })
      }
    }
  }

  private slot(key: string): Slot {
    let slot = this.slots.get(key)
    if (!slot) {
      slot = { session: null, database: '', tail: Promise.resolve(), lostTransaction: false, stopped: false, ownSaving: false, busy: 0, usedAt: 0, keeps: false, idle: null }
      this.slots.set(key, slot)
    }
    return slot
  }

  /** Whether the connection of a slot can be closed without anyone noticing. The next work opens a new one. */
  private spare(slot: Slot): boolean {
    return slot.busy === 0 && !slot.keeps && !slot.ownSaving && !slot.lostTransaction && slot.session?.alive === true && !slot.session.inTransaction
  }

  private async giveBack(slot: Slot): Promise<void> {
    const { session } = slot
    // First, so that work that starts now opens a new one.
    slot.session = null
    await session?.close()
  }

  private rest(slot: Slot): void {
    slot.usedAt = Date.now()
    if (this.profile.engine !== 'mysql' || !this.spare(slot)) return
    slot.idle = setTimeout(() => { if (this.spare(slot)) void this.giveBack(slot).catch(() => {}) }, IDLE_MS)
    slot.idle.unref()
  }

  private sameServer(other: Workspace): boolean {
    const place = ({ host, port, user, ssh }: ConnectionProfile): string => JSON.stringify([host.toLowerCase(), port, user, ssh.enabled ? [ssh.host, ssh.port] : null])
    return place(other.profile) === place(this.profile)
  }

  /**
   * The server allows no further connection, so the one that was idle for the longest is closed.
   * When all are busy, it waits a moment, unless `since` is null. False means that there is no use in trying again.
   */
  private async makeRoom(since: number | null): Promise<boolean> {
    const all = [...sharing].filter((w) => this.sameServer(w)).flatMap((w) => [...w.slots.values()].map((slot) => ({ w, slot })))
    const [oldest] = all.filter(({ w, slot }) => w.spare(slot)).sort((a, b) => a.slot.usedAt - b.slot.usedAt)
    if (oldest) {
      await oldest.w.giveBack(oldest.slot)
      // The server counts a connection for a moment after it ended.
      await new Promise((done) => setTimeout(done, 50))
      return true
    }
    if (since === null || Date.now() - since > ROOM_MS || !all.some(({ slot }) => slot.busy > 0 && slot.session)) return false
    await new Promise((done) => setTimeout(done, 200))
    return !this.closed
  }

  /** Runs `work` with the slot's session, connecting or reconnecting when needed. */
  private use<T>(key: string, database: string, work: (session: DbSession, slot: Slot) => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new DbError('This connection is closed.', { code: 'CLOSED' }))
    const slot = this.slot(key)
    slot.busy++
    if (slot.idle) clearTimeout(slot.idle)
    const job = slot.tail.then(async () => {
      if (this.closed || this.slots.get(key) !== slot) throw new DbError('This connection is closed.', { code: 'CLOSED' })
      let session = slot.session
      if (session && !session.alive) {
        const lost = slot.lostTransaction || session.inTransaction
        slot.session = session = null
        slot.lostTransaction = false
        slot.keeps = false
        if (lost) {
          throw new DbError('The connection dropped and the open transaction was rolled back by the server. Run your changes again.', {
            code: 'TRANSACTION_LOST',
          })
        }
      }
      const wanted = database || this.profile.database
      if (session && wanted && slot.database !== wanted) {
        if (!hasSchemas(this.profile.engine)) await session.useDatabase(wanted)
        else {
          if (session.inTransaction) throw new DbError('Commit or roll back before you change database.')
          await session.close()
          slot.session = session = null
        }
        slot.database = wanted
      }
      if (!session) {
        session = await this.open(wanted)
        if (this.closed || this.slots.get(key) !== slot) {
          await session.close()
          throw new DbError('This connection is closed.', { code: 'CLOSED' })
        }
        slot.session = session
        slot.database = wanted
        if (this.profile.engine === 'mysql') sharing.add(this)
      }
      slot.stopped = false
      return work(session, slot)
    }).finally(() => {
      slot.busy--
      if (this.slots.get(key) === slot) this.rest(slot)
    })
    slot.tail = job.catch(() => {})
    return job
  }

  connect(): Promise<ServerInfo> {
    return this.info('')
  }

  info(database: string): Promise<ServerInfo> {
    return this.catalog(database, (s) => s.serverInfo())
  }

  catalog<T>(database: string, work: (session: DbSession) => Promise<T>): Promise<T> {
    const apart = hasSchemas(this.profile.engine)
    return this.use(apart ? `catalog:${database}` : 'catalog', apart ? database : '', work)
  }

  async describe(database: string, schema: string, table: string): Promise<TableDetail> {
    const detail = await this.catalog(database, (s) => s.describeTable(schema, table))
    if (this.profile.engine === 'redis') return this.withKnownFields(detail)
    if (this.profile.engine === 'dynamo' || this.profile.engine === 'cosmos') return this.withKnownColumns(detail)
    if (this.profile.engine !== 'mongodb' && this.profile.engine !== 'elastic' && this.profile.engine !== 'couch' && this.profile.engine !== 'qdrant' && this.profile.engine !== 'firestore') return detail
    const place = JSON.stringify([schema, table])
    const now = new Map(detail.columns.map((c) => [c.name, c]))
    const known = (this.fields.get(place) ?? []).map((c) => (now.has(c.name) ? { ...now.get(c.name)!, ...(c.type === 'null' ? {} : { type: c.type, kind: c.kind }) } : c))
    const columns = [...known, ...detail.columns.filter((c) => !known.some((k) => k.name === c.name))]
    this.fields.set(place, columns)
    return { ...detail, columns }
  }

  /** What a column was seen to hold counts as much as what the sample of the table shows now. */
  private withKnownColumns(detail: TableDetail): TableDetail {
    const place = JSON.stringify([detail.schema, detail.name])
    const now = new Map(detail.columns.map((c) => [c.name, c]))
    const known = (this.fields.get(place) ?? []).map((c): TableColumn => {
      const other = now.get(c.name)
      now.delete(c.name)
      const type = other ? joinTypes(c.type, other.type) : c.type
      return { ...(other ?? c), type, kind: (this.profile.engine === 'cosmos' ? cosmosKind : dynamoKind)(type) }
    })
    const all = [...known, ...now.values()]
    // What the server of Cosmos DB adds to each item stays at the end.
    const columns = this.profile.engine === 'cosmos' ? [...all.filter((c) => !/^_(?:ts|etag)$/.test(c.name)), ...all.filter((c) => /^_(?:ts|etag)$/.test(c.name))] : all
    this.fields.set(place, columns)
    return { ...detail, columns }
  }

  private async browseItems(key: string, database: string, request: BrowseRequest, detail: TableDetail): Promise<BrowsePage> {
    const sql = browseSql(request, detail, 'dynamo')
    const { items, hasMore, durationMs } = await this.use(key, database, (session) => (session as DynamoSession).browse(sql, request.offset, request.limit))
    const { columns } = this.withKnownColumns({ ...detail, columns: columnsFor(items, []).map((c) => detail.columns.find((d) => d.name === c.name && d.type === c.type) ?? dynamoColumn(c.name, c.type, detail.columns.find((d) => d.name === c.name) ? { ...detail.columns.find((d) => d.name === c.name)!, type: c.type, kind: c.kind } : { comment: 'In few items' })) })
    return { result: { ...emptyResult(sql), columns: columns.map(({ name, type, kind }) => ({ name, type, kind })), rows: items.map((item) => columns.map((c) => clip(cellText(item[c.name], c.type)))), durationMs }, hasMore, sql }
  }

  /** The same for Cosmos DB, which knows OFFSET. */
  private async browseCosmosItems(key: string, database: string, request: BrowseRequest, detail: TableDetail): Promise<BrowsePage> {
    const { items, durationMs } = await this.use(key, database, (session) => (session as CosmosSession).items(browseSql({ ...request, limit: request.limit + 1 }, detail, 'cosmos')))
    const hasMore = items.length > request.limit
    items.length = Math.min(items.length, request.limit)
    const { columns } = this.withKnownColumns({ ...detail, columns: cosmosColumns(items).map(({ name, type }) => { const known = detail.columns.find((c) => c.name === name); return cosmosColumn(name, type, known ? { ...known, type, kind: cosmosKind(type) } : { comment: 'In few items' }) }) })
    return { result: { ...emptyResult(''), columns: columns.map(({ name, type, kind }) => ({ name, type, kind })), rows: items.map((item) => columns.map((c) => clip(cosmosCell(cosmosAt(item, c.name), c.type)))), durationMs }, hasMore, sql: browseSql(request, detail, 'cosmos') }
  }

  /** Which hash fields a page shows depends on its keys, so a field that was seen keeps its column. */
  private withKnownFields(detail: TableDetail): TableDetail {
    const place = JSON.stringify([detail.schema, detail.name])
    const known = this.fields.get(place)
    // Once a group turned out to hold different things, it stays shown that way.
    const columns = !known ? detail.columns : isHashTable({ columns: known }) && isHashTable(detail) ? [...known, ...detail.columns.filter((c) => !known.some((k) => k.name === c.name))] : redisColumns(null)
    this.fields.set(place, columns)
    return { ...detail, columns }
  }

  private async browseKeys(key: string, database: string, request: BrowseRequest, detail: TableDetail): Promise<BrowsePage> {
    const { columns, rows, hasMore, durationMs, note } = await this.use(key, database, (session) => (session as RedisSession).browseKeys(request, detail))
    this.fields.set(JSON.stringify([detail.schema, detail.name]), columns)
    const sql = `SCAN 0 MATCH ${redisWord(request.rawWhere.trim() || request.table)}`
    return { result: { ...emptyResult(sql), columns: columns.map(({ name, type, kind }) => ({ name, type, kind })), rows, durationMs }, hasMore, sql, ...(note ? { note } : {}) }
  }

  /** One page of documents, in the columns of the collection. A field that was not seen before becomes a new column. */
  private async browseDocuments(key: string, database: string, request: BrowseRequest, detail: TableDetail): Promise<BrowsePage> {
    const { documents, more, durationMs } = await this.use(key, database, (session) => (session as MongoSession).documents(browseSql({ ...request, limit: request.limit + 1 }, detail, 'mongodb'), request.limit + 1))
    const hasMore = more || documents.length > request.limit
    documents.length = Math.min(documents.length, request.limit)
    const fields = gatherFields(documents)
    const extra = namesOf(fields).filter((name) => !detail.columns.some((c) => c.name === name)).map((name) => mongoColumn(name, mainType(fields.get(name)!), 'In few documents'))
    const columns = [...detail.columns, ...extra]
    this.fields.set(JSON.stringify([detail.schema, detail.name]), columns)
    const sql = browseSql(request, detail, 'mongodb')
    return { result: { ...emptyResult(sql), columns: columns.map(({ name, type, kind }) => ({ name, type, kind })), rows: documents.map((d) => rowOf(d, columns)), durationMs }, hasMore, sql }
  }

  /** The same for Elasticsearch. A field that the index does not know is only in the documents. */
  private async browseHits(key: string, database: string, request: BrowseRequest, detail: TableDetail): Promise<BrowsePage> {
    const { hits, durationMs } = await this.use(key, database, (session) => (session as ElasticSession).documents(browseSql({ ...request, limit: request.limit + 1 }, detail, 'elastic')))
    const hasMore = hits.length > request.limit
    hits.length = Math.min(hits.length, request.limit)
    const extra = columnsIn(hits).filter((f) => !detail.columns.some((c) => c.name === f.name)).map((f) => elasticColumn(f.name, f.type, { comment: 'Not in the mapping, so it cannot be searched' }))
    const columns = [...detail.columns, ...extra]
    this.fields.set(JSON.stringify([detail.schema, detail.name]), columns)
    const sql = browseSql(request, detail, 'elastic')
    return { result: { ...emptyResult(sql), columns: columns.map(({ name, type, kind }) => ({ name, type, kind })), rows: hits.map((h) => columns.map((c) => clip(c.name === '_id' ? h.id : jsonText(h.fields[c.name])))), durationMs }, hasMore, sql }
  }

  private async browseCouch(key: string, database: string, request: BrowseRequest, detail: TableDetail): Promise<BrowsePage> {
    const { documents, durationMs } = await this.use(key, database, (session) => (session as CouchSession).documents(browseSql({ ...request, limit: request.limit + 1 }, detail, 'couch')))
    const hasMore = documents.length > request.limit
    documents.length = Math.min(documents.length, request.limit)
    const columns = couchColumns(documents, detail.columns)
    this.fields.set(JSON.stringify([detail.schema, detail.name]), columns)
    const sql = browseSql(request, detail, 'couch')
    return { result: { ...emptyResult(sql), columns: columns.map(({ name, type, kind }) => ({ name, type, kind })), rows: documents.map((d) => columns.map((c) => clip(jsonText(d[c.name])))), durationMs }, hasMore, sql }
  }

  private async browseQdrant(key: string, database: string, request: BrowseRequest, detail: TableDetail): Promise<BrowsePage> {
    const { rows, durationMs } = await this.use(key, database, (session) => (session as QdrantSession).points(browseSql({ ...request, limit: request.limit + 1 }, detail, 'qdrant'), request.offset))
    const hasMore = rows.length > request.limit
    rows.length = Math.min(rows.length, request.limit)
    const columns = qdrantColumns(rows, detail.columns)
    this.fields.set(JSON.stringify([detail.schema, detail.name]), columns)
    const sql = browseSql(request, detail, 'qdrant')
    return { result: { ...emptyResult(sql), columns: columns.map(({ name, type, kind }) => ({ name, type, kind })), rows: rows.map((r) => columns.map((c) => clip(jsonText(r[c.name])))), durationMs }, hasMore, sql }
  }

  private async browseFirestore(key: string, database: string, request: BrowseRequest, detail: TableDetail): Promise<BrowsePage> {
    const { documents, durationMs } = await this.use(key, database, (session) => (session as FirestoreSession).documents(browseSql({ ...request, limit: request.limit + 1 }, detail, 'firestore')))
    const hasMore = documents.length > request.limit
    documents.length = Math.min(documents.length, request.limit)
    const columns = fireColumns(documents, detail.columns)
    this.fields.set(JSON.stringify([detail.schema, detail.name]), columns)
    const sql = browseSql(request, detail, 'firestore')
    return { result: { ...emptyResult(sql), columns: columns.map(({ name, type, kind }) => ({ name, type, kind })), rows: documents.map((d) => fireRow(d, columns).map((v) => clip(v))), durationMs }, hasMore, sql }
  }

  run(key: string, script: string, options: RunOptions): Promise<RunReport> {
    const { engine, readOnly } = this.profile
    const statements = splitStatements(script, engine)
    if (readOnly) {
      // Checked up front, so a script never stops half way for this reason.
      for (const s of statements) {
        const objection = readOnlyObjection(s.sql, engine)
        if (objection) return Promise.reject(new DbError(objection, { code: 'READ_ONLY' }))
      }
    }
    return this.use(key, options.database, async (session, slot) => {
      const outcomes: StatementOutcome[] = []
      for (const [index, s] of statements.entries()) {
        options.onStatement?.(index, statements.length)
        const outcome: StatementOutcome = { sql: s.sql, start: s.start, results: [] }
        outcomes.push(outcome)
        const wasOpen = session.inTransaction
        if (engine === 'mysql' && !leavesNothing(s.sql)) slot.keeps = true
        try {
          if (options.manualCommit && hasTransactions(engine) && !wasOpen && needsTransaction(s.sql, engine)) {
            await session.execute('BEGIN', { maxRows: 0 })
          }
          if (/\b(?:autocommit|implicit_transactions)\b/i.test(s.sql)) slot.ownSaving = true
          const look = options.undoIn && !options.manualCommit && !readOnly && !session.inTransaction && !slot.ownSaving && statements.length <= MOST_WITH_UNDO ? undoableSql(s.sql, engine) : null
          const detail = look && (await options.undoIn!(look.table))
          const kept = detail ? await this.withUndo(session, slot, s.sql, look!, detail, UNDO_ROWS, options.maxRows) : null
          if (kept?.undo) outcome.undo = { schema: detail!.schema, table: detail!.name, changes: kept.undo }
          outcome.results = kept?.results ?? (await session.execute(s.sql, { maxRows: options.maxRows }))
          // Dropping the current database leaves the session in none, so it is chosen again next time.
          if ((engine === 'mysql' || engine === 'clickhouse' || engine === 'bigquery') && /^\s*drop\s+(?:database|schema)\b/i.test(s.sql)) slot.database = ''
          if (outcome.results.some((r) => r.cancelled)) break
        } catch (error) {
          outcome.error = toErrorInfo(error)
          if (!session.alive) {
            slot.session = null
            slot.lostTransaction = false
            if (wasOpen) outcome.error.hint = 'The open transaction was rolled back by the server.'
          }
          if (!options.goOn || !session.alive || session.inTransaction || wasOpen) break
        }
      }
      return {
        outcomes,
        skipped: statements.length - outcomes.length,
        inTransaction: session.alive && session.inTransaction,
      }
    })
  }

  /**
   * Runs one read inside a read-only transaction that is always rolled back, so that
   * not even a function called by a SELECT can change data or session settings.
   */
  readOnce(key: string, database: string, sql: string, maxRows: number, signal: AbortSignal): Promise<ResultSet> {
    return this.use(key, database, async (session) => {
      signal.throwIfAborted()
      const abort = (): void => void session.cancel()
      signal.addEventListener('abort', abort, { once: true })
      // Commands that change something were refused before this. MongoDB and Redis have no transaction that is only for reading, and ClickHouse, BigQuery and Snowflake are told with the query. SQLite over the web takes no such setting, and nothing that a SELECT calls can change data there.
      if (!isRelational(this.profile.engine) || this.remote) {
        try {
          const [result] = await session.execute(sql, { maxRows, readOnly: true })
          signal.throwIfAborted()
          return result!
        } finally {
          signal.removeEventListener('abort', abort)
        }
      }
      try {
        if (this.profile.engine === 'sqlite') await session.execute('PRAGMA query_only = 1', { maxRows: 0 })
        await session.execute(this.profile.engine === 'sqlite' || this.profile.engine === 'mssql' ? 'BEGIN' : 'START TRANSACTION READ ONLY', { maxRows: 0 })
        signal.throwIfAborted()
        // DuckDB would also read any file, even in a transaction that changes nothing.
        const results = await session.execute(sql, { maxRows, readOnly: this.profile.engine === 'duckdb' })
        signal.throwIfAborted()
        return results[0]!
      } finally {
        signal.removeEventListener('abort', abort)
        if (session.alive) await session.execute('ROLLBACK', { maxRows: 0 }).catch(() => session.close())
      }
    })
  }

  endTransaction(key: string, action: 'commit' | 'rollback'): Promise<void> {
    const slot = this.slots.get(key)
    if (!slot?.session) return Promise.resolve()
    return this.use(key, slot.database, async (session) => {
      if (action === 'commit' && session.transactionFailed) {
        await session.execute('ROLLBACK', { maxRows: 0 })
        throw new DbError('A statement in this transaction failed, so the server rolled everything back. Nothing was committed.', {
          code: 'TRANSACTION_FAILED',
        })
      }
      await session.execute(action === 'commit' ? 'COMMIT' : 'ROLLBACK', { maxRows: 0 })
    })
  }

  hasOpenTransaction(key?: string): boolean {
    const slots = key === undefined ? [...this.slots.values()] : [this.slots.get(key)]
    return slots.some((s) => s?.session?.alive && s.session.inTransaction)
  }

  async cancel(key: string): Promise<void> {
    const slot = this.slots.get(key)
    if (slot) slot.stopped = true
    await slot?.session?.cancel()
  }

  browse(key: string, database: string, request: BrowseRequest, detail: TableDetail): Promise<BrowsePage> {
    // One extra row shows whether there is another page.
    const { engine } = this.profile
    if (engine === 'redis') return this.browseKeys(key, database, request, detail)
    if (engine === 'firestore') return this.browseFirestore(key, database, request, detail)
    if (engine === 'qdrant') return this.browseQdrant(key, database, request, detail)
    if (engine === 'couch') return this.browseCouch(key, database, request, detail)
    if (engine === 'elastic') return this.browseHits(key, database, request, detail)
    if (engine === 'mongodb') return this.browseDocuments(key, database, request, detail)
    if (engine === 'dynamo') return this.browseItems(key, database, request, detail)
    if (engine === 'cosmos') return this.browseCosmosItems(key, database, request, detail)
    if (engine === 'cassandra') {
      const all = browseSql(request, detail, engine, false)
      return this.use(key, database, async (session) => ({ ...(await (session as CassandraSession).browse(all, request.offset, request.limit)), sql: browseSql(request, detail, engine) }))
    }
    if (engine === 'influx') {
      return this.use(key, database, async (session) => {
        const result = await (session as InfluxSession).points(browseSql({ ...request, limit: request.limit + 1 }, detail, engine), detail, request.limit + 1)
        const hasMore = result.rows.length > request.limit || result.truncated
        result.rows.length = Math.min(result.rows.length, request.limit)
        return { result, hasMore, sql: browseSql(request, detail, engine) }
      })
    }
    // A SELECT would be paid for by the size of the whole table, but its rows can be had for nothing.
    if (engine === 'bigquery' && detail.kind === 'table' && !request.filters.length && !request.rawWhere.trim() && !request.sort) {
      return this.use(key, database, async (session) => {
        const result = await (session as BigquerySession).rowsOf(detail.schema, detail.name, request.offset, request.limit + 1)
        const hasMore = result.rows.length > request.limit
        result.rows.length = Math.min(result.rows.length, request.limit)
        return { result, hasMore, sql: browseSql(request, detail, engine) }
      })
    }
    const sql = browseSql({ ...request, limit: request.limit + 1 }, detail, engine)
    return this.use(key, database, async (session) => {
      const [result] = await session.execute(sql, { maxRows: request.limit + 1 })
      const hasMore = result!.rows.length > request.limit || result!.truncated
      result!.rows.length = Math.min(result!.rows.length, request.limit)
      return { result: result!, hasMore, sql: browseSql(request, detail, engine) }
    })
  }

  count(key: string, database: string, request: BrowseRequest, detail: TableDetail): Promise<string> {
    if (this.profile.engine === 'redis') return this.use(key, database, (session) => (session as RedisSession).countKeys(request, detail))
    if (this.profile.engine === 'qdrant') return this.use(key, database, (session) => (session as QdrantSession).count(countSql(request, detail, 'qdrant')))
    if (this.profile.engine === 'couch') return this.use(key, database, (session) => (session as CouchSession).count(countSql(request, detail, 'couch')))
    if (this.profile.engine === 'influx') return this.use(key, database, (session) => (session as InfluxSession).count(countSql(request, detail, 'influx')))
    if (this.profile.engine === 'dynamo') return this.use(key, database, (session) => (session as DynamoSession).count(countSql(request, detail, 'dynamo')))
    return this.use(key, database, async (session) => {
      const [result] = await session.execute(countSql(request, detail, this.profile.engine), { maxRows: 1 })
      return String(result!.rows[0]![0])
    })
  }

  summarizeColumn(key: string, database: string, request: BrowseRequest, detail: TableDetail, name: string): Promise<ColumnSummary> {
    const [totals, top] = columnSummarySql(request, detail, name, this.profile.engine)
    const column = detail.columns.find((c) => c.name === name)!
    return this.use(key, database, async (session) => {
      const results = []
      for (const sql of [totals, top]) {
        const [result] = await session.execute(sql, { maxRows: 20 })
        if (result!.cancelled) throw new DbError('Stopped.', { code: 'CANCELLED' })
        results.push(result!)
      }
      return readColumnSummary(results[0]!, results[1]!, column, this.profile.engine)
    }).finally(() => this.closeSlot(key))
  }

  /** Finds the columns of a table that hold a value. */
  find(key: string, database: string, detail: TableDetail, request: FindRequest): Promise<Found[]> {
    if (this.profile.engine === 'redis' || this.profile.engine === 'cassandra' || this.profile.engine === 'influx') return Promise.resolve([])
    const search = request.text === '' ? null : findSql(detail, request, this.profile.engine)
    if (!search) return Promise.resolve([])
    if (this.profile.engine === 'mongodb' || this.profile.engine === 'elastic' || this.profile.engine === 'firestore' || this.profile.engine === 'qdrant') return this.findInDocuments(key, database, detail, request, search)
    return this.use(key, database, async (session) => {
      const [result] = await session.execute(search.sql, { maxRows: FIND_LIMIT + 1 })
      if (result!.cancelled) throw new DbError('Stopped.', { code: 'CANCELLED' })
      const more = result!.rows.length > FIND_LIMIT || result!.truncated
      const rows = result!.rows.slice(0, FIND_LIMIT)
      return search.columns.flatMap((column, i): Found[] => {
        const hits = rows.filter((r) => ['1', 'true'].includes(r[i * 2] as string)).map((r) => r[i * 2 + 1])
        if (!hits.length) return []
        const samples = [...new Set(hits.map((h) => (isClipped(h) ? h.preview : (h ?? ''))))].slice(0, 3).map((value) => around(value, request.text))
        return [{ column, rows: hits.length, more, samples }]
      })
    })
  }

  /** The server only says which documents match, so the fields that made them match are found here. */
  private async findInDocuments(key: string, database: string, detail: TableDetail, { text, exact }: FindRequest, search: { sql: string; columns: string[] }): Promise<Found[]> {
    /** A cell of each document that was found, by the name of its field and its type. */
    const documents = await this.use(key, database, async (session): Promise<((name: string, type: string) => Cell)[]> =>
      session instanceof ElasticSession
        ? (await session.documents(search.sql)).hits.map((h) => (name) => (name === '_id' ? h.id : jsonText(h.fields[name])))
        : session instanceof QdrantSession ? (await session.points(search.sql, 0)).rows.map((r) => (name) => jsonText(r[name]))
        : session instanceof FirestoreSession ? (await session.documents(search.sql)).documents.map((d) => (name) => fireRow(d, [{ name }])[0]!)
        : (await (session as MongoSession).documents(search.sql, FIND_LIMIT + 1)).documents.map((d) => (name, type) => (Object.hasOwn(d, name) ? cellOf(d[name], type) : null)))
    const more = documents.length > FIND_LIMIT
    const wanted = text.toLowerCase()
    return search.columns.flatMap((column): Found[] => {
      const { type } = detail.columns.find((c) => c.name === column)!
      const hits = documents.slice(0, FIND_LIMIT).flatMap((d) => {
        const cell = d(column, type)
        const value = isClipped(cell) ? cell.preview : cell
        return value !== null && (exact ? value === text.trim() || Number(value) === Number(text || 'x') : value.toLowerCase().includes(wanted)) ? [value] : []
      })
      return hits.length ? [{ column, rows: hits.length, more, samples: [...new Set(hits)].slice(0, 3).map((v) => around(v, text)) }] : []
    })
  }

  /** Finds out whether the rows of a query result can be edited, and through which table. */
  async resultSource(database: string, sql: string, columns: ResultColumn[]): Promise<ResultSource> {
    const { engine } = this.profile
    if (engine === 'mongodb' || engine === 'firestore') return { why: 'Open the collection itself to edit its documents' }
    if (engine === 'redis') return { why: 'Open the group of keys to edit them' }
    if (engine === 'elastic') return { why: 'Open the index itself to edit its documents' }
    if (engine === 'clickhouse') return { why: 'ClickHouse has no unique keys, so change rows with ALTER TABLE … UPDATE' }
    if (isStateless(engine) || engine === 'redshift') return { why: 'Change rows with UPDATE' }
    if (engine === 'neo4j') {
      const source = columns[0]?.name === '<id>' ? cypherSource(sql) : null
      if (!source) return { why: 'Return one node or relationship with its label, such as MATCH (n:Person) RETURN n, to edit it' }
      const names = columns.map((c) => c.name)
      const detail = await this.catalog(database, (session) => session.describeTable(source.schema, source.name))
      // What is only in these rows can be edited as well.
      return { detail: { ...detail, columns: [...detail.columns, ...columns.filter((c) => !detail.columns.some((d) => d.name === c.name)).map((c) => ({ ...c, nullable: true, default: null, primaryKey: false, generated: false, autoIncrement: false, comment: '' }))] }, columns: names }
    }
    if (engine === 'kafka') return { why: 'Messages in Kafka stay as they are' }
    if (engine === 'qdrant') return { why: 'Open the collection itself to edit its points' }
    if (engine === 'couch') return { why: 'Open the database itself to edit its documents' }
    if (engine === 'influx') return { why: 'Open the measurement itself to edit its points' }
    if (engine === 'cassandra') return { why: 'Open the table itself to edit its rows' }
    if (engine === 'dynamo') return { why: 'Open the table itself to edit its items' }
    if (engine === 'cosmos') return { why: 'Open the container itself to edit its items' }
    const table = singleTable(sql, engine)
    if (table === null) return { why: 'Only the rows of a plain query on one table can be edited' }
    if (engine === 'duckdb') return this.duckdbSource(database, sql, columns)
    if (engine === 'oracle' || engine === 'spanner' || engine === 'hana' || engine === 'db2') return this.readSource(database, sql, table, columns, engine)
    const origins = columns.map((c) => c.origin ?? null)
    const found = origins.filter((o) => o !== null)
    const [first] = found
    if (!first || found.some((o) => o.table !== first.table || o.schema !== first.schema)) return { why: 'These columns do not come straight from a table' }
    return this.catalog(database, async (session) => {
      let place = { schema: first.schema, table: first.table }
      let names = origins.map((o) => o?.column ?? null)
      if (engine === 'mssql') {
        // The driver does not say where columns come from, so the server is asked about the query.
        const [set] = await session.execute(
          `SELECT DB_NAME(), source_database, source_schema, source_table, source_column, name FROM sys.dm_exec_describe_first_result_set(${literal(sql, 'text', engine)}, NULL, 1) WHERE is_hidden = 0 AND error_number IS NULL ORDER BY column_ordinal`, { maxRows: 5000 },
        ).catch(() => [])
        const rows = (set?.rows ?? []) as (string | null)[][]
        const from = rows.find((r) => r[4])
        // USE can have moved the tab to another database than the one it shows.
        if (!from || rows.length !== columns.length || rows.some((r, i) => (r[5] ?? '') !== columns[i]!.name || (r[4] && (r[2] !== from[2] || r[3] !== from[3]))) || first.schema !== from[0] || (from[1] ?? from[0]) !== from[0]) return { why: 'These columns do not come straight from a table' }
        place = { schema: from[2] ?? 'dbo', table: from[3]! }
        names = rows.map((r) => r[4] ?? null)
      }
      if (engine === 'postgres') {
        const [set] = await session.execute(
          `SELECT n.nspname, c.relname, a.attnum::text, a.attname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
           WHERE c.oid = ${Math.trunc(Number(first.table))} AND a.attnum > 0`, { maxRows: 5000 },
        )
        const rows = set!.rows as string[][]
        if (!rows.length) return { why: 'That table no longer exists' }
        place = { schema: rows[0]![0]!, table: rows[0]![1]! }
        const byNumber = new Map(rows.map((r) => [r[2]!, r[3]!]))
        names = names.map((n) => (n === null ? null : (byNumber.get(n) ?? null)))
      }
      // A view shows columns of another table, whose rows are not the ones that were asked for.
      if (place.table.toLowerCase() !== table.toLowerCase() || (engine === 'sqlite' && place.schema !== 'main')) return { why: 'Views cannot be edited here' }
      const detail = await session.describeTable(place.schema, place.table)
      if (detail.kind !== 'table') return { why: 'Views cannot be edited here' }
      if (!detail.rowKey.length) return { why: `${detail.name} has no primary key, so its rows cannot be edited safely` }
      const missing = detail.rowKey.filter((k) => !names.includes(k))
      if (missing.length) return { why: `Add ${missing.join(', ')} to the query to edit its rows` }
      return { detail, columns: names }
    })
  }

  /** DuckDB does not say where columns come from, but it can say what a query is made of. */
  private duckdbSource(database: string, sql: string, columns: ResultColumn[]): Promise<ResultSource> {
    return this.catalog(database, async (session) => {
      const [set] = await session.execute(`SELECT json_serialize_sql(${literal(sql, 'text', 'duckdb')})`, { maxRows: 1 })
      const [tree] = set!.rows[0]!
      const from = typeof tree === 'string' ? duckdbOrigins(tree) : null
      if (!from) return { why: 'These columns do not come straight from a table' }
      const detail = await session.describeTable(from.schema || 'main', from.table).catch(() => null)
      if (!detail) return { why: 'That table no longer exists' }
      if (detail.kind !== 'table') return { why: 'Views cannot be edited here' }
      const real = (name: string): string | null => detail.columns.find((c) => c.name.toLowerCase() === name.toLowerCase())?.name ?? null
      const names = from.columns.flatMap((c) => (c === '*' ? detail.columns.map((x) => x.name) : [c === null ? null : real(c)]))
      if (names.length !== columns.length) return { why: 'These columns do not come straight from a table' }
      if (!detail.rowKey.length) return { why: `${detail.name} has no primary key, so its rows cannot be edited safely` }
      const missing = detail.rowKey.filter((k) => !names.includes(k))
      if (missing.length) return { why: `Add ${missing.join(', ')} to the query to edit its rows` }
      return { detail, columns: names }
    })
  }

  /** Oracle, Spanner, HANA and Db2 do not say where columns come from either, so this reads the query itself. */
  private readSource(database: string, sql: string, table: string, columns: ResultColumn[], engine: 'oracle' | 'spanner' | 'hana' | 'db2'): Promise<ResultSource> {
    return this.catalog(database, async (session) => {
      const named = schemaRead(sql, engine)
      const schema = engine === 'spanner' ? database : named ?? (await session.serverInfo()).schemas[0]!
      let name = table
      if (engine === 'spanner') {
        const asked = (named ? `${named}.${table}` : table).toLowerCase()
        name = (await session.listObjects(schema)).find((o) => o.name.toLowerCase() === asked)?.name ?? table
      }
      const detail = await session.describeTable(schema, name).catch(() => null)
      if (!detail) return { why: `There is no table ${table} in the schema ${schema}` }
      if (detail.kind !== 'table') return { why: 'Views cannot be edited here' }
      const names = plainColumns(sql, detail.columns.map((c) => c.name), engine)
      if (!names || names.length !== columns.length) return { why: 'These columns do not come straight from a table' }
      if (!detail.rowKey.length) return { why: `${detail.name} has no primary key, so its rows cannot be edited safely` }
      const missing = detail.rowKey.filter((k) => !names.includes(k))
      return missing.length ? { why: `Add ${missing.join(', ')} to the query to edit its rows` } : { detail, columns: names }
    })
  }

  /**
   * Runs several statements that change rows in one transaction. Gives what puts all of them back,
   * the last one first, or null when that cannot be told for each.
   */
  runTogether(key: string, database: string, items: { sql: string; look: AffectedSql | InsertedSql | null; detail: TableDetail | null }[], limit: number): Promise<{ results: ResultSet[]; undo: RowsBack[] | null }> {
    const { engine, readOnly } = this.profile
    if (readOnly) return Promise.reject(new DbError('This connection is read-only.', { code: 'READ_ONLY' }))
    let asked = false
    const job = this.use(key, database, async (session) => {
      const results: ResultSet[] = []
      let back: RowsBack[] | null = []
      await session.execute('BEGIN', { maxRows: 0 })
      try {
        for (const { sql, look, detail } of items) {
          let undo: Undo | null = null
          let none = false
          if (back && look?.verb === 'INSERT' && detail && this.canLook(look, detail) && look.rows <= limit) {
            asked = true
            const { result, changes } = await this.insertWithKeys(session, sql, look, detail)
            if (result.cancelled) throw new DbError('This was stopped.')
            if (changes) back.unshift({ detail, changes }); else back = null
            asked = false
            results.push(result)
            continue
          }
          if (back && look && look.verb !== 'INSERT' && detail && this.canLook(look, detail)) {
            const keys = await this.keysOf(session, look, detail, limit)
            none = keys?.length === 0
            if (keys?.length) { undo = new Undo(session, detail, engine); await undo.beforeMany(keys) }
          }
          const sets = await session.execute(sql, { maxRows: 100 })
          if (sets.some((s) => s.cancelled)) throw new DbError('This was stopped.')
          if (!session.inTransaction) throw new DbError('A statement ended the transaction, so what came before it may be saved.', { code: 'TRANSACTION_ENDED' })
          const matched = sets.find((r) => r.affected !== null)?.affected ?? null
          await undo?.afterMany((look as AffectedSql).verb, matched)
          const changes = undo?.changes()
          if (changes) back?.unshift({ detail: detail!, changes })
          // A statement that changed nothing needs nothing to be put back.
          else if (!undo?.unchanged && !(none && matched === 0)) back = null
          results.push(sets.at(-1)!)
        }
        await session.execute('COMMIT', { maxRows: 0 })
      } catch (error) {
        const info = toErrorInfo(error)
        const { position: _position, ...rest } = info
        throw new DbError(`Statement ${Math.min(results.length + 1, items.length)} of ${items.length}: ${info.message}`, { ...rest, detail: [info.detail, info.code !== 'TRANSACTION_ENDED' && 'Nothing was changed.'].filter(Boolean).join(' ') })
      } finally {
        if (session.alive && session.inTransaction) await session.execute('ROLLBACK', { maxRows: 0 }).catch(() => session.close())
      }
      return { results, undo: back?.length ? back : null }
    })
    // Asking for the new keys may be what failed, such as without the right to read the table. Nothing was saved.
    return job.catch((error: unknown) => {
      if (!asked || !this.slots.get(key)?.session?.alive || this.slots.get(key)?.stopped) throw error
      return this.runTogether(key, database, items.map((i) => ({ ...i, detail: null })), limit)
    })
  }

  /** Runs an INSERT in a transaction that is open, and gives what takes its rows out again. */
  private async insertWithKeys(session: DbSession, sql: string, look: InsertedSql, detail: TableDetail): Promise<{ result: ResultSet; changes: RowChange[] | null }> {
    const { engine } = this.profile
    const sets = await session.execute(look.withKeys(detail), { maxRows: look.rows + 1 })
    const [first] = sets
    const stopped = sets.find((s) => s.cancelled)
    if (stopped) return { result: stopped, changes: null }
    let keys: (Cell | undefined)[][] | null = null
    if (engine === 'mysql') {
      const written = look.keys(detail)
      const id = first!.insertId
      if (first!.affected !== look.rows) keys = null
      else if (written) keys = written.map((k) => detail.rowKey.map((name) => k[name]))
      else if (id && /^\d+$/.test(id) && detail.rowKey.length === 1 && detail.columns.some((c) => c.name === detail.rowKey[0] && c.autoIncrement)) {
        // The numbers of one such statement come one after the other.
        const step = look.rows > 1 ? (await session.execute('SELECT @@auto_increment_increment', { maxRows: 1 }))[0]!.rows[0]![0] : '1'
        keys = Array.from({ length: look.rows }, (_, i) => [String(BigInt(id) + BigInt(i) * BigInt(step as string))])
      }
    } else if (engine === 'oracle') {
      const key = look.rows === 1 && first!.rowid ? await session.keyAt?.(first!.rowid, detail, detail.rowKey) : null
      keys = key ? [key as string[]] : null
    } else keys = sets.at(-1)!.rows
    const plain = keys?.every((k) => k.every((v) => typeof v === 'string')) ? keys.map((k) => Object.fromEntries(detail.rowKey.map((name, i) => [name, k[i] as string]))) : null
    const undo = new Undo(session, detail, engine)
    if (plain?.length) await undo.added(plain)
    const last = plain?.at(-1)?.[detail.rowKey[0]!]
    const result: ResultSet = {
      ...emptyResult(sql), durationMs: first!.durationMs, notices: first!.notices, affected: engine === 'mysql' || engine === 'oracle' ? first!.affected : keys!.length,
      insertId: first!.insertId ?? (engine === 'sqlite' && detail.rowKey.length === 1 && last && /^\d+$/.test(last) ? last : null),
    }
    return { result, changes: plain?.length ? undo.changes() : null }
  }
  private async insertWithUndo(session: DbSession, slot: Slot, sql: string, look: InsertedSql, detail: TableDetail): Promise<{ results: ResultSet[]; undo: RowChange[] | null } | null> {
    try {
      await session.execute('BEGIN', { maxRows: 0 })
      const { result, changes } = await this.insertWithKeys(session, sql, look, detail)
      if (!result.cancelled) await session.execute('COMMIT', { maxRows: 0 })
      return { results: [result], undo: changes }
    } catch (error) {
      // When the connection is gone, nobody knows whether the rows were saved.
      if (!session.alive) throw error
      // Nothing was saved. The statement runs as it was written, and says itself what is wrong with it.
      return this.unlessStopped(slot, sql)
    } finally {
      if (session.alive && session.inTransaction) await session.execute('ROLLBACK', { maxRows: 0 }).catch(() => session.close())
    }
  }
  private canLook(look: AffectedSql | InsertedSql, detail: TableDetail): boolean {
    const { engine } = this.profile
    if (look.verb === 'INSERT') return detail.rowKey.length > 0
    return isRelational(engine) && detail.rowKey.length > 0 && !detail.rowKey.some((c) => look.sets(c)) && !aiReadObjection(look.pick(detail.rowKey), engine)
  }
  /** The keys of the rows that a statement reaches, or null when there are too many or some cannot be told. */
  private async keysOf(session: DbSession, look: AffectedSql, detail: TableDetail, limit: number): Promise<Record<string, string>[] | null> {
    const [found] = await session.execute(look.pick(detail.rowKey), { maxRows: limit + 1 })
    const keys = found!.rows.map((row) => Object.fromEntries(detail.rowKey.map((name, i) => [name, row[i]])))
    return found!.cancelled || keys.length > limit || keys.some((k) => Object.values(k).some((v) => typeof v !== 'string')) ? null : (keys as Record<string, string>[])
  }

  /** Applies every change or none of them. `undo` gets the changes that would put the rows back, or null when that cannot be done. */
  applyChanges(key: string, database: string, changes: RowChange[], detail: TableDetail, undo?: (back: RowChange[] | null) => void): Promise<number> {
    return this.applyAll(key, database, [{ changes, detail }], undo)
  }

  /** The same for the rows of several tables. Only with one can `undo` be given. */
  applyAll(key: string, database: string, groups: RowsBack[], undo?: (back: RowChange[] | null) => void): Promise<number> {
    if (this.profile.readOnly) return Promise.reject(new DbError('This connection is read-only.', { code: 'READ_ONLY' }))
    const { engine } = this.profile
    const { detail } = groups[0]!
    const statements = groups.flatMap((g) => g.changes.map((change) => ({ change, sql: changeSql(change, g.detail, engine) })))
    if (engine === 'redis') return this.use(key, database, async (session) => { await (session as RedisSession).saveKeys(statements, detail); return statements.length })
    return this.use(key, database, async (session) => {
      if (session instanceof SqliteSession && !session.atomic) {
        await session.batch(statements.map((s) => s.sql), true)
        undo?.(null)
        return statements.length
      }
      await session.execute('BEGIN', { maxRows: 0 })
      let done = 0
      const back = undo && isSql(engine) && session.atomic !== false && statements.length <= MAX_UNDO ? new Undo(session, detail, engine) : null
      const kept = (): string => (session.atomic === false && done ? `The first ${done === 1 ? 'change was' : `${done} changes were`} saved already, because ${engine === 'elastic' ? 'Elasticsearch' : engine === 'cassandra' ? 'Cassandra' : engine === 'influx' ? 'InfluxDB' : engine === 'couch' ? 'CouchDB' : engine === 'qdrant' ? 'Qdrant' : engine === 'kafka' ? 'Kafka' : engine === 'cosmos' ? 'Azure Cosmos DB' : 'a MongoDB server without a replica set'} cannot undo them. Refresh to see what is left.` : 'Nothing was saved.')
      try {
        for (const { change, sql } of statements) {
          await back?.before(change)
          const sets = await session.execute(back?.withKey(change, sql) ?? sql, { maxRows: back ? 1 : 0 })
          const [result] = sets
          // A new row that says its key comes as a row.
          const matched = result!.affected ?? (back && result!.columns.length ? result!.rows.length : 0)
          if (matched !== 1) {
            throw new DbError(
              change.type === 'insert'
                ? `A new row was not saved. ${kept()}`
                : `A row was changed or deleted by someone else since you loaded it (${matched} rows matched). ${kept()} Refresh and try again.`,
              { code: 'ROW_CONFLICT', detail: sql },
            )
          }
          await back?.after(change, sets)
          done++
        }
      } catch (error) {
        if (session.alive) await session.execute('ROLLBACK', { maxRows: 0 }).catch(() => session.close())
        if (session.atomic === false && done && !(error instanceof DbError && error.info.code === 'ROW_CONFLICT')) {
          const info = toErrorInfo(error)
          throw new DbError(info.message, { ...info, detail: kept() })
        }
        throw error
      }
      try {
        await session.execute('COMMIT', { maxRows: 0 })
      } catch (error) {
        if (session.alive) throw error
        throw new DbError('The connection dropped while saving, so it is not known whether the changes were saved. Refresh to check.', {
          code: 'COMMIT_UNKNOWN',
        })
      }
      undo?.(back?.changes() ?? null)
      return statements.length
    })
  }

  /**
   * Runs one UPDATE or DELETE like any other statement, and also gives the changes that would put its rows
   * back, or null when that cannot be told. `look` finds the rows, of which there can be up to `limit`.
   */
  async runWithUndo(key: string, database: string, sql: string, look: AffectedSql | InsertedSql, detail: TableDetail, limit: number): Promise<{ results: ResultSet[]; undo: RowChange[] | null }> {
    const saved = await this.use(key, database, (session, slot) => this.withUndo(session, slot, sql, look, detail, limit, 100))
    return saved ?? { results: await this.runOne(key, database, sql), undo: null }
  }

  /** Null when nothing was run, because the rows could not be read, or there are too many. The statement can still run, and says itself what is wrong with it. */
  private async withUndo(session: DbSession, slot: Slot, sql: string, look: AffectedSql | InsertedSql, detail: TableDetail, limit: number, maxRows: number): Promise<{ results: ResultSet[]; undo: RowChange[] | null } | null> {
    if (!this.canLook(look, detail)) return null
    if (look.verb === 'INSERT') return look.rows > limit ? null : this.insertWithUndo(session, slot, sql, look, detail)
    let started = false
    let late: Promise<void> | null = null
    // The person waits for the statement, and not for a look at its rows.
    const timer = setTimeout(() => { late = session.cancel().catch(() => {}) }, UNDO_LOOK_MS)
    try {
      await session.execute('BEGIN', { maxRows: 0 })
      const undo = new Undo(session, detail, this.profile.engine)
      const keys = await this.keysOf(session, look, detail, limit)
      if (!keys?.length) return this.unlessStopped(slot, sql)
      await undo.beforeMany(keys)
      clearTimeout(timer)
      if (late || slot.stopped) { await late; return this.unlessStopped(slot, sql) }
      started = true
      const results = await session.execute(sql, { maxRows })
      if (results.some((r) => r.cancelled)) return { results, undo: null }
      await undo.afterMany(look.verb, results.find((r) => r.affected !== null)?.affected ?? null)
      await session.execute('COMMIT', { maxRows: 0 })
      return { results, undo: undo.changes() }
    } catch (error) {
      if (started) throw error
      return this.unlessStopped(slot, sql)
    } finally {
      clearTimeout(timer)
      await late
      if (session.alive && session.inTransaction) await session.execute('ROLLBACK', { maxRows: 0 }).catch(() => session.close())
    }
  }
  /** Someone who pressed Stop during the look does not want the statement to run either. */
  private unlessStopped(slot: Slot, sql: string): { results: ResultSet[]; undo: null } | null {
    return slot.stopped ? { results: [{ ...emptyResult(sql), cancelled: true }], undo: null } : null
  }

  private async runOne(key: string, database: string, sql: string): Promise<ResultSet[]> {
    const { outcomes } = await this.run(key, sql, { database, maxRows: 100, manualCommit: false })
    const { error, results } = outcomes[0]!
    if (error) throw new DbError(error.message, error)
    return results
  }

  /** Runs statements that change the structure. All are undone when one fails, except by MySQL, which cannot. */
  applySchema(database: string, statements: string[]): Promise<void> {
    if (this.profile.readOnly) return Promise.reject(new DbError('This connection is read-only.', { code: 'READ_ONLY' }))
    // PostgreSQL connects to the other server for these, which it refuses inside a transaction.
    const alone = this.profile.engine === 'postgres' && statements.length === 1 && /^\s*(?:(?:CREATE|DROP)\s+SUBSCRIPTION\b|ALTER\s+SUBSCRIPTION\b.*\bREFRESH\s+PUBLICATION\b)/is.test(statements[0]!)
    const together = !alone && !['mysql', 'oracle', 'hana', 'db2', 'mongodb', 'clickhouse', 'bigquery', 'snowflake', 'trino', 'databricks', 'elastic', 'cassandra', 'dynamo', 'cosmos', 'influx', 'couch', 'neo4j', 'firestore', 'qdrant', 'kafka', 'spanner'].includes(this.profile.engine)
    const key = `schema:${crypto.randomUUID()}`
    return this.use(key, database, async (session) => {
      if (session instanceof SqliteSession && !session.atomic) {
        return session.batch(statements).catch((error: unknown) => {
          const { position: _position, message, ...rest } = toErrorInfo(error)
          throw new DbError(message, { ...rest, detail: [rest.detail, 'Nothing was changed.'].filter(Boolean).join(' ') })
        })
      }
      // SQLite makes a table again to change it. Its rows would take those that point at them along, unless this is said before the transaction.
      const again = this.profile.engine === 'sqlite' && /^PRAGMA foreign_keys = OFF$/i.test(statements[0] ?? '')
      const astray = async (): Promise<number> => (again ? Number((await session.execute('SELECT count(*) FROM pragma_foreign_key_check', { maxRows: 1 }))[0]!.rows[0]![0]) : 0)
      if (again) await session.execute(statements[0]!, { maxRows: 0 })
      if (together) await session.execute('BEGIN', { maxRows: 0 })
      let done = 0
      try {
        // Keys that were wrong before cannot be counted, and are not what is changed here.
        const before = await astray().catch(() => null)
        for (const sql of again ? statements.slice(1) : statements) {
          await session.execute(sql, { maxRows: 0 })
          done++
        }
        if (before !== null && (await astray()) > before) throw new DbError('Some rows would point at rows that do not exist.', { code: 'SQLITE_CONSTRAINT_FOREIGNKEY' })
        if (together) await session.execute('COMMIT', { maxRows: 0 })
      } catch (error) {
        if (together && session.alive) await session.execute('ROLLBACK', { maxRows: 0 }).catch(() => session.close())
        const info = toErrorInfo(error)
        const { position: _position, ...rest } = info
        throw new DbError(info.message, { ...rest, detail: [info.detail, together || !done ? 'Nothing was changed.' : `The first ${done} of ${statements.length} statements were already applied.`].filter(Boolean).join(' ') })
      }
    }).finally(() => this.closeSlot(key))
  }

  /** Adds rows from `batches`, all of them or none. Returns how many were added. */
  importRows(
    database: string, detail: TableDetail, columns: string[], batches: AsyncIterable<(string | null)[][]>, signal: AbortSignal, progress: (rows: number) => void,
  ): Promise<number> {
    if (this.profile.readOnly) return Promise.reject(new DbError('This connection is read-only.', { code: 'READ_ONLY' }))
    const { engine } = this.profile
    const key = `import:${crypto.randomUUID()}`
    return this.use(key, database, async (session) => {
      let done = 0
      const kept = (what: string): string => ((session.atomic === false || engine === 'dynamo' || engine === 'cosmos' || engine === 'firestore') && done ? `${engine === 'elastic' || engine === 'cassandra' ? '' : 'The first '}${done.toLocaleString('en')} ${rowNoun(engine)}s were ${what}.` : `Nothing was ${what}.`)
      const stop = (): void => void session.cancel()
      signal.addEventListener('abort', stop, { once: true })
      const fail = (error: unknown, from: number, to: number): never => {
        if (signal.aborted) throw new DbError(`Import stopped. ${kept('added')}`, { code: 'CANCELLED' })
        const info = toErrorInfo(error)
        throw new DbError(`${kept('imported')} ${info.message}`, {
          ...(info.code ? { code: info.code } : {}), detail: from === to ? `The problem is in data row ${from}.` : `The problem is between data rows ${from} and ${to}.`,
        })
      }
      try {
        const click = engine === 'clickhouse'
        const whole = !click && !(engine === 'sqlite' && !session.atomic) && engine !== 'dynamo' && engine !== 'cosmos' && engine !== 'firestore' && engine !== 'influx' && engine !== 'kafka' && !isStateless(engine)
        if (whole) await session.execute('BEGIN', { maxRows: 0 })
        for await (const rows of click ? together(batches) : batches) {
          for (const part of click ? chunkRows(rows, 50_000, 20_000_000) : chunkRows(rows, engine === 'oracle' || engine === 'hana' ? 100 : isStateless(engine) || engine === 'influx' ? 5000 : engine === 'firestore' || engine === 'qdrant' || engine === 'kafka' ? 500 : undefined, engine === 'influx' || engine === 'firestore' || engine === 'qdrant' ? 5_000_000 : engine === 'kafka' ? 500_000 : session.longest)) {
            if (signal.aborted) fail(null, 0, 0)
            const values: string[] = []
            for (const [i, row] of part.entries()) {
              try {
                values.push(rowValues(row, columns, detail, engine))
              } catch (error) {
                fail(error, done + i + 1, done + i + 1)
              }
            }
            try {
              if (session instanceof CassandraSession || session instanceof DynamoSession) {
                const keyed = detail.rowKey.every((k) => columns.includes(k))
                await (session instanceof CassandraSession ? session.insertAll(values) : session.insertAll(values, part.map((row, i) => (keyed ? JSON.stringify(detail.rowKey.map((k) => row[columns.indexOf(k)])) : String(i)))))
                done += part.length
                progress(done)
                continue
              }
              const [result] = await session.execute(insertSql(columns, values, detail, engine), { maxRows: 0 })
              if (result!.cancelled) fail(null, 0, 0)
              // ClickHouse also counts the rows that its views make of them.
              if (!click && result!.affected !== part.length) throw new DbError('The server did not accept every row.')
            } catch (error) {
              const from = done + 1
              if (error instanceof PartlySaved) done += error.saved
              fail(error, from, from + part.length - 1)
            }
            done += part.length
            progress(done)
          }
        }
        if (signal.aborted) fail(null, 0, 0)
        if (whole) await session.execute('COMMIT', { maxRows: 0 })
        return done
      } catch (error) {
        if (session.alive && engine !== 'clickhouse' && !isStateless(engine)) await session.execute('ROLLBACK', { maxRows: 0 }).catch(() => session.close())
        if (signal.aborted) throw new DbError(`Import stopped. ${kept('added')}`, { code: 'CANCELLED' })
        throw error
      } finally {
        signal.removeEventListener('abort', stop)
      }
    }).finally(() => this.closeSlot(key))
  }

  /** Adds keys to Redis. Looks at all of them first, because what is added stays. */
  importKeys(database: string, rows: () => AsyncIterable<{ change: RowChange; detail: TableDetail }[]>, signal: AbortSignal, progress: (rows: number) => void): Promise<number> {
    if (this.profile.readOnly) return Promise.reject(new DbError('This connection is read-only.', { code: 'READ_ONLY' }))
    const key = `import:${crypto.randomUUID()}`
    return this.use(key, database, async (opened) => {
      const session = opened as RedisSession
      let done = 0
      const kept = (): string => (done ? `The first ${done.toLocaleString('en')} keys were added.` : 'Nothing was added.')
      const stop = (): void => void session.cancel()
      signal.addEventListener('abort', stop, { once: true })
      try {
        const seen = new Set<string>()
        for await (const batch of rows()) {
          signal.throwIfAborted()
          const names = batch.map(({ change }) => (change.type === 'insert' ? change.values['key']! : ''))
          for (const name of names) {
            if (seen.has(name)) throw new DbError(`The file has the key ${name} more than once. Nothing was added.`, { code: 'ROW_CONFLICT' })
            seen.add(name)
          }
          const there = await session.whichExist(database, names)
          if (there.length) throw new DbError(`There is already a key ${there[0]}. Nothing was added.`, { code: 'ROW_CONFLICT' })
        }
        for await (const batch of rows()) {
          for (let i = 0; i < batch.length; i += 500) {
            signal.throwIfAborted()
            const part = batch.slice(i, i + 500)
            await session.saveKeys(part.map(({ change, detail }) => ({ change, sql: changeSql(change, detail, 'redis') })), { ...part[0]!.detail, schema: database })
            done += part.length
            progress(done)
          }
        }
        return done
      } catch (error) {
        if (signal.aborted) throw new DbError(`Import stopped. ${kept()}`, { code: 'CANCELLED' })
        if (!done) throw error
        const info = toErrorInfo(error)
        throw new DbError(info.message.replace(/ ?Nothing was saved\./, ''), { ...info, detail: [info.detail, kept()].filter(Boolean).join(' ') })
      } finally {
        signal.removeEventListener('abort', stop)
      }
    }).finally(() => this.closeSlot(key))
  }

  shape(database: string, schema: string): Promise<SchemaShape> {
    const key = `shape:${crypto.randomUUID()}`
    return this.use(key, database, (session) => (session instanceof MongoSession ? mongoShape(session, schema) : session instanceof ClickhouseSession ? clickhouseShape(session, schema) : readShape(session, this.profile.engine, schema, true))).finally(() => this.closeSlot(key))
  }

  processes(key: string): Promise<ServerProcess[]> {
    return this.use(key, '', (session) => listProcesses(session, this.profile.engine))
  }

  /**
   * Runs a change on a connection of its own and takes it back, or keeps it when `keep` says so.
   * It ends by itself after a while, so that rows are not held for long.
   */
  async rehearse(database: string, sql: string, find: (names: string[]) => Promise<TableDetail | null>, signal: AbortSignal, keep?: (now: Rehearsed) => boolean): Promise<Rehearsed> {
    const { engine, readOnly } = this.profile
    if (readOnly) throw new DbError('This connection is read-only.', { code: 'READ_ONLY' })
    if (!isRelational(engine)) throw new DbError('Changes can be rehearsed in MySQL, MariaDB, PostgreSQL, SQL Server, Oracle, SQLite and DuckDB.', { code: 'NOT_SUPPORTED' })
    const late = AbortSignal.timeout(REHEARSAL_MS)
    try {
      return await this.apart(database, AbortSignal.any([signal, late]), (session) => rehearse(session, sql, {
        engine: engine as SqlEngine, find, insert: (text, look, detail) => this.insertWithKeys(session, text, look, detail), ...(keep ? { keep } : {}),
      }))
    } catch (error) {
      if (late.aborted) throw new DbError(`This took longer than ${REHEARSAL_MS / 1000} seconds, so it was stopped and taken back. Try it with fewer rows.`, { code: 'TOO_SLOW' })
      if (signal.aborted) throw new DbError('Stopped.', { code: 'STOPPED' })
      throw error
    }
  }

  slowest(key: string, database: string): Promise<SlowQueries> {
    return this.use(key, database, (session) => slowestQueries(session, this.profile.engine))
  }

  costs(key: string): Promise<Costs> {
    return this.use(key, '', (session) => costs(session, this.profile.engine, this.profile.engine === 'bigquery' ? bigqueryOptions(this.profile.options ?? '').location : ''))
  }

  /** Looks at the server twice within a few seconds, for what could make it slow. */
  /** A quick look for the record of how the server is doing. */
  health(withSize: boolean): Promise<Look & { most: number | null }> {
    return this.use('health', '', (session) => lookAt(session, this.profile.engine, withSize))
  }

  whySlow(key: string, database: string): Promise<SlowReport> {
    return this.use(key, database, (session) => whySlow(session, this.profile.engine))
  }

  stopProcess(key: string, seen: ServerProcess, what: 'query' | 'connection'): Promise<void> {
    if (this.profile.readOnly) return Promise.reject(new DbError('This connection is read-only, so it cannot stop anything.', { code: 'READ_ONLY' }))
    return this.use(key, '', (session) => stopProcess(session, this.profile.engine, seen, what))
  }

  /** Runs a long job on connections of its own, with no time limit, and stops it when `signal` says so. */
  async apart<T>(database: string, signal: AbortSignal, work: (session: DbSession) => Promise<T>): Promise<T> {
    const own = new Workspace({ ...this.profile, statementTimeoutMs: 0 }, this.secrets)
    const stop = (): void => void own.close()
    signal.addEventListener('abort', stop, { once: true })
    try {
      return await own.use('job', database, work)
    } finally {
      signal.removeEventListener('abort', stop)
      await own.close()
    }
  }

  /** Listens on a connection of its own until `signal` says to stop. It ends with an error in any other case. */
  async listen(database: string, channels: string[], signal: AbortSignal, ready: () => void, heard: (channel: string, text: string) => void): Promise<void> {
    try {
      await this.apart(database, signal, (session) => {
        if (!session.listen) throw new DbError('This kind of database does not tell what happens in it.', { code: 'NOT_SUPPORTED' })
        return session.listen(channels, ready, heard)
      })
    } catch (error) {
      if (!signal.aborted) throw error
    }
  }

  /** Writes a script that builds a MySQL or SQL Server database, or an Oracle schema, again. Returns how many rows it holds. */
  backupScript(database: string, sink: BackupSink, signal: AbortSignal, schema = ''): Promise<number> {
    return this.apart(database, signal, (session) => (session instanceof MongoSession ? backupMongo(session, database, sink, signal) : session instanceof ClickhouseSession ? backupClickhouse(session, database, sink, signal) : this.profile.engine === 'oracle' ? backupOracle(session, schema, sink, signal) : (this.profile.engine === 'mssql' ? backupMssql : backupMysql)(session, database, sink, signal)))
  }

  /** Copies a SQLite file as it is at this moment, also while something is writing to it. */
  async backupSqlite(path: string, signal: AbortSignal): Promise<void> {
    await this.apart('', signal, (session) => session.execute(`VACUUM INTO ${literal(path, 'text', 'sqlite')}`, { maxRows: 0 }))
  }

  /** Writes a script that builds a SQLite database on the web again, which cannot be copied as a file. */
  backupRemote(database: string, sink: BackupSink, signal: AbortSignal): Promise<number> {
    return this.apart(database, signal, (session) => backupRemote(session, sink, signal))
  }

  /** Writes the whole database into a new DuckDB file, while other tabs go on. */
  async backupDuckdb(path: string, signal: AbortSignal): Promise<void> {
    await this.apart('', signal, async (session) => {
      const { database } = await session.serverInfo()
      await session.execute(`ATTACH ${literal(path, 'text', 'duckdb')} AS storelight_backup`, { maxRows: 0 })
      try {
        await session.execute(`COPY FROM DATABASE ${quoteIdent(database, 'duckdb')} TO storelight_backup`, { maxRows: 0 })
      } finally {
        await session.execute('DETACH storelight_backup', { maxRows: 0 }).catch(() => {})
      }
    })
  }

  backupPostgres(database: string, output: Writable, signal: AbortSignal): Promise<void> {
    return this.withPgJob(database, signal, (job) => pgBackup(job, output))
  }

  restorePostgres(database: string, input: Readable, signal: AbortSignal): Promise<void> {
    if (this.profile.readOnly) return Promise.reject(new DbError('This connection is read-only.', { code: 'READ_ONLY' }))
    return this.withPgJob(database, signal, (job) => pgRestore(job, input))
  }

  /**
   * Restores a backup into a database that is made for this and deleted afterwards, and compares what arrived with `database`.
   * `open` gives the file: as bytes for PostgreSQL's psql, as text for the others.
   */
  async testBackup(database: string, open: { bytes: () => Readable; text: () => AsyncIterable<string> }, signal: AbortSignal, progress: (statements: number) => void): Promise<BackupTested> {
    const { engine, readOnly } = this.profile
    if (engine !== 'mysql' && engine !== 'postgres' && engine !== 'mssql') throw new DbError('A backup can be tested on MySQL, MariaDB, PostgreSQL and SQL Server.')
    if (readOnly) throw new DbError('This connection is read-only, and the test has to make a database for a moment.', { code: 'READ_ONLY' })
    const trial = `storelight_trial_${crypto.randomUUID().slice(0, 8)}`
    const name = quoteIdent(trial, engine)
    const home = engine === 'mssql' ? 'master' : engine === 'postgres' ? database : ''
    const at = Date.now()
    const count = (where: string): Promise<{ tables: Map<string, number>; views: number }> => this.apart(where, signal, async (session) => {
      const system = engine === 'postgres' ? "NOT IN ('pg_catalog', 'information_schema')" : engine === 'mssql' ? "NOT IN ('sys', 'INFORMATION_SCHEMA')" : '= DATABASE()'
      const [found] = await session.execute(`SELECT table_schema, table_name, table_type FROM information_schema.tables WHERE table_schema ${system} ORDER BY 1, 2`, { maxRows: 100_000 })
      const tables = new Map<string, number>()
      let views = 0
      for (const [schema, table, kind] of found!.rows as string[][]) {
        if (kind !== 'BASE TABLE') { if (kind === 'VIEW') views++; continue }
        signal.throwIfAborted()
        const [set] = await session.execute(`SELECT COUNT(*) FROM ${engine === 'mysql' ? quoteIdent(table!, engine) : `${quoteIdent(schema!, engine)}.${quoteIdent(table!, engine)}`}`, { maxRows: 1 })
        tables.set(engine === 'mysql' || schema === (engine === 'mssql' ? 'dbo' : 'public') ? table! : `${schema}.${table}`, Number(set!.rows[0]![0]))
      }
      return { tables, views }
    })
    await this.apart(home, signal, (session) => session.execute(`CREATE DATABASE ${name}`, { maxRows: 0 }))
    let result: BackupTested
    let failure: unknown
    try {
      if (engine === 'postgres') await this.withPgJob(trial, signal, (job) => pgRestore(job, open.bytes()))
      else await this.restoreScript(trial, open.text(), signal, progress)
      const [there, here] = await Promise.all([count(trial), count(database)])
      const differs = [...there.tables].flatMap(([table, backup]) => {
        const now = here.tables.get(table) ?? null
        return now === backup ? [] : [{ table, backup, now }]
      })
      result = {
        trial, tables: there.tables.size, views: there.views, rows: [...there.tables.values()].reduce((a, b) => a + b, 0), ms: Date.now() - at,
        differs, missing: [...here.tables.keys()].filter((t) => !there.tables.has(t)),
      }
    } catch (error) {
      failure = error
    }
    const left = await this.dropDatabase(trial, database)
    if (failure !== undefined) {
      if (!left) throw failure
      const { message, ...info } = toErrorInfo(failure)
      throw new DbError(message, { ...info, detail: `${info.detail ? `${info.detail}\n` : ''}The database ${trial} that was made for the test could not be deleted: ${left}` })
    }
    return left ? { ...result!, left } : result!
  }

  /**
   * Deletes a database that Storelight made itself, and gives the reason when that was not possible.
   * It is also used to clean up after something was stopped, so it does not listen to a signal. `from` is another database, to do it from.
   */
  async dropDatabase(database: string, from: string): Promise<string | undefined> {
    const { engine } = this.profile
    const name = quoteIdent(database, engine)
    await Promise.all([...this.slots].filter(([, slot]) => slot.database === database).map(([key]) => this.closeSlot(key)))
    return this.apart(engine === 'mssql' ? 'master' : engine === 'postgres' ? from : '', new AbortController().signal, async (session) => {
      if (engine === 'mssql') await session.execute(`ALTER DATABASE ${name} SET SINGLE_USER WITH ROLLBACK IMMEDIATE`, { maxRows: 0 }).catch(() => {})
      await session.execute(`DROP DATABASE ${name}${engine === 'postgres' ? ' WITH (FORCE)' : ''}`, { maxRows: 0 }).catch((error: unknown) => {
        if (engine !== 'postgres') throw error
        // Before version 13 there is no FORCE.
        return session.execute(`DROP DATABASE ${name}`, { maxRows: 0 })
      })
      return undefined
    }).catch((error: unknown) => toErrorInfo(error).message)
  }

  /** Copies a whole database into a new one on the same server, with everything a backup of it holds. */
  async branch(database: string, name: string, signal: AbortSignal, progress: (rows: number, table: string) => void): Promise<Branched> {
    const { engine, readOnly } = this.profile
    if (!canBranch(engine)) throw new DbError('Branches can be made on MySQL, MariaDB, PostgreSQL and SQL Server.')
    if (readOnly) throw new DbError('This connection is read-only, and a branch is a new database.', { code: 'READ_ONLY' })
    if (!BRANCH_NAME.test(name)) throw new DbError('The name of a branch has letters, digits and _ only, does not start with a digit, and has at most 63 of them.')
    const at = Date.now()
    // Outside of what follows, so that a database that was there before is never deleted. A server that is stopped while it
    // makes one can still finish it, so this short step does not listen to `signal`.
    signal.throwIfAborted()
    await this.apart(engine === 'mssql' ? 'master' : engine === 'postgres' ? database : '', new AbortController().signal, async (session) => {
      const ask = async (sql: string): Promise<string[]> => ((await session.execute(sql, { maxRows: 1 }))[0]!.rows[0] ?? []).map((v) => String(v ?? ''))
      let like = ''
      if (engine === 'mysql') {
        const [set, order] = await ask(`SELECT DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${literal(database, 'text', engine)}`)
        if (set && order) like = ` CHARACTER SET ${set} COLLATE ${order}`
      } else if (engine === 'mssql') {
        const [order] = await ask(`SELECT collation_name FROM sys.databases WHERE name = ${literal(database, 'text', engine)}`)
        if (order) like = ` COLLATE ${order}`
      } else like = ' TEMPLATE template0'
      await session.execute(`CREATE DATABASE ${quoteIdent(name, engine)}${like}`, { maxRows: 0 })
    })
    // What the backup writes goes straight into the new database. When one side fails, the other has to stop too.
    const pipe = new PassThrough()
    const stop = new AbortController()
    const either = AbortSignal.any([signal, stop.signal])
    let failure: unknown
    const side = async (work: () => Promise<unknown>): Promise<void> => {
      try {
        await work()
      } catch (error) {
        failure ??= error
        stop.abort()
        pipe.destroy()
      }
    }
    pipe.on('error', () => {})
    if (engine === 'postgres') {
      await Promise.all([
        side(() => this.withPgJob(database, either, (job) => pgBackup(job, pipe))),
        side(() => this.withPgJob(name, either, (job) => pgRestore(job, pipe))),
      ])
    } else {
      const write = (text: string): Promise<void> => new Promise((resolve, reject) => { pipe.write(text, (error) => { if (error) reject(error); else resolve() }) })
      pipe.setEncoding('utf8')
      await Promise.all([
        side(async () => { await this.backupScript(database, { write, progress }, either); pipe.end() }),
        side(() => this.restoreScript(name, pipe, either, () => {})),
      ])
    }
    if (failure === undefined && signal.aborted) failure = signal.reason
    if (failure === undefined) return { database: name, origin: database, ms: Date.now() - at }
    const left = await this.dropDatabase(name, database)
    if (!left) throw failure
    const { message, ...info } = toErrorInfo(failure)
    throw new DbError(message, { ...info, detail: `${info.detail ? `${info.detail}\n` : ''}The unfinished database ${name} could not be deleted: ${left}` })
  }

  /** Gives PostgreSQL's own programs a way in, through the SSH tunnel when the connection has one. */
  private async withPgJob(database: string, signal: AbortSignal, work: (job: PgJob) => Promise<void>): Promise<void> {
    const server = Number.parseInt((await this.info(database)).version.replace(/^\D+/, ''), 10)
    let door: Server | null = null
    try {
      if (this.around) {
        door = createServer((socket) => {
          socket.on('error', () => {})
          this.dial().then((channel) => {
            channel.on('error', () => socket.destroy())
            channel.on('close', () => socket.destroy())
            socket.on('close', () => channel.destroy())
            socket.pipe(channel).pipe(socket)
          }, () => socket.destroy())
        })
        await new Promise<void>((resolve, reject) => { door!.once('error', reject); door!.listen(0, '127.0.0.1', resolve) })
      }
      await work({ ...(await this.signIn()), database, port: door ? (door.address() as AddressInfo).port : null, server, signal })
    } finally {
      door?.close()
    }
  }

  /** Runs a SQL file of any size into a MySQL, SQL Server or SQLite database, or an Oracle schema. Returns how many statements it had. */
  restoreScript(database: string, text: AsyncIterable<string>, signal: AbortSignal, progress: (statements: number) => void, schema = ''): Promise<number> {
    const { engine, readOnly } = this.profile
    if (readOnly) return Promise.reject(new DbError('This connection is read-only.', { code: 'READ_ONLY' }))
    const sqlite = engine === 'sqlite'
    // These two save each change to a table at once.
    return this.apart(database, signal, async (session) => {
      if (session instanceof MongoSession) return restoreMongo(session, database, text, signal, progress)
      const together = engine !== 'mysql' && engine !== 'oracle' && engine !== 'clickhouse' && !(sqlite && !session.atomic)
      if (engine === 'oracle') await session.execute(`ALTER SESSION SET CURRENT_SCHEMA = ${quoteIdent(schema, engine)}`, { maxRows: 0 })
      const reader = new ScriptReader(engine)
      let done = 0
      let begun = false
      const run = async (sql: string): Promise<void> => {
        signal.throwIfAborted()
        try {
          const objection = restoreObjection(sql, database, engine)
          if (objection) throw new DbError(objection)
          // Cloudflare D1 knows no transaction, so those of the file are left out.
          if (sqlite && !together && /^(?:begin|commit|end|rollback|savepoint|release)\b/i.test(sql)) return
          if (together) {
            // The whole file is one transaction, so its own are left out. A PRAGMA may only work before it.
            if ((sqlite ? /^(?:begin|commit|end|rollback)\b/i : /^(?:begin\s+tran|commit|rollback)/i).test(sql)) return
            if (!begun && !(sqlite && /^pragma\b/i.test(sql))) { await session.execute('BEGIN', { maxRows: 0 }); begun = true }
          }
          await session.execute(sql, { maxRows: 1 })
          progress(++done)
        } catch (error) {
          signal.throwIfAborted()
          const { position: _position, message, ...info } = toErrorInfo(error)
          const after = together || !done ? 'Nothing was changed.' : `The ${done === 1 ? 'statement' : `${done} statements`} before it already ran, so the ${engine === 'oracle' ? 'schema' : 'database'} is partly restored.`
          throw new DbError(message, { ...info, detail: `This is statement ${done + 1} in the file. ${after}\n${sql.slice(0, 300)}` })
        }
      }
      for await (const piece of text) for (const sql of reader.push(piece)) await run(sql)
      for (const sql of reader.end()) await run(sql)
      signal.throwIfAborted()
      if (begun || (!together && !sqlite && engine !== 'clickhouse' && done)) await session.execute('COMMIT', { maxRows: 0 })
      return done
    })
  }

  export(database: string, sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    if (this.profile.readOnly) {
      const objection = readOnlyObjection(sql, this.profile.engine)
      if (objection) return Promise.reject(new DbError(objection, { code: 'READ_ONLY' }))
    }
    const key = `export:${crypto.randomUUID()}`
    return this.use(key, database, (session) => session.stream(sql, sink, signal)).finally(() => this.closeSlot(key))
  }

  /** Every key of a group that passes the filters. */
  exportKeys(database: string, request: BrowseRequest, detail: TableDetail, sink: StreamSink, signal: AbortSignal): Promise<void> {
    const key = `export:${crypto.randomUUID()}`
    return this.use(key, database, (session) => (session as RedisSession).streamKeys(request, detail, sink, signal)).finally(() => this.closeSlot(key))
  }

  async closeSlot(key: string): Promise<void> {
    const slot = this.slots.get(key)
    this.slots.delete(key)
    if (slot?.idle) clearTimeout(slot.idle)
    if (!slot?.session) return
    await slot.session.cancel().catch(() => {})
    await slot.session.close()
  }

  async close(): Promise<void> {
    this.closed = true
    sharing.delete(this)
    // A command that is still busy would keep every session waiting.
    if (this.profile.before?.use !== 'beside') this.before?.command.close()
    await Promise.all([...this.slots.keys()].map((key) => this.closeSlot(key)))
    const tunnel = await this.tunnel?.catch(() => null)
    tunnel?.close()
    this.before?.command.close()
  }
}
