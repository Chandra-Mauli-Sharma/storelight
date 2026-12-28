import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api'
import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { signAws } from '../src/core/aws'

export const ATHENA_KEYS = { id: 'AKIDTEST', secret: 'secret-of-the-test' }
interface Column { Name: string; Type: string; Comment?: string }
interface Job { sql: string; state: string; reason?: string; columns: { name: string; type: string }[]; rows: (string | null)[][]; type: string; updated?: number; ready: number; schema: string }
class Refused extends Error { constructor(readonly type: string, message: string) { super(message) } }

/**
 * Stands in for Amazon Athena, written from the description of its API. Queries are answered by DuckDB.
 * It is not Athena: what it accepts says nothing about what Athena does.
 */
export class FakeAthena {
  readonly asked: { operation: string; body: Record<string, unknown> }[] = []
  readonly stopped: string[] = []
  /** How many of the next answers say that there were too many. */
  busy = 0
  /** Whether the workgroup has a place for results. */
  place = true
  mayList = true
  readonly tables: Record<string, { Name: string; TableType: string; Columns: Column[]; PartitionKeys: Column[] }[]> = {
    default: [],
    shop: [
      { Name: 'orders', TableType: 'EXTERNAL_TABLE', Columns: [{ Name: 'id', Type: 'bigint', Comment: 'Its number' }, { Name: 'customer', Type: 'string' }, { Name: 'total', Type: 'decimal(10,2)' }, { Name: 'tags', Type: 'array<string>' }, { Name: 'raw', Type: 'binary' }], PartitionKeys: [{ Name: 'day', Type: 'date' }] },
      { Name: 'paid', TableType: 'VIRTUAL_VIEW', Columns: [{ Name: 'id', Type: 'bigint' }], PartitionKeys: [] },
      ...Array.from({ length: 60 }, (_, i) => ({ Name: `log_${String(i).padStart(2, '0')}`, TableType: 'EXTERNAL_TABLE', Columns: [{ Name: 'line', Type: 'string' }], PartitionKeys: [] })),
    ],
  }
  private readonly jobs = new Map<string, Job>()
  private readonly tokens = new Map<string, string>()
  private server!: Server
  private db!: DuckDBConnection
  get port(): number { return (this.server.address() as AddressInfo).port }

  async start(): Promise<void> {
    this.db = await (await DuckDBInstance.create(':memory:')).connect()
    await this.db.run(`CREATE SCHEMA shop; CREATE SCHEMA "default"; CREATE TABLE shop.orders (id bigint, customer varchar, total decimal(10,2), tags varchar[], raw blob, day date);
      INSERT INTO shop.orders SELECT i, CASE WHEN i % 5 = 0 THEN NULL ELSE 'c' || i END, i * 1.5, ['a', 'b'], '\\x01\\xFF'::blob, DATE '2026-01-01' + (i % 3)::int FROM range(1, 2501) t(i);
      CREATE VIEW shop.paid AS SELECT id FROM shop.orders WHERE total > 100`)
    this.server = createServer((request, response) => {
      let body = ''
      request.on('data', (part) => { body += part })
      request.on('end', () => {
        const operation = String(request.headers['x-amz-target']).replace('AmazonAthena.', '')
        const answer = (status: number, content: object): void => { response.writeHead(status, { 'content-type': 'application/x-amz-json-1.1' }).end(JSON.stringify(content)) }
        const work = async (): Promise<object> => {
          const time = String(request.headers['x-amz-date'])
          const own = signAws(ATHENA_KEYS, { region: 'ap-south-1', service: 'athena', body, now: new Date(time.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z')), headers: { host: request.headers.host!, 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': `AmazonAthena.${operation}` } })
          if (!String(request.headers.authorization).includes(`Credential=${ATHENA_KEYS.id}/`)) throw new Refused('UnrecognizedClientException', 'The security token included in the request is invalid.')
          if (own['authorization'] !== request.headers.authorization) throw new Refused('InvalidSignatureException', 'The request signature we calculated does not match the signature you provided.')
          if (this.busy > 0) { this.busy--; throw new Refused('TooManyRequestsException', 'Rate exceeded') }
          const asks = JSON.parse(body) as Record<string, unknown>
          this.asked.push({ operation, body: asks })
          return this.answer(operation, asks)
        }
        work().then((a) => answer(200, a), (e: unknown) => answer(400, { __type: e instanceof Refused ? e.type : 'InvalidRequestException', message: (e as Error).message }))
      })
    })
    await new Promise<void>((done) => this.server.listen(0, '127.0.0.1', done))
  }
  async stop(): Promise<void> { await new Promise((done) => { this.server.close(done); this.server.closeAllConnections() }); this.db.closeSync() }

