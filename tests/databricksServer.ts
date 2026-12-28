import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api'
import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'

/**
 * Stands in for Databricks, written from its own description of the Statement Execution API and of Unity Catalog. Queries
 * are answered by DuckDB, after the few words that differ are exchanged. What it accepts says nothing about what Databricks does.
 */
interface Done { columns: { name: string; type_text: string }[]; rows: (string | null)[][]; ready: number; canceled?: boolean; failed?: string }
/** DuckDB keeps the name main for itself. */
const inside = (catalog: string): string => (catalog === 'main' ? 'unity' : catalog)
const PART = 1000
const PAGE = 2
export const WAREHOUSE = 'abc123def456'

const toDuck = (sql: string): string => sql.split(/('(?:[^'\\]|\\.)*')/).map((part, i) => (i % 2
  ? part.slice(1, -1).replace(/\\(.)/g, (_a, c: string) => ({ n: '\n', t: '\t' })[c] ?? c).replaceAll("'", "''").replace(/^|$/g, "'")
  : part.replaceAll('`', '"').replace(/\bSTRING\b/gi, 'VARCHAR').replace(/TO_JSON\(([^()]*)\)/g, 'CAST(to_json($1) AS VARCHAR)').replace(/PARSE_JSON\($/, 'json(').replace(/\nTBLPROPERTIES \($/, '\n--').replace(/ COMMENT $/, ' --COMMENT ')))
  .join('').replace(/ --COMMENT '(?:[^']|'')*'/g, '').replace(/\n--[\s\S]*$/, '')

const TYPES: [RegExp, string][] = [[/\[\]$/, 'array<string>'], [/^BIGINT|^HUGEINT|^UBIGINT/, 'bigint'], [/^INTEGER/, 'int'], [/^VARCHAR/, 'string'], [/^TIMESTAMP WITH TIME ZONE/, 'timestamp'], [/^TIMESTAMP/, 'timestamp_ntz'], [/^BLOB/, 'binary'], [/^JSON/, 'variant']]
const typeOf = (duck: string): string => TYPES.find(([r]) => r.test(duck))?.[1] ?? duck.toLowerCase()

export class FakeDatabricks {
  readonly asked: Record<string, unknown>[] = []
  readonly cancelled: string[] = []
  readonly token = `dapi${randomUUID()}`
  readonly client = { id: randomUUID(), secret: `dose${randomUUID()}` }
  busy = 0
  /** Milliseconds until the next statement is done. */
  slow = 0
  readonly keys = new Map<string, object[]>()
  private readonly jobs = new Map<string, Done>()
  private server!: Server
  private db!: DuckDBConnection
  get port(): number { return (this.server.address() as AddressInfo).port }

  async start(): Promise<this> {
    this.db = await (await DuckDBInstance.create(':memory:')).connect()
    await this.db.run("SET TimeZone = 'UTC'")
    for (const c of ['unity', 'samples']) await this.db.run(`ATTACH ':memory:' AS "${c}"; CREATE SCHEMA "${c}"."default"; CREATE SCHEMA "${c}"."sales"`)
    this.server = createServer((req, res) => {
      let text = ''
      req.on('data', (d) => { text += d }).on('end', () => void this.answer(req, res, text).catch((e: Error) => this.json(res, { error_code: 'INVALID_PARAMETER_VALUE', message: e.message }, 400)))
    })
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    return this
  }
  async stop(): Promise<void> { this.server.closeAllConnections(); await new Promise((r) => this.server.close(r)); this.db.closeSync() }
  async put(sql: string): Promise<void> { await this.db.run(sql) }
  private json(res: ServerResponse, value: unknown, status = 200): void { res.writeHead(status, { 'content-type': 'application/json', 'content-encoding': 'gzip' }).end(gzipSync(JSON.stringify(value))) }
  private async read(sql: string): Promise<(string | null)[][]> { return (await this.db.runAndReadAll(sql)).getRowsJson().map((r) => r.map((v) => (v === null ? null : String(v)))) }

