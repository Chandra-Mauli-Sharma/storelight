/**
 * Writes an Apache Parquet file. Every value of a column has one type there, which is only known once all of them were
 * seen. So the rows wait in a file of their own when they are many, and are written when the last one is in.
 */
import { open, rm, type FileHandle } from 'node:fs/promises'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { uniqueNames } from '../shared/export'
import { bytesOf } from '../shared/picture'
import { isClipped, type Cell, type ColumnKind, type ResultColumn } from '../shared/types'

const GROUP_ROWS = 100_000
const GROUP_CHARS = 32_000_000
const MARK = Buffer.from('PAR1')

export type ParquetType =
  | { is: 'boolean' | 'int64' | 'double' | 'date' | 'text' | 'json' | 'bytes' }
  | { is: 'decimal'; precision: number; scale: number }
  | { is: 'timestamp'; unit: 'micros' | 'nanos'; utc: boolean }

const WHOLE = /^-?\d{1,19}$/
const PLAIN = /^(-?)(\d+)(?:\.(\d+))?$/
const FLOAT = /^(?:-?\d+(?:\.\d*)?(?:e[+-]?\d+)?|[+-]?inf(?:inity)?|nan)$/i
const DAY = /^(\d{4})-(\d\d)-(\d\d)$/
const MOMENT = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,9}))?)?(?:\s*(Z|[+-]\d\d(?::?\d\d)?(?::\d\d)?))?$/i
const LARGEST = 2n ** 63n

/** Days since 1970, or null for a day that no calendar has. */
function dayOf(y: string, m: string, d: string): number | null {
  const at = new Date(0)
  at.setUTCFullYear(Number(y), Number(m) - 1, Number(d))
  return at.getUTCFullYear() === Number(y) && at.getUTCMonth() === Number(m) - 1 && at.getUTCDate() === Number(d) ? at.getTime() / 86_400_000 : null
}
/** A moment in nanoseconds since 1970. */
function momentOf(text: string): { nanos: bigint; zone: boolean; fine: boolean } | null {
  const m = MOMENT.exec(text)
  const day = m && dayOf(m[1]!, m[2]!, m[3]!)
  if (!m || day === null || Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6] ?? 0) > 59) return null
  const zone = m[8]
  const [, sign, h = '0', min = '0', s = '0'] = zone && zone.toUpperCase() !== 'Z' ? /^([+-])(\d\d):?(\d\d)?:?(\d\d)?$/.exec(zone)! : []
  const away = (Number(h) * 3600 + Number(min) * 60 + Number(s)) * (sign === '-' ? -1 : 1)
  const fraction = (m[7] ?? '').padEnd(9, '0')
  const seconds = day! * 86_400 + Number(m[4]) * 3600 + Number(m[5]) * 60 + Number(m[6] ?? 0) - away
  return { nanos: BigInt(seconds) * 1_000_000_000n + BigInt(fraction || 0), zone: zone !== undefined, fine: !fraction.endsWith('000') }
}

/** What the values of a column have in common. */
class Seen {
  any = false
  whole = true
  plain = true
  float = true
  digits = 0
  scale = 0
  day = true
  moment = true
  zones = 0
  bare = 0
  fine = false
  /** Between the years that fit when nanoseconds are counted. */
  near = true
  bool = true
  bytes = true
  json = true
  constructor(private readonly kind: ColumnKind) {}

  add(value: string): void {
    this.any = true
    if (this.kind === 'number') {
      if (this.whole && !(WHOLE.test(value) && (value.length < 19 || (BigInt(value) < LARGEST && BigInt(value) >= -LARGEST)))) this.whole = false
      if (this.plain) {
        const m = PLAIN.exec(value)
        if (m) { this.digits = Math.max(this.digits, m[2]!.replace(/^0+/, '').length); this.scale = Math.max(this.scale, m[3]?.length ?? 0) } else this.plain = false
      }
      if (this.float && !FLOAT.test(value)) this.float = false
    } else if (this.kind === 'temporal') {
      if (this.day) { const m = DAY.exec(value); if (!m || dayOf(m[1]!, m[2]!, m[3]!) === null) this.day = false }
      if (this.moment) {
        const m = momentOf(value)
        if (!m) this.moment = false
        else {
          if (m.zone) this.zones++
          else this.bare++
          if (m.fine) this.fine = true
          if (m.nanos >= LARGEST || m.nanos < -LARGEST) this.near = false
        }
      }
    } else if (this.kind === 'boolean') { if (value !== 'true' && value !== 'false') this.bool = false } else if (this.kind === 'binary') { if (this.bytes && value !== '' && !bytesOf(value, 1)) this.bytes = false } else if (this.kind === 'json' && this.json) try { JSON.parse(value) } catch { this.json = false }
  }

