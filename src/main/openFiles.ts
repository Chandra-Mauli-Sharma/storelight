/** Turns data files into tables of a SQLite database of their own, so that they can be queried. The files are only read. */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { toErrorInfo } from '../core/errors'
import { columnNames, hasHeader } from '../shared/guess'
import type { ConnectionProfile, FileImport, FilePreview, OpenedFiles } from '../shared/types'
import { previewFile } from './importFile'

const FOLDER = 'opened-files'

/** The database that was made for files, or null when the profile is any other. Only those may be deleted with it. */
export function ownDatabase(folder: string, profile: ConnectionProfile): string | null {
  if (profile.engine !== 'sqlite' || !profile.file) return null
  const file = resolve(profile.file)
  return dirname(file) === resolve(folder, FOLDER) && /^[\da-f-]{36}\.sqlite$/.test(basename(file)) ? file : null
}

export async function removeOwn(file: string): Promise<void> {
  for (const end of ['', '-wal', '-shm', '-journal']) await rm(file + end, { force: true })
}

export async function newDatabase(folder: string, name: string): Promise<ConnectionProfile> {
  const id = crypto.randomUUID()
  await mkdir(join(folder, FOLDER), { recursive: true, mode: 0o700 })
  const file = join(folder, FOLDER, `${id}.sqlite`)
  await writeFile(file, '', { mode: 0o600, flag: 'wx' })
  return {
    id, name, engine: 'sqlite', file, host: '', port: 1, user: '', database: '', environment: 'development', readOnly: false,
    tls: { mode: 'disable', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 10_000, statementTimeoutMs: 0,
  }
}

interface Job {
  signal: AbortSignal
  read: (table: string, request: Omit<FileImport, 'jobId'>) => Promise<number>
}

/** Reads every sheet of every file. One that cannot be read does not keep the others out. */
export async function readFiles(paths: string[], { signal, read }: Job): Promise<Pick<OpenedFiles, 'tables' | 'problems'>> {
  const tables: OpenedFiles['tables'] = []
  const problems: OpenedFiles['problems'] = []
  const taken = new Set<string>()
  const nameFor = (wanted: string): string => {
    // SQLite keeps names that start with sqlite_ to itself.
    const base = wanted.replace(/[^\p{L}\p{N}_]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 60).toLowerCase().replace(/^sqlite_/, 'table_') || 'data'
    let name = base
    for (let n = 2; taken.has(name); n++) name = `${base}_${n}`
    taken.add(name)
    return name
  }
  const one = async (preview: FilePreview, wanted: string): Promise<void> => {
    const header = preview.format === 'json' || hasHeader(preview.rows)
    const width = Math.max(...preview.rows.map((r) => r.length))
    const table = nameFor(wanted)
    const mapping = columnNames(Array.from({ length: width }, (_, i) => (header ? (preview.rows[0]?.[i] ?? null) : null)))
    tables.push({ name: table, rows: await read(table, { path: preview.path, separator: preview.separator, sheet: preview.sheet, header, mapping }) })
  }
  for (const path of paths) {
    const file = basename(path)
    const plain = file.slice(0, file.length - extname(file).length)
    try {
      const first = await previewFile(path)
      if (first.sheets.length < 2) { await one(first, plain); continue }
      for (const [sheet, name] of first.sheets.entries()) {
        try {
          const preview = await previewFile(path, { sheet })
          if (preview.rows.length) await one(preview, paths.length > 1 ? `${plain}_${name}` : name)
        } catch (error) {
          signal.throwIfAborted()
          problems.push({ file: `${file}, ${name}`, message: toErrorInfo(error).message })
        }
      }
    } catch (error) {
      signal.throwIfAborted()
      problems.push({ file, message: toErrorInfo(error).message })
    }
    signal.throwIfAborted()
  }
  return { tables, problems }
}
