/**
 * Makes the Oracle driver keep every value as it is stored, and lets it use a socket of ours. It would
 * turn dates into Date objects, which lose digits and the time zone, and long numbers inside JSON into rounded ones.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { connect as tlsConnect, checkServerIdentity } from 'node:tls'
import type { Duplex } from 'node:stream'
import type { Socket } from 'node:net'
import { BaseBuffer } from 'oracledb/lib/impl/datahandlers/buffer.js'
import { OsonDecoder } from 'oracledb/lib/impl/datahandlers/oson.js'
import NetworkSocket from 'oracledb/lib/thin/sqlnet/ntTcp.js'
import type { ColumnKind, ResultColumn } from '../shared/types'
import { single } from './tdsValues'
import type { TlsOptions } from './tls'

interface Reader { pos: number; buf: Buffer; caps?: { dbTzOffset?: number | null }; readBytes(n: number): Buffer; readUInt8(): number; parseOracleNumber(data: Buffer): string }
type Method = (this: Reader, ...rest: unknown[]) => unknown
const two = (n: number): string => String(n).padStart(2, '0')

/** A date as its bytes say it: 7 for a date, 11 with a fraction of a second, 13 with a time zone. The last kind is stored in UTC. */
export function dateText(data: Uint8Array, databaseOffset: number | null = null): string {
  const bytes = Buffer.from(data)
  const year = (bytes[0]! - 100) * 100 + bytes[1]! - 100
  let parts = [year, bytes[2]!, bytes[3]!, bytes[4]! - 1, bytes[5]! - 1, bytes[6]! - 1]
  let zone = ''
  // A region is stored as a number that only the server can read, so the time is shown in UTC then.
  const offset = bytes.length >= 13 && !(bytes[11]! & 0x80) ? (bytes[11]! - 20) * 60 + bytes[12]! - 60 : 0
  const move = databaseOffset === null ? offset : -databaseOffset
  if (bytes.length >= 13 || databaseOffset !== null) zone = ` ${offset < 0 ? '-' : '+'}${two(Math.floor(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)}`
  if (move) {
    const at = new Date(0)
    at.setUTCFullYear(year, parts[1]! - 1, parts[2])
    at.setUTCHours(parts[3]!, parts[4]! + move, parts[5])
    parts = [at.getUTCFullYear(), at.getUTCMonth() + 1, at.getUTCDate(), at.getUTCHours(), at.getUTCMinutes(), at.getUTCSeconds()]
  }
  const fraction = bytes.length >= 11 ? String(bytes.readUInt32BE(7)).padStart(9, '0').replace(/0+$/, '') : ''
  return `${parts[0]! < 0 ? '-' : ''}${String(Math.abs(parts[0]!)).padStart(4, '0')}-${two(parts[1]!)}-${two(parts[2]!)} ${parts.slice(3).map(two).join(':')}${fraction ? `.${fraction}` : ''}${zone}`
}

const reader = BaseBuffer.prototype as unknown as Record<string, Method>
reader['parseOracleDate'] = function (data, _local, inDatabaseZone) {
  return dateText(data as Buffer, inDatabaseZone ? (this.caps?.dbTzOffset ?? 0) : null)
}
const float = reader['parseBinaryFloat']!
reader['parseBinaryFloat'] = function (data) { return Number(single(float.call(this, data) as number)) }

