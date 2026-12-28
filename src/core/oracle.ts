import { connect as tcp } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import type { Duplex } from 'node:stream'
import oracledb, { type Connection, type ExecuteOptions as Settings, type Result, type ResultSet as Cursor } from 'oracledb'
import type { Diagram } from '../shared/diagram'
import { withoutBrackets } from '../shared/checks'
import { isBlock, lineCommand, namedUnit, unitOf } from '../shared/oracle'
import { judge, literal, qualified, quoteIdent } from '../shared/sql'
import type { Cell, DbErrorInfo, DbObject, ForeignKey, ObjectKind, ResultSet, ServerInfo, ServerProcess, TableColumn, TableDetail, TableIndex } from '../shared/types'
import { cellSize, clip, diagramOf, emptyResult, incomingKeys, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { DbError } from './errors'
import { columnOf, oracleKind, oracleText, way, type Described } from './oracleValues'
import { tlsOptions, type TlsOptions } from './tls'

const PAGE = 500
const q = (name: string): string => quoteIdent(name, 'oracle')
/** The server keeps NOT NULL as a check with a name of its own. */
const isNotNull = ([, body, generated]: (string | null)[]): boolean => generated === 'GENERATED NAME' && /^"(?:[^"]|"")+" IS NOT NULL$/.test(body ?? '')
/** Everything is read as text, and large values are read whole. The rest comes as it is and is written out in oracleValues. */
const FETCH: Settings = {
  fetchTypeHandler: ({ dbType }) => {
    if (dbType === oracledb.DB_TYPE_NUMBER || dbType === oracledb.DB_TYPE_CLOB || dbType === oracledb.DB_TYPE_NCLOB) return { type: oracledb.STRING }
    return dbType === oracledb.DB_TYPE_BLOB ? { type: oracledb.BUFFER } : undefined
  },
}

/** What the server says when it is asked for something, in shorter words where its own are hard to follow. */
const PLAIN: Record<string, [string, string]> = {
  'ORA-01017': ['The user name or password is wrong.', 'AUTHENTICATION_FAILED'],
  'ORA-01005': ['The server wants a password.', 'REQUIRED_PASSWORD'],
  'ORA-28000': ['This account is locked. Someone who manages the database can unlock it.', 'ACCOUNT_LOCKED'],
  'ORA-28001': ['The password of this account has expired. Change it first, for example with SQL*Plus.', 'PASSWORD_EXPIRED'],
  'ORA-01045': ['This user may not connect, because it has no CREATE SESSION right.', 'NO_SESSION_RIGHT'],
  'NJS-116': ['This account has a password in an old form that only Oracle\'s own programs can use. Setting the password again fixes it.', 'OLD_PASSWORD'],
  'ORA-01466': ['A table was changed only a moment ago, so it cannot be read in this transaction yet. Try again in a few seconds.', 'JUST_CHANGED'],
  'NJS-138': ['This server is older than Oracle 12.1, which is not supported.', 'TOO_OLD'],
}
const LOST = /^(?:ORA-(?:00028|01012|02396|03113|03114|03135|12537|12541|12547|12570)|NJS-(?:003|500|501|521))$/

interface OracleError extends Error { code?: string; errorNum?: number; offset?: number }
function friendly(error: unknown, sql = '', limit = 0): Error {
  if (error instanceof DbError || !(error instanceof Error)) return error instanceof Error ? error : new DbError(String(error))
  const { offset, cause } = error as OracleError
  if (cause instanceof DbError) return cause
  const code = (error as OracleError).code ?? /^(?:ORA|NJS|PLS|DPY)-\d+/.exec(error.message)?.[0] ?? ''
  if (!/^(?:ORA|NJS|PLS|TNS)-/.test(code)) return error
  if (PLAIN[code]) return new DbError(PLAIN[code][0], { code: PLAIN[code][1] })
  if (code === 'ORA-01013') return new DbError('Cancelled.', { code: 'CANCELLED' })
  if (code === 'NJS-123') return new DbError(`Stopped, because it took longer than the limit of ${limit / 1000} seconds for this connection.`, { code: 'TIMEOUT' })
  if (LOST.test(code)) return new DbError('The connection to the server was lost.', { code: 'CONNECTION_LOST' })
  if (code === 'NJS-098') return new DbError('A word after a colon, such as :id, is a value that has to be filled in first.', { code })
  const lines = error.message.split('\n').filter((l) => l && !/^Help: https?:/.test(l))
  const info: Omit<DbErrorInfo, 'message'> = { code }
  if (lines.length > 1) info.detail = lines.slice(1).map((l) => l.replace(/^ORA-\d+: /, '')).join(' ')
  // The place is counted in bytes. Without one, the server says 0, which can also be the real place.
  if (sql && offset !== undefined && (offset > 0 || code === 'ORA-00900')) info.position = Buffer.from(sql).subarray(0, offset).toString().length
  const at = /line (\d+), column (\d+)/.exec(error.message)
  if (sql && at && !info.position) info.position = place(sql, Number(at[1]), Number(at[2]))
  return new DbError(lines[0]!.replace(/^(?:ORA|NJS)-\d+: /, ''), info)
}

const place = (sql: string, line: number, column: number): number => sql.split('\n').slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0) + Math.max(0, column - 1)

