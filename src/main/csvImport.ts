import { createReadStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { DbError } from '../core/errors'
import { CsvReader, guessSeparator, type CsvRow } from '../shared/csv'
import type { CsvPreview } from '../shared/types'

const SAMPLE_BYTES = 256 * 1024

export async function previewCsv(path: string, separator: string | null): Promise<CsvPreview> {
  const file = await open(path)
  try {
    const { size } = await file.stat()
    const length = Math.min(size, SAMPLE_BYTES)
    if (!length) throw new DbError('This file is empty.')
    const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, 0)
    if (buffer.subarray(0, bytesRead).includes(0)) throw new DbError('This does not look like a text file. Save it as CSV in UTF-8 first.')
    // `stream` leaves out a character that was cut in half at the end of the sample.
    const text = new TextDecoder().decode(buffer.subarray(0, bytesRead), { stream: true })
    const used = separator ?? guessSeparator(text)
    const reader = new CsvReader(used)
    const rows = reader.push(text)
    if (size <= SAMPLE_BYTES) rows.push(...reader.end())
    if (!rows.length) throw new DbError('This file has no rows.')
    return { path, separator: used, rows: rows.slice(0, 11), size }
  } finally {
    await file.close()
  }
}

/** Every data row in the file, in batches. */
export async function* csvBatches(path: string, separator: string, header: boolean, signal: AbortSignal): AsyncGenerator<CsvRow[]> {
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
