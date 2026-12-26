import { connect, isIP, type Socket } from 'node:net'
import type { ProxyConfig } from '../shared/types'
import { DbError } from './errors'

const SAYS: Record<number, string> = {
  1: 'It failed', 2: 'Its rules do not allow this address', 3: 'It cannot reach the network', 4: 'It cannot reach the server', 5: 'The server refused the connection', 6: 'The server did not answer in time', 7: 'It does not support this', 8: 'It does not support this kind of address',
}
const failed = (message: string, detail = ''): DbError => new DbError(message, { code: 'PROXY_FAILED', ...(detail ? { detail } : {}) })

/** Reads from a socket as much as is asked for, and leaves the rest for whoever comes next. */
class Reader {
  private held = Buffer.alloc(0)
  private wake: (() => void) | null = null
  private problem: Error | null = null
  private readonly onData = (part: Buffer): void => { this.held = Buffer.concat([this.held, part]); this.wake?.() }
  private readonly onEnd = (error?: Error | boolean): void => { this.problem ??= error instanceof Error ? error : failed('The proxy closed the connection.'); this.wake?.() }

  constructor(private readonly socket: Socket) {
    socket.on('data', this.onData).on('error', this.onEnd).on('close', this.onEnd)
  }
  private async until(done: () => number): Promise<Buffer> {
    for (;;) {
      const length = done()
      if (length > 0) {
        const part = this.held.subarray(0, length)
        this.held = this.held.subarray(length)
        return part
      }
      if (this.problem) throw this.problem
      await new Promise<void>((resolve) => { this.wake = resolve })
    }
  }
  bytes(count: number): Promise<Buffer> {
    return this.until(() => (this.held.length >= count ? count : 0))
  }
  /** Everything up to the empty line that ends the head of an HTTP answer. */
  head(): Promise<Buffer> {
    return this.until(() => {
      if (this.held.length > 65_536) throw failed('The proxy gave an answer that makes no sense.')
      const end = this.held.indexOf('\r\n\r\n')
      return end < 0 ? 0 : end + 4
    })
  }
  release(): void {
    this.socket.pause()
    // What was paused does not start by itself for the next one who listens, and nothing may be lost before that.
    const next = (event: string | symbol): void => {
      if (event !== 'data') return
      this.socket.off('newListener', next)
      process.nextTick(() => this.socket.resume())
    }
    this.socket.on('newListener', next)
    this.socket.off('data', this.onData).off('error', this.onEnd).off('close', this.onEnd)
    if (this.held.length) this.socket.unshift(this.held)
  }
}

/** SOCKS version 5, as in RFC 1928 and RFC 1929. The proxy looks up the name, because it may only be known there. */
async function socks(socket: Socket, read: Reader, proxy: ProxyConfig, password: string, host: string, port: number): Promise<void> {
  socket.write(Buffer.from(proxy.user ? [5, 2, 0, 2] : [5, 1, 0]))
  const [version, way] = await read.bytes(2)
  if (version !== 5) throw failed('This is not a SOCKS5 proxy. Check its port, or choose HTTP.')
  if (way === 2) {
    const [user, secret] = [Buffer.from(proxy.user), Buffer.from(password)]
    if (user.length > 255 || secret.length > 255) throw failed('The user name or password of the proxy is too long.')
    socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([secret.length]), secret]))
    if ((await read.bytes(2))[1] !== 0) throw failed('The proxy did not accept the user name or password.')
  } else if (way !== 0) throw failed(proxy.user ? 'The proxy does not accept a user name and password.' : 'The proxy asks for a user name and password.')
  const name = Buffer.from(host)
  const v6 = isIP(host) === 6 ? (new URL(`http://[${host}]`).hostname.slice(1, -1)) : null
  const address = isIP(host) === 4 ? Buffer.from([1, ...host.split('.').map(Number)]) : v6 !== null ? Buffer.from([4, ...sixteen(v6)]) : Buffer.concat([Buffer.from([3, name.length]), name])
  if (name.length > 255) throw failed('The name of the server is too long.')
  socket.write(Buffer.concat([Buffer.from([5, 1, 0]), address, Buffer.from([port >> 8, port & 255])]))
  const [, answer, , kind] = await read.bytes(4)
  if (answer !== 0) throw failed(`The proxy could not connect to ${host}:${port}. ${SAYS[answer!] ?? `It gave error ${answer}`}.`)
  // Where the proxy connects from is of no use here, but has to be read.
  await read.bytes((kind === 1 ? 4 : kind === 4 ? 16 : (await read.bytes(1))[0]!) + 2)
}

/** The bytes of an IPv6 address. */
function sixteen(text: string): number[] {
  const [left = '', right] = text.split('::')
  const parts = (side: string): string[] => (side ? side.split(':') : [])
  const [a, b] = [parts(left), parts(right ?? '')]
  const all = right === undefined ? a : [...a, ...Array<string>(8 - a.length - b.length).fill('0'), ...b]
  return all.flatMap((p) => { const n = Number.parseInt(p, 16); return [n >> 8, n & 255] })
}

async function tunnel(socket: Socket, read: Reader, proxy: ProxyConfig, password: string, host: string, port: number): Promise<void> {
  const place = `${isIP(host) === 6 ? `[${host}]` : host}:${port}`
  const auth = proxy.user ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.user}:${password}`).toString('base64')}\r\n` : ''
  socket.write(`CONNECT ${place} HTTP/1.1\r\nHost: ${place}\r\n${auth}\r\n`)
  const line = (await read.head()).toString('latin1').split('\r\n')[0]!
  const [, status, words] = /^HTTP\/1\.\d (\d{3}) ?(.*)$/.exec(line) ?? []
  if (!status) throw failed('This is not an HTTP proxy. Check its port, or choose SOCKS5.')
  if (status === '407') throw failed(proxy.user ? 'The proxy did not accept the user name or password.' : 'The proxy asks for a user name and password.')
  if (!status.startsWith('2')) throw failed(`The proxy could not connect to ${place}.`, `${status} ${words}`.trim())
}

/** Opens a connection to a server through a proxy. */
export async function dialThrough(proxy: ProxyConfig, password: string, host: string, port: number, timeout: number): Promise<Socket> {
  const socket = connect({ host: proxy.host, port: proxy.port })
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(failed('The proxy did not answer in time.')), timeout) })
  late.catch(() => {})
  try {
    const open = (async () => {
      await new Promise<void>((resolve, reject) => socket.once('connect', resolve).once('error', (error) => reject(failed(`The proxy at ${proxy.host}:${proxy.port} cannot be reached.`, error.message))))
      const read = new Reader(socket)
      await (proxy.type === 'http' ? tunnel : socks)(socket, read, proxy, password, host, port)
      read.release()
    })()
    open.catch(() => {})
    await Promise.race([open, late])
    // Whoever uses it hears of a loss when it closes.
    socket.on('error', () => {})
    socket.setNoDelay(true).setKeepAlive(true, 30_000)
    return socket
  } catch (error) {
    socket.on('error', () => {})
    socket.destroy()
    throw error
  } finally {
    clearTimeout(timer)
  }
}
