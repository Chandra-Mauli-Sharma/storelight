import { join } from 'node:path'
import { DbError } from '../core/errors'
import { JsonFile } from '../main/store'
import type { TeamPerson } from '../shared/team'
import { CompanyError, type Identity } from './company'
import { digest, hashPassword, isPassword, newToken } from './vault'

interface Account extends Omit<TeamPerson, 'password'> { password?: string; /** Who this is at the company. */ company?: string; invite?: { digest: string; until: number } }
interface Visit { digest: string; person: string; from: number; seen: number; /** Came with an account of the company. */ company?: true }

const HOUR = 3_600_000
const INVITED = 7 * 24 * HOUR
const IDLE = 12 * HOUR
const LONGEST = 7 * 24 * HOUR
/** The company may have closed the account in the meantime, so it is asked again every day. */
const LONGEST_COMPANY = 24 * HOUR
/** The one who starts the server. Keeps a password, for when the accounts of the company cannot be reached. */
export const FIRST = 'admin@localhost'
const TRIES = 10
const TRIES_IN = HOUR / 4
const MOST = 1000

const list = <T>(raw: unknown): T[] => { if (!Array.isArray(raw)) throw new Error('Expected a list'); return raw as T[] }
const email = (raw: string): string => {
  const text = String(raw).trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+$/.test(text) || text.length > 200) throw new DbError('Enter an email address.')
  return text
}
const named = (raw: string): string => {
  const text = String(raw).trim().slice(0, 100)
  if (!text) throw new DbError('Enter a name.')
  return text
}
const publicOf = ({ id, name, email: address, admin, state, password }: Account): TeamPerson => ({ id, name, email: address, admin, state, password: password !== undefined })

/** Who belongs to the team, and who is signed in. */
export class People {
  private readonly file: JsonFile<Account[]>
  private readonly visits: JsonFile<Visit[]>
  private readonly failures = new Map<string, number[]>()

  constructor(folder: string, private readonly onlyCompany = false) {
    this.file = new JsonFile(join(folder, 'people.json'), [], list<Account>)
    this.visits = new JsonFile(join(folder, 'visits.json'), [], list<Visit>)
  }
  all(): TeamPerson[] { return this.file.get().map(publicOf).sort((a, b) => a.name.localeCompare(b.name)) }
  get(id: string): TeamPerson | undefined { const found = this.file.get().find((p) => p.id === id); return found && publicOf(found) }
  private account(id: string): Account {
    const found = this.file.get().find((p) => p.id === id)
    if (!found) throw new DbError('This person is gone.')
    return found
  }
  private put(next: Account): Promise<void> {
    const all = this.file.get()
    return this.file.set(all.some((p) => p.id === next.id) ? all.map((p) => (p.id === next.id ? next : p)) : [...all, next])
  }
  /** Someone has to be left who can let others in. */
  private keepsAdmin(without: string): void {
    if (!this.file.get().some((p) => p.id !== without && p.admin && p.state === 'active')) throw new DbError('The team needs at least one administrator who can sign in.')
  }

  async invite(name: string, address: string, admin: boolean): Promise<{ person: TeamPerson; token: string }> {
    const at = email(address)
    if (this.file.get().some((p) => p.email === at)) throw new DbError(`${at} is already in the team.`)
    if (this.file.get().length >= MOST) throw new DbError(`A team can have up to ${MOST} people.`)
    const token = newToken()
    const account: Account = { id: crypto.randomUUID(), name: named(name), email: at, admin: admin === true, state: 'invited', invite: { digest: digest(token), until: Date.now() + INVITED } }
    await this.put(account)
    return { person: publicOf(account), token }
  }
  /** A new link, for a first visit or a forgotten password. The old password works until a new one is chosen. */
  async renew(id: string): Promise<string> {
    const account = this.account(id)
    if (account.state === 'off') throw new DbError(`${account.name} may not sign in. Allow that first.`)
    const token = newToken()
    await this.put({ ...account, invite: { digest: digest(token), until: Date.now() + INVITED } })
    return token
  }
  /** Whose link this is, before a password is chosen. */
  invited(token: string): TeamPerson | null {
    const found = this.file.get().find((p) => p.invite?.digest === digest(String(token)) && p.invite.until > Date.now() && p.state !== 'off')
    return found ? publicOf(found) : null
  }
  private async setPassword(account: Account, password: string): Promise<void> {
    this.mayUsePassword(account.email)
    const text = String(password)
    if (text.length < 10 || text.length > 500) throw new DbError('Choose a password of at least 10 characters.')
    const { invite: _used, ...rest } = account
    const hash = await hashPassword(text)
    // The link may have been used while this was worked out.
    if (account.invite && this.account(account.id).invite?.digest !== account.invite.digest) throw new DbError('This link has been used.')
    await this.put({ ...rest, state: 'active', password: hash })
    await this.signOutAll(account.id)
  }
  async accept(token: string, password: string): Promise<string> {
    const found = this.invited(token)
    if (!found) throw new DbError('This link has been used, or is too old. Ask for a new one.')
    await this.setPassword(this.account(found.id), password)
    return this.begin(found.id)
  }
  async changePassword(id: string, old: string, next: string): Promise<void> {
    const account = this.account(id)
    this.guard(id)
    if (!account.password || !(await isPassword(String(old), account.password))) { this.failed(id); throw new DbError('The old password is not right.') }
    await this.setPassword(account, next)
  }
  async change(id: string, { name, admin, off }: { name?: string; admin?: boolean; off?: boolean }): Promise<TeamPerson> {
    const account = this.account(id)
    if ((admin === false && account.admin) || off === true) this.keepsAdmin(id)
    const next: Account = { ...account, ...(name === undefined ? {} : { name: named(name) }), ...(admin === undefined ? {} : { admin: admin === true }), ...(off === undefined ? {} : { state: off ? 'off' : account.password || account.company ? 'active' : 'invited' }) }
    await this.put(next)
    if (off) await this.signOutAll(id)
    return publicOf(next)
  }
  async remove(id: string): Promise<void> {
    this.account(id)
    this.keepsAdmin(id)
    await this.file.set(this.file.get().filter((p) => p.id !== id))
    await this.signOutAll(id)
  }