  private page<T>(all: T[], asks: Record<string, unknown>, most: number): { some: T[]; more: object } {
    const size = Number(asks['MaxResults'] ?? most)
    if (size > most) throw new Refused('InvalidRequestException', `1 validation error detected: Value '${size}' at 'maxResults' failed to satisfy constraint`)
    const from = Number(asks['NextToken'] ?? 0)
    return { some: all.slice(from, from + size), more: from + size < all.length ? { NextToken: String(from + size) } : {} }
  }

  private async answer(operation: string, asks: Record<string, unknown>): Promise<object> {
    const schema = String(asks['DatabaseName'] ?? '')
    const job = (): Job => { const found = this.jobs.get(String(asks['QueryExecutionId'])); if (!found) throw new Refused('InvalidRequestException', `QueryExecution ${asks['QueryExecutionId']} was not found`); return found }
    const about = (id: string, j: Job): object => ({ QueryExecutionId: id, Query: j.sql, StatementType: j.type, WorkGroup: 'primary', QueryExecutionContext: { Database: j.schema, Catalog: 'AwsDataCatalog' }, Status: { State: j.state === 'SUCCEEDED' && Date.now() < j.ready ? 'RUNNING' : j.state, ...(j.reason ? { StateChangeReason: j.reason } : {}), SubmissionDateTime: Date.now() / 1000 - 5 }, Statistics: { DataScannedInBytes: 12_345_678 } })
    switch (operation) {
      case 'ListDataCatalogs': {
        if (!this.mayList) throw new Refused('AccessDeniedException', 'User is not authorized to perform: athena:ListDataCatalogs')
        return { DataCatalogsSummary: [{ CatalogName: 'AwsDataCatalog', Type: 'GLUE' }, { CatalogName: 'dynamo', Type: 'LAMBDA' }] }
      }
      case 'ListDatabases': { const { some, more } = this.page(Object.keys(this.tables), asks, 50); return { DatabaseList: some.map((Name) => ({ Name })), ...more } }
      case 'ListTableMetadata': { const { some, more } = this.page(this.tables[schema] ?? [], asks, 50); return { TableMetadataList: some, ...more } }
      case 'GetTableMetadata': {
        const found = this.tables[schema]?.find((t) => t.Name === asks['TableName'])
        if (!found) throw new Refused('MetadataException', 'EntityNotFoundException: Entity Not Found')
        return { TableMetadata: found }
      }
      case 'GetWorkGroup': return { WorkGroup: { Name: 'primary', Configuration: { EngineVersion: { SelectedEngineVersion: 'AUTO', EffectiveEngineVersion: 'Athena engine version 3' } } } }
      case 'StartQueryExecution': return { QueryExecutionId: await this.begin(asks) }
      case 'GetQueryExecution': return { QueryExecution: about(String(asks['QueryExecutionId']), job()) }
      case 'BatchGetQueryExecution': return { QueryExecutions: (asks['QueryExecutionIds'] as string[]).map((id) => about(id, this.jobs.get(id)!)) }
      case 'ListQueryExecutions': return { QueryExecutionIds: [...this.jobs.keys()].reverse().slice(0, 50) }
      case 'StopQueryExecution': { this.stopped.push(job().sql); job().state = 'CANCELLED'; return {} }
      case 'GetQueryResults': {
        const { columns, rows, type, updated } = job()
        // The names stand in the first row of a query, and in no other statement.
        const { some, more } = this.page(type === 'DML' && columns.length ? [columns.map((c) => c.name), ...rows] : rows, asks, 1000)
        return { ResultSet: { Rows: some.map((r) => ({ Data: r.map((v) => (v === null ? {} : { VarCharValue: v })) })), ResultSetMetadata: { ColumnInfo: columns.map((c) => ({ CatalogName: 'hive', Name: c.name, Label: c.name, Type: c.type })) } }, ...(updated === undefined ? {} : { UpdateCount: updated }), ...more }
      }
      default: throw new Refused('UnknownOperationException', operation)
    }
  }