  /** The declared type decides where the values leave a choice, so that two files of one table are alike. */
  type(declared: string): ParquetType {
    const t = declared.toLowerCase()
    if (this.kind === 'number') {
      if (/float|double|^real/.test(t) && this.float) return { is: 'double' }
      const [, p, s] = /(?:decimal|numeric|number)\d*\((\d+)(?:,\s*(\d+))?\)/.exec(t) ?? []
      const scale = Math.max(this.scale, Number(s ?? 0))
      const precision = Math.max(this.digits + scale, Number(p ?? 0), 1)
      if (this.plain && (p !== undefined || /^(?:decimal|numeric|number|money)/.test(t) || !this.whole) && precision <= 38 && !(this.whole && scale === 0 && precision <= 18)) return { is: 'decimal', precision, scale }
      if (this.whole) return { is: 'int64' }
      return this.float && !this.plain ? { is: 'double' } : { is: 'text' }
    }
    if (this.kind === 'temporal') {
      if (!this.any) return /^date$/.test(t) ? { is: 'date' } : /datetime|timestamp/.test(t) ? { is: 'timestamp', unit: 'micros', utc: /tz|with time zone|offset/.test(t) } : { is: 'text' }
      if (this.day) return { is: 'date' }
      if (this.moment && !(this.zones && this.bare) && (!this.fine || this.near)) return { is: 'timestamp', unit: this.fine ? 'nanos' : 'micros', utc: this.zones > 0 }
      return { is: 'text' }
    }
    if (this.kind === 'boolean' && this.bool) return { is: 'boolean' }
    if (this.kind === 'binary' && this.bytes) return { is: 'bytes' }
    if (this.kind === 'json' && this.json) return { is: 'json' }
    return { is: 'text' }
  }
}

/** The compact form of Thrift, in which Parquet writes everything but the values. */
class Thrift {
  private readonly bytes: number[] = []
  private last = [0]
  private varint(n: number | bigint): void {
    let v = BigInt(n)
    do { const b = Number(v & 127n); v >>= 7n; this.bytes.push(v ? b | 128 : b) } while (v)
  }
  private field(id: number, type: number): void {
    const before = this.last.at(-1)!
    if (id - before < 16) this.bytes.push(((id - before) << 4) | type)
    else { this.bytes.push(type); this.varint(id << 1) }
    this.last[this.last.length - 1] = id
  }
  private zigzag(n: number): void { this.varint(n < 0 ? BigInt(-n) * 2n - 1n : BigInt(n) * 2n) }
  private raw(text: string): void { const b = Buffer.from(text); this.varint(b.length); for (const x of b) this.bytes.push(x) }
  bool(id: number, value: boolean): this { this.field(id, value ? 1 : 2); return this }
  i32(id: number, n: number): this { this.field(id, 5); this.zigzag(n); return this }
  i64(id: number, n: number): this { this.field(id, 6); this.zigzag(n); return this }
  text(id: number, value: string): this { this.field(id, 8); this.raw(value); return this }
  struct(id: number, fill: (t: this) => void = () => {}): this { this.field(id, 12); this.inside(fill); return this }
  private inside(fill: (t: this) => void): void { this.last.push(0); fill(this); this.last.pop(); this.bytes.push(0) }
  private list(id: number, type: number, length: number): void {
    this.field(id, 9)
    if (length < 15) this.bytes.push((length << 4) | type)
    else { this.bytes.push(0xf0 | type); this.varint(length) }
  }
  structs<T>(id: number, items: T[], fill: (t: this, item: T) => void): this { this.list(id, 12, items.length); for (const i of items) this.inside((t) => fill(t, i)); return this }
  numbers(id: number, items: number[]): this { this.list(id, 5, items.length); for (const i of items) this.zigzag(i); return this }
  texts(id: number, items: string[]): this { this.list(id, 8, items.length); for (const i of items) this.raw(i); return this }
  end(): Buffer { return Buffer.from([...this.bytes, 0]) }
}

