import { once } from 'node:events'
import { createWriteStream } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import type { StreamSink } from '../core/driver'
import { DbError } from '../core/errors'
import { ParquetWriter } from '../core/parquetWrite'
import { SheetWriter } from '../core/xlsxWrite'
import { formatter } from '../shared/export'
import type { Engine, ExportFormat, TextFormat } from '../shared/types'

export const shortNote = (sheet: SheetWriter | null): { note?: string } => (sheet?.shortened ? { note: `${sheet.shortened.toLocaleString('en-US')} long ${sheet.shortened === 1 ? 'value was' : 'values were'} cut, because a cell in Excel holds 32,767 characters` } : {})

interface Target { path: string; format: ExportFormat; engine: Engine; table: { schema: string; name: string } | null; jobId: string }

/** Writes what `read` streams to a file. `job` stops it, and is also stopped when the file cannot be written. */
export async function writeExport({ path, format, engine, table, jobId }: Target, job: AbortController, read: (sink: StreamSink) => Promise<void>, progress: (rows: number) => void = () => {}): Promise<{ rows: number; note?: string }> {
  // Written beside the target, then renamed, so a failed export never replaces a good file.
  const partial = `${path}.${jobId.slice(0, 8)}.partial`
  const file = createWriteStream(partial, { mode: 0o600 })
  let fileError: Error | null = null
  file.on('error', (error) => {
    fileError = error
    job.abort()
  })
  const write = async (chunk: string | Buffer): Promise<void> => {
    if (fileError) throw fileError
    if (chunk.length && !file.write(chunk)) await once(file, 'drain', { signal: job.signal })
  }
  const sheet = format === 'xlsx' ? new SheetWriter() : null
  const parquet = format === 'parquet' ? new ParquetWriter(`${partial}.rows`) : null
  const output = sheet ?? (parquet ? null : formatter(format as TextFormat, engine, table))
  let rows = 0
  let reported = 0
  try {
    await read({
      columns: async (columns) => { if (output) await write(output.open(columns)); else parquet!.open(columns) },
      rows: async (batch) => {
        if (output) await write(output.rows(batch))
        else await parquet!.rows(batch)
        rows += batch.length
        if (Date.now() - reported > 200) {
          reported = Date.now()
          progress(rows)
        }
      },
    })
    if (output) await write(output.close())
    else for await (const part of parquet!.write()) { job.signal.throwIfAborted(); await write(part) }
    await new Promise<void>((resolve, reject) => file.end((error?: Error | null) => (error ? reject(error) : resolve())))
    await rename(partial, path)
    return { rows, ...shortNote(sheet) }
  } catch (error) {
    file.destroy()
    await rm(partial, { force: true })
    if (fileError) throw new DbError(`The file could not be written. ${(fileError as Error).message}`)
    if (job.signal.aborted) throw new DbError('Export cancelled.', { code: 'CANCELLED' })
    throw error
  } finally {
    await parquet?.close()
  }
}
