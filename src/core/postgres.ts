import type { Duplex } from 'node:stream'
import pg from 'pg'
import Cursor from 'pg-cursor'
import type { Diagram } from '../shared/diagram'
import { withoutBrackets } from '../shared/checks'
import { judge, literal, qualified, quoteIdent } from '../shared/sql'
import type {
  Cell, ColumnKind, DbObject, ForeignKey, ObjectKind, ResultColumn, ResultSet, ServerInfo, TableCheck, TableColumn, TableDetail, TableIndex,
} from '../shared/types'
import {
  cellSize, clip, diagramOf, emptyResult, incomingKeys, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink,
} from './driver'
import { triggerKey } from '../shared/routines'
import { DbError } from './errors'
import { tlsOptions, type TlsOptions } from './tls'

const BOOL = 16
export const KINDS: Record<number, ColumnKind> = {
  [BOOL]: 'boolean', 17: 'binary', 20: 'number', 21: 'number', 23: 'number', 26: 'number', 700: 'number',
  701: 'number', 1700: 'number', 114: 'json', 3802: 'json', 1082: 'temporal', 1083: 'temporal',
  1114: 'temporal', 1184: 'temporal', 1266: 'temporal', 4000: 'json', 18: 'text', 19: 'text', 25: 'text', 1042: 'text', 1043: 'text',
}
const bool = (v: string): string => (v === 't' ? 'true' : v === 'f' ? 'false' : v)
const keep = (v: string): string => v
/** Every value is left as the text PostgreSQL sent. */
const RAW_TYPES = { getTypeParser: (oid: number) => (oid === BOOL ? bool : keep) } as unknown as pg.CustomTypesConfig

interface Field {
  name: string
  dataTypeID: number
  tableID: number
  columnID: number
}

async function dialServer(options: OpenOptions): Promise<{ client: pg.Client; encrypted: boolean }> {
  const { profile, secrets, database } = options
  const attempt = async (tls: TlsOptions | null): Promise<pg.Client> => {
    const stream: Duplex | undefined = await options.dial?.()
    const config: pg.ClientConfig = {
      host: profile.host,
      port: profile.port,
      user: profile.user,
      // An empty string keeps pg from picking up PGPASSWORD or ~/.pgpass.
      password: secrets.password ?? '',
      database: database || profile.database || (profile.engine === 'redshift' ? 'dev' : 'postgres'),
      ssl: tls ?? false,
      connectionTimeoutMillis: profile.connectTimeoutMs,
      keepAlive: true,
      application_name: 'Storelight',
    }
    if (stream) config.stream = () => stream
    const client = new pg.Client(config)
    client.on('error', () => {})
    try {
      await client.connect()
      return client
    } catch (error) {
      void client.end().catch(() => {})
      throw error
    }
  }
  const tls = await tlsOptions(profile)
  if (!tls) return { client: await attempt(null), encrypted: false }
  try {
    return { client: await attempt(tls), encrypted: true }
  } catch (error) {
    if (!/does not support SSL/i.test((error as Error).message)) throw error
    if (profile.tls.mode !== 'prefer') {
      throw new DbError('This server does not support encrypted connections.', { code: 'TLS_UNSUPPORTED' })
    }
    return { client: await attempt(null), encrypted: false }
  }
}

export class PostgresSession implements DbSession {
  private dead = false
  private tellGone = (): void => {}
  /** Comes when the server goes away, which the driver does not tell everything that waits for it. */
  private readonly gone = new Promise<void>((resolve) => { this.tellGone = resolve })
  private running = false
  private cancelRequested = false
  private cancelling: Promise<void> | null = null
  private notices: string[] = []
  private readonly typeNames = new Map<number, string>()
  /** Told of each notice as it comes, and not only at the end of the statement. */
  heard: ((message: string) => void) | null = null

