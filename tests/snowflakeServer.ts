import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api'
import { createHash, createPublicKey, createVerify, generateKeyPairSync, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'

/**
 * Stands in for Snowflake, written from its own description of the SQL API. Queries are answered by DuckDB, after the few
 * words that differ are exchanged. It is not Snowflake: what it accepts says nothing about what Snowflake does.
 */
interface Field { name: string; type: string; length?: number; precision?: number; scale?: number; nullable?: boolean }
interface Done { fields: Field[]; rows: (string | null)[][]; stats?: Record<string, number>; sql: string; ready: number; cancelled?: boolean; failed?: Failure; children?: string[] }
interface Column { name: string; type: string; 'null?'?: string; default?: string | null; 'primary key'?: string; comment?: string | null }
interface Failure { code: string; message: string }
class Refused extends Error { constructor(readonly code: string, message: string) { super(message) } }

const PART = 1000
const DATABASES = ['SHOP', 'Mixed', 'SNOWFLAKE']
const WAREHOUSES = ['SMALL_WH', 'BIG_WH']
const ROLES = ['READER', 'WRITER']

const TYPES: [RegExp, string][] = [[/\bNUMBER\b/g, 'DECIMAL'], [/\bTIMESTAMP_NTZ\b/g, 'TIMESTAMP'], [/\bTIMESTAMP_(?:TZ|LTZ)\b/g, 'TIMESTAMPTZ'], [/\bVARIANT\b/g, 'JSON'], [/\bBINARY\b/g, 'BLOB']]
/** Exchanges what Snowflake writes in its own way. */
function toDuck(sql: string): string {
  return sql.split(/('(?:[^'\\]|\\.|'')*')/).map((part, i) => {
    if (i % 2) return part.replace(/\\(.)/g, (_a, c: string) => ({ n: '\n', t: '\t', "'": "''" })[c] ?? c)
    let out = part.replace(/\/\/[^\n]*/g, '').replace(/PARSE_JSON\(([^()]*)\)/g, 'CAST($1 AS JSON)').replace(/TO_VARCHAR\(([^()]*)\)/g, 'CAST($1 AS VARCHAR)').replace(/TO_JSON\(([^()]*)\)/g, 'CAST($1 AS VARCHAR)').replace(/ COMMENT $/, ' COMMENT').replace(/\bAUTOINCREMENT START 1 INCREMENT 1/g, '')
    for (const [from, to] of TYPES) out = out.replace(from, to)
    return out
  }).join('').replace(/ COMMENT'(?:[^']|'')*'/g, '').replace(/FROM VALUES\s*([\s\S]*)$/, (_all, rows: string) => `FROM (VALUES ${rows}) AS v(${Array.from({ length: 9 }, (_, n) => `column${n + 1}`).slice(0, wide(rows)).join(', ')})`)
}
/** How many values the first of some rows has. */
function wide(rows: string): number {
  let depth = 0
  let count = 1
  for (const c of rows.replace(/'(?:[^']|'')*'/g, 'x')) {
    if (c === '(') depth++
    else if (c === ')' && --depth === 0) return count
    else if (c === ',' && depth === 1) count++
  }
  return count
}

function fieldOf(name: string, duck: string): Field {
  const number = /^DECIMAL\((\d+),(\d+)\)/.exec(duck)
  if (number) return { name, type: 'fixed', precision: Number(number[1]), scale: Number(number[2]), nullable: true }
  if (/INT/.test(duck)) return { name, type: 'fixed', precision: 38, scale: 0, nullable: true }
  const type = /DOUBLE|FLOAT/.test(duck) ? 'real' : /BOOL/.test(duck) ? 'boolean' : /TIMESTAMP WITH/.test(duck) ? 'timestamp_ltz' : /TIMESTAMP/.test(duck) ? 'timestamp_ntz' : /^DATE/.test(duck) ? 'date' : /^TIME/.test(duck) ? 'time' : /JSON/.test(duck) ? 'variant' : /BLOB/.test(duck) ? 'binary' : 'text'
  return { name, type, ...(type === 'text' ? { length: 16_777_216 } : {}), ...(/^time/.test(type) ? { scale: 9 } : {}), nullable: true }
}
function encode(type: string, value: unknown): string | null {
  if (value === null || value === undefined) return null
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value)
  if (type === 'date') return String(Date.parse(`${text}T00:00:00Z`) / 86_400_000)
  if (type.startsWith('timestamp')) return `${(Date.parse(`${text.replace(' ', 'T').replace(/\+00$/, '')}Z`) / 1000).toFixed(3)}000000`
  return text
}

