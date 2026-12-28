/** A page for the phone of the same person, on the same Wi-Fi. It is off until someone turns it on. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { networkInterfaces } from 'node:os'
import { readFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { DbError, toErrorInfo } from '../core/errors'
import { CODE_MINUTES, isNear, lock, newKey, unlock, type PhoneCall, type PhoneCalls, type PhoneCode, type PhoneStatus } from '../shared/phone'
import { log } from './log'
import { inFolder, JsonFile } from './store'
import { canEncrypt, decrypt, encrypt } from './vault'

interface Phone { id: string; name: string; added: number; /** Locked by the keychain. */ key: string }
interface Kept { on: boolean; port: number; phones: Phone[] }
type Answers = { [K in PhoneCall]: (...args: Parameters<PhoneCalls[K]>) => ReturnType<PhoneCalls[K]> | Promise<ReturnType<PhoneCalls[K]>> }
interface Session { phone: string; used: Set<number>; last: number }

const MOST_PHONES = 10
const BODY = 64 * 1024
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.png': 'image/png' }
const HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'cross-origin-resource-policy': 'same-origin', 'cache-control': 'no-cache',
}
const CALLS: PhoneCall[] = ['look', 'answer', 'card', 'query', 'health']

/** The address of this computer that a phone on the same Wi-Fi most likely reaches. */
export function ownAddress(all = networkInterfaces()): string | null {
  const found = Object.entries(all).flatMap(([name, list]) => (list ?? []).filter((a) => a.family === 'IPv4' && !a.internal && isNear(a.address)).map((a) => ({ name, address: a.address })))
  // Docker, virtual machines and VPNs have networks of their own that a phone is not on.
  const real = (n: string): number => (/^(?:docker|br-|veth|virbr|vmnet|vboxnet|vEthernet|utun|tun|tap|wg|bridge)/i.test(n) ? 2 : /^(?:en0|wl|wi-?fi)/i.test(n) ? 0 : 1)
  return found.sort((a, b) => real(a.name) - real(b.name))[0]?.address ?? null
}

export class PhoneServer {
  private readonly file: JsonFile<Kept>
  private server: Server | null = null
  private problem: string | null = null
  /** The keys that were unlocked, and all of them where there is no keychain. */
  private readonly keys = new Map<string, string>()
  private readonly seen = new Map<string, number>()
  private readonly sessions = new Map<string, Session>()
  private code: { id: string; key: string; until: number } | null = null

  constructor(folder: string, private readonly pages: string, private readonly answers: Answers, private readonly changed: (paired?: string) => void) {
    this.file = new JsonFile<Kept>(inFolder(folder, 'phone.json'), { on: false, port: 0, phones: [] }, (raw) => {
      const r = raw as Partial<Kept>
      return { on: r.on === true, port: Number.isInteger(r.port) ? r.port! : 0, phones: Array.isArray(r.phones) ? r.phones.filter((p) => typeof p?.id === 'string' && typeof p.key === 'string') : [] }
    })
  }

  status(): PhoneStatus {
    const address = ownAddress()
    const port = this.port()
    return {
      on: this.file.get().on, problem: this.problem ?? (port && !address ? 'This computer is not on a Wi-Fi or another local network.' : null),
      address: port && address ? `http://${address}:${port}` : null,
      phones: this.file.get().phones.map(({ id, name, added }) => ({ id, name, added, seen: this.seen.get(id) ?? null })),
    }
  }
  private port(): number | null {
    const at = this.server?.address()
    return at && typeof at === 'object' ? at.port : null
  }

