import { Agent, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders } from 'node:http'
import { connect as netConnect, isIP } from 'node:net'
import type { Duplex } from 'node:stream'
import { connect as tlsConnect } from 'node:tls'
import { gunzip } from 'node:zlib'
import type { OpenOptions } from './driver'
import { DbError } from './errors'
import { tlsOptions, type TlsOptions } from './tls'

/** How to reach a server, in plain or encrypted, directly or through the SSH tunnel. */
export class Door extends Agent {
  constructor(private readonly options: OpenOptions, private readonly tls: TlsOptions | null) {
    super({ keepAlive: true })
  }

  async socket(): Promise<Duplex> {
    const { profile, dial } = this.options
    const { host, port, connectTimeoutMs } = profile
    const through = await dial?.({ host, port })
    const name = isIP(host) ? {} : { servername: host }
    const socket = this.tls ? tlsConnect({ ...this.tls, ...name, ...(through ? { socket: through, host } : { host, port }) }) : (through ?? netConnect({ host, port }))
    if (through && !this.tls) return through
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => fail(Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' })), connectTimeoutMs)
      const fail = (error: Error): void => { clearTimeout(timer); socket.destroy(); reject(error) }
      socket.once('error', fail)
      socket.once('close', () => fail(Object.assign(new Error('Closed'), { code: 'ECONNRESET' })))
      socket.once(this.tls ? 'secureConnect' : 'connect', () => { clearTimeout(timer); socket.removeListener('error', fail); resolve() })
    })
    return socket
  }

  override createConnection(_options: unknown, done?: (error: Error | null, socket: Duplex) => void): undefined {
    this.socket().then((socket) => done?.(null, socket), (error: Error) => done?.(error, undefined as unknown as Duplex))
  }
}

/** `hint` says where encrypted connections usually are. */
export async function openDoor(options: OpenOptions, hint: string): Promise<{ door: Door; encrypted: boolean }> {
  const tls = await tlsOptions(options.profile)
  if (!tls) return { door: new Door(options, null), encrypted: false }
  const door = new Door(options, tls)
  try {
    ;(await door.socket()).destroy()
    return { door, encrypted: true }
  } catch (error) {
    // Something answered, but not in TLS.
    const plain = /^(?:ERR_SSL_|EPROTO$|ECONNRESET$)/.test((error as { code?: string }).code ?? '')
    if (!plain) throw error
    if (options.profile.tls.mode !== 'prefer') throw new DbError(`This server does not support encrypted connections at this port. ${hint}`, { code: 'TLS_UNSUPPORTED' })
    return { door: new Door(options, null), encrypted: false }
  }
}

/** An answer is read whole, because JSON has to be, so there is a limit to it. */
const MAX_ANSWER = 200 * 1024 * 1024

export interface Letter { method: string; host: string; port: number; path: string; headers: OutgoingHttpHeaders; body?: string }

/** Sends one request and reads the whole answer. Stops with the reason of `signal`. */
export function send(door: Door, { body, headers, ...to }: Letter, signal: AbortSignal): Promise<{ status: number; answer: string; headers: IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const req = httpRequest({ ...to, agent: door, headers: { 'user-agent': 'Storelight', ...headers, ...(body !== undefined ? { 'content-length': Buffer.byteLength(body) } : {}) } })
    const stop = (): void => { req.destroy(signal.reason as Error) }
    const fail = (error: Error): void => { signal.removeEventListener('abort', stop); reject(error) }
    signal.addEventListener('abort', stop, { once: true })
    req.on('error', fail)
    req.on('response', (response: IncomingMessage) => {
      const parts: Buffer[] = []
      let size = 0
      response.on('data', (part: Buffer) => {
        size += part.length
        if (size > MAX_ANSWER) req.destroy(new DbError('This answer is larger than 200 MB. Ask for less at a time.'))
        else parts.push(part)
      })
      response.on('error', fail)
      response.on('end', () => {
        signal.removeEventListener('abort', stop)
        const whole = Buffer.concat(parts)
        const done = (plain: Buffer): void => resolve({ status: response.statusCode ?? 0, answer: plain.toString(), headers: response.headers })
        if (response.headers['content-encoding'] !== 'gzip') return done(whole)
        gunzip(whole, { maxOutputLength: MAX_ANSWER }, (error, plain) => (error ? reject(new DbError('This answer could not be unpacked, or is larger than 200 MB. Ask for less at a time.')) : done(plain)))
      })
    })
    req.end(body)
  })
}