export class FakeSnowflake {
  /** What the app asked for, in its own words. */
  readonly asked: { sql: string; body: Record<string, unknown>; query: Record<string, string> }[] = []
  readonly cancelled: string[] = []
  /** Whether the role may read what the account used. */
  seesUsage = true
  readonly token = `pat-${randomUUID()}`
  /** How many of the next answers say that the server is busy. */
  busy = 0
  /** Tables as DESCRIBE shows them, when more is known than the names and types. */
  readonly described = new Map<string, Column[]>()
  private readonly jobs = new Map<string, Done>()
  readonly keys = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
  private server!: Server
  private db!: DuckDBConnection

  get port(): number { return (this.server.address() as AddressInfo).port }

  async start(): Promise<this> {
    this.db = await (await DuckDBInstance.create(':memory:')).connect()
    await this.db.run("SET TimeZone = 'UTC'")
    for (const d of DATABASES) await this.db.run(`ATTACH ':memory:' AS "${d}"; CREATE SCHEMA "${d}"."PUBLIC"`)
    this.server = createServer((req, res) => {
      let text = ''
      req.on('data', (d) => { text += d }).on('end', () => void this.answer(req, res, text).catch((e: Error) => this.json(res, { code: (e as Refused).code ?? '000001', message: e.message, sqlState: '42000' }, 422)))
    })
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    return this
  }
  async stop(): Promise<void> { this.server.closeAllConnections(); await new Promise((r) => this.server.close(r)); this.db.closeSync() }
  /** Runs SQL of DuckDB, to put something there. */
  async put(sql: string): Promise<void> { await this.db.run(sql) }

  private json(res: ServerResponse, value: unknown, status = 200, packed = false): void {
    const text = JSON.stringify(value)
    res.writeHead(status, { 'content-type': 'application/json', ...(packed ? { 'content-encoding': 'gzip' } : {}) }).end(packed ? gzipSync(text) : text)
  }

  private signedIn(req: IncomingMessage): boolean {
    const given = (req.headers.authorization ?? '').replace('Bearer ', '')
    if (req.headers['x-snowflake-authorization-token-type'] === 'PROGRAMMATIC_ACCESS_TOKEN') return given === this.token
    const [head = '', body = '', signature = ''] = given.split('.')
    const claim = JSON.parse(Buffer.from(body, 'base64url').toString() || '{}') as { iss?: string; sub?: string; iat?: number; exp?: number }
    const print = createHash('sha256').update(createPublicKey(this.keys.publicKey).export({ type: 'spki', format: 'der' })).digest('base64')
    return createVerify('RSA-SHA256').update(`${head}.${body}`).verify(this.keys.publicKey, signature, 'base64url') && claim.sub === 'MYORG-SHOP.ASHA' && claim.iss === `MYORG-SHOP.ASHA.SHA256:${print}` && claim.exp! - claim.iat! <= 3600
  }

