import { createReadStream } from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import { DbError } from '../core/errors'
import { CsvReader, guessSeparator, type CsvRow } from '../shared/csv'
import { jsonRows } from '../shared/jsonRows'
import { readWorkbook, type Workbook } from '../core/xlsx'
import type { FilePreview, ImportSource } from '../shared/types'

const SAMPLE_BYTES = 256 * 1024

/** Excel and JSON files are read whole, unlike CSV. */
const MAX_WHOLE = 200 * 1024 * 1024

async function formatOf(path: string): Promise<FilePreview['format']> {
  const file = await open(path)
  try {
    const { buffer } = await file.read(Buffer.alloc(4), 0, 4, 0)
    if (buffer.readUInt32BE(0) === 0x504b0304) return 'excel'
    if (buffer.readUInt32BE(0) === 0xd0cf11e0) throw new DbError('This is an old .xls file, or one protected with a password. Save it as .xlsx without a password first.')
  } finally {
    await file.close()
  }
  return /\.(?:json|jsonl|ndjson)$/i.test(path) ? 'json' : 'csv'
}

async function whole(path: string): Promise<Buffer> {
  if ((await stat(path)).size > MAX_WHOLE) throw new DbError('This file is over 200 MB. Save it as CSV, which can be any size.')
  return readFile(path)
}

async function readJson(path: string): Promise<CsvRow[]> {
  const file = await whole(path)
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(file)
  } catch {
    throw new DbError('This file is not saved as UTF-8 text.')
  }
  try {
    return jsonRows(text)
  } catch (error) {
    throw new DbError((error as Error).message)
  }
}

export async function previewFile(path: string, choice: Partial<ImportSource> = {}): Promise<FilePreview> {
  const format = await formatOf(path)
  if (format === 'csv') return previewCsv(path, choice.separator ?? null)
  const { size } = await stat(path)
  let rows: CsvRow[]
  let sheets: string[] = []
  let sheet = 0
  if (format === 'excel') {
    const book: Workbook = readWorkbook(await whole(path))
    sheets = book.sheets
    if (choice.sheet !== undefined) rows = book.rows((sheet = choice.sheet))
    else {
      // Open on the first sheet that has something in it.
      rows = []
      for (sheet = 0; sheet < sheets.length && !rows.length; sheet++) rows = book.rows(sheet)
      sheet--
    }
  } else rows = await readJson(path)
  if (!rows.length && choice.sheet === undefined) throw new DbError('This file has no rows.')
  return { path, format, separator: ',', sheets, sheet, rows: rows.slice(0, 11), size }
}

/** Every data row, in batches. Excel and JSON rows are kept, so they can be read twice. */
export function fileRows(source: ImportSource, signal: AbortSignal): () => AsyncIterable<CsvRow[]> {
  let kept: CsvRow[] | null = null
  return async function* () {
    if (!kept) {
      const format = await formatOf(source.path)
      if (format === 'csv') return yield* csvBatches(source.path, source.separator, source.header, signal)
      kept = format === 'excel' ? readWorkbook(await whole(source.path)).rows(source.sheet) : await readJson(source.path)
      if (source.header || format === 'json') kept = kept.slice(1)
    }
    for (let i = 0; i < kept.length; i += 2000) yield kept.slice(i, i + 2000)
  }
}

async function previewCsv(path: string, separator: string | null): Promise<FilePreview> {
  const file = await open(path)
  try {
    const { size } = await file.stat()
    const length = Math.min(size, SAMPLE_BYTES)
    if (!length) throw new DbError('This file is empty.')
    const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, 0)
    if (buffer.subarray(0, bytesRead).includes(0)) throw new DbError('This does not look like a text file. Choose a CSV, Excel (.xlsx) or JSON file.')
    // `stream` leaves out a character that was cut in half at the end of the sample.
    const text = new TextDecoder().decode(buffer.subarray(0, bytesRead), { stream: true })
    const used = separator ?? guessSeparator(text)
    const reader = new CsvReader(used)
    const rows = reader.push(text)
    if (size <= SAMPLE_BYTES) rows.push(...reader.end())
    if (!rows.length) throw new DbError('This file has no rows.')
    return { path, format: 'csv', separator: used, sheets: [], sheet: 0, rows: rows.slice(0, 11), size }
  } finally {
    await file.close()
  }
}

/** Every data row in the file, in batches. */
async function* csvBatches(path: string, separator: string, header: boolean, signal: AbortSignal): AsyncGenerator<CsvRow[]> {
  const reader = new CsvReader(separator)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let skip = header
  const take = (rows: CsvRow[]): CsvRow[] => {
    if (!skip || !rows.length) return rows
    skip = false
    return rows.slice(1)
  }
  const decode = (chunk?: Uint8Array): string => {
    try {
      return chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode()
    } catch {
      throw new DbError('This file is not saved as UTF-8 text. Save it as "CSV UTF-8" and try again.')
    }
  }
  for await (const chunk of createReadStream(path, { signal, highWaterMark: 256 * 1024 })) {
    const rows = take(reader.push(decode(chunk as Buffer)))
    if (rows.length) yield rows
  }
  const rows = take([...reader.push(decode()), ...reader.end()])
  if (rows.length) yield rows
}