/** The number that Parquet has for how the bytes are laid out. */
const physical = (t: ParquetType): number => ({ boolean: 0, date: 1, int64: 2, timestamp: 2, double: 5, text: 6, json: 6, bytes: 6, decimal: t.is === 'decimal' && t.precision <= 18 ? 2 : 7 })[t.is]

function describe(t: Thrift, name: string, type: ParquetType): void {
  const p = physical(type)
  t.i32(1, p)
  if (p === 7) t.i32(2, 16)
  t.i32(3, 1).text(4, name)
  // The older name of the type comes with the newer one, for readers that know only that.
  if (type.is === 'text') t.i32(6, 0).struct(10, (l) => l.struct(1))
  else if (type.is === 'json') t.i32(6, 19).struct(10, (l) => l.struct(12))
  else if (type.is === 'date') t.i32(6, 6).struct(10, (l) => l.struct(6))
  else if (type.is === 'decimal') t.i32(6, 5).i32(7, type.scale).i32(8, type.precision).struct(10, (l) => l.struct(5, (d) => d.i32(1, type.scale).i32(2, type.precision)))
  else if (type.is === 'timestamp') {
    // The older one always means a moment in UTC.
    if (type.unit === 'micros' && type.utc) t.i32(6, 10)
    t.struct(10, (l) => l.struct(8, (s) => s.bool(1, type.utc).struct(2, (u) => u.struct(type.unit === 'micros' ? 2 : 3))))
  }
}

function floatOf(text: string): number {
  const low = text.toLowerCase()
  return low === 'nan' ? NaN : low.includes('inf') ? (low.startsWith('-') ? -Infinity : Infinity) : Number(text)
}
function unscaled(text: string, scale: number): bigint {
  const [, sign, whole, part = ''] = PLAIN.exec(text)!
  const n = BigInt(whole! + part.padEnd(scale, '0'))
  return sign ? -n : n
}

function valuesOf(values: string[], type: ParquetType): Buffer {
  if (type.is === 'boolean') {
    const out = Buffer.alloc(Math.ceil(values.length / 8))
    for (const [i, v] of values.entries()) if (v === 'true') out[i >> 3]! |= 1 << (i & 7)
    return out
  }
  if (type.is === 'text' || type.is === 'json' || type.is === 'bytes') {
    const parts: Uint8Array[] = []
    for (const v of values) {
      const b = type.is === 'bytes' ? (bytesOf(v) ?? Buffer.alloc(0)) : Buffer.from(v)
      const length = Buffer.alloc(4)
      length.writeUInt32LE(b.length)
      parts.push(length, b)
    }
    return Buffer.concat(parts)
  }
  const wide = physical(type) === 7
  const size = type.is === 'date' ? 4 : wide ? 16 : 8
  const out = Buffer.alloc(values.length * size)
  for (const [i, v] of values.entries()) {
    const at = i * size
    if (type.is === 'date') { const m = DAY.exec(v)!; out.writeInt32LE(dayOf(m[1]!, m[2]!, m[3]!)!, at) } else if (type.is === 'double') out.writeDoubleLE(floatOf(v), at)
    else if (type.is === 'int64') out.writeBigInt64LE(BigInt(v), at)
    else if (type.is === 'timestamp') { const { nanos } = momentOf(v)!; out.writeBigInt64LE(type.unit === 'nanos' ? nanos : nanos / 1000n, at) } else if (type.is === 'decimal') {
      const n = unscaled(v, type.scale)
      if (wide) { out.writeBigInt64BE(n >> 64n, at); out.writeBigUInt64BE(BigInt.asUintN(64, n), at + 8) } else out.writeBigInt64LE(n, at)
    }
  }
  return out
}

/** Which rows have a value, as one run of bits. */
function present(rows: (string | null)[]): Buffer {
  const groups = Math.ceil(rows.length / 8)
  const head: number[] = []
  for (let v = (groups << 1) | 1; ; v >>>= 7) { if (v < 128) { head.push(v); break } head.push((v & 127) | 128) }
  const out = Buffer.alloc(4 + head.length + groups)
  out.writeUInt32LE(head.length + groups)
  out.set(head, 4)
  for (const [i, v] of rows.entries()) if (v !== null) out[4 + head.length + (i >> 3)]! |= 1 << (i & 7)
  return out
}

