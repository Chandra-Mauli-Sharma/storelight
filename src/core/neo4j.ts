import { request as httpRequest, type IncomingMessage } from 'node:http'
import { ID, FROM, LINK_COLUMNS, NODE_COLUMNS, NODES, RELATIONSHIPS, TO, TYPE, cypherColumn, cypherKind, cypherName, cypherPattern, cypherText, joinCypher, judgeCypher, saysChanged } from '../shared/cypher'
import type { Diagram, DiagramKey } from '../shared/diagram'
import { isObject, isRaw, readJson, type Json } from '../shared/elastic'
import { readOnlyObjection } from '../shared/sql'
import type { Cell, DbObject, ResultColumn, ResultSet, ServerInfo, ServerProcess, TableColumn, TableDetail } from '../shared/types'
import { cellSize, clip, emptyResult, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { DbError } from './errors'
import { openDoor, type Door } from './http'

type Dict = { [key: string]: Json }
interface Value { type: string; text: string | null; own?: Entity }
/** A node, or a relationship with where it starts and ends. */
interface Entity { id: string; labels: string[] | null; type: string; from: string; to: string; properties: Map<string, Value> }
interface Answer { status: number; affinity: string; lines: AsyncGenerator<Dict> }

/** How many nodes show which properties a label has. */
const SAMPLE = 200
const PART = 1000
const JSON_LINES = 'application/vnd.neo4j.query.v1.0+jsonl'
const dict = (value: Json | undefined): Dict => (isObject(value) ? value : {})
const list = (value: Json | undefined): Json[] => (Array.isArray(value) ? value : [])
const text = (value: Json | undefined): string => (value === undefined || value === null ? '' : typeof value === 'string' ? value : isRaw(value) ? value.rawJSON : JSON.stringify(value))

const TYPES: Record<string, string> = {
  String: 'string', Integer: 'integer', Float: 'float', Boolean: 'boolean', Date: 'date', Time: 'zoned time', LocalTime: 'local time', LocalDateTime: 'local datetime',
  OffsetDateTime: 'zoned datetime', ZonedDateTime: 'zoned datetime', Duration: 'duration', Point: 'point', Base64: 'bytes', Vector: 'vector', UUID: 'uuid',
}
/** The value as it is written inside of a list or map. */
const inner = (v: Value): Json => (v.text === null ? null : v.type === 'integer' || v.type === 'float' || v.type === 'boolean' || cypherKind(v.type) === 'json' ? (/^-?(?:NaN|Infinity)$/.test(v.text) ? v.text : readJson(v.text)) : v.text)
const plainMap = (all: Map<string, Value>): Dict => Object.fromEntries([...all].map(([k, v]) => [k, inner(v)]))
const joined = (values: Value[]): string => values.reduce((type, v) => (v.text === null ? type : joinCypher(type, v.type)), '')

/** Every value comes with the name of its type. */
export function readValue(raw: Json): Value {
  const { $type, _value: value } = dict(raw)
  const type = text($type)
  if (type === 'Null' || value === null || value === undefined) return { type: '', text: null }
  if (type === 'List') {
    const all = list(value).map(readValue)
    const of = joined(all)
    return { type: of && of !== 'mixed' && cypherKind(of) !== 'json' ? `list<${of}>` : 'list', text: JSON.stringify(all.map(inner)) }
  }
  if (type === 'Map') return { type: 'map', text: JSON.stringify(plainMap(readMap(value))) }
  if (type === 'Node' || type === 'Relationship') {
    const all = dict(value)
    const own: Entity = {
      id: text(all['_element_id']), labels: type === 'Node' ? list(all['_labels']).map(text) : null, type: text(all['_type']),
      from: text(all['_start_node_element_id']), to: text(all['_end_node_element_id']), properties: readMap(all['_properties']),
    }
    const properties = plainMap(own.properties)
    return { type: type === 'Node' ? 'node' : 'relationship', own, text: JSON.stringify(own.labels ? { id: own.id, labels: own.labels, properties } : { id: own.id, type: own.type, from: own.from, to: own.to, properties }) }
  }
  if (type === 'Path') return { type: 'path', text: JSON.stringify(list(value).map((v) => inner(readValue(v)))) }
  if (type === 'Base64') return { type: 'bytes', text: `0x${Buffer.from(text(value), 'base64').toString('hex')}` }
  if (type === 'Vector') return { type: 'vector', text: JSON.stringify(list(dict(value)['coordinates']).map((c) => { const t = text(c); return /^-?\d/.test(t) ? readJson(t) : t })) }
  return { type: TYPES[type] ?? type.toLowerCase(), text: text(value) }
}
const readMap = (value: Json | undefined): Map<string, Value> => new Map(Object.entries(dict(value)).map(([k, v]) => [k, readValue(v)]))

/** Which properties there are, in the order they were seen, with what they hold. */
function propertyTypes(rows: Entity[], types = new Map<string, string>()): Map<string, string> {
  for (const { properties } of rows) for (const [name, v] of properties) types.set(name, joinCypher(types.get(name) ?? '', v.text === null ? '' : v.type))
  return types
}
const ownColumns = (link: boolean): TableColumn[] => (link ? LINK_COLUMNS : NODE_COLUMNS)
const result = ({ name, type, kind }: TableColumn): ResultColumn => ({ name, type, kind })
/** A list of nodes or of relationships is shown with their properties as columns. */
function shapeOf(entities: Entity[], types = propertyTypes(entities)): { columns: ResultColumn[]; cells: (e: Entity) => (string | null)[] } {
  const link = entities[0]!.labels === null
  const several = link && entities.some((e) => e.type !== entities[0]!.type)
  const names = [...types.keys()].sort((a, b) => a.localeCompare(b))
  return {
    columns: [...ownColumns(link).map(result), ...(several ? [result(cypherColumn(TYPE, 'string'))] : []), ...names.map((n) => result(cypherColumn(n, types.get(n) || 'string')))],
    cells: (e) => [e.id, ...(link ? [e.from, e.to, ...(several ? [e.type] : [])] : [JSON.stringify(e.labels)]), ...names.map((n) => e.properties.get(n)?.text ?? null)],
  }
}

export function readCypherError(first: Dict): DbError {
  const code = text(first['code'])
  const whole = text(first['message'])
  const at = /\(line \d+, column \d+ \(offset: (\d+)\)\)/.exec(whole)
  const message = (at ? whole.slice(0, at.index) : whole).trim().replace(/ (?:an? )?expected (?=.{200})[\s\S]*$/, '')
  if (code.endsWith('Security.Unauthorized')) return new DbError('Neo4j did not accept this user name and password.', { code: 'AUTHENTICATION_FAILED' })
  if (code.endsWith('Security.AuthenticationRateLimit')) return new DbError('There were too many wrong passwords. Neo4j takes the next one after a few seconds.', { code: 'RATE_LIMIT' })
  if (code.endsWith('Security.CredentialsExpired')) return new DbError('This password has to be changed first. Run ALTER CURRENT USER SET PASSWORD FROM \'old\' TO \'new\' in the database "system", for example with cypher-shell.', { code: 'PASSWORD_EXPIRED' })
  if (/still has relationships/i.test(whole)) return new DbError('This node still has relationships. Delete those first, or use DETACH DELETE in a query, which deletes both.', { code })
  if (code.endsWith('Transaction.TransactionTimedOut') || /Transaction\.(?:Terminated|LockClientStopped)$/.test(code)) return new DbError(message || 'The server stopped this query.', { code: 'STOPPED' })
  return new DbError(message ? message.charAt(0).toUpperCase() + message.slice(1) : 'The server refused this.', { ...(code ? { code } : {}), ...(at ? { position: Number(at[1]) } : {}) })
}

const COUNTS: [string, string, string][] = [
  ['nodesCreated', 'node', 'created'], ['nodesDeleted', 'node', 'deleted'], ['relationshipsCreated', 'relationship', 'created'], ['relationshipsDeleted', 'relationship', 'deleted'], ['propertiesSet', 'property', 'set'],
  ['labelsAdded', 'label', 'added'], ['labelsRemoved', 'label', 'removed'], ['indexesAdded', 'index', 'added'], ['indexesRemoved', 'index', 'removed'], ['constraintsAdded', 'constraint', 'added'], ['constraintsRemoved', 'constraint', 'removed'],
]
const many = (n: number, word: string): string => `${n.toLocaleString('en')} ${n === 1 ? word : word === 'property' ? 'properties' : word === 'index' ? 'indexes' : `${word}s`}`

/** A connection to Neo4j over its Query API, which is Cypher over the web. */
export class Neo4jSession implements DbSession {
  private closed = false
  private readonly stops = new Set<() => void>()
  private version = ''
  private database = ''
  private databases: string[] = []
  private transaction: { id: string; affinity: string } | null = null
  /** What was written last, so that a server of a cluster that is behind waits for it. */
  private bookmarks: Json[] = []
  private readonly marked = new Set<string>()

  private constructor(private readonly options: OpenOptions, private readonly door: Door, private readonly encrypted: boolean) {}

  static async open(options: OpenOptions): Promise<Neo4jSession> {
    const { door, encrypted } = await openDoor(options, 'Neo4j usually takes encrypted ones at port 7473, and Aura at 443.')
    const session = new Neo4jSession(options, door, encrypted)
    try {
      await session.start()
      return session
    } catch (error) {
      await session.close()
      throw error
    }
  }

  private async start(): Promise<void> {
    const about: Dict = {}
    for await (const line of (await this.send('GET', '/', undefined, new AbortController().signal)).lines) Object.assign(about, line)
    if (!('neo4j_version' in about)) throw new DbError(/bolt/i.test(JSON.stringify(about)) ? 'This is not the web address of Neo4j.' : 'This is not Neo4j. Its port for the web is usually 7474, and not 7687.', { code: 'NOT_NEO4J' })
    this.version = text(about['neo4j_version'])
    const [major = 0, minor = 0] = this.version.split('.').map(Number)
    if (major < 5 || (major === 5 && minor < 19)) throw new DbError(`This is Neo4j ${this.version}. Storelight needs 5.19 or later, which can be asked over the web.`, { code: 'TOO_OLD' })
    const all = await this.read('SHOW DATABASES YIELD name, type, home, currentStatus', 'system').catch((error: unknown) => { if (error instanceof DbError && error.info.code === 'AUTHENTICATION_FAILED') throw error; return [] })
    this.databases = [...new Set(all.filter((r) => r[1] !== 'system' && r[3] === 'online').map((r) => r[0]!))]
    this.database = this.options.profile.database || all.find((r) => r[2] === 'true')?.[0] || this.databases[0] || 'neo4j'
    if (!this.databases.includes(this.database)) this.databases.push(this.database)
    await this.read('RETURN 1')
  }

  get inTransaction(): boolean { return this.transaction !== null }
  readonly transactionFailed = false
  get alive(): boolean { return !this.closed }

  /** Sends a request and gives the lines of its answer as they come. */
  private send(method: string, path: string, body: Dict | undefined, signal: AbortSignal, affinity = ''): Promise<Answer> {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    const { profile: { host, port, user }, secrets: { password } } = this.options
    // Without a user name, the password is a token.
    const authorization = user ? `Basic ${Buffer.from(`${user}:${password ?? ''}`).toString('base64')}` : password ? `Bearer ${password}` : null
    const sent = body === undefined ? undefined : JSON.stringify(body)
    return new Promise((resolve, reject) => {
      signal.throwIfAborted()
      const req = httpRequest({ method, host, port, path, agent: this.door, headers: {
        'user-agent': 'Storelight', host: `${host.includes(':') ? `[${host}]` : host}:${port}`, accept: path === '/' ? 'application/json' : JSON_LINES, ...(authorization ? { authorization } : {}),
        ...(affinity ? { 'neo4j-cluster-affinity': affinity } : {}), ...(sent === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(sent) }),
      } })
      const stop = (): void => { req.destroy(signal.reason as Error) }
      const fail = (error: Error): void => { signal.removeEventListener('abort', stop); reject(error) }
      signal.addEventListener('abort', stop, { once: true })
      req.on('error', fail)
      req.on('response', (response) => {
        const done = (): void => signal.removeEventListener('abort', stop)
        resolve({ status: response.statusCode ?? 0, affinity: String(response.headers['neo4j-cluster-affinity'] ?? ''), lines: linesOf(response, signal, done) })
      })
      req.end(sent)
    })
  }

  /** The rows of a statement, and at the end what it did. Leaving early ends the statement. */
  private async *ask(statement: string, signal: AbortSignal, { database = this.database, readOnly = false, mark = '' }: { database?: string; readOnly?: boolean; mark?: string } = {}): AsyncGenerator<{ names?: string[]; row?: Json[]; end?: Dict }> {
    const own = database === this.database
    const at = `/db/${encodeURIComponent(database)}/query/v2`
    const { transaction } = this
    const answer = await this.send('POST', own && transaction ? `${at}/tx/${transaction.id}` : at, {
      statement: mark ? `${statement}\n// ${mark}` : statement, includeCounters: true,
      ...(own && transaction ? {} : { ...(readOnly ? { accessMode: 'Read' } : {}), ...(own && this.bookmarks.length ? { bookmarks: this.bookmarks } : {}) }),
    }, signal, transaction?.affinity)
    let whole = false
    try {
      for await (const line of answer.lines) {
        const body = line['_body']
        if (line['$event'] === 'Header') yield { names: list(dict(body)['fields']).map(text) }
        else if (line['$event'] === 'Record') yield { row: list(body) }
        else if (line['$event'] === 'Summary') {
          const end = dict(body)
          if (own && !transaction && dict(end['counters'])['containsUpdates'] === true) this.bookmarks = list(end['bookmarks'])
          whole = true
          yield { end }
        } else {
          const errors = line['$event'] === 'Error' ? list(body) : list(line['errors'])
          whole = true
          if (errors.length) throw readCypherError(dict(errors[0]))
          throw new DbError(answer.status === 404 ? 'This address does not answer to the Query API of Neo4j.' : `The server answered ${answer.status}.`, { code: 'BAD_ANSWER' })
        }
      }
      if (!whole) { if (answer.status >= 300) throw new DbError(`The server answered ${answer.status}.`, { code: 'BAD_ANSWER' }); throw new DbError('The server ended the answer too early.', { code: 'BAD_ANSWER' }) }
    } catch (error) {
      // The server ends a transaction in which something failed.
      if (own && transaction) this.transaction = null
      throw error
    }
  }

  /** Runs a question of the app's own. */
  private async read(statement: string, database = this.database): Promise<(string | null)[][]> {
    const rows: (string | null)[][] = []
    await this.within(async (signal) => { for await (const { row } of this.ask(statement, signal, { database })) if (row) rows.push(row.map((v) => readValue(v).text)) })
    return rows
  }

  /** Does something that Cancel and the time limit of the connection can stop, also on the server. */
  private async within<T>(work: (signal: AbortSignal) => Promise<T>, mark = ''): Promise<T> {
    const { statementTimeoutMs } = this.options.profile
    const stopping = new AbortController()
    const end = (error: DbError): void => { if (stopping.signal.aborted) return; stopping.abort(error); if (mark) void this.terminate(mark) }
    const timer = statementTimeoutMs > 0 ? setTimeout(() => end(new DbError(`Stopped after ${statementTimeoutMs / 1000} seconds, the limit of this connection.`, { code: 'TIMEOUT' })), statementTimeoutMs) : undefined
    const stop = (): void => end(new DbError('Cancelled.', { code: 'CANCELLED' }))
    this.stops.add(stop)
    try { return await work(stopping.signal) } catch (error) {
      if (stopping.signal.aborted) throw stopping.signal.reason
      throw error
    } finally {
      clearTimeout(timer)
      this.stops.delete(stop)
    }
  }

  /** Going away does not stop a statement of Neo4j, so it is looked up by its mark. */
  private async terminate(mark: string): Promise<void> {
    if (this.marked.has(mark)) return
    this.marked.add(mark)
    try {
      const signal = AbortSignal.timeout(10_000)
      const found: string[] = []
      for await (const { row } of this.ask(`SHOW TRANSACTIONS YIELD transactionId, currentQuery WHERE currentQuery ENDS WITH ${cypherText(mark)} RETURN transactionId`, signal, { database: 'system' })) if (row) found.push(readValue(row[0]!).text!)
      for (const id of found) for await (const _ of this.ask(`TERMINATE TRANSACTIONS ${cypherText(id)}`, signal, { database: 'system' })) { /* It says how it went. */ }
    } catch { /* It ends by itself at some time. */ } finally { this.marked.delete(mark) }
  }

  private async transact(what: string): Promise<void> {
    if (what === 'BEGIN') {
      const answer = await this.send('POST', `/db/${encodeURIComponent(this.database)}/query/v2/tx`, this.bookmarks.length ? { bookmarks: this.bookmarks } : {}, new AbortController().signal)
      for await (const line of answer.lines) {
        const id = text(dict(dict(line['_body'])['transaction'])['id'])
        if (id) this.transaction = { id, affinity: answer.affinity }
        const errors = line['$event'] === 'Error' ? list(line['_body']) : list(line['errors'])
        if (errors.length) throw readCypherError(dict(errors[0]))
      }
      if (!this.transaction) throw new DbError('The server did not start a transaction.')
      return
    }
    const { transaction } = this
    if (!transaction) { if (what === 'COMMIT') throw new DbError('The server ended this transaction, so nothing was saved.', { code: 'TRANSACTION_LOST' }); return }
    this.transaction = null
    const answer = await this.send(what === 'COMMIT' ? 'POST' : 'DELETE', `/db/${encodeURIComponent(this.database)}/query/v2/tx/${transaction.id}${what === 'COMMIT' ? '/commit' : ''}`, what === 'COMMIT' ? {} : undefined, new AbortController().signal, transaction.affinity)
    for await (const line of answer.lines) {
      const errors = line['$event'] === 'Error' ? list(line['_body']) : list(line['errors'])
      if (errors.length) throw readCypherError(dict(errors[0]))
      const made = list(dict(line['_body'])['bookmarks'])
      if (made.length) this.bookmarks = made
    }
  }

  private guard(sql: string, readOnly: boolean): void {
    if (/^\s*:/.test(sql)) throw new DbError('Commands with a colon belong to Neo4j Browser. Choose the database above, and write values as $name.', { code: 'SYNTAX' })
    const objection = readOnly || this.options.profile.readOnly ? readOnlyObjection(sql, 'neo4j') : null
    if (objection) throw new DbError(objection, { code: 'READ_ONLY' })
  }

  async execute(sql: string, { maxRows: wanted, readOnly = false }: ExecuteOptions): Promise<ResultSet[]> {
    if (/^(?:BEGIN|COMMIT|ROLLBACK)$/.test(sql)) { await this.transact(sql); return [] }
    this.guard(sql, readOnly)
    // The number of changed rows is needed even when no rows are.
    const maxRows = saysChanged(sql) ? Math.max(1, wanted) : wanted
    const started = performance.now()
    const set = emptyResult(sql)
    const mark = `storelight ${crypto.randomUUID()}`
    const { effect } = judgeCypher(sql)
    let names: string[] = []
    const rows: Value[][] = []
    let size = 0
    try {
      await this.within(async (signal) => {
        for await (const { names: header, row, end } of this.ask(sql, signal, { readOnly: readOnly || this.options.profile.readOnly, mark })) {
          if (header) names = header
          if (row) {
            if (rows.length >= maxRows || size > MAX_RESULT_CHARS) {
              set.truncated = true
              // What is read further does nothing more. Changes have to be let through to their end.
              if (effect === 'read' && !this.transaction) { void this.terminate(mark); break }
              continue
            }
            const values = row.map(readValue)
            for (const v of values) size += v.text?.length ?? 4
            rows.push(values)
          }
          if (end) this.finish(set, end)
        }
      }, mark)
    } catch (error) {
      if (!(error instanceof DbError) || error.info.code !== 'CANCELLED' || !rows.length) throw error
      set.cancelled = true
    }
    if (saysChanged(sql) && names.length === 1) set.affected = Number(rows[0]?.[0]?.text ?? 0)
    else if (names.length && !set.columns.length) fill(set, names, rows)
    set.durationMs = performance.now() - started
    return [set]
  }

  /** What the end of an answer says about the statement. */
  private finish(set: ResultSet, end: Dict): void {
    const plan = end['profiledQueryPlan'] ?? end['queryPlan']
    if (plan) { set.columns = [{ name: 'plan', type: 'map', kind: 'json' }]; set.rows = [[JSON.stringify(plan)]] }
    const counters = dict(end['counters'])
    const count = (name: string): number => Number(text(counters[name]) || 0)
    if (counters['containsUpdates'] === true) {
      const both = count('nodesCreated') + count('nodesDeleted') + count('relationshipsCreated') + count('relationshipsDeleted')
      set.affected = both || count('propertiesSet') || count('labelsAdded') + count('labelsRemoved') || null
      const said = COUNTS.flatMap(([key, word, done]) => (count(key) ? [`${many(count(key), word)} ${done}`] : []))
      if (said.length && !saysChanged(set.statement)) set.notices.push(`${said.join(', ')}.`)
    }
    for (const n of list(end['notifications']).map(dict)) if (text(n['severity']) === 'WARNING' || /CartesianProduct/.test(text(n['code']))) set.notices.push(text(n['description']))
  }

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    this.guard(sql, false)
    const abort = (): void => { void this.cancel() }
    signal.addEventListener('abort', abort, { once: true })
    const mark = `storelight ${crypto.randomUUID()}`
    const each = async (take: (names: string[], rows: Value[][]) => Promise<void> | void): Promise<void> => {
      await this.within(async (stop) => {
        let names: string[] = []
        let rows: Value[][] = []
        for await (const { names: header, row } of this.ask(sql, stop, { readOnly: this.options.profile.readOnly, mark })) {
          if (header) names = header
          if (row && rows.push(row.map(readValue)) >= PART) { await take(names, rows); rows = [] }
        }
        await take(names, rows)
      }, mark)
    }
    try {
      let shape: ReturnType<typeof shapeOf> | null = null
      let columns: ResultColumn[] | null = null
      if (judgeCypher(sql).effect === 'read') {
        // Each node can have properties of its own, so all are looked at once before the first is written.
        const types = new Map<string, string>()
        const kinds: Entity[] = []
        let entities = true
        let empty = true
        const plain: string[] = []
        await each((names, rows) => {
          if (names.length !== 1) entities = false
          for (const row of rows) {
            row.forEach((v, i) => { plain[i] = joinCypher(plain[i] ?? '', v.text === null ? '' : v.type) })
            const own = entities ? row[0]!.own : undefined
            if (!own || (kinds[0] && (own.labels === null) !== (kinds[0].labels === null))) { entities = false; continue }
            empty = false
            if (!kinds.some((k) => k.type === own.type)) kinds.push(own)
            propertyTypes([own], types)
          }
          columns = names.map((name, i) => result(cypherColumn(name, plain[i] || 'string')))
        })
        if (entities && !empty) shape = shapeOf(kinds, types)
      }
      signal.throwIfAborted()
      let first = true
      await each(async (names, rows) => {
        signal.throwIfAborted()
        if (first) {
          first = false
          if (!names.length) throw new DbError('Only statements that return rows can be exported.')
          await sink.columns(shape?.columns ?? columns ?? names.map((name, i) => result(cypherColumn(name, joined(rows.map((r) => r[i]!)) || 'string'))))
        }
        if (rows.length) await sink.rows(rows.map((r) => (shape ? shape.cells(r[0]!.own!) : r.map((v) => v.text))))
      })
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  async cancel(): Promise<void> { for (const stop of this.stops) stop() }
  async useDatabase(name: string): Promise<void> {
    if (!name || name === this.database) return
    this.database = name
    this.bookmarks = []
  }
  async close(): Promise<void> {
    if (this.closed) return
    if (this.transaction) await this.transact('ROLLBACK').catch(() => {})
    await this.cancel()
    this.closed = true
    // A statement that is being stopped still needs the connection for a moment.
    const waiting = this.marked.size > 0
    if (waiting) setTimeout(() => this.door.destroy(), 3000).unref()
    else this.door.destroy()
  }

  async serverInfo(): Promise<ServerInfo> {
    return { version: this.version, flavor: 'Neo4j', encrypted: this.encrypted, database: this.database, databases: this.databases, schemas: [NODES, RELATIONSHIPS] }
  }

  private async names(schema: string): Promise<string[]> {
    return (await this.read(schema === RELATIONSHIPS ? 'CALL db.relationshipTypes()' : 'CALL db.labels()')).map((r) => r[0]!).sort((a, b) => a.localeCompare(b))
  }
  /** Asks the same about many labels at once. */
  private async about(names: string[], question: (name: string) => string): Promise<(string | null)[][]> {
    const out: (string | null)[][] = []
    for (let i = 0; i < names.length; i += 40) out.push(...await this.read(names.slice(i, i + 40).map(question).join('\nUNION ALL\n')))
    return out
  }

  async listObjects(schema: string): Promise<DbObject[]> {
    const names = await this.names(schema)
    // The server keeps these numbers, so nothing is counted.
    const counts = new Map((await this.about(names, (name) => `MATCH ${cypherPattern({ schema, name })} RETURN ${cypherText(name)} AS name, count(*) AS n`)).map((r) => [r[0], Number(r[1])]))
    // A name stays after the last node that had it is gone.
    return names.filter((n) => counts.get(n)).map((name) => ({ name, kind: 'table', rowEstimate: counts.get(name)!, sizeBytes: null }))
  }

  private async sample(schema: string, name: string): Promise<Entity[]> {
    const rows: Entity[] = []
    await this.within(async (signal) => {
      for await (const { row } of this.ask(`MATCH ${cypherPattern({ schema, name })} RETURN ${schema === RELATIONSHIPS ? 'r' : 'n'} LIMIT ${SAMPLE}`, signal)) if (row) rows.push(readValue(row[0]!).own!)
    })
    return rows
  }

  /** What each type of relationship starts from and leads to, as far as the first thousand of them say. */
  private async links(types: string[]): Promise<{ type: string; from: string[]; to: string[] }[]> {
    return (await this.about(types, (t) => `MATCH (a)-[r:${cypherName(t)}]->(b) WITH labels(a) AS a, labels(b) AS b LIMIT 1000 RETURN DISTINCT ${cypherText(t)} AS type, a, b`))
      .map(([type, from, to]) => ({ type: type!, from: JSON.parse(from!) as string[], to: JSON.parse(to!) as string[] }))
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const link = schema === RELATIONSHIPS
    const [rows, indexes, constraints] = await Promise.all([
      this.sample(schema, table),
      this.read(`SHOW INDEXES YIELD name, type, entityType, labelsOrTypes, properties, owningConstraint WHERE entityType = '${link ? 'RELATIONSHIP' : 'NODE'}' AND ${cypherText(table)} IN labelsOrTypes RETURN name, type, properties, owningConstraint`).catch(() => []),
      this.read(`SHOW CONSTRAINTS YIELD name, type, labelsOrTypes, properties WHERE ${cypherText(table)} IN labelsOrTypes RETURN name, type, properties`).catch(() => []),
    ])
    if (!rows.length && !(await this.names(schema)).includes(table)) throw new DbError(`${table} no longer exists.`, { code: 'NOT_FOUND' })
    const types = propertyTypes(rows)
    const needed = new Set(constraints.filter((c) => /EXISTENCE|KEY/.test(c[1]!)).flatMap((c) => JSON.parse(c[2]!) as string[]))
    const detail: TableDetail = {
      schema, name: table, kind: 'table', rowKey: [ID], foreignKeys: [], referencedBy: [],
      columns: [...ownColumns(link), ...[...types.keys()].sort((a, b) => a.localeCompare(b)).map((n) => cypherColumn(n, types.get(n) || 'string', { nullable: !needed.has(n) }))],
      indexes: indexes.map(([name, type, properties, owner]) => ({ name: name!, columns: JSON.parse(properties ?? '[]') as string[], unique: owner !== null, primary: false, method: type!.toLowerCase(), ...(owner !== null ? { constraint: true } : {}) })),
    }
    if (link) {
      const found = await this.links([table]).catch(() => [])
      // One label that all of them have in common says where a click leads.
      const common = (side: 'from' | 'to'): string | undefined => found[0]?.[side].find((l) => found.every((f) => f[side].includes(l)))
      detail.foreignKeys = ([[FROM, common('from')], [TO, common('to')]] as const).flatMap(([column, label]) => (label ? [{ name: `${table} ${column}`, columns: [column], refSchema: NODES, refTable: label, refColumns: [ID], onUpdate: '', onDelete: '' }] : []))
    } else {
      const n = `MATCH (n:${cypherName(table)}) WITH n LIMIT ${SAMPLE}`
      const near = await this.read(`${n} MATCH (n)-[r]->() WITH type(r) AS t LIMIT 5000 RETURN DISTINCT t, '${FROM}' AS side\nUNION ALL\n${n} MATCH (n)<-[r]-() WITH type(r) AS t LIMIT 5000 RETURN DISTINCT t, '${TO}' AS side`).catch(() => [])
      detail.referencedBy = near.map(([type, side]) => ({ schema: RELATIONSHIPS, table: type!, columns: [side!], refColumns: [ID] }))
    }
    return detail
  }

  async columnNames(schema: string): Promise<Record<string, string[]>> {
    const names = (await this.names(schema)).slice(0, 200)
    const out: Record<string, string[]> = Object.fromEntries(names.map((n) => [n, []]))
    const v = schema === RELATIONSHIPS ? 'r' : 'n'
    for (const [name, key] of await this.about(names, (n) => `MATCH ${cypherPattern({ schema, name: n })} WITH ${v} LIMIT 50 UNWIND keys(${v}) AS k RETURN DISTINCT ${cypherText(n)} AS name, k`)) out[name!]!.push(key!)
    for (const keys of Object.values(out)) keys.sort((a, b) => a.localeCompare(b))
    return out
  }

  /** Labels as tables, and each type of relationship as a line between two of them. */
  async diagram(): Promise<Diagram> {
    const [names, links] = await Promise.all([this.columnNames(NODES), this.names(RELATIONSHIPS).then((types) => this.links(types))])
    const keys = new Map<string, DiagramKey>()
    for (const { type, from, to } of links) for (const a of from) for (const b of to) if (names[a] && names[b]) keys.set(JSON.stringify([type, a, b]), { table: a, columns: [type], refTable: b, refColumns: [''] })
    const used = new Set([...keys.values()].flatMap((k) => [k.table, k.refTable]))
    return {
      tables: Object.entries(names).filter(([name, own]) => own.length || used.has(name)).map(([name, own]) => ({
        name, columns: [...own.map((c) => ({ name: c, type: '', primaryKey: false })), ...[...new Set([...keys.values()].filter((k) => k.table === name).map((k) => k.columns[0]!))].map((type) => ({ name: type, type: `to ${[...keys.values()].filter((k) => k.table === name && k.columns[0] === type).map((k) => k.refTable).join(', ')}`, primaryKey: false }))],
      })),
      keys: [...keys.values()],
    }
  }

  /** The statements that make its constraints and indexes. A label itself needs none. */
  async definition(schema: string, { name }: { name: string }): Promise<string> {
    const of = `${cypherText(name)} IN labelsOrTypes`
    const [constraints, indexes, detail] = await Promise.all([
      this.read(`SHOW CONSTRAINTS YIELD labelsOrTypes, createStatement WHERE ${of} RETURN createStatement`),
      this.read(`SHOW INDEXES YIELD labelsOrTypes, owningConstraint, createStatement WHERE owningConstraint IS NULL AND ${of} RETURN createStatement`),
      this.describeTable(schema, name),
    ])
    const own = detail.columns.filter((c) => !c.name.startsWith('<')).map((c) => `${c.name}: ${c.type}`)
    return [`// ${schema === RELATIONSHIPS ? 'Relationships of the type' : 'Nodes with the label'} ${name}${own.length ? `\n// ${own.join('\n// ')}` : ''}`, ...[...constraints, ...indexes].map((r) => `${r[0]};`)].join('\n\n')
  }

  async processes(): Promise<ServerProcess[]> {
    const rows = await this.read('SHOW TRANSACTIONS YIELD transactionId, username, clientAddress, database, status, currentQuery, elapsedTime, currentQueryId RETURN transactionId, username, clientAddress, database, status, currentQuery, toInteger(elapsedTime.seconds) AS seconds', 'system')
    return rows.filter((r) => !/\bSHOW TRANSACTIONS YIELD transactionId, username/.test(r[5] ?? '')).map(([id, user, from, database, status, sql, seconds]) => ({
      id: id!, user: user ?? '', from: from ?? '', database: database ?? '', app: '', state: 'running', detail: status ?? '', seconds: Number(seconds ?? 0), sql: (sql ?? '').replace(/\n\/\/ storelight [\da-f-]{36}$/, ''), blockedBy: [],
    }))
  }
  async stopProcess({ id }: ServerProcess): Promise<void> {
    const [row] = await this.read(`TERMINATE TRANSACTIONS ${cypherText(id)} YIELD message RETURN message`, 'system')
    if (!/terminated/i.test(row?.[0] ?? '')) throw new DbError(row?.[0] ?? 'This transaction is over already.')
  }
}

async function* linesOf(response: IncomingMessage, signal: AbortSignal, done: () => void): AsyncGenerator<Dict> {
  const lines = /jsonl/.test(String(response.headers['content-type'] ?? ''))
  let ended = false
  response.setEncoding('utf8')
  try {
    let rest = ''
    for await (const part of response as AsyncIterable<string>) {
      rest += part
      if (!lines) continue
      const whole = rest.split('\n')
      rest = whole.pop()!
      for (const line of whole) if (line.trim()) yield dict(readJson(line))
    }
    ended = true
    if (rest.trim()) {
      let last: Json
      try { last = readJson(rest) } catch { throw new DbError(`The server answered ${response.statusCode}${/<html/i.test(rest) ? ' with a web page' : ''}.`, { code: 'BAD_ANSWER' }) }
      yield dict(last)
    }
  } catch (error) {
    if (signal.aborted) throw signal.reason
    throw error
  } finally {
    done()
    if (!ended) response.destroy()
  }
}

function fill(set: ResultSet, names: string[], rows: Value[][]): void {
  const own = rows.map((r) => (r.length === 1 ? r[0]!.own : undefined))
  // Only when all of them are of one sort.
  const entities = rows.length && own.every((e) => e && (e.labels === null) === (own[0]!.labels === null)) ? (own as Entity[]) : null
  const shape = entities && shapeOf(entities)
  set.columns = shape ? shape.columns : names.map((name, i) => result(cypherColumn(name, joined(rows.map((r) => r[i]!)) || 'string')))
  let size = 0
  for (const row of rows) {
    const cells: Cell[] = (shape ? shape.cells(row[0]!.own!) : row.map((v) => v.text)).map(clip)
    for (const cell of cells) size += cellSize(cell)
    if (size > MAX_RESULT_CHARS) { set.truncated = true; return }
    set.rows.push(cells)
  }
}