  private async answer(req: IncomingMessage, res: ServerResponse, text: string): Promise<void> {
    const url = new URL(req.url!, 'http://x')
    if (url.pathname === '/oidc/v1/token') {
      const good = req.headers.authorization === `Basic ${Buffer.from(`${this.client.id}:${this.client.secret}`).toString('base64')}` && text === 'grant_type=client_credentials&scope=all-apis'
      return this.json(res, good ? { access_token: this.token, token_type: 'Bearer', expires_in: 3600 } : { error: 'invalid_client', error_description: 'Client authentication failed' }, good ? 200 : 401)
    }
    if (req.headers.authorization !== `Bearer ${this.token}`) return this.json(res, { error_code: 'UNAUTHENTICATED', message: 'Invalid access token.' }, 401)
    if (this.busy > 0) { this.busy--; return this.json(res, { error_code: 'REQUEST_LIMIT_EXCEEDED', message: 'Slow down' }, 429) }
    const [, list, name] = /^\/api\/2\.1\/unity-catalog\/(\w+)(?:\/(.+))?$/.exec(url.pathname) ?? []
    if (list) return this.unity(res, list, name && decodeURIComponent(name), url.searchParams)
    if (url.pathname === '/api/2.0/sql/history/queries') return this.json(res, { res: url.searchParams.getAll('filter_by.statuses').includes('RUNNING') ? [{ query_id: 'q1', status: 'RUNNING', query_text: 'SELECT 1', user_name: 'asha', query_start_time_ms: Date.now() - 5000, warehouse_id: WAREHOUSE }] : [] })
    if (req.method === 'POST' && url.pathname === '/api/2.0/sql/statements') {
      const body = JSON.parse(text) as Record<string, unknown>
      this.asked.push(body)
      if (body['warehouse_id'] !== WAREHOUSE) return this.json(res, { error_code: 'INVALID_PARAMETER_VALUE', message: `${String(body['warehouse_id'])} is not a valid endpoint id.` }, 400)
      const id = randomUUID()
      this.jobs.set(id, await this.run(body).catch((e: Error): Done => ({ columns: [], rows: [], ready: 0, failed: `[PARSE_SYNTAX_ERROR] ${e.message.split('\n')[0]}. SQLSTATE: 42601 (line 1, pos 7)\n\n== SQL ==\n${String(body['statement'])}` })))
      this.jobs.get(id)!.ready = Date.now() + this.slow
      return this.json(res, { statement_id: id, status: { state: 'PENDING' } })
    }
    const [, id = '', more = ''] = /^\/api\/2\.0\/sql\/statements\/([^/]+)(\/.*)?$/.exec(url.pathname) ?? []
    const job = this.jobs.get(id)
    if (more === '/cancel') { this.cancelled.push(id); if (job) job.canceled = true; return this.json(res, {}) }
    if (!job) return this.json(res, { error_code: 'NOT_FOUND', message: 'No such statement' }, 404)
    const chunk = (i: number): object => ({ chunk_index: i, row_offset: i * PART, data_array: job.rows.slice(i * PART, (i + 1) * PART), ...((i + 1) * PART < job.rows.length ? { next_chunk_index: i + 1 } : {}) })
    if (more) return this.json(res, chunk(Number(more.split('/').at(-1))))
    if (job.canceled) return this.json(res, { statement_id: id, status: { state: 'CANCELED' } })
    if (job.ready > Date.now()) return this.json(res, { statement_id: id, status: { state: 'RUNNING' } })
    if (job.failed) return this.json(res, { statement_id: id, status: { state: 'FAILED', error: { error_code: 'BAD_REQUEST', message: job.failed } } })
    this.json(res, { statement_id: id, status: { state: 'SUCCEEDED' }, manifest: { format: 'JSON_ARRAY', schema: { column_count: job.columns.length, columns: job.columns.map((c, position) => ({ ...c, position })) }, total_row_count: job.rows.length, truncated: false }, result: chunk(0) })
  }

  private async tables(catalog: string, schema: string): Promise<Record<string, unknown>[]> {
    const rows = await this.read(`SELECT t.name, t.type, c.column_name, c.data_type, c.is_nullable, c.comment FROM (SELECT table_name AS name, 'MANAGED' AS type FROM duckdb_tables() WHERE database_name = '${inside(catalog)}' AND schema_name = '${schema}' UNION ALL SELECT view_name, 'VIEW' FROM duckdb_views() WHERE database_name = '${inside(catalog)}' AND schema_name = '${schema}') t JOIN duckdb_columns() c ON c.table_name = t.name AND c.schema_name = '${schema}' AND c.database_name = '${inside(catalog)}' ORDER BY t.name, c.column_index`)
    const found = new Map<string, Record<string, unknown> & { columns: object[] }>()
    for (const [name, type, column, kind, nullable, comment] of rows) {
      const table = found.get(name!) ?? { name, catalog_name: catalog, schema_name: schema, table_type: type, columns: [] }
      table.columns.push({ name: column, type_text: typeOf(kind!), nullable: nullable === 'true', position: table.columns.length, ...(comment ? { comment } : {}) })
      found.set(name!, table)
    }
    return [...found.values()]
  }