  /** Opens the page when it was on the last time. */
  async start(): Promise<void> {
    if (!this.file.get().on || this.server) return
    // The same port as before, so that the page on the phone keeps working.
    for (const port of [...new Set([this.file.get().port, 0])]) {
      const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (request, response) => {
        void this.answer(request, response).catch(() => { if (response.headersSent) response.destroy(); else this.say(response, 500) })
      })
      try {
        await new Promise<void>((done, fail) => { server.once('error', fail).listen(port, '0.0.0.0', () => { server.off('error', fail); done() }) })
        server.on('error', (e) => log('error', `The page for the phone: ${e.message}`))
        this.server = server
        this.problem = null
        if (this.port() !== this.file.get().port) await this.file.set({ ...this.file.get(), port: this.port()! })
        return
      } catch (error) { this.problem = `The page could not be opened: ${(error as Error).message}` }
    }
  }
  async stop(): Promise<void> {
    const { server } = this
    this.server = null
    this.code = null
    this.sessions.clear()
    if (server) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections() })
    await this.file.settled()
  }
  async set(on: boolean): Promise<void> {
    await this.file.set({ ...this.file.get(), on })
    if (on) await this.start(); else await this.stop()
  }

  /** The address with a key behind the #, which a browser never sends. */
  newCode(): PhoneCode {
    const { address } = this.status()
    if (!address) throw new DbError(this.status().problem ?? 'Turn it on first.')
    if (this.file.get().phones.length >= MOST_PHONES) throw new DbError(`There is room for ${MOST_PHONES} phones. Remove one first.`)
    this.code = { id: `new-${newKey(9)}`, key: newKey(), until: Date.now() + CODE_MINUTES * 60_000 }
    return { url: `${address}/#${this.code.id}.${this.code.key}`, until: this.code.until }
  }
  async remove(id: string): Promise<void> {
    this.keys.delete(id)
    this.seen.delete(id)
    for (const [s, session] of this.sessions) if (session.phone === id) this.sessions.delete(s)
    await this.file.set({ ...this.file.get(), phones: this.file.get().phones.filter((p) => p.id !== id) })
  }

  private async keyOf(id: string): Promise<string | null> {
    const known = this.keys.get(id)
    if (known) return known
    const kept = this.file.get().phones.find((p) => p.id === id)
    if (!kept?.key) return null
    try {
      const key = await decrypt(kept.key, 'The key of this phone cannot be read any more.', true)
      this.keys.set(id, key)
      return key
    } catch { return null }
  }

  private async pair(name: string): Promise<{ id: string; key: string }> {
    const phone = { id: newKey(9), key: newKey() }
    this.keys.set(phone.id, phone.key)
    const kept = (await canEncrypt()) ? await encrypt(phone.key).catch(() => '') : ''
    await this.file.set({ ...this.file.get(), phones: [...this.file.get().phones, { id: phone.id, name, added: Date.now(), key: kept }] })
    return phone
  }

  private say(response: ServerResponse, status: number, body?: Uint8Array | string, type = 'text/plain; charset=utf-8'): void {
    response.writeHead(status, { ...HEADERS, 'content-type': type })
    response.end(body)
  }

  private async answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // A name in front of the address could be one that a page on the internet uses to reach in here.
    const host = (request.headers.host ?? '').replace(/:\d+$/, '')
    const from = request.socket.remoteAddress?.replace(/^::ffff:/i, '')
    const mine = Object.values(networkInterfaces()).some((list) => list?.some((a) => a.address === from))
    if (!(isNear(from) || mine) || !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)) return this.say(response, 403, 'This page is only for the local network.')
    const path = (request.url ?? '/').split(/[?#]/)[0]!
    if (request.method === 'GET') {
      const file = path === '/' ? 'phone.html' : /^\/assets\/[\w.@-]+$/.test(path) && TYPES[extname(path)] ? path.slice(1) : null
      if (!file) return this.say(response, 404)
      try { return this.say(response, 200, await readFile(join(this.pages, file)), TYPES[extname(file)]) } catch { return this.say(response, 404) }
    }
    const id = String(request.headers['x-phone'] ?? '')
    if (request.method !== 'POST' || path !== '/call' || !/^[\w-]{1,40}$/.test(id)) return this.say(response, 404)
    const parts: Buffer[] = []
    let size = 0
    for await (const part of request) { size += (part as Buffer).length; if (size > BODY) return this.say(response, 413); parts.push(part as Buffer) }
    const isNew = this.code?.id === id && Date.now() < this.code.until
    const key = isNew ? this.code!.key : await this.keyOf(id)
    // The same for a phone that was removed and for a wrong key.
    const asked = key ? (unlock(new Uint8Array(Buffer.concat(parts)), key) as { hello?: string; name?: string; session?: string; at?: number; call?: PhoneCall; args?: unknown[] } | null) : null
    if (!key || !asked) return this.say(response, 401)
    this.say(response, 200, lock(await this.reply(id, isNew, asked), key), 'application/octet-stream')
  }

  private async reply(id: string, isNew: boolean, asked: { hello?: string; name?: string; session?: string; at?: number; call?: PhoneCall; args?: unknown[] }): Promise<object> {
    if (typeof asked.hello === 'string') {
      const session = newKey(12)
      let phone: { id: string; key: string } | undefined
      if (isNew) {
        // Gone before anything else, so that it is never good for two.
        this.code = null
        const name = String(asked.name ?? '').replace(/[^\p{L}\p{N} .'-]/gu, '').trim().slice(0, 40) || 'Phone'
        phone = await this.pair(name)
        this.changed(name)
      }
      const mine = [...this.sessions].filter(([, s]) => s.phone === (phone?.id ?? id))
      for (const [old] of mine.slice(0, Math.max(0, mine.length - 4))) this.sessions.delete(old)
      this.sessions.set(session, { phone: phone?.id ?? id, used: new Set(), last: 0 })
      return { hello: asked.hello, session, ...(phone ? { phone } : {}) }
    }
    const session = this.sessions.get(String(asked.session))
    const { at, call } = asked
    if (!session || session.phone !== id) return { to: at, again: true }
    // Each number counts once, so nobody can send a message again that they saw on the way.
    if (!Number.isInteger(at) || session.used.has(at!) || at! <= session.last - 500) return { to: at, error: { message: 'This was sent before.' } }
    session.used.add(at!)
    session.last = Math.max(session.last, at!)
    for (const n of session.used) if (n <= session.last - 500) session.used.delete(n)
    this.seen.set(id, Date.now())
    if (!CALLS.includes(call!)) return { to: at, error: { message: 'The phone cannot do this.' } }
    try {
      const work = this.answers[call!] as (...args: unknown[]) => unknown
      return { to: at, value: (await work(...(Array.isArray(asked.args) ? asked.args : []))) ?? null }
    } catch (error) { return { to: at, error: { message: toErrorInfo(error).message } } }
  }
}
