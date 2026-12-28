import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api'
import { createVerify, generateKeyPairSync, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * Stands in for BigQuery, written from Google's own description of its interface. Queries are answered by DuckDB, after
 * the few words that differ are exchanged. It is not BigQuery: what it accepts says nothing about what Google does.
 */
interface Field { name: string; type: string; mode?: string; fields?: Field[]; description?: string; defaultValueExpression?: string; precision?: string; scale?: string }
interface Stored { type: string; fields: Field[]; rows?: unknown[][]; more?: object; bytes: number }
interface Done { fields: Field[] | null; rows: unknown[][]; affected?: number; bytes: number; type: string; sql: string; ready: number; cancelled?: boolean }

const TYPES: [RegExp, string][] = [[/\bINT64\b/g, 'BIGINT'], [/\bFLOAT64\b/g, 'DOUBLE'], [/\bSTRING\b/g, 'VARCHAR'], [/\bBOOL\b/g, 'BOOLEAN'], [/\bBYTES\b/g, 'BLOB'], [/\bTIMESTAMP\b(?!_)/g, 'TIMESTAMPTZ'], [/\bDATETIME\b/g, 'TIMESTAMP'], [/\bNUMERIC\b/g, 'DECIMAL(38,9)']]
/** Exchanges what BigQuery writes in its own way. */
function toDuck(sql: string, project: string): string {
  return sql.split(/('(?:[^'\\]|\\.)*')/).map((part, i) => {
    if (i % 2) return `'${part.slice(1, -1).replace(/\\(.)/g, (_a, c: string) => ({ n: '\n', t: '\t', r: '\r' })[c] ?? c).replaceAll("'", "''")}'`
    let out = part.replaceAll(`\`${project}\`.`, '').replace(/`([^`]*)`/g, '"$1"').replace(/#[^\n]*/g, '').replace(/ OPTIONS \(description = $/, ' COMMENT(').replace(/ NOT ENFORCED/g, '')
    for (const [from, to] of TYPES) out = out.replace(from, to)
    return out
  }).join('').replace(/ COMMENT\('(?:[^']|'')*'\)/g, '')
}
const FROM_DUCK: [RegExp, string][] = [[/INT/, 'INTEGER'], [/DOUBLE|FLOAT/, 'FLOAT'], [/DECIMAL/, 'NUMERIC'], [/BOOL/, 'BOOLEAN'], [/TIMESTAMP WITH|TIMESTAMPTZ/, 'TIMESTAMP'], [/TIMESTAMP/, 'DATETIME'], [/DATE/, 'DATE'], [/TIME/, 'TIME'], [/BLOB/, 'BYTES']]
const fieldType = (duck: string): string => FROM_DUCK.find(([r]) => r.test(duck))?.[1] ?? 'STRING'

export class FakeBigquery {
  readonly datasets = new Map<string, Map<string, Stored>>()
  /** What the app asked for, in its own words. */
  readonly queries: { sql: string; body: Record<string, unknown> }[] = []
  readonly paths: string[] = []
  readonly cancelled: string[] = []
  /** Whether the account may see the jobs of everyone in the project. */
  seesAllJobs = true
  signIns = 0
  /** How many of the next answers say that the server is busy, or that the access has ended. */
  busy = 0
  expired = 0
  private readonly jobs = new Map<string, Done>()
  private readonly keys = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
  private readonly tokens = new Set<string>()
  private server!: Server
  private db!: DuckDBConnection

  constructor(readonly project = 'my-shop-123456') {}

  get port(): number { return (this.server.address() as AddressInfo).port }
  /** The key file of a service account, as Google gives it out. */
  get keyFile(): string {
    return JSON.stringify({ type: 'service_account', project_id: this.project, private_key_id: 'k1', private_key: this.keys.privateKey, client_email: `app@${this.project}.iam.gserviceaccount.com`, token_uri: `http://127.0.0.1:${this.port}/token` })
  }

  async start(): Promise<this> {
    this.db = await (await DuckDBInstance.create(':memory:')).connect()
    await this.db.run("SET TimeZone = 'UTC'")
    this.server = createServer((req, res) => {
      let text = ''
      req.on('data', (d) => { text += d }).on('end', () => void this.answer(req, res, text).catch((e: Error) => this.refuse(res, 400, 'invalidQuery', e.message)))
    })
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    return this
  }
  async stop(): Promise<void> { this.server.closeAllConnections(); await new Promise((r) => this.server.close(r)); this.db.closeSync() }

  /** Runs SQL of DuckDB, to put something there. */
  async put(sql: string): Promise<void> { await this.db.run(sql) }
  add(dataset: string, name?: string, stored?: Partial<Stored> & { fields: Field[] }): void {
    if (!this.datasets.has(dataset)) this.datasets.set(dataset, new Map())
    if (name && stored) this.datasets.get(dataset)!.set(name, { type: 'TABLE', bytes: 1000, ...stored })
  }

  private json(res: ServerResponse, value: unknown, status = 200): void { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value)) }
  private refuse(res: ServerResponse, status: number, reason: string, message: string): void { this.json(res, { error: { code: status, message, errors: [{ message, domain: 'global', reason }], status: 'X' } }, status) }

  private token(res: ServerResponse, form: URLSearchParams): void {
    this.signIns++
    const [head = '', body = '', signature = ''] = (form.get('assertion') ?? '').split('.')
    const claim = JSON.parse(Buffer.from(body, 'base64url').toString() || '{}') as { aud?: string; exp?: number; iat?: number; scope?: string; iss?: string }
    const good = createVerify('RSA-SHA256').update(`${head}.${body}`).verify(this.keys.publicKey, signature, 'base64url')
    if (form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer' || !good || claim.aud !== `http://127.0.0.1:${this.port}/token` || !claim.iss || !claim.scope?.includes('bigquery') || claim.exp! - claim.iat! > 3600) return this.json(res, { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }, 400)
    const token = randomUUID()
    this.tokens.add(token)
    this.json(res, { access_token: token, expires_in: 3599, token_type: 'Bearer' })
  }

  private async answer(req: IncomingMessage, res: ServerResponse, text: string): Promise<void> {
    const url = new URL(req.url!, 'http://x')
    if (url.pathname === '/token') return this.token(res, new URLSearchParams(text))
    this.paths.push(`${req.method} ${url.pathname}`)
    if (this.busy > 0) { this.busy--; return this.refuse(res, 503, 'backendError', 'Try again later.') }
    if (this.expired > 0) { this.expired--; this.tokens.clear() }
    if (!this.tokens.has((req.headers.authorization ?? '').replace('Bearer ', ''))) return this.refuse(res, 401, 'authError', 'Request had invalid authentication credentials.')
    const [, project, rest = ''] = /^\/bigquery\/v2\/projects\/([^/]+)\/(.*)$/.exec(decodeURIComponent(url.pathname)) ?? []
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
    const q = url.searchParams
    const own = project === this.project ? '' : `${project}.`
    if (rest === 'datasets') {
      const mine = [...this.datasets.keys()].filter((d) => (own ? d.startsWith(own) : !d.includes('.')))
      if (own && !mine.length) return this.refuse(res, 403, 'accessDenied', `Access Denied: Project ${project}`)
      const at = Number(q.get('pageToken') ?? 0)
      const some = mine.slice(at, at + Math.min(2, Number(q.get('maxResults')))) // Short pages, so that all of them have to be read.
      return this.json(res, { datasets: some.map((d) => ({ datasetReference: { projectId: project, datasetId: d.replace(own, '') } })), ...(at + some.length < mine.length ? { nextPageToken: String(at + some.length) } : {}) })
    }
    const inSet = /^datasets\/([^/]+)\/(tables|routines)(?:\/([^/]+)(\/data)?)?$/.exec(rest)
    if (inSet) {
      const dataset = this.datasets.get(own + inSet[1]!)
      if (!dataset) return this.refuse(res, 404, 'notFound', `Not found: Dataset ${project}:${inSet[1]}`)
      if (inSet[2] === 'routines') return this.json(res, inSet[1] === 'shop' ? { routines: [{ routineReference: { routineId: 'add_tax' }, routineType: 'SCALAR_FUNCTION' }] } : {})
      if (!inSet[3]) return this.json(res, { tables: [...dataset].map(([tableId, t]) => ({ tableReference: { projectId: project, datasetId: inSet[1], tableId }, type: t.type })) })
      const table = dataset.get(inSet[3])
      if (!table) return this.refuse(res, 404, 'notFound', `Not found: Table ${project}:${inSet[1]}.${inSet[3]}`)
      const rows = table.rows ?? (await this.select(`SELECT * FROM "${inSet[1]}"."${inSet[3]}"`)).rows
      if (!inSet[4]) return this.json(res, { type: table.type, schema: { fields: table.fields }, numRows: String(rows.length), numBytes: String(table.bytes), ...table.more })
      if (table.type !== 'TABLE') return this.refuse(res, 400, 'invalid', 'Cannot list a table of type VIEW.')
      const at = Number(q.get('pageToken') ?? q.get('startIndex') ?? 0)
      const some = rows.slice(at, at + Number(q.get('maxResults')))
      return this.json(res, { totalRows: String(rows.length), rows: some.map((r) => ({ f: r.map((v) => ({ v })) })), ...(at + some.length < rows.length ? { pageToken: String(at + some.length) } : {}) })
    }
    if (rest === 'queries') {
      const sql = String(body['query'])
      this.queries.push({ sql, body })
      const { bytes } = this.look(sql)
      const most = body['maximumBytesBilled']
      if (most !== undefined && bytes > Number(most)) return this.refuse(res, 400, 'bytesBilledLimitExceeded', `Query exceeded limit for bytes billed: ${String(most)}. ${bytes} or higher required.`)
      const id = `job_${randomUUID()}`
      this.jobs.set(id, await this.run(sql))
      return this.page(res, id, 0, Number(body['maxResults'] ?? 1000))
    }
    const later = /^queries\/(.+)$/.exec(rest)
    if (later) return this.page(res, later[1]!, Number(q.get('pageToken') ?? 0), Number(q.get('maxResults') ?? 1000))
    const job = /^jobs\/([^/]+?)(\/cancel)?$/.exec(rest)
    if (job?.[2]) { this.cancelled.push(job[1]!); const j = this.jobs.get(job[1]!); if (j) j.cancelled = true; return this.json(res, {}) }
    if (job) return this.json(res, { jobReference: { projectId: project, jobId: job[1] }, statistics: { query: { queryPlan: [{ name: 'S00: Input', recordsRead: '3', recordsWritten: '1', startMs: '100', endMs: '130', steps: [{ kind: 'READ', substeps: ['$1:id', 'FROM shop.orders'] }] }] } } })
    if (rest === 'jobs' && req.method === 'GET') {
      if (q.get('allUsers')) return this.refuse(res, 403, 'accessDenied', 'Access Denied')
      return this.json(res, { jobs: [...this.jobs].filter(([, j]) => j.ready > Date.now() && !j.cancelled).map(([jobId, j]) => ({ jobReference: { projectId: project, jobId, location: 'US' }, user_email: 'me@example.com', state: 'RUNNING', statistics: { startTime: String(Date.now() - 5000) }, configuration: { jobType: 'QUERY', query: { query: j.sql } } })) })
    }
    if (rest === 'jobs') {
      const sql = String((body as { configuration: { query: { query: string } } }).configuration.query.query)
      const { bytes, tables, type } = this.look(sql)
      if (type === 'SELECT' && !tables.some((t) => t.includes('INFORMATION_SCHEMA')) && !/SLOW/.test(sql)) await this.select(`EXPLAIN ${toDuck(sql, this.project)}`)
      return this.json(res, { statistics: { query: { statementType: type, totalBytesProcessed: String(bytes), totalBytesProcessedAccuracy: 'PRECISE', referencedTables: tables.map((t) => ({ projectId: this.project, datasetId: t.split('.')[0], tableId: t.split('.')[1] })) } } })
    }
    this.refuse(res, 404, 'notFound', `Not found: ${url.pathname}`)
  }

  private look(sql: string): { bytes: number; tables: string[]; type: string } {
    const plain = sql.replaceAll('`', '')
    const tables = [...this.datasets].flatMap(([d, all]) => [...all.keys()].map((t) => `${d}.${t}`)).filter((t) => new RegExp(`\\b${t.replaceAll('.', '\\.')}\\b`).test(plain))
    const type = plain.includes(';') ? 'SCRIPT' : /^\s*(?:SELECT|WITH|FROM)\b/i.test(plain) ? 'SELECT' : /^\s*CREATE/i.test(plain) ? 'CREATE_TABLE' : (/^\s*(\w+)/.exec(plain)?.[1]?.toUpperCase() ?? '')
    return { tables, type, bytes: tables.reduce((n, t) => { const [d, name] = t.split(/\.(?=[^.]*$)/) as [string, string]; return n + this.datasets.get(d)!.get(name)!.bytes }, 0) }
  }

  private async select(sql: string): Promise<{ fields: Field[]; rows: unknown[][] }> {
    const result = await this.db.runAndReadAll(sql)
    const types = result.columnTypes().map(String)
    const fields = result.columnNames().map((name, i): Field => ({ name, type: fieldType(types[i]!) }))
    return { fields, rows: result.getRowsJson().map((r) => r.map((v, i) => {
      if (v === null) return null
      const text = String(v)
      if (fields[i]!.type === 'TIMESTAMP') return String(BigInt(Date.parse(text.replace(' ', 'T').replace(/\+00$/, 'Z'))) * 1000n)
      return fields[i]!.type === 'DATETIME' ? text.replace(' ', 'T') : text
    })) }
  }

  private async run(sql: string): Promise<Done> {
    const { bytes, type } = this.look(sql)
    const done = { bytes, type, sql, ready: 0 }
    if (/SLOW/.test(sql)) return { ...done, fields: [{ name: 'n', type: 'INTEGER' }], rows: [['1']], ready: Date.now() + (/SLOW_(\d+)/.exec(sql) ? Number(/SLOW_(\d+)/.exec(sql)![1]) : 60_000) }
    if (/INFORMATION_SCHEMA\.JOBS/.test(sql)) {
      const own = /JOBS_BY_USER/.test(sql)
      const region = /`(region-[a-z0-9-]+)`/.exec(sql)?.[1]
      if (!region) throw new Error('Table "INFORMATION_SCHEMA.JOBS" must be qualified with a region.')
      if (!own && !this.seesAllJobs) throw new Error(`Access Denied: Table ${this.project}:${region}.INFORMATION_SCHEMA.JOBS: User does not have permission to query table ${this.project}:${region}.INFORMATION_SCHEMA.JOBS.`)
      const GB = 2 ** 30
      const rows = [
        ['day', '2026-12-26', '', String((own ? 40 : 300) * GB), own ? '4' : '30'], ['day', '2026-12-27', '', String((own ? 60 : 724) * GB), own ? '6' : '50'],
        ['who', 'me@example.com', '', String(100 * GB), '10'], ...(own ? [] : [['who', 'etl@example.com', '', String(924 * GB), '70']]),
        ['query', 'SELECT * FROM shop.big_log', own ? 'me@example.com' : 'etl@example.com, me@example.com', String((own ? 90 : 900) * GB), own ? '9' : '60'], ['query', 'SELECT id FROM shop.orders', 'me@example.com', String(10 * GB), '1'],
      ]
      return { ...done, fields: [{ name: 'kind', type: 'STRING' }, { name: 'name', type: 'STRING' }, { name: 'who', type: 'STRING' }, { name: 'amount', type: 'INTEGER' }, { name: 'runs', type: 'INTEGER' }], rows }
    }
    const info = /INFORMATION_SCHEMA\.(COLUMNS|ROUTINES)/.exec(sql)
    if (info) {
      const [, dataset] = /`([^`]+)`\.INFORMATION_SCHEMA/.exec(sql)!
      if (info[1] === 'ROUTINES') return { ...done, fields: [{ name: 'ddl', type: 'STRING' }], rows: [['CREATE FUNCTION `my-shop-123456`.shop.add_tax(x NUMERIC) AS (x * 1.18);']] }
      return { ...done, fields: ['table_name', 'column_name', 'data_type'].map((name) => ({ name, type: 'STRING' })), rows: [...(this.datasets.get(dataset!) ?? [])].flatMap(([t, s]) => s.fields.map((f) => [t, f.name, f.type])) }
    }
    try {
      const duck = toDuck(sql, this.project)
      if (type === 'SELECT') return { ...done, ...(await this.select(duck)) }
      const made = /^\s*CREATE TABLE "(\w+)"\."([^"]+)"/i.exec(duck)
      const result = await this.db.runAndReadAll(duck)
      if (made) this.add(made[1]!, made[2]!, { fields: (await this.select(`SELECT * FROM "${made[1]}"."${made[2]}" LIMIT 0`)).fields })
      return { ...done, fields: null, rows: [], ...(/^(?:INSERT|UPDATE|DELETE|MERGE)$/.test(type) ? { affected: Number(result.rowsChanged) } : {}) }
    } catch (error) {
      const at = /LINE (\d+): (.*)\n(\s*)\^/.exec((error as Error).message)
      throw new Error(`Syntax error: ${(error as Error).message.split('\n')[0]}${at ? ` at [${at[1]}:${Math.max(1, at[3]!.length - `LINE ${at[1]}: `.length + 1)}]` : ''}`)
    }
  }

  private page(res: ServerResponse, id: string, at: number, most: number): void {
    const job = this.jobs.get(id)
    if (!job) return this.refuse(res, 404, 'notFound', `Not found: Job ${id}`)
    const jobReference = { projectId: this.project, jobId: id, location: 'US' }
    if (job.cancelled) return this.refuse(res, 400, 'stopped', 'Job execution was cancelled: User requested cancellation')
    if (job.ready > Date.now()) { setTimeout(() => this.json(res, { jobReference, jobComplete: false }), 100); return }
    const rows = job.rows.slice(at, at + most)
    this.json(res, {
      jobReference, jobComplete: true, totalBytesProcessed: String(job.bytes), cacheHit: false, ...(job.fields ? { schema: { fields: job.fields }, totalRows: String(job.rows.length), rows: rows.map((r) => ({ f: r.map((v) => ({ v })) })) } : {}),
      ...(at + rows.length < job.rows.length ? { pageToken: String(at + rows.length) } : {}), ...(job.affected !== undefined ? { numDmlAffectedRows: String(job.affected) } : {}),
    })
  }
}

/** A small shop, with the kinds of values that only BigQuery has. */
export async function fillShop(server: FakeBigquery): Promise<void> {
  await server.put(`CREATE SCHEMA shop; CREATE SCHEMA empty_one;
    CREATE TABLE shop.orders (id BIGINT, customer VARCHAR, total DECIMAL(38,9), paid BOOLEAN, day DATE, "at" TIMESTAMPTZ);
    INSERT INTO shop.orders VALUES (1, 'Asha', 120.5, true, '2026-01-02', '2026-01-02 03:04:05.678+00'), (2, 'Ben', 5, false, '2026-02-02', '2026-02-02 00:00:00+00'), (3, 'ASHA', 7.25, true, '2026-02-03', NULL);
    CREATE VIEW shop.paid_orders AS SELECT id, customer FROM shop.orders WHERE paid;
    CREATE TABLE shop.big_log (id BIGINT, text VARCHAR); INSERT INTO shop.big_log SELECT i, 'line ' || i FROM range(25000) t(i)`)
  const id: Field = { name: 'id', type: 'INTEGER', mode: 'REQUIRED', description: 'The number of the order' }
  server.add('shop', 'orders', {
    bytes: 2_000_000, fields: [id, { name: 'customer', type: 'STRING' }, { name: 'total', type: 'NUMERIC', precision: '12', scale: '2' }, { name: 'paid', type: 'BOOLEAN', defaultValueExpression: 'FALSE' }, { name: 'day', type: 'DATE' }, { name: 'at', type: 'TIMESTAMP' }],
    more: { timePartitioning: { type: 'MONTH', field: 'day' }, requirePartitionFilter: false, clustering: { fields: ['customer'] }, description: "Every order of the shop's site", tableConstraints: { primaryKey: { columns: ['id'] } } },
  })
  server.add('shop', 'paid_orders', { type: 'VIEW', bytes: 0, fields: [id, { name: 'customer', type: 'STRING' }], more: { view: { query: 'SELECT id, customer FROM shop.orders WHERE paid' } } })
  server.add('shop', 'big_log', { bytes: 50 * 1024 ** 3, fields: [{ name: 'id', type: 'INTEGER' }, { name: 'text', type: 'STRING' }] })
  server.add('shop', 'events', {
    fields: [{ name: 'tags', type: 'STRING', mode: 'REPEATED' }, { name: 'items', type: 'RECORD', mode: 'REPEATED', fields: [{ name: 'sku', type: 'STRING' }, { name: 'n', type: 'INTEGER' }] }, { name: 'at', type: 'TIMESTAMP' }, { name: 'raw', type: 'BYTES' }, { name: 'doc', type: 'JSON' }, { name: 'local', type: 'DATETIME' }, { name: 'share', type: 'FLOAT' }],
    rows: [
      [[{ v: 'a "b"' }, { v: 'c' }], [{ v: { f: [{ v: 'X1' }, { v: '9007199254740993' }] } }, { v: { f: [{ v: null }, { v: '2' }] } }], '1767323045678901', 'AP8Q', '{"z":[1,2]}', '2026-01-02T03:04:05', 'NaN'],
      [[], [], '-1', null, null, null, '0.1'],
    ],
  })
  server.add('empty_one')
  server.add('third_one')
  server.add('bigquery-public-data.samples', 'words', { fields: [{ name: 'word', type: 'STRING' }], rows: [['hello'], ['world']] })
}
