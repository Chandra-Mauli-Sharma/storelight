/** How Kafka is spoken to: its requests, the batches that messages are kept in, and signing in. */
import { createHash, createHmac, pbkdf2, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Duplex } from 'node:stream'
import { promisify } from 'node:util'
import * as zlib from 'node:zlib'
import { DbError } from './errors'

export class Writer {
  private parts: Buffer[] = []
  private put(size: number, write: (b: Buffer) => void): this { const b = Buffer.allocUnsafe(size); write(b); this.parts.push(b); return this }
  i8(v: number): this { return this.put(1, (b) => b.writeInt8(v)) }
  i16(v: number): this { return this.put(2, (b) => b.writeInt16BE(v)) }
  i32(v: number): this { return this.put(4, (b) => b.writeInt32BE(v)) }
  u32(v: number): this { return this.put(4, (b) => b.writeUInt32BE(v)) }
  i64(v: bigint): this { return this.put(8, (b) => b.writeBigInt64BE(v)) }
  bool(v: boolean): this { return this.i8(v ? 1 : 0) }
  raw(b: Buffer): this { this.parts.push(b); return this }
  text(v: string | null): this { if (v === null) return this.i16(-1); const b = Buffer.from(v); return this.i16(b.length).raw(b) }
  bytes(v: Buffer | null): this { return v === null ? this.i32(-1) : this.i32(v.length).raw(v) }
  list<T>(all: readonly T[] | null, one: (v: T) => void): this { this.i32(all ? all.length : -1); all?.forEach(one); return this }
  /** Numbers in batches are as short as they can be. */
  varint(v: number | bigint): this {
    let n = BigInt.asUintN(64, (BigInt(v) << 1n) ^ (BigInt(v) >> 63n))
    const out: number[] = []
    while (n > 127n) { out.push(Number(n & 127n) | 128); n >>= 7n }
    out.push(Number(n))
    return this.raw(Buffer.from(out))
  }
  varbytes(v: Buffer | null): this { return v === null ? this.varint(-1) : this.varint(v.length).raw(v) }
  done(): Buffer { return Buffer.concat(this.parts) }
}

export class Reader {
  at = 0
  constructor(readonly buffer: Buffer) {}
  get left(): number { return this.buffer.length - this.at }
  i8(): number { const v = this.buffer.readInt8(this.at); this.at += 1; return v }
  i16(): number { const v = this.buffer.readInt16BE(this.at); this.at += 2; return v }
  i32(): number { const v = this.buffer.readInt32BE(this.at); this.at += 4; return v }
  u32(): number { const v = this.buffer.readUInt32BE(this.at); this.at += 4; return v }
  i64(): bigint { const v = this.buffer.readBigInt64BE(this.at); this.at += 8; return v }
  bool(): boolean { return this.i8() !== 0 }
  take(size: number): Buffer {
    if (size < 0 || size > this.left) throw new RangeError('The answer of the server ends too early.')
    const v = this.buffer.subarray(this.at, this.at + size)
    this.at += size
    return v
  }
  text(): string | null { const n = this.i16(); return n < 0 ? null : this.take(n).toString('utf8') }
  bytes(): Buffer | null { const n = this.i32(); return n < 0 ? null : this.take(n) }
  list<T>(one: () => T): T[] { const n = this.i32(); const out: T[] = []; for (let i = 0; i < n; i++) out.push(one()); return out }
  varint(): bigint {
    let n = 0n
    for (let shift = 0n; ; shift += 7n) {
      const b = this.buffer.readUInt8(this.at++)
      n |= BigInt(b & 127) << shift
      if (b < 128) break
      if (shift > 63n) throw new RangeError('A number in a message is too long.')
    }
    return (n >> 1n) ^ -(n & 1n)
  }
  varbytes(): Buffer | null { const n = Number(this.varint()); return n < 0 ? null : this.take(n) }
}

/* Errors */

