import { createServer, type Server, type Socket } from 'node:net'
import type { AddressInfo } from 'node:net'

const wide = (s: string): Buffer => Buffer.from(s, 'utf16le')
const packet = (type: number, data: Buffer): Buffer => { const head = Buffer.alloc(8); head[0] = type; head[1] = 1; head.writeUInt16BE(data.length + 8, 2); return Buffer.concat([head, data]) }
const token = (id: number, data: Buffer): Buffer => { const head = Buffer.alloc(3); head[0] = id; head.writeUInt16LE(data.length, 1); return Buffer.concat([head, data]) }
const DONE = Buffer.from([0xfd, ...Array<number>(12).fill(0)])
const short = (s: string): Buffer => Buffer.concat([Buffer.from([s.length]), wide(s)])
/** A challenge of a Windows server, whose own values do not matter here. */
function challenge(): Buffer {
  const domain = wide('SHOP')
  const out = Buffer.alloc(56 + domain.length + 4)
  out.write('NTLMSSP\0', 0, 'latin1'); out.writeUInt32LE(2, 8)
  out.writeUInt16LE(domain.length, 12); out.writeUInt16LE(domain.length, 14); out.writeUInt32LE(56, 16)
  out.writeUInt32LE(0x00810201, 20)
  out.write('12345678', 24, 'latin1')
  out.writeUInt16LE(4, 40); out.writeUInt16LE(4, 42); out.writeUInt32LE(56 + domain.length, 44)
  domain.copy(out, 56)
  return out
}

/** Speaks as much of the protocol of SQL Server as a sign-in with a Windows account needs, because a real one needs a Windows domain. */
export class FakeWindowsSql {
  /** Who signed in, and how. */
  readonly seen: { domain: string; user: string; answered: boolean }[] = []
  private server!: Server
  private readonly sockets = new Set<Socket>()
  get port(): number { return (this.server.address() as AddressInfo).port }

  async start(): Promise<this> {
    this.server = createServer((socket) => {
      this.sockets.add(socket)
      let left: Buffer = Buffer.alloc(0)
      socket.on('error', () => {}).on('close', () => this.sockets.delete(socket)).on('data', (d: Buffer) => {
        left = Buffer.concat([left, d])
        while (left.length >= 8 && left.length >= left.readUInt16BE(2)) { const n = left.readUInt16BE(2); this.answer(socket, left[0]!, left.subarray(8, n)); left = left.subarray(n) }
      })
    })
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    return this
  }
  async stop(): Promise<void> { for (const s of this.sockets) s.destroy(); await new Promise((r) => this.server.close(r)) }

  private answer(socket: Socket, type: number, data: Buffer): void {
    const say = (...parts: Buffer[]): void => void socket.write(packet(4, Buffer.concat(parts)))
    if (type === 0x12) return say(Buffer.from([0, 0, 11, 0, 6, 1, 0, 17, 0, 1, 0xff, 16, 0, 0, 0, 0, 0, 2]))
    if (type === 0x10) {
      const [at, length] = [data.readUInt16LE(78), data.readUInt16LE(80)]
      if (!data.subarray(at, at + length).toString('latin1').startsWith('NTLMSSP')) { socket.destroy(); return }
      return say(token(0xed, challenge()))
    }
    if (type === 0x11) {
      const part = (field: number): string => { const at = data.readUInt32LE(field + 4); return data.subarray(at, at + data.readUInt16LE(field)).toString('utf16le') }
      this.seen.push({ domain: part(28), user: part(36), answered: data.readUInt16LE(20) >= 16 })
      const name = 'Microsoft SQL Server'
      return say(token(0xe3, Buffer.concat([Buffer.from([1]), short('master'), short('')])), token(0xad, Buffer.concat([Buffer.from([1, 0x74, 0, 0, 4]), short(name), Buffer.from([16, 0, 0, 0])])), DONE)
    }
    return say(DONE)
  }
}
