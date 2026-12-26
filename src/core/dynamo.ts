import { setTimeout as wait } from 'node:timers/promises'
import type { Diagram } from '../shared/diagram'
import {
  cellText, dynamoColumn, dynamoKind, dynamoOptions, dynamoPlace, DynamoSyntaxError, joinTypes, judgeDynamo, lift, parseOperation, regionOf, selectedNames, tableIn, typeOf, type Attribute, type Item,
} from '../shared/dynamo'
import { readJson } from '../shared/elastic'
import { tokenize } from '../shared/sql'
import type { DbObject, TableIndex, ResultColumn, ResultSet, ServerInfo, TableColumn, TableDetail } from '../shared/types'
import { awsProfileKeys, signAws, type AwsKeys } from './aws'
import { cellSize, clip, emptyResult, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { DbError, PartlySaved } from './errors'
import { openDoor, send, type Door } from './http'

/** What the server takes in one request. */
const IN_TRANSACTION = 100
const IN_BATCH = 25
/** How many items are looked at to find the columns of a table. */
const SAMPLE = 100
/** From how many read units on it is worth a word that a query was expensive. */
const DEAR = 100

type Key = { AttributeName: string; KeyType: 'HASH' | 'RANGE' }[]
interface Index { IndexName: string; KeySchema: Key; Projection: unknown; ProvisionedThroughput?: Throughput; IndexStatus?: string }
interface Throughput { ReadCapacityUnits: number; WriteCapacityUnits: number }
interface Table {
  TableName: string; TableStatus: string; KeySchema: Key; AttributeDefinitions: { AttributeName: string; AttributeType: string }[]; ItemCount?: number; TableSizeBytes?: number
  BillingModeSummary?: { BillingMode: string }; ProvisionedThroughput?: Throughput; GlobalSecondaryIndexes?: Index[]; LocalSecondaryIndexes?: Index[]
  StreamSpecification?: unknown; TableClassSummary?: { TableClass: string }; DeletionProtectionEnabled?: boolean
}
interface Answer {
  Items?: Item[]; Item?: Item; Attributes?: Item; Responses?: unknown; NextToken?: string; LastEvaluatedKey?: Item; Count?: number; TableNames?: string[]; LastEvaluatedTableName?: string
  UnprocessedItems?: Record<string, unknown[]>; UnprocessedKeys?: Record<string, unknown>; ConsumedCapacity?: { CapacityUnits?: number } | { CapacityUnits?: number }[]
}

interface Refusal { __type?: string; code?: string; message?: string; Message?: string; CancellationReasons?: { Code?: string; Message?: string }[] }
const THROTTLED = /^(?:Throttling(?:Exception|Error)?|ProvisionedThroughputExceeded(?:Exception)?|RequestLimitExceeded|LimitExceededException\.Throttled)$/

export function readDynamoError(status: number, answer: string): DbError {
  let refusal: Refusal = {}
  try { refusal = JSON.parse(answer) as Refusal } catch { /* Something else is listening there. */ }
  const code = (refusal.__type ?? refusal.code ?? '').split('#').at(-1)!
  const message = refusal.message ?? refusal.Message ?? ''
  if (!code) return new DbError(status === 200 ? 'This is not DynamoDB.' : `This is not DynamoDB, or something in front of it answered ${status}.`, { code: 'NOT_DYNAMODB' })
  if (/^(?:UnrecognizedClient|InvalidSignature|IncompleteSignature|MissingAuthenticationToken|InvalidClientTokenId)/.test(code)) {
    if (/Signature (?:expired|not yet current)/i.test(message)) return new DbError('The clock of this computer is wrong, so AWS refused the request.', { code: 'CLOCK', detail: message })
    return new DbError('AWS did not accept this access key.', { code: 'AUTHENTICATION_FAILED', detail: message })
  }
  if (/^ExpiredToken/.test(code)) return new DbError('These AWS keys were only for a while, and that has passed. Sign in again.', { code: 'EXPIRED' })
  if (/^AccessDenied/.test(code)) return new DbError(`This user may not do that. ${message}`, { code })
  if (code === 'ConditionalCheckFailedException') return new DbError('Nothing was changed, because no item with this key meets the condition.', { code })
  if (code === 'DuplicateItem') return new DbError('There is already an item with this key.', { code })
  if (code === 'ResourceNotFoundException') return new DbError(/non-existent table|resource not found/i.test(message) ? 'There is no such table or index.' : message, { code })
  if (code === 'TransactionCanceledException') {
    const at = refusal.CancellationReasons?.findIndex((r) => r.Code && r.Code !== 'None') ?? -1
    const reason = refusal.CancellationReasons?.[at]
    if (reason?.Code === 'ConditionalCheckFailed') return new DbError('An item was changed or deleted by someone else since you loaded it. Nothing was saved. Refresh and try again.', { code: 'ROW_CONFLICT', detail: `It is change ${at + 1}.` })
    if (reason?.Code === 'DuplicateItem' || /^Duplicate primary key/.test(reason?.Message ?? '')) return new DbError('There is already an item with this key. Nothing was saved.', { code: 'DuplicateItem', detail: `It is change ${at + 1}.` })
    if (reason) return new DbError(`${(reason.Message ?? message).replace(/([^.])$/, '$1.')} Nothing was saved.`, { code: reason.Code ?? code, detail: `It is change ${at + 1}.` })
  }
  // The statement stands next to the message already.
  return new DbError(message.replace(/^(Statement wasn't well formed, can't be processed): [\s\S]*$/, '$1. Names go in double quotes and texts in single quotes.') || code, { code })
}

/** Columns for items. Not every item has every one of them, and the server sends them in no order. */
export function columnsFor(items: Item[], keys: string[], types = new Map<string, string>()): ResultColumn[] {
  for (const item of items) for (const [name, value] of Object.entries(item)) types.set(name, joinTypes(types.get(name) ?? 'null', typeOf(value)))
  const others = [...types.keys()].filter((n) => !keys.includes(n)).sort((a, b) => (a < b ? -1 : 1))
  return [...keys.filter((k) => types.has(k)), ...others].map((name) => { const type = types.get(name)!; return { name, type, kind: dynamoKind(type) } })
}

/** A connection to DynamoDB, in a region of AWS or on this computer. The server keeps nothing between requests. */
/** Where DynamoDB is, when only its region is given. */
export function dynamoServer({ host, port }: { host: string; port: number }): { host: string; port: number } {
  const region = regionOf(host)
  return region ? { host: `dynamodb.${region}.amazonaws.com${region.startsWith('cn-') ? '.cn' : ''}`, port: 443 } : { host, port }
}

export class DynamoSession implements DbSession {
  private closed = false
  private running: AbortController | null = null
  private keys: Promise<AwsKeys> | null = null
  /** The changes that wait for COMMIT, as the server only takes a transaction whole. */
  private waiting: string[] | null = null
  private readonly keyNames = new Map<string, string[]>()
  /** Where the pages of a table begin, as the server has no OFFSET. A page of the server can hold several of them. */
  private pages: { sql: string; starts: Map<number, { token?: string; skip: number }> } = { sql: '', starts: new Map() }

  private constructor(private readonly options: OpenOptions, private readonly door: Door, private readonly encrypted: boolean, private readonly region: string, private readonly awsProfile: string | null) {}

  static async open(options: OpenOptions): Promise<DynamoSession> {
    const { profile } = options
    const region = regionOf(profile.host)
    const extra = dynamoOptions(profile.options ?? '')
    const there: OpenOptions = region ? { ...options, profile: { ...profile, ...dynamoServer(profile), tls: { ...profile.tls, mode: 'verify' } } } : options
    const { door, encrypted } = await openDoor(there, 'DynamoDB on your own computer has none, so choose no encryption for it.')
    const signedFor = region ?? extra.region ?? /(?:^|\.)([a-z]{2,3}(?:-[a-z]+)+-\d+)\./i.exec(profile.host)?.[1] ?? 'us-east-1'
    const session = new DynamoSession(there, door, encrypted, signedFor, profile.user ? null : extra.profile ?? (region ? 'default' : null))
    try {
      await session.ask('ListTables', { Limit: 1 }).catch((error: unknown) => {
        // Some users may only use one table, and may not list them.
        if (!(error instanceof DbError && /^AccessDenied/.test(error.info.code ?? ''))) throw error
      })
      return session
    } catch (error) {
      await session.close()
      throw error
    }
  }

  readonly transactionFailed = false
  get inTransaction(): boolean { return this.waiting !== null }
  get alive(): boolean { return !this.closed }

  private signIn(): Promise<AwsKeys> {
    const { profile, secrets } = this.options
    // The server that runs on one's own computer takes any key, but wants one.
    if (!this.awsProfile) return Promise.resolve({ id: profile.user || 'local', secret: secrets.password ?? '' })
    this.keys ??= awsProfileKeys(this.awsProfile)
    this.keys.catch(() => { this.keys = null })
    return this.keys
  }

  /** Sends one operation. Waits and tries again when the server is asked for more than was paid for. */
  private async ask(operation: string, body: object | string, signal: AbortSignal = AbortSignal.timeout(60_000)): Promise<Answer> {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    const { host, port } = this.options.profile
    const text = typeof body === 'string' ? body : JSON.stringify(body)
    const name = host.includes(':') ? `[${host}]` : host
    for (let attempt = 0; ; attempt++) {
      let keys = await this.signIn()
      if (keys.until && keys.until < Date.now() + 60_000) { this.keys = null; keys = await this.signIn() }
      const headers = signAws(keys, { region: this.region, service: 'dynamodb', body: text, headers: { host: port === 443 ? name : `${name}:${port}`, 'content-type': 'application/x-amz-json-1.0', 'x-amz-target': `DynamoDB_20120810.${operation}` } })
      const { status, answer } = await send(this.door, { method: 'POST', host, port, path: '/', headers, body: text }, signal)
      if (status === 200) {
        try { return JSON.parse(answer) as Answer } catch { throw readDynamoError(status, answer) }
      }
      const error = readDynamoError(status, answer)
      if (error.info.code === 'EXPIRED' && this.awsProfile && attempt === 0) { this.keys = null; continue }
      if (!THROTTLED.test(error.info.code ?? '') || attempt >= 7) throw error
      await this.pause(attempt, signal)
    }
  }

  private async pause(attempt: number, signal: AbortSignal): Promise<void> {
    await wait(Math.min(5000, 100 * 2 ** attempt) * (0.5 + Math.random() / 2), undefined, { signal }).catch(() => {})
    signal.throwIfAborted()
  }

  /** Runs one piece of work at a time, which can be stopped. */
  private async work<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.running) throw new DbError('This tab is already running a query.', { code: 'BUSY' })
    const running = (this.running = new AbortController())
    const limit = this.options.profile.statementTimeoutMs
    const late = limit > 0 ? setTimeout(() => running.abort(new DbError(`Stopped after ${limit / 1000} seconds, the limit set for this connection.`, { code: 'TIMEOUT' })), limit) : undefined
    try {
      return await job(running.signal)
    } finally {
      clearTimeout(late)
      this.running = null
    }
  }

  private async *read(sql: string, signal: AbortSignal, { limit, token }: { limit?: number; token?: string | undefined } = {}): AsyncGenerator<{ items: Item[]; next?: string; units: number }> {
    const { statement, parameters } = lift(sql)
    let next = token
    do {
      const answer = await this.ask('ExecuteStatement', { Statement: statement, ...(parameters.length ? { Parameters: parameters } : {}), ...(limit ? { Limit: limit } : {}), ...(next ? { NextToken: next } : {}), ReturnConsumedCapacity: 'TOTAL' }, signal)
      next = answer.NextToken
      yield { items: answer.Items ?? [], ...(next ? { next } : {}), units: unitsOf(answer) }
    } while (next)
  }

  /** The names of the key of a table, so that they can come first. Nothing depends on them. */
  private async keysOf(table: string | null, signal?: AbortSignal): Promise<string[]> {
    if (!table) return []
    if (!this.keyNames.has(table)) await this.table(table, signal).catch(() => {})
    return this.keyNames.get(table) ?? []
  }

  async execute(sql: string, { maxRows }: ExecuteOptions): Promise<ResultSet[]> {
    const started = performance.now()
    const word = /^\s*(BEGIN|COMMIT|ROLLBACK)(?:\s+TRANSACTION)?\s*;?\s*$/i.exec(sql)?.[1]?.toUpperCase()
    if (word) {
      const set = emptyResult(sql)
      if (word === 'BEGIN') this.waiting ??= []
      else if (word === 'ROLLBACK') this.waiting = null
      else await this.commit()
      set.durationMs = performance.now() - started
      return [set]
    }
    let sets: ResultSet[] = []
    try {
      await this.work(async (signal) => {
        const operation = written(() => parseOperation(sql))
        sets = operation ? await this.operate(sql, operation, maxRows, signal) : [await this.statement(sql, maxRows, signal)]
      })
    } catch (error) {
      if (!(error instanceof DbError && error.info.code === 'CANCELLED')) throw error
      sets = [{ ...emptyResult(sql), cancelled: true }]
    }
    for (const set of sets) set.durationMs = performance.now() - started
    return sets
  }

  private async statement(sql: string, maxRows: number, signal: AbortSignal): Promise<ResultSet> {
    const set = emptyResult(sql)
    const { verb, effect } = judgeDynamo(sql)
    if (effect === 'write' && this.waiting) {
      if (this.waiting.length >= IN_TRANSACTION) throw new DbError(`DynamoDB takes at most ${IN_TRANSACTION} changes together. Save these first.`, { code: 'TOO_MANY' })
      this.waiting.push(sql)
      set.affected = 1
      set.notices.push('This waits for COMMIT. DynamoDB gets all changes of a transaction at once.')
      return set
    }
    if (effect === 'write') {
      const returning = tokenize(sql, 'dynamo').some((t) => t.kind === 'word' && /^RETURNING$/i.test(t.text))
      // Deleting an item that is not there is no mistake to the server, so it is asked what it deleted.
      const looks = verb === 'DELETE' && !returning
      const items: Item[] = []
      for await (const page of this.read(looks ? `${sql.trim().replace(/;$/, '')}\nRETURNING ALL OLD *` : sql, signal)) items.push(...page.items)
      set.affected = looks ? items.length : 1
      if (returning) fill(set, items, await this.keysOf(tableIn(sql), signal), maxRows)
      return set
    }
    const items: Item[] = []
    let units = 0
    let size = 0
    for await (const page of this.read(sql, signal)) {
      units += page.units
      for (const item of page.items) {
        if (items.length >= maxRows || size > MAX_RESULT_CHARS) { set.truncated = true; break }
        items.push(item)
        size += JSON.stringify(item).length
      }
      if (items.length >= maxRows && page.next) set.truncated = true
      if (set.truncated) break
    }
    if (units >= DEAR) set.notices.push(`This used ${Math.round(units).toLocaleString('en')} read units, which AWS charges for. Naming the partition key in WHERE reads less.`)
    const names = selectedNames(sql)
    fill(set, items, names ?? (await this.keysOf(tableIn(sql), signal)), maxRows, names !== null)
    return set
  }

  private async commit(): Promise<void> {
    const waiting = this.waiting ?? []
    this.waiting = null
    if (!waiting.length) return
    const all = waiting.map((sql) => { const { statement, parameters } = lift(sql); return { Statement: statement, ...(parameters.length ? { Parameters: parameters } : {}) } })
    await this.work(async (signal) => {
      // Costs half of a transaction, and does the same.
      if (all.length > 1) return void (await this.ask('ExecuteTransaction', { TransactStatements: all }, signal))
      await this.ask('ExecuteStatement', all[0]!, signal).catch((error: unknown) => {
        if (error instanceof DbError && error.info.code === 'ConditionalCheckFailedException') throw new DbError('This item was changed or deleted by someone else since you loaded it. Nothing was saved. Refresh and try again.', { code: 'ROW_CONFLICT' })
        throw error
      })
    })
  }

  /** Runs an operation of the server, and shows its answer as rows where it can. */
  private async operate(sql: string, { name, body }: { name: string; body: string }, maxRows: number, signal: AbortSignal): Promise<ResultSet[]> {
    const set = emptyResult(sql)
    const { effect } = judgeDynamo(sql)
    if (this.waiting && effect !== 'read') throw new DbError(`${name} cannot wait for COMMIT. Only INSERT, UPDATE and DELETE can.`, { code: 'IN_TRANSACTION' })
    const wanted = JSON.parse(body) as Record<string, unknown>
    const table = typeof wanted['TableName'] === 'string' ? wanted['TableName'] : null
    if (name === 'Scan' || name === 'Query') {
      const items: Item[] = []
      let counted = 0
      let next = wanted['ExclusiveStartKey']
      do {
        const answer = await this.ask(name, next === undefined ? body : withField(body, 'ExclusiveStartKey', next), signal)
        next = answer.LastEvaluatedKey
        counted += answer.Count ?? 0
        items.push(...(answer.Items ?? []))
        // Whoever asks for a number of items gets that many.
      } while (next && wanted['Limit'] === undefined && items.length <= maxRows)
      if (wanted['Select'] === 'COUNT') {
        set.columns = [{ name: 'count', type: 'number', kind: 'number' }]
        set.rows = [[String(counted)]]
      } else {
        if (next && wanted['Limit'] === undefined) set.truncated = true
        fill(set, items, await this.keysOf(table, signal), maxRows)
      }
      return [set]
    }
    const answer = await this.ask(name, body, signal)
    if (name === 'CreateTable' || name === 'DeleteTable') {
      if (table) { this.keyNames.delete(table); await this.settled(table, name === 'CreateTable', signal) }
      return [set]
    }
    if (name === 'ListTables') {
      const names = [...(answer.TableNames ?? [])]
      let last = answer.LastEvaluatedTableName
      while (last && wanted['Limit'] === undefined) {
        const more = await this.ask(name, { ExclusiveStartTableName: last }, signal)
        names.push(...(more.TableNames ?? []))
        last = more.LastEvaluatedTableName
      }
      set.columns = [{ name: 'table', type: 'string', kind: 'text' }]
      set.rows = names.slice(0, maxRows).map((n) => [n])
      set.truncated = names.length > maxRows
      return [set]
    }
    if (name === 'BatchGetItem' && answer.Responses) {
      const found = Object.entries(answer.Responses as Record<string, Item[]>)
      if (Object.keys(answer.UnprocessedKeys ?? {}).length) set.notices.push('The server left some keys out. Ask for them again.')
      return Promise.all(found.map(async ([from, items]) => { const one = { ...emptyResult(sql), notices: set.notices }; fill(one, items, await this.keysOf(from, signal), maxRows); return one }))
    }
    if (/^(?:TransactGetItems|BatchExecuteStatement|ExecuteTransaction)$/.test(name) && Array.isArray(answer.Responses)) {
      const refused = (answer.Responses as { Error?: { Message?: string; Code?: string } }[]).filter((r) => r.Error)
      if (refused.length) set.notices.push(...refused.map((r) => `${r.Error!.Code}: ${r.Error!.Message}`))
      fill(set, (answer.Responses as { Item?: Item }[]).flatMap((r) => (r.Item ? [r.Item] : [])), [], maxRows)
      return [set]
    }
    if (name === 'GetItem') { fill(set, answer.Item ? [answer.Item] : [], await this.keysOf(table, signal), maxRows); return [set] }
    if (effect === 'write') {
      const requests = Object.values((wanted['RequestItems'] ?? {}) as Record<string, unknown[]>).flat().length
      const left = Object.values(answer.UnprocessedItems ?? {}).flat().length
      if (left) throw new PartlySaved(`${left} of ${requests} changes were not made, because the server had too much to do.`, { code: 'THROTTLED', detail: `${requests - left} of them were saved.` }, requests - left)
      set.affected = name === 'BatchWriteItem' ? requests : name === 'TransactWriteItems' ? (wanted['TransactItems'] as unknown[] | undefined)?.length ?? 0 : 1
      if (answer.Attributes) fill(set, [answer.Attributes], await this.keysOf(table, signal), maxRows)
      return [set]
    }
    set.columns = [{ name: 'answer', type: 'map', kind: 'json' }]
    set.rows = [[clip(JSON.stringify(answer, null, 2))]]
    return [set]
  }

  /** The server answers before a new table can be used, or an old one is gone. */
  private async settled(table: string, there: boolean, signal: AbortSignal): Promise<void> {
    for (const end = Date.now() + 120_000; Date.now() < end;) {
      const status = await this.table(table, signal).then((t) => t.TableStatus, (error: unknown) => {
        if (error instanceof DbError && error.info.code === 'ResourceNotFoundException') return null
        throw error
      })
      if (there ? status === 'ACTIVE' : status === null) return
      await this.pause(3, signal)
    }
  }

  /** One page of a table. Items are left as they come, because their columns are those of the whole table. */
  async browse(sql: string, offset: number, limit: number): Promise<{ items: Item[]; hasMore: boolean; durationMs: number }> {
    const started = performance.now()
    if (this.pages.sql !== sql || offset === 0) this.pages = { sql, starts: new Map([[0, { skip: 0 }]]) }
    const { starts } = this.pages
    const from = Math.max(0, ...[...starts.keys()].filter((n) => n <= offset))
    const start = starts.get(from)!
    const items: Item[] = []
    let hasMore = false
    // The server counts what it looks at and not what it finds, so with a condition it decides itself.
    const free = tokenize(sql, 'dynamo').some((t) => t.kind === 'word' && /^WHERE$/i.test(t.text))
    await this.work(async (signal) => {
      let at = from - start.skip
      let token = start.token
      const end = offset + limit
      for await (const page of this.read(sql, signal, { ...(free ? {} : { limit: end - at + 1 }), token })) {
        for (const [i, item] of page.items.entries()) {
          if (at === end) { starts.set(end, { ...(token ? { token } : {}), skip: i }); hasMore = true; break }
          if (at >= offset) items.push(item)
          at++
        }
        if (hasMore) break
        token = page.next
      }
    })
    return { items, hasMore, durationMs: performance.now() - started }
  }

  /** How many items a query finds, which only reading all of them tells. */
  count(sql: string): Promise<string> {
    return this.work(async (signal) => {
      if (written(() => parseOperation(sql))) return String((await this.operate(sql, parseOperation(sql)!, 1, signal))[0]!.rows[0]![0])
      let counted = 0
      for await (const page of this.read(sql, signal)) counted += page.items.length
      return String(counted)
    })
  }

  /** Adds items, each on its own. Those that were saved stay when one is refused. `keys` tells which items have the same key. */
  async insertAll(statements: string[], keys: string[]): Promise<void> {
    let saved = 0
    await this.work(async (signal) => {
      const all = statements.map((sql) => { const { statement, parameters } = lift(sql); return { Statement: statement, ...(parameters.length ? { Parameters: parameters } : {}) } })
      for (let i = 0; i < all.length;) {
        // The server refuses a batch that has one key twice. In the next one, the second is said to be there already.
        const taken = new Set<string>()
        let end = i
        while (end < all.length && end - i < IN_BATCH && !taken.has(keys[end]!)) taken.add(keys[end++]!)
        let left = all.slice(i, end)
        i = end
        for (let attempt = 0; left.length; attempt++) {
          let answers: { Error?: { Code?: string; Message?: string } }[]
          try {
            answers = (await this.ask('BatchExecuteStatement', { Statements: left }, signal)).Responses as typeof answers
          } catch (error) {
            // One key can be written in two ways, such as 1 and 1.0.
            if (!(error instanceof DbError && /duplicates/i.test(error.message)) || left.length === 1) throw error
            for (const one of left) { await this.ask('ExecuteStatement', one, signal); saved++ }
            break
          }
          const again: typeof left = []
          let refused: { Code?: string; Message?: string } | null = null
          for (const [n, { Error: error }] of answers.entries()) {
            if (!error) saved++
            else if (THROTTLED.test(error.Code ?? '') && attempt < 7) again.push(left[n]!)
            else refused ??= error
          }
          if (refused) throw refused.Code === 'DuplicateItem' ? new DbError('There is already an item with this key.', { code: 'DuplicateItem' }) : new DbError(refused.Message ?? 'The server refused an item.', refused.Code ? { code: refused.Code } : {})
          left = again
          if (left.length) await this.pause(attempt, signal)
        }
      }
    }).catch((error: unknown) => {
      const info: { code?: string } = error instanceof DbError ? error.info : {}
      throw new PartlySaved((error as Error).message, info.code ? { code: info.code } : {}, saved)
    })
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (written(() => parseOperation(sql)) || judgeDynamo(sql).effect !== 'read') throw new DbError('Only a SELECT can be exported.')
    const abort = (): void => void this.cancel()
    signal.addEventListener('abort', abort, { once: true })
    try {
      await this.work(async (stop) => {
        const names = selectedNames(sql)
        const keys = names ?? (await this.keysOf(tableIn(sql), stop))
        // Any item can bring a column that no other has, so all are looked at before the first is written.
        const types = new Map<string, string>()
        for await (const page of this.read(sql, stop)) columnsFor(page.items, keys, types)
        const columns = columnsFor([], keys, names ? new Map([...names.map((n): [string, string] => [n, 'null']), ...types]) : types)
        await sink.columns(columns)
        for await (const page of this.read(sql, stop)) if (page.items.length) await sink.rows(page.items.map((item) => columns.map((c) => cellText(item[c.name], c.type))))
      })
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  cancel(): Promise<void> {
    this.running?.abort(new DbError('Cancelled.', { code: 'CANCELLED' }))
    return Promise.resolve()
  }

  useDatabase(): Promise<void> { return Promise.resolve() }

  async close(): Promise<void> {
    if (this.closed) return
    await this.cancel()
    this.closed = true
    this.door.destroy()
  }

  serverInfo(): Promise<ServerInfo> {
    const name = dynamoPlace(this.options.profile.host.replace(/^dynamodb\.(.+)\.amazonaws\.com(?:\.cn)?$/, '$1'))
    return Promise.resolve({ version: '', flavor: 'DynamoDB', encrypted: this.encrypted, database: name, databases: [name], schemas: [name] })
  }

  private async table(name: string, signal?: AbortSignal): Promise<Table> {
    const { Table: table } = (await this.ask('DescribeTable', { TableName: name }, signal)) as unknown as { Table: Table }
    this.keyNames.set(name, keyOf(table.KeySchema))
    return table
  }

  private async tables(): Promise<string[]> {
    const names: string[] = []
    let last: string | undefined
    do {
      const answer = await this.ask('ListTables', last ? { ExclusiveStartTableName: last } : {})
      names.push(...(answer.TableNames ?? []))
      last = answer.LastEvaluatedTableName
    } while (last)
    return names
  }

  async listObjects(): Promise<DbObject[]> {
    const names = await this.tables()
    // The server counts about every six hours. With very many tables asking for each takes too long.
    const about = names.length <= 200 ? await some(names, (n) => this.table(n).catch(() => null)) : []
    return names.map((name, i) => ({ name, kind: 'table', rowEstimate: about[i]?.ItemCount ?? null, sizeBytes: about[i]?.TableSizeBytes ?? null }))
  }

  private async sample(name: string): Promise<Item[]> {
    return (await this.ask('Scan', { TableName: name, Limit: SAMPLE })).Items ?? []
  }

  async describeTable(schema: string, name: string): Promise<TableDetail> {
    const [table, items] = await Promise.all([this.table(name), this.sample(name).catch((): Item[] => [])])
    const key = keyOf(table.KeySchema)
    const indexes = [...(table.GlobalSecondaryIndexes ?? []).map((i) => ({ ...i, where: 'Global' })), ...(table.LocalSecondaryIndexes ?? []).map((i) => ({ ...i, where: 'Local' }))]
    // What is part of a key has its type written down, even when no item has it.
    const types = new Map(table.AttributeDefinitions.map((a): [string, string] => [a.AttributeName, typeOf({ [a.AttributeType]: '' } as Attribute)]))
    const columns = columnsFor(items, key, types).map(({ name: column, type }): TableColumn => {
      const inside = indexes.filter((i) => keyOf(i.KeySchema).includes(column)).map((i) => i.IndexName)
      const role = column === key[0] ? 'Partition key' : column === key[1] ? 'Sort key' : ''
      return dynamoColumn(column, type, { primaryKey: key.includes(column), nullable: !key.includes(column), comment: [role, inside.length ? `Key of the index ${inside.join(', ')}` : ''].filter(Boolean).join('. ') })
    })
    return {
      schema, name, kind: 'table', columns, foreignKeys: [], referencedBy: [], rowKey: key,
      indexes: [{ name: 'Primary key', unique: true, primary: true, columns: key, method: '' }, ...indexes.map((i): TableIndex => ({ name: i.IndexName, unique: false, primary: false, columns: keyOf(i.KeySchema), method: i.where }))],
    }
  }

  async diagram(): Promise<Diagram> {
    const tables = await some((await this.tables()).slice(0, 200), (n) => this.table(n))
    return { tables: tables.map((t) => ({ name: t.TableName, columns: t.AttributeDefinitions.map((a) => ({ name: a.AttributeName, type: typeOf({ [a.AttributeType]: '' } as Attribute), primaryKey: keyOf(t.KeySchema).includes(a.AttributeName) })) })), keys: [] }
  }

  async columnNames(): Promise<Record<string, string[]>> {
    const names = (await this.tables()).slice(0, 100)
    const found = await some(names, async (n): Promise<[string, string[]]> => {
      const keys = await this.keysOf(n)
      return [n, columnsFor((await this.ask('Scan', { TableName: n, Limit: 20 }).catch((): Answer => ({}))).Items ?? [], keys, new Map(keys.map((k) => [k, 'null']))).map((c) => c.name)]
    })
    return Object.fromEntries(found)
  }

  /** The operation that makes the table again, without its items. */
  async definition(_schema: string, { name }: Pick<DbObject, 'name'>): Promise<string> {
    const t = await this.table(name)
    const paid = t.BillingModeSummary?.BillingMode === 'PAY_PER_REQUEST'
    const units = (p?: Throughput): object => (paid || !p ? {} : { ProvisionedThroughput: { ReadCapacityUnits: p.ReadCapacityUnits, WriteCapacityUnits: p.WriteCapacityUnits } })
    const index = (i: Index): object => ({ IndexName: i.IndexName, KeySchema: i.KeySchema, Projection: i.Projection })
    return `CreateTable ${JSON.stringify({
      TableName: t.TableName, BillingMode: paid ? 'PAY_PER_REQUEST' : 'PROVISIONED', ...units(t.ProvisionedThroughput), AttributeDefinitions: t.AttributeDefinitions, KeySchema: t.KeySchema,
      ...(t.GlobalSecondaryIndexes ? { GlobalSecondaryIndexes: t.GlobalSecondaryIndexes.map((i) => ({ ...index(i), ...units(i.ProvisionedThroughput) })) } : {}),
      ...(t.LocalSecondaryIndexes ? { LocalSecondaryIndexes: t.LocalSecondaryIndexes.map(index) } : {}),
      ...(t.StreamSpecification ? { StreamSpecification: t.StreamSpecification } : {}), ...(t.TableClassSummary ? { TableClass: t.TableClassSummary.TableClass } : {}),
      ...(t.DeletionProtectionEnabled ? { DeletionProtectionEnabled: true } : {}),
    }, null, 2)}`
  }
}

const keyOf = (key: Key): string[] => [...key].sort((a, b) => (a.KeyType === b.KeyType ? 0 : a.KeyType === 'HASH' ? -1 : 1)).map((k) => k.AttributeName)
const unitsOf = ({ ConsumedCapacity: used }: Answer): number => (used ? [used].flat().reduce((n, c) => n + (c.CapacityUnits ?? 0), 0) : 0)

/** Adds a field to what was written, whose own numbers stay as they are. */
const withField = (body: string, name: string, value: unknown): string => JSON.stringify({ ...(readJson(body) as object), [name]: value })

function written<T>(read: () => T): T {
  try { return read() } catch (error) {
    if (error instanceof DynamoSyntaxError) throw new DbError(error.message, { code: 'SYNTAX', position: error.position })
    throw error
  }
}

function fill(set: ResultSet, items: Item[], first: string[], maxRows: number, all = false): void {
  set.columns = columnsFor(items, first, all ? new Map(first.map((n) => [n, 'null'])) : undefined)
  let size = 0
  for (const item of items) {
    if (set.rows.length >= maxRows || size > MAX_RESULT_CHARS) { set.truncated = true; return }
    const cells = set.columns.map((c) => clip(cellText(item[c.name], c.type)))
    for (const cell of cells) size += cellSize(cell)
    set.rows.push(cells)
  }
}

/** Does the same for all, ten at a time. */
async function some<A, B>(list: A[], job: (one: A) => Promise<B>): Promise<B[]> {
  const out: B[] = new Array(list.length) as B[]
  const queue = list.entries()
  await Promise.all(Array.from({ length: Math.min(10, list.length) }, async () => { for (const [i, one] of queue) out[i] = await job(one) }))
  return out
}