  private async answer(req: IncomingMessage, res: ServerResponse, text: string): Promise<void> {
    const url = new URL(req.url!, 'http://x')
    if (!this.signedIn(req)) return this.json(res, { code: '390144', message: 'JWT token is invalid.' }, 401)
    if (!req.headers['user-agent'] || req.headers.accept !== 'application/json') return this.json(res, { code: '391902', message: 'Unsupported header.' }, 400)
    const query = Object.fromEntries(url.searchParams)
    if (req.method === 'POST' && url.pathname === '/api/v2/statements') {
      const body = JSON.parse(text) as Record<string, unknown>
      this.asked.push({ sql: String(body['statement']), body, query })
      if (this.busy > 0) { this.busy--; return this.json(res, { code: '000503', message: 'Service unavailable' }, 503) }
      if (query['async'] !== 'true' || !query['requestId']) throw new Refused('391902', 'Ask in the background, with a number.')
      const handle = await this.begin(body)
      return this.json(res, { code: '333334', message: 'Asynchronous execution in progress. Use provided query id to perform query monitoring and management.', statementHandle: handle }, 202)
    }
    const [, handle, cancel] = /^\/api\/v2\/statements\/([^/]+)(\/cancel)?$/.exec(url.pathname) ?? []
    const job = this.jobs.get(handle ?? '')
    if (!job) return this.json(res, { code: '000709', message: `Statement ${handle} not found` }, 422)
    if (cancel) { this.cancelled.push(handle!); job.cancelled = true; return this.json(res, { code: '000604', message: 'successfully canceled', statementHandle: handle }) }
    if (job.cancelled) throw new Refused('000604', 'SQL execution canceled')
    if (job.failed) throw new Refused(job.failed.code, job.failed.message)
    if (job.ready > Date.now()) return this.json(res, { code: '333333', message: 'Statement executing', statementHandle: handle }, 202)
    const part = Number(query['partition'] ?? 0)
    const data = job.rows.slice(part * PART, (part + 1) * PART)
    if (part) return this.json(res, { data }, 200, true)
    const parts = Array.from({ length: Math.max(1, Math.ceil(job.rows.length / PART)) }, (_, i) => ({ rowCount: job.rows.slice(i * PART, (i + 1) * PART).length, uncompressedSize: 1 }))
    this.json(res, {
      code: '090001', sqlState: '00000', message: 'Statement executed successfully.', statementHandle: handle, ...(job.children ? { statementHandles: job.children } : {}),
      resultSetMetaData: { numRows: job.rows.length, format: 'jsonv2', partitionInfo: parts, rowType: job.fields }, data, ...(job.stats ? { stats: job.stats } : {}),
    })
  }

