import { createServer, type AddressInfo } from 'node:net'

export interface Mailbox { port: number; password: string; mails: { to: string[]; text: string }[]; signIns: number; close(): void }

/** A small mail server without encryption, as one on this computer would be. */
export async function mailServer(password = 'app-pass'): Promise<Mailbox> {
  const box: Mailbox = { port: 0, password, mails: [], signIns: 0, close: () => server.close() }
  const server = createServer((socket) => {
    let rest = ''
    let to: string[] = []
    let text: string[] | null = null
    const say = (line: string): void => { socket.write(`${line}\r\n`) }
    socket.on('error', () => {})
    say('220 test')
    socket.on('data', (bytes) => {
      rest += bytes.toString()
      for (let end = rest.indexOf('\r\n'); end >= 0; end = rest.indexOf('\r\n')) {
        const line = rest.slice(0, end)
        rest = rest.slice(end + 2)
        if (text) {
          if (line !== '.') { text.push(line); continue }
          box.mails.push({ to, text: text.join('\r\n') })
          text = null
          to = []
          say('250 kept')
        } else if (/^EHLO/i.test(line)) say('250-test\r\n250 AUTH PLAIN')
        else if (/^AUTH PLAIN/i.test(line)) {
          box.signIns++
          say(Buffer.from(line.split(' ')[2]!, 'base64').toString().split('\0')[2] === password ? '235 welcome' : '535 no')
        } else if (/^RCPT/i.test(line)) { to.push(/<(.*?)>/.exec(line)![1]!); say('250 ok') }
        else if (/^DATA/i.test(line)) { text = []; say('354 go on') }
        else if (/^QUIT/i.test(line)) { say('221 bye'); socket.end() }
        else if (/^STARTTLS/i.test(line)) say('454 not here')
        else say('250 ok')
      }
    })
  })
  await new Promise<void>((done) => server.listen(0, '0.0.0.0', done))
  box.port = (server.address() as AddressInfo).port
  return box
}