const ERRORS: Record<number, [string, string]> = {
  1: ['OFFSET_OUT_OF_RANGE', 'This offset is not in the topic any more, or not yet.'], 2: ['CORRUPT', 'A message was damaged on the way.'], 3: ['NOT_FOUND', 'This topic or partition does not exist.'],
  5: ['LEADER_NOT_AVAILABLE', 'No server leads this partition at the moment. Try again soon.'], 6: ['NOT_LEADER', 'Another server leads this partition now. Try again.'], 7: ['TIMEOUT', 'The servers of the cluster took too long.'],
  10: ['TOO_LARGE', 'This message is larger than the topic allows.'], 14: ['LOADING', 'The server is still loading its groups. Try again soon.'], 15: ['NO_COORDINATOR', 'No server looks after this group at the moment. Try again soon.'], 16: ['NOT_COORDINATOR', 'Another server looks after this group now. Try again.'],
  17: ['INVALID_TOPIC', 'This is not a name for a topic. Letters, digits, dots, underscores and hyphens are fine, up to 249 of them.'], 19: ['NOT_ENOUGH_REPLICAS', 'Too few copies of the partition are in step, so the server takes no messages.'], 20: ['NOT_ENOUGH_REPLICAS', 'Too few copies of the partition took the message.'],
  25: ['UNKNOWN_MEMBER', 'Someone reads with this group at the moment, so its offsets cannot be changed.'], 22: ['ILLEGAL_GENERATION', 'Someone reads with this group at the moment, so its offsets cannot be changed.'], 24: ['INVALID_GROUP', 'This is not a name for a group.'],
  29: ['FORBIDDEN', 'This user may not do that with this topic.'], 30: ['FORBIDDEN', 'This user may not use this group.'], 31: ['FORBIDDEN', 'This user may not do that with the cluster.'], 35: ['UNSUPPORTED_VERSION', 'This version of Kafka does not offer that.'],
  36: ['conflict', 'There is already a topic with this name.'], 37: ['INVALID', 'A topic can only get more partitions, and never fewer.'], 38: ['INVALID', 'There are fewer servers than copies asked for.'], 40: ['INVALID', 'The server does not take this setting.'], 41: ['NOT_CONTROLLER', 'Another server leads the cluster now. Try again.'],
  42: ['INVALID', 'The server did not take this request.'], 44: ['INVALID', 'A rule of this cluster does not allow that.'], 58: ['AUTHENTICATION_FAILED', 'Kafka did not accept this user and password.'], 68: ['IN_USE', 'Someone reads with this group at the moment. Stop them first.'], 69: ['NOT_FOUND', 'There is no group with this name.'],
  73: ['FORBIDDEN', 'This cluster does not allow topics to be deleted.'], 87: ['INVALID', 'The topic does not take this message. One that keeps only the latest message of each key needs a key.'],
}
export function kafkaError(code: number, more?: string | null): DbError {
  const [name, text] = ERRORS[code] ?? [`KAFKA_${code}`, `Kafka answered with error ${code}.`]
  return new DbError(more && more !== text ? `${text} ${more}` : text, { code: name })
}
export const check = (code: number, more?: string | null): void => { if (code !== 0) throw kafkaError(code, more) }

/* Connections */

/** The versions that are spoken here. Kafka 0.11 and everything after it knows them, also 4 and later. */
export const API = {
  produce: [0, 3], fetch: [1, 4], listOffsets: [2, 1], metadata: [3, 4], offsetCommit: [8, 2], offsetFetch: [9, 2], findCoordinator: [10, 0], describeGroups: [15, 0], listGroups: [16, 0], saslHandshake: [17, 1], apiVersions: [18, 0],
  createTopics: [19, 2], deleteTopics: [20, 1], deleteRecords: [21, 0], describeConfigs: [32, 1], saslAuthenticate: [36, 0], createPartitions: [37, 0], deleteGroups: [42, 0], alterConfigs: [44, 0],
} as const
/** An answer larger than this is not one of Kafka. */
const LARGEST = 256 * 1024 * 1024

/** One connection to one server of the cluster. */
export class Wire {
  private readonly waiting = new Map<number, { resolve: (r: Reader) => void; reject: (e: Error) => void }>()
  private next = 1
  private held: Buffer[] = []
  private size = 0
  private ended: Error | null = null

  constructor(private readonly socket: Duplex) {
    socket.on('data', (d: Buffer) => { this.held.push(d); this.size += d.length; try { this.take() } catch (e) { this.fail(e as Error) } })
    socket.on('error', (e) => this.fail(e))
    socket.on('close', () => this.fail(Object.assign(new Error('The server closed the connection.'), { code: 'ECONNRESET' })))
  }
  get alive(): boolean { return this.ended === null }

