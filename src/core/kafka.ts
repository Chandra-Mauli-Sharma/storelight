import type { Duplex } from 'node:stream'
import type { Diagram } from '../shared/diagram'
import { KAFKA_COLUMNS, kafkaColumns, KafkaSyntaxError, parseKafka, quoteTopic, showTime, timeOf, type Condition, type KafkaCommand } from '../shared/kafka'
import { readOnlyObjection } from '../shared/sql'
import type { Cell, DbObject, ResultColumn, ResultSet, ServerInfo, ServerProcess, TableDetail } from '../shared/types'
import { cellSize, clip, emptyResult, MAX_RESULT_CHARS, type DbSession, type ExecuteOptions, type OpenOptions, type StreamSink } from './driver'
import { DbError } from './errors'
import { Door, openDoor } from './http'
import { API, mechanisms, check, handshake, kafkaError, murmur2, readBatches, signIn, Wire, writeBatch, Writer, type Aborted, type Message, type NewMessage } from './kafkaWire'
import { tlsOptions } from './tls'

type Select = Extract<KafkaCommand, { type: 'select' }>
interface Partition { index: number; leader: number; copies: number[]; inStep: number[] }
interface Topic { name: string; internal: boolean; partitions: Partition[] }
interface Meta { brokers: Map<number, { host: string; port: number }>; cluster: string; controller: number; topics: Topic[] }
interface Placed extends Message { partition: number }
/** From here up to, but without, the end. */
interface Range { partition: Partition; from: bigint; to: bigint }