  protected constructor(
    private readonly client: pg.Client,
    protected readonly options: OpenOptions,
    protected readonly encrypted: boolean,
    private readonly pid: number,
  ) {
    const died = (): void => {
      this.dead = true
      this.tellGone()
    }
    client.on('error', died)
    client.on('end', died)
    client.on('notice', (notice) => {
      this.heard?.(notice.message ?? '')
      if (this.notices.length < 100) this.notices.push(`${notice.severity ?? 'NOTICE'}: ${notice.message ?? ''}`)
    })
  }

  static async open(options: OpenOptions): Promise<PostgresSession> {
    const { client, encrypted } = await dialServer(options)
    try {
      const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      const session = new this(client, options, encrypted, rows[0]!.pid)
      const { readOnly, statementTimeoutMs } = options.profile
      // Redshift has no such setting. There the statements themselves are looked at, as they are everywhere.
      if (readOnly && options.profile.engine !== 'redshift') await client.query('SET default_transaction_read_only = on')
      if (statementTimeoutMs > 0) await client.query(`SET statement_timeout = ${Math.trunc(statementTimeoutMs)}`)
      return session
    } catch (error) {
      void client.end().catch(() => {})
      throw error
    }
  }

  get alive(): boolean {
    return !this.dead
  }

  private get status(): string | null {
    return (this.client as unknown as { getTransactionStatus(): string | null }).getTransactionStatus()
  }

  get inTransaction(): boolean {
    return this.status === 'T' || this.status === 'E'
  }

  get transactionFailed(): boolean {
    return this.status === 'E'
  }

  async execute(sql: string, { maxRows }: ExecuteOptions): Promise<ResultSet[]> {
    const { verb } = judge(sql, this.options.profile.engine)
    this.begin()
    const started = performance.now()
    const set = emptyResult(sql)
    let fields: Field[] = []
    try {
      if (['SELECT', 'VALUES', 'TABLE'].includes(verb)) {
        fields = await this.readCursor(sql, maxRows, set)
      } else {
        const result = await this.client.query({ text: sql, rowMode: 'array', types: RAW_TYPES })
        fields = result.fields ?? []
        const rows = (result.rows ?? []) as (string | null)[][]
        set.truncated = rows.length > maxRows
        set.rows = rows.slice(0, maxRows).map((row) => row.map(clip))
        set.affected = fields.length ? null : result.rowCount
      }
    } catch (error) {
      if (!this.dead) await Promise.race([this.client.query('').catch(() => {}), this.gone]) // Waits until the server is ready again.
      if (this.cancelRequested && (error as { code?: string }).code === '57014') {
        throw new DbError('Cancelled.', { code: 'CANCELLED' })
      }
      throw error
    } finally {
      await this.cancelling?.catch(() => {})
      set.cancelled = this.cancelRequested
      this.finish()
    }
    set.durationMs = performance.now() - started
    set.notices = this.notices
    set.columns = await this.describeFields(fields)
    return [set]
  }

  /**
   * Sends a short query as one message, and gives its rows. Functions that wait in the server for something else, such
   * as those of its debugger, give up when anything more arrives from here, as it does when rows are read bit by bit.
   */
  async ask(sql: string): Promise<(string | null)[][]> {
    const lost = this.gone.then((): never => { throw new DbError('The connection to the server was lost.', { code: 'CONNECTION_LOST' }) })
    const { rows } = await Promise.race([this.client.query({ text: sql, rowMode: 'array', types: RAW_TYPES }), lost])
    return rows as (string | null)[][]
  }

