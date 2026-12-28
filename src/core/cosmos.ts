import type { Container, ContainerDefinition, CosmosClient, CosmosClientOptions, PartitionKey, PatchOperation } from '@azure/cosmos'
import type { createHttpHeaders as MakeHeaders } from '@azure/core-rest-pipeline'
import { randomUUID } from 'node:crypto'
import {
  cosmosCell, cosmosColumn, cosmosField, cosmosKind, cosmosType, COSMOS_INNER, CosmosSyntaxError, createCosmos, EMULATOR_KEY, ETAG, isCosmos, judgeCosmos, parseCosmos,
  type CosmosCommand, type CosmosItem, type CosmosValue,
} from '../shared/cosmos'
import type { Diagram } from '../shared/diagram'
import { joinTypes } from '../shared/dynamo'
import { mssqlSignIn } from '../shared/mssql'
import type { DbObject, ResultColumn, ResultSet, ServerInfo, TableColumn, TableDetail } from '../shared/types'
import { cellSize, clip, emptyResult, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { entraToken } from './entra'
import { DbError, PartlySaved } from './errors'
import { openDoor, send, type Door } from './http'

/** How many items are looked at to find the columns of a container. */
const SAMPLE = 100
const PAGE = 1000
/** From how many request units on it is worth a word that a query was expensive. */
const DEAR = 100
/** How many items are written at the same time. */
const AT_ONCE = 20
/** The server takes this many changes of one item in one request. */
const MOST_STEPS = 10

interface Refusal { code?: number | string; message?: string; body?: { message?: string }; substatus?: number; name?: string }
/** What the server said, in words that help. */
export function readCosmosError(error: unknown, container = ''): DbError {
  if (error instanceof DbError) return error
  const { code, message = '', body } = error as Refusal
  const said = (body?.message ?? message).replace(/\r?\n\s*ActivityId:[\s\S]*$/, '').trim()
  const known = typeof code === 'number' || /^\d{3}$/.test(String(code)) ? Number(code) : 0
  if (!known) return new DbError(message || String(code), typeof code === 'string' ? { code } : {})
  const detail = said ? { detail: said } : {}
  if (known === 401) return new DbError(/time|date/i.test(said) && /not valid|expired|current/i.test(said) ? 'The clock of this computer is wrong, so Azure refused the request.' : 'Azure Cosmos DB did not accept this key.', { code: 'AUTHENTICATION_FAILED', ...detail })
  if (known === 403) return new DbError(/firewall|originated from|\bIP\b/i.test(said) ? 'The firewall of this account does not let this computer in.' : 'This sign-in may not do that. With Microsoft Entra it needs a role for the data, such as Cosmos DB Built-in Data Contributor, and cannot make or delete containers.', { code: 'FORBIDDEN', ...detail })
  if (known === 404) return new DbError(container ? `There is no container ${container} in this database.` : 'There is no such database, container or item.', { code: 'NOT_FOUND', ...detail })
  if (known === 409) return new DbError('There is already an item with this id in its partition, or with the same unique key.', { code: 'CONFLICT', ...detail })
  if (known === 412) return new DbError('Someone else changed this item since you loaded it. Nothing was saved. Refresh and try again.', { code: 'ROW_CONFLICT' })
  if (known === 413) return new DbError('An item can hold at most 2 MB.', { code: 'TOO_LARGE', ...detail })
  if (known === 429) return new DbError('This container has used up its throughput for now. Try again, read less, or give it more request units.', { code: 'THROTTLED', ...detail })
  const wrong = /"message":"((?:[^"\\]|\\.)+)"/.exec(said)?.[1]
  const place = /"location":\{"start":(\d+)/.exec(said)?.[1]
  return new DbError(wrong ? (JSON.parse(`"${wrong}"`) as string) : said || 'The server did not accept this statement. Check it for mistakes.', { code: String(known), ...(place ? { position: Number(place) } : {}) })
}

const at = (item: CosmosItem, path: string[]): CosmosValue | undefined => path.reduce<CosmosValue | undefined>((v, p) => (v !== null && typeof v === 'object' ? (v as CosmosItem)[p] : undefined), item)
/** The value for a column, which can be inside another one when it is part of the partition key. */
export const cosmosAt = (item: CosmosItem, name: string): CosmosValue | undefined => (Object.hasOwn(item, name) || !name.includes('.') ? item[name] : at(item, name.split('.')))
const isItem = (value: CosmosValue | undefined): value is CosmosItem => cosmosType(value) === 'object'

