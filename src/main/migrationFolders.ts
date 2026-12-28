import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DbError } from '../core/errors'
import { newFile, nextName, readMigrations, type MigrationFile } from '../shared/migrations'
import { inFolder, JsonFile } from './store'

interface Chosen { connectionId: string; database: string; schema: string; folder: string }
const MAX_FILES = 5000
const MAX_SIZE = 20_000_000
/** Git can change the ends of lines, which changes nothing about a file. They are gone by the time this is asked. */
const checksum = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 32)

/** Which folder holds the migration files of which database, on this computer, and what is in it. */
export class MigrationFolders {
  private readonly file: JsonFile<Chosen[]>
  constructor(folder: string) {
    this.file = new JsonFile<Chosen[]>(inFolder(folder, 'migrations.json'), [], (raw) => { if (!Array.isArray(raw)) throw new Error('Expected a list'); return raw as Chosen[] })
  }

  of(connectionId: string, database: string, schema: string): string | null {
    return this.file.get().find((c) => c.connectionId === connectionId && c.database === database && c.schema === schema)?.folder ?? null
  }
  need(connectionId: string, database: string, schema: string): string {
    const folder = this.of(connectionId, database, schema)
    if (!folder) throw new DbError('Choose the folder with the migration files first.')
    return folder
  }
  async use(connectionId: string, database: string, schema: string, folder: string): Promise<void> {
    await this.file.set([...this.file.get().filter((c) => c.connectionId !== connectionId || c.database !== database || c.schema !== schema), { connectionId, database, schema, folder }])
  }
  async forget(connectionId: string): Promise<void> {
    if (this.file.get().some((c) => c.connectionId === connectionId)) await this.file.set(this.file.get().filter((c) => c.connectionId !== connectionId))
  }

  async read(folder: string): Promise<MigrationFile[]> {
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => { throw new DbError(`The folder ${folder} cannot be read. Choose it again if it has moved.`) })
    const paths = entries.filter((e) => !e.name.startsWith('.')).flatMap((e) => (e.isDirectory() ? [`${e.name}/migration.sql`] : e.isFile() && /\.sql$/i.test(e.name) ? [e.name] : []))
    if (paths.length > MAX_FILES) throw new DbError(`This folder has more than ${MAX_FILES.toLocaleString('en')} files. Choose the one that only holds migrations.`)
    const texts = new Map<string, string>()
    let size = 0
    for (const path of paths) {
      const full = join(folder, path)
      const found = await lstat(full).catch(() => null)
      if (!found?.isFile()) continue
      size += found.size
      if (size > MAX_SIZE) throw new DbError('The files in this folder are larger than 20 MB together. Data belongs in a backup or an import, not in a migration.')
      texts.set(path, await readFile(full, 'utf8'))
    }
    return readMigrations(texts, checksum)
  }

  /** Writes a new file behind the last one. */
  async add(folder: string, title: string, up: string, down: string): Promise<string> {
    const names = (await this.read(folder)).map((f) => f.name)
    const next = nextName(names, title, new Date())
    const own = /\.up\.sql$/i.test(next.name)
    if (next.folder) await mkdir(join(folder, next.name))
    // Never writes over a file that is there.
    await writeFile(this.path(folder, next.name), own ? `${up.trim()}\n` : newFile(up, down), { flag: 'wx' })
    if (own) await writeFile(join(folder, next.name.replace(/\.up\.sql$/i, '.down.sql')), `${down.trim()}\n`, { flag: 'wx' })
    return next.name
  }
  path(folder: string, name: string): string {
    if (/[\\/]/.test(name) || name.startsWith('.')) throw new DbError('This is not the name of a migration.')
    return /\.sql$/i.test(name) ? join(folder, name) : join(folder, name, 'migration.sql')
  }
}