  private async unity(res: ServerResponse, list: string, name: string | undefined, query: URLSearchParams): Promise<void> {
    const twice = { name: 'twice', input_params: { parameters: [{ name: 'n', type_text: 'int', type_name: 'INT' }] }, data_type: 'INT', full_data_type: 'INT', routine_body: 'SQL', routine_definition: 'n * 2', comment: "it's two" }
    if (name && list === 'functions') return this.json(res, twice)
    if (name) {
      const [catalog = '', schema = '', table = ''] = name.split('.')
      const one = (await this.tables(catalog, schema)).find((t) => t['name'] === table)
      return one ? this.json(res, { ...one, table_constraints: this.keys.get(table) ?? [] }) : this.json(res, { error_code: 'TABLE_DOES_NOT_EXIST', message: `Table '${name}' does not exist.` }, 404)
    }
    if (query.get('max_results') !== '0') throw new Error('Ask for pages.')
    const all: object[] = list === 'catalogs' ? ['samples', 'main', 'system'].map((n) => ({ name: n })) : list === 'schemas' ? ['sales', 'information_schema', 'default'].map((n) => ({ name: n })) : list === 'functions' ? (query.get('schema_name') === 'default' ? [twice] : []) : await this.tables(query.get('catalog_name')!, query.get('schema_name')!)
    const from = Number(query.get('page_token') ?? 0)
    this.json(res, { ...(all.length ? { [list]: all.slice(from, from + PAGE) } : {}), ...(from + PAGE < all.length ? { next_page_token: String(from + PAGE) } : {}) })
  }

  private async run(body: Record<string, unknown>): Promise<Done> {
    const sql = String(body['statement']).trim()
    if (body['disposition'] !== 'INLINE' || body['wait_timeout'] !== '0s') throw new Error('Ask in the background.')
    await this.db.run(`USE "${inside(String(body['catalog']))}"."${String(body['schema'] ?? 'default')}"`)
    if (/^EXPLAIN/i.test(sql)) return { columns: [{ name: 'plan', type_text: 'STRING' }], rows: [['== Physical Plan ==\nAdaptiveSparkPlan isFinalPlan=false\n+- PhotonResultStage\n   +- PhotonScan parquet main.default.pens[id#1L,name#2] DataFilters: [], PartitionFilters: [], ReadSchema: struct<id:bigint>\n\n== Photon Explanation ==\nThe query is fully supported by Photon.']], ready: 0 }
    if (/^SHOW CREATE TABLE/i.test(sql)) return { columns: [{ name: 'createtab_stmt', type_text: 'STRING' }], rows: [['CREATE TABLE main.default.pens (\n  id BIGINT)\nUSING delta;\n']], ready: 0 }
    const got = await this.db.runAndReadAll(toDuck(sql))
    if (/^(?:INSERT|UPDATE|DELETE|MERGE)/i.test(sql)) return { columns: [{ name: 'num_affected_rows', type_text: 'BIGINT' }, { name: 'num_inserted_rows', type_text: 'BIGINT' }], rows: [[String(got.getRowsJson()[0]?.[0] ?? 0), '0']], ready: 0 }
    if (/^(?:CREATE|ALTER|DROP)/i.test(sql)) return { columns: [], rows: [], ready: 0 }
    const types = got.columnTypes().map((t) => typeOf(String(t)))
    const limit = Number(body['row_limit'] ?? Infinity)
    return {
      columns: got.columnNames().map((name, i) => ({ name, type_text: types[i]!.toUpperCase() })), ready: 0,
      rows: got.getRowsJson().slice(0, limit).map((r) => r.map((v, i) => (v === null ? null : types[i] === 'binary' ? Buffer.from(String(v).replaceAll('\\x', ''), 'hex').toString('base64') : types[i] === 'timestamp' ? `${String(v).replace(' ', 'T').replace(/\+00$/, '')}.500Z` : types[i] === 'timestamp_ntz' ? String(v).replace(' ', 'T') : typeof v === 'object' ? JSON.stringify(v) : String(v)))),
    }
  }
}