/** Columns for items. Not every item has every one of them. What the server keeps itself comes last. */
export function cosmosColumns(items: CosmosItem[], keys: string[] = [], types = new Map<string, string>()): ResultColumn[] {
  const whole = items.some((i) => '_rid' in i)
  for (const key of keys) types.set(key, types.get(key) ?? 'null')
  for (const item of items) {
    for (const [name, value] of Object.entries(item)) if (!whole || !COSMOS_INNER.has(name)) types.set(name, joinTypes(types.get(name) ?? 'null', cosmosType(value)))
    for (const key of keys) if (key.includes('.')) types.set(key, joinTypes(types.get(key)!, cosmosType(cosmosAt(item, key))))
  }
  const last = ['_ts', ETAG]
  return [...[...types.keys()].filter((n) => !last.includes(n)), ...last.filter((n) => types.has(n))].map((name) => { const type = types.get(name)!; return { name, type, kind: cosmosKind(type) } })
}

/** A connection to one database of an account. The server keeps nothing between requests. */
export class CosmosSession implements DbSession {
  private closed = false
  private running: AbortController | null = null
  private database: string
  private readonly paths = new Map<string, string[][]>()

  private constructor(private readonly client: CosmosClient, private readonly door: Door, private readonly encrypted: boolean, private readonly limit: number, private readonly readOnly: boolean, database: string) { this.database = database }

  static async open(options: OpenOptions): Promise<CosmosSession> {
    const { profile, secrets } = options
    const hosted = isCosmos(profile.host)
    const there: OpenOptions = hosted ? { ...options, profile: { ...profile, tls: { ...profile.tls, mode: 'verify' } } } : options
    const signin = mssqlSignIn(profile.options)
    if (signin === 'sql' && hosted && !secrets.password) throw new DbError('Enter a key of this account, which the Azure portal shows under Keys.', { code: 'NO_SIGN_IN' })
    if (signin !== 'sql' && !hosted) throw new DbError('Microsoft Entra only signs in to an account in Azure. Use the key for this server.', { code: 'NO_SIGN_IN' })
    if (signin === 'sql' && secrets.password && !/^[A-Za-z\d+/]+={0,2}$/.test(secrets.password.trim())) throw new DbError('This is not a key of Azure Cosmos DB. One is long and ends in ==.', { code: 'NO_SIGN_IN' })
    const { door, encrypted } = await openDoor(there, 'The emulator can run without it, so choose no encryption for it.')
    const { host, port } = profile
    const name = host.includes(':') ? `[${host}]` : host
    const [{ CosmosClient }, { createHttpHeaders }] = await Promise.all([import('@azure/cosmos'), import('@azure/core-rest-pipeline')])
    const client = new CosmosClient({
      endpoint: `${encrypted ? 'https' : 'http'}://${name}:${port}/`,
      // The other addresses of an account are not known to the SSH tunnel, and the first one always works.
      connectionPolicy: { enableEndpointDiscovery: false, requestTimeout: 120_000, retryOptions: { maxRetryAttemptCount: 9, fixedRetryIntervalInMilliseconds: 0, maxWaitTimeInSeconds: 30 } },
      userAgentSuffix: 'Storelight', httpClient: through(door, createHttpHeaders),
      ...(signin === 'sql' ? { key: secrets.password?.trim() || EMULATOR_KEY } : { aadCredentials: { getToken: async () => ({ token: await entraToken(profile, secrets), expiresOnTimestamp: Date.now() + 4 * 60_000 }) } }),
    })
    const session = new CosmosSession(client, door, encrypted, profile.statementTimeoutMs, profile.readOnly, options.database || profile.database)
    try {
      const names = await session.databases()
      session.database ||= names[0] ?? ''
      if (session.database && names.length && !names.includes(session.database)) throw new DbError(`There is no database ${session.database} in this account.`, { code: 'NO_DATABASE' })
      return session
    } catch (error) {
      await session.close()
      throw readCosmosError(error)
    }
  }