  /** Slows down someone who guesses, by address and by where they come from. */
  guard(...who: string[]): void {
    const from = Date.now() - TRIES_IN
    for (const w of who) {
      const recent = (this.failures.get(w) ?? []).filter((t) => t > from)
      if (recent.length) this.failures.set(w, recent)
      else this.failures.delete(w)
      if (recent.length >= TRIES) throw new DbError('That was tried too often. Wait 15 minutes, and try again.', { code: 'TOO_MANY' })
    }
  }
  failed(...who: string[]): void {
    for (const w of who) this.failures.set(w, [...(this.failures.get(w) ?? []), Date.now()])
    if (this.failures.size > 10_000) this.failures.delete(this.failures.keys().next().value!)
  }
  private mayUsePassword(address: string): void {
    if (this.onlyCompany && address !== FIRST) throw new DbError('This server takes no passwords. Sign in with the account of your company.', { code: 'NOT_SIGNED_IN' })
  }
  /** Lets in someone whom the company knows. */
  async known(who: Identity): Promise<string> {
    const all = this.file.get()
    let account = all.find((p) => p.company === who.subject)
    if (!account) {
      account = all.find((p) => p.email === who.email)
      // The address was given to someone else, who must not get what the one before had.
      if (account?.company) throw new CompanyError('taken', `${who.email} belongs to another account here.`)
    }
    if (account?.state === 'off') throw new CompanyError('off', `${account.name} may not sign in.`)
    if (!account) {
      if (!who.joins) throw new CompanyError('unknown', `${who.email} is not in the team.`)
      if (all.length >= MOST) throw new DbError(`A team can have up to ${MOST} people.`)
      account = { id: crypto.randomUUID(), name: who.name, email: who.email, admin: false, state: 'active', company: who.subject }
      await this.put(account)
    } else if (account.company !== who.subject || account.state !== 'active') {
      const { invite: _used, ...rest } = account
      account = { ...rest, state: 'active', company: who.subject }
      await this.put(account)
    }
    return this.begin(account.id, true)
  }
  async signIn(address: string, password: string, from: string): Promise<string> {
    const at = String(address).trim().toLowerCase().slice(0, 200)
    this.mayUsePassword(at)
    const who = [`email ${at}`, `from ${from}`]
    this.guard(...who)
    // Counted before the answer is known, so that many guesses at once do not get around it.
    this.failed(...who)
    const account = this.file.get().find((p) => p.email === at)
    // Takes as long for an address that is not known.
    const right = await isPassword(String(password).slice(0, 500), account?.password ?? 'AAAAAAAAAAAAAAAAAAAAAA==.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=')
    if (!account || !right || this.get(account.id)?.state !== 'active') throw new DbError('The email address or the password is not right.', { code: 'NOT_SIGNED_IN' })
    for (const w of who) this.failures.delete(w)
    return this.begin(account.id)
  }
  private async begin(person: string, company = false): Promise<string> {
    const token = newToken()
    const now = Date.now()
    await this.visits.set([...this.visits.get().filter((v) => this.lives(v)), { digest: digest(token), person, from: now, seen: now, ...(company ? { company: true as const } : {}) }])
    return token
  }
  private lives(v: Visit): boolean { return v.seen > Date.now() - IDLE && v.from > Date.now() - (v.company ? LONGEST_COMPANY : LONGEST) }
  /** Who comes with this cookie. */
  visitor(token: string): TeamPerson | null {
    const mark = digest(token)
    const visit = this.visits.get().find((v) => v.digest === mark)
    if (!visit || !this.lives(visit)) return null
    if (visit.seen < Date.now() - 60_000) void this.visits.set(this.visits.get().map((v) => (v === visit ? { ...v, seen: Date.now() } : v))).catch(() => {})
    const person = this.get(visit.person)
    return person?.state === 'active' ? person : null
  }
  signOut(token: string): Promise<void> { const mark = digest(token); return this.visits.set(this.visits.get().filter((v) => v.digest !== mark)) }
  private signOutAll(person: string): Promise<void> { return this.visits.set(this.visits.get().filter((v) => v.person !== person)) }
  settled(): Promise<unknown> { return Promise.all([this.file.settled(), this.visits.settled()]) }
}
