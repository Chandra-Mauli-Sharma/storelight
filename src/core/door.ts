import { connect, createServer, type Server } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import type { Duplex } from 'node:stream'

/** A door on this computer that leads through the SSH tunnel, because the driver can only connect to an address. */
export async function openDoor(dial: () => Promise<Duplex>): Promise<Server> {
  const door = createServer((socket) => {
    socket.on('error', () => {})
    dial().then((channel) => {
      channel.on('error', () => socket.destroy())
      channel.on('close', () => socket.destroy())
      socket.on('close', () => channel.destroy())
      socket.pipe(channel).pipe(socket)
    }, () => socket.destroy())
  })
  await new Promise<void>((resolve, reject) => { door.once('error', reject); door.listen(0, '127.0.0.1', resolve) })
  return door
}

/** Whether something at this address answers in TLS. Some databases do not say so by themselves. */
export function speaksTls(host: string, port: number, timeout: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = tlsConnect({ host, port, rejectUnauthorized: false })
    const done = (yes: boolean): void => { clearTimeout(timer); socket.destroy(); resolve(yes) }
    const timer = setTimeout(() => done(false), timeout)
    socket.once('secureConnect', () => done(true))
    socket.once('error', (error: NodeJS.ErrnoException) => done(/CERTIFICATE_REQUIRED|HANDSHAKE_FAILURE/.test(error.code ?? '')))
    socket.once('close', () => done(false))
  })
}

/** Whether a Redis server at this address answers without TLS. It would wait for the rest of a TLS greeting, so it is asked in its own way. */
export function answersPlain(host: string, port: number, timeout: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port }, () => socket.write('PING\r\n'))
    const done = (yes: boolean): void => { clearTimeout(timer); socket.destroy(); resolve(yes) }
    const timer = setTimeout(() => done(true), timeout)
    socket.once('data', (d) => done(d[0] === 0x2b || d[0] === 0x2d))
    // Someone who only speaks TLS hangs up. One that cannot be reached is left to the real attempt, which says why.
    socket.once('error', (error: NodeJS.ErrnoException) => done(error.code !== 'ECONNRESET'))
    socket.once('close', () => done(false))
  })
}