  private async readCursor(sql: string, maxRows: number, set: ResultSet): Promise<Field[]> {
    const cursor = this.client.query(new Cursor<(string | null)[]>(sql, [], { rowMode: 'array', types: RAW_TYPES }))
    let fields: Field[] = []
    let size = 0
    for (;;) {
      const want = Math.min(500, maxRows + 1 - set.rows.length)
      const rows = await new Promise<(string | null)[][]>((resolve, reject) => {
        void this.gone.then(() => reject(new DbError('The connection to the server was lost.', { code: 'CONNECTION_LOST' })))
        cursor.read(want, (error, batch, result) => {
          if (error) reject(error)
          else {
            if (result?.fields) fields = result.fields
            resolve(batch)
          }
        })
      })
      for (const row of rows) {
        const cells = row.map(clip)
        for (const cell of cells) size += cellSize(cell)
        set.rows.push(cells)
      }
      if (set.rows.length > maxRows || size > MAX_RESULT_CHARS) {
        set.truncated = true
        set.rows.length = Math.min(set.rows.length, maxRows)
        break
      }
      if (rows.length < want) break
    }
    await cursor.close()
    return fields
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    this.begin()
    const abort = (): void => void this.requestCancel()
    signal.addEventListener('abort', abort, { once: true })
    const cursor = this.client.query(new Cursor<(string | null)[]>(sql, [], { rowMode: 'array', types: RAW_TYPES }))
    try {
      let first = true
      for (;;) {
        let fields: Field[] = []
        const rows = await new Promise<(string | null)[][]>((resolve, reject) => {
          void this.gone.then(() => reject(new DbError('The connection to the server was lost.', { code: 'CONNECTION_LOST' })))
          cursor.read(500, (error, batch, result) => {
            if (error) reject(error)
            else {
              fields = result?.fields ?? []
              resolve(batch)
            }
          })
        })
        signal.throwIfAborted()
        if (first) {
          if (fields.length === 0) throw new DbError('Only statements that return rows can be exported.')
          await sink.columns(fields.map((f) => this.column(f)))
          first = false
        }
        if (rows.length) await sink.rows(rows as Cell[][])
        if (rows.length < 500) break
      }
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
      if (!this.dead) await Promise.race([cursor.close().catch(() => {}), this.gone])
      await this.cancelling?.catch(() => {})
      this.finish()
    }
  }

  async cancel(): Promise<void> {
    if (!this.running) return
    this.cancelRequested = true
    await this.requestCancel()
  }

  private begin(): void {
    if (this.dead) throw new DbError('The connection to the server was lost.', { code: 'CONNECTION_LOST' })
    if (this.running) throw new DbError('This tab is already running a statement.', { code: 'BUSY' })
    this.running = true
    this.cancelRequested = false
    this.cancelling = null
    this.notices = []
  }

  private finish(): void {
    this.running = false
    this.cancelling = null
  }

  private requestCancel(): Promise<void> {
    this.cancelling ??= (async () => {
      try {
        const { client } = await dialServer(this.options)
        await client.query('SELECT pg_cancel_backend($1)', [this.pid]).finally(() => client.end())
      } catch {
        this.abandon()
      }
    })()
    return this.cancelling
  }

  private column(field: Field): ResultColumn {
    return {
      name: field.name,
      type: this.typeNames.get(field.dataTypeID) ?? '',
      kind: KINDS[field.dataTypeID] ?? 'other',
      ...(field.tableID && field.columnID > 0 ? { origin: { schema: '', table: String(field.tableID), column: String(field.columnID) } } : {}),
    }
  }

  private async describeFields(fields: Field[]): Promise<ResultColumn[]> {
    const unknown = [...new Set(fields.map((f) => f.dataTypeID))].filter((oid) => !this.typeNames.has(oid))
    // A failed transaction rejects every query, and names are only cosmetic.
    if (unknown.length && !this.dead) {
      try {
        const { rows } = await this.client.query<{ oid: string; name: string }>(
          `SELECT oid::text, pg_catalog.format_type(oid, NULL) AS name FROM pg_catalog.pg_type WHERE oid IN (${unknown.map(Number).join(',')})`,
        )
        for (const row of rows) this.typeNames.set(Number(row.oid), row.name)
      } catch {
        // Columns are shown without a type name.
      }
    }
    return fields.map((f) => this.column(f))
  }

  useDatabase(): Promise<void> {
    return Promise.reject(new DbError('PostgreSQL needs a new connection to change database.'))
  }

