/** Writes an .xlsx workbook with one sheet, piece by piece, so that its size is not limited by memory. */
import { crc32, constants, deflateRawSync } from 'node:zlib'
import { isClipped, type Cell, type ColumnKind, type ResultColumn } from '../shared/types'
import { DbError } from './errors'

export const SHEET_ROWS = 1_048_576
const CELL_TEXT = 32_767
const SAFE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/
const xml = (text: string): string => text
  // Excel reads _x0041_ as a letter, so text that looks like that is written another way.
  .replace(/_(?=x[\dA-Fa-f]{4}_)/g, '_x005F_')
  // eslint-disable-next-line no-control-regex
  .replace(/[\0-\x08\x0b\x0c\x0d\x0e-\x1f\ufffe\uffff]/g, (c) => `_x${c.charCodeAt(0).toString(16).padStart(4, '0').toUpperCase()}_`)
  .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

/** Days since the start of 1900 as Excel counts them, or null for what it cannot hold as a date. */
export function excelDate(value: string): { days: number; time: boolean } | null {
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:[ T](\d\d):(\d\d):(\d\d)(\.\d{1,9})?)?$/.exec(value)
  if (!m) return null
  const at = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0))
  // Excel believes that 1900 had a 29 February, and counts days wrongly before it.
  if (Number.isNaN(at) || at < Date.UTC(1900, 2, 1) || new Date(at).getUTCDate() !== Number(m[3])) return null
  // Digits past the millisecond would be lost without anyone noticing.
  if (m[7] && !/^\.\d{0,3}0*$/.test(m[7])) return null
  return { days: 25_569 + (at + Number(m[7] ?? 0) * 1000) / 86_400_000, time: m[4] !== undefined }
}

const PARTS: Record<string, string> = {
  '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>',
  '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
  'xl/workbook.xml': '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
  // The formats are, in this order: plain, bold for the names, a date, and a date with its time.
  'xl/styles.xml': '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/><numFmt numFmtId="165" formatCode="yyyy\\-mm\\-dd\\ hh:mm:ss"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>',
}
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const WIDTH: Partial<Record<ColumnKind, number>> = { number: 12, temporal: 20, boolean: 9 }

interface Entry { name: string; at: number; crc: number; size: number; packed: number }

export class SheetWriter {
  private at = 0
  private readonly entries: Entry[] = []
  private entry: Entry | null = null
  private kinds: ColumnKind[] = []
  private row = 1
  /** How many values were too long for a cell of Excel. */
  shortened = 0

  open(columns: ResultColumn[]): Buffer {
    if (columns.length > 16_384) throw new DbError('Excel holds no more than 16,384 columns. Export to CSV instead.')
    this.kinds = columns.map((c) => c.kind)
    const parts = Object.entries(PARTS).map(([name, content]) => Buffer.concat([this.begin(name), this.add(HEAD + content), this.end()]))
    const cols = columns.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${Math.min(50, Math.max(WIDTH[c.kind] ?? 24, c.name.length + 3))}" customWidth="1"/>`).join('')
    return Buffer.concat([
      ...parts, this.begin('xl/worksheets/sheet1.xml'),
      this.add(`${HEAD}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>${cols && `<cols>${cols}</cols>`}<sheetData><row>${columns.map((c) => this.text(c.name, 1)).join('')}</row>`),
    ])
  }

  rows(rows: Cell[][]): Buffer {
    this.row += rows.length
    if (this.row > SHEET_ROWS) throw new DbError(`Excel holds no more than ${(SHEET_ROWS - 1).toLocaleString('en-US')} rows. Export to CSV instead, or filter the rows first.`)
    return rows.length ? this.add(rows.map((r) => `<row>${r.map((v, i) => this.cell(v, this.kinds[i]!)).join('')}</row>`).join('')) : Buffer.alloc(0)
  }

