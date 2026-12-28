import { rm } from 'node:fs/promises'
import { DbError, toErrorInfo } from '../core/errors'
import { Workspace } from '../core/workspace'
import { canWatchHealth, EVERY, pointFrom, shrink, silent, type Health, type Look, type Point } from '../shared/health'
import type { ConnectionProfile, Secrets } from '../shared/types'
import { inFolder, JsonFile } from './store'

const TICK_MS = 5000
const SAVE_MS = 10 * 60_000
const SIZE_MS = 60 * 60_000
const LOOK_MS = 20_000
/** So many looks without an answer, before anyone is told. */
const SILENT = 3
export const MAX_WATCHED = 20

export interface HealthHost {
  profile(id: string): ConnectionProfile
  /** The password from the keychain or from a connection that is open, or null when there is none. */
  secrets(id: string): Promise<Secrets | null>
  tell(title: string, body: string): void
}
interface Kept { since: number; most: number | null; points: Point[] }
interface Watch { file: JsonFile<Kept>; kept: Kept; workspace: Workspace | null; before: Look | null; sizedAt: number; savedAt: number; nextAt: number; busy: Promise<void> | null; problem: string | null; silent: number; told: boolean }

/** Looks at servers once a minute while the app is open, and remembers what it saw. */
export class HealthKeeper {
  private readonly list: JsonFile<string[]>
  private readonly watches = new Map<string, Watch>()
  private timer: NodeJS.Timeout | null = null

  constructor(private readonly folder: string, private readonly host: HealthHost, private readonly every = EVERY) {
    this.list = new JsonFile<string[]>(inFolder(folder, 'health.json'), [], (raw) => {
      if (!Array.isArray(raw)) throw new Error('Expected a list')
      return raw.filter((id): id is string => typeof id === 'string' && /^[\w-]+$/.test(id))
    })
  }

  start(): void {
    for (const id of this.list.get()) this.open(id)
    // Looks at the clock often, because one long timer would be late after the computer slept.
    this.timer ??= setInterval(() => this.tick(), Math.min(TICK_MS, this.every))
  }

  private path(id: string): string {
    if (!/^[\w-]+$/.test(id)) throw new DbError('There is no such connection.')
    return inFolder(this.folder, `health/${id}.json`)
  }
  private open(id: string): Watch {
    const known = this.watches.get(id)
    if (known) return known
    const file = new JsonFile<Kept>(this.path(id), { since: Date.now(), most: null, points: [] }, (raw) => {
      if (!Array.isArray((raw as Kept | null)?.points)) throw new Error('Expected points')
      return raw as Kept
    })
    const watch: Watch = { file, kept: file.get(), workspace: null, before: null, sizedAt: 0, savedAt: Date.now(), nextAt: 0, busy: null, problem: null, silent: 0, told: false }
    this.watches.set(id, watch)
    return watch
  }

  get(id: string): Health {
    const watch = this.list.get().includes(id) ? this.watches.get(id) : undefined
    return { connectionId: id, since: watch?.kept.since ?? null, most: watch?.kept.most ?? null, points: watch?.kept.points ?? [], ...(watch?.problem ? { problem: watch.problem } : {}) }
  }

  async watch(id: string, on: boolean): Promise<void> {
    const all = this.list.get()
    if (on === all.includes(id)) return
    if (!on) {
      await this.list.set(all.filter((x) => x !== id))
      return this.forget(id)
    }
    if (!canWatchHealth(this.host.profile(id).engine)) throw new DbError('This kind of database cannot be watched.')
    if (all.length >= MAX_WATCHED) throw new DbError(`Up to ${MAX_WATCHED} servers can be watched.`)
    const watch = this.open(id)
    await this.look(id, watch)
    if (watch.problem) {
      const { problem } = watch
      await this.forget(id)
      throw new DbError(problem)
    }
    await this.list.set([...this.list.get(), id])
    await this.save(watch)
  }

  /** Also when the connection itself is removed. */
  async forget(id: string): Promise<void> {
    const watch = this.watches.get(id)
    this.watches.delete(id)
    if (this.list.get().includes(id)) await this.list.set(this.list.get().filter((x) => x !== id))
    if (!watch) return
    await watch.busy
    await watch.workspace?.close().catch(() => {})
    await watch.file.settled()
    await rm(this.path(id), { force: true })
  }

  /** The connection was changed, so the open one goes to the wrong place. */
  async renew(id: string): Promise<void> {
    const watch = this.watches.get(id)
    if (!watch) return
    await watch.busy
    await this.drop(watch)
    watch.before = null
    watch.nextAt = 0
  }
  private async drop(watch: Watch): Promise<void> {
    const { workspace } = watch
    watch.workspace = null
    await workspace?.close().catch(() => {})
  }

  tick(now = Date.now()): void {
    for (const [id, watch] of this.watches) if (now >= watch.nextAt && !watch.busy) void this.look(id, watch)
  }

  private look(id: string, watch: Watch): Promise<void> {
    watch.nextAt = (Math.floor(Date.now() / this.every) + 1) * this.every
    watch.busy ??= this.perform(id, watch).finally(() => { watch.busy = null })
    return watch.busy
  }
  private async perform(id: string, watch: Watch): Promise<void> {
    const at = Date.now()
    let point: Point | null
    try {
      const profile = this.host.profile(id)
      if (!watch.workspace) {
        const secrets = await this.host.secrets(id)
        if (!secrets) throw new DbError(`${profile.name} has no saved password. Open the connection, or save its password.`, { code: 'NO_PASSWORD' })
        watch.workspace = new Workspace({ ...profile, readOnly: true, statementTimeoutMs: LOOK_MS }, secrets)
      }
      const sized = at - watch.sizedAt >= SIZE_MS
      const { most, ...look } = await watch.workspace.health(sized)
      if (sized) watch.sizedAt = at
      point = pointFrom(look, watch.before)
      watch.before = look
      watch.kept.most = most
      watch.problem = null
      if (watch.told) this.host.tell(`${profile.name} answers again`, `It did not answer for ${watch.silent} ${watch.silent === 1 ? 'minute' : 'minutes'}.`)
      watch.silent = 0
      watch.told = false
    } catch (error) {
      const { message, code } = toErrorInfo(error)
      await this.drop(watch)
      watch.problem = message
      // Without a password nobody knows whether the server is well.
      point = code === 'NO_PASSWORD' ? null : silent(at)
      if (point && ++watch.silent === SILENT && this.list.get().includes(id)) {
        watch.told = true
        this.host.tell(`${this.host.profile(id).name} does not answer`, message)
      }
    }
    if (point) watch.kept.points = shrink([...watch.kept.points, point], at)
    if (at - watch.savedAt >= SAVE_MS) await this.save(watch).catch(() => {})
  }
  private save(watch: Watch): Promise<void> {
    watch.savedAt = Date.now()
    return watch.file.set({ ...watch.kept })
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await Promise.all([...this.watches].map(async ([id, watch]) => {
      await Promise.race([watch.busy, new Promise((done) => setTimeout(done, 1000))])
      await this.drop(watch)
      if (this.list.get().includes(id)) await this.save(watch).catch(() => {})
    }))
    await this.list.settled()
  }
}
