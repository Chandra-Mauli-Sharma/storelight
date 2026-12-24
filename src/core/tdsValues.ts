/**
 * Makes the SQL Server driver keep every value as text. It would turn DECIMAL and MONEY into
 * floating point numbers, which rounds long ones, and dates into Date objects, which lose digits.
 */
import parser from 'tedious/lib/value-parser.js'

interface Metadata { type: { name: string }; scale?: number }
interface Read { value: unknown; offset: number }
type ReadValue = (buf: Buffer, offset: number, metadata: Metadata, options: unknown) => Read
const module = parser as unknown as { readValue: ReadValue }

const unsigned = (data: Buffer): bigint => {
  let n = 0n
  for (let i = data.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(data[i]!)
  return n
}

function scaled(value: bigint, scale: number): string {
  const digits = (value < 0n ? -value : value).toString().padStart(scale + 1, '0')
  return `${value < 0n ? '-' : ''}${scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits}`
}

/** `days` since 0001-01-01, in the calendar that SQL Server uses for all dates. */
const day = (days: number): string => new Date(Date.UTC(2000, 0, 1) + (days - 730_119) * 86_400_000).toISOString().slice(0, 10)
function time(ticks: bigint, scale: number): string {
  const unit = 10n ** BigInt(scale)
  const seconds = Number(ticks / unit)
  const two = (n: number): string => String(n).padStart(2, '0')
  return `${two(Math.floor(seconds / 3600))}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}${scale ? `.${(ticks % unit).toString().padStart(scale, '0')}` : ''}`
}

/** The shortest number that is stored as the same four bytes. */
export function single(value: number): string {
  if (!Number.isFinite(value)) return String(value)
  for (let digits = 1; digits < 9; digits++) {
    const short = Number(value.toPrecision(digits))
    if (Math.fround(short) === value) return String(short)
  }
  return String(Number(value.toPrecision(9)))
}

/** The text of a value, from its bytes without the length before them. */
function exact(name: string, data: Buffer, scale: number): string | null {
  switch (name) {
    case 'SmallMoney': return scaled(BigInt(data.readInt32LE(0)), 4)
    case 'Money': return scaled((BigInt(data.readInt32LE(0)) << 32n) | BigInt(data.readUInt32LE(4)), 4)
    case 'NumericN': case 'DecimalN': {
      const value = unsigned(data.subarray(1))
      return scaled(data[0] === 1 ? value : -value, scale)
    }
    case 'Real': return single(data.readFloatLE(0))
    case 'Date': return day(data.readUIntLE(0, 3))
    case 'Time': return time(unsigned(data), scale)
    case 'SmallDateTime': return `${day(693_595 + data.readUInt16LE(0))} ${time(BigInt(data.readUInt16LE(2)) * 60n, 0)}`
    case 'DateTime': {
      const thousandths = Math.round((data.readInt32LE(4) * 10) / 3)
      return `${day(693_595 + data.readInt32LE(0))} ${time(BigInt(thousandths), 3)}`
    }
    case 'DateTime2': return `${day(data.readUIntLE(data.length - 3, 3))} ${time(unsigned(data.subarray(0, -3)), scale)}`
    case 'DateTimeOffset': {
      // The time is stored in UTC, with the offset that it was written in.
      const minutes = data.readInt16LE(data.length - 2)
      const unit = 10n ** BigInt(scale)
      const total = BigInt(data.readUIntLE(data.length - 5, 3)) * 86_400n * unit + unsigned(data.subarray(0, -5)) + BigInt(minutes * 60) * unit
      const size = Math.abs(minutes)
      return `${day(Number(total / (86_400n * unit)))} ${time(total % (86_400n * unit), scale)} ${minutes < 0 ? '-' : '+'}${String(Math.floor(size / 60)).padStart(2, '0')}:${String(size % 60).padStart(2, '0')}`
    }
    default: return null
  }
}

/** Types whose length is in the first byte, and what they are at each length. */
const SIZED: Record<string, Record<number, string>> = { MoneyN: { 4: 'SmallMoney', 8: 'Money' }, DateTimeN: { 4: 'SmallDateTime', 8: 'DateTime' }, FloatN: { 4: 'Real' } }
const LENGTH_FIRST = new Set(['NumericN', 'DecimalN', 'Date', 'Time', 'DateTime2', 'DateTimeOffset'])
/** What the first byte of a sql_variant says it holds. */
const VARIANT: Record<number, string> = {
  0x28: 'Date', 0x29: 'Time', 0x2a: 'DateTime2', 0x2b: 'DateTimeOffset', 0x3a: 'SmallDateTime', 0x3b: 'Real', 0x3c: 'Money', 0x3d: 'DateTime', 0x6a: 'DecimalN', 0x6c: 'NumericN', 0x7a: 'SmallMoney',
}

const original = module.readValue
module.readValue = (buf, offset, metadata, options) => {
  // The driver checks that all of the value has arrived, and finds its end.
  const read = original(buf, offset, metadata, options)
  if (read.value === null) return read
  const { name } = metadata.type
  const bytes = buf.subarray(offset, read.offset)
  let text: string | null = null
  if (SIZED[name]) text = exact(SIZED[name][bytes[0]!] ?? '', bytes.subarray(1), 0)
  else if (LENGTH_FIRST.has(name)) text = exact(name, bytes.subarray(1), metadata.scale ?? 0)
  else if (name === 'Variant') {
    const properties = bytes[5]!
    const type = VARIANT[bytes[4]!] ?? ''
    text = exact(type, bytes.subarray(6 + properties), properties ? bytes[6 + properties - 1]! : 0)
  } else text = exact(name, bytes, metadata.scale ?? 0)
  return text === null ? read : { value: text, offset: read.offset }
}