  private take(): void {
    while (this.size >= 4) {
      if (this.held[0]!.length < 4) this.held = [Buffer.concat(this.held)]
      const size = this.held[0]!.readInt32BE(0)
      if (size < 4 || size > LARGEST) throw new DbError('This is not Kafka, or it only takes encrypted connections at this port.', { code: 'NOT_KAFKA' })
      if (this.size < size + 4) return
      const all = this.held.length === 1 ? this.held[0]! : Buffer.concat(this.held)
      this.held = all.length > size + 4 ? [all.subarray(size + 4)] : []
      this.size -= size + 4
      const reader = new Reader(all.subarray(4, size + 4))
      const id = reader.i32()
      const waiter = this.waiting.get(id)
      this.waiting.delete(id)
      waiter?.resolve(reader)
    }
  }
  private fail(error: Error): void {
    if (this.ended) return
    this.ended = error
    for (const { reject } of this.waiting.values()) reject(error)
    this.waiting.clear()
    this.socket.destroy()
  }
  ask([key, version]: readonly [number, number], body: Writer, signal?: AbortSignal): Promise<Reader> {
    if (this.ended) return Promise.reject(this.ended)
    signal?.throwIfAborted()
    const id = this.next++
    const message = new Writer().i16(key).i16(version).i32(id).text('storelight').raw(body.done()).done()
    return new Promise((resolve, reject) => {
      const stop = (): void => { this.waiting.delete(id); reject(signal!.reason as Error) }
      const over = (): void => signal?.removeEventListener('abort', stop)
      signal?.addEventListener('abort', stop, { once: true })
      this.waiting.set(id, { resolve: (r) => { over(); resolve(r) }, reject: (e) => { over(); reject(e) } })
      this.socket.write(new Writer().i32(message.length).raw(message).done())
    })
  }
  close(): void { this.fail(new DbError('This connection is closed.', { code: 'CLOSED' })) }
}

const derive = promisify(pbkdf2)
const MECHANISMS = ['SCRAM-SHA-512', 'SCRAM-SHA-256', 'PLAIN']
/** Asks for a way to sign in. Ends with the ways of the server when it does not know this one. */
export async function handshake(wire: Wire, mechanism: string): Promise<string[] | null> {
  const r = await wire.ask(API.saslHandshake, new Writer().text(mechanism))
  const code = r.i16()
  if (code === 0) return null
  if (code !== 33) throw code === 34 ? new DbError('This port of the server takes no user and password. Leave both empty.', { code: 'NO_SIGN_IN' }) : kafkaError(code)
  return r.list(() => r.text() ?? '')
}
/** The ways to sign in that both know, the safest first. */
export function mechanisms(offered: string[]): string[] {
  const both = MECHANISMS.filter((m) => offered.includes(m))
  if (!both.length) throw new DbError(`This server signs in with ${offered.join(' or ') || 'nothing'}, which Storelight does not know. It knows PLAIN, SCRAM-SHA-256 and SCRAM-SHA-512.`, { code: 'NOT_SUPPORTED' })
  return both
}
export async function signIn(wire: Wire, mechanism: string, user: string, password: string): Promise<void> {
  const say = async (text: string): Promise<string> => {
    const r = await wire.ask(API.saslAuthenticate, new Writer().bytes(Buffer.from(text)))
    const code = r.i16()
    const why = r.text()
    if (code !== 0) throw kafkaError(code, code === 58 ? null : why)
    return (r.bytes() ?? Buffer.alloc(0)).toString('utf8')
  }
  if (mechanism === 'PLAIN') return void await say(`\0${user}\0${password}`)
  const hash = mechanism === 'SCRAM-SHA-512' ? 'sha512' : 'sha256'
  const hmac = (key: Buffer, text: string): Buffer => createHmac(hash, key).update(text).digest()
  const own = randomBytes(24).toString('base64')
  const first = `n=${user.replaceAll('=', '=3D').replaceAll(',', '=2C')},r=${own}`
  const answer = await say(`n,,${first}`)
  const part = (from: string, name: string): string => new RegExp(`(?:^|,)${name}=([^,]*)`).exec(from)?.[1] ?? ''
  const [nonce, salt, rounds] = [part(answer, 'r'), part(answer, 's'), Number(part(answer, 'i'))]
  if (!nonce.startsWith(own) || nonce === own || !(rounds >= 4096 && rounds <= 1_000_000)) throw new DbError('The server did not answer the sign-in as it should.', { code: 'AUTHENTICATION_FAILED' })
  const salted = await derive(password.normalize('NFKC'), Buffer.from(salt, 'base64'), rounds, hash === 'sha512' ? 64 : 32, hash)
  const last = `c=biws,r=${nonce}`
  const all = `${first},${answer},${last}`
  const client = hmac(salted, 'Client Key')
  const signature = hmac(createHash(hash).update(client).digest(), all)
  const end = await say(`${last},p=${Buffer.from(client.map((b, i) => b ^ signature[i]!)).toString('base64')}`)
  const proof = Buffer.from(part(end, 'v'), 'base64')
  const wanted = hmac(hmac(salted, 'Server Key'), all)
  // A server that does not know the password either is not the one that was meant.
  if (proof.length !== wanted.length || !timingSafeEqual(proof, wanted)) throw new DbError('The server could not show that it knows this password.', { code: 'AUTHENTICATION_FAILED' })
}

