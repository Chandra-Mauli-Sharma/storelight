import { randomUUID } from 'node:crypto'
import type { AddressInfo, Server } from 'node:net'
import {
  MongoClient, MongoServerError, MongoServerSelectionError, type AbstractCursor, type AnyBulkWriteOperation, type Binary, type ClientSession, type Db, type Document, type Filter, type MongoClientOptions, type Sort,
} from 'mongodb'
import type { Diagram } from '../shared/diagram'
import { mongoCollection, mongoKey, mongoKind, parseMongo, type MongoCall, MongoSyntaxError } from '../shared/mongo'
import type { Cell, ColumnKind, ConnectionProfile, DbObject, ResultColumn, ResultSet, ServerInfo, ServerProcess, TableColumn, TableDetail } from '../shared/types'
import { cellSize, emptyResult, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { openDoor, speaksTls } from './door'
import { DbError } from './errors'
import { columnsOf, gatherFields, jsonText, mainType, namesOf, READ_AS, rowOf, toBson, type FieldStats } from './mongoValues'
import { mongoDiagram } from './mongoWhole'
import { tlsOptions } from './tls'

/** How many documents are looked at to find out which fields a collection has. */
const SAMPLE = 300

/** Settings from a URL that are passed on. Everything else, such as files to read, is refused. */
const OPTIONS: Record<string, 'text' | 'number' | 'flag'> = {
  authSource: 'text', authMechanism: 'text', replicaSet: 'text', readPreference: 'text', readConcernLevel: 'text', appName: 'text', w: 'text', compressors: 'text',
  directConnection: 'flag', loadBalanced: 'flag', retryWrites: 'flag', retryReads: 'flag', srvServiceName: 'text', srvMaxHosts: 'number', localThresholdMS: 'number', maxStalenessSeconds: 'number',
}

export function mongoOptions(text: string): MongoClientOptions {
  const out: Record<string, unknown> = {}
  for (const [name, value] of new URLSearchParams(text)) {
    const known = Object.keys(OPTIONS).find((o) => o.toLowerCase() === name.toLowerCase())
    if (!known) throw new DbError(`The option ${name} is not supported. These are: ${Object.keys(OPTIONS).join(', ')}.`)
    out[known] = OPTIONS[known] === 'number' ? Number(value) : OPTIONS[known] === 'flag' ? /^(?:true|1)$/i.test(value) : known === 'compressors' ? value.split(',') : known === 'w' && /^\d+$/.test(value) ? Number(value) : value
  }
  return out
}

const hostAndPort = (text: string, port: number): [string, number] => {
  const found = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(text.trim())
  return [(found?.[1] ?? text).replace(/^\[|\]$/g, ''), Number(found?.[2] ?? port)]
}

function friendly(error: unknown): Error {
  if (error instanceof DbError) return error
  if (error instanceof MongoSyntaxError) return new DbError(error.message, { code: 'SYNTAX', position: error.position })
  if (error instanceof MongoServerSelectionError) {
    const inner = [...(error.reason?.servers.values() ?? [])].map((s) => s.error).find(Boolean)
    const cause = (inner?.cause ?? inner) as (Error & { code?: string }) | undefined
    if (inner && (inner as { code?: unknown }).code === 18) return friendly(inner)
    if (cause?.code && /^E[A-Z]+$/.test(cause.code)) return cause
    if (!inner && error.reason?.type === 'ReplicaSetNoPrimary') return new DbError('The servers answer, but none of them is the primary or fits the replica set in the options.', { code: 'NO_PRIMARY' })
    return new DbError(inner?.message ?? 'The server did not answer in time. It may be behind a VPN or a firewall.', { code: 'ETIMEDOUT' })
  }
  if (error instanceof MongoServerError) {
    const code = error.codeName ?? String(error.code ?? '')
    if (error.code === 18) return new DbError('The user name or password is wrong, or the user belongs to another database. Set that one with authSource in the options, such as authSource=admin.', { code })
    if (Number(error.code) === 50 || code === 'MaxTimeMSExpired' || code === 'ExceededTimeLimit') return new DbError('Stopped, because it took longer than the limit set for this connection.', { code: 'TIMEOUT' })
    return new DbError(error.message, code ? { code } : {})
  }
  return error instanceof Error ? error : new Error(String(error))
}

/** What a command gives back. */
type Answer =
  | { kind: 'documents'; cursor: AbstractCursor<Document> | Document[] }
  | { kind: 'value'; value: Cell; column: ColumnKind }
  | { kind: 'changed'; matched: number; changed: number; insertId?: string }

interface Prepared {
  db: Db
  run(signal: AbortSignal): Promise<Answer>
}

const plain = (value: unknown): unknown => (['Int32', 'Double', 'Long'].includes((value as { _bsontype?: string } | null)?._bsontype ?? '') ? Number(String(value)) : value)

export class MongoSession implements DbSession {
  private closed = false
  private running: AbortController | null = null
  private transaction: ClientSession | null = null

  private constructor(
    private readonly client: MongoClient,
    private readonly profile: ConnectionProfile,
    private database: string,
    private readonly encrypted: boolean,
    private readonly door: Server | null,
    /** A server on its own has no transactions. */
    readonly atomic: boolean,
    /** The server in front of a sharded cluster. */
    private readonly router: boolean,
  ) {}

  static async open({ profile, secrets, database, dial }: OpenOptions): Promise<MongoSession> {
    const options = mongoOptions(profile.options ?? '')
    const own = mongoOptions(profile.options ?? '')
    const tls = await tlsOptions(profile)
    if (dial && profile.srv) throw new DbError('An SSH tunnel or a proxy leads to one server, so use the name of that server instead of an SRV record.')
    const [host, port] = hostAndPort(profile.host.split(',')[0]!, profile.port)
    const door = dial ? await openDoor(dial) : null
    let client: MongoClient | null = null
    try {
      const at = door ? { host: '127.0.0.1', port: (door.address() as AddressInfo).port } : { host, port }
      const encrypted = tls !== null && (profile.srv === true || profile.tls.mode !== 'prefer' || (await speaksTls(at.host, at.port, Math.min(profile.connectTimeoutMs, 4000))))
      const ipv6 = (h: string): string => (h.includes(':') ? `[${h}]` : h)
      const address = door ? `127.0.0.1:${at.port}` : profile.srv ? host : profile.host.split(',').map((h) => { const [name, p] = hostAndPort(h, profile.port); return `${ipv6(name)}:${p}` }).join(',')
      client = new MongoClient(`mongodb${profile.srv ? '+srv' : ''}://${address}/`, {
        ...options, ...READ_AS, appName: options.appName ?? 'Storelight', maxPoolSize: 3, serverSelectionTimeoutMS: profile.connectTimeoutMs, connectTimeoutMS: profile.connectTimeoutMs,
        // One address is one server, also when it belongs to a set whose other members cannot be reached from here.
        ...(door ? { directConnection: true } : !profile.srv && !profile.host.includes(',') && own.replicaSet === undefined && own.directConnection === undefined && own.loadBalanced === undefined ? { directConnection: true } : {}),
        ...(profile.user || options.authMechanism
          ? { auth: { username: profile.user, ...(secrets.password === undefined ? {} : { password: secrets.password }) }, authSource: options.authSource ?? (options.authMechanism && !options.authMechanism.startsWith('SCRAM') ? '$external' : 'admin') } : {}),
        tls: encrypted,
        ...(encrypted && tls ? { tlsAllowInvalidCertificates: !tls.rejectUnauthorized, tlsAllowInvalidHostnames: !tls.rejectUnauthorized, ...(tls.ca ? { ca: tls.ca as string } : {}), ...(tls.cert ? { cert: tls.cert as string } : {}), ...(tls.key ? { key: tls.key as string } : {}), ...(door ? { servername: host } : {}) } : {}),
      })
      await client.connect()
      const hello = await client.db('admin').command({ hello: 1 })
      return new MongoSession(client, profile, database || profile.database, encrypted, door, Boolean(hello['setName']) || hello['msg'] === 'isdbgrid', hello['msg'] === 'isdbgrid')
    } catch (error) {
      await client?.close().catch(() => {})
      door?.close()
      throw friendly(error)
    }
  }

  get alive(): boolean { return !this.closed }
  get inTransaction(): boolean { return this.transaction !== null }
  readonly transactionFailed = false

  /** Runs one piece of work at a time, and gives up on it when it is stopped. */
  private async work<T>(job: (signal: AbortSignal) => Promise<T>, limit = this.profile.statementTimeoutMs): Promise<T> {
    if (this.closed) throw new DbError('The connection was closed.', { code: 'CONNECTION_LOST' })
    if (this.running) throw new DbError('This tab is already running a command.', { code: 'BUSY' })
    const running = (this.running = new AbortController())
    const late = limit > 0 ? setTimeout(() => running.abort(new DbError(`Stopped after ${limit / 1000} seconds, the limit set for this connection.`, { code: 'TIMEOUT' })), limit) : null
    try {
      const stopped = new Promise<never>((_, reject) => running.signal.addEventListener('abort', () => reject(running.signal.reason as Error), { once: true }))
      stopped.catch(() => {})
      const done = job(running.signal)
      done.catch(() => {})
      return await Promise.race([done, stopped])
    } catch (error) {
      throw friendly(running.signal.aborted ? running.signal.reason : error)
    } finally {
      if (late) clearTimeout(late)
      this.running = null
    }
  }

  /** For work on a whole database, which no limit for one command fits. */
  whole<T>(job: (client: MongoClient, signal: AbortSignal) => Promise<T>): Promise<T> { return this.work((signal) => job(this.client, signal), 0) }

  private readonly inside = () => (this.transaction ? { session: this.transaction } : {})

  /** Checks a command and says how to run it. */
  private prepare(text: string): Prepared {
    const command = parseMongo(text)
    if (command.type === 'use') {
      return { db: this.client.db(command.database), run: async () => { this.database = command.database; return { kind: 'value', value: `Using ${command.database}`, column: 'text' } } }
    }
    if (command.type === 'show') {
      const db = this.db()
      return { db, run: async () => (command.what === 'dbs'
        ? { kind: 'documents', cursor: ((await this.client.db('admin').command({ listDatabases: 1 }, READ_AS))['databases'] as Document[]) }
        : { kind: 'documents', cursor: (await db.listCollections({}, { nameOnly: false }).toArray()).map((c) => ({ name: c.name, type: c.type })).sort((a, b) => a.name.localeCompare(b.name)) }) }
    }
    const db = this.db(command.database ?? undefined)
    const [call, ...rest] = command.calls as [MongoCall, ...MongoCall[]]
    return { db, run: command.collection === null ? this.onDatabase(db, call, rest) : this.onCollection(db, command.collection, call, rest) }
  }

  private db(name = this.database): Db {
    if (!name) throw new DbError('Choose a database first.', { code: 'NO_DATABASE' })
    return this.client.db(name)
  }

  private onCollection(db: Db, collection: string, call: MongoCall, rest: MongoCall[]): Prepared['run'] {
    const c = db.collection(collection)
    const { name } = call
    const args = call.args.map(toBson)
    const first = args[0] as Document | undefined
    const second = args[1] as Document | undefined
    /** Only what a collection method takes next to its main arguments. */
    const options = (at: number): Document => ({ ...Object.fromEntries(Object.entries((args[at] as Document | undefined) ?? {}).map(([k, v]) => [k, plain(v)])), ...this.inside() })
    const wants = (at: number, type: 'object' | 'array' | 'string', what: string): void => {
      const given = call.args[at]
      if (given?.t !== type && !(at === 1 && type === 'object' && given?.t === 'array')) throw new MongoSyntaxError(`${name} needs ${what}.`, call.at)
    }
    const alone = (): void => { if (rest.length) throw new MongoSyntaxError(`.${rest[0]!.name}() cannot follow ${name}().`, rest[0]!.at) }
    const filter = (first ?? {}) as Filter<Document>
    const limited = this.profile.statementTimeoutMs > 0 ? { maxTimeMS: this.profile.statementTimeoutMs } : {}
    const reading = (signal: AbortSignal) => ({ ...READ_AS, ...limited, ...this.inside(), signal })

    if (name === 'find' || name === 'aggregate') {
      if (name === 'aggregate') wants(0, 'array', 'a list of stages, such as [{ $match: { … } }]')
      return async (signal) => {
        const cursor = name === 'find' ? c.find(filter, { ...options(2), ...reading(signal), ...(second ? { projection: second } : {}) }) : c.aggregate(first as Document[], { ...options(1), ...reading(signal) })
        for (const { name: step, args: raw, at } of rest) {
          const value = raw[0] && toBson(raw[0])
          const n = Number(String(value))
          const found = 'sort' in cursor && name === 'find' ? (cursor as ReturnType<typeof c.find>) : null
          if (step === 'toArray' || step === 'pretty') continue
          if (step === 'explain') return { kind: 'documents', cursor: [await cursor.explain((value as 'executionStats') ?? 'queryPlanner')] }
          if (step === 'count' && found) return { kind: 'value', value: String(await c.countDocuments(filter, { signal, ...limited })), column: 'number' }
          if (!found) throw new MongoSyntaxError(`.${step}() cannot follow aggregate(). Add a stage to the list instead.`, at)
          if (step === 'sort') found.sort(value as Sort)
          else if (step === 'skip') found.skip(n)
          else if (step === 'limit') found.limit(n)
          else if (step === 'projection' || step === 'project') found.project(value as Document)
          else if (step === 'hint') found.hint(value as Document)
          else if (step === 'collation') found.collation(value as never)
          else if (step === 'batchSize') found.batchSize(n)
          else if (step === 'maxTimeMS') found.maxTimeMS(n)
          else if (step === 'allowDiskUse') found.allowDiskUse(true)
          else if (step === 'min') found.min(value as Document)
          else if (step === 'max') found.max(value as Document)
          else throw new MongoSyntaxError(`.${step}() is not supported after find().`, at)
        }
        return { kind: 'documents', cursor }
      }
    }
    alone()
    const changed = (matched: number, count: number, insertId?: unknown): Answer => ({ kind: 'changed', matched, changed: count, ...(insertId === undefined || insertId === null ? {} : { insertId: String(insertId) }) })
    const one = (document: Document | null): Answer => ({ kind: 'documents', cursor: document ? [document] : [] })
    switch (name) {
      case 'findOne': return async (signal) => one(await c.findOne(filter, { ...options(2), ...reading(signal), ...(second ? { projection: second } : {}) }))
      case 'countDocuments': case 'count': return async (signal) => ({ kind: 'value', value: String(await c.countDocuments(filter, { ...options(1), ...limited, signal })), column: 'number' })
      case 'estimatedDocumentCount': return async () => ({ kind: 'value', value: String(await c.estimatedDocumentCount()), column: 'number' })
      case 'distinct': {
        wants(0, 'string', 'the name of a field in quotes')
        const key = String(args[0])
        return async () => ({ kind: 'documents', cursor: ((await db.command({ distinct: collection, key, query: second ?? {}, ...limited }, { ...READ_AS, ...this.inside() }))['values'] as unknown[]).map((value) => ({ [key]: value })) })
      }
      case 'getIndexes': return async () => ({ kind: 'documents', cursor: await c.listIndexes().toArray() })
      case 'stats': return async () => one(await db.command({ collStats: collection }, READ_AS))
      case 'insertOne': wants(0, 'object', 'a document'); return async () => { const r = await c.insertOne(first!, options(1)); return changed(0, 1, idText(r.insertedId)) }
      case 'insertMany': wants(0, 'array', 'a list of documents'); return async () => changed(0, (await c.insertMany(first as Document[], options(1))).insertedCount)
      case 'updateOne': case 'updateMany':
        wants(0, 'object', 'a filter'); wants(1, 'object', 'the change, such as { $set: { … } }')
        return async () => { const r = await c[name](filter, second!, options(2)); return changed(r.matchedCount, r.modifiedCount + r.upsertedCount, r.upsertedId && idText(r.upsertedId)) }
      case 'replaceOne': wants(0, 'object', 'a filter'); wants(1, 'object', 'the new document'); return async () => { const r = await c.replaceOne(filter, second!, options(2)); return changed(r.matchedCount, r.modifiedCount + r.upsertedCount) }
      case 'deleteOne': case 'deleteMany': wants(0, 'object', 'a filter. Use {} for every document'); return async () => { const r = await c[name](filter, options(1)); return changed(r.deletedCount, r.deletedCount) }
      case 'findOneAndUpdate': wants(0, 'object', 'a filter'); wants(1, 'object', 'the change'); return async () => one(await c.findOneAndUpdate(filter, second!, { ...options(2), ...READ_AS }))
      case 'findOneAndReplace': wants(0, 'object', 'a filter'); wants(1, 'object', 'the new document'); return async () => one(await c.findOneAndReplace(filter, second!, { ...options(2), ...READ_AS }))
      case 'findOneAndDelete': wants(0, 'object', 'a filter'); return async () => one(await c.findOneAndDelete(filter, { ...options(1), ...READ_AS }))
      case 'bulkWrite': wants(0, 'array', 'a list of changes'); return async () => { const r = await c.bulkWrite(first as AnyBulkWriteOperation[], options(1)); return changed(r.matchedCount, r.insertedCount + r.modifiedCount + r.deletedCount + r.upsertedCount) }
      case 'createIndex': wants(0, 'object', 'the fields, such as { name: 1 }'); return async () => ({ kind: 'value', value: await c.createIndex(first as never, options(1)), column: 'text' })
      case 'dropIndex': {
        const given = args[0]
        return async () => {
          let index = given
          if (typeof given !== 'string') {
            const wanted = jsonText(given)
            index = (await c.listIndexes(READ_AS).toArray()).find((i) => jsonText(i['key']) === wanted)?.['name']
            if (!index) throw new DbError('There is no index on these fields.')
          }
          await c.dropIndex(String(index))
          return changed(0, 0)
        }
      }
      case 'dropIndexes': return async () => { await c.dropIndexes(); return changed(0, 0) }
      case 'drop': return async () => { await c.drop(); return changed(0, 0) }
      case 'renameCollection': wants(0, 'string', 'a new name in quotes'); return async () => { await c.rename(String(args[0])); return changed(0, 0) }
    }
    throw new MongoSyntaxError(`${name}() is not supported here.`, call.at)
  }

  private onDatabase(db: Db, call: MongoCall, rest: MongoCall[]): Prepared['run'] {
    const { name } = call
    const args = call.args.map(toBson)
    const first = args[0] as Document | string | undefined
    if (rest.length && !(name === 'aggregate' && rest.every((r) => ['toArray', 'pretty'].includes(r.name)))) throw new MongoSyntaxError(`.${rest[0]!.name}() cannot follow ${name}().`, rest[0]!.at)
    const document = async (command: Document, on = db): Promise<Answer> => ({ kind: 'documents', cursor: [await on.command(command, { ...READ_AS, ...this.inside() })] })
    const text = (): string => { if (typeof first !== 'string' || !first) throw new MongoSyntaxError(`${name} needs a name in quotes.`, call.at); return first }
    switch (name) {
      case 'runCommand': case 'adminCommand': {
        const command = typeof first === 'string' ? { [first]: 1 } : first
        if (!command || !Object.keys(command).length) throw new MongoSyntaxError(`${name} needs a command, such as { ping: 1 }.`, call.at)
        return () => document(command, name === 'adminCommand' ? this.client.db('admin') : db)
      }
      case 'aggregate': return async (signal) => ({ kind: 'documents', cursor: db.aggregate(first as unknown as Document[], { ...READ_AS, ...({ signal } as object) }) })
      case 'getCollectionNames': return async () => ({ kind: 'documents', cursor: (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => ({ name: c.name })).sort((a, b) => a.name.localeCompare(b.name)) })
      case 'getCollectionInfos': return async () => ({ kind: 'documents', cursor: await db.listCollections((first as Document | undefined) ?? {}).toArray() })
      case 'getName': return async () => ({ kind: 'value', value: db.databaseName, column: 'text' })
      case 'version': return async () => ({ kind: 'value', value: String((await db.command({ buildInfo: 1 }))['version']), column: 'text' })
      case 'stats': return () => document({ dbStats: 1 })
      case 'serverStatus': return () => document({ serverStatus: 1 })
      case 'hello': return () => document({ hello: 1 })
      case 'listCommands': return () => document({ listCommands: 1 })
      case 'currentOp': return async (signal) => ({ kind: 'documents', cursor: this.client.db('admin').aggregate([{ $currentOp: {} }], { ...READ_AS, ...({ signal } as object) }) })
      case 'createCollection': { const to = text(); return async () => { await db.createCollection(to, (args[1] as Document | undefined) ?? {}); return { kind: 'changed', matched: 0, changed: 0 } } }
      case 'createView': { const to = text(); return async () => { await db.createCollection(to, { viewOn: String(args[1]), pipeline: (args[2] as Document[] | undefined) ?? [] }); return { kind: 'changed', matched: 0, changed: 0 } } }
      case 'dropDatabase': return async () => { await db.dropDatabase(); return { kind: 'changed', matched: 0, changed: 0 } }
    }
    throw new MongoSyntaxError(`db.${name}() is not supported here. If ${name} is a collection, say what to do with it, such as db.${name}.find({}).`, call.at)
  }

  /** Reads up to `max` documents, and whether there are more. */
  private async collect(cursor: AbstractCursor<Document> | Document[], max: number): Promise<{ documents: Document[]; more: boolean }> {
    if (Array.isArray(cursor)) return { documents: cursor.slice(0, max), more: cursor.length > max }
    const documents: Document[] = []
    let size = 0
    try {
      for await (const document of cursor) {
        if (documents.length >= max || size > MAX_RESULT_CHARS) return { documents, more: true }
        documents.push(document)
        // Roughly what it will take, and only looked at closely when there is a lot.
        size += documents.length % 20 === 1 ? 20 * jsonText(document).length : 0
      }
      return { documents, more: false }
    } finally {
      await cursor.close().catch(() => {})
    }
  }

  async execute(sql: string, { maxRows }: ExecuteOptions): Promise<ResultSet[]> {
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return this.control(sql)
    const started = performance.now()
    const result = emptyResult(sql)
    try {
      await this.work(async (signal) => {
        const answer = await this.prepare(sql).run(signal)
        if (answer.kind === 'value') {
          result.columns = [{ name: 'result', type: answer.column === 'number' ? 'long' : 'string', kind: answer.column }]
          result.rows = [[answer.value]]
        } else if (answer.kind === 'changed') {
          result.affected = Math.max(answer.changed, answer.matched)
          if (answer.matched > answer.changed) result.notices.push(`${answer.matched} matched, of which ${answer.changed} changed.`)
          result.insertId = answer.insertId ?? null
        } else {
          const { documents, more } = await this.collect(answer.cursor, maxRows)
          result.columns = columnsOf(documents)
          let size = 0
          for (const document of documents) {
            const row = rowOf(document, result.columns)
            size += row.reduce((sum, cell) => sum + cellSize(cell), 0)
            if (size > MAX_RESULT_CHARS) { result.truncated = true; break }
            result.rows.push(row)
          }
          result.truncated ||= more
          // A find without a match still says that it found nothing, and not that it changed nothing.
          if (!result.columns.length) result.columns = [{ name: '_id', type: 'null', kind: 'other' }]
        }
      })
    } catch (error) {
      if (error instanceof DbError && error.info.code === 'CANCELLED') return [{ ...result, cancelled: true, durationMs: performance.now() - started }]
      throw error
    }
    result.durationMs = performance.now() - started
    return [result]
  }

  private async control(what: 'BEGIN' | 'COMMIT' | 'ROLLBACK'): Promise<ResultSet[]> {
    if (what === 'BEGIN') {
      if (this.atomic && !this.transaction) {
        this.transaction = this.client.startSession()
        this.transaction.startTransaction({ writeConcern: { w: 'majority' } })
      }
      return [emptyResult(what)]
    }
    const open = this.transaction
    this.transaction = null
    if (open) {
      try {
        if (what === 'COMMIT') await open.commitTransaction()
        else await open.abortTransaction().catch(() => {})
      } catch (error) {
        throw friendly(error)
      } finally {
        await open.endSession().catch(() => {})
      }
    }
    return [emptyResult(what)]
  }

  /** The documents of a find, as they are, for a table with columns that are already known. */
  async documents(sql: string, max: number): Promise<{ documents: Document[]; more: boolean; durationMs: number }> {
    const started = performance.now()
    const found = await this.work(async (signal) => {
      const answer = await this.prepare(sql).run(signal)
      if (answer.kind !== 'documents') throw new DbError('This does not give documents.')
      return this.collect(answer.cursor, max)
    })
    return { ...found, durationMs: performance.now() - started }
  }

  /** Goes through the documents twice, because only the last one may have a field that no other has. */
  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const abort = (): void => void this.cancel()
    signal.addEventListener('abort', abort, { once: true })
    try {
      await this.work(async (stop) => {
        const read = async function* (answer: Answer): AsyncGenerator<Document[]> {
          if (answer.kind !== 'documents') throw new DbError('Only documents can be exported.')
          if (Array.isArray(answer.cursor)) return yield answer.cursor
          let batch: Document[] = []
          try {
            for await (const document of answer.cursor) {
              batch.push(document)
              if (batch.length >= 500) { yield batch; batch = [] }
            }
            if (batch.length) yield batch
          } finally {
            await answer.cursor.close().catch(() => {})
          }
        }
        const fields = new Map<string, FieldStats>()
        for await (const batch of read(await this.prepare(sql).run(stop))) { stop.throwIfAborted(); gatherFields(batch, fields) }
        const columns = namesOf(fields).map((name): ResultColumn => { const type = mainType(fields.get(name)!); return { name, type, kind: mongoKind(type) } })
        await sink.columns(columns)
        for await (const batch of read(await this.prepare(sql).run(stop))) { stop.throwIfAborted(); await sink.rows(batch.map((d) => rowOf(d, columns))) }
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

  useDatabase(name: string): Promise<void> { this.database = name; return Promise.resolve() }

  /** Tells of each change to these collections, or to every one of the database. */
  async listen(channels: string[], ready: () => void, heard: (channel: string, text: string) => void): Promise<never> {
    if (!this.atomic) throw new DbError('MongoDB only tells of changes when it runs as a replica set. Atlas does, and a server on its own can be started as a set of one.', { code: 'NOT_SUPPORTED' })
    const only = channels.filter((c) => c !== '*')
    const stream = this.db().watch(only.length ? [{ $match: { 'ns.coll': { $in: only } } }] : [], { fullDocument: 'updateLookup', ...READ_AS })
    try {
      // The first answer shows that the server follows along.
      await stream.tryNext()
      ready()
      for (;;) {
        const change = await stream.next() as Document
        const { _id: _token, operationType, ns, documentKey, fullDocument, updateDescription } = change
        const changed = updateDescription as Document | undefined
        heard(`${(ns as Document | undefined)?.['coll'] ?? ''} ${String(operationType)}`.trim(), jsonText({
          ...(operationType === 'update' ? { ...(documentKey as Document), changed: changed?.['updatedFields'], ...((changed?.['removedFields'] as unknown[] | undefined)?.length ? { removed: changed!['removedFields'] } : {}) } : (fullDocument ?? documentKey ?? {})),
        }))
      }
    } catch (error) {
      throw friendly(error)
    } finally {
      void stream.close().catch(() => {})
    }
  }

  async close(): Promise<void> {
    this.closed = true
    await this.cancel()
    await this.transaction?.abortTransaction().catch(() => {})
    await this.client.close().catch(() => {})
    this.door?.close()
  }

  serverInfo(): Promise<ServerInfo> {
    return this.work(async () => {
      const { version } = await this.client.db('admin').command({ buildInfo: 1 })
      // A user may be allowed to use a database, but not to list them.
      const listed = await this.client.db('admin').command({ listDatabases: 1, nameOnly: true, authorizedDatabases: true }).then((r) => (r['databases'] as { name: string }[]).map((d) => d.name), () => [])
      const databases = [...new Set([...listed, ...(this.profile.database ? [this.profile.database] : [])])].sort((a, b) => a.localeCompare(b))
      const own = databases.filter((d) => !SYSTEM_DATABASES.has(d))
      return { version: String(version), flavor: 'MongoDB', encrypted: this.encrypted, database: this.profile.database || (own.length === 1 ? own[0]! : ''), databases, schemas: [], atomic: this.atomic }
    })
  }

  listObjects(schema: string): Promise<DbObject[]> {
    return this.work(async () => {
      const db = this.client.db(schema)
      const found = (await db.listCollections({}, { nameOnly: false }).toArray()).filter((c) => !c.name.startsWith('system.')).sort((a, b) => a.name.localeCompare(b.name))
      const objects = found.map((c): DbObject => ({ name: c.name, kind: c.type === 'view' ? 'view' : 'table', rowEstimate: null, sizeBytes: null }))
      // The server keeps this number at hand, but it is asked for one collection at a time.
      const wanted = objects.filter((o) => o.kind === 'table').slice(0, 300)
      let next = 0
      await Promise.all([0, 1, 2].map(async () => {
        while (next < wanted.length) {
          const object = wanted[next++]!
          object.rowEstimate = await db.collection(object.name).estimatedDocumentCount().catch(() => null)
        }
      }))
      return objects
    })
  }

  private async sample(db: Db, name: string, view: boolean, size: number): Promise<Document[]> {
    const c = db.collection(name)
    const first = await c.find({}, READ_AS).limit(view ? size : Math.ceil((size * 2) / 3)).toArray()
    if (view || first.length < Math.ceil((size * 2) / 3)) return first
    // New documents often have fields that old ones do not.
    return [...first, ...(await c.find({}, READ_AS).sort({ _id: -1 }).limit(Math.floor(size / 3)).toArray())]
  }

  describeTable(schema: string, table: string): Promise<TableDetail> {
    return this.work(async () => {
      const db = this.client.db(schema)
      const [info] = await db.listCollections({ name: table }, { nameOnly: false }).toArray()
      if (!info) throw new DbError(`${table} no longer exists.`, { code: 'NOT_FOUND' })
      const view = info.type === 'view'
      const documents = await this.sample(db, table, view, SAMPLE)
      const fields = gatherFields(documents)
      const indexes = view ? [] : await db.collection(table).listIndexes().toArray()
      const columns = namesOf(fields).map((name): TableColumn => {
        const stats = fields.get(name)!
        const type = mainType(stats)
        const others = [...stats.counts.keys()].filter((t) => t !== type)
        const share = Math.round((stats.seen / documents.length) * 100)
        return mongoColumn(name, type, [stats.seen < documents.length ? `In about ${Math.max(1, Math.min(99, share))}% of the documents` : '', others.length ? `Sometimes ${others.join(', ')}` : ''].filter(Boolean).join('. '))
      })
      if (!view && !fields.has('_id')) columns.unshift(mongoColumn('_id', 'objectId', ''))
      return {
        schema, name: table, kind: view ? 'view' : 'table', columns, foreignKeys: [], referencedBy: [],
        indexes: indexes.map((i) => {
          const key = Object.entries(i['key'] as Document)
          const text = i['weights'] ? Object.keys(i['weights'] as Document) : null
          const special = key.map(([, v]) => v as unknown).find((v) => typeof v === 'string')
          return { name: String(i['name']), columns: text ?? key.map(([k, v]) => (Number(v) === -1 ? `${k} (descending)` : k)), unique: Boolean(i['unique']) || i['name'] === '_id_', primary: i['name'] === '_id_', method: typeof special === 'string' ? special : 'btree' }
        }),
        rowKey: view || info.type === 'timeseries' ? [] : ['_id'],
      }
    })
  }

  processes(): Promise<ServerProcess[]> { return this.work(async () => (await this.operations()).map((o) => o.shown)) }

  /** What clients do now, and the transactions that they left open. */
  private async operations(): Promise<{ shown: ServerProcess; op: unknown; session: Document | null }[]> {
    const admin = this.client.db('admin')
    const mark = randomUUID()
    const ask = (allUsers: boolean): Promise<Document[]> => admin.aggregate([{ $currentOp: { allUsers, idleConnections: true, idleSessions: true, ...(this.router ? { localOps: true } : {}) } }], { ...READ_AS, comment: mark }).toArray()
    // Without the right to see everyone, a user can still see their own.
    const found = await ask(true).catch((error: { code?: number }) => { if (error.code === 13) return ask(false); throw error })
    return found.flatMap((o) => {
      const command = (o['command'] ?? {}) as Document
      const client = String(o['client'] ?? o['client_s'] ?? '')
      const open = o['transaction'] !== undefined && o['active'] !== true
      // Drivers keep one connection open to hear about changes in the set, and that is not work.
      if (!client || command['comment'] === mark || command['hello'] !== undefined || command['isMaster'] !== undefined || command['ismaster'] !== undefined) return []
      if (o['type'] === 'idleSession' && !open) return []
      const started = Date.parse(String((o['transaction'] as Document | undefined)?.['startWallClockTime'] ?? ''))
      const lsid = (o['lsid'] ?? null) as Document | null
      const users = (o['effectiveUsers'] ?? []) as { user: string }[]
      // The connection that it came from may do other work by now, and is listed for itself.
      const id = open ? (lsid?.['id'] as Binary | undefined)?.toString('hex').slice(0, 8) : o['connectionId']
      return [{
        op: o['opid'], session: open ? lsid : null,
        shown: {
          id: String(id ?? ''), user: users[0]?.user ?? '', from: client.replace(/:\d+$/, ''), database: String(command['$db'] ?? String(o['ns'] ?? '').split('.')[0]), app: String(o['appName'] ?? ''),
          state: o['active'] === true ? 'running' as const : open ? 'transaction' as const : 'idle' as const,
          detail: o['waitingForLock'] === true ? 'Waiting for a lock' : typeof o['msg'] === 'string' ? o['msg'] : typeof o['planSummary'] === 'string' ? o['planSummary'] : '',
          seconds: Math.max(0, Math.floor(open && !Number.isNaN(started) ? (Date.now() - started) / 1000 : Number(o['secs_running'] ?? 0))),
          sql: commandText(((o['cursor'] as Document | undefined)?.['originatingCommand'] ?? command) as Document, String(o['ns'] ?? '')), blockedBy: [],
        },
      }]
    })
  }

  stopProcess(now: ServerProcess, what: 'query' | 'connection'): Promise<void> {
    return this.work(async () => {
      const found = (await this.operations()).find((o) => o.shown.id === now.id)
      const admin = this.client.db('admin')
      if (what === 'connection') {
        if (!found?.session) throw new DbError('MongoDB can stop what a connection does, but cannot close it.')
        await admin.command({ killAllSessionsByPattern: [{ lsid: found.session }] })
      } else {
        if (!found || found.op === undefined || found.shown.state !== 'running') throw new DbError('That query has already finished.')
        await admin.command({ killOp: 1, op: found.op })
      }
    })
  }

  diagram(schema: string): Promise<Diagram> { return mongoDiagram(this, schema) }

  columnNames(schema: string): Promise<Record<string, string[]>> {
    return this.work(async () => {
      const db = this.client.db(schema)
      const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => !n.startsWith('system.')).slice(0, 100)
      const out: [string, string[]][] = []
      for (const name of names) out.push([name, namesOf(gatherFields(await db.collection(name).find({}, READ_AS).limit(20).toArray().catch(() => [])))])
      return Object.fromEntries(out)
    })
  }

  /** The commands that make the collection again, without its documents. */
  definition(schema: string, { name }: Pick<DbObject, 'name'>): Promise<string> {
    return this.work(async () => {
      const db = this.client.db(schema)
      const [info] = await db.listCollections({ name }, { nameOnly: false }).toArray() as { type?: string; options?: Document }[]
      if (!info) throw new DbError(`${name} no longer exists.`, { code: 'NOT_FOUND' })
      const { viewOn, pipeline, ...options } = info.options ?? {}
      if (info.type === 'view') return `db.createView(${JSON.stringify(name)}, ${JSON.stringify(viewOn)}, ${pretty(pipeline)})`
      const lines = [`db.createCollection(${JSON.stringify(name)}${Object.keys(options).length ? `, ${pretty(options)}` : ''})`]
      for (const { key, v: _v, ns: _ns, name: index, ...rest } of await db.collection(name).listIndexes().toArray()) {
        if (index !== '_id_') lines.push(`${mongoCollection(name)}.createIndex(${pretty(key)}, ${pretty({ name: index as unknown, ...rest })})`)
      }
      return lines.map((l) => `${l};`).join('\n')
    })
  }
}

export const SYSTEM_DATABASES = new Set(['admin', 'config', 'local'])

export const mongoColumn = (name: string, type: string, comment: string): TableColumn => ({
  name, type, kind: mongoKind(type), nullable: name !== '_id', default: null, comment, primaryKey: name === '_id', autoIncrement: name === '_id',
  // A command cannot say which of the two is meant: the field a.b, or the field b inside a.
  generated: name.includes('.') || name.startsWith('$') || name === '',
})

/** What drivers add to a command, which says nothing about it. */
const ADDED = new Set(['$db', 'lsid', '$clusterTime', 'txnNumber', 'autocommit', 'startTransaction', '$readPreference', 'readConcern', 'writeConcern', 'cursor', 'singleBatch', 'batchSize', '$truncated', 'maxTimeMS', 'ordered', 'apiVersion', 'apiStrict'])

/** A command that the server is running, written so that it can be run again. */
function commandText(command: Document, ns: string): string {
  if (typeof command['$truncated'] === 'string') return command['$truncated']
  const [first] = Object.keys(command)
  if (!first) return ''
  const rest = Object.fromEntries(Object.entries(command).filter(([k]) => !ADDED.has(k)))
  const on = mongoCollection(String(command[first]))
  if (first === 'find' && Object.keys(rest).every((k) => ['find', 'filter', 'projection', 'sort', 'limit', 'skip'].includes(k))) {
    return `${on}.find(${pretty(rest['filter'] ?? {})}${rest['projection'] ? `, ${pretty(rest['projection'])}` : ''})${['sort', 'skip', 'limit'].flatMap((k) => (rest[k] === undefined ? [] : [`.${k}(${pretty(rest[k])})`])).join('')}`
  }
  if (first === 'aggregate' && typeof command[first] === 'string' && Object.keys(rest).length === 2) return `${on}.aggregate(${pretty(rest['pipeline'])})`
  // One change of many is reported on its own, without the collection.
  if (first === 'q' && ns.includes('.')) return `${mongoCollection(ns.slice(ns.indexOf('.') + 1))}.${command['u'] === undefined ? 'delete' : 'update'}${command['multi'] === true || Number(command['limit'] ?? 1) === 0 ? 'Many' : 'One'}(${pretty(command['q'])}${command['u'] === undefined ? '' : `, ${pretty(command['u'])}`})`
  return `db.runCommand(${pretty(rest)})`
}

const idText = (id: unknown): string => (typeof id === 'string' ? id : jsonText(id).replace(/^\{"\$oid": "(.*)"\}$/, '$1'))
const pretty = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(pretty).join(', ')}]`
  if (value && typeof value === 'object' && !('_bsontype' in value) && !(value instanceof Date)) return `{ ${Object.entries(value).map(([k, v]) => `${mongoKey(k)}: ${pretty(v)}`).join(', ')} }`
  return jsonText(value)
}