const json = OsonDecoder.prototype as unknown as Record<string, Method>
json['parseOracleDate'] = (data) => dateText(data as Buffer).replace(' ', 'T').replace(' ', '')
const node = json['_decodeNodeInternal']!
const NUMBER_WITH_LENGTH = 0x34
json['_decodeNodeInternal'] = function () {
  const type = this.buf[this.pos]!
  const length = type === NUMBER_WITH_LENGTH ? this.buf[this.pos + 1]! : (type & 0xf0) === 0x20 || (type & 0xf0) === 0x60 ? (type & 0x0f) + 1 : (type & 0xf0) === 0x40 || (type & 0xf0) === 0x50 ? type & 0x0f : 0
  if (!length || type & 0x80) return node.call(this)
  this.readBytes(type === NUMBER_WITH_LENGTH ? 2 : 1)
  return (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON(plainNumber(this.parseOracleNumber(this.readBytes(length))))
}

/** Oracle writes no zero before the point. */
export const plainNumber = (text: string): string => text.replace(/^(-?)\./, '$10.')

interface Way { dial?: () => Promise<Duplex>; tls: TlsOptions | null; host: string }
/** How the connection that is being made should reach its server. */
export const way = new AsyncLocalStorage<Way>()

function asSocket(stream: Duplex): Socket {
  const socket = stream as unknown as Socket
  for (const name of ['setKeepAlive', 'setNoDelay', 'setTimeout', 'ref', 'unref'] as const) if (typeof socket[name] !== 'function') (socket as unknown as Record<string, () => Socket>)[name] = () => socket
  return socket
}

interface Transport { stream: Socket; connStream: Duplex; connected: boolean; host: string }
const transport = NetworkSocket.prototype as unknown as Record<'ntConnect' | 'tlsConnect', (this: Transport, ...rest: unknown[]) => Promise<void>>
const reach = transport.ntConnect
transport.ntConnect = async function (address) {
  const dial = way.getStore()?.dial
  if (!dial) return reach.call(this, address)
  this.stream = asSocket(await dial())
  this.connected = true
}
const secure = transport.tlsConnect
transport.tlsConnect = async function (context, plain) {
  const store = way.getStore()
  if (!store?.tls) return secure.call(this, context, plain)
  this.stream.removeAllListeners()
  await new Promise<void>((resolve, reject) => {
    // Oracle's listener reads a server name in a way of its own, so none is sent.
    this.stream = tlsConnect({ ...store.tls, socket: plain as Socket, checkServerIdentity: (_name, certificate) => checkServerIdentity(store.host, certificate) }, resolve)
    this.stream.once('error', reject)
  })
  this.connStream = plain as Duplex
}

const KINDS: [RegExp, ColumnKind][] = [
  [/^(?:number|float|integer|binary_(?:float|double|integer))/, 'number'], [/^(?:n?varchar2?|n?char|n?clob|long(?! raw))\b/, 'text'], [/^(?:date|timestamp)/, 'temporal'],
  [/^(?:raw|blob|long raw)/, 'binary'], [/^json/, 'json'], [/^boolean/, 'boolean'],
]
export const oracleKind = (type: string): ColumnKind => KINDS.find(([test]) => test.test(type))?.[1] ?? 'other'

export interface Described { name: string; dbTypeName?: string; precision?: number; scale?: number; byteSize?: number }
export function columnOf(c: Described): ResultColumn {
  const base = (c.dbTypeName ?? '').toLowerCase().replace(/^sys\./, '')
  let type = base
  if (base === 'number' && c.precision) type = c.scale === -127 ? `float(${c.precision})` : `number(${c.precision}${c.scale ? `,${c.scale}` : ''})`
  else if (/^(?:n?varchar2|n?char|raw)$/.test(base) && c.byteSize) type = `${base}(${c.byteSize})`
  else if (base.startsWith('timestamp') && c.precision !== undefined) type = base.replace('timestamp', `timestamp(${c.precision})`)
  return { name: c.name, type, kind: oracleKind(base) }
}

interface OracleObject { isCollection?: boolean; getValues?(): unknown[] }
/** A value in a form that can be written as JSON. */
function plain(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return typeof value === 'bigint' ? String(value) : value
  if (Buffer.isBuffer(value)) return value.toString('hex').toUpperCase()
  if (ArrayBuffer.isView(value)) return Array.from(value as unknown as ArrayLike<number>)
  if ((JSON as unknown as { isRawJSON(v: unknown): boolean }).isRawJSON(value)) return value
  if (Array.isArray(value)) return value.map(plain)
  const span = interval(value)
  if (span !== null) return span
  const object = value as OracleObject
  if (object.isCollection && object.getValues) return object.getValues().map(plain)
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]))
}

function interval(value: object): string | null {
  const v = value as Record<string, number>
  if ('fseconds' in v) {
    const parts = [v['days']!, v['hours']!, v['minutes']!, v['seconds']!, v['fseconds']!]
    const [days, hours, minutes, seconds, fraction] = parts.map(Math.abs) as [number, number, number, number, number]
    const rest = String(fraction).padStart(9, '0').replace(/0+$/, '')
    return `${parts.some((n) => n < 0) ? '-' : '+'}${days} ${two(hours)}:${two(minutes)}:${two(seconds)}${rest ? `.${rest}` : ''}`
  }
  if ('months' in v && 'years' in v) return `${v['years']! < 0 || v['months']! < 0 ? '-' : '+'}${Math.abs(v['years']!)}-${two(Math.abs(v['months']!))}`
  return null
}

export function oracleText(value: unknown, kind: ColumnKind): string | null {
  if (value === null || value === undefined) return null
  if (kind === 'json') return JSON.stringify(plain(value))
  if (typeof value === 'string') return kind === 'number' ? plainNumber(value) : value
  if (Buffer.isBuffer(value)) return `0x${value.toString('hex').toUpperCase()}`
  if (typeof value !== 'object') return String(value)
  return interval(value) ?? JSON.stringify(plain(value))
}