/* Batches of messages */

export interface Message { offset: bigint; time: number; key: Buffer | null; value: Buffer | null; headers: [string, Buffer | null][] }

const TABLE = Uint32Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1; return c >>> 0 })
export function crc32c(b: Buffer): number { let c = 0xffffffff; for (const byte of b) c = TABLE[(c ^ byte) & 255]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }

const tooLarge = (): never => { throw new RangeError('A batch of messages is larger than it may be.') }
export function snappy(b: Buffer): Buffer {
  // As the Java library writes it: pieces with their length before them.
  if (b.length > 16 && b.subarray(0, 8).equals(Buffer.from([0x82, 0x53, 0x4e, 0x41, 0x50, 0x50, 0x59, 0]))) {
    const parts: Buffer[] = []
    for (let at = 16; at < b.length;) { const n = b.readInt32BE(at); parts.push(snappy(b.subarray(at + 4, at + 4 + n))); at += 4 + n }
    return Buffer.concat(parts)
  }
  let at = 0
  let size = 0
  for (let shift = 0; ; shift += 7) { const x = b[at++]!; size += (x & 127) * 2 ** shift; if (x < 128) break }
  if (size > LARGEST) tooLarge()
  const out = Buffer.allocUnsafe(size)
  let to = 0
  while (at < b.length) {
    const tag = b[at++]!
    const kind = tag & 3
    let length: number
    if (kind === 0) {
      length = tag >> 2
      if (length >= 60) { const n = length - 59; length = b.readUIntLE(at, n); at += n }
      length++
      b.copy(out, to, at, at + length)
      at += length
      to += length
      continue
    }
    let back: number
    if (kind === 1) { length = ((tag >> 2) & 7) + 4; back = ((tag >> 5) << 8) | b[at++]! } else { length = (tag >> 2) + 1; back = b.readUIntLE(at, kind === 2 ? 2 : 4); at += kind === 2 ? 2 : 4 }
    if (!back || back > to || to + length > size) throw new RangeError('A batch of messages is damaged.')
    for (let i = 0; i < length; i++, to++) out[to] = out[to - back]!
  }
  return out.subarray(0, to)
}
export function lz4(b: Buffer): Buffer {
  if (b.readUInt32LE(0) !== 0x184d2204) throw new RangeError('A batch of messages is damaged.')
  const flags = b[4]!
  let at = 6 + (flags & 8 ? 8 : 0) + (flags & 1 ? 4 : 0) + 1
  let out = Buffer.allocUnsafe(Math.max(b.length * 4, 65_536))
  let to = 0
  const room = (n: number): void => {
    if (to + n <= out.length) return
    if (to + n > LARGEST) tooLarge()
    const more = Buffer.allocUnsafe(Math.max(out.length * 2, to + n))
    out.copy(more, 0, 0, to)
    out = more
  }
  for (;;) {
    const word = b.readUInt32LE(at)
    at += 4
    if (word === 0) break
    const size = word & 0x7fffffff
    const end = at + size
    if (word >>> 31) { room(size); b.copy(out, to, at, end); to += size } else while (at < end) {
      const token = b[at++]!
      const long = (n: number): number => { if (n < 15) return n; for (;;) { const x = b[at++]!; n += x; if (x !== 255) return n } }
      const plain = long(token >> 4)
      room(plain)
      b.copy(out, to, at, at + plain)
      at += plain
      to += plain
      if (at >= end) break
      const back = b.readUInt16LE(at)
      at += 2
      const length = long(token & 15) + 4
      if (!back || back > to) throw new RangeError('A batch of messages is damaged.')
      room(length)
      for (let i = 0; i < length; i++, to++) out[to] = out[to - back]!
    }
    at = end + (flags & 16 ? 4 : 0)
  }
  return out.subarray(0, to)
}
function opened(b: Buffer, how: number): Buffer {
  switch (how) {
    case 0: return b
    case 1: return zlib.gunzipSync(b, { maxOutputLength: LARGEST })
    case 2: return snappy(b)
    case 3: return lz4(b)
    // Node.js knows it since 22.15.
    case 4: if (!('zstdDecompressSync' in zlib)) throw new DbError('These messages are compressed with zstd, which needs Node.js 22.15 or newer.', { code: 'NOT_SUPPORTED' }); return zlib.zstdDecompressSync(b, { maxOutputLength: LARGEST })
    default: throw new DbError(`These messages are compressed in a way (${how}) that Storelight does not know.`)
  }
}