  async listen(channels: string[], ready: () => void, heard: (channel: string, text: string) => void): Promise<never> {
    const lost = new Promise<never>((_, reject) => this.client.once('end', () => reject(new DbError('The server closed the connection.', { code: 'CONNECTION_LOST' }))))
    lost.catch(() => {})
    this.client.on('notification', (n) => heard(n.channel, n.payload ?? ''))
    await this.client.query(channels.map((c) => `LISTEN ${quoteIdent(c, 'postgres')}`).join('; '))
    ready()
    return lost
  }

  /** Drops the connection at once, whatever the server is doing with it. */
  abandon(): void {
    this.dead = true
    ;(this.client as unknown as { connection: { stream: Duplex } }).connection.stream.destroy()
  }

  async close(): Promise<void> {
    if (this.dead) return
    this.dead = true
    const socket = (this.client as unknown as { connection: { stream: Duplex } }).connection.stream
    const timer = setTimeout(() => socket.destroy(), 1500)
    await this.client.end().catch(() => {})
    clearTimeout(timer)
  }

  protected async read(sql: string): Promise<(string | null)[][]> {
    const [set] = await this.execute(sql, { maxRows: 200_000 })
    return set!.rows as (string | null)[][]
  }

  async serverInfo(): Promise<ServerInfo> {
    const [info] = await this.read(`SELECT current_setting('server_version'), current_database()`)
    const databases = await this.read(
      `SELECT datname FROM pg_catalog.pg_database WHERE NOT datistemplate AND has_database_privilege(datname, 'CONNECT') ORDER BY datname`,
    )
    const schemas = await this.read(
      `SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname !~ '^pg_(toast|temp)'
       ORDER BY nspname IN ('pg_catalog', 'information_schema'), nspname <> 'public', nspname`,
    )
    return {
      version: info?.[0] ?? '',
      flavor: 'PostgreSQL',
      encrypted: this.encrypted,
      database: info?.[1] ?? '',
      databases: databases.map((r) => r[0]!),
      schemas: schemas.map((r) => r[0]!),
    }
  }

  async listObjects(schema: string): Promise<DbObject[]> {
    const s = literal(schema, 'text', 'postgres')
    const relations = await this.read(
      `SELECT c.relname, c.relkind::text, c.reltuples::bigint::text,
              CASE WHEN c.relkind IN ('r', 'm') THEN pg_catalog.pg_total_relation_size(c.oid)::text END
       FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = ${s} AND c.relkind IN ('r', 'p', 'v', 'm', 'f') ORDER BY c.relname`,
    )
    const routines = await this.read(
      `SELECT p.proname, p.prokind::text, pg_catalog.pg_get_function_identity_arguments(p.oid)
       FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = ${s} AND p.prokind IN ('f', 'p') ORDER BY p.proname`,
    )
    const triggers = await this.read(
      `SELECT t.tgname, c.relname FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = ${s} AND NOT t.tgisinternal ORDER BY t.tgname, c.relname`,
    )
    return [
      ...relations.map(([name, relkind, tuples, size]): DbObject => ({
        name: name!,
        kind: relkind === 'v' ? 'view' : relkind === 'm' ? 'materialized view' : 'table',
        // -1 means the table has never been analysed.
        rowEstimate: relkind === 'v' || Number(tuples) < 0 ? null : Number(tuples),
        sizeBytes: size === null || size === undefined ? null : Number(size),
      })),
      ...routines.map(([name, prokind, args]): DbObject => ({
        name: name!, kind: prokind === 'p' ? 'procedure' : 'function', signature: args ?? '', rowEstimate: null, sizeBytes: null,
      })),
      ...triggers.map(([name, table]): DbObject => ({ name: name!, kind: 'trigger', table: table!, rowEstimate: null, sizeBytes: null })),
    ]
  }