  readonly transactionFailed = false
  readonly inTransaction = false
  /** Only items of one partition can be saved as one, so each is saved by itself. */
  readonly atomic = false
  get alive(): boolean { return !this.closed }

  private async databases(): Promise<string[]> { return (await this.client.databases.readAll().fetchAll()).resources.map((d) => d.id).sort((a, b) => a.localeCompare(b)) }
  private get here() {
    if (!this.database) throw new DbError('This account has no database yet. Make one with: CREATE DATABASE name', { code: 'NO_DATABASE' })
    return this.client.database(this.database)
  }
  private async containers(): Promise<ContainerDefinition[]> { return this.database ? (await this.here.containers.readAll().fetchAll()).resources.sort((a, b) => a.id!.localeCompare(b.id!)) : [] }
  private async keyPaths(container: Container): Promise<string[][]> {
    const key = JSON.stringify([this.database, container.id])
    const known = this.paths.get(key)
    if (known) return known
    const { resource } = await container.read().catch((error: unknown) => { throw readCosmosError(error, container.id) })
    const found = partsOf(resource?.partitionKey?.paths)
    this.paths.set(key, found)
    return found
  }

  /** Runs one piece of work at a time, which can be stopped. */
  private async work<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    if (this.running) throw new DbError('This tab is already running a query.', { code: 'BUSY' })
    const running = (this.running = new AbortController())
    const late = this.limit > 0 ? setTimeout(() => running.abort(new DbError(`Stopped after ${this.limit / 1000} seconds, the limit set for this connection.`, { code: 'TIMEOUT' })), this.limit) : undefined
    try {
      return await job(running.signal)
    } catch (error) {
      // The library says in its own way that it was stopped.
      running.signal.throwIfAborted()
      throw readCosmosError(error)
    } finally {
      clearTimeout(late)
      this.running = null
    }
  }

  /** The container that a query names. A query copied from the portal says only "FROM c", which is clear when there is just one. */
  private async containerOf(command: CosmosCommand & { type: 'query' }): Promise<Container> {
    const names = (await this.containers()).map((c) => c.id!)
    const found = names.find((n) => n === command.container) ?? (names.length === 1 || (command.container === null && names.length) ? names[0] : undefined)
    if (found) return this.here.container(found)
    throw new DbError(names.length ? `There is no container ${command.container!}. Write the name of the container after FROM, such as: SELECT * FROM ${/^\w+$/.test(names[0]!) ? names[0]! : JSON.stringify(names[0]!)} c` : 'This database has no containers yet.', { code: 'NOT_FOUND' })
  }

  private async *read(command: CosmosCommand & { type: 'query' }, signal: AbortSignal, size = PAGE): AsyncGenerator<{ values: CosmosValue[]; units: number }> {
    const container = await this.containerOf(command)
    const pages = container.items.query<CosmosValue>(command.sql, { abortSignal: signal, maxItemCount: size, maxDegreeOfParallelism: 8 })
    try {
      while (pages.hasMoreResults()) {
        const page = await pages.fetchNext()
        signal.throwIfAborted()
        yield { values: page.resources ?? [], units: page.requestCharge ?? 0 }
      }
    } catch (error) {
      signal.throwIfAborted()
      const known = readCosmosError(error, container.id)
      const { position } = known.info
      if (position !== undefined && position >= command.moved.from) throw new DbError(known.message, { ...known.info, position: position + command.moved.by })
      throw known
    }
  }

  private parse(sql: string): CosmosCommand {
    try { return parseCosmos(sql) } catch (error) {
      if (error instanceof CosmosSyntaxError) throw new DbError(error.message, { code: 'SYNTAX', position: error.position })
      throw error
    }
  }

  async execute(sql: string, { maxRows, readOnly = false }: ExecuteOptions): Promise<ResultSet[]> {
    if (/^(?:BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return []
    const started = performance.now()
    const set = emptyResult(sql)
    if ((readOnly || this.readOnly) && judgeCosmos(sql).effect !== 'read') throw new DbError('This may only read, so it was not run.', { code: 'READ_ONLY' })
    const command = this.parse(sql)
    try {
      await this.work((signal) => this.run(command, set, maxRows, signal))
    } catch (error) {
      if (!(error instanceof DbError && error.info.code === 'CANCELLED')) throw error
      set.cancelled = true
    }
    set.durationMs = performance.now() - started
    return [set]
  }

  private async run(command: CosmosCommand, set: ResultSet, maxRows: number, signal: AbortSignal): Promise<void> {
    if (command.type === 'query') {
      const values: CosmosValue[] = []
      let units = 0
      let size = 0
      for await (const page of this.read(command, signal, Math.min(PAGE, maxRows + 1))) {
        units += page.units
        for (const value of page.values) {
          if (values.length >= maxRows || size > MAX_RESULT_CHARS) { set.truncated = true; break }
          values.push(value)
          size += JSON.stringify(value).length
        }
        if (set.truncated) break
      }
      if (units >= DEAR) set.notices.push(`This used ${Math.round(units).toLocaleString('en')} request units. Naming the partition key in WHERE reads less.`)
      fill(set, values)
      return
    }
    if (command.type === 'insert') return void (set.affected = await this.insert(command, signal))
    if (command.type === 'change') return void (set.affected = await this.change(command, signal))
    if (command.type === 'createDatabase') return void (await this.client.databases.create({ id: command.name }))
    if (command.type === 'dropDatabase') { await this.client.database(command.name).delete(); if (this.database === command.name) this.database = ''; return }
    if (command.type === 'drop') { await this.here.container(command.name).delete().catch((error: unknown) => { throw readCosmosError(error, command.name) }); this.paths.clear(); return }
    const { name, paths, throughput, autoscale, ttl, unique, indexing } = command.container
    await this.here.containers.create({
      id: name, partitionKey: { paths, version: 2 as never, ...(paths.length > 1 ? { kind: 'MultiHash' as never } : {}) }, ...(throughput ? { throughput } : {}), ...(autoscale ? { maxThroughput: autoscale } : {}),
      ...(ttl === undefined ? {} : { defaultTtl: ttl }), ...(unique ? { uniqueKeyPolicy: { uniqueKeys: unique.map((p) => ({ paths: p })) } } : {}), ...(indexing ? { indexingPolicy: indexing } : {}),
    }).catch((error: unknown) => { throw (error as Refusal).code === 409 ? new DbError(`There is already a container ${name}.`, { code: 'CONFLICT' }) : error })
  }

  /** Does one piece of work for each, a few at the same time. Says how many were done when one fails. */
  private async each<T>(all: T[], signal: AbortSignal, job: (one: T) => Promise<unknown>): Promise<number> {
    let next = 0
    let done = 0
    const failed: unknown[] = []
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, all.length) }, async () => {
      while (next < all.length && !failed.length && !signal.aborted) {
        const one = all[next++]!
        try { await job(one); done++ } catch (error) { failed.push(error) }
      }
    }))
    if (!failed.length && !signal.aborted) return done
    const error = signal.aborted ? (signal.reason as DbError) : readCosmosError(failed[0])
    if (!done) throw error
    throw new PartlySaved(error.message, { ...error.info, ...(all.length > 1 ? { detail: `${done} of ${all.length} were saved.` } : {}) }, done)
  }

  private insert({ container, upsert, items }: CosmosCommand & { type: 'insert' }, signal: AbortSignal): Promise<number> {
    const { items: into } = this.here.container(container)
    return this.each(items, signal, async (item) => {
      const { id } = item
      if (id !== undefined && typeof id !== 'string') throw new DbError('The id of an item has to be a text, such as "1".', { code: 'WRONG_ID' })
      const whole = { ...item, id: id ?? randomUUID() }
      await (upsert ? into.upsert(whole, { abortSignal: signal }) : into.create(whole, { abortSignal: signal })).catch((error: unknown) => { throw readCosmosError(error, (error as Refusal).code === 404 ? container : '') })
    })
  }

  /** Finds the items first, and then changes each one if nobody else did in between. */
  private async change(command: CosmosCommand & { type: 'change' }, signal: AbortSignal): Promise<number> {
    const container = this.here.container(command.container)
    const paths = await this.keyPaths(container)
    const fixed = [['id'], ...paths].find((p) => [...command.set.map((s) => s.path), ...command.remove].some((q) => q.every((part, i) => p[i] === part)))
    if (fixed) throw new DbError(`${fixed.join('.')} says where an item is kept, which cannot change. Add a new item and delete the old one.`, { code: 'KEY' })
    const name = (path: string[]): string => cosmosField(path).replace(/^c/, command.alias)
    const before = `SELECT VALUE {"id": ${name(['id'])}, "tag": ${name([ETAG])}, "keys": [${paths.map((p) => `{"v": ${name(p)}}`).join(', ')}]} FROM ${command.alias} WHERE `
    const found: { id: string; tag: string; keys: { v?: CosmosValue }[] }[] = []
    try {
      const pages = container.items.query<(typeof found)[number]>(command.where ? before + command.where : before.replace(/ WHERE $/, ''), { abortSignal: signal, maxItemCount: PAGE })
      while (pages.hasMoreResults()) { found.push(...((await pages.fetchNext()).resources ?? [])); signal.throwIfAborted() }
    } catch (error) {
      signal.throwIfAborted()
      const known = readCosmosError(error, container.id)
      const { position } = known.info
      throw position === undefined ? known : new DbError(known.message, { ...known.info, position: Math.max(0, position - before.length) + command.whereAt })
    }
    const steps: PatchOperation[] = [...command.set.map(({ path, value }) => ({ op: 'set' as const, path: pointer(path), value })), ...command.remove.map((path) => ({ op: 'remove' as const, path: pointer(path) }))]
    return this.each(found, signal, async ({ id, tag, keys }) => {
      // An item without the field has a place of its own, which is written as an empty object.
      const parts = keys.map(({ v }) => (v === undefined ? {} : v)) as never[]
      const item = container.item(id, (parts.length === 1 ? parts[0] : parts) as PartitionKey)
      const options = { abortSignal: signal, accessCondition: { type: 'IfMatch', condition: tag } }
      if (command.deletes) return item.delete(options)
      // What is not there cannot be removed, and only so many changes fit in one request.
      if (steps.length <= MOST_STEPS && !command.remove.length) return item.patch(steps, options)
      const { resource } = await item.read<CosmosItem & { id: string }>({ abortSignal: signal })
      if (!resource) throw new DbError('This item was deleted by someone else in the meantime.', { code: 'ROW_CONFLICT' })
      for (const { path, value } of command.set) put(resource, path, value)
      for (const path of command.remove) put(resource, path, undefined)
      return item.replace(resource, options)
    })
  }

  /** The items that a request finds, for the tab of a container. */
  async items(sql: string): Promise<{ items: CosmosItem[]; durationMs: number }> {
    const started = performance.now()
    const command = this.parse(sql) as CosmosCommand & { type: 'query' }
    const items: CosmosItem[] = []
    await this.work(async (signal) => { for await (const page of this.read(command, signal)) items.push(...page.values.filter(isItem)) })
    return { items, durationMs: performance.now() - started }
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const command = this.parse(sql)
    if (command.type !== 'query') throw new DbError('Only a SELECT can be exported.')
    const abort = (): void => void this.cancel()
    signal.addEventListener('abort', abort, { once: true })
    try {
      await this.work(async (stop) => {
        // Any item can bring a column that no other has. They are kept until all are known, because reading twice would cost twice.
        const all: CosmosValue[] = []
        let size = 0
        for await (const page of this.read(command, stop)) {
          size += JSON.stringify(page.values).length
          if (size > 1_000_000_000) throw new DbError('This is too much to export at once. Export it in parts, with a filter.')
          all.push(...page.values)
        }
        const { columns, row } = shape(all)
        await sink.columns(columns)
        for (let i = 0; i < all.length; i += PAGE) { stop.throwIfAborted(); await sink.rows(all.slice(i, i + PAGE).map(row)) }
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
  async useDatabase(name: string): Promise<void> { if (name) this.database = name }
  async close(): Promise<void> {
    if (this.closed) return
    await this.cancel()
    this.closed = true
    this.client.dispose()
    this.door.destroy()
  }

  async serverInfo(): Promise<ServerInfo> {
    return { version: '', flavor: 'Cosmos DB', encrypted: this.encrypted, database: this.database, databases: await this.databases().catch((error: unknown) => { throw readCosmosError(error) }), schemas: [], atomic: false }
  }

  async listObjects(schema: string): Promise<DbObject[]> {
    if (schema) this.database = schema
    try {
      const names = (await this.containers()).map((c) => c.id!)
      const about = names.length > 60 ? [] : await Promise.all(names.map((n) => this.here.container(n).read({ populateQuotaInfo: true }).then((r) => usage(r.headers['x-ms-resource-usage']), () => null)))
      return names.map((name, i) => ({ name, kind: 'table', rowEstimate: about[i]?.count ?? null, sizeBytes: about[i]?.bytes ?? null }))
    } catch (error) { throw readCosmosError(error) }
  }

  private async sample(container: Container, size: number): Promise<CosmosItem[]> {
    return (await container.items.query<CosmosValue>(`SELECT TOP ${size} * FROM c`, { maxItemCount: size }).fetchAll()).resources.filter(isItem)
  }

  async describeTable(schema: string, name: string): Promise<TableDetail> {
    if (schema) this.database = schema
    const container = this.here.container(name)
    const { resource } = await container.read().catch((error: unknown) => { throw readCosmosError(error, name) })
    const items = await this.sample(container, SAMPLE).catch((error: unknown) => { throw readCosmosError(error, name) })
    const parts = partsOf(resource?.partitionKey?.paths)
    this.paths.set(JSON.stringify([this.database, name]), parts)
    const keys = parts.map((p) => p.join('.')).filter((k) => k !== 'id')
    const columns = cosmosColumns(items, ['id', ...keys, '_ts', ETAG]).map(({ name: column, type }): TableColumn => {
      if (column === 'id') return cosmosColumn('id', 'string', { nullable: false, primaryKey: true, autoIncrement: true, comment: parts.some((p) => p.join('.') === 'id') ? 'Partition key' : 'Only one in each partition' })
      if (column === '_ts') return cosmosColumn('_ts', 'number', { generated: true, comment: 'When the item last changed, in seconds since 1970' })
      if (column === ETAG) return cosmosColumn(ETAG, 'string', { generated: true, comment: 'Changes with each change of the item' })
      const part = keys.indexOf(column)
      return part < 0 ? cosmosColumn(column, type) : cosmosColumn(column, type === 'null' ? 'string' : type, { primaryKey: true, generated: column.includes('.'), comment: `Partition key${keys.length > 1 ? `, part ${part + 1}` : ''}` })
    })
    const policy = resource?.indexingPolicy as { compositeIndexes?: { path: string; order?: string }[][]; vectorIndexes?: { path: string; type: string }[] } | undefined
    const shown = (path: string): string => path.slice(1).replaceAll('/', '.')
    return {
      schema, name, kind: 'table', columns, foreignKeys: [], referencedBy: [], rowKey: ['id', ...keys, ETAG],
      indexes: [
        { name: 'partition key', columns: parts.map((p) => p.join('.')), unique: false, primary: true, method: 'partition' },
        ...(resource?.uniqueKeyPolicy?.uniqueKeys ?? []).map((k, i) => ({ name: `unique ${i + 1}`, columns: k.paths.map(shown), unique: true, primary: false, method: 'in each partition' })),
        ...(policy?.compositeIndexes ?? []).map((c, i) => ({ name: `composite ${i + 1}`, columns: c.map((p) => `${shown(p.path)}${p.order === 'descending' ? ' desc' : ''}`), unique: false, primary: false, method: 'composite' })),
        ...(policy?.vectorIndexes ?? []).map((v, i) => ({ name: `vector ${i + 1}`, columns: [shown(v.path)], unique: false, primary: false, method: v.type })),
      ],
    }
  }

  async columnNames(schema: string): Promise<Record<string, string[]>> {
    if (schema) this.database = schema
    const names = (await this.containers()).slice(0, 60).map((c) => c.id!)
    const out: Record<string, string[]> = {}
    for (let i = 0; i < names.length; i += 10) await Promise.all(names.slice(i, i + 10).map(async (n) => { out[n] = cosmosColumns(await this.sample(this.here.container(n), 5).catch(() => [])).map((c) => c.name) }))
    return out
  }

  async definition(schema: string, { name }: Pick<DbObject, 'name'>): Promise<string> {
    if (schema) this.database = schema
    const { resource } = await this.here.container(name).read().catch((error: unknown) => { throw readCosmosError(error, name) })
    const offer = await this.here.container(name).readOffer().then((o) => o.resource?.content as { offerThroughput?: number; offerAutopilotSettings?: { maxThroughput?: number } } | undefined, () => undefined)
    const autoscale = offer?.offerAutopilotSettings?.maxThroughput
    return createCosmos({
      name, paths: resource?.partitionKey?.paths ?? [], ...(autoscale ? { autoscale } : offer?.offerThroughput ? { throughput: offer.offerThroughput } : {}), ...(resource?.defaultTtl === undefined ? {} : { ttl: resource.defaultTtl }),
      ...(resource?.uniqueKeyPolicy?.uniqueKeys?.length ? { unique: resource.uniqueKeyPolicy.uniqueKeys.map((k) => k.paths) } : {}), ...(resource?.indexingPolicy ? { indexing: resource.indexingPolicy } : {}),
    })
  }

  diagram(): Promise<Diagram> { return Promise.reject(new DbError('Containers of Azure Cosmos DB have no keys to each other, so there is nothing to draw.', { code: 'NOT_SUPPORTED' })) }
}

const partsOf = (paths: string[] = []): string[][] => paths.map((p) => p.slice(1).split('/').map((s) => s.replace(/^"(.*)"$/, '$1')))
const pointer = (path: string[]): string => path.map((p) => `/${p.replaceAll('~', '~0').replaceAll('/', '~1')}`).join('')
function put(item: CosmosItem, path: string[], value: CosmosValue | undefined): void {
  const holder = at(item, path.slice(0, -1))
  const last = path.at(-1)!
  if (holder === null || typeof holder !== 'object') { if (value === undefined) return; throw new DbError(`There is no ${path.slice(0, -1).join('.')} in this item to put ${last} in.`, { code: 'NO_PLACE' }) }
  if (value !== undefined) (holder as CosmosItem)[last] = value
  else if (Array.isArray(holder)) holder.splice(Number(last), 1)
  else delete holder[last]
}
const usage = (text: unknown): { count: number | null; bytes: number | null } => {
  const one = (name: string): number | null => { const n = new RegExp(`(?:^|;)${name}=(\\d+)`).exec(String(text ?? ''))?.[1]; return n === undefined ? null : Number(n) }
  const kb = one('documentsSize')
  return { count: one('documentsCount'), bytes: kb === null ? null : kb * 1024 }
}

/** Values that are no items come in one column of their own. */
function shape(values: CosmosValue[]): { columns: ResultColumn[]; row: (value: CosmosValue) => (string | null)[] } {
  if (values.every(isItem)) {
    const columns = cosmosColumns(values)
    return { columns, row: (v) => columns.map((c) => cosmosCell((v as CosmosItem)[c.name], c.type)) }
  }
  const type = values.map(cosmosType).reduce(joinTypes, 'null')
  return { columns: [{ name: 'value', type, kind: cosmosKind(type) }], row: (v) => [cosmosCell(v, type)] }
}
function fill(set: ResultSet, values: CosmosValue[]): void {
  const { columns, row } = shape(values)
  set.columns = columns
  let size = 0
  for (const value of values) {
    if (size > MAX_RESULT_CHARS) { set.truncated = true; return }
    const cells = row(value).map(clip)
    for (const cell of cells) size += cellSize(cell)
    set.rows.push(cells)
  }
}

/** Sends what the library asks for the way that every connection here goes: through the SSH tunnel or the proxy, with the certificates of the connection. */
function through(door: Door, createHttpHeaders: typeof MakeHeaders): NonNullable<CosmosClientOptions['httpClient']> {
  return {
    async sendRequest(request) {
      const url = new URL(request.url)
      const signal = request.abortSignal ? AbortSignal.any([request.abortSignal as AbortSignal]) : new AbortController().signal
      const { status, answer, headers } = await send(door, {
        method: request.method, host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)), path: url.pathname + url.search, headers: { ...request.headers.toJSON(), host: url.host },
        ...(typeof request.body === 'string' ? { body: request.body } : request.body instanceof Uint8Array ? { body: Buffer.from(request.body).toString() } : {}),
      }, signal)
      const own = createHttpHeaders()
      for (const [name, value] of Object.entries(headers)) if (value !== undefined) own.set(name, Array.isArray(value) ? value.join(', ') : value)
      return { request, status, headers: own, bodyAsText: answer }
    },
  }
}