export interface Aborted { producer: bigint; first: bigint }
/**
 * The messages in what a partition gave. `next` is where to go on, also when nothing in it was a message.
 * Those of a transaction that was taken back are left out.
 */
export function readBatches(records: Buffer, aborted: Aborted[] = []): { messages: Message[]; next: bigint | null } {
  const messages: Message[] = []
  const pending = [...aborted].sort((a, b) => (a.first < b.first ? -1 : 1))
  const off = new Set<bigint>()
  let next: bigint | null = null
  let at = 0
  // The last batch is often cut off, and comes whole with the next request.
  while (records.length - at >= 61) {
    const size = records.readInt32BE(at + 8)
    if (records.length - at - 12 < size) break
    const batch = new Reader(records.subarray(at, at + 12 + size))
    at += 12 + size
    const base = batch.i64()
    batch.i32()
    batch.i32()
    if (batch.i8() !== 2) throw new DbError('These messages were written by a version of Kafka before 0.11, which Storelight cannot read.', { code: 'NOT_SUPPORTED' })
    batch.i32()
    const attributes = batch.i16()
    const lastDelta = batch.i32()
    const start = batch.i64()
    const latest = batch.i64()
    const producer = batch.i64()
    batch.i16()
    batch.i32()
    const count = batch.i32()
    next = base + BigInt(lastDelta) + 1n
    while (pending[0] && pending[0].first < next) off.add(pending.shift()!.producer)
    if (attributes & 32) {
      // Says that a transaction ended. 0 means that it was taken back.
      const mark = new Reader(batch.take(batch.left))
      mark.varint(); mark.i8(); mark.varint(); mark.varint()
      const key = mark.varbytes()
      if (key && key.length >= 4 && key.readInt16BE(2) === 0) off.delete(producer)
      continue
    }
    if (attributes & 16 && off.has(producer)) continue
    const body = new Reader(opened(batch.take(batch.left), attributes & 7))
    for (let i = 0; i < count; i++) {
      body.varint()
      body.i8()
      const time = Number(start + body.varint())
      const offset = base + body.varint()
      const key = body.varbytes()
      const value = body.varbytes()
      const headers: Message['headers'] = []
      for (let n = Number(body.varint()); n > 0; n--) headers.push([body.varbytes()?.toString('utf8') ?? '', body.varbytes()])
      // The server can put its own time on a batch, in place of the ones of the senders.
      messages.push({ offset, time: attributes & 8 ? Number(latest) : time, key, value, headers })
    }
  }
  return { messages, next }
}

export type NewMessage = Omit<Message, 'offset'>
export function writeBatch(messages: NewMessage[]): Buffer {
  const start = Math.min(...messages.map((m) => m.time))
  const latest = Math.max(...messages.map((m) => m.time))
  const body = new Writer().i16(0).i32(messages.length - 1).i64(BigInt(start)).i64(BigInt(latest)).i64(-1n).i16(-1).i32(-1).i32(messages.length)
  messages.forEach((m, i) => {
    const one = new Writer().i8(0).varint(m.time - start).varint(i).varbytes(m.key).varbytes(m.value).varint(m.headers.length)
    for (const [name, value] of m.headers) one.varbytes(Buffer.from(name)).varbytes(value)
    const bytes = one.done()
    body.varint(bytes.length).raw(bytes)
  })
  const rest = body.done()
  const tail = new Writer().i32(-1).i8(2).u32(crc32c(rest)).raw(rest).done()
  return new Writer().i64(0n).i32(tail.length).raw(tail).done()
}
/** Where the Java clients put a key, so that a message sent from here lands beside the others with its key. */
export function murmur2(b: Buffer): number {
  const m = 0x5bd1e995
  let h = (0x9747b28c ^ b.length) | 0
  let i = 0
  for (; i + 4 <= b.length; i += 4) { let k = Math.imul(b.readInt32LE(i), m); k ^= k >>> 24; h = Math.imul(h, m) ^ Math.imul(k, m) }
  const rest = b.length - i
  if (rest === 3) h ^= b[i + 2]! << 16
  if (rest >= 2) h ^= b[i + 1]! << 8
  if (rest >= 1) h = Math.imul(h ^ b[i]!, m)
  h = Math.imul(h ^ (h >>> 13), m)
  return (h ^ (h >>> 15)) & 0x7fffffff
}
