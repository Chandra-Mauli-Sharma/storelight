import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { Duplex } from 'node:stream'
import { Client, type ConnectConfig } from 'ssh2'
import type { ConnectionProfile, Secrets } from '../shared/types'
import { DbError } from './errors'

/**
 * An SSH connection that database sessions dial through. It never opens a local
 * port, so other programs on the machine cannot use the tunnel.
 */
export class SshTunnel {
  private constructor(
    private readonly client: Client,
    private readonly target: { host: string; port: number },
  ) {}

  private closed = false
  get alive(): boolean {
    return !this.closed
  }

  /** `through` is a connection to the SSH server that is open already, when a proxy leads there. */
  static async open(profile: ConnectionProfile, secrets: Secrets, through?: Duplex): Promise<SshTunnel> {
    const { ssh } = profile
    const config: ConnectConfig = {
      host: ssh.host,
      port: ssh.port,
      username: ssh.user,
      readyTimeout: profile.connectTimeoutMs,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 4,
      ...(through ? { sock: through } : {}),
    }
    if (ssh.auth === 'password') config.password = secrets.sshPassword ?? ''
    else if (ssh.auth === 'key') {
      try {
        config.privateKey = await readFile(ssh.keyPath)
      } catch {
        throw new DbError(`The SSH key could not be read: ${ssh.keyPath}`)
      }
      if (secrets.sshPassphrase) config.passphrase = secrets.sshPassphrase
    } else {
      const agent = process.env['SSH_AUTH_SOCK']
      if (!agent) throw new DbError('No SSH agent is running. Use a key file or a password instead.')
      config.agent = agent
    }

    let hostKeyError: DbError | undefined
    config.hostVerifier = (key: Buffer): boolean => {
      const fingerprint = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
      if (fingerprint === ssh.trustedFingerprint) return true
      hostKeyError = ssh.trustedFingerprint
        ? new DbError(
            'The SSH server’s identity has changed since you last connected. This can mean the server was rebuilt, or that someone is intercepting the connection.',
            { code: 'SSH_HOST_KEY_CHANGED', data: { fingerprint, expected: ssh.trustedFingerprint } },
          )
        : new DbError('This is the first connection to this SSH server.', {
            code: 'SSH_HOST_KEY_UNKNOWN',
            data: { fingerprint },
          })
      return false
    }

    const client = new Client()
    await new Promise<void>((resolve, reject) => {
      client.once('ready', resolve)
      client.once('error', (error) => reject(hostKeyError ?? new DbError(`SSH: ${error.message}`, { code: 'SSH_FAILED' })))
      try {
        client.connect(config)
      } catch (error) {
        reject(new DbError(`SSH: ${(error as Error).message}`, { code: 'SSH_FAILED' }))
      }
    }).catch((error: unknown) => {
      client.on('error', () => {})
      client.end()
      throw error
    })

    const tunnel = new SshTunnel(client, { host: profile.host, port: profile.port })
    client.on('error', () => {})
    client.on('close', () => {
      tunnel.closed = true
    })
    return tunnel
  }

  dial(): Promise<Duplex> {
    return new Promise((resolve, reject) => {
      this.client.forwardOut('127.0.0.1', 0, this.target.host, this.target.port, (error, channel) => {
        if (error) {
          reject(new DbError(`The SSH server could not reach ${this.target.host}:${this.target.port}. ${error.message}`, { code: 'SSH_FORWARD_FAILED' }))
        } else resolve(asSocket(channel))
      })
    })
  }

  close(): void {
    this.closed = true
    this.client.end()
  }
}

/** The database drivers expect the socket methods that an SSH channel lacks. */
export function asSocket(channel: Duplex): Duplex {
  const self = (): Duplex => channel
  return Object.assign(channel, {
    connect: () => {
      process.nextTick(() => channel.emit('connect'))
      return channel
    },
    setNoDelay: self,
    setKeepAlive: self,
    setTimeout: self,
    ref: self,
    unref: self,
  })
}
