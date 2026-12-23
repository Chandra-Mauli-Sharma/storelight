/** Reads the cells of an .xlsx workbook, which is a ZIP file of XML files. */
import { inflateRawSync } from 'node:zlib'
import { DbError } from './errors'

type Row = (string | null)[]
export interface Workbook {
  sheets: string[]
  rows(sheet: number): Row[]
}

/** The most that one part may unpack to, because a small file can be made to unpack without end. */
const MAX_PART = 400 * 1024 * 1024
const broken = (): DbError => new DbError('This Excel file is damaged, or protected with a password.')

function unzip(file: Buffer): Map<string, () => string> {
  // The list of contents is at the end, before a comment of at most 64 KB.
  let end = file.length - 22
  while (end >= 0 && end > file.length - 65_558 && file.readUInt32LE(end) !== 0x06054b50) end--
  if (end < 0 || file.readUInt32LE(end) !== 0x06054b50) throw broken()
  const parts = new Map<string, () => string>()
  let at = file.readUInt32LE(end + 16)
  for (let n = file.readUInt16LE(end + 10); n > 0; n--) {
    if (file.readUInt32LE(at) !== 0x02014b50) throw broken()
    const method = file.readUInt16LE(at + 10)
    const packed = file.readUInt32LE(at + 20)
    const nameLength = file.readUInt16LE(at + 28)
    const local = file.readUInt32LE(at + 42)
    const name = file.toString('utf8', at + 46, at + 46 + nameLength)
    parts.set(name.replace(/^\//, ''), () => {
      const start = local + 30 + file.readUInt16LE(local + 26) + file.readUInt16LE(local + 28)
      const data = file.subarray(start, start + packed)
      if (method !== 0 && method !== 8) throw broken()
      try {
        return (method === 0 ? data : inflateRawSync(data, { maxOutputLength: MAX_PART })).toString('utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new DbError('This sheet is too large. Save it as CSV and import that.')
        throw broken()
      }
    })
    at += 46 + nameLength + file.readUInt16LE(at + 30) + file.readUInt16LE(at + 32)
  }
  return parts
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const plain = (xml: string): string => xml
  .replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex?: string, dec?: string, name?: string) => (hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(Number(dec)) : (NAMED[name!] ?? all)))
  .replace(/_x([\dA-F]{4})_/gi, (_all, hex: string) => String.fromCharCode(parseInt(hex, 16)))
const attribute = (tag: string, name: string): string | undefined => {
  const found = new RegExp(`\\s(?:\\w+:)?${name}=(?:"([^"]*)"|'([^']*)')`).exec(tag)
  return found ? plain(found[1] ?? found[2]!) : undefined
}
/** The text of a string that may have several formats, without the reading aids of Japanese text. */
const textOf = (xml: string): string =>
  [...xml.replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, '').matchAll(/<(?:\w+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>/g)].map((m) => plain(m[1]!)).join('')

/** Whether a number format shows a date or a time. */
export function isDateFormat(id: number, code: string | undefined): boolean {
  if (code === undefined) return (id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 45 && id <= 47) || (id >= 50 && id <= 58)
  const bare = code.replace(/"[^"]*"|\\.|_.|\*./g, '').replace(/\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, '').split(';')[0]!
  return !/general/i.test(bare) && /[dmyhs]/i.test(bare)
}

/** Excel counts days, from a 1900 that it takes for a leap year. */
export function excelDate(serial: number, since1904: boolean): string {
  const seconds = Math.round(serial * 86_400_000) / 1000
  const time = (s: number): string => new Date(Math.round(s * 1000)).toISOString().slice(11, 23).replace(/\.000$/, '')
  if (serial >= 0 && serial < 1) return time(seconds)
  const start = since1904 ? Date.UTC(1904, 0, 1) : serial < 60 ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30)
  const at = new Date(start + seconds * 1000)
  if (Number.isNaN(at.getTime())) return String(serial)
  const day = at.toISOString().slice(0, 10)
  return serial % 1 === 0 ? day : `${day} ${time(at.getTime() / 1000)}`
}

/** Excel keeps 15 digits, but its file can show the noise of the 16th and 17th. */
const numberText = (raw: string): string => {
  const value = Number(raw)
  if (!Number.isFinite(value)) return raw
  return /[.e]/i.test(raw) ? String(Number(value.toPrecision(15))) : raw
}