/** How much is looked through for a condition before the search stops and says so. */
const MOST_MESSAGES = 200_000
const MOST_BYTES = 256 * 1024 * 1024
const PIECE = 4 * 1024 * 1024
const SAMPLE = 40
const BEFORE = -2n
const AFTER = -1n
const FRESH = 10_000
/** A message that comes in late can be older than one before it, so more than the asked time is looked at. */
const LATE = 3_600_000
/** How often something is asked again while a partition changes to another server, or a new topic has none yet. All together about three seconds. */
const TRIES = 6
const MOVED = new Set(['NOT_LEADER', 'LEADER_NOT_AVAILABLE'])
const moved = (error: unknown): boolean => error instanceof DbError && MOVED.has(error.info.code ?? '')
const LOST = /^(?:ECONN|EPIPE|ETIMEDOUT|CLOSED)/
const text = (b: Buffer | null): string | null => {
  if (b === null) return null
  const s = b.toString('utf8')
  // What is not text, such as Avro or Protobuf, is shown as its bytes.
  return s.includes('\0') || s.includes('\ufffd') ? `0x${b.toString('hex')}` : s
}
const isJson = (s: string | null): boolean => { if (s === null || !/^\s*[[{]/.test(s)) return false; try { JSON.parse(s); return true } catch { return false } }
const headersOf = (m: Message): string | null => (m.headers.length ? `{${m.headers.map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(text(v))}`).join(',')}}` : null)

/** One column of a message, or what is inside of it. */
function fieldOf(m: Placed, field: string, parsed: Map<string, unknown>): string | null {
  switch (field) {
    case 'partition': return String(m.partition)
    case 'offset': return String(m.offset)
    case 'time': return showTime(m.time)
    case 'key': return text(m.key)
    case 'value': return text(m.value)
    case 'headers': return headersOf(m)
  }
  const [root = '', ...path] = field.split('.')
  if (root === 'headers') { const found = m.headers.findLast(([k]) => k === path.join('.')); return found ? text(found[1]) : null }
  if (!parsed.has(root)) { let v: unknown = null; try { v = JSON.parse(text(root === 'key' ? m.key : m.value) ?? 'null', keep) } catch { /* This one is no JSON. */ } parsed.set(root, v) }
  let at: unknown = parsed.get(root)
  for (let i = 0; i < path.length; i++) {
    if (typeof at !== 'object' || at === null || at instanceof Digits) return null
    // A name can have a dot in it too.
    const rest = path.slice(i).join('.')
    if (Object.hasOwn(at, rest)) { at = (at as Record<string, unknown>)[rest]; break }
    if (!Object.hasOwn(at, path[i]!)) return null
    at = (at as Record<string, unknown>)[path[i]!]
  }
  return at === null || at === undefined ? null : at instanceof Digits ? at.text : typeof at === 'object' ? JSON.stringify(at, (_, v: unknown) => (v instanceof Digits ? JSON.rawJSON(v.text) : v)) : String(at)
}
/** A number that would lose digits. */
class Digits { constructor(readonly text: string) {} }
const keep = (_: string, value: unknown, context?: { source?: string }): unknown => (typeof value === 'number' && context?.source && /^-?\d{16,}$/.test(context.source) ? new Digits(context.source) : value)

type Test = (m: Placed, parsed: Map<string, unknown>) => boolean
const NUMBER = /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i
function compare(a: string, b: string): number {
  if (NUMBER.test(a) && NUMBER.test(b)) { if (/^-?\d+$/.test(a) && /^-?\d+$/.test(b)) { const [x, y] = [BigInt(a), BigInt(b)]; return x < y ? -1 : x > y ? 1 : 0 } return Number(a) - Number(b) }
  return a < b ? -1 : a > b ? 1 : 0
}
export function testOf(c: Condition): Test {
  if (c.type === 'not') { const one = testOf(c.one); return (m, p) => !one(m, p) }
  if (c.type !== 'test') { const all = c.all.map(testOf); return c.type === 'and' ? (m, p) => all.every((t) => t(m, p)) : (m, p) => all.some((t) => t(m, p)) }
  const { field, op, values } = c
  if (op === 'null') return (m, p) => fieldOf(m, field, p) === null
  if (field === 'time') {
    const times = values.map((v) => { const t = timeOf(v ?? ''); if (Number.isNaN(t)) throw new DbError(`"${String(v).slice(0, 60)}" is not a time. Write it as '2026-01-31 10:00:00'.`, { code: 'SYNTAX', position: c.at }); return t })
    const [t] = times as [number]
    switch (op) { case '=': return (m) => m.time === t; case '!=': return (m) => m.time !== t; case '<': return (m) => m.time < t; case '<=': return (m) => m.time <= t; case '>': return (m) => m.time > t; case '>=': return (m) => m.time >= t; case 'in': return (m) => times.includes(m.time) }
  }
  // Nothing is equal to NULL, as in SQL.
  if (op === 'in') return (m, p) => { const v = fieldOf(m, field, p); return v !== null && values.some((w) => w !== null && compare(v, w) === 0) }
  const [value] = values
  if (value === null || value === undefined) return () => false
  if (op === 'like') {
    const pattern = new RegExp(`^${value.replace(/\\([\\%_])|([%_])|([.*+?^${}()|[\]\\])/g, (_, plain?: string, wild?: string, special?: string) => (plain ? plain.replace(/[\\]/g, '\\$&') : wild === '%' ? '[\\s\\S]*' : wild ? '[\\s\\S]' : `\\${special}`))}$`, 'iu')
    return (m, p) => { const v = fieldOf(m, field, p); return v !== null && pattern.test(v) }
  }
  return (m, p) => {
    const v = fieldOf(m, field, p)
    if (v === null) return false
    const n = compare(v, value)
    return op === '=' ? n === 0 : op === '!=' ? n !== 0 : op === '<' ? n < 0 : op === '<=' ? n <= 0 : op === '>' ? n > 0 : n >= 0
  }
}
/** What has to be true for every message, which can be known before one is read. */
function limits(c: Condition | null): { partitions: Set<number> | null; from: bigint | null; to: bigint | null; since: number | null; until: number | null; exact: boolean } {
  const out = { partitions: null as Set<number> | null, from: null as bigint | null, to: null as bigint | null, since: null as number | null, until: null as number | null, exact: true }
  const max = <T extends bigint | number>(a: T | null, b: T): T => (a === null || b > a ? b : a)
  const min = <T extends bigint | number>(a: T | null, b: T): T => (a === null || b < a ? b : a)
  const look = (one: Condition): void => {
    if (one.type === 'and') return one.all.forEach(look)
    if (one.type === 'test' && one.op !== 'null' && one.op !== 'like' && one.op !== '!=') {
      const [value] = one.values
      const whole = one.values.every((v) => v !== null && /^-?\d{1,18}$/.test(v))
      if (one.field === 'partition' && whole && (one.op === '=' || one.op === 'in')) { const found = new Set(one.values.map(Number)); out.partitions = out.partitions ? new Set([...found].filter((x) => out.partitions!.has(x))) : found; return }
      if (one.field === 'offset' && whole && one.op !== 'in') {
        const n = BigInt(value!)
        if (one.op === '=' || one.op === '>=') out.from = max(out.from, n)
        if (one.op === '>') out.from = max(out.from, n + 1n)
        if (one.op === '=' || one.op === '<=') out.to = min(out.to, n + 1n)
        if (one.op === '<') out.to = min(out.to, n)
        return
      }
      if (one.field === 'time' && one.op !== 'in') {
        const t = timeOf(value ?? '')
        if (one.op === '=' || one.op === '>=' || one.op === '>') out.since = max(out.since, t)
        if (one.op === '=' || one.op === '<=' || one.op === '<') out.until = min(out.until, t)
      }
    }
    out.exact = false
  }
  if (c) look(c)
  return out
}

/** A connection to a cluster. It reads without a group of its own, so nobody else notices it, and nothing is marked as read. */
export class KafkaSession implements DbSession {
  private closed = false
  private readonly wires = new Map<string, Promise<Wire>>()
  private mechanism = ''
  private encrypted = false
  private meta: { at: number; value: Meta } | null = null
  private running: AbortController | null = null

  private constructor(private readonly options: OpenOptions) {}

  static async open(options: OpenOptions): Promise<KafkaSession> {
    const session = new KafkaSession(options)
    try {
      const { door, encrypted } = await openDoor(options, 'Kafka takes only one kind at a port, so choose no encryption if your server has none.')
      door.destroy()
      session.encrypted = encrypted
      await session.about()
      return session
    } catch (error) {
      await session.close()
      throw error
    }
  }

  readonly inTransaction = false
  readonly transactionFailed = false
  readonly atomic = false
  get alive(): boolean { return !this.closed }

  /* The cluster */

  private async wire(host: string, port: number, use = ''): Promise<Wire> {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    const id = `${host}:${port} ${use}`
    const known = this.wires.get(id)
    if (known) { const wire = await known.catch(() => null); if (wire?.alive) return wire; if (this.wires.get(id) === known) this.wires.delete(id); else return this.wire(host, port, use) }
    const made = this.connect(host, port)
    this.wires.set(id, made)
    made.catch(() => { if (this.wires.get(id) === made) this.wires.delete(id) })
    return made
  }
  private async connect(host: string, port: number): Promise<Wire> {
    const { profile, secrets } = this.options
    const open = async (): Promise<Wire> => new Wire(await new Door({ ...this.options, profile: { ...profile, host, port } }, this.encrypted ? await tlsOptions(profile) : null).socket() as Duplex)
    let wire = await open()
    try {
      const within = AbortSignal.timeout(Math.max(profile.connectTimeoutMs, 1000))
      const slow = new Promise<never>((_, no) => within.addEventListener('abort', () => no(new DbError('The server took too long to answer. Is this the port of Kafka, and not the one of its controller or of ZooKeeper?', { code: 'ETIMEDOUT' })), { once: true }))
      slow.catch(() => {})
      if (!profile.user) {
        // Something that is not Kafka shows itself here.
        await Promise.race([wire.ask(API.apiVersions, new Writer()), slow])
        // And a port that wants a user says so at the first question that is about the cluster.
        await Promise.race([wire.ask(API.metadata, this.metadataAsk([])), slow])
        return wire
      }
      // Kafka closes a connection that asked for a way it does not know, and one with a wrong password.
      const fresh = async (): Promise<void> => { wire.close(); wire = await open() }
      const attempt = async (mechanism: string): Promise<void> => {
        if (await Promise.race([handshake(wire, mechanism), slow])) throw new DbError('The server did not take the sign-in that it offers.', { code: 'AUTHENTICATION_FAILED' })
        await Promise.race([signIn(wire, mechanism, profile.user, secrets.password ?? ''), slow])
      }
      if (this.mechanism) { await attempt(this.mechanism); return wire }
      // Asking for a way that there is not tells the ways that there are.
      const ways = mechanisms(await Promise.race([handshake(wire, 'NONE'), slow]) ?? [])
      for (const [i, way] of ways.entries()) {
        await fresh()
        // Each way can have users of its own, and the server does not tell which one this is in.
        try { await attempt(way); this.mechanism = way; break } catch (error) { if (i === ways.length - 1 || !/AUTHENTICATION_FAILED|SASL/.test((error as DbError).info?.code ?? '')) throw error }
      }
      return wire
    } catch (error) {
      wire.close()
      if ((error as { code?: string }).code === 'ECONNRESET') throw new DbError(profile.user ? 'The server closed the connection during the sign-in. This port may take no user and password, or only encrypted connections.' : 'The server closed the connection at once. This port may need a user and a password, or an encrypted connection.', { code: 'ECONNRESET' })
      throw error
    }
  }
  private async about(topics: string[] | null = null): Promise<Meta> {
    const fresh = this.meta && this.meta.at > Date.now() - FRESH ? this.meta.value : null
    if (fresh && (!topics || topics.every((t) => fresh.topics.some((x) => x.name === t)))) return fresh
    const { host, port } = this.options.profile
    // The last word says that nobody makes a topic by asking for it.
    const r = await (await this.wire(host, port)).ask(API.metadata, this.metadataAsk(topics), this.signal)
    r.i32()
    const brokers = new Map(r.list(() => { const id = r.i32(); const at = { host: r.text()!, port: r.i32() }; r.text(); return [id, at] as const }))
    const cluster = r.text() ?? ''
    const controller = r.i32()
    const found = r.list(() => {
      const code = r.i16()
      const name = r.text()!
      const internal = r.bool()
      const partitions = r.list((): Partition => { r.i16(); return { index: r.i32(), leader: r.i32(), copies: r.list(() => r.i32()), inStep: r.list(() => r.i32()) } }).sort((a, b) => a.index - b.index)
      return { code, name, internal, partitions }
    })
    const value: Meta = { brokers, cluster, controller, topics: found.filter((t) => t.code === 0 || t.code === 5).map(({ code: _, ...t }) => t) }
    if (topics) { for (const t of found) if (t.code !== 0 && t.code !== 5) throw t.code === 3 ? new DbError(`There is no topic ${t.name}.`, { code: 'NOT_FOUND' }) : kafkaError(t.code) } else this.meta = { at: Date.now(), value }
    return value
  }
  private metadataAsk(topics: string[] | null): Writer { const w = new Writer(); return w.list(topics, (t) => w.text(t)).bool(false) }
  private async topic(name: string): Promise<{ meta: Meta; topic: Topic }> {
    const meta = await this.about([name])
    return { meta, topic: meta.topics.find((t) => t.name === name)! }
  }
  /** One server of the cluster, by its number. */
  private async broker(meta: Meta, id: number, use = ''): Promise<Wire> {
    const { profile } = this.options
    const at = meta.brokers.get(id)
    if (!at) throw kafkaError(5)
    // A server on its own often gives a name that only works beside it, such as in Docker. It is the one that answered here.
    if (meta.brokers.size === 1) return this.wire(profile.host, profile.port, use)
    try { return await this.wire(at.host, at.port, use) } catch (error) {
      if (error instanceof DbError && error.info.code !== 'ETIMEDOUT') throw error
      throw new DbError(`Kafka sent this on to its server ${id} at ${at.host}:${at.port}, which cannot be reached from here. ${error instanceof Error ? error.message : ''}`.trim(), { code: 'UNREACHABLE', hint: 'The address is the one in advertised.listeners of that server. An SSH tunnel or a VPN into its network helps.' })
    }
  }
  private get signal(): AbortSignal | undefined { return this.running?.signal }
  /** Partitions by the server that leads them. */
  private async byLeader<T>(meta: Meta, partitions: Partition[], work: (wire: Wire, own: Partition[]) => Promise<T>): Promise<T[]> {
    const groups = Map.groupBy(partitions, (p) => p.leader)
    if (groups.has(-1)) throw kafkaError(5)
    return Promise.all([...groups].map(async ([leader, own]) => work(await this.broker(meta, leader), own)))
  }

  /** The offset at a time, or the first (-2) or the next one (-1). Null when nothing is that new. */
  private async offsets(meta: Meta, topic: string, partitions: Partition[], at: bigint): Promise<Map<number, bigint | null>> {
    const out = new Map<number, bigint | null>()
    await this.byLeader(meta, partitions, async (wire, own) => {
      const w = new Writer().i32(-1)
      w.list([topic], (t) => w.text(t).list(own, (p) => w.i32(p.index).i64(at)))
      const r = await wire.ask(API.listOffsets, w, this.signal)
      r.list(() => { r.text(); r.list(() => { const index = r.i32(); check(r.i16()); r.i64(); const offset = r.i64(); out.set(index, offset < 0n ? null : offset) }) })
    })
    return out
  }

  private async fetch(wire: Wire, asks: { topic: string; index: number; from: bigint }[], wait: number, signal = this.signal): Promise<{ topic: string; index: number; end: bigint; messages: Message[]; next: bigint | null; size: number }[]> {
    const w = new Writer().i32(-1).i32(wait).i32(1).i32(PIECE * 4).i8(1)
    w.list([...Map.groupBy(asks, (a) => a.topic)], ([t, own]) => w.text(t).list(own, (a) => w.i32(a.index).i64(a.from).i32(PIECE)))
    const r = await wire.ask(API.fetch, w, signal)
    r.i32()
    return r.list(() => {
      const topic = r.text()!
      return r.list(() => {
        const index = r.i32()
        check(r.i16())
        r.i64()
        const end = r.i64()
        const aborted = r.list((): Aborted => ({ producer: r.i64(), first: r.i64() }))
        const records = r.bytes() ?? Buffer.alloc(0)
        return { topic, index, end, ...readBatches(records, aborted), size: records.length }
      })
    }).flat()
  }
  /** Every message of a stretch of a partition, piece by piece. */
  private async *pieces(meta: Meta, topic: string, { partition, from, to }: Range): AsyncGenerator<{ messages: Placed[]; size: number }> {
    const wire = await this.broker(meta, partition.leader)
    for (let at = from; at < to;) {
      const [got] = await this.fetch(wire, [{ topic, index: partition.index, from: at }], 200)
      if (!got || got.next === null || got.next <= at) return
      yield { messages: got.messages.filter((m) => m.offset >= at && m.offset < to).map((m) => ({ ...m, partition: partition.index })), size: got.size }
      at = got.next
    }
  }

  /** What a SELECT has to look at, by partition. */
  private async ranges(meta: Meta, topic: Topic, where: Condition | null): Promise<{ all: Range[]; exact: boolean }> {
    const must = limits(where)
    const partitions = topic.partitions.filter((p) => !must.partitions || must.partitions.has(p.index))
    if (!partitions.length) return { all: [], exact: true }
    const [first, end, since, until] = await Promise.all([
      this.offsets(meta, topic.name, partitions, BEFORE), this.offsets(meta, topic.name, partitions, AFTER),
      must.since === null || Number.isNaN(must.since) ? null : this.offsets(meta, topic.name, partitions, BigInt(Math.max(0, Math.trunc(must.since)))),
      must.until === null || Number.isNaN(must.until) ? null : this.offsets(meta, topic.name, partitions, BigInt(Math.max(0, Math.trunc(must.until) + LATE))),
    ])
    const all = partitions.map((partition): Range => {
      let [from, to] = [first.get(partition.index) ?? 0n, end.get(partition.index) ?? 0n]
      if (must.from !== null && must.from > from) from = must.from
      if (must.to !== null && must.to < to) to = must.to
      if (since) { const at = since.get(partition.index); if (at === null || at === undefined) from = to; else if (at > from) from = at }
      if (until) { const at = until.get(partition.index); if (at !== null && at !== undefined && at < to) to = at }
      return { partition, from, to: to < from ? from : to }
    })
    return { all, exact: must.exact }
  }

  /** The newest or oldest messages that fit, in the order of their time over all partitions. */
  private async find(command: Select, wanted: number): Promise<{ found: Placed[]; looked: number; stopped: boolean }> {
    const { meta, topic } = await this.topic(command.topic)
    const { all, exact } = await this.ranges(meta, topic, command.where)
    const test = command.where ? testOf(command.where) : null
    const { newest } = command
    const sooner = (a: Placed, b: Placed): number => { const n = a.time - b.time || (a.partition === b.partition ? Number(a.offset - b.offset) : a.partition - b.partition); return newest ? -n : n }
    const state = all.map((r) => ({ ...r, step: exact ? Math.min(wanted, 5000) : 1000, edge: null as number | null }))
    let found: Placed[] = []
    let [looked, bytes, kept] = [0, 0, 0]
    for (;;) {
      const last = found.length >= wanted ? found[wanted - 1]!.time : null
      // A partition is done when all that is left in it comes after what was found.
      const open = state.filter((s) => s.from < s.to && (last === null || s.edge === null || (newest ? s.edge >= last : s.edge <= last)))
      if (!open.length) return { found: found.slice(0, wanted), looked, stopped: false }
      if (looked >= MOST_MESSAGES || bytes >= MOST_BYTES || kept > MAX_RESULT_CHARS) return { found: found.slice(0, wanted), looked, stopped: true }
      for (let i = 0; i < open.length; i += 8) await Promise.all(open.slice(i, i + 8).map(async (s) => {
        const size = BigInt(s.step)
        const range = newest ? { partition: s.partition, from: s.to - size > s.from ? s.to - size : s.from, to: s.to } : { partition: s.partition, from: s.from, to: s.from + size < s.to ? s.from + size : s.to }
        for await (const piece of this.pieces(meta, topic.name, range)) {
          looked += piece.messages.length
          bytes += piece.size
          for (const m of piece.messages) {
            s.edge = s.edge === null ? m.time : newest ? Math.min(s.edge, m.time) : Math.max(s.edge, m.time)
            if (!test || test(m, new Map())) { found.push(m); kept += (m.value?.length ?? 0) + (m.key?.length ?? 0) }
          }
        }
        if (newest) s.to = range.from
        else s.from = range.to
        s.step = Math.min(s.step * 2, 20_000)
      }))
      found.sort(sooner)
      // What is past the wanted ones can go, because nothing before it changes that.
      if (found.length > wanted * 2 + 1000) found = found.slice(0, wanted)
    }
  }
  private async counted(command: Select): Promise<{ count: bigint; stopped: boolean; about: boolean }> {
    const { meta, topic } = await this.topic(command.topic)
    const { all, exact } = await this.ranges(meta, topic, command.where)
    if (exact) return { count: all.reduce((n, r) => n + (r.to - r.from), 0n), stopped: false, about: true }
    const test = testOf(command.where!)
    let [count, looked, bytes] = [0n, 0, 0]
    for (const range of all) for await (const piece of this.pieces(meta, topic.name, range)) {
      looked += piece.messages.length
      bytes += piece.size
      for (const m of piece.messages) if (test(m, new Map())) count++
      if (looked >= MOST_MESSAGES * 5 || bytes >= MOST_BYTES * 4) return { count, stopped: true, about: false }
    }
    return { count, stopped: false, about: false }
  }

  /* Statements */

  private parse(sql: string): KafkaCommand {
    try { return parseKafka(sql) } catch (error) {
      if (error instanceof KafkaSyntaxError) throw new DbError(error.message, { code: 'SYNTAX', position: error.position })
      throw error
    }
  }
  async execute(sql: string, { maxRows, readOnly = false }: ExecuteOptions): Promise<ResultSet[]> {
    if (/^(?:BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return []
    if (readOnly || this.options.profile.readOnly) {
      const objection = readOnlyObjection(sql, 'kafka')
      if (objection) throw new DbError(objection, { code: 'READ_ONLY' })
    }
    const command = this.parse(sql)
    const started = performance.now()
    const work = (): Promise<ResultSet> => this.run(sql, command, maxRows)
    // Reading twice does no harm. What writes sees to it itself.
    const set = await this.within(() => (command.type === 'select' || command.type === 'show' ? this.steady(work) : work()))
    set.durationMs = performance.now() - started
    return [set]
  }
  /** Asks again, with a new look at who leads what, when a partition has just moved. */
  private async steady<T>(work: () => Promise<T>): Promise<T> {
    for (let i = 1; ; i++) {
      try { return await work() } catch (error) {
        if (i === TRIES || !moved(error)) throw error
        this.meta = null
        await new Promise((done) => setTimeout(done, 200 * i))
        this.signal?.throwIfAborted()
      }
    }
  }
  private async within<T>(work: () => Promise<T>): Promise<T> {
    if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
    const { statementTimeoutMs } = this.options.profile
    const own = new AbortController()
    this.running = own
    const timer = statementTimeoutMs > 0 ? setTimeout(() => own.abort(new DbError(`Stopped after ${statementTimeoutMs / 1000} seconds, the limit of this connection.`, { code: 'TIMEOUT' })), statementTimeoutMs) : undefined
    try { return await work() } catch (error) {
      // The next statement connects again, so only this one is lost.
      if (!(error instanceof DbError) && LOST.test((error as { code?: string }).code ?? '')) throw new DbError('The server closed the connection. Run it again to connect again.', { code: 'CONNECTION_RESET' })
      throw error
    } finally { clearTimeout(timer); if (this.running === own) this.running = null }
  }

  private async run(sql: string, command: KafkaCommand, maxRows: number): Promise<ResultSet> {
    const set = emptyResult(sql)
    switch (command.type) {
      case 'select': {
        if (command.count) {
          const { count, stopped, about } = await this.counted(command)
          table(set, [['count', 'bigint', 'number']], [[String(count)]])
          if (stopped) set.notices.push(`Stopped after ${(MOST_MESSAGES * 5).toLocaleString('en')} messages, so there can be more. Add a time or a partition to look at less.`)
          else if (about) set.notices.push('This counts offsets. Messages that Kafka has cleaned up in between are counted too.')
          return set
        }
        const want = Math.min(command.limit ?? Number.MAX_SAFE_INTEGER, maxRows + 1)
        const { found, looked, stopped } = await this.find(command, Math.min(command.offset + want, Number.MAX_SAFE_INTEGER))
        const rows = found.slice(command.offset)
        if (rows.length > maxRows) { rows.length = maxRows; set.truncated = true }
        if (stopped) set.notices.push(`Looked through the ${command.newest ? 'newest' : 'oldest'} ${looked.toLocaleString('en')} messages and stopped there. Add a time or a partition to look elsewhere.`)
        return this.fill(set, rows, command.columns, maxRows === Number.MAX_SAFE_INTEGER)
      }
      case 'insert': set.affected = await this.send(command); return set
      case 'delete': set.affected = Number(await this.remove(command)); return set
      case 'create': {
        const w = new Writer()
        w.list([command], (c) => w.text(c.topic).i32(c.partitions ?? 1).i16(c.copies ?? 1).list([], () => {}).list(c.settings, ([k, v]) => w.text(k).text(v))).i32(30_000).bool(false)
        await this.asController(API.createTopics, w, true)
        return set
      }
      case 'alter': {
        await this.topic(command.topic)
        if (command.partitions !== null) {
          const w = new Writer()
          w.list([command], (c) => w.text(c.topic).i32(c.partitions!).i32(-1)).i32(30_000).bool(false)
          await this.asController(API.createPartitions, w, true)
          return set
        }
        const w = new Writer()
        w.list([command], (c) => w.i8(2).text(c.topic).list(c.settings, ([k, v]) => w.text(k).i8(v === null ? 1 : 0).text(v))).bool(false)
        const r = await (await this.anyone()).ask(API.alterConfigs, w, this.signal)
        r.i32()
        r.list(() => { check(r.i16(), r.text()); r.i8(); r.text() })
        return set
      }
      case 'drop': {
        await this.topic(command.topic)
        const w = new Writer()
        await this.asController(API.deleteTopics, w.list([command.topic], (t) => w.text(t)).i32(30_000), false)
        return set
      }
      case 'drop group': {
        const w = new Writer()
        const r = await (await this.coordinator(command.group)).ask(API.deleteGroups, w.list([command.group], (g) => w.text(g)), this.signal)
        r.i32()
        r.list(() => { r.text(); check(r.i16()) })
        return set
      }
      case 'move group': set.affected = await this.move(command); return set
      case 'show': return this.show(set, command.what, command.name)
    }
  }
  private fill(set: ResultSet, messages: Placed[], columns: string[] | null, whole: boolean): ResultSet {
    const names = columns ?? KAFKA_COLUMNS
    const first = messages.slice(0, 200)
    const json = { key: first.some((m) => m.key) && first.every((m) => !m.key || isJson(text(m.key))), value: first.some((m) => m.value) && first.every((m) => !m.value || isJson(text(m.value))) }
    const known = kafkaColumns(json)
    set.columns = names.map((name): ResultColumn => { const c = known.find((k) => k.name === name); return c ? { name, type: c.type, kind: c.kind } : { name, type: 'text', kind: 'text' } })
    let size = 0
    for (const m of messages) {
      if (size > MAX_RESULT_CHARS) { set.truncated = true; break }
      const parsed = new Map<string, unknown>()
      const cells: Cell[] = names.map((name) => { const v = fieldOf(m, name, parsed); return whole ? v : clip(v) })
      for (const c of cells) size += cellSize(c)
      set.rows.push(cells)
    }
    // Fields that hold numbers in every message are lined up as numbers.
    set.columns.forEach((c, i) => { if (c.name.includes('.') && set.rows.length && set.rows.every((r) => r[i] === null || (typeof r[i] === 'string' && NUMBER.test(r[i]))) && set.rows.some((r) => r[i] !== null)) set.columns[i] = { ...c, type: 'number', kind: 'number' } })
    return set
  }

  private async send(command: Extract<KafkaCommand, { type: 'insert' }>): Promise<number> {
    const { meta, topic } = await this.topic(command.topic)
    const at = (name: string): number => command.columns.indexOf(name)
    const parts = new Map<number, NewMessage[]>()
    const now = Date.now()
    // Messages without a key go together, as the clients of Kafka do it.
    const any = Math.floor(Math.random() * topic.partitions.length)
    for (const row of command.rows) {
      const get = (name: string): string | null => (at(name) < 0 ? null : row[at(name)] ?? null)
      const key = get('key')
      const [time, headers, partition] = [get('time'), get('headers'), get('partition')]
      const ms = time === null ? now : timeOf(time)
      if (Number.isNaN(ms)) throw new DbError(`"${time!.slice(0, 60)}" is not a time. Write it as '2026-01-31 10:00:00'.`)
      let list: NewMessage['headers'] = []
      if (headers !== null) {
        try {
          const all: unknown = JSON.parse(headers)
          if (typeof all !== 'object' || all === null || Array.isArray(all)) throw new Error('no object')
          list = Object.entries(all).map(([k, v]) => [k, v === null ? null : Buffer.from(typeof v === 'string' ? v : JSON.stringify(v))])
        } catch { throw new DbError('Headers are written as JSON, such as {"source": "shop"}.') }
      }
      const bytes = key === null ? null : Buffer.from(key)
      if (partition !== null && !topic.partitions.some((p) => String(p.index) === partition.trim())) throw new DbError(`${command.topic} has no partition ${partition.slice(0, 40)}. It has ${topic.partitions.length}, counted from 0.`)
      const index = partition !== null ? Number(partition) : bytes ? murmur2(bytes) % topic.partitions.length : any
      const value = get('value')
      const own = parts.get(index) ?? []
      own.push({ time: ms, key: bytes, value: value === null ? null : Buffer.from(value), headers: list })
      parts.set(index, own)
    }
    let seen: { meta: Meta; topic: Topic } | null = { meta, topic }
    // A partition that has just moved took nothing, so only its messages are sent again, and none of them twice.
    await this.steady(async () => {
      seen ??= await this.topic(command.topic)
      const { meta: now, topic: { partitions } } = seen
      seen = null
      const open = partitions.filter((p) => parts.has(p.index))
      // Nothing is sent before every partition has a server, so that no message is under way when this is tried again.
      if (open.some((p) => !now.brokers.has(p.leader))) throw kafkaError(5)
      const failed: DbError[] = []
      await this.byLeader(now, open, async (wire, own) => {
        const w = new Writer().text(null).i16(-1).i32(30_000)
        w.list([topic.name], (t) => w.text(t).list(own, (p) => w.i32(p.index).bytes(writeBatch(parts.get(p.index)!))))
        const r = await wire.ask(API.produce, w, this.signal)
        r.list(() => { r.text(); r.list(() => { const index = r.i32(); const code = r.i16(); r.i64(); r.i64(); if (code) failed.push(kafkaError(code)); else parts.delete(index) }) })
      })
      const worst = failed.find((e) => !moved(e)) ?? failed[0]
      if (worst) throw worst
    })
    return command.rows.length
  }
  private async remove({ topic: name, partition, before }: Extract<KafkaCommand, { type: 'delete' }>): Promise<bigint> {
    const { meta, topic } = await this.topic(name)
    const own = topic.partitions.filter((p) => partition === null || p.index === partition)
    if (!own.length) throw new DbError(`${name} has no partition ${partition}.`)
    const first = await this.offsets(meta, name, own, BEFORE)
    let gone = 0n
    await this.byLeader(meta, own, async (wire, mine) => {
      const w = new Writer()
      w.list([name], (t) => w.text(t).list(mine, (p) => w.i32(p.index).i64(before === null ? -1n : BigInt(before)))).i32(30_000)
      const r = await wire.ask(API.deleteRecords, w, this.signal)
      r.i32()
      r.list(() => { r.text(); r.list(() => { const index = r.i32(); const low = r.i64(); check(r.i16()); gone += low - (first.get(index) ?? low) }) })
    })
    return gone
  }
  /** Changes of topics go to the server that leads the cluster. */
  private async asController(api: readonly [number, number], body: Writer, says: boolean): Promise<void> {
    const meta = await this.about()
    this.meta = null
    const r = await (await this.broker(meta, meta.controller)).ask(api, body, this.signal)
    r.i32()
    r.list(() => { r.text(); const code = r.i16(); check(code, says ? r.text() : null) })
    this.meta = null
    // The others hear of it a moment later.
    await new Promise((done) => setTimeout(done, 150))
  }
  private anyone(): Promise<Wire> { const { host, port } = this.options.profile; return this.wire(host, port) }

  /* Groups */

  private async coordinator(group: string): Promise<Wire> {
    const meta = await this.about()
    for (let i = 0; ; i++) {
      const r = await (await this.anyone()).ask(API.findCoordinator, new Writer().text(group), this.signal)
      const code = r.i16()
      if (code === 0) return this.broker(meta, r.i32())
      // The first group of a new cluster makes the server prepare a topic for all of them.
      if (code !== 15 || i > 10) throw kafkaError(code)
      await new Promise((done) => setTimeout(done, 300))
    }
  }
  private async groups(): Promise<string[]> {
    const meta = await this.about()
    const lists = await Promise.all([...meta.brokers.keys()].map(async (id) => {
      const r = await (await this.broker(meta, id)).ask(API.listGroups, new Writer(), this.signal)
      check(r.i16())
      return r.list(() => { const name = r.text()!; const type = r.text(); return type === 'consumer' || type === '' ? name : '' })
    }))
    return [...new Set(lists.flat())].filter(Boolean).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
  }
  private async read(group: string): Promise<{ topic: string; partition: number; offset: bigint }[]> {
    const r = await (await this.coordinator(group)).ask(API.offsetFetch, new Writer().text(group).i32(-1), this.signal)
    const out = r.list(() => { const topic = r.text()!; return r.list(() => { const partition = r.i32(); const offset = r.i64(); r.text(); check(r.i16()); return { topic, partition, offset } }) }).flat().filter((o) => o.offset >= 0n)
    check(r.i16())
    return out
  }
  private async state(group: string): Promise<{ state: string; members: { client: string; host: string }[] }> {
    const w = new Writer()
    const r = await (await this.coordinator(group)).ask(API.describeGroups, w.list([group], (g) => w.text(g)), this.signal)
    const [one] = r.list(() => {
      const code = r.i16()
      r.text()
      const state = r.text() ?? ''
      r.text(); r.text()
      const members = r.list(() => { r.text(); const client = r.text() ?? ''; const host = (r.text() ?? '').replace(/^\//, ''); r.bytes(); r.bytes(); return { client, host } })
      return { code, state, members }
    })
    check(one?.code ?? 0)
    return { state: one?.state ?? '', members: one?.members ?? [] }
  }
  private async move({ group, topic: name, partition, to }: Extract<KafkaCommand, { type: 'move group' }>): Promise<number> {
    const { meta, topic } = await this.topic(name)
    const own = topic.partitions.filter((p) => partition === null || p.index === partition)
    if (!own.length) throw new DbError(`${name} has no partition ${partition}.`)
    const { state } = await this.state(group)
    if (!/^(?:Empty|Dead|)$/.test(state)) throw kafkaError(68)
    const [first, end] = await Promise.all([this.offsets(meta, name, own, BEFORE), this.offsets(meta, name, own, AFTER)])
    const at = to === 'earliest' || to === 'latest' || /^\d+$/.test(to) ? null : await this.offsets(meta, name, own, BigInt(timeOf(to)))
    const goal = (p: number): bigint => {
      const [low, high] = [first.get(p) ?? 0n, end.get(p) ?? 0n]
      const n = to === 'earliest' ? low : to === 'latest' ? high : at ? at.get(p) ?? high : BigInt(to)
      if (n < low || n > high) throw new DbError(`Partition ${p} of ${name} has the offsets ${low} to ${high}.`, { code: 'OFFSET_OUT_OF_RANGE' })
      return n
    }
    const w = new Writer().text(group).i32(-1).text('').i64(-1n)
    w.list([name], (t) => w.text(t).list(own, (p) => w.i32(p.index).i64(goal(p.index)).text('')))
    const r = await (await this.coordinator(group)).ask(API.offsetCommit, w, this.signal)
    r.list(() => { r.text(); r.list(() => { r.i32(); check(r.i16()) }) })
    return own.length
  }

  private async config(topic: string): Promise<{ name: string; value: string | null; own: boolean; secret: boolean }[]> {
    const w = new Writer()
    const r = await (await this.anyone()).ask(API.describeConfigs, w.list([topic], (t) => w.i8(2).text(t).i32(-1)).bool(false), this.signal)
    r.i32()
    return r.list(() => {
      check(r.i16(), r.text())
      r.i8(); r.text()
      return r.list(() => { const name = r.text()!; const value = r.text(); r.bool(); const source = r.i8(); const secret = r.bool(); r.list(() => { r.text(); r.text(); r.i8() }); return { name, value, own: source === 1, secret } })
    }).flat().sort((a, b) => Number(b.own) - Number(a.own) || a.name.localeCompare(b.name))
  }
  private async sizes(meta: Meta, topics: Topic[]): Promise<Map<string, { first: Map<number, bigint | null>; end: Map<number, bigint | null> }>> {
    const out = new Map<string, { first: Map<number, bigint | null>; end: Map<number, bigint | null> }>()
    for (let i = 0; i < topics.length; i += 16) await Promise.all(topics.slice(i, i + 16).map(async (t) => {
      const own = t.partitions.filter((p) => p.leader >= 0)
      const [first, end] = await Promise.all([this.offsets(meta, t.name, own, BEFORE), this.offsets(meta, t.name, own, AFTER)])
      out.set(t.name, { first, end })
    }))
    return out
  }

  private async show(set: ResultSet, what: string, name: string | null): Promise<ResultSet> {
    const n = 'number' as const
    const t = 'text' as const
    if (what === 'brokers') {
      const meta = await this.about()
      return table(set, [['id', 'integer', n], ['host', 'text', t], ['port', 'integer', n], ['controller', 'boolean', 'boolean']], [...meta.brokers].map(([id, b]) => [String(id), b.host, String(b.port), String(id === meta.controller)]))
    }
    if (what === 'topics') {
      const meta = await this.about()
      const sizes = await this.sizes(meta, meta.topics.slice(0, 500)).catch(() => new Map<string, never>())
      return table(set, [['topic', 'text', t], ['partitions', 'integer', n], ['copies', 'integer', n], ['messages', 'bigint', n], ['internal', 'boolean', 'boolean']], meta.topics.map((x) => [x.name, String(x.partitions.length), String(x.partitions[0]?.copies.length ?? 0), sum(sizes.get(x.name)), String(x.internal)]).sort((a, b) => a[0]!.localeCompare(b[0]!)))
    }
    if (what === 'config') return table(set, [['setting', 'text', t], ['value', 'text', t], ['set here', 'boolean', 'boolean']], (await this.topic(name!), await this.config(name!)).map((c) => [c.name, c.secret ? '***' : c.value, String(c.own)]))
    if (what === 'partitions') {
      const { meta, topic } = await this.topic(name!)
      const { first, end } = (await this.sizes(meta, [topic])).get(name!)!
      return table(set, [['partition', 'integer', n], ['first offset', 'bigint', n], ['next offset', 'bigint', n], ['messages', 'bigint', n], ['leader', 'integer', n], ['copies', 'text', t], ['in step', 'text', t]], topic.partitions.map((p) => {
        const [a, b] = [first.get(p.index) ?? 0n, end.get(p.index) ?? 0n]
        return [String(p.index), String(a), String(b), String(b - a), String(p.leader), p.copies.join(', '), p.inStep.join(', ')]
      }))
    }
    const groups = what === 'group' ? [name!] : await this.groups()
    const details = await Promise.all(groups.slice(0, 500).map(async (group) => ({ group, ...(await this.state(group)), read: await this.read(group) })))
    if (what === 'group' && /^(?:Dead|)$/.test(details[0]!.state) && !details[0]!.read.length) throw kafkaError(69)
    const meta = await this.about()
    const only = what === 'groups' ? name : null
    if (only) await this.topic(only)
    const sizes = await this.sizes(meta, meta.topics.filter((x) => details.some((d) => d.read.some((o) => o.topic === x.name && (!only || only === x.name)))))
    const behind = (o: { topic: string; partition: number; offset: bigint }): bigint | null => { const end = sizes.get(o.topic)?.end.get(o.partition); return end === null || end === undefined ? null : end > o.offset ? end - o.offset : 0n }
    if (what === 'groups' && !only) return table(set, [['group', 'text', t], ['state', 'text', t], ['members', 'integer', n], ['topics', 'text', t], ['behind', 'bigint', n]], details.map((d) => [d.group, d.state, String(d.members.length), [...new Set(d.read.map((o) => o.topic))].sort().join(', '), String(d.read.reduce((x, o) => x + (behind(o) ?? 0n), 0n))]))
    if (what === 'group') for (const m of details[0]!.members) set.notices.push(`${m.client} reads from ${m.host}`)
    return table(set, [...(only ? [['group', 'text', t] as const] : [['topic', 'text', t] as const]), ['partition', 'integer', n], ['read up to', 'bigint', n], ['next offset', 'bigint', n], ['behind', 'bigint', n], ['state', 'text', t]],
      details.flatMap((d) => d.read.filter((o) => !only || o.topic === only).sort((a, b) => a.topic.localeCompare(b.topic) || a.partition - b.partition).map((o) => [only ? d.group : o.topic, String(o.partition), String(o.offset), sizes.get(o.topic)?.end.get(o.partition)?.toString() ?? null, behind(o)?.toString() ?? null, d.state])))
  }

  /* What the app asks */

  async stream(sql: string, sink: StreamSink, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const abort = (): void => { void this.cancel() }
    signal.addEventListener('abort', abort, { once: true })
    try {
      const command = this.parse(sql)
      if (command.type === 'select' && !command.count && command.limit === null && !command.offset) {
        return await this.within(async () => {
          // All of it goes partition by partition, so that nothing has to be held.
          const { meta, topic } = await this.topic(command.topic)
          const { all } = await this.ranges(meta, topic, command.where)
          const test = command.where ? testOf(command.where) : null
          let columns: ResultColumn[] | null = null
          for (const range of all) for await (const piece of this.pieces(meta, topic.name, range)) {
            signal.throwIfAborted()
            const part = this.fill(emptyResult(sql), test ? piece.messages.filter((m) => test(m, new Map())) : piece.messages, command.columns, true)
            if (!columns) { columns = part.columns; await sink.columns(columns) }
            if (part.rows.length) await sink.rows(part.rows)
          }
          if (!columns) await sink.columns(this.fill(emptyResult(sql), [], command.columns, true).columns)
        })
      }
      const [set] = await this.execute(sql, { maxRows: Number.MAX_SAFE_INTEGER })
      signal.throwIfAborted()
      if (!set?.columns.length) throw new DbError('Only SELECT and SHOW give something that can be exported.')
      await sink.columns(set.columns)
      if (set.rows.length) await sink.rows(set.rows)
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally { signal.removeEventListener('abort', abort) }
  }

  /** Tells each new message of these topics, from now on. */
  async listen(channels: string[], ready: () => void, heard: (channel: string, text: string) => void): Promise<never> {
    // A name with a wildcard stands for every topic like it.
    const [many, one] = [channels.filter((c) => c.includes('*')), channels.filter((c) => !c.includes('*'))]
    if (one.length) await this.about(one)
    this.meta = null
    const meta = await this.about()
    const like = many.map((c) => new RegExp(`^${c.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`))
    const topics = meta.topics.filter((t) => one.includes(t.name) || (!t.internal && like.some((l) => l.test(t.name)))).slice(0, 200)
    if (!topics.length) throw new DbError('There is no topic like that yet.', { code: 'NOT_FOUND' })
    const next = new Map<string, Map<number, bigint | null>>()
    for (const t of topics) next.set(t.name, await this.offsets(meta, t.name, t.partitions, AFTER))
    ready()
    const leaders = Map.groupBy(topics.flatMap((t) => t.partitions.map((p) => ({ topic: t.name, index: p.index, leader: p.leader }))), (p) => p.leader)
    const follow = async (leader: number, own: { topic: string; index: number }[]): Promise<never> => {
      // Waiting holds up a connection, so this has one of its own.
      const wire = await this.broker(meta, leader, 'listen')
      for (;;) for (const got of await this.fetch(wire, own.map((p) => ({ ...p, from: next.get(p.topic)!.get(p.index) ?? 0n })), 1000, undefined)) {
        const from = next.get(got.topic)!
        for (const m of got.messages) if (m.offset >= (from.get(got.index) ?? 0n)) heard(got.topic, `${m.key ? `${text(m.key)}: ` : ''}${text(m.value) ?? 'NULL'}`)
        if (got.next !== null) from.set(got.index, got.next)
      }
    }
    try { return await Promise.race([...leaders].map(([leader, own]) => follow(leader, own))) } catch (error) {
      throw error instanceof DbError ? error : new DbError('The server closed the connection.', { code: 'CONNECTION_LOST' })
    }
  }

  async cancel(): Promise<void> { this.running?.abort(new DbError('Cancelled.', { code: 'CANCELLED' })) }
  async useDatabase(): Promise<void> { /* There is only the cluster. */ }
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.cancel()
    for (const wire of this.wires.values()) wire.then((w) => w.close(), () => {})
    this.wires.clear()
  }

  async serverInfo(): Promise<ServerInfo> {
    await this.about()
    return { version: '', flavor: 'Kafka', encrypted: this.encrypted, database: 'cluster', databases: ['cluster'], schemas: ['cluster'], atomic: false }
  }
  async listObjects(): Promise<DbObject[]> {
    this.meta = null
    const meta = await this.about()
    const topics = meta.topics.filter((t) => !t.internal).sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
    const sizes = await this.sizes(meta, topics.slice(0, 500)).catch(() => new Map<string, never>())
    return topics.map((t): DbObject => { const n = sum(sizes.get(t.name)); return { name: t.name, kind: 'table', rowEstimate: n === null ? null : Number(n), sizeBytes: null } })
  }
  async describeTable(schema: string, name: string): Promise<TableDetail> {
    const { found } = await this.find({ type: 'select', topic: name, columns: null, count: false, where: null, newest: true, sorted: false, limit: null, offset: 0 }, SAMPLE)
    const columns = kafkaColumns({ key: found.some((m) => m.key) && found.every((m) => !m.key || isJson(text(m.key))), value: found.some((m) => m.value) && found.every((m) => !m.value || isJson(text(m.value))) })
    return { schema, name, kind: 'table', columns, foreignKeys: [], referencedBy: [], rowKey: [], indexes: [] }
  }
  async columnNames(): Promise<Record<string, string[]>> { return Object.fromEntries((await this.about()).topics.filter((t) => !t.internal).map((t) => [t.name, KAFKA_COLUMNS])) }
  diagram(): Promise<Diagram> { return Promise.reject(new DbError('Topics have no keys to each other, so there is nothing to draw.')) }
  async definition(_schema: string, { name }: { name: string }): Promise<string> {
    const { topic } = await this.topic(name)
    const own = (await this.config(name)).filter((c) => c.own && c.value !== null && !c.secret)
    return `CREATE TOPIC ${quoteTopic(name)} PARTITIONS ${topic.partitions.length} REPLICATION ${topic.partitions[0]?.copies.length ?? 1}${own.length ? `\nWITH (${own.map((c) => `${c.name} = '${c.value!.replaceAll("'", "''")}'`).join(', ')})` : ''}`
  }
  processes(): Promise<ServerProcess[]> { return Promise.reject(new DbError('Kafka does not say what it is doing. SHOW GROUPS lists who reads, and how far behind they are.')) }
  stopProcess(): Promise<void> { return Promise.reject(new DbError('Kafka cannot stop a reader from here.')) }
}

const sum = (sizes: { first: Map<number, bigint | null>; end: Map<number, bigint | null> } | undefined): string | null => (sizes ? String([...sizes.end].reduce((n, [p, end]) => n + ((end ?? 0n) - (sizes.first.get(p) ?? 0n)), 0n)) : null)
function table(set: ResultSet, columns: readonly (readonly [string, string, ResultColumn['kind']])[], rows: (string | null)[][]): ResultSet {
  set.columns = columns.map(([name, type, kind]) => ({ name, type, kind }))
  set.rows = rows
  return set
}
