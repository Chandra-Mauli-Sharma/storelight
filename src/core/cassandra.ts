import type { AddressInfo, Server } from 'node:net'
import { auth, Client, errors, policies, types, type ClientOptions } from 'cassandra-driver'
import type { Diagram } from '../shared/diagram'
import { cqlKind, keyIndexes } from '../shared/cassandra'
import { quoteIdent, tokenize } from '../shared/sql'
import type { Cell, DbObject, ResultSet, ServerInfo, TableColumn, TableDetail } from '../shared/types'
import { cellSize, clip, emptyResult, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { columnOf, cqlText, type TypeInfo } from './cassandraValues'
import { openDoor, speaksTls } from './door'
import { DbError, PartlySaved } from './errors'
import { tlsOptions } from './tls'

const PAGE = 1000
/** How many rows of a file are on their way at a time. */
const TOGETHER = 32
const name = (text: string): string => quoteIdent(text, 'cassandra')
const string = (text: string): string => `'${text.replaceAll("'", "''")}'`

/**
 * Only talks to the server that was asked for. The others of a cluster tell their addresses in their own network,
 * which often cannot be reached from here, and any one server can answer for all.
 */
class OneServer extends policies.loadBalancing.LoadBalancingPolicy {
  private one: { controlConnection?: { host?: unknown } } = {}
  override init(client: Client, _hosts: unknown, done: (error: never) => void): void { this.one = client as never; done(undefined as never) }
  override getDistance(host: unknown): types.distance { const mine = this.one.controlConnection?.host; return !mine || mine === host ? types.distance.local : types.distance.ignored }
  override newQueryPlan(_keyspace: string, _options: unknown, done: (error: Error, hosts: Iterator<never>) => void): void {
    const mine = this.one.controlConnection?.host
    done(null as never, (mine ? [mine as never] : [])[Symbol.iterator]())
  }
}

function friendly(error: unknown, sql = ''): Error {
  if (error instanceof DbError) return error
  if (error instanceof errors.NoHostAvailableError) {
    const [inner] = Object.values(error.innerErrors ?? {}) as Error[]
    if (inner) return friendly(inner, sql)
    return new DbError('The server cannot be reached any more. It is tried again with the next query.', { code: 'CONNECTION_LOST' })
  }
  if (error instanceof errors.AuthenticationError) return new DbError(/requires authentication/i.test(error.message) ? 'The server wants a user name and a password.' : 'The user name or password is wrong.', { code: 'AUTHENTICATION_FAILED' })
  if (error instanceof errors.OperationTimedOutError) return new DbError('The server did not answer in time.', { code: 'TIMEOUT' })
  if (!(error instanceof errors.ResponseError)) return error instanceof Error ? error : new Error(String(error))
  const { code, message } = error
  const at = /^line (\d+):(\d+) ([\s\S]*)$/.exec(message)
  if (at) {
    const lines = sql.split('\n')
    return new DbError(at[3]!, { code: 'SYNTAX', ...(sql ? { position: lines.slice(0, Number(at[1]) - 1).reduce((n, l) => n + l.length + 1, 0) + Number(at[2]) } : {}) })
  }
  if (/ALLOW FILTERING/.test(message)) return new DbError('This looks through the whole table, because it does not ask for a whole partition key or an indexed column.', { code: 'NEEDS_FILTERING', hint: 'Add ALLOW FILTERING at the end if the table is small, or ask by its key.' })
  const names: Record<number, string> = { 0x1000: 'UNAVAILABLE', 0x1001: 'OVERLOADED', 0x1100: 'WRITE_TIMEOUT', 0x1200: 'READ_TIMEOUT', 0x1300: 'READ_FAILURE', 0x1500: 'WRITE_FAILURE', 0x2000: 'SYNTAX', 0x2100: 'UNAUTHORIZED', 0x2200: 'INVALID', 0x2300: 'CONFIG', 0x2400: 'ALREADY_EXISTS' }
  return new DbError(message, { code: names[code] ?? String(code) })
}

/** The options that cassandra-driver has and does not write down. */
interface Page { rows?: { values(): unknown[] }[]; columns: { name: string; type: TypeInfo }[] | null; pageState: string | null; info?: { warnings?: string[] } }

export class CassandraSession implements DbSession {
  private closed = false
  private running: AbortController | null = null
  private consistency = types.consistencies.localOne
  private version = ''
  private scylla = false
  /** Where the pages of a table begin, as the server has no OFFSET. */
  private pages: { sql: string; starts: Map<number, string> } = { sql: '', starts: new Map() }

  private constructor(private readonly client: Client, private readonly options: OpenOptions, private database: string, private readonly encrypted: boolean, private readonly door: Server | null) {}

  static async open(options: OpenOptions): Promise<CassandraSession> {
    const { profile, secrets, dial } = options
    const tls = await tlsOptions(profile)
    const door = dial ? await openDoor(dial) : null
    let client: Client | null = null
    try {
      const host = profile.host.replace(/^\[|\]$/g, '')
      const at = door ? { host: '127.0.0.1', port: (door.address() as AddressInfo).port } : { host, port: profile.port }
      const encrypted = tls !== null && (profile.tls.mode !== 'prefer' || (await speaksTls(at.host, at.port, Math.min(profile.connectTimeoutMs, 4000))))
      const settings: ClientOptions = {
        contactPoints: [at.host], protocolOptions: { port: at.port }, isMetadataSyncEnabled: false, policies: { loadBalancing: new OneServer() },
        encoding: { map: Map, set: Set }, queryOptions: { prepare: false }, socketOptions: { connectTimeout: profile.connectTimeoutMs, readTimeout: 0 },
        ...(profile.user ? { authProvider: new auth.PlainTextAuthProvider(profile.user, secrets.password ?? '') } : {}),
        ...(encrypted && tls ? { sslOptions: { ...tls, host: undefined, ...(/^[\d.:]+$/.test(host) ? {} : { servername: host }) } as never } : {}),
      }
      client = new Client(settings)
      // A server that expects TLS, or another kind of server, says nothing at all.
      let late: NodeJS.Timeout | undefined
      const silent = new Promise<never>((_, reject) => { late = setTimeout(() => reject(new DbError(encrypted ? 'The server did not answer in time. It may be behind a VPN or a firewall.' : 'The server did not answer in time. It may be behind a firewall, or expect encryption.', { code: 'ETIMEDOUT' })), profile.connectTimeoutMs) })
      await Promise.race([client.connect(), silent]).finally(() => clearTimeout(late))
      const session = new CassandraSession(client, options, '', encrypted, door)
      session.version = String((await session.read('SELECT release_version FROM system.local'))[0]?.[0] ?? '')
      const scylla = await session.read(`SELECT version FROM system.versions WHERE key = 'local'`).catch(() => [])
      if (scylla.length) { session.scylla = true; session.version = String(scylla[0]![0]) }
      const database = options.database || profile.database
      if (database) await session.useDatabase(database)
      return session
    } catch (error) {
      void client?.shutdown().catch(() => {})
      door?.close()
      throw friendly(error)
    }
  }

  readonly inTransaction = false
  readonly transactionFailed = false
  readonly atomic = false
  get alive(): boolean { return !this.closed }

  private async page(sql: string, fetchSize: number, pageState?: string): Promise<Page> {
    try {
      return (await this.client.execute(sql, [], { prepare: false, fetchSize, consistency: this.consistency, ...(pageState ? { pageState } : {}) })) as unknown as Page
    } catch (error) { throw friendly(error, sql) }
  }

  private async read(sql: string): Promise<(string | null)[][]> {
    const out: (string | null)[][] = []
    let next: string | undefined
    do {
      const page = await this.page(sql, PAGE, next)
      out.push(...rowsOf(page))
      next = page.pageState ?? undefined
    } while (next)
    return out
  }

  /** Runs one piece of work at a time, and gives up on it when it is stopped. The server cannot be told to stop. */
  private async work<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.closed) throw new DbError('The connection was closed.', { code: 'CONNECTION_LOST' })
    if (this.running) throw new DbError('This tab is already running a query.', { code: 'BUSY' })
    const running = (this.running = new AbortController())
    const limit = this.options.profile.statementTimeoutMs
    const late = limit > 0 ? setTimeout(() => running.abort(new DbError(`Stopped after ${limit / 1000} seconds, the limit set for this connection.`, { code: 'TIMEOUT' })), limit) : null
    try {
      const stopped = new Promise<never>((_, reject) => running.signal.addEventListener('abort', () => reject(running.signal.reason as Error), { once: true }))
      stopped.catch(() => {})
      const done = job(running.signal)
      done.catch(() => {})
      return await Promise.race([done, stopped])
    } finally {
      if (late) clearTimeout(late)
      this.running = null
    }
  }

  async execute(sql: string, { maxRows }: ExecuteOptions): Promise<ResultSet[]> {
    if (/^(?:BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return []
    const started = performance.now()
    const set = emptyResult(sql)
    const words = tokenize(sql, 'cassandra').filter((t) => t.kind !== 'comment')
    // This is a word of cqlsh, the program that comes with the server, and not of the server itself.
    if (words[0]?.text.toUpperCase() === 'CONSISTENCY') {
      const wanted = words[1]?.text.toUpperCase().replaceAll('_', '')
      const level = wanted && Object.entries(types.consistencies).find(([k]) => k.toUpperCase() === wanted)
      if (wanted && !level) throw new DbError(`There is no consistency level ${words[1]!.text}. The usual ones are ONE, QUORUM, LOCAL_QUORUM and ALL.`)
      if (level) this.consistency = level[1] as types.consistencies
      set.notices.push(`Queries in this tab use the consistency level ${Object.entries(types.consistencies).find(([, v]) => v === this.consistency)![0].replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}.`)
      return [set]
    }
    try {
      await this.work(async (signal) => {
        let size = 0
        let next: string | undefined
        do {
          const page = await this.page(sql, Math.min(Math.max(maxRows + 1, 1), PAGE), next)
          signal.throwIfAborted()
          if (page.info?.warnings && !next) set.notices.push(...page.info.warnings)
          if (page.columns) set.columns = page.columns.map(columnOf)
          for (const row of rowsOf(page)) {
            // The server never says how many rows a statement changed, except for one with a condition.
            if (set.columns[0]?.name === '[applied]') set.affected = (set.affected ?? 0) + (row[0] === 'true' ? 1 : 0)
            if (set.rows.length >= maxRows || size > MAX_RESULT_CHARS) { set.truncated = true; break }
            const cells = row.map(clip)
            for (const c of cells) size += cellSize(c)
            set.rows.push(cells)
          }
          next = page.pageState ?? undefined
        } while (next && !set.truncated)
      })
    } catch (error) {
      if (!(error instanceof DbError && error.info.code === 'CANCELLED')) throw error
      set.cancelled = true
    }
    if (words[0]?.text.toUpperCase() === 'USE' && !set.cancelled) this.database = this.client.keyspace
    set.durationMs = performance.now() - started
    return [set]
  }

  /** One page of a table. The server goes on from where a page ended, so a page further on needs those before it. */
  async browse(sql: string, offset: number, limit: number): Promise<{ result: ResultSet; hasMore: boolean }> {
    const started = performance.now()
    const set = emptyResult(sql)
    if (this.pages.sql !== sql || offset === 0) this.pages = { sql, starts: new Map() }
    const { starts } = this.pages
    const from = Math.max(0, ...[...starts.keys()].filter((n) => n <= offset))
    let hasMore = false
    await this.work(async (signal) => {
      let at = from
      let next = starts.get(from)
      do {
        const page = await this.page(sql, at < offset ? Math.min(offset - at, PAGE) : limit + offset - at, next)
        signal.throwIfAborted()
        if (page.columns) set.columns = page.columns.map(columnOf)
        const rows = rowsOf(page)
        if (at >= offset) set.rows.push(...rows.map((r) => r.map(clip)))
        at += rows.length
        next = page.pageState ?? undefined
        if (next) starts.set(at, next)
      } while (next && at < offset + limit)
      // There can be a mark for a next page that turns out to be empty.
      hasMore = next !== undefined && rowsOf(await this.page(sql, 1, next)).length > 0
    })
    set.durationMs = performance.now() - started
    return { result: set, hasMore }
  }

  /** Adds rows, several at a time. Those that were saved stay when one is refused. */
  async insertAll(statements: string[]): Promise<void> {
    let saved = 0
    let failed: unknown
    await this.work(async (signal) => {
      const queue = statements.values()
      await Promise.all(Array.from({ length: Math.min(TOGETHER, statements.length) }, async () => {
        for (const sql of queue) {
          if (failed || signal.aborted) return
          try { await this.page(sql, 1); saved++ } catch (error) { failed ??= error }
        }
      }))
    }).catch((error: unknown) => { failed = error })
    if (!failed) return
    const { message, info } = failed instanceof DbError ? failed : { message: (failed as Error).message, info: {} as { code?: string } }
    throw new PartlySaved(message, info.code ? { code: info.code } : {}, saved)
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    let next: string | undefined
    let named = false
    do {
      const page = await this.page(sql, PAGE, next)
      signal.throwIfAborted()
      if (!page.columns) throw new DbError('Only queries that return rows can be exported.')
      if (!named) { named = true; await sink.columns(page.columns.map(columnOf)) }
      const rows: Cell[][] = rowsOf(page)
      if (rows.length) await sink.rows(rows)
      signal.throwIfAborted()
      next = page.pageState ?? undefined
    } while (next)
  }

  cancel(): Promise<void> {
    this.running?.abort(new DbError('Cancelled.', { code: 'CANCELLED' }))
    return Promise.resolve()
  }

  async useDatabase(database: string): Promise<void> {
    if (database === this.database) return
    await this.page(`USE ${name(database)}`, 1)
    this.database = database
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.running?.abort(new DbError('The connection was closed.', { code: 'CONNECTION_LOST' }))
    await this.client.shutdown().catch(() => {})
    this.door?.close()
  }

  async serverInfo(): Promise<ServerInfo> {
    const [own, virtual] = await Promise.all([this.read('SELECT keyspace_name FROM system_schema.keyspaces'), this.read('SELECT keyspace_name FROM system_virtual_schema.keyspaces').catch(() => [])])
    return {
      version: this.version, flavor: this.scylla ? 'ScyllaDB' : 'Cassandra', encrypted: this.encrypted, database: this.database,
      databases: [...own, ...virtual].map((r) => r[0]!).sort(), schemas: [], atomic: false,
    }
  }

  /** The catalog of the tables that the server makes up as they are read is kept elsewhere. */
  private catalogOf(schema: string): string { return /^system_(?:views|virtual_schema)$/.test(schema) ? 'system_virtual_schema' : 'system_schema' }

  async listObjects(schema: string): Promise<DbObject[]> {
    const where = `WHERE keyspace_name = ${string(schema)}`
    const from = this.catalogOf(schema)
    const none = (): (string | null)[][] => []
    const [tables, views, functions, aggregates] = await Promise.all([
      this.read(`SELECT table_name FROM ${from}.tables ${where}`),
      this.read(`SELECT view_name FROM system_schema.views ${where}`).catch(none),
      this.read(`SELECT function_name, argument_types FROM system_schema.functions ${where}`).catch(none),
      this.read(`SELECT aggregate_name, argument_types FROM system_schema.aggregates ${where}`).catch(none),
    ])
    const object = (kind: DbObject['kind']) => ([n, signature]: (string | null)[]): DbObject =>
      ({ name: n!, kind, rowEstimate: null, sizeBytes: null, ...(kind === 'function' ? { signature: (signature ?? '[]').slice(1, -1).replaceAll("'", '') } : {}) })
    return [...tables.map(object('table')), ...views.map(object('materialized view')), ...[...functions, ...aggregates].map(object('function'))]
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const of = `WHERE keyspace_name = ${string(schema)} AND table_name = ${string(table)}`
    const virtual = this.catalogOf(schema) !== 'system_schema'
    const [columns, indexes, views] = await Promise.all([
      this.read(`SELECT column_name, type, kind, position, clustering_order FROM ${this.catalogOf(schema)}.columns ${of}`),
      virtual ? [] : this.read(`SELECT index_name, kind, options FROM system_schema.indexes ${of}`).catch(() => []),
      virtual ? [] : this.read(`SELECT view_name FROM system_schema.views WHERE keyspace_name = ${string(schema)} AND view_name = ${string(table)}`).catch(() => []),
    ])
    if (!columns.length) throw new DbError(`There is no table ${table} in ${schema}.`, { code: 'NOT_FOUND' })
    const RANK: Record<string, number> = { partition_key: 0, clustering: 1, static: 2, regular: 3 }
    columns.sort((a, b) => RANK[a[2]!]! - RANK[b[2]!]! || Number(a[3]) - Number(b[3]) || (a[0]! < b[0]! ? -1 : 1))
    const part = (kind: string): (string | null)[][] => columns.filter((c) => c[2] === kind)
    const counters = columns.some((c) => c[1] === 'counter')
    const kind = views.length ? 'materialized view' as const : 'table' as const
    const key = [...part('partition_key'), ...part('clustering')].map((c) => c[0]!)
    return {
      schema, name: table, kind,
      columns: columns.map(([n, type, role]): TableColumn => {
        const primaryKey = role === 'partition_key' || role === 'clustering'
        return {
          name: n!, type: type!, kind: cqlKind(type!), nullable: !primaryKey, default: null, primaryKey, generated: role === 'static', autoIncrement: primaryKey && /^(?:time)?uuid$/.test(type!),
          comment: role === 'partition_key' ? 'Partition key' : role === 'clustering' ? 'Clustering key' : role === 'static' ? 'Static, one value for the whole partition' : '',
        }
      }),
      indexes: [
        ...keyIndexes(part('partition_key').map((c) => c[0]!), part('clustering').map((c) => `${c[0]}${c[4] === 'desc' ? ' (descending)' : ''}`)),
        ...indexes.map(([n, method, options]) => ({
          name: n!, unique: false, primary: false, columns: [/'target': '((?:[^']|'')*)'/.exec(options ?? '')?.[1]?.replaceAll("''", "'") ?? ''],
          method: /'class_name': '(?:[\w.]*\.)?(\w+)'/.exec(options ?? '')?.[1] ?? method!.toLowerCase(),
        })),
      ],
      foreignKeys: [], referencedBy: [],
      // A counter can only be added to, and never written.
      rowKey: kind === 'table' && !counters && !virtual ? key : [],
    }
  }

  async diagram(schema: string): Promise<Diagram> {
    const columns = await this.columnsOf(schema)
    return { tables: [...columns].map(([n, list]) => ({ name: n, columns: list.map((c) => ({ name: c.name, type: c.type, primaryKey: c.key })) })), keys: [] }
  }

  async columnNames(schema: string): Promise<Record<string, string[]>> {
    return Object.fromEntries([...(await this.columnsOf(schema))].map(([n, list]) => [n, list.map((c) => c.name)]))
  }

  private async columnsOf(schema: string): Promise<Map<string, { name: string; type: string; key: boolean }[]>> {
    const rows = await this.read(`SELECT table_name, column_name, type, kind, position FROM ${this.catalogOf(schema)}.columns WHERE keyspace_name = ${string(schema)}`)
    const RANK: Record<string, number> = { partition_key: 0, clustering: 1 }
    rows.sort((a, b) => (RANK[a[3]!] ?? 2) - (RANK[b[3]!] ?? 2) || Number(a[4]) - Number(b[4]))
    const out = new Map<string, { name: string; type: string; key: boolean }[]>()
    for (const [table, column, type, kind] of rows) out.set(table!, [...(out.get(table!) ?? []), { name: column!, type: type!, key: kind! in RANK }])
    return out
  }

  async definition(schema: string, { name: object, kind, signature }: Pick<DbObject, 'name' | 'kind' | 'signature' | 'table'>): Promise<string> {
    const of = `${name(schema)}.${name(object)}`
    if (kind === 'function') {
      const found = await this.described(`DESCRIBE FUNCTION ${of}`).catch(() => this.described(`DESCRIBE AGGREGATE ${of}`))
      const all = found.split('\n\n').filter((s) => s.trim())
      const args = (signature ?? '').replace(/\s/g, '')
      return all.find((s) => args && s.replace(/\s/g, '').includes(args)) ?? found
    }
    try { return await this.described(`DESCRIBE ${kind === 'materialized view' ? 'MATERIALIZED VIEW' : 'TABLE'} ${of}`) } catch {
      // Servers before 4.0 leave this to the program that asks.
      const detail = await this.describeTable(schema, object)
      const keys = detail.indexes.filter((i) => i.primary).map((i) => i.columns)
      const plain = (columns: string[]): string => columns.map((c) => name(c.replace(/ \(descending\)$/, ''))).join(', ')
      const order = keys[1]?.some((c) => c.endsWith(' (descending)')) ? ` WITH CLUSTERING ORDER BY (${keys[1].map((c) => `${plain([c])} ${c.endsWith(' (descending)') ? 'DESC' : 'ASC'}`).join(', ')})` : ''
      const own = [
        `CREATE TABLE ${of} (`, ...detail.columns.map((c) => `    ${name(c.name)} ${c.type}${c.generated ? ' static' : ''},`),
        `    PRIMARY KEY (${keys[0]!.length > 1 ? `(${plain(keys[0]!)})` : plain(keys[0]!)}${keys[1] ? `, ${plain(keys[1])}` : ''})`, `)${order};`,
      ]
      return [...own, ...detail.indexes.filter((i) => !i.primary && !/custom/i.test(i.method)).map((i) => `\nCREATE INDEX ${name(i.name)} ON ${of} (${i.columns.join(', ')});`)].join('\n')
    }
  }

  private async described(sql: string): Promise<string> {
    const rows = await this.read(sql)
    if (!rows.length) throw new DbError('That object no longer exists.', { code: 'NOT_FOUND' })
    return rows.map((r) => r[3]).join('\n\n')
  }
}

const rowsOf = ({ rows, columns }: Page): (string | null)[][] => (rows ?? []).map((row) => row.values().map((v, i) => cqlText(v, columns![i]!.type)))
