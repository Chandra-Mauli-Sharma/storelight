import { readFile } from 'node:fs/promises'
import type { SecureContextOptions } from 'node:tls'
import type { ConnectionProfile } from '../shared/types'
import { DbError } from './errors'

export interface TlsOptions extends SecureContextOptions {
  rejectUnauthorized: boolean
  servername?: string
}

async function readPem(path: string, what: string): Promise<string | undefined> {
  if (!path) return undefined
  try {
    return await readFile(path, 'utf8')
  } catch {
    throw new DbError(`The ${what} file could not be read: ${path}`)
  }
}

/** Returns null when the connection should not use TLS at all. */
export async function tlsOptions(profile: ConnectionProfile): Promise<TlsOptions | null> {
  if (profile.tls.mode === 'disable') return null
  const [ca, cert, key] = await Promise.all([
    readPem(profile.tls.caPath, 'CA certificate'),
    readPem(profile.tls.certPath, 'client certificate'),
    readPem(profile.tls.keyPath, 'client key'),
  ])
  const options: TlsOptions = { rejectUnauthorized: profile.tls.mode === 'verify', minVersion: 'TLSv1.2' }
  if (ca) options.ca = ca
  if (cert) options.cert = cert
  if (key) options.key = key
  return options
}
