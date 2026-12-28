/** What a phone and the app say to each other. Every message is locked with a key that only the two have, because Wi-Fi without a certificate can be read by others on it. */
import nacl from 'tweetnacl'
import type { CardShow, DashboardCard } from './dashboard'
import type { Param, ParamValue } from './params'
import type { ApprovalRequest, Engine, Environment, ResultSet } from './types'
import type { SlowReport } from './whySlow'

export interface PhoneStatus {
  on: boolean
  /** Where the page is on this network, or why it is not there. */
  address: string | null
  problem: string | null
  phones: { id: string; name: string; added: number; seen: number | null }[]
}
export interface PhoneCode { url: string; until: number }
/** How long a code can be scanned. It works for one phone. */
export const CODE_MINUTES = 5
export const PHONE_ROWS = 200

export interface PhoneCalls {
  look(): {
    requests: ApprovalRequest[]
    dashboards: { id: string; name: string; cards: Pick<DashboardCard, 'id' | 'title' | 'show' | 'alert' | 'chart'>[] }[]
    /** Only the ones that read. */
    queries: { id: string; name: string; sql: string; connection: string; environment: Environment; params: Param[] }[]
    servers: { id: string; name: string; engine: Engine; environment: Environment }[]
  }
  /** Whether it still waited. */
  answer(id: string, allow: boolean): boolean
  card(dashboard: string, card: string): ResultSet
  query(id: string, values: Record<string, ParamValue>): ResultSet
  health(connection: string): SlowReport
}
export type PhoneCall = keyof PhoneCalls
export type { CardShow }

export const toText = (bytes: Uint8Array): string => { let s = ''; for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192)); return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '') }
export function toBytes(text: string): Uint8Array {
  const s = atob(text.replaceAll('-', '+').replaceAll('_', '/'))
  return Uint8Array.from(s, (c) => c.charCodeAt(0))
}
export const newKey = (bytes = 32): string => toText(nacl.randomBytes(bytes))

/** A new nonce in front, then the locked text. */
export function lock(value: unknown, key: string): Uint8Array {
  const nonce = nacl.randomBytes(nacl.secretbox.nonceLength)
  const box = nacl.secretbox(new TextEncoder().encode(JSON.stringify(value)), nonce, toBytes(key))
  const out = new Uint8Array(nonce.length + box.length)
  out.set(nonce)
  out.set(box, nonce.length)
  return out
}
/** Null when it was not locked with this key, or changed on the way. */
export function unlock(bytes: Uint8Array, key: string): unknown {
  const size = nacl.secretbox.nonceLength
  if (bytes.length <= size) return null
  const open = nacl.secretbox.open(bytes.subarray(size), bytes.subarray(0, size), toBytes(key))
  if (!open) return null
  try { return JSON.parse(new TextDecoder().decode(open)) as unknown } catch { return null }
}

/** Networks of a home or an office. The page is not for the internet. */
export function isNear(address: string | undefined): boolean {
  const ip = (address ?? '').replace(/^::ffff:/i, '')
  if (ip === '::1' || /^f[cd][0-9a-f]{2}:/i.test(ip) || /^fe80:/i.test(ip)) return true
  const [a, b] = ip.split('.').map(Number)
  return /^\d+\.\d+\.\d+\.\d+$/.test(ip) && (a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b! >= 16 && b! <= 31) || (a === 169 && b === 254))
}
