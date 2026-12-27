/** A command of the person's own that runs before a connection opens, such as one that asks 1Password or starts a tunnel. */
import { spawn, type ChildProcess } from 'node:child_process'
import net from 'node:net'
import type { BeforeCommand } from '../shared/types'
import { DbError } from './errors'

/** Long enough to confirm something on a phone or with a fingerprint. */
const MOST_MS = 120_000
const failed = (message: string, detail?: string): DbError => new DbError(detail ? `${message} It said: ${detail.slice(-500)}` : message, { code: 'BEFORE' })

/** Through the person's own shell, because an app that is opened from the desktop does not know the PATH of a terminal. */
function start(command: string): ChildProcess {
  return process.platform === 'win32'
    ? spawn(process.env['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', `"${command}"`], { windowsVerbatimArguments: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    // In a group of its own, so that what the shell starts can be stopped with it.
    : spawn(process.env['SHELL'] || '/bin/sh', ['-lc', command], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
}
function stop(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' })
    else process.kill(-child.pid)
  } catch { /* It ended by itself. */ }
}

const answers = (host: string, port: number): Promise<boolean> => new Promise((done) => {
  const socket = net.connect({ host, port, timeout: 2000 })
  const end = (yes: boolean): void => { socket.destroy(); done(yes) }
  socket.on('connect', () => end(true)).on('error', () => end(false)).on('timeout', () => end(false))
})

export class Before {
  private child: ChildProcess | null = null
  private closed = false

  constructor(private readonly before: BeforeCommand, private readonly server: { host: string; port: number }, private readonly mostMs = MOST_MS) {}

  /** Runs the command. Gives the password when that is what it is for. */
  async run(): Promise<string | undefined> {
    const child = start(this.before.command)
    this.child = child
    let [out, said] = ['', '']
    child.stdout!.on('data', (b: Buffer) => { if (out.length < 100_000) out += b.toString() })
    // Only the end is of interest, and a tunnel may talk for days.
    child.stderr!.on('data', (b: Buffer) => { said = (said + b.toString()).slice(-2000) })
    let started = true
    const ended = new Promise<number | null>((done) => { child.on('error', () => { started = false; done(null) }); child.on('close', done) })
    const until = Date.now() + this.mostMs
    try {
      if (this.before.use === 'beside') {
        let over = false
        void ended.then(() => { over = true })
        while (!over && !this.closed && Date.now() < until) {
          // Something else that listens there would answer before the command does.
          if (await answers(this.server.host, this.server.port)) return undefined
          await Promise.race([ended, new Promise((done) => setTimeout(done, 200))])
        }
        if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
        throw failed(over ? 'The command before connecting ended, but it should go on while you are connected.' : `The command before connecting runs, but nothing answers at ${this.server.host}:${this.server.port}.`, said.trim())
      }
      let timer: NodeJS.Timeout | undefined
      const code = await Promise.race([ended, new Promise<'late'>((done) => { timer = setTimeout(() => done('late'), this.mostMs) })])
      clearTimeout(timer)
      if (this.closed) throw new DbError('This connection is closed.', { code: 'CLOSED' })
      if (code === 'late') throw failed(`The command before connecting did not end within ${this.mostMs / 1000} seconds. If it should go on, choose that in the settings of the connection.`, said.trim())
      if (code !== 0) throw failed(started ? 'The command before connecting failed.' : 'The command before connecting could not be started.', said.trim())
      if (this.before.use !== 'password') return undefined
      const password = out.replace(/\r?\n$/, '')
      // What it wrote is not repeated here, because it may be the password.
      if (!password || /[\r\n]/.test(password)) throw failed(password ? 'The command for the password wrote more than one line. It should write the password alone.' : 'The command for the password wrote nothing.', said.trim())
      return password
    } catch (error) {
      stop(child)
      throw error
    }
  }

  /** Whether it has to be started again before the next session opens. */
  get gone(): boolean {
    return this.before.use === 'beside' && (this.child === null || this.child.exitCode !== null || this.child.signalCode !== null)
  }

  close(): void {
    this.closed = true
    if (this.child) stop(this.child)
  }
}
