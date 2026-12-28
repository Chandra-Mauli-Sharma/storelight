import { randomBytes } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { isGoogle } from '../shared/bigquery'
import type { Diagram } from '../shared/diagram'
import {
  DEFAULT_DATABASE, documentsOf, FIRE_ID, FIRE_KEYS, FIRE_TIME, fireColumn, fireKind, fireText, fireType, firestoreOptions, fullOrder, isGroup, joinFire, parseFirestore, structured, writeOf,
  type FireCommand, type FireFields, type FireValue, type StructuredQuery, type Write,
} from '../shared/firestore'
import { MongoSyntaxError } from '../shared/mongo'
import { readOnlyObjection } from '../shared/sql'
import type { DbObject, ResultColumn, ResultSet, ServerInfo, ServerProcess, TableColumn, TableDetail } from '../shared/types'
import { cellSize, clip, emptyResult, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { DbError } from './errors'
import { GoogleSignIn, readKey } from './google'
import { openDoor, send, type Door } from './http'

const SCOPE = 'https://www.googleapis.com/auth/datastore'
/** How many documents show which fields a collection has. Each one read is counted by Google. */
const SAMPLE = 100
const PAGE = 500
/** More documents than this are not read for a query that names no limit, because each one costs. */
const MOST_AT_ONCE = 100_000
/** The server takes 10 MB in one commit. */
const MOST_WRITTEN = 9_000_000

/** A document, with what stands in its place in the collection. */
export interface FireDocument { id: string; time: string; fields: FireFields }
interface Raw { name: string; fields?: FireFields; updateTime?: string }

export function readFirestoreError(status: number, answer: string): DbError {
  let error: { message?: string; status?: string } | undefined
  try {
    const all = JSON.parse(answer) as { error?: typeof error } | { error?: typeof error }[]
    error = (Array.isArray(all) ? all[0] : all)?.error
  } catch { /* Said below. */ }
  if (!error) return new DbError(`This is not Firestore, or something in front of it answered ${status}.`, { code: 'NOT_FIRESTORE' })
  const code = error.status ?? String(status)
  const message = error.message ?? code
  if (status === 401) return new DbError('Google did not accept this sign-in.', { code: 'AUTHENTICATION_FAILED', detail: message })
  if (code === 'PERMISSION_DENIED') return new DbError(/has not been used|is disabled/i.test(message) ? 'The Firestore API is not turned on in this project.' : 'This sign-in may not do that. It needs the role Cloud Datastore Viewer to read, or Cloud Datastore User to change documents.', { code, detail: message })
  const index = /https:\/\/console\.firebase\.google\.com\S+/.exec(message)?.[0]
  if (code === 'FAILED_PRECONDITION' && index) return new DbError('Firestore needs an index for this combination of filters and order. Open the address below to make it, which takes a few minutes, and run the query again.', { code: 'NEEDS_INDEX', detail: index })
  if (code === 'FAILED_PRECONDITION' && /does not match|update_time|updateTime|stored version|required base version/i.test(message)) return new DbError('Someone else changed this document since you loaded it. Nothing was saved. Refresh and try again.', { code: 'ROW_CONFLICT', detail: message })
  if (code === 'ALREADY_EXISTS') return new DbError('There is already a document with this ID. Nothing was saved.', { code, detail: message })
  if (code === 'NOT_FOUND' && /database/i.test(message) && !/^(?:Document|No document)/i.test(message)) return new DbError('This project has no Firestore database with this name.', { code: 'NO_DATABASE', detail: message })
  if (code === 'NOT_FOUND') return new DbError('There is no such document.', { code, detail: message })
  return new DbError(message, { code })
}

/** The fields that documents have, in the order they were seen. */
export function fireColumns(documents: FireDocument[], known: TableColumn[] = []): TableColumn[] {
  const types = new Map(known.map((c) => [c.name, c.type]))
  for (const { fields } of documents) for (const [name, value] of Object.entries(fields)) types.set(name, joinFire(types.get(name) ?? '', fireType(value)))
  // The time of the last change is of less interest than what a document holds.
  return [FIRE_KEYS[0]!, ...[...types].filter(([name]) => name !== FIRE_ID && name !== FIRE_TIME).map(([name, type]) => fireColumn(name, type || 'null', type ? {} : { kind: 'text' })), FIRE_KEYS[1]!]
}
export const fireRow = (doc: FireDocument, columns: { name: string }[]): (string | null)[] => columns.map((c) => (c.name === FIRE_ID ? doc.id : c.name === FIRE_TIME ? doc.time : fireText(doc.fields[c.name])))

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
/** An ID as the libraries of Firestore make them. */
const newId = (): string => { let id = ''; while (id.length < 20) for (const b of randomBytes(40)) if (b < 248 && id.length < 20) id += ALPHABET[b % 62]; return id }

/** A connection to the databases of a project. The server keeps nothing between requests. */
export class FirestoreSession implements DbSession {
  private closed = false
  private database: string
  private readonly stops = new Set<() => void>()
  private readonly google: GoogleSignIn | null
  /** Changes that wait for COMMIT, which saves all of them or none. */
  private waiting: Write[] | null = null

  private constructor(private readonly options: OpenOptions, private readonly project: string, private readonly door: Door, private readonly encrypted: boolean, google: GoogleSignIn | null) {
    this.database = options.database || options.profile.database || DEFAULT_DATABASE
    this.google = google
  }

  static async open(options: OpenOptions): Promise<FirestoreSession> {
    const hosted = isGoogle(options.profile.host)
    const settings = firestoreOptions(options.profile.options ?? '')
    const key = hosted || settings.key ? await readKey(settings.key) : null
    const project = settings.project ?? key?.project_id ?? key?.quota_project_id
    if (!project) throw new DbError('Enter the ID of the project, because the sign-in does not name one.', { code: 'NO_PROJECT' })
    const there: OpenOptions = hosted ? { ...options, profile: { ...options.profile, tls: { ...options.profile.tls, mode: 'verify' } } } : options
    const { door, encrypted } = await openDoor(there, 'The emulator has none, so choose no encryption for it.')
    const session = new FirestoreSession(there, project, door, encrypted, key ? new GoogleSignIn(there, key, SCOPE) : null)
    try {
      await session.collections('')
      return session
    } catch (error) {
      await session.close()
      throw error
    }
  }

  readonly transactionFailed = false
  get inTransaction(): boolean { return this.waiting !== null }
  get alive(): boolean { return !this.closed }
  /** Where the documents of this database begin. */
  private get root(): string { return documentsOf(this.project, this.database) }

  /** Sends one request. Tries again when the server is busy, which it says before it has done anything. */
  private async ask<T>(method: string, path: string, body?: object): Promise<T> {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    const { host, port, statementTimeoutMs } = this.options.profile
    const stopping = new AbortController()
    const timer = setTimeout(() => stopping.abort(new DbError(`Stopped after ${(statementTimeoutMs || 120_000) / 1000} seconds${statementTimeoutMs ? ', the limit of this connection' : ''}.`, { code: 'TIMEOUT' })), statementTimeoutMs || 120_000)
    const stop = (): void => stopping.abort(new DbError('Cancelled.', { code: 'CANCELLED' }))
    this.stops.add(stop)
    const name = host.includes(':') ? `[${host}]` : host
    let renewed = false
    try {
      for (let attempt = 0; ; attempt++) {
        // The emulator lets this one past its security rules, as a service account is at Google.
        const token = this.google ? await this.google.token() : 'owner'
        const { status, answer } = await send(this.door, {
          method, host, port, path: `/v1/${path.split('/').map((p) => p.replace(/[^:]+/g, encodeURIComponent)).join('/')}`,
          headers: { host: port === 443 ? name : `${name}:${port}`, authorization: `Bearer ${token}`, accept: 'application/json', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
        }, stopping.signal)
        if (status >= 200 && status < 300) {
          try { return JSON.parse(answer || '{}') as T } catch { throw readFirestoreError(status, answer) }
        }
        if (status === 401 && this.google && !renewed) { renewed = true; this.google.forget(); continue }
        if ((status !== 503 && status !== 429) || attempt >= 4) throw readFirestoreError(status, answer)
        await wait(300 * 2 ** attempt, undefined, { signal: stopping.signal })
      }
    } catch (error) {
      throw stopping.signal.aborted ? stopping.signal.reason : error
    } finally {
      clearTimeout(timer)
      this.stops.delete(stop)
    }
  }

  /** The collections right below a document, or those of the database. */
  private async collections(document: string): Promise<string[]> {
    const out: string[] = []
    let pageToken = ''
    do {
      const page = await this.ask<{ collectionIds?: string[]; nextPageToken?: string }>('POST', `${this.root}${document && `/${document}`}:listCollectionIds`, { pageSize: 300, ...(pageToken ? { pageToken } : {}) })
      out.push(...(page.collectionIds ?? []))
      pageToken = page.nextPageToken ?? ''
    } while (pageToken)
    return out
  }

  /** In a collection a document is known by its ID, and among several collections by its whole path. */
  private read({ name, fields = {}, updateTime = '' }: Raw, whole: boolean): FireDocument {
    const path = name.slice(this.root.length + 1)
    return { id: whole ? path : path.slice(path.lastIndexOf('/') + 1), time: updateTime, fields }
  }

  private async page(parent: string, query: StructuredQuery): Promise<FireDocument[]> {
    const answer = await this.ask<{ document?: Raw }[]>('POST', `${parent}:runQuery`, { structuredQuery: query })
    return answer.flatMap((a) => (a.document ? [this.read(a.document, query.from[0]!.allDescendants === true)] : []))
  }

  /** The documents of a query, in parts that follow each other, so that a long answer is not read at once. */
  private async *pages(command: FireCommand & { type: 'query' }, most: number): AsyncGenerator<FireDocument[]> {
    const { parent, query, reversed } = structured(command.query, this.root)
    const wanted = Math.min(most, query.limit ?? Number.MAX_SAFE_INTEGER)
    if (reversed) { yield (await this.page(parent, query)).reverse().slice(0, most); return }
    if (wanted <= PAGE) { yield await this.page(parent, { ...query, limit: wanted }); return }
    // The next part begins after the last document, which has to have every field that the order names.
    const order = fullOrder(query)
    const { select } = query
    const fields = select && [...new Set([...select.fields.map((f) => f.fieldPath), ...order.map((o) => o.field.fieldPath)])].map((fieldPath) => ({ fieldPath }))
    const hidden = select ? order.map((o) => o.field.fieldPath).filter((n) => n !== FIRE_ID && !select.fields.some((f) => f.fieldPath === n)) : []
    let next: StructuredQuery = { ...query, orderBy: order, ...(fields ? { select: { fields } } : {}) }
    let left = wanted
    while (left > 0) {
      const found = await this.page(parent, { ...next, limit: Math.min(PAGE, left) })
      const last = found.at(-1)
      if (last) {
        const base = `${parent}/${query.from[0]!.collectionId}`
        const values = order.map((o): FireValue => (o.field.fieldPath === FIRE_ID ? { referenceValue: last.id.includes('/') ? `${this.root}/${last.id}` : `${base}/${last.id}` } : at(last.fields, o.field.fieldPath)))
        const { offset: _done, ...rest } = next
        next = { ...rest, startAt: { values, before: false } }
        for (const d of found) for (const name of hidden) delete d.fields[name]
        yield found
      }
      if (found.length < Math.min(PAGE, left)) return
      left -= found.length
    }
  }

  private parse(sql: string): FireCommand {
    try { return parseFirestore(sql) } catch (error) { throw this.wrong(error) }
  }
  private wrong(error: unknown): unknown { return error instanceof MongoSyntaxError ? new DbError(error.message, { code: 'SYNTAX', position: error.position }) : error }

  /** Sends changes. All of one part are saved, or none of them. */
  private async commit(writes: Write[]): Promise<void> {
    const size = JSON.stringify(writes).length
    if (size > MOST_WRITTEN) throw new DbError('These changes are too large to be saved as one. Firestore takes up to 10 MB at once.', { code: 'TOO_LARGE' })
    await this.ask('POST', `${this.root}:commit`, { writes })
  }

  async execute(sql: string, { maxRows, readOnly = false }: ExecuteOptions): Promise<ResultSet[]> {
    if (sql === 'BEGIN') { this.waiting = []; return [] }
    if (sql === 'ROLLBACK') { this.waiting = null; return [] }
    if (sql === 'COMMIT') {
      const writes = this.waiting ?? []
      this.waiting = null
      if (writes.length) await this.commit(writes)
      return []
    }
    if (readOnly || this.options.profile.readOnly) {
      const objection = readOnlyObjection(sql, 'firestore')
      if (objection) throw new DbError(objection, { code: 'READ_ONLY' })
    }
    const started = performance.now()
    const command = this.parse(sql)
    const set = emptyResult(sql)
    try { await this.run(command, set, maxRows) } catch (error) { throw this.wrong(error) }
    set.durationMs = performance.now() - started
    return [set]
  }

  private async run(command: FireCommand, set: ResultSet, maxRows: number): Promise<void> {
    if (command.type === 'write' || command.type === 'batch') {
      const made: string[] = []
      const id = (): string => { const one = newId(); made.push(one); return one }
      const writes = (command.type === 'batch' ? command.writes : [command]).flatMap((w) => (w.type === 'write' ? [writeOf(w, this.root, id)] : []))
      if (this.waiting) this.waiting.push(...writes)
      else await this.commit(writes)
      set.affected = writes.length
      if (writes.length === 1 && made.length) set.insertId = made[0]!
      return
    }
    if (command.type === 'collections') {
      set.columns = [{ name: 'collection', type: 'string', kind: 'text' }]
      set.rows = (await this.collections(command.path.join('/'))).map((name) => [name])
      return
    }
    if (command.type === 'document') {
      const path = command.path.join('/')
      const found = await this.ask<Raw>('GET', `${this.root}/${path}`).catch((error: unknown) => { if (error instanceof DbError && error.info.code === 'NOT_FOUND') return null; throw error })
      fill(set, found ? [this.read(found, false)] : [], maxRows)
      return
    }
    const { end } = command
    if (end.name !== 'get') {
      const { parent, query } = structured(command.query, this.root)
      const field = end.field && { field: { fieldPath: end.field } }
      const answer = await this.ask<{ result?: { aggregateFields?: Record<string, FireValue> } }[]>('POST', `${parent}:runAggregationQuery`, {
        structuredAggregationQuery: { structuredQuery: query, aggregations: [{ alias: 'answer', ...(end.name === 'count' ? { count: {} } : end.name === 'sum' ? { sum: field } : { avg: field }) }] },
      })
      set.columns = [{ name: end.name, type: 'number', kind: 'number' }]
      set.rows = [[fireText(answer.find((a) => a.result)?.result?.aggregateFields?.['answer'])]]
      return
    }
    const documents: FireDocument[] = []
    let size = 0
    // One more than fits says whether there are others.
    for await (const part of this.pages(command, Math.min(maxRows, MOST_AT_ONCE) + 1)) {
      documents.push(...part)
      size += JSON.stringify(part).length
      if (size > MAX_RESULT_CHARS) break
    }
    fill(set, documents, maxRows)
    if (size > MAX_RESULT_CHARS) set.truncated = true
    // Only the documents have a time, and it says nothing about chosen fields.
    if (command.query.calls.some((c) => c.name === 'select')) drop(set, FIRE_TIME)
  }

  /** The documents that a request finds, for the tab of a collection. */
  async documents(sql: string): Promise<{ documents: FireDocument[]; durationMs: number }> {
    const started = performance.now()
    const command = this.parse(sql)
    const documents: FireDocument[] = []
    try {
      if (command.type === 'query') for await (const part of this.pages(command, MOST_AT_ONCE)) documents.push(...part)
    } catch (error) { throw this.wrong(error) }
    return { documents, durationMs: performance.now() - started }
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const abort = (): void => { void this.cancel() }
    signal.addEventListener('abort', abort, { once: true })
    try {
      const objection = readOnlyObjection(sql, 'firestore')
      if (objection) throw new DbError('Only queries can be exported.', { code: 'READ_ONLY' })
      const command = this.parse(sql)
      if (command.type !== 'query' || command.end.name !== 'get') {
        const [set] = await this.execute(sql, { maxRows: Number.MAX_SAFE_INTEGER })
        await sink.columns(set!.columns)
        if (set!.rows.length) await sink.rows(set!.rows)
        return
      }
      // Each document can have fields of its own. They are kept until all are known, because reading twice would cost twice.
      const all: FireDocument[] = []
      let columns: TableColumn[] = []
      let size = 0
      for await (const part of this.pages(command, Number.MAX_SAFE_INTEGER)) {
        signal.throwIfAborted()
        columns = fireColumns(part, columns)
        size += JSON.stringify(part).length
        if (size > 1_000_000_000) throw new DbError('This is too much to export at once. Export it in parts, with a filter.')
        all.push(...part)
      }
      const shown = (columns.length ? columns : FIRE_KEYS).map(({ name, type, kind }): ResultColumn => ({ name, type, kind }))
      await sink.columns(shown)
      for (let i = 0; i < all.length; i += PAGE) { signal.throwIfAborted(); await sink.rows(all.slice(i, i + PAGE).map((d) => fireRow(d, shown))) }
    } catch (error) {
      signal.throwIfAborted()
      throw this.wrong(error)
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  async cancel(): Promise<void> { for (const stop of this.stops) stop() }
  async useDatabase(name: string): Promise<void> { this.database = name || this.options.profile.database || DEFAULT_DATABASE }
  async close(): Promise<void> {
    if (this.closed) return
    await this.cancel()
    this.closed = true
    this.google?.close()
    this.door.destroy()
  }

  async serverInfo(): Promise<ServerInfo> {
    // Not everyone may see the list, and the emulator has none.
    const all = await this.ask<{ databases?: { name: string; type?: string }[] }>('GET', `projects/${this.project}/databases`).catch(() => ({ databases: [] }))
    const names = (all.databases ?? []).filter((d) => d.type !== 'DATASTORE_MODE').map((d) => d.name.slice(d.name.lastIndexOf('/') + 1))
    const own = this.options.profile.database || DEFAULT_DATABASE
    return { version: '', flavor: 'Firestore', encrypted: this.encrypted, database: own, databases: [...new Set([...names, own])].sort(), schemas: [] }
  }

  /** What lies below documents is found by looking at the first few of each collection. */
  async listObjects(schema: string): Promise<DbObject[]> {
    if (schema) this.database = schema
    const top = await this.collections('')
    const below = new Set<string>()
    const look = async (path: string, depth: number): Promise<void> => {
      const documents = await this.page(path.includes('/') ? `${this.root}/${path.slice(0, path.lastIndexOf('/'))}` : this.root, { from: [{ collectionId: path.slice(path.lastIndexOf('/') + 1) }], select: { fields: [{ fieldPath: FIRE_ID }] }, limit: 2 }).catch(() => [])
      await Promise.all(documents.map(async (d) => {
        for (const name of await this.collections(`${path}/${d.id}`).catch(() => [])) {
          const fresh = !below.has(name)
          below.add(name)
          if (fresh && depth < 3) await look(`${path}/${d.id}/${name}`, depth + 1)
        }
      }))
    }
    const first = top.slice(0, 60)
    for (let i = 0; i < first.length; i += 10) await Promise.all(first.slice(i, i + 10).map((name) => look(name, 1)))
    const table = (name: string): DbObject => ({ name, kind: 'table', rowEstimate: null, sizeBytes: null })
    return [...top.sort((a, b) => a.localeCompare(b)), ...[...below].sort((a, b) => a.localeCompare(b)).map((n) => `*/${n}`)].map(table)
  }

  private sample(table: string, size: number): Promise<FireDocument[]> {
    const group = isGroup(table)
    return this.page(this.root, { from: [{ collectionId: group ? table.slice(2) : table, ...(group ? { allDescendants: true as const } : {}) }], limit: size })
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    if (schema) this.database = schema
    const documents = await this.sample(table, SAMPLE)
    return { schema, name: table, kind: 'table', columns: fireColumns(documents), foreignKeys: [], referencedBy: [], rowKey: [FIRE_ID, FIRE_TIME], indexes: await this.indexes(table) }
  }

  /** Indexes over several fields. Each field alone has one anyway. */
  private async indexes(table: string): Promise<TableDetail['indexes']> {
    const name = isGroup(table) ? table.slice(2) : table
    const found = await this.ask<{ indexes?: { name: string; queryScope?: string; fields?: { fieldPath: string; order?: string; arrayConfig?: string }[] }[] }>('GET', `${this.root.replace(/\/documents$/, '')}/collectionGroups/${name}/indexes`).catch(() => ({ indexes: [] }))
    return (found.indexes ?? []).filter((i) => (i.queryScope === 'COLLECTION_GROUP') === isGroup(table)).map((i) => ({
      name: i.name.slice(i.name.lastIndexOf('/') + 1), columns: (i.fields ?? []).filter((f) => f.fieldPath !== FIRE_ID).map((f) => `${f.fieldPath}${f.order === 'DESCENDING' ? ' desc' : f.arrayConfig ? ' contains' : ''}`), unique: false, primary: false, method: 'composite',
    }))
  }

  async columnNames(schema: string): Promise<Record<string, string[]>> {
    const names = (await this.listObjects(schema)).slice(0, 60).map((o) => o.name)
    const out: Record<string, string[]> = {}
    for (let i = 0; i < names.length; i += 10) await Promise.all(names.slice(i, i + 10).map(async (name) => { out[name] = fireColumns(await this.sample(name, 5).catch(() => [])).map((c) => c.name) }))
    return out
  }

  diagram(): Promise<Diagram> { return Promise.reject(new DbError('Collections of Firestore have no keys to each other, so there is nothing to draw.')) }
  definition(): Promise<string> { return Promise.reject(new DbError('A collection of Firestore has no definition. It is there as soon as it holds a document.')) }
  processes(): Promise<ServerProcess[]> { return Promise.reject(new DbError('Firestore does not say what is running.')) }
  stopProcess(): Promise<void> { return Promise.reject(new DbError('Firestore does not say what is running.')) }
}

/** The value at a path through maps, for the place where the next part of a result begins. */
function at(fields: FireFields, path: string): FireValue {
  let now: FireValue = { mapValue: { fields } }
  for (const part of path.match(/`(?:\\.|[^`])*`|[^.]+/g) ?? []) {
    const name = part.startsWith('`') ? part.slice(1, -1).replace(/\\(.)/g, '$1') : part
    now = ('mapValue' in now ? now.mapValue.fields?.[name] : undefined) ?? { nullValue: null }
  }
  return now
}

function drop(set: ResultSet, name: string): void {
  const i = set.columns.findIndex((c) => c.name === name)
  if (i < 0) return
  set.columns.splice(i, 1)
  for (const row of set.rows) row.splice(i, 1)
}

function fill(set: ResultSet, documents: FireDocument[], maxRows: number): void {
  const columns = fireColumns(documents)
  set.columns = columns.map(({ name, type }) => ({ name, type, kind: fireKind(type) }))
  let size = 0
  for (const doc of documents) {
    if (set.rows.length >= maxRows || size > MAX_RESULT_CHARS) { set.truncated = true; return }
    const cells = fireRow(doc, columns).map((c) => (maxRows === Number.MAX_SAFE_INTEGER ? c : clip(c)))
    for (const cell of cells) size += cellSize(cell)
    set.rows.push(cells)
  }
}
