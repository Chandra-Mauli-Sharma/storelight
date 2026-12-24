/** Reads and writes the folder where people keep queries, notebooks and dashboards together. It never runs Git. */
import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { DbError } from '../core/errors'
import { extensionFor, fileName, QUERY_FILES, readDashboard, readNotebook, readQuery, writeDashboard, writeNotebook, writeQuery, type Place, type SharedItems, type SharedKind } from '../shared/sharing'
import { log } from './log'
import { inFolder, JsonFile } from './store'

type Item<K extends SharedKind> = SharedItems[K][number]
interface Known { path: string; content: string }
const versionOf = (content: string): string => createHash('sha256').update(content).digest('hex').slice(0, 16)
const KINDS: SharedKind[] = ['queries', 'notebooks', 'dashboards']
const MAX_FILES = 2000
const MAX_SIZE = 5_000_000

export class SharedFolder {
  private readonly place: JsonFile<{ folder: string | null }>
  private items: SharedItems = { queries: [], notebooks: [], dashboards: [] }
  /** What each item looked like when it was last read or written here, by kind and id. */
  private known = new Map<string, Known>()
  /** For each version that was written here, the one from someone else that it began with. */
  private roots = new Map<string, string>()
  /** The version that an item had when it was shared, for tabs that had it open before. */
  private firsts = new Map<string, string>()
  private tail: Promise<unknown> = Promise.resolve()

  constructor(folder: string, private readonly places: () => Place[]) {
    this.place = new JsonFile<{ folder: string | null }>(inFolder(folder, 'shared.json'), { folder: null }, (raw) => {
      const value = (raw as { folder?: unknown } | null)?.folder
      return { folder: typeof value === 'string' ? value : null }
    })
  }

  get folder(): string | null { return this.place.get().folder }
  async use(folder: string | null): Promise<void> {
    await this.place.set({ folder })
    await this.read()
  }
  settled(): Promise<void> { return this.place.settled() }
  /** What the last read found. */
  get last(): SharedItems { return this.items }
  has(kind: SharedKind, id: string): boolean { return this.items[kind].some((x) => x.id === id) }

  /** One thing at a time, so that a read never sees half of a change made here. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work)
    this.tail = next.catch(() => {})
    return next
  }

  read(): Promise<SharedItems> { return this.inTurn(() => this.readAll()) }
  private async readAll(): Promise<SharedItems> {
    const items: SharedItems = { queries: [], notebooks: [], dashboards: [] }
    const known = new Map<string, Known>()
    const places = this.places()
    if (this.folder) {
      for (const kind of KINDS) {
        const folder = join(this.folder, kind)
        const files = (await readdir(folder, { withFileTypes: true }).catch(() => [])).filter((f) => f.isFile() && !f.name.startsWith('.')).map((f) => f.name).sort().slice(0, MAX_FILES)
        for (const name of files) {
          const extension = extname(name).toLowerCase()
          if (!(kind === 'queries' ? QUERY_FILES : [extensionFor(kind, undefined)]).includes(extension)) continue
          const path = join(folder, name)
          try {
            if ((await lstat(path)).size > MAX_SIZE) continue
            const content = await readFile(path, 'utf8')
            const file = { path: `${kind}/${name}`, name: basename(name, extname(name)), extension }
            const item = kind === 'queries' ? readQuery(content, file, places) : kind === 'notebooks' ? readNotebook(content, file, places) : readDashboard(content, file, places)
            if (!item) continue
            // A copied file brings the id of the first one along.
            if (known.has(`${kind}/${item.id}`)) item.id = `file:${file.path}`
            known.set(`${kind}/${item.id}`, { path, content });
            (items[kind] as Item<typeof kind>[]).push({ ...item, shared: versionOf(content) })
          } catch (error) {
            log('error', `Could not read ${path}. ${(error as Error).message}`)
          }
        }
        items[kind].sort((a, b) => a.name.localeCompare(b.name))
      }
    }
    this.items = items
    this.known = known
    return items
  }

  private rootOf(version: string): string { return this.roots.get(version) ?? version }

  /** Writes one item to its file, or to a new one. Refuses when someone else changed the file since the version that the item was read from. */
  write<K extends SharedKind>(kind: K, item: Item<K>): Promise<void> {
    return this.inTurn(async () => {
      if (!this.folder) throw new DbError('Choose a shared folder first.')
      const places = this.places()
      const engineOf = (id: string | null) => places.find((p) => p.id === id)?.engine
      const before = this.known.get(`${kind}/${item.id}`)
      const extension = kind === 'queries' && before ? extname(before.path).toLowerCase() : extensionFor(kind, 'connectionId' in item ? engineOf(item.connectionId) : undefined)
      const folder = join(this.folder, kind)
      const there = await lstat(this.folder).catch(() => null)
      if (!there) throw new DbError(`The shared folder ${this.folder} is not there.`)
      await mkdir(folder, { recursive: true })
      const current = before ? await readFile(before.path, 'utf8').catch(() => null) : null
      const base = item.shared ?? this.firsts.get(`${kind}/${item.id}`) ?? (before && versionOf(before.content))
      if (base && (current === null || this.rootOf(versionOf(current)) !== this.rootOf(base))) {
        throw new DbError(`“${item.name}” was ${current === null ? 'removed from' : 'changed in'} the shared folder in the meantime, so nothing was written over it.`, { code: 'SHARED_CHANGED' })
      }
      // The file keeps its name until the item gets another one.
      const same = before && this.items[kind].find((x) => x.id === item.id)?.name === item.name
      let path = same ? before.path : join(folder, `${fileName(item.name)}${extension}`)
      for (let n = 2; path !== before?.path && (await lstat(path).catch(() => null)); n++) path = join(folder, `${fileName(item.name)} ${n}${extension}`)
      const content = kind === 'queries' ? writeQuery(item as Item<'queries'>, extension, places) : kind === 'notebooks' ? writeNotebook(item as Item<'notebooks'>, places) : writeDashboard(item as Item<'dashboards'>, places)
      if (before?.path === path && current === content) return
      const temporary = join(folder, `.${basename(path)}.tmp`)
      await writeFile(temporary, content)
      await rename(temporary, path)
      if (before && before.path !== path) await rm(before.path, { force: true })
      const version = versionOf(content)
      if (base) this.roots.set(version, this.rootOf(base))
      else this.firsts.set(`${kind}/${item.id}`, version)
      this.known.set(`${kind}/${item.id}`, { path, content })
      this.items = { ...this.items, [kind]: [...this.items[kind].filter((x) => x.id !== item.id), { ...item, shared: version }].sort((a, b) => a.name.localeCompare(b.name)) }
    })
  }

  remove(kind: SharedKind, id: string): Promise<void> {
    return this.inTurn(async () => {
      const file = this.known.get(`${kind}/${id}`)
      if (file) await rm(file.path, { force: true })
      this.known.delete(`${kind}/${id}`)
      this.firsts.delete(`${kind}/${id}`)
      this.items = { ...this.items, [kind]: this.items[kind].filter((x) => x.id !== id) }
    })
  }
}
