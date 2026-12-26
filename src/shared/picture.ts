/** Finds pictures among the values of a database, which come as text. */

const HEX = /^(?:0x|\\x)?((?:[\da-f]{2})+)$/i

/** The bytes that a binary value is written for, or null when it is something else. `most` stops early. */
export function bytesOf(text: string, most = Infinity): Uint8Array | null {
  const part = most === Infinity ? text : text.slice(0, 2 + most * 4)
  const hex = HEX.exec(part)?.[1]
  if (hex) {
    const out = new Uint8Array(Math.min(most, hex.length / 2))
    for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    return out
  }
  // DuckDB writes the bytes that are letters as they are, and all others as \x0A.
  if (!/\\x[\da-f]{2}/i.test(part) || /[^\x20-\x7e]/.test(part)) return null
  const out: number[] = []
  for (let i = 0; i < part.length && out.length < most; i++) {
    const code = part[i] === '\\' ? /^\\x([\da-f]{2})/i.exec(part.slice(i, i + 4))?.[1] : undefined
    if (code) { out.push(Number.parseInt(code, 16)); i += 3 } else out.push(part.charCodeAt(i))
  }
  return Uint8Array.from(out)
}

export interface Picture { type: string; extension: string }
const starts = (bytes: Uint8Array, text: string, at = 0): boolean => [...text].every((c, i) => bytes[at + i] === c.charCodeAt(0))

/** What kind of picture these bytes begin, or null. */
function kindOf(b: Uint8Array): Picture | null {
  if (starts(b, '\x89PNG\r\n')) return { type: 'image/png', extension: 'png' }
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { type: 'image/jpeg', extension: 'jpg' }
  if (starts(b, 'GIF8')) return { type: 'image/gif', extension: 'gif' }
  if (starts(b, 'RIFF') && starts(b, 'WEBP', 8)) return { type: 'image/webp', extension: 'webp' }
  if (starts(b, 'ftypavif', 4)) return { type: 'image/avif', extension: 'avif' }
  if (starts(b, 'BM') && b.length >= 10 && b[6] === 0 && b[7] === 0 && b[8] === 0 && b[9] === 0) return { type: 'image/bmp', extension: 'bmp' }
  return null
}

const DATA_URL = /^data:(image\/(?:png|jpeg|gif|webp|avif|bmp));base64,[a-z\d+/]/i

/** What kind of picture a value holds, going by how it begins. */
export function pictureIn(text: string): Picture | null {
  const url = DATA_URL.exec(text)?.[1]?.toLowerCase()
  if (url) return { type: url, extension: url === 'image/jpeg' ? 'jpg' : url.slice(6) }
  const bytes = bytesOf(text, 16)
  return bytes && kindOf(bytes)
}

/** An address that shows the picture without any request. */
export function pictureUrl(text: string, { type }: Picture): string | null {
  if (DATA_URL.test(text)) return text.trim()
  const bytes = bytesOf(text)
  if (!bytes) return null
  let binary = ''
  for (let i = 0; i < bytes.length; i += 32_768) binary += String.fromCharCode(...bytes.subarray(i, i + 32_768))
  return `data:${type};base64,${btoa(binary)}`
}