/** Whether the listener at the other end wants TLS. A plain one hangs up on a greeting that it does not know. */
async function speaksTls(open: () => Promise<Duplex>, timeout: number): Promise<boolean> {
  const plain = await open()
  return new Promise((resolve) => {
    const socket = tlsConnect({ socket: plain as never, rejectUnauthorized: false })
    const done = (yes: boolean): void => { clearTimeout(timer); socket.destroy(); plain.destroy(); resolve(yes) }
    const timer = setTimeout(() => done(false), timeout)
    socket.once('secureConnect', () => done(true))
    socket.once('error', (error: NodeJS.ErrnoException) => done(/CERTIFICATE_REQUIRED|HANDSHAKE_FAILURE/.test(error.code ?? '')))
    socket.once('close', () => done(false))
    plain.once('error', () => done(false))
    plain.once('close', () => done(false))
  })
}

const PRIVILEGES: Record<string, number> = { SYSDBA: oracledb.SYSDBA, SYSOPER: oracledb.SYSOPER, SYSBACKUP: oracledb.SYSBACKUP, SYSDG: oracledb.SYSDG, SYSKM: oracledb.SYSKM, SYSRAC: oracledb.SYSRAC }

interface Made { connection: Connection; encrypted: boolean; service: string; cut: () => void }
async function dialServer({ profile, secrets, database, dial }: OpenOptions): Promise<Made> {
  const service = (database || profile.database).trim()
  if (!service) throw new DbError('Enter the service name, such as FREEPDB1 or ORCLPDB1.', { code: 'NO_SERVICE' })
  const host = profile.host.replace(/^\[|\]$/g, '')
  if (/[()=\s"]/.test(service + host)) throw new DbError('The host and the service name cannot have spaces or brackets.', { code: 'BAD_ADDRESS' })
  const tls = await tlsOptions(profile)
  const socket = (): Promise<Duplex> => dial ? dial() : new Promise((resolve, reject) => { const s = tcp({ host, port: profile.port }, () => resolve(s)); s.once('error', reject) })
  const role = /^(.+?)\s+as\s+(sys\w+)$/i.exec(profile.user.trim())
  const privilege = role ? PRIVILEGES[role[2]!.toUpperCase()] : undefined
  let late: NodeJS.Timeout | undefined
  let given = false
  let last: Duplex | null = null
  const cut = (): void => void last?.destroy()
  const attempt = async (safe: TlsOptions | null, name: string): Promise<Connection> => {
    const connectString = `(DESCRIPTION=(ADDRESS=(PROTOCOL=${safe ? 'tcps' : 'tcp'})(HOST=${host})(PORT=${profile.port}))(CONNECT_DATA=(${name}=${service})))`
    const made = way.run({ tls: safe, host, dial: async () => (last = await socket()) }, () => oracledb.getConnection({ user: role ? role[1]! : profile.user, password: secrets.password ?? '', connectString, ...(privilege === undefined ? {} : { privilege }) }))
    // One that arrives after the wait is over is not used.
    void made.then((c) => { if (given) void c.close({ drop: true }).catch(() => {}) }, () => {})
    return made
  }
  const work = async (): Promise<Made> => {
    const safe = tls && (profile.tls.mode !== 'prefer' || (await speaksTls(socket, Math.min(4000, profile.connectTimeoutMs)))) ? tls : null
    try {
      return { connection: await attempt(safe, 'SERVICE_NAME'), encrypted: safe !== null, service, cut }
    } catch (error) {
      if (!/ORA-12514|NJS-518|ORA-12504/.test((error as Error).message)) throw error
      // Older databases are known by a SID instead.
      const connection = await attempt(safe, 'SID').catch(() => null)
      if (connection) return { connection, encrypted: safe !== null, service, cut }
      throw new DbError(`The server has no service or SID named ${service}.`, { code: 'NO_SERVICE', hint: 'The database may also still be starting.' })
    }
  }
  const silent = new Promise<never>((_, reject) => { late = setTimeout(() => { given = true; reject(new DbError('The server did not answer in time. It may be behind a VPN or a firewall.', { code: 'ETIMEDOUT' })) }, profile.connectTimeoutMs) })
  try {
    return await Promise.race([work(), silent])
  } finally {
    clearTimeout(late)
  }
}

/** The app asks for values in this form, and compares them as text in it. */
const FORMATS = [
  `NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS'`, `NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF'`, `NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM'`, `NLS_NUMERIC_CHARACTERS = '.,'`,
]
export const TYPE = `CASE WHEN c.data_type_owner IS NOT NULL AND c.data_type_owner <> 'PUBLIC' AND c.data_type <> 'XMLTYPE' THEN c.data_type_owner || '.' || c.data_type
  WHEN c.data_type IN ('VARCHAR2', 'CHAR') THEN LOWER(c.data_type) || '(' || c.char_length || CASE c.char_used WHEN 'C' THEN ' char' END || ')'
  WHEN c.data_type IN ('NVARCHAR2', 'NCHAR') THEN LOWER(c.data_type) || '(' || c.char_length || ')'
  WHEN c.data_type = 'RAW' THEN 'raw(' || c.data_length || ')'
  WHEN c.data_type = 'FLOAT' THEN 'float(' || c.data_precision || ')'
  WHEN c.data_type = 'NUMBER' AND c.data_precision IS NULL AND c.data_scale = 0 THEN 'integer'
  WHEN c.data_type = 'NUMBER' AND c.data_precision IS NOT NULL THEN 'number(' || c.data_precision || CASE WHEN c.data_scale <> 0 THEN ',' || c.data_scale END || ')'
  ELSE LOWER(c.data_type) END`
/** Tables that the server keeps for itself, next to those of the user. */
export const OWN = (name: string): string => `${name} NOT LIKE 'BIN$%' AND ${name} NOT LIKE 'DR$%' AND ${name} NOT LIKE 'MLOG$\\_%' ESCAPE '\\' AND ${name} NOT LIKE 'RUPD$\\_%' ESCAPE '\\'`

export class OracleSession implements DbSession {
  private closed = false
  private running = false
  /** Whether a read-only transaction has begun, and nothing has been read in it. */
  private fresh = false
  private cancelRequested = false
  private open = false
  private plans = 0
  readonly transactionFailed = false

  private constructor(private readonly connection: Connection, private readonly encrypted: boolean, private readonly service: string, private readonly user: string, private readonly limit: number, private readonly cut: () => void) {}

  static async open(options: OpenOptions): Promise<OracleSession> {
    let connection: Connection | null = null
    try {
      const made = await dialServer(options)
      connection = made.connection
      connection.callTimeout = 0
      connection.module = 'Storelight'
      await connection.execute(`ALTER SESSION SET ${FORMATS.join(' ')}`)
      await connection.execute('BEGIN DBMS_OUTPUT.ENABLE(NULL); END;')
      const user = await connection.execute<[string]>(`SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') FROM DUAL`)
      const session = new OracleSession(connection, made.encrypted, made.service, user.rows![0]![0], options.profile.statementTimeoutMs, made.cut)
      if (session.limit > 0) connection.callTimeout = session.limit
      return session
    } catch (error) {
      void connection?.close({ drop: true }).catch(() => {})
      const failed = friendly(error)
      const { profile } = options
      if (failed instanceof DbError && /^NJS-5\d\d$/.test(failed.info.code ?? '')) {
        // The driver puts an address and an id around what went wrong with the network.
        const network = /\b(E[A-Z]{4,}|CERT_\w+|certificate|self.signed|unable to verify)\b/.exec((error as Error).message)
        if (network) throw Object.assign(new Error((error as Error).message.split('\n').at(-1)), /^E[A-Z]/.test(network[1]!) ? { code: network[1] } : {})
        throw new DbError(`${profile.host}:${profile.port} did not answer as an Oracle server.`, { code: failed.info.code!, detail: failed.message })
      }
      throw failed
    }
  }

  get alive(): boolean { return !this.closed && this.connection.isHealthy() }
  get inTransaction(): boolean { return this.open }

  /** Sends one statement, and hands its rows to `take` until that says it has enough. */
  private async send(sql: string, take: (part: { columns?: Described[]; rows?: unknown[][] }) => boolean | Promise<boolean>, first = PAGE): Promise<Result<unknown>> {
    if (!this.alive) throw new DbError('The connection to the server was lost.', { code: 'CONNECTION_LOST' })
    if (this.running) throw new DbError('This tab is already running a statement.', { code: 'BUSY' })
    this.running = true
    this.cancelRequested = false
    try {
      const ask = () => this.connection.execute(sql, [], { ...FETCH, resultSet: true, autoCommit: !this.open, fetchArraySize: Math.min(first, PAGE), prefetchRows: Math.min(first, PAGE) })
      let result: Awaited<ReturnType<typeof ask>>
      for (let tries = 0; ; tries++) {
        try {
          result = await ask()
          break
        } catch (error) {
          // A read-only transaction cannot see a table that is only seconds old. While nothing has been read, it can start again a little later.
          if ((error as OracleError).code !== 'ORA-01466' || !this.fresh || tries > 5 || this.cancelRequested) throw error
          await new Promise((done) => setTimeout(done, 1000))
          await this.connection.rollback()
          await this.connection.execute('SET TRANSACTION READ ONLY')
        }
      }
      this.fresh = false
      const cursors: Cursor<unknown>[] = [...(result.resultSet ? [result.resultSet] : []), ...((result.implicitResults as Cursor<unknown>[] | undefined) ?? [])]
      try {
        for (const cursor of cursors) {
          let more = await take({ columns: cursor.metaData as Described[] })
          while (more) {
            const rows = await cursor.getRows(PAGE)
            if (!rows.length) break
            more = await take({ rows: rows as unknown[][] })
          }
        }
      } finally {
        for (const cursor of cursors) await cursor.close().catch(() => {})
      }
      return result
    } catch (error) {
      if (this.cancelRequested) throw new DbError('Cancelled.', { code: 'CANCELLED' })
      if (!this.connection.isHealthy()) this.closed = true
      throw friendly(error, sql, this.limit)
    } finally {
      this.running = false
    }
  }

  async execute(given: string, { maxRows }: ExecuteOptions): Promise<ResultSet[]> {
    const done = emptyResult(given)
    // Oracle opens a transaction by itself with the first change, so this only stops each one from being saved at once.
    if (given === 'BEGIN') { this.open = true; return [done] }
    if (/^START TRANSACTION/i.test(given)) {
      this.open = true
      if (/READ ONLY/i.test(given)) {
        await this.send('SET TRANSACTION READ ONLY', () => false)
        this.fresh = true
      }
      return [done]
    }
    const line = lineCommand(given)
    if (line && 'run' in line) return this.execute(line.run, { maxRows })
    if (line && 'describe' in line) return this.describe(line.describe, maxRows)
    if (line) return [{ ...done, notices: ['This line is only for Oracle\'s own programs, so it was left out.'] }]
    const plan = /^EXPLAIN (?!PLAN\b)/.exec(given)
    if (plan) return this.explain(given.slice(plan[0].length), maxRows)
    const { verb, effect } = judge(given, 'oracle')
    const started = performance.now()
    const sets: ResultSet[] = []
    let size = 0
    const result = await this.send(given, ({ columns, rows }) => {
      if (columns) { sets.push({ ...emptyResult(given), columns: columns.map(columnOf) }); return true }
      const set = sets.at(-1)!
      for (const row of rows!) {
        if (set.rows.length >= maxRows || size > MAX_RESULT_CHARS) { set.truncated = true; return false }
        const cells = row.map((v, i) => clip(oracleText(v, set.columns[i]!.kind)))
        for (const cell of cells) size += cellSize(cell)
        set.rows.push(cells)
      }
      return true
    }, maxRows + 1)
    if (verb === 'COMMIT' || (verb === 'ROLLBACK' && !/\bto\b/i.test(given)) || effect === 'schema') this.open = false
    if (/^set\s+transaction\b/i.test(given)) this.open = true
    if (!sets.length) sets.push({ ...done, affected: /^(?:INSERT|UPDATE|DELETE|MERGE)$/.test(verb) ? (result.rowsAffected ?? 0) : null, ...(result.lastRowid && verb === 'INSERT' ? { rowid: result.lastRowid } : {}) })
    if (isBlock(given) || verb === 'CALL') sets[0]!.notices.push(...(await this.printed()))
    if (result.warning) sets[0]!.notices.push(await this.mistakes(given))
    for (const set of sets) set.durationMs = performance.now() - started
    return sets
  }

  /** The columns of a table, as `DESC` shows them. */
  private async describe({ schema, name }: { schema: string | null; name: string }, maxRows: number): Promise<ResultSet[]> {
    const owner = schema ? literal(schema, 'text', 'oracle') : `SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')`
    const table = literal(name, 'text', 'oracle')
    const from = (o: string, t: string): string => `SELECT c.column_name AS name, ${TYPE} AS type, DECODE(c.nullable, 'N', 'No', 'Yes') AS "NULL" FROM all_tab_cols c WHERE c.owner = ${o} AND c.table_name = ${t} AND c.hidden_column = 'NO' ORDER BY c.column_id`
    const sets = await this.execute(from(owner, table), { maxRows })
    if (sets[0]!.rows.length || schema) return sets
    // Without a schema, the name can also be a synonym that everyone has.
    const [synonym] = await this.read(`SELECT table_owner, table_name FROM all_synonyms WHERE synonym_name = :1 AND owner IN (SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA'), 'PUBLIC') ORDER BY DECODE(owner, 'PUBLIC', 1, 0)`, [name])
    if (!synonym) throw new DbError(`There is no table or view with the name ${name}.`, { code: 'NOT_FOUND' })
    return this.execute(from(literal(synonym[0]!, 'text', 'oracle'), literal(synonym[1]!, 'text', 'oracle')), { maxRows })
  }

  /** What a block wrote with DBMS_OUTPUT. */
  private async printed(): Promise<string[]> {
    const lines: string[] = []
    for (;;) {
      const { outBinds } = await this.connection.execute<{ lines: string[]; n: number }>('BEGIN DBMS_OUTPUT.GET_LINES(:lines, :n); END;', {
        lines: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 32_767, maxArraySize: 100 }, n: { dir: oracledb.BIND_INOUT, type: oracledb.NUMBER, val: 100 },
      })
      lines.push(...outBinds!.lines.slice(0, outBinds!.n).map((l) => l ?? ''))
      if (outBinds!.n < 100 || lines.length >= 1000) return lines
    }
  }

  /** A routine is saved even when it does not compile, and the server only mentions that. */
  private async mistakes(sql: string): Promise<string> {
    const unit = unitOf(sql)
    if (!unit) return 'It was saved, but it does not compile.'
    const rows = await this.read(`SELECT line, position, text FROM all_errors WHERE owner = NVL(:1, SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')) AND name = :2 AND type = :3 AND attribute = 'ERROR' AND message_number > 0 ORDER BY sequence`, [unit.schema, unit.name, unit.type]).catch(() => [])
    return `${unit.name} was saved, but it does not compile.${rows.slice(0, 5).map(([line, column, text]) => ` Line ${line}, column ${column}: ${text!.replace(/^PLS-\d+: /, '').replace(/\.?$/, '.')}`).join('')}`
  }

  /** A plan is written to a table of the session, and read from there. */
  private async explain(sql: string, maxRows: number): Promise<ResultSet[]> {
    const id = `storelight${++this.plans}`
    const open = this.open
    // The rows of the plan table must not be saved together with someone's changes, and are gone at the end of the session.
    this.open = true
    try {
      await this.send(`EXPLAIN PLAN SET STATEMENT_ID = '${id}' FOR ${sql}`, () => false)
      return await this.execute(`SELECT id, parent_id, operation, options, object_name, cardinality, cost, access_predicates, filter_predicates FROM plan_table WHERE statement_id = '${id}' ORDER BY id`, { maxRows })
    } finally {
      this.open = open
      if (!open && this.alive) await this.connection.rollback().catch(() => {})
    }
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const abort = (): void => void this.cancel()
    signal.addEventListener('abort', abort, { once: true })
    let kinds: ReturnType<typeof columnOf>[] | null = null
    try {
      await this.send(sql, async ({ columns, rows }) => {
        if (columns) {
          if (kinds) return false
          await sink.columns(kinds = columns.map(columnOf))
          return true
        }
        const cells: Cell[][] = rows!.map((row) => row.map((v, i) => oracleText(v, kinds![i]!.kind)))
        await sink.rows(cells)
        signal.throwIfAborted()
        return true
      })
      if (!kinds) throw new DbError('Only statements that return rows can be exported.')
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  async cancel(): Promise<void> {
    if (!this.running) return
    this.cancelRequested = true
    await this.connection.break().catch(() => {})
    // A few things, such as a wait inside a block, do not hear it.
    setTimeout(() => { if (this.running && this.cancelRequested) { this.closed = true; this.cut() } }, 5000).unref()
  }

  useDatabase(): Promise<void> { return Promise.resolve() }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    // What was not committed is taken back by the server.
    await Promise.race([this.connection.close({ drop: true }).catch(() => {}), new Promise((done) => setTimeout(done, 1000).unref())])
    this.cut()
  }

  private async read(sql: string, binds: (string | null)[] = []): Promise<(string | null)[][]> {
    if (!this.alive) throw new DbError('The connection to the server was lost.', { code: 'CONNECTION_LOST' })
    try {
      const { rows, metaData } = await this.connection.execute<unknown[]>(sql, binds, { ...FETCH, maxRows: 0, fetchArraySize: PAGE })
      const kinds = metaData!.map((m) => columnOf(m as Described).kind)
      return rows!.map((row) => row.map((v, i) => oracleText(v, kinds[i]!)))
    } catch (error) { throw friendly(error, sql, this.limit) }
  }

  async serverInfo(): Promise<ServerInfo> {
    // The schemas that came with the server are of little use to most, so they go last.
    const users = await this.read(`SELECT username FROM all_users WHERE oracle_maintained = 'N' OR username IN ('SYS', 'SYSTEM') ORDER BY oracle_maintained, username`)
    const schemas = [this.user, ...users.map((r) => r[0]!).filter((u) => u !== this.user)]
    return { version: this.connection.oracleServerVersionString, flavor: 'Oracle', encrypted: this.encrypted, database: this.service, databases: [this.service], schemas }
  }

  async listObjects(schema: string): Promise<DbObject[]> {
    const objects = await this.read(
      `SELECT o.object_name, o.object_type, t.num_rows, t.blocks * 8192, g.table_name FROM all_objects o
       LEFT JOIN all_tables t ON o.object_type = 'TABLE' AND t.owner = o.owner AND t.table_name = o.object_name
       LEFT JOIN all_triggers g ON o.object_type = 'TRIGGER' AND g.owner = o.owner AND g.trigger_name = o.object_name
       WHERE o.owner = :1 AND o.object_type IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW', 'PROCEDURE', 'FUNCTION', 'PACKAGE', 'TRIGGER') AND o.secondary = 'N' AND ${OWN('o.object_name')}
       ORDER BY o.object_name`, [schema],
    )
    const parameters = /^SYS(?:TEM)?$/.test(schema) ? [] : await this.read(
      `SELECT object_name, argument_name, data_type, in_out FROM all_arguments WHERE owner = :1 AND package_name IS NULL AND data_level = 0 AND data_type IS NOT NULL AND position > 0 ORDER BY object_name, position`, [schema],
    )
    const signatures = new Map<string, string[]>()
    for (const [routine, name, type, way] of parameters) signatures.set(routine!, [...(signatures.get(routine!) ?? []), `${name}${way === 'IN' ? '' : ` ${way === 'OUT' ? 'OUT' : 'IN OUT'}`} ${type}`])
    // A materialized view keeps its rows in a table with the same name.
    const kept = new Set(objects.filter((o) => o[1] === 'MATERIALIZED VIEW').map((o) => o[0]))
    const place: Partial<Record<ObjectKind, number>> = { package: 1, procedure: 1, function: 1, trigger: 2 }
    return objects.filter(([name, type]) => !(type === 'TABLE' && kept.has(name))).map(([name, type, rows, size, table]): DbObject => {
      const kind = type!.toLowerCase() as ObjectKind
      return {
        name: name!, kind, rowEstimate: rows === null ? null : Number(rows), sizeBytes: size === null ? null : Number(size),
        ...(kind === 'procedure' || kind === 'function' ? { signature: (signatures.get(name!) ?? []).join(', ') } : {}), ...(kind === 'trigger' ? { table: table ?? '' } : {}),
      }
    }).sort((a, b) => (place[a.kind] ?? 0) - (place[b.kind] ?? 0))
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const at = [schema, table]
    const look = (): Promise<(string | null)[][]> => this.read(`SELECT MAX(CASE object_type WHEN 'MATERIALIZED VIEW' THEN 'materialized view' WHEN 'VIEW' THEN 'view' WHEN 'TABLE' THEN 'table' END) KEEP (DENSE_RANK FIRST ORDER BY object_type) FROM all_objects WHERE owner = :1 AND object_name = :2 AND object_type IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW')`, at)
    // While others make and drop objects, the server can miss one that is there.
    const kind = ((await look())[0]?.[0] ?? (await look())[0]?.[0] ?? null) as ObjectKind | null
    if (!kind) throw new DbError(`${schema}.${table} no longer exists.`, { code: 'NOT_FOUND' })
    const columns = await this.read(
      `SELECT c.column_name, ${TYPE}, c.nullable, c.data_default, c.identity_column, c.virtual_column, m.comments
       FROM all_tab_cols c LEFT JOIN all_col_comments m ON m.owner = c.owner AND m.table_name = c.table_name AND m.column_name = c.column_name
       WHERE c.owner = :1 AND c.table_name = :2 AND c.hidden_column = 'NO' ORDER BY c.column_id`, at,
    )
    const indexRows = await this.read(
      `SELECT NVL(k.constraint_name, i.index_name), i.uniqueness, k.constraint_type, LOWER(i.index_type), i.status, NVL((SELECT x.column_name FROM all_tab_cols x WHERE x.owner = i.table_owner AND x.table_name = i.table_name AND x.column_name = c.column_name AND x.hidden_column = 'NO'), c.column_name), i.owner
       FROM all_indexes i JOIN all_ind_columns c ON c.index_owner = i.owner AND c.index_name = i.index_name
       LEFT JOIN all_constraints k ON k.owner = i.table_owner AND k.table_name = i.table_name AND k.index_name = i.index_name AND k.constraint_type IN ('P', 'U')
       WHERE i.table_owner = :1 AND i.table_name = :2 AND i.index_type <> 'LOB' ORDER BY CASE k.constraint_type WHEN 'P' THEN 0 ELSE 1 END, 1, c.column_position`, at,
    )
    const fkRows = await this.read(
      `SELECT k.constraint_name, a.column_name, r.owner, r.table_name, b.column_name, k.delete_rule
       FROM all_constraints k JOIN all_constraints r ON r.owner = k.r_owner AND r.constraint_name = k.r_constraint_name
       JOIN all_cons_columns a ON a.owner = k.owner AND a.constraint_name = k.constraint_name JOIN all_cons_columns b ON b.owner = r.owner AND b.constraint_name = r.constraint_name AND b.position = a.position
       WHERE k.owner = :1 AND k.table_name = :2 AND k.constraint_type = 'R' ORDER BY k.constraint_name, a.position`, at,
    )
    const checkRows = kind === 'table' ? await this.read(`SELECT constraint_name, search_condition, generated FROM all_constraints WHERE owner = :1 AND table_name = :2 AND constraint_type = 'C' ORDER BY constraint_name`, at) : []
    const incoming = await this.read(
      `SELECT k.constraint_name, k.owner, k.table_name, a.column_name, b.column_name
       FROM all_constraints r JOIN all_constraints k ON k.r_owner = r.owner AND k.r_constraint_name = r.constraint_name AND k.constraint_type = 'R'
       JOIN all_cons_columns a ON a.owner = k.owner AND a.constraint_name = k.constraint_name JOIN all_cons_columns b ON b.owner = r.owner AND b.constraint_name = r.constraint_name AND b.position = a.position
       WHERE r.owner = :1 AND r.table_name = :2 AND r.constraint_type IN ('P', 'U') ORDER BY k.owner, k.table_name, k.constraint_name, a.position`, at,
    )
    const indexes = new Map<string, TableIndex & { usable: boolean }>()
    for (const [name, unique, constraint, method, status, column] of indexRows) {
      const index = indexes.get(name!) ?? { name: name!, columns: [], unique: unique === 'UNIQUE' || constraint !== null, primary: constraint === 'P', method: method!, usable: status !== 'UNUSABLE', ...(constraint ? { constraint: true } : {}) }
      if (!index.columns.includes(column!)) index.columns.push(column!)
      indexes.set(name!, index)
    }
    const keys = new Map<string, ForeignKey>()
    for (const [name, column, refSchema, refTable, refColumn, onDelete] of fkRows) {
      const key = keys.get(name!) ?? { name: name!, columns: [], refSchema: refSchema!, refTable: refTable!, refColumns: [], onUpdate: 'NO ACTION', onDelete: onDelete! }
      key.columns.push(column!)
      key.refColumns.push(refColumn!)
      keys.set(name!, key)
    }
    const all = [...indexes.values()]
    const primary = all.find((i) => i.primary)
    const cols = columns.map(([name, type, nullable, value, identity, virtual, comment]): TableColumn => ({
      name: name!, type: type!, kind: oracleKind(type!), nullable: nullable === 'Y', default: identity === 'YES' ? null : (/^null$/i.test(value?.trim() ?? '') ? null : value?.trim() || null), primaryKey: primary?.columns.includes(name!) ?? false,
      generated: virtual === 'YES' && value !== null, // XML has a hidden column behind it, and no value here.
      autoIncrement: identity === 'YES', comment: comment ?? '',
    }))
    const required = new Set(cols.filter((c) => !c.nullable).map((c) => c.name))
    const key = primary ?? all.find((i) => i.unique && i.usable && /^normal/.test(i.method) && i.columns.every((c) => required.has(c)))
    return { schema, name: table, kind, columns: cols, indexes: all.map(({ usable: _usable, ...index }) => index), foreignKeys: [...keys.values()],
      ...(kind === 'table' ? { checks: checkRows.filter((r) => !isNotNull(r)).map(([name, sql]) => ({ name: name!, sql: withoutBrackets(sql ?? '', 'oracle') })) } : {}), referencedBy: incomingKeys(incoming), rowKey: kind === 'table' ? (key?.columns ?? []) : [] }
  }

  async diagram(schema: string): Promise<Diagram> {
    return diagramOf(
      await this.read(
        `SELECT c.table_name, c.column_name, ${TYPE}, CASE WHEN p.column_name IS NULL THEN '0' ELSE '1' END
         FROM all_tab_cols c JOIN all_tables t ON t.owner = c.owner AND t.table_name = c.table_name AND t.secondary = 'N' AND t.nested = 'NO' AND ${OWN('t.table_name')}
         LEFT JOIN (SELECT k.owner, k.table_name, x.column_name FROM all_constraints k JOIN all_cons_columns x ON x.owner = k.owner AND x.constraint_name = k.constraint_name WHERE k.constraint_type = 'P' AND k.owner = :1) p ON p.owner = c.owner AND p.table_name = c.table_name AND p.column_name = c.column_name
         WHERE c.owner = :2 AND c.hidden_column = 'NO' ORDER BY c.table_name, c.column_id`, [schema, schema],
      ),
      await this.read(
        `SELECT k.constraint_name, k.table_name, a.column_name, r.table_name, b.column_name
         FROM all_constraints k JOIN all_constraints r ON r.owner = k.r_owner AND r.constraint_name = k.r_constraint_name
         JOIN all_cons_columns a ON a.owner = k.owner AND a.constraint_name = k.constraint_name JOIN all_cons_columns b ON b.owner = r.owner AND b.constraint_name = r.constraint_name AND b.position = a.position
         WHERE k.owner = :1 AND r.owner = :2 AND k.constraint_type = 'R' ORDER BY k.table_name, k.constraint_name, a.position`, [schema, schema],
      ),
    )
  }

  async columnNames(schema: string): Promise<Record<string, string[]>> {
    const rows = await this.read(`SELECT table_name, column_name FROM all_tab_cols WHERE owner = :1 AND hidden_column = 'NO' AND ${OWN('table_name')} ORDER BY table_name, column_id`, [schema])
    const out: Record<string, string[]> = Object.create(null)
    for (const [table, name] of rows) (out[table!] ??= []).push(name!)
    return { ...out }
  }

  /** The text of a routine as it was saved, with the schema put before its name. */
  private async source(schema: string, name: string, type: string): Promise<string | null> {
    const lines = await this.read('SELECT text FROM all_source WHERE owner = :1 AND name = :2 AND type = :3 ORDER BY line', [schema, name, type])
    if (!lines.length) return null
    const text = lines.map((l) => l[0] ?? '').join('').trim()
    if (/\bwrapped\b/i.test(text.slice(0, 300))) throw new DbError('This code is wrapped, which hides it from everyone.')
    return namedUnit(text, schema, name)
  }

  async definition(schema: string, object: Pick<DbObject, 'name' | 'kind' | 'signature' | 'table'>): Promise<string> {
    const { name, kind } = object
    const gone = new DbError(`${name} no longer exists, or you may not see how it is made.`, { code: 'NOT_FOUND' })
    if (kind === 'package') {
      const spec = await this.source(schema, name, 'PACKAGE')
      if (!spec) throw gone
      const body = await this.source(schema, name, 'PACKAGE BODY')
      return body ? `${spec}\n/\n\n${body}\n/` : spec
    }
    if (kind === 'procedure' || kind === 'function' || kind === 'trigger') {
      const text = await this.source(schema, name, kind.toUpperCase())
      if (!text) throw gone
      return text
    }
    if (kind === 'view') {
      const [row] = await this.read('SELECT text FROM all_views WHERE owner = :1 AND view_name = :2', [schema, name])
      if (!row) throw gone
      const columns = await this.read(`SELECT column_name FROM all_tab_cols WHERE owner = :1 AND table_name = :2 AND hidden_column = 'NO' ORDER BY column_id`, [schema, name])
      return `CREATE OR REPLACE VIEW ${qualified(schema, name, 'oracle')} (${columns.map((c) => q(c[0]!)).join(', ')}) AS\n${row[0]?.trim() ?? ''}`
    }
    if (kind === 'materialized view') {
      const [row] = await this.read('SELECT query, build_mode, refresh_method, refresh_mode FROM all_mviews WHERE owner = :1 AND mview_name = :2', [schema, name])
      if (!row) throw gone
      return `CREATE MATERIALIZED VIEW ${qualified(schema, name, 'oracle')}\nBUILD ${row[1]} REFRESH ${row[2]} ON ${row[3]} AS\n${row[0]!.trim()}`
    }
    return this.tableText(schema, name)
  }

  private async tableText(schema: string, name: string): Promise<string> {
    const detail = await this.describeTable(schema, name)
    const table = qualified(schema, name, 'oracle')
    const at = [schema, name]
    const checks = await this.read(`SELECT constraint_name, search_condition, generated FROM all_constraints WHERE owner = :1 AND table_name = :2 AND constraint_type = 'C' ORDER BY constraint_name`, at)
    const identity = new Map((await this.read(`SELECT column_name, generation_type FROM all_tab_identity_cols WHERE owner = :1 AND table_name = :2`, at)).map((r) => [r[0]!, r[1]!]))
    const virtual = new Map((await this.read(`SELECT column_name, data_default FROM all_tab_cols WHERE owner = :1 AND table_name = :2 AND virtual_column = 'YES' AND hidden_column = 'NO'`, at)).map((r) => [r[0]!, r[1]!]))
    const expressions = await this.read(`SELECT e.index_name, e.column_position, e.column_expression, c.descend FROM all_ind_expressions e JOIN all_ind_columns c ON c.index_owner = e.index_owner AND c.index_name = e.index_name AND c.column_position = e.column_position WHERE e.table_owner = :1 AND e.table_name = :2`, at)
    const [about] = await this.read(`SELECT comments FROM all_tab_comments WHERE owner = :1 AND table_name = :2`, at)
    const names = (list: string[]): string => list.map(q).join(', ')
    const lines = detail.columns.map((c) => {
      const what = virtual.has(c.name) ? `GENERATED ALWAYS AS (${virtual.get(c.name)!.trim()}) VIRTUAL` : `${c.type}${identity.has(c.name) ? ` GENERATED ${identity.get(c.name)} AS IDENTITY` : c.default ? ` DEFAULT ${c.default}` : ''}${c.nullable ? '' : ' NOT NULL'}`
      return `  ${q(c.name)} ${what}`
    })
    const named = (constraint: string, words: string): string => (/^SYS_C\d+$/.test(constraint) ? `  ${words}` : `  CONSTRAINT ${q(constraint)} ${words}`)
    for (const i of detail.indexes.filter((x) => x.constraint)) lines.push(named(i.name, `${i.primary ? 'PRIMARY KEY' : 'UNIQUE'} (${names(i.columns)})`))
    for (const k of detail.foreignKeys) lines.push(named(k.name, `FOREIGN KEY (${names(k.columns)}) REFERENCES ${qualified(k.refSchema, k.refTable, 'oracle')} (${names(k.refColumns)})${k.onDelete === 'NO ACTION' ? '' : ` ON DELETE ${k.onDelete}`}`))
    for (const row of checks) if (!isNotNull(row)) lines.push(named(row[0]!, `CHECK (${row[1]})`))
    const text = (value: string): string => `'${value.replaceAll("'", "''")}'`
    return [
      '-- Rebuilt from the catalog. Storage, partitions, triggers and rights are not included.',
      `CREATE TABLE ${table} (\n${lines.join(',\n')}\n);`,
      ...detail.indexes.filter((i) => !i.constraint).map((i) => {
        const parts = i.columns.map((c, n) => { const e = expressions.find((x) => x[0] === i.name && Number(x[1]) === n + 1); return e ? `${e[2]}${e[3] === 'DESC' ? ' DESC' : ''}` : q(c) })
        return `CREATE ${i.unique ? 'UNIQUE ' : /bitmap/.test(i.method) ? 'BITMAP ' : ''}INDEX ${qualified(schema, i.name, 'oracle')} ON ${table} (${parts.join(', ')});`
      }),
      ...(about?.[0] ? [`COMMENT ON TABLE ${table} IS ${text(about[0])};`] : []),
      ...detail.columns.filter((c) => c.comment).map((c) => `COMMENT ON COLUMN ${table}.${q(c.name)} IS ${text(c.comment)};`),
    ].join('\n')
  }

  async processes(): Promise<ServerProcess[]> {
    const rows = await this.read(
      `SELECT s.sid, s.serial#, s.username, s.machine, s.program, s.status, s.service_name, s.last_call_et, s.blocking_session, CASE WHEN s.state = 'WAITING' AND s.wait_class <> 'Idle' THEN s.event END, CASE WHEN s.taddr IS NULL THEN 0 ELSE 1 END, DBMS_LOB.SUBSTR(a.sql_fulltext, 4000, 1)
       FROM v$session s LEFT JOIN v$sql a ON a.sql_id = s.sql_id AND a.child_number = s.sql_child_number WHERE s.type = 'USER' AND s.sid <> SYS_CONTEXT('USERENV', 'SID') ORDER BY s.last_call_et DESC`,
    ).catch((error: unknown) => {
      if (error instanceof DbError && error.info.code === 'ORA-00942') throw new DbError(`${this.user} may not see what the server is running.`, { code: 'NO_RIGHT', hint: 'Someone who manages the database can allow it with: GRANT SELECT_CATALOG_ROLE TO the user.' })
      throw error
    })
    return rows.map(([sid, serial, user, machine, program, status, service, seconds, blocker, wait, transaction, sql]): ServerProcess => ({
      id: `${sid},${serial}`, user: user ?? '', from: machine ?? '', app: program ?? '', database: service ?? '', state: status === 'ACTIVE' ? 'running' : transaction === '1' ? 'transaction' : 'idle',
      detail: wait ?? '', seconds: Number(seconds), sql: sql ?? '', blockedBy: blocker ? rows.filter((r) => r[0] === blocker).map((r) => `${r[0]},${r[1]}`) : [],
    }))
  }

  async stopProcess(now: ServerProcess, what: 'query' | 'connection'): Promise<void> {
    const id = String(now.id)
    if (!/^\d+,\d+$/.test(id)) throw new DbError('This connection cannot be stopped.')
    await this.send(`ALTER SYSTEM ${what === 'query' ? 'CANCEL SQL' : 'KILL SESSION'} '${id}'${what === 'query' ? '' : ' IMMEDIATE'}`, () => false)
  }

  /** The key of a row that was just added, from the address that the server gave for it. */
  async keyAt(rowid: string, detail: TableDetail, columns: string[]): Promise<(string | null)[] | null> {
    if (!/^[\w+/*]+$/.test(rowid)) return null
    return (await this.read(`SELECT ${columns.map(q).join(', ')} FROM ${qualified(detail.schema, detail.name, 'oracle')} WHERE ROWID = :1`, [rowid]))[0] ?? null
  }
}