  private async begin(body: Record<string, unknown>): Promise<string> {
    const sql = String(body['statement'])
    const parameters = (body['parameters'] ?? {}) as Record<string, string>
    const all = sql.replace(/\$\$[\s\S]*?\$\$|'(?:[^'\\]|\\.)*'/g, (m) => m.replaceAll(';', '\u0001')).split(';').map((s) => s.replaceAll('\u0001', ';').trim()).filter(Boolean)
    const block = /^\s*(?:DECLARE|BEGIN\s+\w)/i.test(sql) && /\bEND;?\s*$/i.test(sql)
    const wanted = Number(parameters['MULTI_STATEMENT_COUNT'] ?? 1)
    if (!block && wanted !== 0 && wanted !== all.length) throw new Refused('000008', `Actual statement count ${all.length} did not match the desired statement count ${wanted}.`)
    const place = { warehouse: String(body['warehouse'] ?? 'SMALL_WH'), role: String(body['role'] ?? 'READER'), database: String(body['database'] ?? ''), schema: String(body['schema'] ?? '') }
    const handle = randomUUID()
    if (block || all.length === 1) {
      try { this.jobs.set(handle, await this.run(sql.trim().replace(/;$/, ''), place, parameters, false)) } catch (e) { this.jobs.set(handle, { fields: [], rows: [], sql, ready: 0, failed: { code: (e as Refused).code ?? '001003', message: (e as Error).message } }) }
      return handle
    }
    const children: string[] = []
    let failed: Failure | undefined
    let open = false
    for (const one of all) {
      const child = randomUUID()
      try { this.jobs.set(child, await this.run(one, place, parameters, true)) } catch (e) { failed = { code: '100132', message: `JavaScript execution error: Uncaught Execution of multiple statements failed on statement "${one.slice(0, 40)}" (at line 1, position 0).\n${(e as Error).message}` }; break }
      if (/^BEGIN/i.test(one)) open = true
      if (/^(?:COMMIT|ROLLBACK)/i.test(one)) open = false
      children.push(child)
    }
    if (open) await this.db.run('ROLLBACK')
    this.jobs.set(handle, { fields: [{ name: 'multiple statement execution', type: 'text' }], rows: [['Multiple statements executed successfully.']], sql, ready: 0, children, ...(failed ? { failed } : {}) })
    return handle
  }

  private table(fields: string[], rows: (string | null)[][], sql: string): Done { return { fields: fields.map((name) => ({ name, type: 'text' })), rows, sql, ready: 0 } }

  private async run(sql: string, place: { warehouse: string; role: string; database: string; schema: string }, parameters: Record<string, string>, several: boolean): Promise<Done> {
    const { database } = place
    const read = async (text: string): Promise<(string | null)[][]> => (await this.db.runAndReadAll(text)).getRowsJson().map((r) => r.map((v) => (v === null ? null : String(v))))
    if (!several && /^(?:BEGIN\s*$|BEGIN TRANSACTION|COMMIT|ROLLBACK|SET |USE |ALTER SESSION|CREATE (?:OR REPLACE )?TEMP)/i.test(sql)) throw new Refused('391911', 'Unsupported feature: this needs a request with several statements.')
    if (place.database && !DATABASES.includes(place.database)) throw new Refused('390201', `The requested database does not exist or not authorized.`)
    if (/^SHOW TERSE DATABASES/.test(sql)) return this.table(['created_on', 'name', 'kind', 'database_name', 'schema_name'], DATABASES.map((d) => ['1', d, '', '', '']), sql)
    if (/^SHOW TERSE SCHEMAS IN DATABASE/.test(sql)) {
      const [, name] = /DATABASE "([^"]+)"/.exec(sql)!
      const all = await read(`SELECT schema_name FROM duckdb_schemas() WHERE database_name = '${name}' AND schema_name NOT IN ('main', 'pg_catalog', 'information_schema') ORDER BY 1`)
      return this.table(['created_on', 'name'], [['1', 'INFORMATION_SCHEMA'], ...all.map((s) => ['1', s[0]!])], sql)
    }
    if (/^SELECT CURRENT_WAREHOUSE\(\)/.test(sql)) {
      const schemas = (await read(`SELECT schema_name FROM duckdb_schemas() WHERE database_name = '${database}'`)).flat()
      return this.table(['W', 'R', 'D', 'S'], [[WAREHOUSES.includes(place.warehouse) ? place.warehouse : null, ROLES.includes(place.role) ? place.role : null, database, place.schema ? (schemas.includes(place.schema) ? place.schema : null) : 'PUBLIC']], sql)
    }
    if (/^SELECT CURRENT_VERSION/.test(sql)) return this.table(['VERSION'], [['9.40.1']], sql)
    const inSchema = / IN SCHEMA "([^"]+)"\."([^"]+)"/.exec(sql)
    const inTable = / (?:IN )?(?:TABLE|VIEW) "([^"]+)"\."([^"]+)"\."([^"]+)"$/.exec(sql)
    if (/^SHOW OBJECTS/.test(sql)) {
      const like = /LIKE '((?:[^'\\]|\\.)*)'/.exec(sql)?.[1]?.replace(/\\\\(.)/g, '$1')
      const all = await read(`SELECT table_name, 'TABLE', comment, estimated_size FROM duckdb_tables() WHERE database_name = '${inSchema![1]}' AND schema_name = '${inSchema![2]}' UNION ALL SELECT view_name, 'VIEW', comment, 0 FROM duckdb_views() WHERE NOT internal AND database_name = '${inSchema![1]}' AND schema_name = '${inSchema![2]}' ORDER BY 1`)
      return this.table(['created_on', 'name', 'kind', 'comment', 'cluster_by', 'rows', 'bytes'], all.filter(([n]) => !like || n!.toLowerCase() === like.toLowerCase()).map(([n, k, c, size]) => ['1', n!, k!, c ?? '', n === 'ORDERS' ? 'LINEAR(DAY, "customer name")' : '', size ?? '0', String(Number(size) * 100)]), sql)
    }
    if (/^SHOW MATERIALIZED/.test(sql)) throw new Refused('000002', "Unsupported feature 'MATERIALIZED VIEWS'.")
    if (/^SHOW USER FUNCTIONS/.test(sql)) return this.table(['name', 'schema_name', 'is_builtin', 'arguments', 'is_table_function'], inSchema![2] === 'PUBLIC' && inSchema![1] === 'SHOP' ? [['ADD_TAX', 'PUBLIC', 'N', 'ADD_TAX(NUMBER, DEFAULT VARCHAR) RETURN NUMBER', 'N']] : [], sql)
    if (/^SHOW PROCEDURES/.test(sql)) return this.table(['name', 'schema_name', 'is_builtin', 'arguments'], [['SYSTEM$X', '', 'Y', 'SYSTEM$X() RETURN VARCHAR']], sql)
    if (/^DESCRIBE/.test(sql)) {
      const name = inTable!.slice(1).join('.')
      const plain = (await read(`SELECT column_name, data_type FROM duckdb_columns() WHERE database_name = '${inTable![1]}' AND schema_name = '${inTable![2]}' AND table_name = '${inTable![3]}' ORDER BY column_index`)).map(([n, t]): Column => ({ name: n!, type: t === 'VARCHAR' ? 'VARCHAR(16777216)' : t!.replace('DECIMAL', 'NUMBER') }))
      const columns = this.described.get(name) ?? plain
      return this.table(['name', 'type', 'kind', 'null?', 'default', 'primary key', 'expression', 'comment'], columns.map((c) => [c.name, c.type, 'COLUMN', c['null?'] ?? 'Y', c.default ?? null, c['primary key'] ?? 'N', null, c.comment ?? null]), sql)
    }
    if (/^SHOW COLUMNS/.test(sql)) {
      const all = await read(`SELECT table_name, column_name, data_type FROM duckdb_columns() WHERE database_name = '${inSchema![1]}' AND schema_name = '${inSchema![2]}' ORDER BY table_name, column_index`)
      return this.table(['table_name', 'schema_name', 'column_name', 'data_type'], all.map(([t, c, type]) => [t!, inSchema![2]!, c!, JSON.stringify({ ...fieldOf(c!, type!), type: fieldOf(c!, type!).type.toUpperCase() })]), sql)
    }
    if (/^SHOW PRIMARY KEYS/.test(sql)) return this.table(['table_name', 'column_name', 'key_sequence'], [['ORDERS', 'ID', '1']], sql)
    if (/^SHOW (?:IMPORTED|EXPORTED) KEYS/.test(sql)) {
      const one = ['SHOP', 'PUBLIC', 'ORDERS', 'ID', 'SHOP', 'PUBLIC', 'LINES', 'ORDER_ID', '1', 'NO ACTION', 'NO ACTION', 'FK_LINES']
      const fits = inSchema || (inTable![3] === (/IMPORTED/.test(sql) ? 'LINES' : 'ORDERS'))
      return this.table(['pk_database_name', 'pk_schema_name', 'pk_table_name', 'pk_column_name', 'fk_database_name', 'fk_schema_name', 'fk_table_name', 'fk_column_name', 'key_sequence', 'update_rule', 'delete_rule', 'fk_name'], fits ? [one] : [], sql)
    }
    const ddl = /^SELECT GET_DDL\('(\w+)', '((?:[^'\\]|\\.|'')*)'\)/.exec(sql)
    if (ddl) return this.table(['DDL'], [[ddl[1] === 'TABLE' ? 'create or replace TABLE ORDERS (\n\tID NUMBER(38,0) NOT NULL\n);' : ddl[1] === 'VIEW' ? 'create or replace view PAID_ORDERS(\n\tID\n) as SELECT id FROM orders WHERE paid;' : `CREATE OR REPLACE FUNCTION "ADD_TAX"("X" NUMBER)\nRETURNS NUMBER\nAS 'x * 1.18';`]], sql)
    if (/ACCOUNT_USAGE\.WAREHOUSE_METERING_HISTORY/.test(sql)) {
      if (!this.seesUsage) throw new Refused('002003', "SQL compilation error:\nObject 'SNOWFLAKE.ACCOUNT_USAGE.WAREHOUSE_METERING_HISTORY' does not exist or not authorized.")
      return this.table(['KIND', 'NAME', 'WHO', 'AMOUNT', 'RUNS'], [
        ['day', '2026-12-27', '', '7.5', '0'], ['day', '2026-12-26', '', '4.5', '0'], ['place', 'SMALL_WH', '', '2', '0'], ['place', 'BIG_WH', '', '10', '0'],
        ['who', 'ASHA', '', '1.25', '40'], ['who', 'ETL', '', '8', '300'], ['query', 'SELECT * FROM big_log', 'ETL', '6.5', '24'], ['query', 'SELECT id FROM orders', 'ASHA, ETL', '0.004', '12'],
      ], sql)
    }
    if (/INFORMATION_SCHEMA\.QUERY_HISTORY/.test(sql)) return this.table(['ID', 'WHO', 'DB', 'WH', 'STATUS', 'MS', 'TEXT'], [...this.jobs].filter(([, j]) => j.ready > Date.now() && !j.cancelled).map(([id, j]) => [id, 'ASHA', 'SHOP', 'SMALL_WH', 'QUEUED_OVERLOADED', '5000', j.sql]), sql)
    const stop = /^SELECT SYSTEM\$CANCEL_QUERY\('([^']+)'\)/.exec(sql)
    if (stop) { this.cancelled.push(stop[1]!); const j = this.jobs.get(stop[1]!); if (j) j.cancelled = true; return this.table(['DONE'], [['query [x] terminated.']], sql) }
    if (/^EXPLAIN USING TABULAR/.test(sql)) return this.table(['step', 'id', 'parentOperators', 'operation', 'objects', 'alias', 'expressions', 'partitionsTotal', 'partitionsAssigned', 'bytesAssigned'], [[null, null, null, 'GlobalStats', null, null, null, '12', '12', '1024'], ['1', '0', null, 'Result', null, null, 'ORDERS.ID', null, null, null], ['1', '1', '[0]', 'Filter', null, null, 'ORDERS.PAID', null, null, null], ['1', '2', '[1]', 'TableScan', 'SHOP.PUBLIC.ORDERS', null, 'ID, PAID', '12', '12', '1024']], sql)
    if (/^(?:USE|ALTER SESSION|SET )/i.test(sql)) return this.table(['status'], [['Statement executed successfully.']], sql)
    if (/SLOW/.test(sql)) return { ...this.table(['N'], [['1']], sql), ready: Date.now() + Number(/SLOW_(\d+)/.exec(sql)?.[1] ?? 60_000) }
    if (/^DECLARE|^BEGIN\s+\w/i.test(sql)) return this.table(['anonymous block'], [['7']], sql)
    if (/FROM ODD_VALUES/.test(sql)) return ODD
    if (!WAREHOUSES.includes(place.warehouse)) throw new Refused('000606', 'No active warehouse selected in the current session.  Select an active warehouse with the \'use warehouse\' command.')

    await this.db.run(`USE "${database}"."${place.schema || 'PUBLIC'}"`)
    try {
      const result = await this.db.runAndReadAll(toDuck(sql))
      const verb = /^\s*(\w+)/.exec(sql)![1]!.toUpperCase()
      if (/^(?:INSERT|UPDATE|DELETE)$/.test(verb)) {
        const n = Number(result.rowsChanged)
        return { ...this.table([`number of rows ${verb.toLowerCase()}ed`], [[String(n)]], sql), stats: { numRowsInserted: verb === 'INSERT' ? n : 0, numRowsUpdated: verb === 'UPDATE' ? n : 0, numRowsDeleted: verb === 'DELETE' ? n : 0, numDuplicateRowsUpdated: 0 } }
      }
      if (!/^(?:SELECT|WITH)$/.test(verb)) return this.table(['status'], [[verb === 'CREATE' ? `Table ${/TABLE "?([^\s"(]+)/i.exec(sql)?.[1]} successfully created.` : 'Statement executed successfully.']], sql)
      const types = result.columnTypes().map(String)
      const fields = result.columnNames().map((n, i) => fieldOf(n, types[i]!))
      const most = Number(parameters['ROWS_PER_RESULTSET'] ?? 0)
      const rows = result.getRowsJson().map((r) => r.map((v, i) => encode(fields[i]!.type, v)))
      return { fields, rows: most ? rows.slice(0, most) : rows, sql, ready: 0 }
    } catch (error) {
      const message = (error as Error).message
      const at = /LINE (\d+): (.*)\n(\s*)\^/.exec(message)
      throw new Refused('001003', `SQL compilation error:\n${at ? `error line ${at[1]} at position ${Math.max(0, at[3]!.length - `LINE ${at[1]}: `.length)}\n` : ''}${message.split('\n')[0]}`)
    }
  }
}

