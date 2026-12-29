import { app, net } from 'electron'
import { DbError, toErrorInfo } from '../core/errors'
import { hookProblem, MAX_PLACES, placeProblem, PLACE_NAMES, type Place, type PlaceInput, type PlaceMessage } from '../shared/places'
import type { MovedPlace } from '../shared/moving'
import { deliver } from './deliver'
import { log } from './log'
import { inFolder, JsonFile } from './store'
import { canEncrypt, decrypt, encrypt } from './vault'

/** `secret` is encrypted with a key held in the system keychain. */
type Kept = Omit<Place, 'ready'> & { secret?: string }
const send: typeof fetch = (input, init) => net.fetch(input as string, { ...init, credentials: 'omit' } as Parameters<typeof net.fetch>[1])
const AGAIN_MS = 5000

/** The channels and mailboxes that alerts go to. */
export class Places {
  private readonly file: JsonFile<Kept[]>
  /** Secrets that cannot be saved here, until the app closes. */
  private readonly held = new Map<string, string>()

  constructor(folder: string) {
    this.file = new JsonFile<Kept[]>(inFolder(folder, 'places.json'), [], (raw) => { if (!Array.isArray(raw)) throw new Error('Expected a list'); return raw as Kept[] })
  }

  private readonly shown = ({ secret, ...place }: Kept): Place => ({ ...place, ready: Boolean(secret) || this.held.has(place.id) || (place.kind === 'email' && !place.mail!.user) })
  list(): Place[] { return this.file.get().map(this.shown) }

  async save(raw: PlaceInput): Promise<Place> {
    const { id, name, kind, mail } = raw
    const secret = raw.secret.trim()
    // Lets a test stand in for Slack and Teams.
    const test = !app.isPackaged && process.env['DB_CLIENT_HOOKS'] !== undefined && secret.startsWith(process.env['DB_CLIENT_HOOKS'])
    const problem = placeProblem({ ...raw, secret: test ? '' : secret })
    if (problem) throw new DbError(problem)
    const all = this.file.get()
    const before = all.find((p) => p.id === id)
    if (!before && all.length >= MAX_PLACES) throw new DbError(`There can be up to ${MAX_PLACES} places.`)
    const next: Kept = {
      id, name: name.trim().slice(0, 100), kind,
      ...(kind === 'email' ? { mail: { to: mail!.to.trim(), from: mail!.from.trim(), host: mail!.host.trim(), port: mail!.port, user: mail!.user.trim() } } : {}),
    }
    // A saved password goes only to the server that it was entered for.
    const same = before?.kind === kind && before.mail?.host === next.mail?.host && before.mail?.user === next.mail?.user
    const known = same && (before.secret || this.held.has(id))
    if (!secret && !known && (kind !== 'email' || next.mail!.user)) throw new DbError(kind === 'email' ? 'Enter the password of the mail server.' : hookProblem(kind, '')!)
    if (secret) {
      this.held.delete(id)
      if (await canEncrypt()) next.secret = await encrypt(secret)
      else this.held.set(id, secret)
    } else if (known) {
      if (before.secret) next.secret = before.secret
    } else this.held.delete(id)
    await this.file.set([...this.file.get().filter((p) => p.id !== id), next].sort((a, b) => a.name.localeCompare(b.name)))
    return this.shown(next)
  }

  /** For a file that only a password opens. */
  async toMove(withSecrets: boolean): Promise<MovedPlace[]> {
    return Promise.all(this.file.get().map(async ({ secret, ...place }) => {
      const open = withSecrets ? (this.held.get(place.id) ?? (secret ? await decrypt(secret, `The secret of ${place.name} cannot be read any more. Enter it again, or remove the place.`) : '')) : ''
      return { ...place, ...(open ? { secret: open } : {}) }
    }))
  }
  /** Adds a place from such a file. One without its secret waits until someone enters it. */
  async take({ secret, ...place }: MovedPlace): Promise<void> {
    if (secret || (place.kind === 'email' && !place.mail?.user)) { await this.save({ ...place, secret: secret ?? '' }); return }
    const problem = placeProblem({ ...place, secret: '' })
    if (problem) throw new DbError(problem)
    if (this.file.get().length >= MAX_PLACES) throw new DbError(`There can be up to ${MAX_PLACES} places.`)
    const { id, name, kind, mail } = place
    await this.file.set([...this.file.get(), { id, name: name.trim().slice(0, 100), kind, ...(kind === 'email' && mail ? { mail: { to: mail.to, from: mail.from, host: mail.host, port: mail.port, user: mail.user } } : {}) }].sort((a, b) => a.name.localeCompare(b.name)))
  }

  async remove(id: string): Promise<void> {
    this.held.delete(id)
    await this.file.set(this.file.get().filter((p) => p.id !== id))
  }

  async send(id: string, message: PlaceMessage, quiet = false): Promise<void> {
    const place = this.file.get().find((p) => p.id === id)
    if (!place) throw new DbError('This place no longer exists.')
    const lost = `The ${place.kind === 'email' ? 'password' : 'address'} of ${place.name} is not known any more. Enter it again.`
    const secret = this.held.get(id) ?? (place.secret ? await decrypt(place.secret, lost, quiet) : '')
    if (!secret && (place.kind !== 'email' || place.mail!.user)) throw new DbError(lost)
    await deliver(place, secret, message, send)
  }

  /** Sends to each of them, a second time if it failed, and says which did not get it. Those that were removed are left out. */
  async sendAll(ids: string[] | undefined, message: PlaceMessage, failed: (place: string, why: string) => void): Promise<void> {
    const places = this.file.get().filter((p) => ids?.includes(p.id))
    await Promise.all(places.map(async (p) => {
      try {
        await this.send(p.id, message, true).catch(async () => { await new Promise((r) => setTimeout(r, AGAIN_MS)); await this.send(p.id, message, true) })
      } catch (error) {
        const why = toErrorInfo(error).message
        log('warn', `Could not send to ${PLACE_NAMES[p.kind]}: ${why}`)
        failed(p.name, why)
      }
    }))
  }
}