  private async begin(asks: Record<string, unknown>): Promise<string> {
    const token = String(asks['ClientRequestToken'] ?? '')
    if (token.length < 32) throw new Refused('InvalidRequestException', 'ClientRequestToken is too short')
    if (this.tokens.has(token)) return this.tokens.get(token)!
    if (!this.place && !(asks['ResultConfiguration'] as { OutputLocation?: string } | undefined)?.OutputLocation) throw new Refused('InvalidRequestException', 'No output location provided. An output location is required either through the Workgroup result configuration setting or as an API input.')
    const sql = String(asks['QueryString'])
    if (sql.trimEnd().endsWith(';')) throw new Refused('InvalidRequestException', 'Only one sql statement is allowed.')
    const id = randomUUID()
    this.tokens.set(token, id)
    const schema = (asks['QueryExecutionContext'] as { Database?: string }).Database ?? ''
    const type = /^\s*(?:select|with|insert|update|delete|merge|values)\b/i.test(sql) ? 'DML' : /^\s*(?:explain|show|describe)\b/i.test(sql) ? 'UTILITY' : 'DDL'
    const job: Job = { sql, state: 'SUCCEEDED', columns: [], rows: [], type, ready: Date.now() + (/very_slow/.test(sql) ? 60_000 : 0), schema }
    this.jobs.set(id, job)
    if (type === 'DML' && sql.includes('`')) { Object.assign(job, { state: 'FAILED', reason: 'SYNTAX_ERROR: line 1:8: backquoted identifiers are not supported; use double quotes to quote identifiers' }); return id }
    if (/^\s*(?:drop\s+table|show\s+create\s+table)/i.test(sql) && sql.includes('"')) { Object.assign(job, { state: 'FAILED', reason: "FAILED: ParseException line 1:11 cannot recognize input near '\"'" }); return id }
    const table = /show\s+create\s+table\s+`(\w+)`\.`(\w+)`/i.exec(sql)
    if (table) { job.columns = [{ name: 'createtab_stmt', type: 'string' }]; job.rows = [[`CREATE EXTERNAL TABLE \`${table[1]}.${table[2]}\`(`], ["  `id` bigint COMMENT 'Its number')"], ["LOCATION 's3://shop/orders'"]]; return id }
    if (/^explain/i.test(sql)) { job.columns = [{ name: 'Query Plan', type: 'varchar' }]; job.rows = [['{"id":"1","name":"Output","children":[{"id":"2","name":"TableScan","descriptor":{"table":"awsdatacatalog:shop:orders"},"estimates":[{"outputRowCount":2500}],"children":[]}]}']]; return id }
    try {
      if (schema) await this.db.run(`USE "${schema}"`)
      const found = await this.db.runAndReadAll(sql.replace(/\bvery_slow\b/g, '1').replaceAll('`', '"').replace(/json_format\(CAST\(([^()]+) AS json\)\)/g, 'CAST(to_json($1) AS varchar)').replace(/ LOCATION '[^']*'/g, ''))
      const changed = type === 'DML' && !/^\s*(?:select|with|values)/i.test(sql)
      if (changed) { job.columns = [{ name: 'rows', type: 'bigint' }]; job.updated = Number(found.rowsChanged) }
      else if (type === 'DML') {
        const types = found.columnTypes().map(String)
        job.columns = found.columnNames().map((name, i) => ({ name, type: /^DECIMAL/.test(types[i]!) ? 'decimal' : /\[\]$/.test(types[i]!) ? 'array' : types[i] === 'BLOB' ? 'varbinary' : types[i]!.toLowerCase() }))
        job.rows = found.getRows().map((r) => r.map((v, i) => (v === null ? null : types[i] === 'BLOB' ? '01 ff' : String(v))))
      }
    } catch (error) { Object.assign(job, { state: 'FAILED', reason: `SYNTAX_ERROR: line 1:8: ${(error as Error).message.split('\n')[0]}` }) }
    return id
  }
}
