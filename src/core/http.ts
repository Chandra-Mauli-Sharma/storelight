import { Agent } from 'node:http'
import { connect as netConnect, isIP } from 'node:net'
import type { Duplex } from 'node:stream'
import { connect as tlsConnect } from 'node:tls'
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
    const through = await dial?.()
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
