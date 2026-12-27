import type { ColumnKind } from './types'

export interface Reading { label: string; text: string }

const pad = (n: number): string => String(n).padStart(2, '0')
/** In the time of this computer, and how far it is from UTC. */
function when(ms: number): string | null {
  const d = new Date(ms)
  // Before 1990 or after 2100 the number most likely means something else.
  if (!(ms > 631152000000 && ms < 4102444800000)) return null
  const off = -d.getTimezoneOffset()
  const zone = off ? `UTC${off < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}` : 'UTC'
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${zone}`
}

/** The text in these bytes, or null when they hold something else. */
function readable(bytes: Uint8Array): string | null {
  if (bytes.length < 4) return null
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return /[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text) || !text.trim() ? null : text
  } catch {
    return null
  }
}
function fromBase64(value: string): Uint8Array | null {
  try { return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0)) } catch { return null }
}
const indented = (json: string): string | null => { try { return JSON.stringify(JSON.parse(json), null, 2) } catch { return null } }

function bytesIn(value: string): string | null {
  let n = Number(value)
  if (n < 1024) return null
  const units = ['KB', 'MB', 'GB', 'TB', 'PB']
  let unit = -1
  while (n >= 1024 && unit < units.length - 1) { n /= 1024; unit++ }
  return `${n.toFixed(1)} ${units[unit]}`
}

/** What else a value can mean, such as the date in a number or the text in Base64. */
export function readingsOf(value: string, kind: ColumnKind, name = ''): Reading[] {
  const out: Reading[] = []
  const add = (label: string, text: string | null): void => { if (text !== null && text !== value) out.push({ label, text }) }
  const v = value.trim()
  if (!v || v.length > 200_000) return out
  if (kind === 'number' || /^\d{10,19}$/.test(v)) {
    const digits = /^\d+(?:\.\d+)?$/.test(v) ? v.split('.')[0]!.length : 0
    const scale = { 9: 1000, 10: 1000, 13: 1, 16: 0.001, 19: 0.000001 }[digits]
    if (scale) add('Time', when(Number(v) * scale))
    if (/bytes|size|length/i.test(name) && /^\d+$/.test(v)) add('Size', bytesIn(v))
    return out
  }
  if (kind === 'temporal' || kind === 'boolean') return out
  const uuid = /^([\da-f]{8})-([\da-f]{4})-([1-8])([\da-f]{3})-[89ab][\da-f]{3}-[\da-f]{12}$/i.exec(v)
  if (uuid) {
    if (uuid[3] === '7') add('Made at', when(Number.parseInt(uuid[1]! + uuid[2]!, 16)))
    // Counted in tenths of a microsecond since 1582.
    if (uuid[3] === '1') add('Made at', when(Number((BigInt(`0x${uuid[4]}${uuid[2]}${uuid[1]}`) - 122192928000000000n) / 10000n)))
    return out
  }
  if (/^[\da-f]{24}$/i.test(v)) { add('Made at', when(Number.parseInt(v.slice(0, 8), 16) * 1000)); return out }
  if (/^[0-7][\dA-HJKMNP-TV-Z]{25}$/.test(v)) add('Made at', when([...v.slice(0, 10)].reduce((n, c) => n * 32 + '0123456789ABCDEFGHJKMNPQRSTVWXYZ'.indexOf(c), 0)))
  const token = /^(eyJ[\w-]+)\.([\w-]+)\.[\w-]*$/.exec(v)
  if (token) {
    const [head, body] = [token[1]!, token[2]!].map((part) => { const bytes = fromBase64(part); const found = bytes && readable(bytes); return found ? indented(found) : null })
    if (body) {
      add('Token (its signature was not checked)', body!)
      const ends = /"exp": (\d+)/.exec(body!)?.[1]
      if (ends) add('Token ends', when(Number(ends) * 1000))
    }
    if (head) add('Token header', head!)
    return out
  }
  const hex = /^(?:0x|\\x)((?:[\da-f]{2})+)$/i.exec(v)
  if (hex) { add('Text', readable(Uint8Array.from(hex[1]!.match(/../g)!, (b) => Number.parseInt(b, 16)))); return out }
  if (/%[\da-f]{2}/i.test(v)) { try { add('Decoded', decodeURIComponent(v)) } catch { /* Not encoded after all. */ } }
  if (v.length >= 8 && v.length % 4 === 0 && /^[A-Za-z\d+/]+={0,2}$/.test(v) && /[A-Z=]/.test(v) && /[a-z\d]/.test(v)) {
    const found = readable(fromBase64(v) ?? new Uint8Array())
    // A short word can be Base64 by chance. Then it seldom gives plain letters.
    if (found && (v.length >= 40 || /^[\x20-\x7e\s]+$/.test(found))) add('From Base64', indented(found) ?? found)
  }
  return out
}