/** Every type, in the way that Snowflake writes its values down. */
const ODD: Done = {
  sql: '', ready: 0,
  fields: [
    { name: 'D', type: 'date' }, { name: 'T', type: 'time', scale: 9 }, { name: 'NTZ', type: 'timestamp_ntz', scale: 3 }, { name: 'LTZ', type: 'timestamp_ltz', scale: 9 }, { name: 'TZ', type: 'timestamp_tz', scale: 9 },
    { name: 'B', type: 'binary', length: 8_388_608 }, { name: 'V', type: 'variant' }, { name: 'YES', type: 'boolean' }, { name: 'BIG', type: 'fixed', precision: 38, scale: 0 }, { name: 'F', type: 'real' }, { name: 'S', type: 'text', length: 20 },
  ],
  rows: [
    ['18262', '82919.000000000', '1616173619.120000000', '1616173619.000000001', '1616173619.000000000 1770', '00FF10', '{\n  "a": 1\n}', 'true', '99999999999999999999999999999999999999', 'NaN', ''],
    ['-1', '0.500000000', '-0.250000000', '-62135596800.000000000', '0.000000000 960', '', 'null', 'false', '-1', '1.5e300', 'x'],
    [null, null, null, null, null, null, null, null, null, null, null],
  ],
}

/** A small shop, with names in capitals as Snowflake keeps them, and one that is not. */
export async function fillShop(server: FakeSnowflake): Promise<void> {
  await server.put(`CREATE SCHEMA "SHOP"."STAGING"; USE "SHOP"."PUBLIC";
    CREATE TABLE "ORDERS" ("ID" BIGINT, "customer name" VARCHAR, "TOTAL" DECIMAL(12,2), "PAID" BOOLEAN, "DAY" DATE, "AT" TIMESTAMPTZ, "INFO" JSON);
    INSERT INTO "ORDERS" VALUES (1, 'Asha', 120.5, true, '2026-01-02', '2026-01-02 03:04:05.678+00', '{"tags":["a","b"]}'), (2, 'Ben', 5, false, '2026-02-02', '2026-02-02 00:00:00+00', NULL), (3, 'ASHA', 7.25, true, '2026-02-03', NULL, '{}');
    CREATE TABLE "LINES" ("ORDER_ID" BIGINT, "SKU" VARCHAR);
    CREATE VIEW "PAID_ORDERS" AS SELECT "ID", "customer name" FROM "ORDERS" WHERE "PAID";
    CREATE TABLE "BIG_LOG" ("ID" BIGINT, "TEXT" VARCHAR); INSERT INTO "BIG_LOG" SELECT i, 'line ' || i FROM range(2500) t(i);
    CREATE TABLE "Mixed"."PUBLIC"."Things" ("Name" VARCHAR); INSERT INTO "Mixed"."PUBLIC"."Things" VALUES ('one');
    COMMENT ON TABLE "ORDERS" IS 'Every order'`)
  server.described.set('SHOP.PUBLIC.ORDERS', [
    { name: 'ID', type: 'NUMBER(38,0)', 'null?': 'N', default: 'IDENTITY START 1 INCREMENT 1 ORDER', 'primary key': 'Y', comment: 'The number of the order' }, { name: 'customer name', type: 'VARCHAR(16777216)' }, { name: 'TOTAL', type: 'NUMBER(12,2)' },
    { name: 'PAID', type: 'BOOLEAN', default: 'FALSE' }, { name: 'DAY', type: 'DATE' }, { name: 'AT', type: 'TIMESTAMP_LTZ(9)' }, { name: 'INFO', type: 'VARIANT' },
  ])
}