interface Chunk { at: number; whole: number; packed: number }

export class ParquetWriter {
  private columns: ResultColumn[] = []
  private seen: Seen[] = []
  private group: (string | null)[][] = []
  private chars = 0
  private file: FileHandle | null = null
  /** Where each group of rows lies in that file. */
  private readonly waiting: { at: number; size: number }[] = []
  private size = 0

  /** `spool` is where the rows wait when they are too many for the memory. */
  constructor(private readonly spool: string) {}

  open(columns: ResultColumn[]): void {
    this.columns = columns
    this.seen = columns.map((c) => new Seen(c.kind))
  }

  async rows(rows: Cell[][]): Promise<void> {
    for (const row of rows) {
      const texts = this.columns.map((_, i) => { const v = row[i] ?? null; return isClipped(v) ? v.preview : v })
      for (const [i, v] of texts.entries()) if (v !== null) { this.seen[i]!.add(v); this.chars += v.length }
      this.group.push(texts)
      if (this.group.length >= GROUP_ROWS || this.chars >= GROUP_CHARS) await this.put()
    }
  }

  private async put(): Promise<void> {
    this.file ??= await open(this.spool, 'w+', 0o600)
    const bytes = Buffer.from(JSON.stringify(this.group))
    await this.file.write(bytes, 0, bytes.length, this.size)
    this.waiting.push({ at: this.size, size: bytes.length })
    this.size += bytes.length
    this.group = []
    this.chars = 0
  }

  private async *groups(): AsyncGenerator<(string | null)[][]> {
    for (const { at, size } of this.waiting) {
      const bytes = Buffer.alloc(size)
      await this.file!.read(bytes, 0, size, at)
      yield JSON.parse(bytes.toString('utf8')) as (string | null)[][]
    }
    if (this.group.length) yield this.group
  }

  /** The whole file, piece by piece. */
  async *write(): AsyncGenerator<Buffer> {
    const names = uniqueNames(this.columns)
    const types = this.seen.map((s, i) => s.type(this.columns[i]!.type))
    const done: { rows: number; chunks: Chunk[] }[] = []
    let at = MARK.length
    let total = 0
    yield MARK
    for await (const rows of this.groups()) {
      const chunks: Chunk[] = []
      for (const [i, type] of types.entries()) {
        const column = rows.map((r) => r[i] ?? null)
        const body = Buffer.concat([present(column), valuesOf(column.filter((v) => v !== null), type)])
        const packed = await promisify(gzip)(body)
        const head = new Thrift().i32(1, 0).i32(2, body.length).i32(3, packed.length).struct(5, (d) => d.i32(1, rows.length).i32(2, 0).i32(3, 3).i32(4, 3)).end()
        chunks.push({ at, whole: head.length + body.length, packed: head.length + packed.length })
        at += head.length + packed.length
        yield head
        yield packed
      }
      done.push({ rows: rows.length, chunks })
      total += rows.length
    }
    const foot = new Thrift().i32(1, 2)
      .structs(2, [null, ...types.keys()], (t, i) => { if (i === null) t.text(4, 'rows').i32(5, types.length); else describe(t, names[i]!, types[i]!) })
      .i64(3, total)
      .structs(4, done, (g, { rows, chunks }) => g
        .structs(1, chunks.map((c, i) => ({ ...c, i })), (t, c) => t.i64(2, c.at).struct(3, (m) => m.i32(1, physical(types[c.i]!)).numbers(2, [0, 3]).texts(3, [names[c.i]!]).i32(4, 2).i64(5, rows).i64(6, c.whole).i64(7, c.packed).i64(9, c.at)))
        .i64(2, chunks.reduce((n, c) => n + c.whole, 0)).i64(3, rows))
      .text(6, 'Storelight').end()
    const length = Buffer.alloc(4)
    length.writeUInt32LE(foot.length)
    yield foot
    yield length
    yield MARK
  }

  async close(): Promise<void> {
    if (!this.file) return
    await this.file.close().catch(() => {})
    this.file = null
    await rm(this.spool, { force: true })
  }
}