  private async relation(schema: string, table: string): Promise<{ oid: string; kind: ObjectKind }> {
    const [row] = await this.read(
      `SELECT c.oid::text, c.relkind::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = ${literal(schema, 'text', 'postgres')} AND c.relname = ${literal(table, 'text', 'postgres')} AND c.relkind IN ('r', 'p', 'v', 'm', 'f')`,
    )
    if (!row) throw new DbError(`${schema}.${table} no longer exists.`, { code: 'NOT_FOUND' })
    return { oid: row[0]!, kind: row[1] === 'v' ? 'view' : row[1] === 'm' ? 'materialized view' : 'table' }
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const { oid, kind } = await this.relation(schema, table)
    const columns = await this.read(
      `SELECT a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod), a.atttypid::text, a.attnotnull,
              pg_catalog.pg_get_expr(d.adbin, d.adrelid), a.attidentity::text, a.attgenerated::text,
              pg_catalog.col_description(a.attrelid, a.attnum)
       FROM pg_catalog.pg_attribute a
       LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = ${oid} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
    )
    // Keys and columns come back one per row, so no name ever needs to be parsed.
    const indexRows = await this.read(
      `SELECT i.relname, x.indisprimary, x.indisunique AND x.indpred IS NULL AND x.indexprs IS NULL AND x.indisvalid AND x.indimmediate,
              x.indisunique, am.amname, pg_catalog.pg_get_indexdef(x.indexrelid, k.n, true), a.attname,
              EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.conindid = x.indexrelid AND c.conrelid = x.indrelid)
       FROM pg_catalog.pg_index x
       JOIN pg_catalog.pg_class i ON i.oid = x.indexrelid
       JOIN pg_catalog.pg_am am ON am.oid = i.relam
       CROSS JOIN LATERAL generate_series(1, x.indnkeyatts) AS k(n)
       LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = x.indkey[k.n - 1] AND a.attnum > 0
       WHERE x.indrelid = ${oid} ORDER BY x.indisprimary DESC, i.relname, k.n`,
    )
    const fkRows = await this.read(
      `SELECT c.conname, a.attname, fn.nspname, fc.relname, fa.attname, c.confupdtype::text, c.confdeltype::text
       FROM pg_catalog.pg_constraint c
       CROSS JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(col, ref, n)
       JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.col
       JOIN pg_catalog.pg_class fc ON fc.oid = c.confrelid
       JOIN pg_catalog.pg_namespace fn ON fn.oid = fc.relnamespace
       JOIN pg_catalog.pg_attribute fa ON fa.attrelid = c.confrelid AND fa.attnum = k.ref
       WHERE c.conrelid = ${oid} AND c.contype = 'f' ORDER BY c.conname, k.n`,
    )

    const checkRows = await this.read(
      `SELECT conname, pg_catalog.pg_get_constraintdef(oid), coninhcount > 0 FROM pg_catalog.pg_constraint WHERE conrelid = ${oid} AND contype = 'c' ORDER BY conname`,
    )

    const incoming = await this.read(
      `SELECT c.conname, n.nspname, t.relname, a.attname, fa.attname
       FROM pg_catalog.pg_constraint c
       CROSS JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(col, ref, n)
       JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
       JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.col
       JOIN pg_catalog.pg_attribute fa ON fa.attrelid = c.confrelid AND fa.attnum = k.ref
       WHERE c.confrelid = ${oid} AND c.contype = 'f' AND c.conparentid = 0 ORDER BY n.nspname, t.relname, c.conname, k.n`,
    )

    const indexes = new Map<string, TableIndex & { usableKey: boolean }>()
    for (const [name, primary, usable, unique, method, expression, column, constraint] of indexRows) {
      const index = indexes.get(name!) ?? {
        name: name!, columns: [], unique: unique === 'true', primary: primary === 'true', method: method!, usableKey: usable === 'true',
        ...(constraint === 'true' ? { constraint: true } : {}),
      }
      index.columns.push(column ?? expression!)
      indexes.set(name!, index)
    }
    const actions: Record<string, string> = { a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' }
    const foreignKeys = new Map<string, ForeignKey>()
    for (const [name, column, refSchema, refTable, refColumn, onUpdate, onDelete] of fkRows) {
      const fk = foreignKeys.get(name!) ?? {
        name: name!, columns: [], refSchema: refSchema!, refTable: refTable!, refColumns: [],
        onUpdate: actions[onUpdate!] ?? '', onDelete: actions[onDelete!] ?? '',
      }
      fk.columns.push(column!)
      fk.refColumns.push(refColumn!)
      foreignKeys.set(name!, fk)
    }

    const all = [...indexes.values()]
    const primary = all.find((i) => i.primary)
    const cols = columns.map(([name, type, typeOid, notNull, def, identity, generated, comment]): TableColumn => ({
      name: name!,
      type: type!,
      kind: KINDS[Number(typeOid)] ?? 'other',
      nullable: notNull !== 'true',
      default: generated ? null : (def ?? null),
      primaryKey: primary?.columns.includes(name!) ?? false,
      generated: Boolean(generated) || identity === 'a',
      autoIncrement: Boolean(identity) || /^nextval\(/.test(def ?? ''),
      comment: comment ?? '',
    }))
    const required = new Set(cols.filter((c) => !c.nullable).map((c) => c.name))
    const key = all.find((i) => i.primary && i.usableKey) ?? all.find((i) => i.usableKey && i.columns.every((c) => required.has(c)))
    return {
      schema,
      name: table,
      kind,
      columns: cols,
      indexes: all.map(({ usableKey: _usableKey, ...index }) => index),
      foreignKeys: [...foreignKeys.values()], referencedBy: incomingKeys(incoming),
      ...(kind === 'table' ? { checks: checkRows.map(([name, sql, inherited]): TableCheck => ({
        name: name!, sql: withoutBrackets(sql!.replace(/^CHECK\s*/i, '').replace(/(?:\s+(?:NOT VALID|NO INHERIT|NOT ENFORCED))+$/, ''), 'postgres'),
        ...(inherited === 'true' ? { fixed: 'It comes from the table that this one is a part of.' } : {}),
      })) } : {}),
      rowKey: key?.columns ?? [],
    }
  }

  async diagram(schema: string): Promise<Diagram> {
    const s = literal(schema, 'text', 'postgres')
    // Partitions repeat their parent, so only the parent is drawn.
    return diagramOf(
      await this.read(
        `SELECT c.relname, a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod),
                EXISTS (SELECT 1 FROM pg_catalog.pg_index x WHERE x.indrelid = c.oid AND x.indisprimary AND a.attnum = ANY (x.indkey))
         FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
         WHERE n.nspname = ${s} AND c.relkind IN ('r', 'p') AND NOT c.relispartition ORDER BY c.relname, a.attnum`,
      ),
      await this.read(
        `SELECT c.conname, t.relname, a.attname, r.relname, fa.attname
         FROM pg_catalog.pg_constraint c
         CROSS JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(col, ref, n)
         JOIN pg_catalog.pg_class t ON t.oid = c.conrelid AND NOT t.relispartition
         JOIN pg_catalog.pg_class r ON r.oid = c.confrelid AND r.relnamespace = t.relnamespace
         JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
         JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.col
         JOIN pg_catalog.pg_attribute fa ON fa.attrelid = c.confrelid AND fa.attnum = k.ref
         WHERE n.nspname = ${s} AND c.contype = 'f' AND c.conparentid = 0 ORDER BY t.relname, c.conname, k.n`,
      ),
    )
  }

  async columnNames(schema: string): Promise<Record<string, string[]>> {
    const rows = await this.read(
      `SELECT c.relname, a.attname FROM pg_catalog.pg_attribute a
       JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = ${literal(schema, 'text', 'postgres')} AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY c.relname, a.attnum`,
    )
    const out: Record<string, string[]> = Object.create(null)
    for (const [table, column] of rows) (out[table!] ??= []).push(column!)
    return { ...out }
  }

  async definition(schema: string, object: Pick<DbObject, 'name' | 'kind' | 'signature' | 'table'>): Promise<string> {
    if (object.kind === 'trigger') {
      const [row] = await this.read(
        `SELECT pg_catalog.pg_get_triggerdef(t.oid, true) FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE ${triggerKey(schema, object.table ?? '')} AND t.tgname = ${literal(object.name, 'text', 'postgres')} AND NOT t.tgisinternal`,
      )
      if (!row?.[0]) throw new DbError(`${object.name} no longer exists.`, { code: 'NOT_FOUND' })
      return row[0]
    }
    const name = qualified(schema, object.name, 'postgres')
    if (object.kind === 'procedure' || object.kind === 'function') {
      const [row] = await this.read(
        `SELECT pg_catalog.pg_get_functiondef(p.oid) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = ${literal(schema, 'text', 'postgres')} AND p.proname = ${literal(object.name, 'text', 'postgres')}
           AND pg_catalog.pg_get_function_identity_arguments(p.oid) = ${literal(object.signature ?? '', 'text', 'postgres')}`,
      )
      if (!row?.[0]) throw new DbError(`${object.name} no longer exists.`, { code: 'NOT_FOUND' })
      return row[0]
    }
    const { oid, kind } = await this.relation(schema, object.name)
    if (kind !== 'table') {
      const [row] = await this.read(`SELECT pg_catalog.pg_get_viewdef(${oid}::oid, true)`)
      return `CREATE ${kind === 'view' ? 'OR REPLACE VIEW' : 'MATERIALIZED VIEW'} ${name} AS\n${row?.[0] ?? ''}`
    }
    return this.tableDefinition(oid, name)
  }

  /** PostgreSQL has no SHOW CREATE TABLE, so the statement is rebuilt from the catalog. */
  private async tableDefinition(oid: string, name: string): Promise<string> {
    const columns = await this.read(
      `SELECT a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_catalog.pg_get_expr(d.adbin, d.adrelid),
              a.attidentity::text, a.attgenerated::text
       FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = ${oid} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
    )
    const constraints = await this.read(
      `SELECT conname, pg_catalog.pg_get_constraintdef(oid, true) FROM pg_catalog.pg_constraint
       WHERE conrelid = ${oid} AND contype IN ('p', 'u', 'f', 'c', 'x') ORDER BY array_position(ARRAY['p','u','f','c','x'], contype::text), conname`,
    )
    const indexes = await this.read(
      `SELECT pg_catalog.pg_get_indexdef(x.indexrelid) FROM pg_catalog.pg_index x
       WHERE x.indrelid = ${oid} AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.conindid = x.indexrelid AND c.conrelid = x.indrelid)
       ORDER BY 1`,
    )
    const [partition] = await this.read(`SELECT pg_catalog.pg_get_partkeydef(${oid}::oid)`)
    const lines = columns.map(([column, type, notNull, def, identity, generated]) => {
      let line = `  ${quoteIdent(column!, 'postgres')} ${type}`
      if (identity) line += ` GENERATED ${identity === 'a' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY`
      else if (generated) line += ` GENERATED ALWAYS AS (${def}) ${generated === 'v' ? 'VIRTUAL' : 'STORED'}`
      else if (def) line += ` DEFAULT ${def}`
      return notNull === 'true' ? `${line} NOT NULL` : line
    })
    for (const [constraint, body] of constraints) lines.push(`  CONSTRAINT ${quoteIdent(constraint!, 'postgres')} ${body}`)
    const tail = partition?.[0] ? ` PARTITION BY ${partition[0]}` : ''
    return [
      `-- Rebuilt from the catalog. Storage options, triggers, policies and grants are not included.`,
      `CREATE TABLE ${name} (\n${lines.join(',\n')}\n)${tail};`,
      ...indexes.map(([definition]) => `${definition};`),
    ].join('\n')
  }
}