const columnIndex = (ref: string): number => {
  let n = 0
  for (const ch of ref) {
    const code = ch.charCodeAt(0) & 0xdf
    if (code < 65 || code > 90) break
    n = n * 26 + code - 64
  }
  return n - 1
}

export function readWorkbook(file: Buffer): Workbook {
  const parts = unzip(file)
  const part = (name: string): string => parts.get(name)?.() ?? ''
  const book = part('xl/workbook.xml')
  if (!book) throw new DbError('This is not an Excel workbook. Save it as .xlsx first.')
  const targets = new Map([...part('xl/_rels/workbook.xml.rels').matchAll(/<(?:\w+:)?Relationship\s[^>]*>/g)].map(([tag]) => [attribute(tag, 'Id'), attribute(tag, 'Target') ?? '']))
  const sheets = [...book.matchAll(/<(?:\w+:)?sheet\s[^>]*>/g)].flatMap(([tag]) => {
    const target = targets.get(/\s\w+:id=["']([^"']*)["']/.exec(tag)?.[1])
    const path = target?.startsWith('/') ? target.slice(1) : `xl/${target}`
    // A sheet that is only a chart has no cells.
    return target && !target.includes('chartsheets/') && parts.has(path) ? [{ name: attribute(tag, 'name') ?? '', path }] : []
  })
  if (!sheets.length) throw new DbError('This workbook has no sheets with cells.')
  const since1904 = /<(?:\w+:)?workbookPr\s[^>]*date1904=["'](?:1|true)["']/.test(book)

  const styles = part('xl/styles.xml')
  const formats = new Map([...styles.matchAll(/<(?:\w+:)?numFmt\s[^>]*>/g)].map(([tag]) => [Number(attribute(tag, 'numFmtId')), attribute(tag, 'formatCode') ?? '']))
  const used = /<(?:\w+:)?cellXfs\b[\s\S]*?<\/(?:\w+:)?cellXfs>/.exec(styles)?.[0] ?? ''
  const dates = [...used.matchAll(/<(?:\w+:)?xf\s[^>]*>/g)].map(([tag]) => { const id = Number(attribute(tag, 'numFmtId') ?? 0); return isDateFormat(id, formats.get(id)) })
  let shared: string[] | null = null

  const rows = (index: number): Row[] => {
    const sheet = sheets[index]
    if (!sheet) throw new DbError('That sheet is not in the file.')
    shared ??= [...part('xl/sharedStrings.xml').matchAll(/<(?:\w+:)?si(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?si>)/g)].map((m) => textOf(m[1] ?? ''))
    const out: Row[] = []
    let width = 0
    for (const [, inside] of part(sheet.path).matchAll(/<(?:\w+:)?row(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/(?:\w+:)?row>/g)) {
      const row: Row = []
      let next = 0
      for (const [, tag, body] of inside!.matchAll(/<(?:\w+:)?c((?:\s[^>]*?)?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)) {
        const ref = attribute(tag!, 'r')
        const at = ref ? columnIndex(ref) : next
        next = at + 1
        if (body === undefined || at < 0 || at > 16_383) continue
        const type = attribute(tag!, 't') ?? 'n'
        const raw = /<(?:\w+:)?v(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?v>/.exec(body)?.[1]
        let value: string | null = raw === undefined || (raw === '' && type !== 'str') ? null : plain(raw)
        if (type === 'inlineStr') value = textOf(body)
        else if (type === 's' && value !== null) value = shared[Number(value)] ?? null
        else if (type === 'd' && value !== null) value = value.replace('T', ' ').replace(/ 00:00:00(?:\.0+)?Z?$/, '')
        else if (type === 'n' && value !== null) value = dates[Number(attribute(tag!, 's') ?? -1)] && Number.isFinite(Number(value)) ? excelDate(Number(value), since1904) : numberText(value)
        if (value === null) continue
        while (row.length < at) row.push(null)
        row[at] = value
      }
      if (!row.some((v) => v !== null && v !== '')) continue
      width = Math.max(width, row.length)
      out.push(row)
    }
    // The first row then shows how many columns there are.
    while (out[0] && out[0].length < width) out[0].push(null)
    return out
  }
  return { sheets: sheets.map((s) => s.name), rows }
}