  close(): Buffer {
    const last = Buffer.concat([this.add('</sheetData></worksheet>'), this.end()])
    const start = this.at
    const list = Buffer.concat(this.entries.map((e) => {
      const name = Buffer.from(e.name)
      const b = Buffer.alloc(46)
      b.writeUInt32LE(0x02014b50, 0)
      b.writeUInt16LE(20, 4)
      this.shape(b, 6)
      b.writeUInt32LE(e.crc, 16)
      b.writeUInt32LE(e.packed, 20)
      b.writeUInt32LE(e.size, 24)
      b.writeUInt16LE(name.length, 28)
      b.writeUInt32LE(e.at, 42)
      return Buffer.concat([b, name])
    }))
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(this.entries.length, 8)
    end.writeUInt16LE(this.entries.length, 10)
    end.writeUInt32LE(list.length, 12)
    end.writeUInt32LE(start, 16)
    return Buffer.concat([last, list, end])
  }

  private cell(cell: Cell, kind: ColumnKind): string {
    if (cell === null) return '<c/>'
    if (isClipped(cell)) { this.shortened++; return this.text(cell.preview, 0) }
    // Excel keeps 15 digits, so a longer number stays text.
    if (kind === 'number' && SAFE.test(cell) && cell.replace(/[-.]/g, '').length <= 15) return `<c><v>${cell}</v></c>`
    if (kind === 'boolean' && (cell === 'true' || cell === 'false')) return `<c t="b"><v>${cell === 'true' ? 1 : 0}</v></c>`
    const date = kind === 'temporal' ? excelDate(cell) : null
    return date ? `<c s="${date.time ? 3 : 2}"><v>${date.days}</v></c>` : this.text(cell, 0)
  }

  private text(value: string, style: number): string {
    if (value.length > CELL_TEXT) this.shortened++
    return `<c${style ? ` s="${style}"` : ''} t="inlineStr"><is><t xml:space="preserve">${xml(value.slice(0, CELL_TEXT))}</t></is></c>`
  }

  /** The version, that sizes come after the data, that names are UTF-8, and that it is packed with deflate. */
  private shape(b: Buffer, from: number): void {
    b.writeUInt16LE(20, from)
    b.writeUInt16LE(0x0808, from + 2)
    b.writeUInt16LE(8, from + 4)
    // 1 January 1980, the first day there is.
    b.writeUInt16LE(0x21, from + 8)
  }

  private begin(name: string): Buffer {
    this.entry = { name, at: this.at, crc: 0, size: 0, packed: 0 }
    this.entries.push(this.entry)
    const file = Buffer.from(name)
    const b = Buffer.alloc(30)
    b.writeUInt32LE(0x04034b50, 0)
    this.shape(b, 4)
    b.writeUInt16LE(file.length, 26)
    return this.count(Buffer.concat([b, file]))
  }

  /** Each piece is packed on its own and ends on a whole byte, so the pieces make one stream when put together. */
  private add(text: string): Buffer {
    const data = Buffer.from(text)
    const entry = this.entry!
    entry.crc = crc32(data, entry.crc)
    entry.size += data.length
    const packed = deflateRawSync(data, { finishFlush: constants.Z_SYNC_FLUSH })
    entry.packed += packed.length
    if (entry.size > 0xffffffff) throw new DbError('This is too much for one Excel file. Export to CSV instead.')
    return this.count(packed)
  }

  private end(): Buffer {
    const entry = this.entry!
    const last = deflateRawSync(Buffer.alloc(0))
    entry.packed += last.length
    const b = Buffer.alloc(16)
    b.writeUInt32LE(0x08074b50, 0)
    b.writeUInt32LE(entry.crc, 4)
    b.writeUInt32LE(entry.packed, 8)
    b.writeUInt32LE(entry.size, 12)
    return this.count(Buffer.concat([last, b]))
  }

  private count(b: Buffer): Buffer {
    this.at += b.length
    return b
  }
}
